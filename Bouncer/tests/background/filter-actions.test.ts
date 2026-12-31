import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentToBackgroundMessage, EvaluationResult } from '../../src/types';
import { MAX_ACTIVE_FILTERS, MAX_FILTERS_WARNING } from '../../src/shared/decision-model';

const runtime = vi.hoisted(() => ({
  epoch: 0, infer: vi.fn(),
  engine: {
    getClassifierFingerprint: () => 'synthetic-decision-fingerprint',
    getStatus: vi.fn(),
    get operationEpoch() { return runtime.epoch; },
    assertOperationEpoch: (expected: number) => {
      if (expected !== runtime.epoch) throw new Error('Stale work');
    },
    invalidate: vi.fn(() => { runtime.epoch++; }),
    clearQueue: vi.fn(),
    teardown: vi.fn(),
  },
}));

vi.mock('../../src/background/local-model.js', () => ({
  callLocalInference: runtime.infer,
  localEngine: runtime.engine,
  STALE_WORK_ERROR: 'Stale work',
}));

type StorageChanges = Record<string, chrome.storage.StorageChange>;
let stored: Record<string, unknown>;
let onMessage: (
  message: ContentToBackgroundMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => unknown;
let onStorageChanged: (changes: StorageChanges, areaName: string) => void;
let onUpdated: (tabId: number, change: { status?: string }) => void;
let onActivated: (info: { tabId: number }) => void;
let onFocusChanged: (windowId: number) => void;
let pipeline: typeof import('../../src/background/pipeline');
let generateCacheKey: typeof import('../../src/shared/utils')['generateCacheKey'];
let writeStorage: ReturnType<typeof vi.fn>;
let readStorage: ReturnType<typeof vi.fn>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const contentSender = { id: 'test-extension', url: 'https://x.com/home', frameId: 0, documentId: 'document-one', tab: { id: 1 } };
function send(message: ContentToBackgroundMessage, sender: chrome.runtime.MessageSender = contentSender): Promise<unknown> {
  return new Promise(resolve => onMessage(message, sender, resolve));
}

function bounce(post: string, phrase: string): Promise<unknown> {
  return send({ type: 'bouncePost', post, phrase, siteId: 'twitter' });
}

function cached(post: string): EvaluationResult | undefined {
  return (stored.evaluationCache as Record<string, EvaluationResult>)[generateCacheKey(post)];
}

async function evaluate(post: string): Promise<unknown> {
  return send({
    type: 'evaluatePost', evaluationId: `evaluation-${post}`,
    post, postUrl: null, siteId: 'twitter',
  });
}

async function deliverFilterEvent(before: string[], after: string[]): Promise<void> {
  onStorageChanged({ descriptions_twitter: { oldValue: before, newValue: after } }, 'local');
  // The listener waits on startup before joining the action chain.
  await Promise.resolve();
  await Promise.resolve();
  await send({ type: 'clearSinglePost', post: 'event-barrier-post' });
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  runtime.epoch = 0;
  stored = {
    enabled: true, filterReplies: true,
    descriptions_twitter: ['Sports'], evaluationCache: {},
    stats: { filtered: 0, evaluated: 0, totalCost: 0 },
  };
  readStorage = vi.fn(async (keys: string[]) => Object.fromEntries(
    keys.filter(key => key in stored).map(key => [key, structuredClone(stored[key])]),
  ));
  writeStorage = vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(stored, structuredClone(items));
  });
  runtime.engine.getStatus.mockImplementation(async () => ({
    state: 'ready', message: 'Ready', revision: 1,
    engine: 'llama.app',
  }));
  globalThis.chrome = {
    runtime: {
      id: 'test-extension',
      onMessage: { addListener: vi.fn(listener => { onMessage = listener; }) },
      onInstalled: { addListener: vi.fn() },
      onSuspend: { addListener: vi.fn() },
    },
    storage: {
      local: { get: readStorage, set: writeStorage, remove: vi.fn().mockResolvedValue(undefined) },
      onChanged: { addListener: vi.fn(listener => { onStorageChanged = listener; }) },
    },
    tabs: {
      query: vi.fn(async () => [{ id: 1 }]),
      sendMessage: vi.fn().mockResolvedValue({ positions: {} }),
      onActivated: { addListener: vi.fn(listener => { onActivated = listener; }) }, onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn(listener => { onUpdated = listener; }) },
    },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: vi.fn(listener => { onFocusChanged = listener; }) } },
  } as unknown as typeof chrome;
  runtime.infer.mockImplementation(async () => ({
    scores: [{ label: 'Sports', score: 0.1 }], textSent: 'A full post about sports',
    inferenceTime: 0,
    modelId: 'synthetic-decision-model',
    engine: 'llama.app',
    classifierFingerprint: runtime.engine.getClassifierFingerprint(),
  }));
  pipeline = await import('../../src/background/pipeline');
  ({ generateCacheKey } = await import('../../src/shared/utils'));
  await import('../../src/background/index');
  await send({ type: 'getStats' });
});

afterEach(async () => {
  pipeline.clearTabQueue(1);
  pipeline.setActiveTabs([]);
  // Retired module timers must not write into a later test's Chrome fixture.
  await pipeline.clearEvaluationCache().catch(() => undefined);
  vi.useRealTimers();
});

describe('serialized filter phrase deltas', () => {
  function edit(type: 'addFilterPhrase' | 'removeFilterPhrase', phrase: string): Promise<unknown> {
    return send({ type, siteId: 'twitter', phrase });
  }

  it('adds trimmed phrases, reports duplicates, and removes only exact phrases with same-write Strict pruning', async () => {
    await expect(edit('addFilterPhrase', '  Crypto  ')).resolves.toEqual({ success: true, added: true });
    expect(stored.descriptions_twitter).toEqual(['Sports', 'Crypto']);
    await expect(send({ type: 'setFilterStrictness', siteId: 'twitter', phrase: 'Crypto', strict: true }))
      .resolves.toEqual({ success: true });
    writeStorage.mockClear();
    await expect(edit('addFilterPhrase', 'Crypto')).resolves.toEqual({ success: true, added: false });
    await expect(edit('removeFilterPhrase', ' Crypto ')).resolves.toEqual({ success: true });
    expect(writeStorage).not.toHaveBeenCalled();
    expect(stored.strictFilters_twitter).toEqual(['Crypto']);
    await expect(edit('removeFilterPhrase', 'Crypto')).resolves.toEqual({ success: true });
    expect(writeStorage).toHaveBeenCalledWith({ descriptions_twitter: ['Sports'], strictFilters_twitter: [] });
    await expect(edit('addFilterPhrase', 'Crypto')).resolves.toEqual({ success: true, added: true });
    expect(stored.strictFilters_twitter).toEqual([]);
    expect(runtime.infer).not.toHaveBeenCalled();
  });

  it('reads each concurrent addition inside the action queue so neither phrase is lost', async () => {
    const firstRead = deferred<void>();
    let paused = false;
    readStorage.mockImplementation(async (keys: string[]) => {
      const snapshot = Object.fromEntries(keys.filter(key => key in stored).map(key => [key, structuredClone(stored[key])]));
      if (!paused && keys.length === 1 && keys[0] === 'descriptions_twitter') {
        paused = true;
        await firstRead.promise;
      }
      return snapshot;
    });
    const first = edit('addFilterPhrase', 'Crypto');
    await vi.waitFor(() => expect(paused).toBe(true));
    const readsBeforeSecond = readStorage.mock.calls.length;
    const second = edit('addFilterPhrase', 'Politics');
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(readStorage).toHaveBeenCalledTimes(readsBeforeSecond);
    firstRead.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { success: true, added: true }, { success: true, added: true },
    ]);
    expect(stored.descriptions_twitter).toEqual(['Sports', 'Crypto', 'Politics']);
    expect(stored.strictFilters_twitter).toEqual([]);
  });

  it('enforces both active-count and aggregate-character limits against the current queued list', async () => {
    const phrases = Array.from({ length: MAX_ACTIVE_FILTERS }, (_, index) => `filter ${index}`);
    stored.descriptions_twitter = phrases;
    await deliverFilterEvent(['Sports'], phrases);
    writeStorage.mockClear();
    await expect(edit('addFilterPhrase', 'another')).resolves.toEqual({ success: false, error: MAX_FILTERS_WARNING });
    await expect(edit('addFilterPhrase', phrases[0])).resolves.toEqual({ success: true, added: false });
    expect(writeStorage).not.toHaveBeenCalled();
    stored.descriptions_twitter = ['x'.repeat(999)];
    await deliverFilterEvent(phrases, stored.descriptions_twitter as string[]);
    writeStorage.mockClear();
    await expect(edit('addFilterPhrase', 'ab')).resolves.toEqual({
      success: false, error: 'Filter phrases exceed the 1000-character limit.',
    });
    expect(writeStorage).not.toHaveBeenCalled();
    expect(stored.descriptions_twitter).toEqual(['x'.repeat(999)]);
  });

  it.each(['addFilterPhrase', 'removeFilterPhrase'] as const)('rejects invalid %s requests before storage changes', async type => {
    const before = structuredClone(stored);
    writeStorage.mockClear();
    for (const phrase of ['', ' \n\t ', 17, 'x'.repeat(1001)]) {
      await expect(send({ type, siteId: 'twitter', phrase } as unknown as ContentToBackgroundMessage))
        .resolves.toEqual({ success: false, error: 'Invalid filter phrase.' });
    }
    await expect(send({ type, phrase: 'Crypto' } as unknown as ContentToBackgroundMessage))
      .resolves.toEqual({ success: false, error: 'Unsupported site.' });
    await expect(send({ type, siteId: 'elsewhere', phrase: 'Crypto' } as unknown as ContentToBackgroundMessage))
      .resolves.toEqual({ success: false, error: 'Unsupported site.' });
    await expect(send({ type, siteId: 'twitter', phrase: 'Crypto' }, { ...contentSender, id: 'another-extension' }))
      .resolves.toEqual({ success: false, error: 'Untrusted Bouncer sender.' });
    expect(writeStorage).not.toHaveBeenCalled();
    expect(stored).toEqual(before);
    expect(runtime.infer).not.toHaveBeenCalled();
  });

  it.each(['addFilterPhrase', 'removeFilterPhrase'] as const)('rejects a retired document during a paused %s phrase read', async type => {
    const read = deferred<Record<string, unknown>>();
    readStorage.mockImplementationOnce(() => read.promise);
    const before = structuredClone(stored);
    writeStorage.mockClear();
    const action = edit(type, type === 'addFilterPhrase' ? 'Crypto' : 'Sports');
    await vi.waitFor(() => expect(readStorage).toHaveBeenLastCalledWith(['descriptions_twitter']));
    onUpdated(1, { status: 'loading' });
    read.resolve({ descriptions_twitter: ['Sports'] });
    await expect(action).resolves.toMatchObject({ success: false, error: expect.stringContaining('document') });
    expect(stored).toEqual(before);
    expect(writeStorage).not.toHaveBeenCalled();
  });
});

describe('atomic local Bounce actions', () => {
  it('rejects a Bounce request without a phrase before changing filters or cache', async () => {
    const before = structuredClone(stored);
    writeStorage.mockClear();
    await expect(send({ type: 'bouncePost', post: 'unlabelled post', siteId: 'twitter' } as unknown as ContentToBackgroundMessage))
      .resolves.toEqual({ success: false, error: 'Invalid filter phrase.' });
    expect(stored).toEqual(before);
    expect(writeStorage).not.toHaveBeenCalled();
    expect(runtime.infer).not.toHaveBeenCalled();
  });

  it.each(['', ' \n\t ', null, 17, 'x'.repeat(1001)])('rejects an invalid Bounce phrase before changing filters or cache %#', async phrase => {
    const before = structuredClone(stored);
    writeStorage.mockClear();
    await expect(send({ type: 'bouncePost', post: 'invalid label post', phrase, siteId: 'twitter' } as unknown as ContentToBackgroundMessage))
      .resolves.toEqual({ success: false, error: 'Invalid filter phrase.' });
    expect(stored).toEqual(before);
    expect(writeStorage).not.toHaveBeenCalled();
    expect(runtime.infer).not.toHaveBeenCalled();
  });

  it('uses the trimmed Bounce phrase for both the saved filter and exact manual match', async () => {
    await expect(bounce('labelled post', '  Crypto  ')).resolves.toEqual({ success: true });
    expect(stored.descriptions_twitter).toEqual(['Sports', 'Crypto']);
    expect(cached('labelled post')).toMatchObject({ shouldHide: true, userOverride: true, matches: ['Crypto'] });
  });

  it('rejects an old document request delayed before enqueue when another document takes its tab', async () => {
    const oldSettings = deferred<Record<string, unknown>>();
    let paused = false;
    readStorage.mockImplementation(async (keys: string[]) => {
      if (keys.includes('enabled') && !paused) { paused = true; return oldSettings.promise; }
      return Object.fromEntries(keys.filter(key => key in stored).map(key => [key, structuredClone(stored[key])]));
    });
    const old = evaluate('old document delayed post');
    await vi.waitFor(() => expect(paused).toBe(true));
    onUpdated(1, { status: 'loading' });
    const replacement = { ...contentSender, documentId: 'document-two' };
    await expect(send({ type: 'pageLoad' }, replacement)).resolves.toEqual({ success: true });
    oldSettings.resolve({ enabled: true });
    await expect(old).resolves.toMatchObject({ retry: true, reasoning: expect.stringContaining('document') });
    await expect(send({ type: 'evaluatePost', evaluationId: 'new-document-eval', post: 'new document post', postUrl: null, siteId: 'twitter' }, replacement))
      .resolves.toMatchObject({ shouldHide: false });
    expect(runtime.infer).toHaveBeenCalledTimes(1);
    expect(runtime.infer.mock.calls[0][0]).toEqual({ text: 'new document post' });
  });

  it('keeps a settings-delayed evaluation queued until its tab becomes active again', async () => {
    await send({ type: 'pageLoad' });
    await send({ type: 'pageLoad' }, { ...contentSender, documentId: 'second-tab-document', tab: { id: 2 } });
    const settings = deferred<Record<string, unknown>>();
    let paused = false;
    readStorage.mockImplementation(async (keys: string[]) => {
      if (keys.includes('enabled') && !paused) { paused = true; return settings.promise; }
      return Object.fromEntries(keys.filter(key => key in stored).map(key => [key, structuredClone(stored[key])]));
    });
    const evaluation = evaluate('old tab post');
    await vi.waitFor(() => expect(paused).toBe(true));
    const epoch = runtime.engine.operationEpoch;
    vi.mocked(chrome.tabs.query).mockImplementation((async () => [{ id: 2 }]) as unknown as typeof chrome.tabs.query);
    onActivated({ tabId: 2 });
    settings.resolve({ enabled: true });
    await vi.waitFor(() => expect(pipeline.isKeyPending(1, generateCacheKey('old tab post'))).toBe(true));
    expect(runtime.infer).not.toHaveBeenCalled();
    expect(runtime.engine.operationEpoch).toBe(epoch);
    vi.mocked(chrome.tabs.query).mockImplementation((async () => [{ id: 1 }]) as unknown as typeof chrome.tabs.query);
    onActivated({ tabId: 1 });
    await expect(evaluation).resolves.toMatchObject({ shouldHide: false, reasoning: 'No matching filters' });
    expect(runtime.infer).toHaveBeenCalledOnce();
  });

  it('keeps manual Bounce and Restore usable after classification rejects the input budget', async () => {
    const post = 'Synthetic post exceeding the native classification budget.';
    runtime.infer.mockRejectedValueOnce(new Error('The classification input exceeds the native budget.'));
    await expect(evaluate(post)).resolves.toMatchObject({
      error: 'local_model', reasoning: 'The classification input exceeds the native budget.',
    });
    expect(cached(post)).toBeUndefined();
    runtime.infer.mockClear();
    await expect(bounce(post, 'Sports')).resolves.toEqual({ success: true });
    expect(cached(post)).toMatchObject({ shouldHide: true, userOverride: true });
    await expect(send({ type: 'overrideCacheEntry', post, shouldHide: false, reasoning: 'Restored by you' }))
      .resolves.toEqual({ success: true });
    expect(cached(post)).toMatchObject({ shouldHide: false, userOverride: true });
    expect(runtime.infer).not.toHaveBeenCalled();
  });

  it('reconciles visible phrase removal before accepting an old cache hit when its storage event is delayed', async () => {
    const post = 'cached post after its only rule was removed';
    pipeline.evaluationCache.set(generateCacheKey(post), {
      shouldHide: true, reasoning: 'old Sports match', matches: ['Sports'],
    });
    stored.descriptions_twitter = [];

    await expect(evaluate(post)).resolves.toMatchObject({ retry: true });
    await expect(evaluate(post)).resolves.toMatchObject({ shouldHide: false });
    expect(runtime.infer).not.toHaveBeenCalled();
    expect(writeStorage).toHaveBeenCalledWith({ evaluationCache: {} });

    const clears = writeStorage.mock.calls.filter(([items]) => (
      'evaluationCache' in items && Object.keys(items.evaluationCache).length === 0
    )).length;
    await deliverFilterEvent(['Sports'], []);
    expect(writeStorage.mock.calls.filter(([items]) => (
      'evaluationCache' in items && Object.keys(items.evaluationCache).length === 0
    ))).toHaveLength(clears);
  });

  it('keeps a valid cache hit when evaluation observes the same effective phrase list', async () => {
    const post = 'cached post with unchanged rules';
    pipeline.evaluationCache.set(generateCacheKey(post), {
      shouldHide: true, reasoning: 'current Sports match', matches: ['Sports'], engine: 'llama.app',
      classifierFingerprint: 'synthetic-decision-fingerprint',
    });

    await expect(evaluate(post)).resolves.toMatchObject({ shouldHide: true, cached: true, matches: ['Sports'] });
    expect(runtime.infer).not.toHaveBeenCalled();
    expect(writeStorage).not.toHaveBeenCalledWith({ evaluationCache: {} });
  });

  it.each([true, false])('reconciles a delayed filter event after preparation with current settings=%s', async (readsCurrentPhrases) => {
    const post = 'cached post whose phrase disappears during preparation';
    pipeline.evaluationCache.set(generateCacheKey(post), {
      shouldHide: true, reasoning: 'old Sports match', matches: ['Sports'],
    });
    const settingsRead = deferred<Record<string, unknown>>();
    const phraseRead = deferred<Record<string, unknown>>();
    let settingsPaused = false;
    let phrasesPaused = false;
    readStorage.mockImplementation(async (keys: string[]) => {
      if (keys.includes('enabled') && !settingsPaused) {
        settingsPaused = true;
        return settingsRead.promise;
      }
      if (settingsPaused && keys.includes('descriptions_twitter') && !phrasesPaused) {
        phrasesPaused = true;
        return phraseRead.promise;
      }
      return Object.fromEntries(keys.filter(key => key in stored).map(key => [key, structuredClone(stored[key])]));
    });
    const result = evaluate(post);
    await vi.waitFor(() => expect(settingsPaused && phrasesPaused).toBe(true));
    stored.descriptions_twitter = [];
    settingsRead.resolve({ enabled: true, filterReplies: true });
    phraseRead.resolve({ descriptions_twitter: readsCurrentPhrases ? [] : ['Sports'] });

    await expect(result).resolves.toMatchObject({ retry: true });
    await expect(evaluate(post)).resolves.toMatchObject({ shouldHide: false });
    expect(runtime.infer).not.toHaveBeenCalled();
    expect(writeStorage).toHaveBeenCalledWith({ evaluationCache: {} });
    const clears = writeStorage.mock.calls.filter(([items]) => (
      'evaluationCache' in items && Object.keys(items.evaluationCache).length === 0
    )).length;
    await deliverFilterEvent(['Sports'], []);
    expect(writeStorage.mock.calls.filter(([items]) => (
      'evaluationCache' in items && Object.keys(items.evaluationCache).length === 0
    ))).toHaveLength(clears);
  });

  it('invalidates loaded old-rule cache when a filter event races the startup phrase read', async () => {
    vi.resetModules();
    const descriptionsRead = deferred<Record<string, unknown>>();
    const oldKey = generateCacheKey('startup post with old verdict');
    stored.evaluationCache = { [oldKey]: { shouldHide: true, reasoning: 'old rule' } };
    let readingDescriptions = false;
    readStorage.mockImplementation(async (keys: string[]) => {
      if (keys.includes('descriptions_twitter') && !readingDescriptions) {
        readingDescriptions = true;
        return descriptionsRead.promise;
      }
      return Object.fromEntries(keys.filter(key => key in stored).map(key => [key, structuredClone(stored[key])]));
    });
    pipeline = await import('../../src/background/pipeline');
    await import('../../src/background/index');
    await vi.waitFor(() => expect(readingDescriptions).toBe(true));
    stored.descriptions_twitter = ['Politics'];
    onStorageChanged({ descriptions_twitter: { oldValue: ['Sports'], newValue: ['Politics'] } }, 'local');
    descriptionsRead.resolve({ descriptions_twitter: ['Politics'] });
    await send({ type: 'getStats' });

    expect(pipeline.evaluationCache.size).toBe(0);
    expect(stored.evaluationCache).toEqual({});
  });

  it('waits for both the phrase write and complete invalidation before persisting the override', async () => {
    pipeline.evaluationCache.set('old-result', { shouldHide: true, reasoning: 'old rule' });
    const phraseWrite = deferred<void>();
    const clearWrite = deferred<void>();
    writeStorage.mockImplementation(async (items: Record<string, unknown>) => {
      if ('descriptions_twitter' in items) await phraseWrite.promise;
      if ('evaluationCache' in items && Object.keys(items.evaluationCache as object).length === 0) {
        await clearWrite.promise;
      }
      Object.assign(stored, structuredClone(items));
    });
    const action = bounce('chosen post', 'Crypto');
    await vi.waitFor(() => expect(writeStorage).toHaveBeenCalledWith({
      descriptions_twitter: ['Sports', 'Crypto'],
      strictFilters_twitter: [],
    }));
    expect(pipeline.evaluationCache.has('old-result')).toBe(true);
    expect(cached('chosen post')).toBeUndefined();

    phraseWrite.resolve();
    await vi.waitFor(() => expect(writeStorage).toHaveBeenCalledWith({ evaluationCache: {} }));
    expect(pipeline.evaluationCache.size).toBe(0);
    expect(cached('chosen post')).toBeUndefined();
    clearWrite.resolve();
    await expect(action).resolves.toEqual({ success: true });
    expect(cached('chosen post')).toMatchObject({
      shouldHide: true, userOverride: true, matches: ['Crypto'],
    });

    const clears = writeStorage.mock.calls.filter(([items]) => (
      'evaluationCache' in items && Object.keys(items.evaluationCache).length === 0
    )).length;
    await deliverFilterEvent(['Sports'], ['Sports', 'Crypto']);
    expect(cached('chosen post')?.userOverride).toBe(true);
    expect(writeStorage.mock.calls.filter(([items]) => (
      'evaluationCache' in items && Object.keys(items.evaluationCache).length === 0
    ))).toHaveLength(clears);
  });

  it('hides an already-present phrase without clearing unrelated cached posts', async () => {
    pipeline.evaluationCache.set('unrelated', { shouldHide: true, reasoning: 'another post' });
    await expect(bounce('existing phrase post', 'Sports')).resolves.toEqual({ success: true });
    expect(stored.descriptions_twitter).toEqual(['Sports']);
    expect(pipeline.evaluationCache.has('unrelated')).toBe(true);
    expect(cached('existing phrase post')?.shouldHide).toBe(true);
    expect(writeStorage).not.toHaveBeenCalledWith({ evaluationCache: {} });
    expect(writeStorage).not.toHaveBeenCalledWith(expect.objectContaining({ descriptions_twitter: expect.anything() }));
  });

  it('rejects an eleventh phrase without changing filters or hiding the post', async () => {
    const phrases = Array.from({ length: MAX_ACTIVE_FILTERS }, (_, index) => `filter ${index}`);
    stored.descriptions_twitter = phrases;
    await deliverFilterEvent(['Sports'], phrases);
    const before = structuredClone(stored);
    writeStorage.mockClear();
    await expect(bounce('post at the filter limit', 'another filter')).resolves.toEqual({
      success: false, error: MAX_FILTERS_WARNING,
    });
    expect(stored).toEqual(before);
    expect(writeStorage).not.toHaveBeenCalled();
    expect(runtime.infer).not.toHaveBeenCalled();
  });

  it('keeps the existing aggregate character warning when a new phrase exceeds it', async () => {
    const phrases = ['x'.repeat(999)];
    stored.descriptions_twitter = phrases;
    await deliverFilterEvent(['Sports'], phrases);
    writeStorage.mockClear();
    await expect(bounce('post above the character limit', 'ab')).resolves.toEqual({
      success: false, error: 'Filter phrases exceed the 1000-character limit.',
    });
    expect(stored.descriptions_twitter).toEqual(phrases);
    expect(cached('post above the character limit')).toBeUndefined();
    expect(writeStorage).not.toHaveBeenCalled();
  });

  it('ignores blank stored entries when enforcing the filter count', async () => {
    const phrases = Array.from({ length: MAX_ACTIVE_FILTERS - 1 }, (_, index) => `filter ${index}`);
    stored.descriptions_twitter = [...phrases, '  ', '\n\t'];
    await deliverFilterEvent(['Sports'], stored.descriptions_twitter as string[]);
    await expect(bounce('post with a tenth active phrase', 'new filter')).resolves.toEqual({ success: true });
    expect(stored.descriptions_twitter).toEqual([...phrases, 'new filter']);
    expect(cached('post with a tenth active phrase')).toMatchObject({ shouldHide: true, matches: ['new filter'] });
  });

  it('still hides with an existing phrase when ten filters are saved', async () => {
    const phrases = Array.from({ length: MAX_ACTIVE_FILTERS }, (_, index) => `filter ${index}`);
    stored.descriptions_twitter = phrases;
    await deliverFilterEvent(['Sports'], phrases);
    pipeline.evaluationCache.set('unrelated', { shouldHide: true, reasoning: 'another post' });
    writeStorage.mockClear();
    await expect(bounce('duplicate phrase at the filter limit', phrases[0])).resolves.toEqual({ success: true });
    expect(stored.descriptions_twitter).toEqual(phrases);
    expect(cached('duplicate phrase at the filter limit')).toMatchObject({ shouldHide: true, userOverride: true, matches: [phrases[0]] });
    expect(pipeline.evaluationCache.has('unrelated')).toBe(true);
    expect(writeStorage).not.toHaveBeenCalledWith(expect.objectContaining({ descriptions_twitter: expect.anything() }));
    expect(runtime.infer).not.toHaveBeenCalled();
  });

  it('serializes concurrent additions so neither phrase is lost', async () => {
    const firstWrite = deferred<void>();
    writeStorage.mockImplementationOnce(async (items: Record<string, unknown>) => {
      await firstWrite.promise;
      Object.assign(stored, structuredClone(items));
    });
    const first = bounce('first chosen post', 'Crypto');
    await vi.waitFor(() => expect(writeStorage).toHaveBeenCalledTimes(1));
    const readsBeforeSecond = readStorage.mock.calls.length;
    const second = bounce('second chosen post', 'Politics');
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(readStorage).toHaveBeenCalledTimes(readsBeforeSecond);
    firstWrite.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([{ success: true }, { success: true }]);
    expect(stored.descriptions_twitter).toEqual(['Sports', 'Crypto', 'Politics']);
    expect(cached('second chosen post')?.userOverride).toBe(true);
    await deliverFilterEvent(['Sports'], ['Sports', 'Crypto']);
    await deliverFilterEvent(['Sports', 'Crypto'], ['Sports', 'Crypto', 'Politics']);
    expect(cached('second chosen post')?.userOverride).toBe(true);
  });

  it.each(['phrase', 'clear', 'override'])('reports a failed %s write without claiming a successful Bounce', async (failureStage) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeStorage.mockImplementation(async (items: Record<string, unknown>) => {
      const fails = failureStage === 'phrase' ? 'descriptions_twitter' in items
        : failureStage === 'clear' ? 'evaluationCache' in items && Object.keys(items.evaluationCache as object).length === 0
          : 'evaluationCache' in items && Object.keys(items.evaluationCache as object).length > 0;
      if (fails) throw new Error(`${failureStage} unavailable`);
      Object.assign(stored, structuredClone(items));
    });
    await expect(bounce('failed action', 'Crypto')).resolves.toEqual({
      success: false, error: `${failureStage} unavailable`,
    });
    expect(cached('failed action')).toBeUndefined();
    expect(pipeline.evaluationCache.has(generateCacheKey('failed action'))).toBe(false);
    errorLog.mockRestore();
  });

  it('keeps full invalidation for a subsequent effective filter replacement', async () => {
    await bounce('post with manual override', 'Sports');
    stored.descriptions_twitter = ['Politics'];
    await deliverFilterEvent(['Sports'], ['Politics']);
    expect(pipeline.evaluationCache.size).toBe(0);
    expect(stored.evaluationCache).toEqual({});
    expect(runtime.engine.invalidate).toHaveBeenCalled();
  });
});

describe('explicit post decisions fence automatic work', () => {
  it('preserves a manual decision that starts between a settled cache miss and its await continuation', async () => {
    const post = 'manual decision at the asynchronous cache-miss boundary';
    const key = generateCacheKey(post);
    const manualWrite = deferred<void>();
    writeStorage.mockImplementationOnce(async (items: Record<string, unknown>) => {
      await manualWrite.promise;
      Object.assign(stored, structuredClone(items));
    });
    const originalGet = pipeline.evaluationCache.get.bind(pipeline.evaluationCache);
    let started = false;
    let manual!: Promise<void>;
    const cacheRead = vi.spyOn(pipeline.evaluationCache, 'get').mockImplementation(readKey => {
      const value = originalGet(readKey);
      if (readKey === key && !started) {
        started = true;
        // overridePost's normal loadCache continuation begins before the
        // automatic reader resumes from its already-settled cache miss.
        manual = pipeline.overridePost(post, true, 'durable manual decision');
      }
      return value;
    });
    pipeline.setActiveTabs([1]);
    const result = new Promise(resolve => pipeline.enqueuePost(1, {
      evaluationId: 'manual-at-cache-miss', post, cacheKey: key, resolve,
      tabId: 1, postUrl: null, siteId: 'twitter',
    }));
    pipeline.scheduleBatch();
    try {
      await vi.waitFor(() => expect(started).toBe(true));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(runtime.infer).not.toHaveBeenCalled();
    } finally {
      manualWrite.resolve();
      await manual;
      cacheRead.mockRestore();
    }

    await expect(result).resolves.toMatchObject({
      shouldHide: true, userOverride: true, reasoning: 'durable manual decision',
    });
    expect(cached(post)).toMatchObject({
      shouldHide: true, userOverride: true, reasoning: 'durable manual decision',
    });
  });

  it.each([true, false])('direct cache-hit evaluation waits for a pending manual write with success=%s', async (succeeds) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const post = 'direct reader paused before pending manual decision';
    const key = generateCacheKey(post);
    pipeline.evaluationCache.set(key, { shouldHide: false, reasoning: 'settled automatic verdict', engine: 'llama.app', classifierFingerprint: 'synthetic-decision-fingerprint' });
    await pipeline.saveCache();
    const settingsRead = deferred<Record<string, unknown>>();
    const manualWrite = deferred<void>();
    let settingsPaused = false;
    readStorage.mockImplementation(async (keys: string[]) => {
      if (keys.includes('enabled') && !settingsPaused) {
        settingsPaused = true;
        return settingsRead.promise;
      }
      return Object.fromEntries(keys.filter(storageKey => storageKey in stored).map(storageKey => [storageKey, structuredClone(stored[storageKey])]));
    });
    const result = evaluate(post);
    await vi.waitFor(() => expect(settingsPaused).toBe(true));
    writeStorage.mockImplementationOnce(async (items: Record<string, unknown>) => {
      await manualWrite.promise;
      if (!succeeds) throw new Error('manual cache unavailable');
      Object.assign(stored, structuredClone(items));
    });
    const action = bounce(post, 'Sports');
    await vi.waitFor(() => expect(pipeline.evaluationCache.get(key)?.userOverride).toBe(true));
    const settled = vi.fn();
    void result.then(settled);
    settingsRead.resolve({ enabled: true, filterReplies: true });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(settled).not.toHaveBeenCalled();
    manualWrite.resolve();

    await expect(action).resolves.toEqual(succeeds ? { success: true } : { success: false, error: 'manual cache unavailable' });
    await expect(result).resolves.toMatchObject({ shouldHide: succeeds, cached: true });
    expect(await result).toMatchObject(succeeds ? { userOverride: true } : { reasoning: 'settled automatic verdict' });
    expect(cached(post)?.shouldHide).toBe(succeeds);
    expect(runtime.infer).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it.each([true, false])('getReasoning waits and re-reads after a manual write with success=%s', async (succeeds) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const post = 'reasoning reader during pending manual decision';
    const key = generateCacheKey(post);
    pipeline.evaluationCache.set(key, { shouldHide: false, reasoning: 'settled automatic verdict', engine: 'llama.app', classifierFingerprint: 'synthetic-decision-fingerprint' });
    await pipeline.saveCache();
    const manualWrite = deferred<void>();
    writeStorage.mockImplementationOnce(async (items: Record<string, unknown>) => {
      await manualWrite.promise;
      if (!succeeds) throw new Error('manual cache unavailable');
      Object.assign(stored, structuredClone(items));
    });
    const action = bounce(post, 'Sports');
    await vi.waitFor(() => expect(pipeline.evaluationCache.get(key)?.userOverride).toBe(true));
    const result = send({ type: 'getReasoning', post });
    const settled = vi.fn();
    void result.then(settled);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(settled).not.toHaveBeenCalled();
    manualWrite.resolve();

    await expect(action).resolves.toEqual(succeeds ? { success: true } : { success: false, error: 'manual cache unavailable' });
    await expect(result).resolves.toMatchObject({ found: true, shouldHide: succeeds });
    expect(await result).toMatchObject(succeeds ? { userOverride: true } : { reasoning: 'settled automatic verdict' });
    expect(cached(post)?.shouldHide).toBe(succeeds);
    errorLog.mockRestore();
  });

  it.each([true, false])('batch cache-hit waits for a pending manual write with success=%s', async (succeeds) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const post = 'batch reader paused before pending manual decision';
    const key = generateCacheKey(post);
    pipeline.evaluationCache.set(key, { shouldHide: false, reasoning: 'settled automatic verdict', engine: 'llama.app', classifierFingerprint: 'synthetic-decision-fingerprint' });
    await pipeline.saveCache();
    const settingsRead = deferred<Record<string, unknown>>();
    const manualWrite = deferred<void>();
    let settingsPaused = false;
    readStorage.mockImplementation(async (keys: string[]) => {
      if (keys.includes('enabled') && !settingsPaused) {
        settingsPaused = true;
        return settingsRead.promise;
      }
      return Object.fromEntries(keys.filter(storageKey => storageKey in stored).map(storageKey => [storageKey, structuredClone(stored[storageKey])]));
    });
    pipeline.setActiveTabs([1]);
    const result = new Promise(resolve => {
      pipeline.enqueuePost(1, {
        evaluationId: 'pending-batch-cache-reader', post, cacheKey: key, resolve,
        tabId: 1, postUrl: null, siteId: 'twitter',
      });
    });
    pipeline.scheduleBatch();
    await vi.waitFor(() => expect(settingsPaused).toBe(true));
    writeStorage.mockImplementationOnce(async (items: Record<string, unknown>) => {
      await manualWrite.promise;
      if (!succeeds) throw new Error('manual cache unavailable');
      Object.assign(stored, structuredClone(items));
    });
    const action = bounce(post, 'Sports');
    await vi.waitFor(() => expect(pipeline.evaluationCache.get(key)?.userOverride).toBe(true));
    const settled = vi.fn();
    void result.then(settled);
    settingsRead.resolve({ enabled: true, filterReplies: true });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(settled).not.toHaveBeenCalled();
    manualWrite.resolve();

    await expect(action).resolves.toEqual(succeeds ? { success: true } : { success: false, error: 'manual cache unavailable' });
    await expect(result).resolves.toMatchObject({ shouldHide: succeeds, cached: true });
    expect(await result).toMatchObject(succeeds ? { userOverride: true } : { reasoning: 'settled automatic verdict' });
    expect(cached(post)?.shouldHide).toBe(succeeds);
    expect(runtime.infer).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it('does not publish a provisional manual override when its durable write fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const inference = deferred<EvaluationResult>();
    const manualWrite = deferred<void>();
    runtime.infer.mockReturnValueOnce(inference.promise);
    const result = evaluate('post with failing manual persistence');
    await vi.waitFor(() => expect(runtime.infer).toHaveBeenCalled());
    writeStorage.mockImplementation(async () => {
      await manualWrite.promise;
      throw new Error('manual cache unavailable');
    });
    const action = bounce('post with failing manual persistence', 'Sports');
    await vi.waitFor(() => expect(writeStorage).toHaveBeenCalled());
    const settled = vi.fn();
    void result.then(settled);
    inference.resolve({ shouldHide: false, reasoning: 'stale automatic result' });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    manualWrite.resolve();

    await expect(action).resolves.toEqual({ success: false, error: 'manual cache unavailable' });
    await expect(result).resolves.toMatchObject({ retry: true });
    expect(cached('post with failing manual persistence')).toBeUndefined();
    errorLog.mockRestore();
  });

  it('rolls back a failed override while preserving an unrelated dirty automatic result', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const inference = deferred<EvaluationResult>();
    const manualWrite = deferred<void>();
    runtime.infer.mockReturnValueOnce(inference.promise);
    const automatic = evaluate('unrelated automatic post');
    await vi.waitFor(() => expect(runtime.infer).toHaveBeenCalled());
    writeStorage.mockImplementationOnce(async () => {
      await manualWrite.promise;
      throw new Error('manual cache unavailable');
    });
    const action = bounce('manual post with failing write', 'Sports');
    await vi.waitFor(() => expect(writeStorage).toHaveBeenCalled());
    inference.resolve({ shouldHide: false, reasoning: 'unrelated automatic result' });
    await vi.waitFor(() => expect(pipeline.evaluationCache.has(generateCacheKey('unrelated automatic post'))).toBe(true));
    manualWrite.resolve();

    await expect(action).resolves.toEqual({ success: false, error: 'manual cache unavailable' });
    await expect(automatic).resolves.toMatchObject({ shouldHide: false });
    expect(cached('manual post with failing write')).toBeUndefined();
    expect(cached('unrelated automatic post')?.reasoning).toBe('No matching filters');
    errorLog.mockRestore();
  });

  it.each([true, false])('preserves a user shouldHide=%s override across late inference', async (shouldHide) => {
    const inference = deferred<EvaluationResult>();
    runtime.infer.mockReturnValueOnce(inference.promise);
    const result = evaluate('post evaluated while user acts');
    await vi.waitFor(() => expect(runtime.infer).toHaveBeenCalled());
    await send({ type: 'overrideCacheEntry', post: 'post evaluated while user acts', shouldHide });
    inference.resolve({ shouldHide: !shouldHide, reasoning: 'stale automatic result' });
    await expect(result).resolves.toMatchObject({ shouldHide, userOverride: true });
    expect(cached('post evaluated while user acts')).toMatchObject({ shouldHide, userOverride: true });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalledWith(1, expect.objectContaining({
      type: 'detectorResponse', reasoning: 'stale automatic result',
    }));
  });

  it.each(['stats read', 'stats write'])('preserves a later Bounce after verdict publication during automatic %s', async (pauseStage) => {
    const pause = deferred<void>();
    let reachedPause = false;
    if (pauseStage === 'stats read') {
      readStorage.mockImplementation(async (keys: string[]) => {
        if (keys.length === 1 && keys[0] === 'stats') {
          reachedPause = true;
          await pause.promise;
        }
        return Object.fromEntries(keys.filter(key => key in stored).map(key => [key, structuredClone(stored[key])]));
      });
    } else {
      writeStorage.mockImplementation(async (items: Record<string, unknown>) => {
        if ('stats' in items) {
          reachedPause = true;
          await pause.promise;
        }
        Object.assign(stored, structuredClone(items));
      });
    }
    const result = evaluate('post with pending persistence');
    await vi.waitFor(() => expect(reachedPause).toBe(true));
    const action = bounce('post with pending persistence', 'Sports');
    await vi.waitFor(() => expect(pipeline.evaluationCache.get(generateCacheKey('post with pending persistence'))?.userOverride).toBe(true));
    pause.resolve();
    await expect(action).resolves.toEqual({ success: true });
    await expect(result).resolves.toMatchObject({ shouldHide: false, matches: [] });
    expect(cached('post with pending persistence')).toMatchObject({ shouldHide: true, userOverride: true });
  });

  it('delivers an automatic verdict before its timer and orders a later Bounce after the held automatic write', async () => {
    vi.useFakeTimers();
    const post = 'post with held automatic cache persistence';
    const automaticWrite = deferred<void>();
    let writingAutomatic = false;
    writeStorage.mockImplementation(async (items: Record<string, unknown>) => {
      if ('evaluationCache' in items && !writingAutomatic) {
        writingAutomatic = true;
        await automaticWrite.promise;
      }
      Object.assign(stored, structuredClone(items));
    });
    const result = evaluate(post);
    await vi.advanceTimersByTimeAsync(0);
    await expect(result).resolves.toMatchObject({ shouldHide: false, reasoning: 'No matching filters' });
    expect(stored.evaluationCache).toEqual({});
    expect(writingAutomatic).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(writingAutomatic).toBe(true);
    const action = bounce(post, 'Sports');
    await vi.advanceTimersByTimeAsync(0);
    expect(pipeline.evaluationCache.get(generateCacheKey(post))?.userOverride).toBe(true);
    automaticWrite.resolve();

    await expect(action).resolves.toEqual({ success: true });
    expect(cached(post)).toMatchObject({ shouldHide: true, userOverride: true });
    await expect(send({ type: 'getReasoning', post })).resolves.toMatchObject({ shouldHide: true, userOverride: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(cached(post)).toMatchObject({ shouldHide: true, userOverride: true });
  });

  it('prevents a clearSinglePost from being undone by late inference', async () => {
    const inference = deferred<EvaluationResult>();
    runtime.infer.mockReturnValueOnce(inference.promise);
    const result = evaluate('post cleared during inference');
    await vi.waitFor(() => expect(runtime.infer).toHaveBeenCalled());
    await send({ type: 'clearSinglePost', post: 'post cleared during inference' });
    inference.resolve({ shouldHide: true, reasoning: 'stale verdict' });
    await expect(result).resolves.toMatchObject({ retry: true });
    expect(cached('post cleared during inference')).toBeUndefined();
    expect(pipeline.evaluationCache.has(generateCacheKey('post cleared during inference'))).toBe(false);
  });

  it('reports a failed clearSinglePost and keeps the previous cached decision', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bounce('post whose clear will fail', 'Sports');
    writeStorage.mockRejectedValueOnce(new Error('cache clear unavailable'));

    await expect(send({ type: 'clearSinglePost', post: 'post whose clear will fail' })).resolves.toEqual({
      success: false, error: 'cache clear unavailable',
    });
    expect(cached('post whose clear will fail')).toMatchObject({ shouldHide: true, userOverride: true });
    expect(pipeline.evaluationCache.get(generateCacheKey('post whose clear will fail'))).toMatchObject({
      shouldHide: true, userOverride: true,
    });
    errorLog.mockRestore();
  });

  it('carries exact comma-containing matches through responses, snapshots, cache replay, and reasoning', async () => {
    const matches = ['Markets, crypto and NFTs', 'Sports'];
    stored.descriptions_twitter = matches;
    await deliverFilterEvent(['Sports'], matches);
    runtime.infer.mockResolvedValue({
      scores: matches.map(label => ({ label, score: 0.9 })), textSent: 'A full post matching both labels',
      engine: 'llama.app', classifierFingerprint: 'synthetic-decision-fingerprint',
    });
    await expect(evaluate('post matching comma label')).resolves.toMatchObject({
      matches, detectorStates: { map: { filter: { matches } } },
    });
    await expect(evaluate('post matching comma label')).resolves.toMatchObject({ cached: true, matches });
    await expect(send({ type: 'getReasoning', post: 'post matching comma label' })).resolves.toMatchObject({ matches });
    await pipeline.saveCache();
    expect(cached('post matching comma label')?.matches).toEqual(matches);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, expect.objectContaining({
      type: 'detectorResponse', matches,
    }));
  });

  it.each([true, false])('replays a fresh manual decision with shouldHide=%s without classifier snapshots', async shouldHide => {
    const post = 'manual post with a saved label';
    const reasoning = shouldHide ? 'Bounced by you' : 'Restored by you';
    const action = shouldHide ? bounce(post, 'Sports')
      : send({ type: 'overrideCacheEntry', post, shouldHide, reasoning });
    await expect(action).resolves.toEqual({ success: true });
    expect(cached(post)).not.toHaveProperty('detectorStates');
    vi.mocked(chrome.tabs.sendMessage).mockClear();
    await expect(evaluate(post)).resolves.toMatchObject({ cached: true, shouldHide, userOverride: true });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, expect.objectContaining({
      type: 'evaluationStarted', detectorNames: ['filter'],
    }));
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, expect.objectContaining({
      type: 'detectorResponse', detectorName: 'filter', shouldHide, reasoning,
    }));
    expect(runtime.infer).not.toHaveBeenCalled();
  });
});

describe('X beside another window', () => {
  // Window ID to the tab it shows. Tabs 1 and 2 are X, tab 9 is another site.
  let shown: Record<number, number>;
  let focused: number;
  const secondX = { ...contentSender, documentId: 'document-two', tab: { id: 2 } };
  const evaluateIn = (post: string, sender: chrome.runtime.MessageSender = contentSender) => send({
    type: 'evaluatePost', evaluationId: `evaluation-${post}`, post, postUrl: null, siteId: 'twitter',
  }, sender);
  const settled = async (evaluation: Promise<unknown>) => {
    let response: unknown = 'pending';
    void evaluation.then(value => { response = value; });
    await new Promise(resolve => setTimeout(resolve, 20));
    return response;
  };

  function focus(windowId: number): Promise<void> {
    if (windowId !== chrome.windows.WINDOW_ID_NONE) focused = windowId;
    onFocusChanged(windowId);
    return new Promise(resolve => setTimeout(resolve, 0));
  }
  function show(windowId: number, tabId: number): Promise<void> {
    shown[windowId] = tabId;
    onActivated({ tabId });
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  beforeEach(async () => {
    shown = { 10: 1, 20: 9 };
    focused = 10;
    vi.mocked(chrome.tabs.query).mockImplementation((async (query: chrome.tabs.QueryInfo) => Object.entries(shown)
      .map(([windowId, id]) => ({ id, windowId: Number(windowId) }))
      .filter(({ windowId }) => (!query.lastFocusedWindow || windowId === focused)
        && (query.windowId === undefined || windowId === query.windowId))) as typeof chrome.tabs.query);
    await send({ type: 'pageLoad' });
  });
  afterEach(() => { pipeline.clearTabQueue(2); });

  it('keeps filtering an X window after another window takes focus', async () => {
    await focus(20);
    await expect(settled(evaluateIn('seen beside the other window'))).resolves.toMatchObject({ shouldHide: false });
    await show(20, 8);
    await expect(settled(evaluateIn('seen after a new tab there'))).resolves.toMatchObject({ shouldHide: false });
  });

  it('filters an X window that was never focused', async () => {
    focused = 20;
    shown[30] = 2;
    await expect(settled(evaluateIn('first post of an unfocused window', secondX))).resolves.toMatchObject({ shouldHide: false });
  });

  it('leaves posts queued while their X tab is behind another tab, then resumes', async () => {
    await show(10, 8);
    const evaluation = evaluateIn('behind another tab');
    await expect(settled(evaluation)).resolves.toBe('pending');
    expect(runtime.infer).not.toHaveBeenCalled();
    await show(10, 1);
    await expect(settled(evaluation)).resolves.toMatchObject({ shouldHide: false });
  });

  it('serves the focused X window first, then the other', async () => {
    shown[20] = 2;
    await send({ type: 'pageLoad' }, secondX);
    const order: string[] = [];
    let release!: () => void;
    const verdict = await runtime.infer({ text: '' }) as object;
    runtime.infer.mockImplementation(async ({ text }: { text: string }) => {
      order.push(text);
      if (order.length === 1) await new Promise<void>(resolve => { release = resolve; });
      return verdict;
    });
    const all = [evaluateIn('running'), evaluateIn('left waiting')];
    await vi.waitFor(() => expect(order).toEqual(['running']));
    await focus(20);
    all.push(evaluateIn('right waiting', secondX));
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await Promise.all(all);
    expect(order).toEqual(['running', 'right waiting', 'left waiting']);
  });

  it('keeps the shown tabs when focus moves to another app', async () => {
    await focus(chrome.windows.WINDOW_ID_NONE);
    await expect(settled(evaluateIn('seen beside another app'))).resolves.toMatchObject({ shouldHide: false });
  });
});

describe('manual decisions outlive automatic verdicts', () => {
  const edit = (type: 'addFilterPhrase' | 'removeFilterPhrase', phrase: string) => send({ type, phrase, siteId: 'twitter' });
  const restore = (post: string) => send({ type: 'overrideCacheEntry', post, shouldHide: false });

  it('keeps a Restore through every filter change and drops automatic verdicts', async () => {
    await evaluate('automatic post');
    await restore('restored post');
    await edit('addFilterPhrase', 'Crypto');
    expect(cached('automatic post')).toBeUndefined();
    await edit('removeFilterPhrase', 'Sports');
    expect(cached('restored post')).toMatchObject({ shouldHide: false, userOverride: true });
    await expect(evaluate('restored post')).resolves.toMatchObject({ shouldHide: false, userOverride: true, cached: true });
  });

  it('keeps a Bounce until its own filter is removed', async () => {
    await bounce('bounced post', 'Crypto');
    await edit('addFilterPhrase', 'Politics');
    expect(cached('bounced post')).toMatchObject({ shouldHide: true, userOverride: true });
    await edit('removeFilterPhrase', 'Crypto');
    expect(cached('bounced post')).toBeUndefined();
  });

  it('still clears manual decisions when the whole cache is cleared', async () => {
    await restore('restored post');
    await pipeline.clearEvaluationCache();
    expect(stored.evaluationCache).toEqual({});
  });

  it('limits automatic and manual entries separately, oldest first', async () => {
    await restore('first restored');
    for (let index = 0; index < 500; index++) {
      pipeline.evaluationCache.set(`automatic-${index}`, { shouldHide: false, reasoning: '' });
    }
    await evaluate('newest post');
    expect(pipeline.evaluationCache.size).toBe(501);
    expect(pipeline.evaluationCache.has('automatic-0')).toBe(false);
    expect(pipeline.evaluationCache.has(generateCacheKey('first restored'))).toBe(true);
    for (let index = 0; index < 500; index++) {
      pipeline.evaluationCache.set(`manual-${index}`, { shouldHide: false, reasoning: '', userOverride: true });
    }
    await restore('newest restored');
    expect(pipeline.evaluationCache.size).toBe(1000);
    expect(pipeline.evaluationCache.has(generateCacheKey('first restored'))).toBe(false);
    expect(pipeline.evaluationCache.has(generateCacheKey('newest restored'))).toBe(true);
  });

  it('keeps the oldest manual decision when saving a new one fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (let index = 0; index < 500; index++) {
      pipeline.evaluationCache.set(`manual-${index}`, { shouldHide: false, reasoning: '', userOverride: true });
    }
    writeStorage.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(restore('unsaved')).resolves.toMatchObject({ success: false });
    expect(pipeline.evaluationCache.size).toBe(500);
    expect(pipeline.evaluationCache.has('manual-0')).toBe(true);
    errorLog.mockRestore();
  });
});

describe('saved cache size', () => {
  it('loads usable entries oldest first and leaves out verdicts from another model', async () => {
    const entry = (timestamp: number, extra: Partial<EvaluationResult> = {}) => ({
      shouldHide: false, reasoning: '', timestamp, classifierFingerprint: 'synthetic-decision-fingerprint', ...extra,
    });
    stored.evaluationCache = {
      a: entry(3), b: entry(1), c: entry(4, { classifierFingerprint: 'decision-v1|{"id":"older"}' }),
      d: entry(2, { userOverride: true, classifierFingerprint: undefined }),
    };
    vi.resetModules();
    const fresh = await import('../../src/background/pipeline');
    await fresh.loadCache();
    expect([...fresh.evaluationCache.keys()]).toEqual(['b', 'd', 'a']);
  });

  it('saves neither the model settings nor the raw reply with every post', async () => {
    const { decisionModelFingerprint } = await import('../../src/shared/decision-model');
    expect(decisionModelFingerprint().length).toBeLessThan(40);
    await evaluate('compact post');
    expect(pipeline.evaluationCache.get(generateCacheKey('compact post'))).not.toHaveProperty('rawResponse');
  });
});
