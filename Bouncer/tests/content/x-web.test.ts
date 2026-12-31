/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import DOMPurify from 'dompurify';
import type { PipelineResponse, PlatformAdapter } from '../../src/types';

const extractor = readFileSync(resolve(import.meta.dirname, '../../adapters/twitter/fiber-extractor.js'), 'utf8');
const tabs = '<div role="tablist"><span role="tab" aria-selected="true">For you</span><span role="tab">Following</span><span role="tab">List</span></div>';
const search = '<div class="sticky"><form role="search"><input type="search"><button>Search</button></form></div>';
const share = '<button data-engagement-action="share">Share</button>';
const own = 'These are my own words';
const quote = `<div data-slot="embedded-tweet-frame" role="link" data-href="/writer/status/3">
  <article><a href="/writer/status/3">now</a><div dir="auto" lang="en">Quoted words</div>${share}</article>
</div>`;
const hidden = {
  shouldHide: true, cached: true, reasoning: 'Matched', matches: ['hype'],
  textSent: own, scores: [{ label: 'hype', score: 0.4 }],
};
const keep = { shouldHide: false, reasoning: 'Visible' };
const observers: MutationObserver[] = [];
const visibilityListeners: EventListener[] = [];
const resizeItem = vi.fn();
let list: { resizeItem: typeof resizeItem; options?: { getItemKey(index: number): string | number } };
const evaluations: { post: string; finish: (result: PipelineResponse) => void }[] = [];
const storage: Record<string, unknown> = {};
const listeners: ((changes: Record<string, chrome.storage.StorageChange>, area: string) => void)[] = [];
let adapter: PlatformAdapter;
let ui: typeof import('../../src/content/ui');
let saved: Promise<{ success: boolean }>;

function post(id = 1, text = own, extra = '') {
  const row = document.createElement('li');
  row.dataset.index = String(id - 1);
  row.innerHTML = `<div role="link" data-href="/writer/status/${id}">
    <article><a href="/writer/status/${id}">now</a>
      ${text ? `<div dir="auto" lang="en">${text}</div>` : ''}${extra}
      <div role="group">${share}</div>
    </article></div>`;
  Object.assign(row, { __reactFiber$test: { return: { memoizedProps: { virtualizer: list } } } });
  row.getBoundingClientRect = () => {
    const height = getComputedStyle(row).display === 'none' ? 0 : 123;
    return new DOMRect(0, 10, 500, height);
  };
  document.querySelector('main ul')!.append(row);
  return row;
}

function recycle(row: HTMLElement, id: number) {
  const path = '/writer/status/' + id;
  row.querySelector<HTMLElement>('[data-href]')!.dataset.href = path;
  row.querySelector('a')!.href = path;
}

function relayPost(row: HTMLElement, text: string) {
  const records = new Map([[btoa('Tweet:1'), {
    __typename: 'Tweet', rest_id: '1', details: { full_text: text },
    note_tweet: { note_tweet_results: { result: { text } } },
    core: { user_results: { result: { core: { name: 'Writer', screen_name: 'writer' } } } },
  }]]);
  const environment = { getStore: () => ({ getSource: () => records }) };
  Object.assign(row.querySelector('article')!, { __reactFiber$test: { memoizedProps: { environment } } });
  return records;
}

function navigate(path: string) {
  history.replaceState({}, '', path);
  document.body.append(document.createElement('div'));
  return flush(60);
}

function change(key: string, newValue: unknown) {
  const oldValue = storage[key];
  storage[key] = newValue;
  for (const listener of listeners) listener({ [key]: { oldValue, newValue } }, 'local');
}

async function flush(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

async function start() {
  await import('../../src/content/index');
  ui = await import('../../src/content/ui');
  await flush();
}

async function hideFirst() {
  const row = post();
  await start();
  evaluations[0].finish(hidden);
  await flush();
  expect(row.dataset.filteredByExtension).toBe('true');
  expect(getComputedStyle(row).display).toBe('none');
  expect(resizeItem).toHaveBeenCalledWith(0, 0);
  return row;
}

function restore() {
  openHiddenPosts();
  document.querySelector<HTMLButtonElement>('.bouncer-restore')!.click();
}

function openHiddenPosts() {
  if (!document.querySelector('.bouncer-card.open')) document.querySelector<HTMLElement>('.bouncer-line')!.click();
  if (!document.querySelector('.bouncer-back')) document.querySelector<HTMLElement>('.bouncer-total')!.click();
}

function submitBounce(phrase: string) {
  document.querySelector<HTMLInputElement>('.ff-bounce-input')!.value = phrase;
  document.querySelector('.ff-bounce-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

beforeAll(() => {
  document.documentElement.dataset.appVersion = 'web';
  // Install the actual page-world listeners once for this document.
  new Function(extractor)();
});

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  history.replaceState({}, '', '/home');
  document.documentElement.dataset.appVersion = 'web';
  document.documentElement.style.backgroundColor = '';
  document.head.replaceChildren();
  document.body.innerHTML = `<main>${tabs}<ul></ul></main><aside><div><div></div><div id="cards"><section>News</section></div></div></aside>`;
  delete (window as Window & { __bouncerContentScriptLoaded?: boolean }).__bouncerContentScriptLoaded;
  vi.stubGlobal('DOMPurify', DOMPurify);
  vi.stubGlobal('MutationObserver', class extends MutationObserver {
    constructor(callback: MutationCallback) { super(callback); observers.push(this); }
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  const append = document.head.appendChild.bind(document.head);
  vi.spyOn(document.head, 'appendChild').mockImplementation(<T extends Node>(el: T) => {
    if (!(el instanceof HTMLScriptElement)) return append(el);
    el.dispatchEvent(new Event('load'));
    return el;
  });
  const listen = document.addEventListener.bind(document);
  vi.spyOn(document, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'visibilitychange') visibilityListeners.push(listener as EventListener);
    listen(type, listener, options);
  });
  chrome.runtime.getURL = path => 'chrome-extension://test/' + path;
  list = { resizeItem };
  saved = Promise.resolve({ success: true });
  Object.assign(storage, { enabled: true, descriptions_twitter: ['hype'], strictFilters_twitter: [], filterReplies: true });
  vi.mocked(chrome.storage.local.get).mockImplementation(async () => ({ ...storage }));
  vi.mocked(chrome.storage.onChanged.addListener).mockImplementation(listener => { listeners.push(listener); });
  vi.mocked(chrome.runtime.sendMessage).mockImplementation(async message => {
    if (message.type === 'evaluatePost') return new Promise<PipelineResponse>(finish => evaluations.push({ post: message.post, finish }));
    if (message.type === 'overrideCacheEntry' || message.type === 'bouncePost') return saved;
    return { success: true };
  });
  await import('../../adapters/twitter/TwitterAdapter');
  const TwitterAdapter = window.BouncerAdapter;
  vi.stubGlobal('BouncerAdapter', class { constructor() { adapter = new TwitterAdapter(); return adapter; } });
});

afterEach(() => {
  for (const observer of observers) observer.disconnect();
  for (const listener of visibilityListeners.splice(0)) document.removeEventListener('visibilitychange', listener);
  observers.length = listeners.length = evaluations.length = 0;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('X app and layout selection', () => {
  it.each(['legacy', 'x-web'])('processes /search and its children but skips /searchteam on %s', app => {
    if (app === 'legacy') delete document.documentElement.dataset.appVersion;
    const current = new window.BouncerAdapter();
    history.replaceState({}, '', '/searchteam');
    expect(current.shouldProcessCurrentPage()).toBe(false);
    history.replaceState({}, '', '/search');
    expect(current.shouldProcessCurrentPage()).toBe(true);
    history.replaceState({}, '', '/search/advanced');
    expect(current.shouldProcessCurrentPage()).toBe(true);
  });

  it('uses x-web only with the marker, ignores dialogs and pinned lists, and keeps legacy Home navigation', () => {
    const web = new window.BouncerAdapter();
    expect(web.selectors.post).toContain('li article');
    document.body.insertAdjacentHTML('afterbegin', `<div role="dialog">${tabs}</div>`);
    const [first, second, third] = document.querySelectorAll('main [role="tab"]');
    expect(web.shouldProcessCurrentPage()).toBe(true);
    first.removeAttribute('aria-selected');
    second.setAttribute('aria-selected', 'true');
    expect(web.shouldProcessCurrentPage()).toBe(true);
    second.removeAttribute('aria-selected');
    third.setAttribute('aria-selected', 'true');
    expect(web.shouldProcessCurrentPage()).toBe(false);
    document.querySelector('main')!.remove();
    expect(web.shouldProcessCurrentPage()).toBe(false);
    delete document.documentElement.dataset.appVersion;
    const legacy = new window.BouncerAdapter();
    expect(legacy.selectors.post).toBe('article[data-testid="tweet"]');
    expect(legacy.shouldProcessCurrentPage()).toBe(false);
    document.body.innerHTML = `<div data-testid="primaryColumn"><nav role="navigation">${tabs}</nav></div>`;
    expect(legacy.shouldProcessCurrentPage()).toBe(true);
  });

  it('observes the painted root when body is transparent, and falls through to main', () => {
    const web = new window.BouncerAdapter();
    document.querySelector('main')!.style.backgroundColor = 'white';
    expect(web.getThemeMode()).toBe('light');
    document.documentElement.style.backgroundColor = 'rgb(21,32,43)';
    expect(web.getThemeMode()).toBe('dim');
    document.documentElement.style.backgroundColor = 'black';
    expect(web.getThemeMode()).toBe('dark');
  });

  it('keeps the opened post out of filtering and respects the reply toggle on the real permalink fixture', async () => {
    history.replaceState({}, '', '/NASA/status/2125641758432284978');
    document.body.innerHTML = readFileSync(resolve(import.meta.dirname, '../fixtures/x-web-permalink.html'), 'utf8');
    await start();
    const [main, reply] = document.querySelectorAll<HTMLElement>(adapter.selectors.post);
    expect(adapter.isMainPost(main)).toBe(true);
    expect(adapter.isMainPost(reply)).toBe(false);
    expect(main.querySelector('.ff-bounce-button')).toBeNull();
    expect(evaluations.map(e => e.post)).toEqual(['im in engineering school now, see yall in 2030 🫡']);
    evaluations[0].finish(hidden);
    await flush();
    expect(getComputedStyle(adapter.getPostContainer(reply)).display).toBe('none');
    change('filterReplies', false);
    await flush();
    expect(getComputedStyle(adapter.getPostContainer(reply)).display).not.toBe('none');
  });

  it.each([false, true])('keeps the same filter box directly below sidebar search (late=%s)', async late => {
    const column = document.querySelector('#cards')!;
    document.querySelector('main')!.insertAdjacentHTML('afterbegin', search);
    if (!late) column.insertAdjacentHTML('afterbegin', search);
    await start();
    const box = column.querySelector('.bouncer-box')!;
    expect(box).toBeTruthy();
    if (late) {
      expect(column.firstElementChild).toBe(box);
      column.insertAdjacentHTML('beforeend', search);
      await flush();
    }
    expect(column.querySelector('.sticky')!.nextElementSibling).toBe(box);
    expect(column.querySelectorAll('.bouncer-box')).toHaveLength(1);
    expect(column.querySelector('.bouncer-box-spacer')).toBeNull();
  });

  it('waits for a late Home tablist and drops Home hides on an out-of-scope SPA navigation', async () => {
    document.querySelector('[role="tablist"]')!.remove();
    const row = post();
    await start();
    expect(evaluations).toHaveLength(0);
    document.querySelector('main')!.insertAdjacentHTML('afterbegin', tabs);
    await flush();
    evaluations[0].finish(hidden);
    await flush();
    history.replaceState({}, '', '/writer');
    post(2);
    await flush();
    expect(evaluations).toHaveLength(1);
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(document.querySelector('.bouncer-box')).toBeNull();
  });

  it.each(['/compose/post', '/writer/status/2/photo/1', '/writer/status/2/video/1'])('keeps Home hides and decisions through %s', async route => {
    storage.filterReplies = false;
    const row = await hideFirst();
    for (const path of [route, '/home']) {
      await navigate(path);
      expect(adapter.isPermalinkView()).toBe(false);
      expect(adapter.shouldProcessCurrentPage()).toBe(path === '/home');
      expect(getComputedStyle(row).display).toBe('none');
      expect(document.head.textContent).toContain('/writer/status/1');
      expect(resizeItem.mock.calls).toEqual([[0, 0]]);
      expect(evaluations).toHaveLength(1);
    }
  });

  it('discovers posts added behind the composer only when Home resumes', async () => {
    await hideFirst();
    await navigate('/compose/post');
    post(2, 'New post');
    await flush(60);
    expect(evaluations).toHaveLength(1);
    await navigate('/home');
    expect(evaluations.map(e => e.post)).toEqual([own, 'New post']);
  });

  it.each(['/writer', '/writer/status/1'])('releases Home hides on real navigation to %s', async path => {
    const row = await hideFirst();
    post(2, 'Another post');
    await flush();
    await navigate(path);
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(document.head.textContent).not.toContain('/writer/status/1');
    expect(resizeItem.mock.calls).toEqual([[0, 0], [0, 123]]);
    expect(evaluations.slice(2).map(e => e.post)).toEqual(path === '/writer' ? [] : ['Another post']);
  });

  it('retires a retained Home button and its draft on a profile, then attaches once on return', async () => {
    const row = post();
    await start();
    const button = row.querySelector<HTMLElement>('.ff-bounce-button')!;
    button.click();
    history.replaceState({}, '', '/writer');
    // Submit before the observer gets a chance to discard the old controls.
    submitBounce('hype');
    row.querySelector('a')!.textContent = '1m';
    await flush(60);
    expect(row.querySelector('.ff-bounce-button')).toBeNull();
    button.click();
    expect(document.querySelector('.ff-bounce-tooltip')).toBeNull();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bouncePost' }));
    history.replaceState({}, '', '/home');
    row.querySelector('a')!.textContent = '2m';
    await flush(60);
    expect(row.querySelectorAll('.ff-bounce-button')).toHaveLength(1);
  });

  it('cancels Bounce when navigation leaves Home during the full text lookup', async () => {
    const row = post();
    await start();
    const article = row.querySelector('article')!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bounce = ui.bouncePost(article, adapter.extractPostContent(article), 'hype');
    history.replaceState({}, '', '/writer');
    expect(await bounce).toBe(false);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bouncePost' }));
    expect(ui.getFilteredPosts()).toHaveLength(0);
  });
});

describe('x-web decisions and row ownership', () => {
  it('evaluates only own text and offers Bounce beside Share only for posts with own words', async () => {
    const row = post(1, own, quote);
    const bare = post(2, '', quote);
    post(3, 'Quoted words');
    await start();
    await flush(60);
    expect(evaluations.map(e => e.post)).toEqual([own, 'Quoted words']);
    expect(getComputedStyle(bare).display).not.toBe('none');
    expect(bare.querySelector('.ff-bounce-button')).toBeNull();
    expect(document.querySelectorAll('li .ff-bounce-button')).toHaveLength(2);
    expect(document.querySelector('[data-slot] .ff-bounce-button')).toBeNull();
    row.querySelector<HTMLElement>('[role="group"] [data-engagement-action="share"] + .ff-bounce-button')!.click();
    submitBounce('hype');
    await flush(350);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'bouncePost', post: own, phrase: 'hype' }));
    evaluations[0].finish(keep);
    await flush();
    expect(getComputedStyle(row).display).toBe('none');
    expect(ui.getFilteredPosts()[0].userOverride).toBe(true);
    recycle(row, 4);
    await flush(60);
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(evaluations).toHaveLength(3);
    expect(ui.getFilteredPosts()[0].post.postUrl).toContain('/status/1');
  });

  it('attaches Bounce once after action bar hydration and ignores a quote’s earlier share', async () => {
    const row = post(1, own, quote);
    const group = row.querySelector('[role="group"]')!;
    group.remove();
    await start();
    expect(row.querySelector('.ff-bounce-button')).toBeNull();
    row.querySelector('article')!.append(group);
    await flush(120);
    expect(group.querySelectorAll('.ff-bounce-button')).toHaveLength(1);
  });

  it('keeps a quote with only a handle and a media link visible without an evaluation', async () => {
    const row = post(1, '@writer https://t.co/short', quote);
    await start();
    expect(evaluations).toHaveLength(0);
    expect(getComputedStyle(row).display).not.toBe('none');
  });

  it.each(['@writer', '🙌'])('rejects a Bounce with zero own words in Relay (%s) before writing a phrase', async text => {
    const row = post(1, 'Visible excerpt', quote);
    const article = row.querySelector('article')!;
    relayPost(row, text);
    await start();
    expect(await adapter.extractPostContentFromStore(article)).toMatchObject({ fromStore: true, text });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await ui.bouncePost(article, adapter.extractPostContent(article), 'new phrase')).toBe(false);
    await flush(350);
    expect(evaluations).toHaveLength(0);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bouncePost' }));
    expect(ui.getFilteredPosts()).toHaveLength(0);
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(resizeItem).not.toHaveBeenCalled();
  });

  it('saves Bounce against the evaluated full Relay note after the record disappears', async () => {
    const row = post(1, 'Visible excerpt…');
    const full = 'Visible excerpt and the complete note that only Relay returned.';
    const records = relayPost(row, full);
    const reply = row.querySelector('article')!;
    await start();
    expect(evaluations[0].post).toBe(full);
    evaluations[0].finish(keep);
    await flush();
    records.clear();
    const read = vi.spyOn(adapter, 'extractPostContentFromStore');
    expect(await ui.bouncePost(reply, adapter.extractPostContent(reply), 'hype')).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'bouncePost', post: full }));
    expect(ui.getFilteredPosts()[0].evaluationText).toBe(full);
  });

  it('closes an open composer without a retry error when Relay reveals a bare quote', async () => {
    history.replaceState({}, '', '/writer/status/4');
    storage.filterReplies = false;
    const row = post(1, 'Visible excerpt', quote);
    relayPost(row, '');
    await start();
    row.querySelector<HTMLElement>('.ff-bounce-button')!.click();
    const error = document.querySelector<HTMLElement>('.ff-bounce-error')!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    submitBounce('hype');
    await flush(100);
    expect(row.querySelector('.ff-bounce-button')).toBeNull();
    expect(document.querySelector('.ff-bounce-tooltip')).toBeNull();
    expect(error.hidden).toBe(true);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bouncePost' }));
  });

  it.each([0, 350])('keeps a manually bounced reply hidden when remounted after %d ms with reply filtering off', async delay => {
    history.replaceState({}, '', '/NASA/status/2125641758432284978');
    storage.filterReplies = false;
    document.body.innerHTML = readFileSync(resolve(import.meta.dirname, '../fixtures/x-web-permalink.html'), 'utf8');
    const row = document.querySelectorAll('main li')[1];
    const fresh = row.cloneNode(true) as HTMLElement;
    const reply = row.querySelector('article')!;
    await start();
    expect(await ui.bouncePost(reply, adapter.extractPostContent(reply), 'hype')).toBe(true);
    await flush(delay);
    expect(ui.getFilteredPosts()).toHaveLength(1);
    row.replaceWith(fresh);
    if (delay) expect(getComputedStyle(fresh).display).toBe('none');
    await flush(350);
    expect(getComputedStyle(fresh).display).toBe('none');
    expect(fresh.dataset.filteredByExtension).toBe('true');
    expect(ui.getFilteredPosts()).toHaveLength(1);
    expect(ui.getFilteredPosts()[0].userOverride).toBe(true);
    expect(evaluations).toHaveLength(0);
    restore();
    await flush();
    expect(getComputedStyle(fresh).display).not.toBe('none');
    expect(ui.getFilteredPosts()).toHaveLength(0);
  });

  it.each(['composer round-trip', 'pause and resume'])('reapplies Bounce to a retained reply after %s with reply filtering off', async route => {
    history.replaceState({}, '', '/writer/status/1');
    storage.filterReplies = false;
    const row = post(2);
    const reply = row.querySelector('article')!;
    await start();
    expect(await ui.bouncePost(reply, adapter.extractPostContent(reply), 'hype')).toBe(true);
    await flush(350);
    expect(getComputedStyle(row).display).toBe('none');
    if (route === 'pause and resume') {
      change('enabled', false);
      await flush(60);
      expect(getComputedStyle(row).display).not.toBe('none');
      change('enabled', true);
    } else {
      await navigate('/compose/post');
      expect(getComputedStyle(row).display).toBe('none');
      await navigate('/writer/status/1');
    }
    await flush(60);
    expect(getComputedStyle(row).display).toBe('none');
    expect(resizeItem.mock.calls).toEqual(route === 'pause and resume' ? [[1, 0], [1, 123], [1, 0]] : [[1, 0]]);
    expect(ui.getFilteredPosts()).toHaveLength(1);
    expect(evaluations).toHaveLength(0);
    restore();
    await flush();
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(resizeItem).toHaveBeenLastCalledWith(1, 123);
    expect(ui.getFilteredPosts()).toHaveLength(0);
  });

  it('does not collapse a pending Bounce on resume while its write can still fail', async () => {
    const row = post();
    await start();
    let finish!: (response: { success: boolean }) => void;
    saved = new Promise(resolve => { finish = resolve; });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const article = row.querySelector('article')!;
    const bounce = ui.bouncePost(article, adapter.extractPostContent(article), 'hype');
    await flush(350);
    expect(resizeItem).not.toHaveBeenCalled();
    change('enabled', false);
    change('enabled', true);
    await flush();
    expect(resizeItem).not.toHaveBeenCalled();
    expect(getComputedStyle(row).display).not.toBe('none');
    finish({ success: false });
    expect(await bounce).toBe(false);
    expect(ui.getFilteredPosts()).toHaveLength(0);
    expect(document.head.textContent).not.toContain('/writer/status/1');
  });

  it('hides a fresh remount before observers run and never matches the same permalink inside a quote', async () => {
    const row = await hideFirst();
    row.remove();
    const replacement = post();
    expect(replacement.style.display).toBe('');
    expect(getComputedStyle(replacement).display).toBe('none');
    const other = post(2, own, quote.replaceAll('status/3', 'status/1'));
    expect(getComputedStyle(other).display).not.toBe('none');
    await flush();
    evaluations[1].finish({ error: 'local_model', reasoning: 'unavailable' });
    await flush();
    expect(getComputedStyle(replacement).display).not.toBe('none');
    expect(resizeItem).toHaveBeenLastCalledWith(0, 123);
  });

  function release(action: string) {
    if (action === 'Restore') restore();
    if (action === 'phrase') change('descriptions_twitter', []);
    if (action === 'pause') change('enabled', false);
    if (action === 'Strict') change('strictFilters_twitter', ['hype']);
  }

  it.each(['Restore', 'phrase', 'pause', 'Strict'])('releases the row height and permalink on %s', async action => {
    const row = await hideFirst();
    release(action);
    await flush();
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(row.dataset.filteredByExtension).toBeUndefined();
    expect(resizeItem).toHaveBeenLastCalledWith(0, 123);
    expect(document.head.textContent).not.toContain('/writer/status/1');
    if (action === 'Strict') expect(evaluations).toHaveLength(1);
    if (action === 'Restore') {
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'overrideCacheEntry', post: own, shouldHide: false }));
      recycle(row, 5);
      await flush(60);
      evaluations[1].finish(hidden);
      await flush();
      expect(getComputedStyle(row).display).toBe('none');
    }
  });

  it.each(['Restore', 'phrase', 'pause', 'Strict'])('releases detached CSS on %s and measures only on remount', async action => {
    const row = await hideFirst();
    row.remove();
    release(action);
    await flush();
    expect(resizeItem.mock.calls).toEqual([[0, 0]]);
    expect(document.head.textContent).not.toContain('/writer/status/1');
    expect(getComputedStyle(post()).display).not.toBe('none');
    await flush();
    expect(resizeItem.mock.calls).toEqual([[0, 0], [0, 123]]);
    document.querySelector('ul')!.append(row);
    expect(getComputedStyle(row).display).not.toBe('none');
    await flush();
    expect(resizeItem).toHaveBeenCalledTimes(2);
  });

  it.each(['Restore', 'phrase', 'pause', 'Strict'])('releases the new slot on %s after a zero-height remount and another unmount', async action => {
    const items = ['original'];
    list.options = { getItemKey: index => items[index] };
    const row = await hideFirst();
    row.remove();
    items.unshift('inserted');
    const next = post();
    next.dataset.index = '1';
    expect(next.getBoundingClientRect().height).toBe(0);
    await flush();
    evaluations[1].finish(hidden);
    await flush();
    next.remove();
    release(action);
    await flush();
    expect(resizeItem.mock.calls).toEqual([[0, 0], [1, 0]]);
    expect(document.head.textContent).not.toContain('/writer/status/1');
    post().dataset.index = '1';
    await flush();
    expect(resizeItem.mock.calls).toEqual([[0, 0], [1, 0], [1, 123]]);
  });

  it.each([
    { move: 'insertion while detached', keys: 'positional' },
    { move: 'insertion while detached', keys: 'stable' },
    { move: 'mounted index change', keys: 'positional' },
    { move: 'mounted index change', keys: 'stable' },
  ])('restores only the live slot after $move with $keys keys', async ({ move, keys }) => {
    const items = ['original'];
    list.options = { getItemKey: index => keys === 'stable' ? items[index] : index };
    const row = await hideFirst();
    resizeItem.mockClear();
    if (move === 'insertion while detached') row.remove();
    items.unshift('inserted');
    post(2, 'Inserted post').dataset.index = '0';
    if (row.isConnected) row.dataset.index = '1';
    await flush(60);
    restore();
    await flush();
    if (!row.isConnected) {
      expect(resizeItem).not.toHaveBeenCalled();
      const fresh = post();
      fresh.dataset.index = '1';
      fresh.getBoundingClientRect = () => new DOMRect(0, 10, 500, 184);
      await flush();
      expect(getComputedStyle(fresh).display).not.toBe('none');
    }
    expect(resizeItem.mock.calls).toEqual([[1, row.isConnected ? 123 : 184]]);
  });

  it('waits for a live data-index when a restored row mounts without one', async () => {
    const row = await hideFirst();
    row.remove();
    restore();
    await flush();
    const fresh = post();
    delete fresh.dataset.index;
    await flush();
    expect(resizeItem.mock.calls).toEqual([[0, 0]]);
    fresh.dataset.index = '1';
    await flush();
    expect(resizeItem.mock.calls).toEqual([[0, 0], [1, 123]]);
  });

  it('protects a remount during Restore from its pending automatic verdict', async () => {
    const row = await hideFirst();
    let commit!: (result: { success: boolean }) => void;
    saved = new Promise(resolve => { commit = resolve; });
    restore();
    row.remove();
    const replacement = post();
    await flush();
    expect(getComputedStyle(replacement).display).toBe('none');
    commit({ success: true });
    await flush();
    evaluations[1].finish(hidden);
    await flush(350);
    expect(getComputedStyle(replacement).display).not.toBe('none');
    expect(ui.getFilteredPosts()).toHaveLength(0);
  });

  it('does not give a reused virtualizer slot the old height when its previous post is restored', async () => {
    const row = await hideFirst();
    recycle(row, 2);
    await flush(60);
    evaluations[1].finish(hidden);
    await flush();
    expect(resizeItem).toHaveBeenLastCalledWith(0, 0);
    resizeItem.mockClear();
    openHiddenPosts();
    document.querySelector<HTMLButtonElement>('.bouncer-post[data-key$="/status/1"] .bouncer-restore')!.click();
    await flush();
    expect(resizeItem).not.toHaveBeenCalled();
    expect(getComputedStyle(row).display).toBe('none');
    expect(document.head.textContent).not.toContain('/writer/status/1');
  });

  it('rejects an in-flight verdict after an entire article is replaced in the same li', async () => {
    const row = post();
    await start();
    const next = post(2);
    row.replaceChildren(...next.childNodes);
    next.remove();
    evaluations[0].finish(hidden);
    await flush(60);
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(ui.getFilteredPosts()).toHaveLength(0);
    expect(evaluations).toHaveLength(2);
    expect(row.querySelectorAll('.ff-bounce-button')).toHaveLength(1);
  });

  it('retains the hide until Restore succeeds, including a failed write and retry', async () => {
    const row = await hideFirst();
    saved = Promise.resolve({ success: false });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    restore();
    await flush();
    expect(getComputedStyle(row).display).toBe('none');
    expect(document.head.textContent).toContain('/writer/status/1');
    saved = Promise.resolve({ success: true });
    document.querySelector<HTMLButtonElement>('.bouncer-restore')!.click();
    await flush();
    expect(getComputedStyle(row).display).not.toBe('none');
  });

  it('keeps a CSS-only remount and retry control on Restore failure during a pending cache read', async () => {
    const row = await hideFirst();
    row.remove();
    const fresh = post();
    await flush();
    expect(evaluations).toHaveLength(2);
    expect(fresh.dataset.filteredByExtension).toBeUndefined();
    saved = Promise.resolve({ success: false });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    restore();
    await flush();
    expect(getComputedStyle(fresh).display).toBe('none');
    expect(ui.getFilteredPosts()).toHaveLength(1);
    const retry = document.querySelector<HTMLButtonElement>('.bouncer-restore')!;
    expect(retry.textContent).toBe('Retry');
    expect(retry.getAttribute('aria-disabled')).toBe('false');
    evaluations[1].finish(hidden);
    await flush();
    expect(getComputedStyle(fresh).display).toBe('none');
    saved = Promise.resolve({ success: true });
    retry.click();
    await flush();
    expect(getComputedStyle(fresh).display).not.toBe('none');
    expect(ui.getFilteredPosts()).toHaveLength(0);
  });

  it('drops a late verdict when only the ancestor data-href changes and no timestamp exists', async () => {
    const row = post();
    row.querySelector('a')!.remove();
    await start();
    row.querySelector<HTMLElement>('[data-href]')!.dataset.href = '/writer/status/2';
    evaluations[0].finish(hidden);
    await flush(60);
    expect(evaluations).toHaveLength(2);
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(ui.getFilteredPosts()).toHaveLength(0);
    expect(resizeItem).not.toHaveBeenCalled();
  });

  it('releases a reused row on an href change before data-href catches up and keeps the old rule on its post', async () => {
    const row = await hideFirst();
    row.querySelector('a')!.href = '/writer/status/2';
    await flush();
    expect(row.style.display).toBe('');
    expect(getComputedStyle(row).display).not.toBe('none');
    expect(resizeItem).toHaveBeenLastCalledWith(0, 123);
    row.querySelector<HTMLElement>('[data-href]')!.dataset.href = '/writer/status/2';
    await flush(60);
    expect(evaluations).toHaveLength(2);
    expect(getComputedStyle(post()).display).toBe('none');
    expect(adapter.getPostUrl(row.querySelector('article')!)).toBe('https://x.com/writer/status/2');
  });
});

describe('checks that failed', () => {
  const status = (state: string, revision: number) => ({ state, message: '', revision });
  const visibility = (value: 'hidden' | 'visible') => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(value);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(value === 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    return flush();
  };

  it('checks a failed post again once Llama.app is back, and leaves finished posts alone', async () => {
    const failed = post(1);
    const kept = post(2, 'A second set of words');
    await start();
    change('nativeModelStatus', status('unavailable', 1));
    evaluations[0].finish({ error: 'local_model', reasoning: 'Start Llama.app' });
    evaluations[1].finish(keep);
    await flush();
    expect(failed.querySelector('article')!.classList).toContain('ff-error');
    change('nativeModelStatus', status('ready', 2));
    await flush();
    expect(evaluations.map(({ post }) => post)).toEqual([own, 'A second set of words', own]);
    evaluations[2].finish(hidden);
    await flush();
    expect(failed.dataset.filteredByExtension).toBe('true');
    expect(failed.querySelector('article')!.classList).not.toContain('ff-error');
    expect(kept.dataset.filteredByExtension).toBeUndefined();
    change('nativeModelStatus', status('unavailable', 3));
    change('nativeModelStatus', status('ready', 4));
    await flush();
    expect(evaluations).toHaveLength(3);
  });

  it('checks failed posts again after a new post is scored, whatever the error was', async () => {
    post(1);
    post(2, 'Words that can never be scored');
    await start();
    evaluations[0].finish({ error: 'local_model', reasoning: 'HTTP 500' });
    evaluations[1].finish({ error: 'local_model', reasoning: 'HTTP 500' });
    await flush();
    const scored = { ...keep, scores: [{ label: 'hype', score: 0 }] };
    post(3, 'A third set of words');
    await flush();
    evaluations[2].finish({ ...scored, cached: true });
    await flush();
    expect(evaluations).toHaveLength(3);
    post(4, 'A fourth set of words');
    await flush();
    evaluations[3].finish(scored);
    await flush();
    expect(evaluations.slice(4).map(({ post }) => post)).toEqual([own, 'Words that can never be scored']);
    evaluations[4].finish(hidden);
    evaluations[5].finish({ error: 'local_model', reasoning: 'too long' });
    await flush();
    // Each new score allows another try, up to three failures.
    for (const [id, tries] of [[5, 1], [6, 0], [7, 0]]) {
      const before = evaluations.length;
      post(id, `Later words ${id}`);
      await flush();
      evaluations[before].finish(scored);
      await flush();
      expect(evaluations.length - before - 1).toBe(tries);
      evaluations.slice(before + 1).forEach(({ finish }) => finish({ error: 'local_model', reasoning: 'too long' }));
      await flush();
    }
  });

  it.each([['ready', 2], ['error', 1]])('Check again with the model %s leaves %i requests', async (state, requests) => {
    const send = vi.mocked(chrome.runtime.sendMessage);
    const answer = send.getMockImplementation()! as (value: unknown) => Promise<unknown>;
    send.mockImplementation((async (message: { type: string }) => message.type === 'getLocalModelStatus'
      ? { success: true, status: status(state, 3) } : answer(message)) as typeof send);
    post();
    await start();
    change('nativeModelStatus', status('error', 1));
    evaluations[0].finish({ error: 'local_model', reasoning: 'Timed out' });
    await flush();
    const again = [...document.querySelectorAll('button')].find(button => button.textContent === 'Check again')!;
    again.click();
    await flush();
    expect(evaluations).toHaveLength(requests);
  });

  it('stops when the model looks ready but keeps failing', async () => {
    let revision = 0;
    let answered = 0;
    const flap = async (rounds = 20) => {
      for (let round = 0; round < rounds; round++) {
        change('nativeModelStatus', status('unavailable', ++revision));
        for (; answered < evaluations.length; answered++) evaluations[answered].finish({ error: 'local_model', reasoning: 'dropped' });
        await flush();
        change('nativeModelStatus', status('ready', ++revision));
        await flush();
      }
    };
    post(1);
    post(2, 'A second set of words');
    await start();
    await flap();
    expect(evaluations).toHaveLength(6);
    // Showing the tab again starts over, and so does a check that works.
    await visibility('visible');
    expect(evaluations).toHaveLength(8);
    await flap(1);
    for (; answered < 10; answered++) evaluations[answered].finish(keep);
    await flush();
    change('descriptions_twitter', ['hype', 'spoilers']);
    await flush(300);
    expect(evaluations).toHaveLength(12);
    await flap();
    expect(evaluations).toHaveLength(16);
  });

  it('checks a post again when its request was dropped while the tab was hidden', async () => {
    const send = vi.mocked(chrome.runtime.sendMessage);
    const answer = send.getMockImplementation()!;
    let dropped = false;
    send.mockImplementation((async (message: { type: string }) => {
      if (message.type === 'evaluatePost' && !dropped) {
        dropped = true;
        throw new Error('The message channel closed before a response was received');
      }
      return (answer as (value: unknown) => Promise<unknown>)(message);
    }) as typeof send);
    const row = post();
    await start();
    expect(evaluations).toHaveLength(0);
    await visibility('hidden');
    expect(evaluations).toHaveLength(0);
    await visibility('visible');
    expect(evaluations).toHaveLength(1);
    evaluations[0].finish(hidden);
    await flush(300);
    expect(row.dataset.filteredByExtension).toBe('true');
    await visibility('visible');
    expect(evaluations).toHaveLength(1);
  });

  it('does not check a failed post again after the reader bounced it', async () => {
    const row = post();
    await start();
    evaluations[0].finish({ error: 'local_model', reasoning: 'Start Llama.app' });
    await flush();
    row.querySelector<HTMLElement>('.ff-bounce-button')!.click();
    await flush();
    submitBounce('hype');
    await flush(300);
    expect(row.dataset.filteredByExtension).toBe('true');
    await visibility('visible');
    expect(evaluations).toHaveLength(1);
    expect(row.dataset.filteredByExtension).toBe('true');
  });
});

describe('fading a fresh match', () => {
  const fresh = { ...hidden, cached: false };
  const place = (row: HTMLElement, top: number) => { row.getBoundingClientRect = () => new DOMRect(0, top, 500, 123); };

  it.each([
    ['on screen', 10, false], ['partly below the screen', window.innerHeight - 1, false],
    ['below the screen', window.innerHeight, true], ['above the screen', -123, true],
  ] as const)('%s', async (_name, top, immediate) => {
    const row = post();
    place(row, top);
    await start();
    evaluations[0].finish(fresh);
    await flush();
    expect(row.dataset.filteredByExtension === 'true').toBe(immediate);
    expect(row.querySelector('article')!.style.opacity).toBe(immediate ? '' : '0');
    await flush(300);
    expect(row.dataset.filteredByExtension).toBe('true');
  });
});
