/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../adapters/twitter/TwitterAdapter';
import type { PlatformAdapter } from '../../src/types';

const first = 'https://x.com/writer/status/1';
const second = 'https://x.com/writer/status/2';
let adapter: PlatformAdapter;

beforeAll(() => {
  document.documentElement.dataset.appVersion = 'web';
  chrome.runtime.getURL = path => 'chrome-extension://test/' + path;
  const script = readFileSync(resolve(import.meta.dirname, '../../adapters/twitter/fiber-extractor.js'), 'utf8');
  new Function(script)();
});

beforeEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
  adapter = new window.BouncerAdapter();
  document.querySelector('script')!.dispatchEvent(new Event('load'));
});

function mount(virtualizer: object, index: number, url: string, height: number) {
  const row = document.createElement('li');
  row.dataset.index = String(index);
  row.innerHTML = `<div role="link" data-href="${url}"><article><a href="${url}">now</a></article></div>`;
  Object.assign(row, { __reactFiber$test: { return: { memoizedProps: { virtualizer } } } });
  row.getBoundingClientRect = () => new DOMRect(0, 0, 500, getComputedStyle(row).display === 'none' ? 0 : height);
  document.body.append(row);
  return { row, article: row.querySelector('article')! };
}

function timeline(keys: string) {
  const items = [first];
  const getItemKey = (i: number) => keys === 'index' ? i : items[i];
  return { items, resizeItem: vi.fn(), options: { getItemKey, get count() { return items.length; } } };
}

describe('x-web live row restoration through the page script', () => {
  it.each(['index', 'stable'])('waits for the restored permalink after an insertion (%s keys)', keys => {
    const list = timeline(keys);
    const original = mount(list, 0, first, 145);
    adapter.hidePost(original.article);
    original.row.remove();
    list.items.unshift(second);
    const inserted = mount(list, 0, second, 210);
    adapter.releaseHiddenPosts!(() => true);
    adapter.restoreRecycledPost(inserted.article);
    expect(list.resizeItem.mock.calls).toEqual([[0, 0]]);
    expect(adapter.hasDeferredRestores).toBe(true);

    const fresh = mount(list, 1, first, 180);
    adapter.restoreRecycledPost(fresh.article);
    adapter.restoreRecycledPost(fresh.article);
    expect(list.resizeItem.mock.calls).toEqual([[0, 0], [1, 180]]);
    expect(adapter.hasDeferredRestores).toBe(false);
  });

  it.each(['index', 'stable'])('measures a mounted post at its changed index (%s keys)', keys => {
    const list = timeline(keys);
    const { row, article } = mount(list, 0, first, 145);
    adapter.hidePost(article);
    list.items.unshift(second);
    row.dataset.index = '1';
    adapter.releaseHiddenPosts!(() => true);
    expect(list.resizeItem.mock.calls).toEqual([[0, 0], [1, 145]]);
    expect(adapter.hasDeferredRestores).toBe(false);
  });

  it('leaves a different hidden post that claimed the same index collapsed', () => {
    const list = { resizeItem: vi.fn() };
    const original = mount(list, 0, first, 145);
    adapter.hidePost(original.article);
    original.row.remove();
    const replacement = mount(list, 0, second, 210);
    adapter.hidePost(replacement.article);
    adapter.releaseHiddenPosts!(url => url === first);
    expect(list.resizeItem.mock.calls).toEqual([[0, 0], [0, 0]]);
    expect(getComputedStyle(replacement.row).display).toBe('none');
    adapter.releaseHiddenPosts!(url => url === second);
    expect(list.resizeItem.mock.calls).toEqual([[0, 0], [0, 0], [0, 210]]);
  });

  it('uses the new list’s live height after a zero-height remount and another unmount', () => {
    const oldList = { resizeItem: vi.fn(), options: { getItemKey: () => 'old' } };
    const newList = { resizeItem: vi.fn(), options: { getItemKey: () => 'new' } };
    const original = mount(oldList, 0, first, 145);
    adapter.hidePost(original.article);
    original.row.remove();
    const hidden = mount(newList, 3, first, 190);
    expect(hidden.row.getBoundingClientRect().height).toBe(0);
    adapter.hidePost(hidden.article);
    hidden.row.remove();
    adapter.releaseHiddenPosts!(() => true);
    expect(newList.resizeItem.mock.calls).toEqual([[3, 0]]);
    document.body.append(hidden.row);
    adapter.restoreRecycledPost(hidden.article);
    expect(oldList.resizeItem.mock.calls).toEqual([[0, 0]]);
    expect(newList.resizeItem.mock.calls).toEqual([[3, 0], [3, 190]]);
  });
});
