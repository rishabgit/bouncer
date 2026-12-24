// The one Bouncer box in X's column: a quiet line that unfolds into the
// filters, and into what each of them hid. State arrives through PanelHost;
// this module owns only what is unfolded.

import type { FilteredPost, LocalModelStatus } from '../types';
import { decideMatches, DECISION_MODEL, LLAMA_MODEL_INI, MAX_ACTIVE_FILTERS } from '../shared/decision-model';
import { parseHTML } from '../shared/utils';
import { classificationJson, copyOrSelect } from './classification-details';
import { displayedMatches } from './filter-actions';

export type AddOutcome = 'added' | 'exists' | 'full' | 'failed';
export const NO_ROOM = 'No room. Remove a filter first.';
const NOT_SAVED = 'Couldn’t save';

export interface PanelHost {
  filters(): readonly string[];
  strict(): readonly string[];
  /** Retained snapshots, oldest first. */
  posts(): readonly FilteredPost[];
  keyOf(post: FilteredPost): string;
  restoreStatus(post: FilteredPost): { pending: boolean; error?: string } | undefined;
  replies(): boolean;
  status(): LocalModelStatus;
  /** The closed line reports the model only while it has something to do. */
  filtering(): boolean;
  add(phrase: string): Promise<AddOutcome>;
  remove(phrase: string): Promise<void>;
  setStrict(phrase: string, strict: boolean): Promise<void>;
  setReplies(on: boolean): Promise<void>;
  restore(post: FilteredPost): Promise<void>;
  /** Asks the worker to look for the model. Never loads it. */
  checkModel(): Promise<void>;
  saveOpen(open: boolean): void;
}

export interface Panel {
  element: HTMLElement;
  /** Redraw soon. Several changes in one task cost one redraw. */
  refresh(): void;
}

const icon = (path: string, size: number) =>
  parseHTML(`<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`);
const ROPE = '<path d="M5 5v14M19 5v14M3 19h4M17 19h4M5 7c2 7 12 7 14 0"/>';
export const ropeIcon = (size: number) => icon(ROPE, size);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}
function alertText(): HTMLElement {
  const node = el('span', 'bouncer-error');
  node.setAttribute('role', 'alert');
  return node;
}
function setText(node: Element, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** Keep surviving nodes in place, so a redraw never eats a click, a focus or a draft. */
function place(parent: Element, nodes: Element[]): void {
  const keep = new Set(nodes);
  for (const child of Array.from(parent.children)) if (!keep.has(child)) child.remove();
  let next = parent.firstElementChild;
  for (const node of nodes) {
    if (node === next) next = next.nextElementSibling;
    else parent.insertBefore(node, next);
  }
}

function authorName(author: string, handle: string | null): string {
  // The author field can carry "Name@handle · time" in one string.
  const at = handle ? author.indexOf(handle) : -1;
  return (at > 0 ? author.slice(0, at) : author) || handle || '';
}

const sanitized = (html: string) => DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });

/** The post as X showed it: formatted text, quote and pictures. */
function postContent(snapshot: FilteredPost): Element[] {
  const { post, evaluationText } = snapshot;
  const parts: Element[] = [];
  const text = el('div', 'bouncer-text');
  if (post.textHtml) text.replaceChildren(sanitized(post.textHtml));
  // X clips long posts in the feed. Bouncer judged the whole text, so show that.
  const shown = text.textContent.trim();
  if (!shown || (shown.endsWith('…') && !evaluationText.trim().endsWith('…'))) {
    if (evaluationText) text.textContent = evaluationText;
  }
  if (text.hasChildNodes()) parts.push(text);
  if (post.quote) {
    const quote = el('div', 'bouncer-quote');
    quote.append(el('b', '', authorName(post.quote.author, post.quote.handle)));
    if (post.quote.textHtml) {
      const body = el('div');
      body.replaceChildren(sanitized(post.quote.textHtml));
      quote.append(body);
    }
    parts.push(quote);
  }
  if (post.imageUrls?.length && !post.mediaBlurred) {
    const media = el('div', 'bouncer-media');
    for (const url of post.imageUrls) {
      const image = el('img');
      image.src = url;
      image.alt = '';
      image.loading = 'lazy';
      media.append(image);
    }
    parts.push(media);
  }
  return parts;
}

interface PostRow { element: HTMLElement; update(post: FilteredPost, open: boolean): void }
interface FilterRow { element: HTMLElement; row: HTMLButtonElement; update(count: number, strict: boolean, open: boolean): void; posts: HTMLElement }

export function createPanel(host: PanelHost, initiallyOpen: boolean): Panel {
  let open = initiallyOpen;
  let section: { filter: string } | 'all' | null = null;
  let openPost: string | null = null;
  let adding = false;
  let checking = false;
  let checkFailed = false;
  const filterRows = new Map<string, FilterRow>();
  let postRows = new Map<string, PostRow>();

  const element = el('div', 'bouncer-box');
  const card = el('div', 'bouncer-card');
  element.append(card);

  // ---- The line ----
  const line = button('bouncer-line', '', () => {
    open = !open;
    show(null);
    host.saveOpen(open);
    if (open) check();
  });
  const lineDot = el('i', 'bouncer-dot');
  const lineText = el('span');
  line.append(ropeIcon(17), lineDot, lineText, icon('<path d="M6 9l6 6 6-6"/>', 15));

  // ---- The list ----
  const body = el('div', 'bouncer-body');
  const list = el('div', 'bouncer-list');
  const back = button('bouncer-back', '', () => show(null));
  back.append(icon('<path d="M14 5l-7 7 7 7"/>', 15), 'Hidden');
  const allPosts = el('div', 'bouncer-posts');

  const form = el('form', 'bouncer-add');
  const input = el('input');
  input.type = 'text';
  input.autocomplete = 'off';
  const limit = el('span', 'bouncer-muted', `${MAX_ACTIVE_FILTERS} of ${MAX_ACTIVE_FILTERS}`);
  const addError = alertText();
  const plus = el('span', 'bouncer-plus', '+');
  plus.setAttribute('aria-hidden', 'true');
  form.append(plus, input, limit, addError);

  async function add(phrases: string[]): Promise<void> {
    if (adding || !phrases.length) return;
    adding = true;
    const draft = input.value;
    addError.textContent = '';
    try {
      for (let index = 0; index < phrases.length; index++) {
        const outcome = await host.add(phrases[index]);
        if (outcome === 'full' || outcome === 'failed') {
          if (input.value === draft) input.value = phrases.slice(index).join(', ');
          addError.textContent = outcome === 'full' ? NO_ROOM : NOT_SAVED;
          return;
        }
        // Point at a filter that is already there rather than ignore the typing.
        if (outcome === 'exists') section = { filter: phrases[index] };
      }
      if (input.value === draft) input.value = '';
    } finally {
      adding = false;
      render();
    }
  }
  const submit = () => { void add([input.value.trim()].filter(Boolean)); };
  form.addEventListener('submit', event => { event.preventDefault(); submit(); });
  input.addEventListener('keydown', event => {
    if (event.key !== ',' || event.isComposing) return;
    event.preventDefault();
    submit();
  });
  input.addEventListener('input', () => { addError.textContent = ''; });
  input.addEventListener('paste', event => {
    const pasted = event.clipboardData?.getData('text') ?? '';
    if (!pasted.includes(',')) return;
    event.preventDefault();
    void add(pasted.split(',').map(phrase => phrase.trim()).filter(Boolean));
  });

  // ---- Model status, only while something is wrong ----
  const status = el('div', 'bouncer-status');
  const statusDot = el('i', 'bouncer-dot');
  const statusText = el('span');
  statusText.setAttribute('role', 'status');
  const statusLabel = el('span', 'bouncer-status-label');
  statusLabel.append(statusDot, statusText);
  const again = button('bouncer-button', 'Check again', check);
  const setup = el('div', 'bouncer-setup');
  status.append(statusLabel, again, setup);

  // ---- Footer ----
  const total = button('bouncer-total', '', () => show(section === 'all' ? null : 'all'));
  const repliesError = alertText();
  const repliesLabel = el('span', 'bouncer-muted', 'Replies');
  const replies = button('bouncer-switch', '', () => {
    repliesError.textContent = '';
    host.setReplies(!host.replies()).catch(() => { repliesError.textContent = NOT_SAVED; });
  });
  replies.setAttribute('role', 'switch');
  replies.setAttribute('aria-label', 'Filter replies');
  const foot = el('div', 'bouncer-foot');
  foot.append(total, repliesError, repliesLabel, replies);
  body.append(list, status, foot);
  card.append(line, body);

  function show(next: typeof section): void {
    section = next;
    openPost = null;
    render();
  }

  function check(): void {
    if (checking) return;
    checking = true;
    render();
    host.checkModel().then(() => { checkFailed = false; }, () => { checkFailed = true; })
      .finally(() => { checking = false; render(); });
  }

  function createFilterRow(phrase: string): FilterRow {
    const wrapper = el('div', 'bouncer-filter');
    wrapper.dataset.filter = phrase;
    const row = button('bouncer-row', '', () => {
      show(section !== 'all' && section?.filter === phrase ? null : { filter: phrase });
    });
    const level = el('span', 'bouncer-muted');
    const count = el('span', 'bouncer-count');
    row.append(el('span', 'bouncer-name', phrase), level, count);

    const inner = el('div', 'bouncer-inner');
    const controls = el('div', 'bouncer-controls');
    const error = alertText();
    const group = el('span', 'bouncer-levels');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Strictness');
    let saving = false;
    const save = (action: () => Promise<void>) => {
      if (saving) return;
      saving = true;
      error.textContent = '';
      action().catch(() => { error.textContent = NOT_SAVED; }).finally(() => { saving = false; });
    };
    const levels = [false, true].map(strict => {
      const choice = button('', strict ? 'Strict' : 'Standard', () => {
        if (host.strict().includes(phrase) !== strict) save(() => host.setStrict(phrase, strict));
      });
      choice.dataset.strictness = strict ? 'strict' : 'standard';
      group.append(choice);
      return choice;
    });
    controls.append(group, error, button('bouncer-remove', 'Remove', () => save(() => host.remove(phrase))));
    const posts = el('div', 'bouncer-posts');
    inner.append(controls, posts);
    wrapper.append(row, inner);
    return {
      element: wrapper, row, posts,
      update(hidden, strict, unfolded) {
        if (!unfolded) error.textContent = '';
        wrapper.classList.toggle('open', unfolded);
        row.setAttribute('aria-expanded', String(unfolded));
        setText(level, strict && !unfolded ? 'Strict' : '');
        setText(count, hidden ? String(hidden) : '');
        levels[0].setAttribute('aria-pressed', String(!strict));
        levels[1].setAttribute('aria-pressed', String(strict));
        inner.hidden = !unfolded;
      },
    };
  }

  function createPostRow(key: string): PostRow {
    let post: FilteredPost | undefined;
    const wrapper = el('div', 'bouncer-post');
    wrapper.dataset.key = key;
    const name = el('b');
    const snippet = el('span');
    const toggle = button('bouncer-post-toggle', '', () => {
      openPost = openPost === key ? null : key;
      render();
    });
    toggle.append(name, snippet);
    const time = el('a', 'bouncer-muted');
    const error = alertText();
    const restore = button('bouncer-button bouncer-restore', 'Restore', () => {
      if (post) host.restore(post).catch(err => console.error('[Bouncer] Restore failed:', err));
    });
    const detail = el('div', 'bouncer-detail');
    const content = el('div', 'bouncer-content');
    const scores = el('div', 'bouncer-scores');
    const actions = el('div', 'bouncer-actions');
    const copy = button('bouncer-button', 'Copy details', () => {
      if (!post) return;
      void copyText(copy, classificationJson(post.classification, post.post.postUrl, host.strict()), detail);
    });
    detail.append(content, scores, actions);
    let drawn: FilteredPost['post'] | undefined;
    return {
      element: wrapper,
      update(next, unfolded) {
        post = next;
        const source = next.post;
        setText(name, authorName(source.author, source.handle));
        setText(snippet, unfolded ? '' : next.evaluationText);
        wrapper.classList.toggle('open', unfolded);
        toggle.setAttribute('aria-expanded', String(unfolded));
        const restoring = host.restoreStatus(next);
        setText(error, restoring?.error ? 'Failed' : '');
        setText(restore, restoring?.error ? 'Retry' : 'Restore');
        restore.classList.toggle('failed', !!restoring?.error);
        // Not `disabled`: that would drop keyboard focus while saving.
        restore.setAttribute('aria-disabled', String(!!restoring?.pending));
        if (!unfolded) {
          place(wrapper, [toggle, error, restore]);
          return;
        }
        if (source.postUrl) time.href = source.postUrl;
        setText(time, source.timeText || source.handle || '');
        if (drawn !== source) {
          drawn = source;
          content.replaceChildren(...postContent(next));
        }
        renderScores(scores, next, host.strict());
        place(actions, [restore, copy, error]);
        place(wrapper, source.postUrl ? [toggle, time, detail] : [toggle, detail]);
      },
    };
  }

  /** Newest first, and only the rows of whatever is unfolded exist. */
  function renderPosts(container: Element, posts: FilteredPost[], used: Map<string, PostRow>): void {
    if (!posts.length) {
      container.replaceChildren(el('div', 'bouncer-none', '0 hidden'));
      return;
    }
    place(container, posts.map(post => {
      const key = host.keyOf(post);
      const row = postRows.get(key) ?? createPostRow(key);
      used.set(key, row);
      row.update(post, openPost === key);
      return row.element;
    }));
  }

  function renderStatus(): void {
    const current = host.status();
    const { state } = current;
    const failed = checkFailed && state !== 'ready';
    const busy = checking || (state === 'checking' && !failed);
    const text = busy ? 'Checking' : failed ? 'Couldn’t check' : statusLabels[state];
    status.hidden = state === 'ready';
    statusDot.className = `bouncer-dot ${busy ? 'busy' : 'off'}`;
    setText(statusText, text);
    statusLabel.title = !busy && state === 'error' ? current.message : '';
    again.hidden = busy;
    const step = ['unavailable', 'missing_model', 'settings_required'].indexOf(state);
    setup.hidden = step < 0;
    if (step >= 0 && setup.dataset.step !== String(step)) {
      setup.dataset.step = String(step);
      setup.replaceChildren(...setupSteps(step, setup));
    }
  }

  function renderLine(): void {
    const { state } = host.status();
    const quiet = open || state === 'ready' || !host.filtering();
    lineDot.hidden = quiet;
    lineDot.className = `bouncer-dot ${state === 'checking' ? 'busy' : 'off'}`;
    const text = quiet ? `${host.posts().length} hidden` : statusLabels[state];
    setText(lineText, open ? 'Bouncer' : text);
    line.setAttribute('aria-expanded', String(open));
    line.setAttribute('aria-label', open ? 'Bouncer' : `Bouncer: ${text}`);
  }

  function render(): void {
    const focused = element.contains(document.activeElement);
    // Posts are hidden while the list is being read. Hold the row in use where
    // it is, or the click lands on its neighbour.
    const held = list.querySelector<HTMLElement>('.bouncer-post:hover')
      ?? list.querySelector<HTMLElement>('.bouncer-post:focus-within')
      ?? list.querySelector<HTMLElement>('.bouncer-post.open');
    const heldAt = held?.offsetTop ?? 0;
    renderLine();
    card.classList.toggle('open', open);
    body.hidden = !open;
    if (!open) {
      section = openPost = null;
      postRows.clear();
      filterRows.clear();
      list.replaceChildren();
      return;
    }
    const filters = host.filters();
    if (section && section !== 'all' && !filters.includes(section.filter)) section = openPost = null;
    const newest = [...host.posts()].reverse();
    const used = new Map<string, PostRow>();
    if (section === 'all') {
      renderPosts(allPosts, newest, used);
      place(list, [back, allPosts]);
    } else {
      const counts = new Map<string, number>();
      for (const post of newest) for (const match of displayedMatches(post)) counts.set(match, (counts.get(match) ?? 0) + 1);
      for (const phrase of filterRows.keys()) if (!filters.includes(phrase)) filterRows.delete(phrase);
      const rows = filters.map(phrase => {
        const row = filterRows.get(phrase) ?? createFilterRow(phrase);
        filterRows.set(phrase, row);
        const unfolded = !!section && section !== 'all' && section.filter === phrase;
        row.update(counts.get(phrase) ?? 0, host.strict().includes(phrase), unfolded);
        if (unfolded) renderPosts(row.posts, newest.filter(post => displayedMatches(post).includes(phrase)), used);
        else row.posts.replaceChildren();
        return row.element;
      });
      const full = filters.length >= MAX_ACTIVE_FILTERS;
      input.disabled = full;
      input.setAttribute('aria-label', full ? 'Ten filters is the limit' : 'New filter');
      limit.hidden = !full;
      place(list, [...rows, form]);
    }
    postRows = used;
    if (openPost && !used.has(openPost)) openPost = null;
    if (held?.isConnected) list.scrollTop += held.offsetTop - heldAt;

    renderStatus();
    setText(total, `${newest.length} hidden`);
    total.setAttribute('aria-expanded', String(section === 'all'));
    replies.setAttribute('aria-checked', String(host.replies()));

    // Restoring or removing takes the focused control away. Stay in the box.
    if (focused && !element.contains(document.activeElement)) {
      const nearest = section === 'all' ? back
        : section ? filterRows.get(section.filter)?.row : input.disabled ? line : input;
      nearest?.focus({ preventScroll: true });
    }
  }

  element.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || (!openPost && !section)) return;
    event.preventDefault();
    event.stopPropagation();
    if (openPost) { openPost = null; render(); } else show(null);
  });

  let queued = false;
  render();
  if (open) check();
  return {
    element,
    refresh() {
      if (queued) return;
      queued = true;
      queueMicrotask(() => { queued = false; render(); });
    },
  };
}

const statusLabels: Record<LocalModelStatus['state'], string> = {
  checking: 'Checking',
  ready: '',
  unavailable: 'Llama.app is closed',
  missing_model: `${DECISION_MODEL.label} isn’t installed`,
  settings_required: 'Settings needed',
  error: 'A post wasn’t checked',
};

async function copyText(source: HTMLButtonElement, text: string, fallbackHost: Element): Promise<void> {
  if (!await copyOrSelect(text, fallbackHost)) return;
  const label = source.dataset.label ??= source.textContent;
  source.textContent = 'Copied';
  setTimeout(() => { source.textContent = label; }, 1400);
}

/** Bouncer can only know the later steps once Llama.app answers. */
function setupSteps(at: number, fallbackHost: Element): Element[] {
  const file = el('code', '', 'models.user.ini');
  const steps: { label: string | Element; copy?: [string, string] }[] = [
    { label: 'Llama.app open' },
    { label: `${DECISION_MODEL.label} installed`, copy: ['Copy command', `hf download ${DECISION_MODEL.repository} ${DECISION_MODEL.fileName}`] },
    { label: file, copy: ['Copy settings', LLAMA_MODEL_INI] },
  ];
  return steps.map(({ label, copy }, index) => {
    const step = el('div');
    const mark = el('i', index < at ? 'done' : index === at ? 'now' : '', index < at ? '✓' : index === at ? '!' : '?');
    step.append(mark, label);
    if (index === at && copy) {
      const [name, text] = copy;
      const action = button('bouncer-button', name, () => { void copyText(action, text, fallbackHost); });
      step.append(action);
    }
    return step;
  });
}

function renderScores(container: HTMLElement, post: FilteredPost, strict: readonly string[]): void {
  const { scores } = decideMatches(post.classification?.scores ?? [], post.classification?.textSent, strict);
  container.hidden = !scores.length;
  container.replaceChildren(...scores.flatMap(({ label, score, cutoff, matched }) => {
    const state = matched ? 'matched' : '';
    const name = el('span', `bouncer-name ${state}`, label);
    name.title = label;
    const bar = el('span', `bouncer-bar ${state}`);
    const fill = el('i');
    fill.style.width = `${score * 100}%`;
    const tick = el('u');
    tick.style.left = `${cutoff * 100}%`;
    bar.append(fill, tick);
    return [name, bar, el('span', `bouncer-score ${state}`, `${score.toFixed(2)} / ${cutoff.toFixed(2)}`)];
  }));
}
