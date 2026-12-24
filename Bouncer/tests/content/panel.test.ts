/** @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from 'vitest';
import DOMPurify from 'dompurify';
import { createPanel, type Panel, type PanelHost } from '../../src/content/panel.js';
import type { FilteredPost, LocalModelStatus } from '../../src/types.js';

let filters: string[];
let strict: string[];
let posts: FilteredPost[];
let status: LocalModelStatus['state'];
let restoring: Map<string, { pending: boolean; error?: string }>;
let host: PanelHost;
let panel: Panel;

function hidden(id: number, matches: string[], text = `Synthetic post ${id}`): FilteredPost {
  return {
    post: { text, textHtml: text, author: `Writer ${id}@writer${id} · 2h`, handle: `@writer${id}`, avatarUrl: null, timeText: '2h',
      quote: null, postUrl: `https://x.com/writer/status/${id}`, imageUrls: [], hasMediaContainer: false },
    evaluationText: text, reasoning: '', rawResponse: '', category: matches.join(', '), matches, userOverride: false,
    classification: { textSent: 'A synthetic post with several words.', scores: filters.map(label => ({ label, score: matches.includes(label) ? 0.6 : 0.1 })) },
  } as unknown as FilteredPost;
}
const $ = <T extends HTMLElement>(selector: string) => panel.element.querySelector<T>(selector)!;
const $$ = (selector: string) => [...panel.element.querySelectorAll<HTMLElement>(selector)];
const filterRow = (phrase: string) => $(`[data-filter="${phrase}"]`);
async function flush(): Promise<void> { for (let i = 0; i < 10; i++) await Promise.resolve(); }
async function redraw(): Promise<void> { panel.refresh(); await flush(); }
function start(open = true): void {
  panel = createPanel(host, open);
  document.body.replaceChildren(panel.element);
}
function submit(value: string): void {
  $<HTMLInputElement>('.bouncer-add input').value = value;
  $('.bouncer-add').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

beforeEach(() => {
  vi.stubGlobal('DOMPurify', DOMPurify);
  filters = ['rage', 'crypto'];
  strict = [];
  status = 'ready';
  restoring = new Map();
  posts = [hidden(1, ['rage']), hidden(2, ['rage', 'crypto']), hidden(3, ['rage'])];
  host = {
    filters: () => filters, strict: () => strict, posts: () => posts, keyOf: post => post.post.postUrl!,
    restoreStatus: post => restoring.get(post.post.postUrl!), replies: () => true,
    status: () => ({ state: status, message: '', revision: 1 }), filtering: () => true,
    add: vi.fn(async () => 'added' as const), remove: vi.fn(async () => {}), setStrict: vi.fn(async () => {}),
    setReplies: vi.fn(async () => {}), restore: vi.fn(async () => {}), checkModel: vi.fn(async () => {}), saveOpen: vi.fn(),
  };
});

it('is one quiet line until clicked, and remembers the click', () => {
  start(false);
  expect($('.bouncer-line').textContent).toBe('3 hidden');
  expect($('.bouncer-body').hidden).toBe(true);
  expect(host.checkModel).not.toHaveBeenCalled();
  $('.bouncer-line').click();
  expect(host.saveOpen).toHaveBeenLastCalledWith(true);
  expect($('.bouncer-line').textContent).toBe('Bouncer');
  expect($$('.bouncer-row').map(row => row.textContent)).toEqual(['rage3', 'crypto1']);
  $('.bouncer-line').click();
  expect(host.saveOpen).toHaveBeenLastCalledWith(false);
});

it('leaves a zero count blank and marks Strict only on a folded row', async () => {
  posts = [];
  strict = ['rage'];
  start();
  expect($$('.bouncer-row').map(row => row.textContent)).toEqual(['rageStrict', 'crypto']);
  filterRow('rage').querySelector<HTMLElement>('.bouncer-row')!.click();
  await redraw();
  expect(filterRow('rage').querySelector('.bouncer-row')!.textContent).toBe('rage');
  expect(filterRow('rage').querySelector('.bouncer-none')!.textContent).toBe('0 hidden');
});

it('unfolds one filter at a time, newest hidden post first', () => {
  start();
  $('[data-filter="rage"] .bouncer-row').click();
  expect($$('.bouncer-post b').map(name => name.textContent)).toEqual(['Writer 3', 'Writer 2', 'Writer 1']);
  $('[data-filter="crypto"] .bouncer-row').click();
  expect($$('.bouncer-filter.open')).toHaveLength(1);
  expect($$('.bouncer-post b').map(name => name.textContent)).toEqual(['Writer 2']);
});

it('unfolds a hidden post into its text, scores and Restore', () => {
  strict = ['crypto'];
  start();
  $('[data-filter="crypto"] .bouncer-row').click();
  $('.bouncer-post-toggle').click();
  expect($('.bouncer-text').textContent).toBe('Synthetic post 2');
  expect($$('.bouncer-score').map(score => score.textContent)).toEqual(['0.60 / 0.29', '0.60 / 0.72']);
  expect($$('.bouncer-scores .matched')).toHaveLength(3);
  $('.bouncer-restore').click();
  expect(host.restore).toHaveBeenCalledExactlyOnceWith(posts[1]);
});

it('sanitizes a stored post before showing it', () => {
  posts[2].post.textHtml = 'Hello <b>there</b><img src="x" onerror="alert(1)"><script>alert(2)</script>';
  start();
  $('.bouncer-total').click();
  $('.bouncer-post-toggle').click();
  expect($('.bouncer-text b').textContent).toBe('there');
  expect($('.bouncer-text').innerHTML).not.toMatch(/onerror|script/);
});

it('keeps focus and the typed draft through a redraw, and stays in the box when a post leaves', async () => {
  start();
  const input = $<HTMLInputElement>('.bouncer-add input');
  input.value = 'half typed';
  input.focus();
  posts.push(hidden(4, ['rage']));
  await redraw();
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('half typed');
  $('.bouncer-total').click();
  $('.bouncer-restore').focus();
  posts.pop();
  await redraw();
  expect(document.activeElement).toBe($('.bouncer-back'));
});

it('shows a failed Restore beside a way to try again', async () => {
  start();
  $('.bouncer-total').click();
  restoring.set('https://x.com/writer/status/3', { pending: false, error: 'Synthetic failure' });
  await redraw();
  expect($('.bouncer-post').textContent).toContain('Failed');
  expect($('.bouncer-restore').textContent).toBe('Retry');
});

it('keeps an unsaved filter in the field, clears a saved one and opens one that exists', async () => {
  start();
  const input = $<HTMLInputElement>('.bouncer-add input');
  for (const [outcome, message] of [['failed', 'Couldn’t save'], ['full', 'No room. Remove a filter first.']] as const) {
    vi.mocked(host.add).mockResolvedValueOnce(outcome);
    submit('new');
    await flush();
    expect(input.value).toBe('new');
    expect($('.bouncer-add .bouncer-error').textContent).toBe(message);
  }
  submit('new');
  await flush();
  expect(input.value).toBe('');
  vi.mocked(host.add).mockResolvedValueOnce('exists');
  submit('crypto');
  await flush();
  expect(filterRow('crypto').classList.contains('open')).toBe(true);
});

it('says when the reply setting was not saved', async () => {
  vi.mocked(host.setReplies).mockRejectedValueOnce(new Error('Synthetic failure'));
  start();
  $('.bouncer-switch').click();
  await flush();
  expect($('.bouncer-foot .bouncer-error').textContent).toBe('Couldn’t save');
});

it.each([
  ['unavailable', 'Llama.app is closed', ['!', '?', '?'], []],
  ['missing_model', 'd1 isn’t installed', ['✓', '!', '?'], ['Copy command']],
  ['settings_required', 'Settings needed', ['✓', '✓', '!'], ['Copy settings']],
] as const)('explains %s and the step that fixes it', async (state, text, marks, actions) => {
  status = state;
  start(false);
  expect($('.bouncer-line').textContent).toBe(text);
  $('.bouncer-line').click();
  await flush();
  expect($('.bouncer-status-label').textContent).toBe(text);
  expect($$('.bouncer-setup i').map(mark => mark.textContent)).toEqual(marks);
  expect($$('.bouncer-setup button').map(button => button.textContent)).toEqual(actions);
  vi.mocked(host.checkModel).mockRejectedValueOnce(new Error('Synthetic failure'));
  $('.bouncer-status > .bouncer-button').click();
  expect($('.bouncer-status-label').textContent).toBe('Checking');
  await flush();
  expect($('.bouncer-status-label').textContent).toBe('Couldn’t check');
});

it('hides the status section while the model is ready', () => {
  start();
  expect($('.bouncer-status').hidden).toBe(true);
});

it('folds one level at a time on Escape, and leaves Escape to X when nothing is unfolded', () => {
  start();
  const escape = () => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    $('.bouncer-line').dispatchEvent(event);
    return event.defaultPrevented;
  };
  $('.bouncer-total').click();
  $('.bouncer-post-toggle').click();
  expect(escape()).toBe(true);
  expect($('.bouncer-post.open')).toBeNull();
  expect($('.bouncer-back')).not.toBeNull();
  expect(escape()).toBe(true);
  expect($('.bouncer-back')).toBeNull();
  expect(escape()).toBe(false);
});
