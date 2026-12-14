/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../adapters/twitter/TwitterAdapter.js';
import { formatPostForEvaluation } from '../../src/shared/utils.js';
import type { PlatformAdapter } from '../../src/types.js';

// Trimmed public x.com markup captured by upstream #183 on 2026-11-27.
let adapter: PlatformAdapter;
let scripts: HTMLScriptElement[];
let events: AbortController;

beforeEach(() => {
  vi.useFakeTimers();
  document.documentElement.dataset.appVersion = 'test';
  chrome.runtime.getURL = path => 'chrome-extension://test/' + path;
  events = new AbortController();
  scripts = [];
  const append = document.head.appendChild.bind(document.head);
  vi.spyOn(document.head, 'appendChild').mockImplementation(<T extends Node>(el: T) => {
    if (!(el instanceof HTMLScriptElement)) return append(el);
    scripts.push(el);
    return el;
  });
  adapter = new window.BouncerAdapter();
});

afterEach(() => {
  events.abort();
  document.body.replaceChildren();
  delete document.documentElement.dataset.appVersion;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture(page: 'timeline' | 'permalink') {
  document.body.innerHTML = readFileSync(resolve(import.meta.dirname, '../fixtures/x-web-' + page + '.html'), 'utf8');
  return Array.from(document.querySelectorAll<HTMLElement>(adapter.selectors.post));
}

function synthetic(html = '<div dir="auto" lang="en">Visible words</div>') {
  document.body.innerHTML = `<main><ul><li><div role="link" data-href="/test/status/1">
    <article><a href="/test/status/1">now</a>${html}</article>
  </div></li></ul></main>`;
  return document.querySelector('article')!;
}

describe('x-web post content and identity', () => {
  it('reads all four timeline posts without promoting the quoted article or its own embedded quote', () => {
    const posts = fixture('timeline');
    expect(posts).toHaveLength(4);
    const [live, photo, pinned, outer] = posts.map(el => adapter.extractPostContent(el));
    expect(live).toMatchObject({
      postUrl: 'https://x.com/NASA/status/2125915027819446402', author: 'NASA', handle: '@NASA',
      timeText: '20h', quote: null, avatarUrl: expect.stringContaining('/profile_images/1321163587679784960/'),
      text: 'LIVE: Watch the Progress 97 spacecraft arrive and dock to the @Space_Station after a two-day trip. The unpiloted spacecraft will autonomously dock at 7:11am ET (1211 UTC), delivering food, fuel, and supplies.',
    });
    expect(photo).toMatchObject({
      postUrl: 'https://x.com/NASA/status/2125620534318702696', handle: '@NASA', timeText: 'Nov 25',
      hasMediaContainer: true, imageUrls: ['https://pbs.twimg.com/media/HX-4nBaWQAAdImU?format=jpg&name=medium'],
    });
    expect(photo.text).toMatch(/^We’re focused .* Artemis:$/);
    expect(photo.textHtml).toContain('nasaexchange.com');
    expect(pinned).toMatchObject({
      postUrl: 'https://x.com/elonmusk/status/2125797463047258119', author: 'Elon Musk', handle: '@elonmusk',
      timeText: 'Nov 26', avatarUrl: expect.stringContaining('/profile_images/2122506092437504001/'),
      text: 'Every child in America will receive two SpaceX shares, one from the company and one from me personally',
    });
    expect(outer).toMatchObject({
      postUrl: 'https://x.com/elonmusk/status/2126110344120762593', author: 'Elon Musk', handle: '@elonmusk',
      timeText: '7h', quote: { author: 'Sawyer Merritt', handle: '@SawyerMerritt', timeText: '9h',
        avatarUrl: expect.stringContaining('/profile_images/1837744842715082752/') },
    });
    expect(formatPostForEvaluation(outer)).toBe('Vital that children have a stake in the future');
    expect(outer.quote?.textHtml).toContain('Elon has announced');
    expect(outer.quote?.textHtml).not.toContain('I will be donating');
    expect(outer.imageUrls).toHaveLength(2);
  });

  it('reads the unwrapped permalink and reply, deduplicating the poster and thumbnail', () => {
    const posts = fixture('permalink');
    expect(posts).toHaveLength(2);
    const [main, reply] = posts.map(el => adapter.extractPostContent(el));
    expect(main).toMatchObject({
      author: 'NASA', handle: '@NASA', postUrl: 'https://x.com/NASA/status/2125641758432284978',
      timeText: '5:24 PM · Nov 25, 2026', hasMediaContainer: true,
      imageUrls: ['https://pbs.twimg.com/media/HX_L6d4WoAAWOU-?format=jpg&name=medium'],
    });
    expect(main.text).toMatch(/^Medicine or engineering\?.* Apply by Dec\. 3:$/);
    expect(reply).toMatchObject({
      author: 'bri⁷ is a STAR! 🌟', handle: '@gothblu_', timeText: 'Nov 25',
      text: 'im in engineering school now, see yall in 2030 🫡',
      postUrl: 'https://x.com/gothblu_/status/2125642258255060995',
    });
  });

  it('leaves quote-only text and the fallback key empty when no own link is available', async () => {
    const outer = fixture('timeline')[3];
    outer.querySelector('div[dir="auto"][lang]')!.remove();
    outer.parentElement!.removeAttribute('data-href');
    outer.querySelector('a[href*="/status/"]')!.remove();
    expect(adapter.getPostContentKey(outer)).toBe('');
    expect(await adapter.extractPostContentFromStore(outer)).toMatchObject({
      postUrl: null, text: '', textHtml: '', quote: { handle: '@SawyerMerritt' },
    });
  });

  it('excludes headers, actions, media, nested articles, cards and links from own text and status', () => {
    const decoy = '<div dir="auto" lang="en">Other words</div><a href="/other/status/2">yesterday</a>';
    const article = synthetic(`
      <header>${decoy}</header><div data-anchor-to-hovered-child>${decoy}</div>
      <div data-press-control>${decoy}</div><div role="group">${decoy}</div>
      <div role="link">${decoy}</div><article>${decoy}</article>
      <a href="/other/status/2/photo/1">photo</a><a href="/other/status/2/analytics">views</a>
      <a href="https://other.test/other/status/2">other site</a>
      <a href="/other/status/2"><div dir="auto" lang="en">link card</div></a>
      <img src="https://other.test/pbs.twimg.com/media/tracker"><video poster="https://other.test/thumb"></video>
      <div dir="auto" lang="en">My <a href="/other/status/2">other post</a> words https://t.co/link
        <button>show more</button><div role="link">${decoy}</div></div>`);
    const timestamp = article.querySelector('a')!;
    article.append(timestamp);
    expect(adapter.extractPostContent(article)).toMatchObject({
      text: 'My words', timeText: 'now', postUrl: 'https://x.com/test/status/1', imageUrls: [],
    });
    timestamp.remove();
    expect(adapter.getPostUrl(article)).toBe('https://x.com/test/status/1');
    article.parentElement!.removeAttribute('data-href');
    expect(adapter.getPostUrl(article)).toBeNull();
    expect(adapter.getPostContentKey(article)).toBe('My words');
  });

  it('invalidates old identities and skips mixed rows when either own URL changes first', () => {
    const article = synthetic();
    expect(adapter.getPostContentKey(article)).toBe('https://x.com/test/status/1');
    article.parentElement!.dataset.href = '/test/status/2';
    expect(adapter.getPostContentKey(article)).toBe('');
    expect(adapter.extractPostContent(article)).toMatchObject({ postUrl: null, text: '' });
    article.querySelector('a')!.href = '/test/status/2?ref=home';
    expect(adapter.getPostContentKey(article)).toBe('https://x.com/test/status/2');
    article.querySelector('a')!.href = '/test/status/3';
    expect(adapter.getPostUrl(article)).toBeNull();
  });
});

describe('x-web bridge startup and fallback', () => {
  function loaded() {
    scripts[scripts.length - 1].dispatchEvent(new Event('load'));
  }

  function respond(article: HTMLElement, overrides: object = {}, success: unknown = true) {
    const data = {
      tweetId: '1', fullText: 'Complete words', userName: 'Test', userHandle: '@test',
      userAvatarUrl: null, postUrl: 'https://x.com/test/status/1', imageUrls: [], videoThumbnailUrls: [],
      ...overrides,
    };
    document.dispatchEvent(new CustomEvent('ff-tweet-data-result', {
      detail: JSON.stringify({ requestId: article.dataset.ffRequest, success, data }),
    }));
  }

  function onRequest(handler: () => void) {
    document.addEventListener('ff-extract-tweet-data', handler, { signal: events.signal });
  }

  it('starts the 200 ms deadline only after the shared script loads', async () => {
    const article = synthetic();
    const pending = adapter.extractPostContentFromStore(article);
    await vi.advanceTimersByTimeAsync(1900);
    expect(article.dataset.ffRequest).toBeUndefined();
    loaded();
    await vi.advanceTimersByTimeAsync(199);
    expect(article.dataset.ffTweetId).toBe('1');
    respond(article);
    expect(await pending).toMatchObject({ text: 'Complete words', fromStore: true });
    expect(article.dataset.ffRequest).toBeUndefined();
    expect(article.dataset.ffTweetId).toBeUndefined();
  });

  it('falls back at two seconds and lets a genuine late load serve subsequent posts', async () => {
    const article = synthetic();
    const pending = adapter.extractPostContentFromStore(article);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toEqual(adapter.extractPostContent(article));
    onRequest(() => respond(article));
    loaded();
    expect(await adapter.extractPostContentFromStore(article)).toMatchObject({ fromStore: true });
    expect(scripts).toHaveLength(1);
  });

  it('falls back after script failure, retries on the next post, and cleans up an unanswered request', async () => {
    const article = synthetic();
    const pending = adapter.extractPostContentFromStore(article);
    scripts[0].dispatchEvent(new Event('error'));
    expect(await pending).toEqual(adapter.extractPostContent(article));
    const retried = adapter.extractPostContentFromStore(article);
    expect(scripts).toHaveLength(2);
    loaded();
    await vi.advanceTimersByTimeAsync(200);
    expect(await retried).toEqual(adapter.extractPostContent(article));
    expect(article.dataset.ffRequest).toBeUndefined();
    expect(article.dataset.ffTweetId).toBeUndefined();
  });

  it.each([
    { tweetId: '2' }, { postUrl: 'https://x.com/other/status/1' }, { userHandle: '@other' },
    { fullText: [] }, { userName: {} }, { userAvatarUrl: 'javascript:void(0)' },
    { imageUrls: ['https://other.test/track'] }, { videoThumbnailUrls: [null] },
    { quotedTweet: { imageUrls: 'bad' } }, { mediaBlurred: 1 },
  ])('falls back on an invalid page response %j', async data => {
    const article = synthetic();
    onRequest(() => respond(article, data));
    loaded();
    expect(await adapter.extractPostContentFromStore(article)).toEqual(adapter.extractPostContent(article));
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('checks the live row again when a valid result comes back for a recycled article', async () => {
    const article = synthetic();
    onRequest(() => {
      article.parentElement!.dataset.href = '/test/status/2';
      article.querySelector('a')!.href = '/test/status/2';
      respond(article);
    });
    loaded();
    expect(await adapter.extractPostContentFromStore(article)).toMatchObject({
      postUrl: 'https://x.com/test/status/2', text: 'Visible words',
    });
  });

  it('recovers from dispatch failure and rejects non-boolean success flags', async () => {
    const article = synthetic();
    loaded();
    vi.spyOn(document, 'dispatchEvent').mockImplementationOnce(() => { throw new Error('Event failed'); });
    expect(await adapter.extractPostContentFromStore(article)).toEqual(adapter.extractPostContent(article));
    expect(article.dataset.ffRequest).toBeUndefined();
    expect(article.dataset.ffTweetId).toBeUndefined();
    onRequest(() => respond(article, {}, 'true'));
    expect(await adapter.extractPostContentFromStore(article)).toEqual(adapter.extractPostContent(article));
  });
});
