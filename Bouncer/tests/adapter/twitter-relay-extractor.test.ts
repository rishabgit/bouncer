/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../adapters/twitter/TwitterAdapter.js';
import type { PlatformAdapter } from '../../src/types.js';
import { formatPostForEvaluation } from '../../src/shared/utils.js';
import quoteTweet from '../fixtures/x-web-relay-quote-tweet.json';

type RelayRecord = Record<string, unknown>;

// Adapted from upstream #183. Normalize the public GraphQL fixture to the
// record and reference shapes returned by Relay's RecordSource.get().
function normalizeRelay(root: RelayRecord) {
  const records = new Map<string, RelayRecord>();
  const visit = (obj: RelayRecord, fallback: string): string => {
    const id = typeof obj.id === 'string' ? obj.id : fallback;
    const record: RelayRecord = { __id: id };
    for (const [key, value] of Object.entries(obj)) {
      if (Array.isArray(value) && value.some(v => v && typeof v === 'object')) {
        record[key] = { __refs: value.map((v, i) => visit(v as RelayRecord, `client:${id}:${key}:${i}`)) };
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        record[key] = { __ref: visit(value as RelayRecord, `client:${id}:${key}`) };
      } else {
        record[key] = value;
      }
    }
    records.set(id, { ...records.get(id), ...record });
    return id;
  };
  visit(root, root.id as string);
  return records;
}

let adapter: PlatformAdapter;
let article: HTMLElement;

beforeAll(() => {
  document.documentElement.dataset.appVersion = 'test';
  // Run the packaged page script exactly once, after <html> exists.
  const src = readFileSync(resolve(import.meta.dirname, '../../adapters/twitter/fiber-extractor.js'), 'utf8');
  (0, eval)(src);
});

beforeEach(() => {
  chrome.runtime.getURL = path => 'chrome-extension://test/' + path;
  vi.spyOn(document.head, 'appendChild').mockImplementation(<T extends Node>(el: T) => {
    if (el instanceof HTMLScriptElement) el.dispatchEvent(new Event('load'));
    return el;
  });
  adapter = new window.BouncerAdapter();
  document.body.innerHTML = `<main><ul><li><article>
    <a href="/elonmusk/status/${quoteTweet.rest_id}">now</a>
    <div dir="auto" lang="en">Visible DOM text</div>
  </article></li></ul></main>`;
  article = document.querySelector('article')!;
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function provider(env: unknown) {
  Object.assign(article, { __reactFiber$test: { return: { memoizedProps: { value: { environment: env } } } } });
}

function install(input: RelayRecord) {
  const records = normalizeRelay(input);
  provider({ getStore: () => ({ getSource: () => records }) });
  return records;
}

describe('document_idle Relay extraction through the real event bridge', () => {
  it('reads the outer words and quote metadata, including the quoted photos and video thumbnail', async () => {
    install(quoteTweet);
    const post = (await adapter.extractPostContentFromStore(article))!;
    expect(post).toMatchObject({
      fromStore: true, author: 'Elon Musk', handle: '@elonmusk',
      avatarUrl: expect.stringContaining('/profile_images/'), timeText: 'now',
      postUrl: 'https://x.com/elonmusk/status/2126222666994737622',
      quote: { handle: '@SVTrivo', author: 'Papa Johns', avatarUrl: expect.stringContaining('/profile_images/') },
      imageUrls: [
        'https://pbs.twimg.com/media/HYG8-lFaQAAiWHY.jpg?format=jpg&name=medium',
        'https://pbs.twimg.com/media/HYG9BQYagAEI_04.jpg?format=jpg&name=medium',
        'https://pbs.twimg.com/amplify_video_thumb/2125942421938712576/img/HLwNZzjHDACl48Ob.jpg',
      ],
    });
    expect(formatPostForEvaluation(post)).toBe('True');
    expect(post.quote?.textHtml).toContain('I almost missed it myself.');
    expect(article.dataset.ffTweetId).toBeUndefined();
    expect(article.dataset.ffRequest).toBeUndefined();
  });

  it('escapes plain quote text for display without adding it to classification', async () => {
    install({
      ...quoteTweet,
      quoted_tweet_results: { result: {
        ...quoteTweet.quoted_tweet_results.result, note_tweet: null,
        details: { full_text: '&lt;img src=test&gt; other words' },
      } },
    });
    expect(await adapter.extractPostContentFromStore(article)).toMatchObject({
      fromStore: true, text: 'True', quote: { textHtml: '&lt;img src=test&gt; other words' },
    });
  });

  it('prefers the full long-form note and recognizes argument-keyed Relay fields', async () => {
    const note = quoteTweet.quoted_tweet_results.result;
    article.querySelector('a')!.href = '/SVTrivo/status/' + note.rest_id;
    const records = install(quoteTweet);
    const tweet = records.get(note.id)!;
    tweet['note_tweet(with_field:true)'] = tweet.note_tweet;
    delete tweet.note_tweet;
    const post = (await adapter.extractPostContentFromStore(article))!;
    expect(post.fromStore).toBe(true);
    expect(post.text.length).toBeGreaterThan(900);
    expect(post.text).toMatch(/I almost missed it myself\.$/);
    expect(post.text).not.toContain('t.co');
  });

  it('handles visibility wrappers, translated words, HTML entities and link-card thumbnails', async () => {
    const wrapped = {
      __typename: 'TweetWithVisibilityResults',
      tweet: {
        ...quoteTweet,
        grok_translated_post_with_availability: { translation: 'Cats &amp; dogs &lt;3 https://t.co/link' },
        card: { legacy: { binding_values: [
          { key: 'thumbnail_image', value: { image_value: { url: 'https://pbs.twimg.com/card_img/photo.jpg' } } },
        ] } },
      },
    };
    const records = install(quoteTweet);
    records.set(quoteTweet.id, wrapped);
    expect(await adapter.extractPostContentFromStore(article)).toMatchObject({
      fromStore: true, text: 'Cats & dogs <3', imageUrls: expect.arrayContaining(['https://pbs.twimg.com/card_img/photo.jpg']),
    });
  });

  it.each(['', 'https://t.co/abc'])('keeps quote-only text empty for %j', async full_text => {
    install({ ...quoteTweet, details: { full_text } });
    expect(await adapter.extractPostContentFromStore(article)).toMatchObject({
      fromStore: true, text: '', quote: { handle: '@SVTrivo' },
    });
  });

  it('falls back on a missing provider, missing record, provider failure or malformed record', async () => {
    const dom = adapter.extractPostContent(article);
    expect(await adapter.extractPostContentFromStore(article)).toEqual(dom);
    install(quoteTweet).clear();
    expect(await adapter.extractPostContentFromStore(article)).toEqual(dom);
    provider({ getStore: () => { throw new Error('Unavailable'); } });
    expect(await adapter.extractPostContentFromStore(article)).toEqual(dom);
    for (const data of [
      { rest_id: '2' }, { details: { full_text: {} } }, { __typename: 'TweetTombstone' },
      { details: { full_text: 'RT @other: wrapper' }, retweeted_status_results: { result: quoteTweet.quoted_tweet_results.result } },
    ]) {
      install({ ...quoteTweet, ...data });
      expect(await adapter.extractPostContentFromStore(article)).toEqual(dom);
    }
    install(quoteTweet);
    expect(await adapter.extractPostContentFromStore(article)).toMatchObject({ fromStore: true, text: 'True' });
  });
});
