// Bouncer's controls on X: the panel's placement and data, Bounce, Restore, theming

import { escapeHtml, formatPostForEvaluation, parseHTML } from '../shared/utils';
import { decideMatches, ownWords, MAX_ACTIVE_FILTERS, MAX_FILTERS_CHARACTERS } from '../shared/decision-model';
import type { ClassificationDetails, ContentUIDeps, FilteredPost, PostContent, LocalModelStatus } from '../types';
import { createBounceMenu } from './bounce-menu';
import { createClassificationDetails } from './classification-details';
import { createPanel, NO_ROOM, ropeIcon, type AddOutcome, type Panel } from './panel';
import { normalizeLocalModelStatus } from '../shared/engine-status-view';
import { getStorage, getDescriptions, setStorage } from '../shared/storage';
import {
  tooltipContentMaxHeight,
  tooltipHorizontalPosition,
  tooltipVerticalPosition,
} from './geometry';
import { cancelScheduledFilteredHide, hasScheduledFilteredHide, restoreFilteredContainer, scheduleFilteredHide } from './dom-state';
import {
  currentPostDecision, displayedMatches, forgetPostDecision, getPostDecision, hasScoresForFilters,
  isPostIdentityCurrent, postIdentity, rememberPostDecision, survivingMatches,
  type LivePostDecision,
} from './filter-actions';

// Dependencies (set by initUI from index.ts)
let _deps: ContentUIDeps;

export function initUI(deps: ContentUIDeps) {
  _deps = deps;

  // An extension reload injects this script again into an open tab. Remove the
  // boxes the previous version left; its script can no longer reach the worker.
  document.querySelectorAll(
    '.bouncer-box, .bouncer-box-spacer, .filter-phrases-sidebar, .filter-phrases-sidebar-spacer, .filter-phrases-bottom, .filter-phrases-mobile, .filter-strictness-popover, .bouncer-model-status'
  ).forEach(el => el.remove());

  // Register the single page-wide tooltip-dismissal listener (replaces a
  // per-post capture-phase listener that used to accumulate with each post).
  setupBounceTooltipCloser();
}

// ==================== UI State ====================

// Filtered posts storage
const MAX_FILTERED_POSTS = 500;
const filteredPosts: FilteredPost[] = [];
const filteredPostKeys = new Set<string>();
const filteredKeyByArticle = new WeakMap<HTMLElement, string>();
interface RestoreStatus {
  pending: boolean;
  error?: string;
}
// Status contains no DOM nodes or snapshot references. It survives row
// replacement only while the corresponding snapshot remains retained.
const filteredRestoreStatuses = new WeakMap<FilteredPost, RestoreStatus>();
let reconciledFilterPhrases: string[] | undefined;
let strictFilterPhrases: readonly string[] = [];
let savedFilterPhrases: readonly string[] = [];
let phraseSyncRead = 0;

export function getStrictFilterPhrases(): readonly string[] { return strictFilterPhrases; }

type PostReasoning = ReturnType<ContentUIDeps['postReasonings']['get']>;
interface SettledPostDecision {
  decision?: LivePostDecision;
  reasoning?: PostReasoning;
}
interface DecisionPersistence {
  state: 'extracting' | 'writing' | 'committed' | 'canceled' | 'failed';
  settled: Promise<void>;
  result?: SettledPostDecision;
  previousDecision?: LivePostDecision;
  previousReasoning?: PostReasoning;
}
type ExplicitPostDecision = LivePostDecision & { persistence?: DecisionPersistence };

function completeDecisionPersistence(persistence: DecisionPersistence, state: 'committed' | 'canceled' | 'failed', result: SettledPostDecision): void {
  let decision = result.decision;
  // Provisional manual ownership can delay the automatic rule-edit handling.
  // Recheck its predecessor against the latest observed rules after all awaits,
  // including outcomes retained by an earlier failed reservation.
  const scores = result.reasoning?.scores?.filter(({ label }) => reconciledFilterPhrases?.includes(label));
  if (decision && !decision.userOverride && scores?.length) {
    const judged = decideMatches(scores, result.reasoning?.textSent, strictFilterPhrases);
    decision = { ...decision, shouldHide: judged.shouldHide, matches: judged.matches };
    result = { ...result, reasoning: { ...result.reasoning!, scores, shouldHide: judged.shouldHide,
      matches: judged.matches, category: judged.matches.join(', ') || null,
      reasoning: judged.shouldHide ? `Matched: ${judged.matches.join(', ')}` : 'No matching filters' } };
  } else if (decision?.shouldHide && !decision.userOverride && reconciledFilterPhrases) {
    const matches = survivingMatches(decision.matches, reconciledFilterPhrases);
    decision = { ...decision, shouldHide: !!matches?.length, matches: matches ?? undefined };
    result = { ...result, reasoning: matches?.length && result.reasoning
      ? { ...result.reasoning, matches, category: matches.join(', ') }
      : undefined };
  }
  persistence.result = {
    ...result,
    // Settled outcomes contain no action lineage, so retries cannot retain an
    // ever-growing chain of completed reservations and provisional Bounces.
    decision: decision ? { identity: decision.identity, shouldHide: decision.shouldHide, matches: decision.matches ? [...decision.matches] : undefined, userOverride: decision.userOverride, evaluationText: decision.evaluationText } : undefined,
  };
  persistence.state = state;
  delete persistence.previousDecision;
  delete persistence.previousReasoning;
}

async function settledPostDecision(decision: LivePostDecision | undefined, reasoning: PostReasoning): Promise<SettledPostDecision> {
  while (decision) {
    const persistence = (decision as ExplicitPostDecision).persistence;
    if (!persistence) return { decision, reasoning };
    if (persistence.state === 'writing') await persistence.settled;
    if (persistence.result) return persistence.result;
    // Extraction has not written anything; a later explicit action abandons
    // this provisional Bounce and falls back to its actual predecessor.
    reasoning = persistence.previousReasoning;
    decision = persistence.previousDecision;
  }
  return { reasoning };
}

let panel: Panel | null = null;

let activePopup: HTMLElement | null = null;
let activePopupArticle: HTMLElement | null = null;
// Persists across in-place re-renders so the user's tab selection isn't lost
// when a late-arriving detectorResponse triggers a refresh.
let activePopupTab: string | null = null;
const bounceTooltipCleanup = new WeakMap<HTMLElement, () => void>();

function removeBounceTooltip(tooltip: Element): void {
  if (tooltip instanceof HTMLElement) {
    bounceTooltipCleanup.get(tooltip)?.();
    bounceTooltipCleanup.delete(tooltip);
  }
  tooltip.remove();
}

// ==================== State Accessors ====================

export function getFilteredPosts() { return filteredPosts; }

// ==================== Filtered Posts ====================

export function clearFilteredPosts() {
  filteredPosts.forEach(post => filteredRestoreStatuses.delete(post));
  filteredPosts.length = 0;
  filteredPostKeys.clear();
  panel?.refresh();
}

function filteredPostKey(post: FilteredPost): string {
  return post.post.postUrl || post.evaluationText.substring(0, 200);
}

// With reply filtering off there is no automatic cache lookup on remount.
export function reattachManualHide(article: HTMLElement, decision?: ExplicitPostDecision): boolean {
  const { adapter } = _deps;
  if (decision) {
    if (!decision.userOverride || !decision.shouldHide) return false;
    // Pause and the composer release the row but keep its live decision.
    // Never collapse a pending Bounce before its durable write succeeds.
    if (adapter.virtualized && (!decision.persistence || decision.persistence.state === 'committed')
        && !hasScheduledFilteredHide(article) && !adapter.getPostContainer(article).dataset.filteredByExtension) {
      hidePost(article);
    }
    return true;
  }
  if (!adapter.virtualized) return false;
  // x-web stores a Bounce snapshot only after the write commits. A remount
  // can replace the article even before the fade installs its permalink rule.
  const url = adapter.getPostUrl(article);
  if (!url || !filteredPostKeys.has(url)) return false;
  const snapshot = filteredPosts.find(post => post.post.postUrl === url);
  if (!snapshot?.userOverride) return false;
  const { matches, evaluationText, reasoning, category } = snapshot;
  filteredKeyByArticle.set(article, url);
  rememberPostDecision(article, {
    identity: postIdentity(adapter, article), shouldHide: true, userOverride: true, matches, evaluationText,
  });
  _deps.postReasonings.set(article, { shouldHide: true, userOverride: true, matches, reasoning, category });
  hidePost(article);
  return true;
}

export function removeFilteredPostForArticle(article: HTMLElement, refresh = true): void {
  const content = _deps.extractPostContent(article);
  const key = filteredKeyByArticle.get(article)
    || content.postUrl || formatPostForEvaluation(content).substring(0, 200);
  const index = filteredPosts.findIndex(post => filteredPostKey(post) === key);
  if (index !== -1) {
    filteredRestoreStatuses.delete(filteredPosts[index]);
    filteredPosts.splice(index, 1);
  }
  filteredPostKeys.delete(key);
  // Bulk edits release once after all live and detached decisions settle.
  if (refresh) _deps.adapter.releaseHiddenPosts?.(url => url === key);
  filteredKeyByArticle.delete(article);
  if (index !== -1 && refresh) panel?.refresh();
}

export function resetPostForRecycling(article: HTMLElement): void {
  restoreFilteredContainer(_deps.adapter.getPostContainer(article), article);
  forgetPostDecision(article);
  // Reusing a virtual row doesn't revoke the old post's panel entry or
  // permalink rule. A subsequent Restore still targets the old post.
  if (_deps.adapter.virtualized) filteredKeyByArticle.delete(article);
  else removeFilteredPostForArticle(article);
  postDetectorStates.delete(article);
  _deps.postReasonings.delete(article);
  _deps.processedPosts.delete(article);
  _deps.pendingPosts.delete(article);
  clearPendingDimTimer(article);
  article.removeAttribute('data-ff-pending');
  delete article.dataset.pendingStartTime;
  article.querySelector('.post-verification-bar')?.remove();
}

// A rule edit also rejudges detached snapshots. Keep surviving live hides
// even if the corresponding snapshot was evicted from the bounded panel.
function releaseUnmatchedPermalinks(posts: HTMLElement[]) {
  const { adapter } = _deps;
  if (!adapter.virtualized) return;
  const retained = new Set(filteredPostKeys);
  for (const article of posts) {
    if (!currentPostDecision(adapter, article)?.shouldHide) continue;
    const url = adapter.getPostUrl(article);
    if (url) retained.add(url);
  }
  adapter.releaseHiddenPosts?.(url => !retained.has(url));
}

/** Reconcile every live hiding unit, including adapter-hidden thread siblings. */
export function reconcileFilterChanges(phrases: string[], processRestoredPosts = true): void {
  reconciledFilterPhrases = [...phrases];
  const posts = _deps.findPosts();
  const liveContainers = new Set(posts.map(article => _deps.adapter.getPostContainer(article)));
  let shouldProcessRestoredPosts = false;
  for (const article of posts) {
    const container = _deps.adapter.getPostContainer(article);
    const decision = currentPostDecision(_deps.adapter, article);
    if (decision?.userOverride) continue;
    const hidden = container.dataset.filteredByExtension === 'true' || hasScheduledFilteredHide(article);
    if (!decision?.shouldHide && !hidden) continue;
    const matches = decision?.shouldHide ? survivingMatches(decision.matches, phrases) : null;
    if (matches?.length) {
      rememberPostDecision(article, { ...decision!, matches });
      if (hasScheduledFilteredHide(article)) {
        cancelScheduledFilteredHide(article);
        hidePost(article);
      }
      const stored = _deps.postReasonings.get(article);
      if (stored) Object.assign(stored, { matches, category: matches.join(', ') });
      const detectors = postDetectorStates.get(article);
      detectors?.byName.forEach(state => {
        if (state.shouldHide) Object.assign(state, { matches: [...matches], category: matches.join(', ') });
      });
      refreshActivePopupIfFor(article);
      continue;
    }
    restoreFilteredContainer(container, article);
    forgetPostDecision(article);
    _deps.processedPosts.delete(article);
    _deps.postReasonings.delete(article);
    postDetectorStates.delete(article);
    removeFilteredPostForArticle(article, false);
    markPostVerified(article);
    if (matches === null) shouldProcessRestoredPosts = true;
    refreshActivePopupIfFor(article);
  }
  // A virtualized cell can temporarily have no article. Its Bouncer marker is
  // sufficient authority to restore it; newly mounted content is observed later.
  document.querySelectorAll<HTMLElement>('[data-filtered-by-extension="true"]').forEach(container => {
    if (!liveContainers.has(container)) {
      restoreFilteredContainer(container);
    }
  });
  for (let index = filteredPosts.length - 1; index >= 0; index--) {
    const post = filteredPosts[index];
    if (post.userOverride) continue;
    const matches = survivingMatches(post.matches, phrases);
    if (matches?.length) {
      post.matches = matches;
      post.category = matches.join(', ');
    } else {
      filteredRestoreStatuses.delete(post);
      filteredPosts.splice(index, 1);
      filteredPostKeys.delete(filteredPostKey(post));
    }
  }
  releaseUnmatchedPermalinks(posts);
  panel?.refresh();
  if (shouldProcessRestoredPosts && processRestoredPosts) _deps.processExistingPosts();
}

/** Apply a level edit to retained probabilities, including posts currently visible. */
export function reconcileFilterStrictness(phrases: string[], strictPhrases: readonly string[], posts: HTMLElement[] = _deps.findPosts()): void {
  reconciledFilterPhrases = [...phrases];
  strictFilterPhrases = [...strictPhrases];
  const hides: HTMLElement[] = [];
  for (const article of posts) {
    const decision = currentPostDecision(_deps.adapter, article);
    if (decision?.userOverride) continue;
    const stored = _deps.postReasonings.get(article);
    // A removal leaves usable evidence for every surviving phrase. Retired
    // labels must neither reject that evidence nor participate in its verdict.
    const scores = stored?.scores?.filter(({ label }) => phrases.includes(label));
    const judged = decideMatches(scores ?? [], stored?.textSent, strictFilterPhrases);
    if (decision && stored && scores?.length && (judged.shouldHide || hasScoresForFilters(scores, phrases))) {
      stored.scores = scores;
      Object.assign(stored, { shouldHide: judged.shouldHide, matches: judged.matches, category: judged.matches.join(', ') || null,
        reasoning: judged.shouldHide ? `Matched: ${judged.matches.join(', ')}` : 'No matching filters' });
      rememberPostDecision(article, { ...decision, shouldHide: judged.shouldHide, matches: judged.matches });
      postDetectorStates.delete(article);
      if (judged.shouldHide) {
        const content = _deps.extractPostContent(article);
        storeFilteredPost(article, content, stored.reasoning, stored.rawResponse || '', stored.category || null,
          judged.matches, false, decision.evaluationText || formatPostForEvaluation(content), stored);
        cancelScheduledFilteredHide(article);
        hides.push(article);
      } else {
        restoreFilteredContainer(_deps.adapter.getPostContainer(article), article);
        removeFilteredPostForArticle(article, false);
        if (!stored.isModelError) markPostVerified(article);
      }
      _deps.processedPosts.add(article);
      refreshActivePopupIfFor(article);
    } else {
      // A nonmatching partial vector cannot rule out the missing filters.
      // Preserve pending/error UI while the worker supplies the missing evidence.
      restoreFilteredContainer(_deps.adapter.getPostContainer(article), article);
      forgetPostDecision(article);
      _deps.processedPosts.delete(article);
      if (!_deps.pendingPosts.has(article) && !stored?.isModelError && !article.classList.contains('ff-error')) {
        _deps.postReasonings.delete(article);
        postDetectorStates.delete(article);
        markPostVerified(article);
      }
      removeFilteredPostForArticle(article, false);
      refreshActivePopupIfFor(article);
    }
  }
  // Restore/release individual replies before applying their parents' thread
  // hides, just as a fresh evaluation would. Explicit restores remain exempt.
  hides.forEach(hidePost);
  for (let index = filteredPosts.length - 1; index >= 0; index--) {
    const post = filteredPosts[index];
    if (post.userOverride) continue;
    const classification = post.classification;
    const scores = classification?.scores?.filter(({ label }) => phrases.includes(label));
    const judged = decideMatches(scores ?? [], classification?.textSent, strictFilterPhrases);
    if (classification) classification.scores = scores;
    if (judged.shouldHide) {
      post.matches = judged.matches;
      post.category = judged.matches.join(', ');
      post.reasoning = `Matched: ${judged.matches.join(', ')}`;
    } else {
      filteredRestoreStatuses.delete(post);
      filteredPosts.splice(index, 1);
      filteredPostKeys.delete(filteredPostKey(post));
    }
  }
  releaseUnmatchedPermalinks(posts);
  panel?.refresh();
  syncFilterPhrases();
}

// ==================== Theme ====================

export function updateTheme() {
  const theme = _deps.adapter.getThemeMode();
  const root = document.documentElement.classList;
  if (!root.contains(`twitter-${theme}`)) {
    root.remove('twitter-light', 'twitter-dim', 'twitter-dark');
    root.add(`twitter-${theme}`);
  }
}

// ==================== Panel Placement ====================

// Mirrors Twitter's fixed search-bar pattern. The filter box is `position: fixed`
// so it doesn't scroll with the page; we set width/left inline to match the
// sidebar wrapper, and add a sibling spacer whose height tracks the filter box
// so flow content (Premium, News) doesn't slide under us at scroll=0.
function setupFixedInWrapper(filterBox: HTMLElement, wrapper: HTMLElement): () => void {
  const spacer = document.createElement('div');
  spacer.className = 'bouncer-box-spacer';
  spacer.setAttribute('aria-hidden', 'true');
  filterBox.after(spacer);

  // Spacer is box height + the 16px X leaves between cards. On Home, Twitter's search-bar
  // placeholder sits in flow above the box and absorbs the area between the
  // viewport top and the box's `top: 70px`; on Explore there's no placeholder
  // so we reserve ~70px more ourselves. Probe `hasSearchBar` live so SPA
  // navigation between Home and Explore swaps the gap correctly (the
  // wrapper-childList observer below re-runs this when Twitter mutates).
  const syncSpacerHeight = () => {
    const hasSearchBar = !!wrapper.querySelector('[data-testid="SearchBox_Search_Input"]');
    const gapBelow = hasSearchBar ? 33 : 103;
    spacer.style.height = `${filterBox.offsetHeight + gapBelow}px`;
  };
  const syncBoxPosition = () => {
    const rect = wrapper.getBoundingClientRect();
    filterBox.style.left = `${rect.left}px`;
    filterBox.style.width = `${rect.width}px`;
    // Wrapper's vertical position relative to viewport can change too (window
    // resize, header collapse), which affects the spacer height calculation.
    syncSpacerHeight();
  };
  syncSpacerHeight();
  syncBoxPosition();
  // Layout may not have settled when we measure synchronously inside a
  // MutationObserver callback (e.g. during SPA navigation, the box's content
  // hasn't laid out yet so its bounding-rect height is 0). Re-measure once a
  // frame after the browser has a chance to do layout.
  requestAnimationFrame(syncSpacerHeight);

  const boxResize = new ResizeObserver(syncSpacerHeight);
  boxResize.observe(filterBox);
  const wrapperResize = new ResizeObserver(syncBoxPosition);
  wrapperResize.observe(wrapper);
  // Wrapper's `left` can change without its size changing (window resize that
  // doesn't change the sidebar width but shifts it horizontally, e.g. when
  // the primary column gets narrower). Listen for window resize too.
  window.addEventListener('resize', syncBoxPosition);

  // Twitter populates the wrapper asynchronously on SPA navigation (e.g.
  // Home → Explore → Home), so siblings can appear or disappear around our
  // spacer after we've sized it. Re-sync, or news/premium content peeks under
  // the box.
  const siblings = new MutationObserver(syncSpacerHeight);
  siblings.observe(wrapper, { childList: true });
  return () => {
    boxResize.disconnect();
    wrapperResize.disconnect();
    siblings.disconnect();
    window.removeEventListener('resize', syncBoxPosition);
    spacer.remove();
    filterBox.style.left = filterBox.style.width = '';
  };
}

// Twitter's right-sidebar wrapper that holds the scrolling content (Premium,
// News, Trending). On the Home page it also contains the fixed search bar at
// the top; on Explore the search bar lives in the main column instead, but the
// same wrapper is still the first child of sidebarContent. Returns the first
// non-Bouncer child of sidebarContent.
function findSidebarWrapper(sidebarContent: Element): HTMLElement | null {
  for (const child of Array.from(sidebarContent.children)) {
    if (child instanceof HTMLElement
        && !child.classList.contains('bouncer-box')) {
      return child;
    }
  }
  return null;
}

let panelHome: 'column' | 'corner' | null = null;
let releaseColumn: (() => void) | undefined;
// X hides its column by width alone, so its visibility is read once per
// column and window size, not on every mutation.
let checkedColumn: { node: Element; visible: boolean } | undefined;
const COLUMN_GRACE_MS = 2000;
let columnWait: 'idle' | 'waiting' | 'over' = 'idle';

/** Create the one box. It keeps what is unfolded while X rebuilds the page around it. */
export function startPanel(open: boolean): void {
  if (panel) return;
  panel = createPanel({
    filters: () => savedFilterPhrases,
    strict: () => strictFilterPhrases,
    posts: () => filteredPosts,
    keyOf: filteredPostKey,
    restoreStatus: post => filteredRestoreStatuses.get(post),
    replies: () => repliesFiltered,
    status: () => modelStatus,
    filtering: () => statusFilteringEnabled && savedFilterPhrases.length > 0,
    add: addFilterPhrase,
    remove: removeFilterPhrase,
    setStrict: setFilterStrictness,
    setReplies: filterReplies => setStorage({ filterReplies }),
    restore: restorePostSnapshot,
    async checkModel() {
      const response: { success?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage({ type: 'getLocalModelStatus' });
      if (!response?.success) throw new Error(response?.error || 'The model check did not complete.');
    },
    saveOpen(panelOpen) {
      setStorage({ panelOpen }).catch(err => console.error('[Bouncer] Failed to remember the panel:', err));
    },
  }, open);
  window.addEventListener('resize', () => { checkedColumn = undefined; placePanel(); });
  placePanel();
  updateTheme();
  syncFilterPhrases();
}

function leaveColumn(): void {
  releaseColumn?.();
  releaseColumn = undefined;
  panel?.element.classList.remove('bouncer-box--in-wrapper', 'bouncer-box--in-flow');
}

function visibleColumn(): Element | null {
  const { sidebar, sidebarContent } = _deps.adapter.selectors;
  const column = document.querySelector(sidebar)?.querySelector(sidebarContent);
  if (!column) return null;
  if (checkedColumn?.node !== column) {
    checkedColumn = { node: column, visible: column.checkVisibility?.() ?? true };
  }
  return checkedColumn.visible ? column : null;
}

/** Put the box under X's search box, or in the corner when X shows no right column. */
export function placePanel(): void {
  if (!panel) return;
  const box = panel.element;
  if (!_deps.adapter.shouldProcessCurrentPage()) {
    leaveColumn();
    box.remove();
    panelHome = null;
    return;
  }
  const column = visibleColumn();
  if (!column) {
    if (panelHome === 'corner' && box.isConnected) return;
    // A wide page is about to draw its column. Don't flash in the corner first.
    if (window.innerWidth > 1024 && columnWait !== 'over') {
      if (columnWait === 'idle') {
        columnWait = 'waiting';
        setTimeout(() => { if (columnWait === 'waiting') { columnWait = 'over'; placePanel(); } }, COLUMN_GRACE_MS);
      }
      return;
    }
    leaveColumn();
    panelHome = 'corner';
    box.style.display = '';
    box.classList.add('bouncer-box--corner');
    document.body.appendChild(box);
    return;
  }
  columnWait = 'idle';
  box.classList.remove('bouncer-box--corner');
  if (_deps.adapter.positionSidebarBox) {
    // The sticky search wrapper can arrive or move after the initial render.
    panelHome = 'column';
    box.classList.add('bouncer-box--in-flow');
    _deps.adapter.positionSidebarBox(box, column);
    return;
  }
  if (panelHome === 'column' && column.contains(box)) return;
  leaveColumn();
  panelHome = 'column';
  const wrapper = findSidebarWrapper(column);
  if (!wrapper) {
    column.insertBefore(box, column.firstChild);
    return;
  }
  // When the wrapper contains Twitter's fixed search bar (Home), insert AFTER
  // the search bar (children[0]) and its 53px spacer (children[1]) — i.e. as
  // the third child, before the Premium card. On Explore the search bar is
  // in the main column, so insert at the top of the wrapper.
  const hasSearchBar = !!wrapper.querySelector('[data-testid="SearchBox_Search_Input"]');
  box.classList.add('bouncer-box--in-wrapper');
  wrapper.insertBefore(box, wrapper.children[hasSearchBar ? 2 : 0] ?? null);
  releaseColumn = setupFixedInWrapper(box, wrapper);
}

// ==================== Filter Phrases ====================

export function syncFilterPhrases() {
  const read = ++phraseSyncRead;
  getDescriptions(_deps.descriptionsKey).then(descriptions => {
    if (read !== phraseSyncRead) return;
    savedFilterPhrases = descriptions;
    panel?.refresh();
  }).catch(err => console.error('[UI] Failed to sync filter phrases:', err));
}

function hasRoomFor(descriptions: string[], phrase: string): boolean {
  return descriptions.includes(phrase) || descriptions.length < MAX_ACTIVE_FILTERS
    && descriptions.reduce((total, value) => total + value.length, phrase.length) <= MAX_FILTERS_CHARACTERS;
}

export async function addFilterPhrase(phrase: string): Promise<AddOutcome> {
  phrase = phrase.trim();
  try {
    const descriptions = await getDescriptions(_deps.descriptionsKey);
    if (descriptions.includes(phrase)) return 'exists';
    if (!phrase || !hasRoomFor(descriptions, phrase)) return phrase ? 'full' : 'failed';
    const response: { success?: boolean; added?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage({
      type: 'addFilterPhrase', siteId: _deps.adapter.siteId, phrase,
    });
    if (!response?.success) throw new Error(response?.error || 'The local filter action did not complete.');
    syncFilterPhrases();
    return response.added ? 'added' : 'exists';
  } catch (err) {
    console.error('[Bouncer] addFilterPhrase error:', err);
    // Another tab can take the last place between the read and the save.
    const latest = await getDescriptions(_deps.descriptionsKey).catch(() => []);
    return hasRoomFor(latest, phrase) ? 'failed' : 'full';
  }
}

async function setFilterStrictness(phrase: string, strict: boolean): Promise<void> {
  const response: { success?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage({
    type: 'setFilterStrictness', siteId: _deps.adapter.siteId, phrase, strict,
  });
  if (!response?.success) throw new Error(response?.error || 'Filter strictness could not be saved.');
}

export async function removeFilterPhrase(phrase: string) {
  const response: { success?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage({
    type: 'removeFilterPhrase', siteId: _deps.adapter.siteId, phrase,
  });
  if (!response?.success) throw new Error(response?.error || 'The local filter action did not complete.');
  syncFilterPhrases();
}

// ==================== Local model status ====================

interface ModelLoadingStorageSnapshot {
  nativeModelStatus?: unknown;
}
interface ModelLoadingCoordinator {
  handleChanges: (changes: Record<string, chrome.storage.StorageChange>) => void;
  finishInitialLoad: (snapshot: ModelLoadingStorageSnapshot) => void;
  getStatus: () => LocalModelStatus;
}

const initialModelStatus = (): LocalModelStatus => ({ state: 'checking', message: '', revision: 0 });
const wasUnavailable = (status: LocalModelStatus | undefined): boolean => !!status
  && ['unavailable', 'missing_model', 'settings_required'].includes(status.state);

/** Listener-before-snapshot initialization retains newer model status revisions. */
export function createModelLoadingCoordinator(
  render: (status: LocalModelStatus) => void,
  processExistingPosts: () => void,
): ModelLoadingCoordinator {
  let currentStatus = initialModelStatus();
  let initialLoadFinished = false;
  const queuedChanges: Array<Record<string, chrome.storage.StorageChange>> = [];
  let lastReprocessedReadyRevision: number | undefined;
  let reprocessWhenReady = false;
  const applyChanges = (changes: Record<string, chrome.storage.StorageChange>, shouldRender: boolean) => {
    const storageChange = changes.nativeModelStatus;
    if (!storageChange) return;
    const next = normalizeLocalModelStatus(storageChange.newValue);
    if (!(next.revision > currentStatus.revision
        || !shouldRender && next.revision === currentStatus.revision && next.state === currentStatus.state)) return;
    const previous = storageChange.oldValue === undefined ? currentStatus : normalizeLocalModelStatus(storageChange.oldValue);
    currentStatus = next;
    if (wasUnavailable(previous) || wasUnavailable(next)) reprocessWhenReady = true;
    if (next.state === 'ready' && reprocessWhenReady) {
      reprocessWhenReady = false;
      if (lastReprocessedReadyRevision !== next.revision) {
        lastReprocessedReadyRevision = next.revision;
        processExistingPosts();
      }
    }
    if (shouldRender) render(currentStatus);
  };
  return {
    handleChanges(changes) {
      if (!initialLoadFinished) { queuedChanges.push(changes); return; }
      applyChanges(changes, true);
    },
    finishInitialLoad(snapshot) {
      if (initialLoadFinished) return;
      currentStatus = snapshot.nativeModelStatus === undefined ? initialModelStatus() : normalizeLocalModelStatus(snapshot.nativeModelStatus);
      reprocessWhenReady = wasUnavailable(currentStatus) || queuedChanges.some(changes => {
        const change = changes.nativeModelStatus;
        return wasUnavailable(normalizeLocalModelStatus(change?.oldValue))
          || wasUnavailable(normalizeLocalModelStatus(change?.newValue));
      });
      for (const changes of queuedChanges) applyChanges(changes, false);
      queuedChanges.length = 0;
      if (currentStatus.state === 'ready' && reprocessWhenReady) {
        reprocessWhenReady = false;
        if (lastReprocessedReadyRevision !== currentStatus.revision) {
          lastReprocessedReadyRevision = currentStatus.revision;
          processExistingPosts();
        }
      }
      initialLoadFinished = true;
      render(currentStatus);
    },
    getStatus: () => currentStatus,
  };
}

let statusFilteringEnabled = true;
let modelStatus = initialModelStatus();
let repliesFiltered = true;

let panelStateInitialized = false;
/** Follow the stored settings the panel shows, and retry posts once the model is back. */
export function initPanelState(): void {
  if (panelStateInitialized) return;
  panelStateInitialized = true;
  let snapshotPending = true;
  const changedContext = new Set<string>();
  const coordinator = createModelLoadingCoordinator(
    status => { modelStatus = status; panel?.refresh(); },
    () => _deps.processExistingPosts(),
  );
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (snapshotPending) Object.keys(changes).forEach(key => changedContext.add(key));
    if (changes.enabled) statusFilteringEnabled = changes.enabled.newValue !== false;
    if (changes.filterReplies) repliesFiltered = changes.filterReplies.newValue !== false;
    coordinator.handleChanges(changes);
    if (changes.enabled || changes.filterReplies) panel?.refresh();
  });
  getStorage(['nativeModelStatus', 'enabled', 'filterReplies'])
    .then(data => {
      if (!changedContext.has('enabled')) statusFilteringEnabled = data.enabled !== false;
      if (!changedContext.has('filterReplies')) repliesFiltered = data.filterReplies !== false;
      snapshotPending = false;
      coordinator.finishInitialLoad(data);
    })
    .catch(err => {
      console.error('[UI] Failed to load panel state:', err);
      snapshotPending = false;
      coordinator.finishInitialLoad({});
    });
}

// ==================== Restore ====================

async function restorePostSnapshot(post: FilteredPost): Promise<void> {
  const key = filteredPostKey(post);
  post = filteredPosts.find(entry => filteredPostKey(entry) === key) || post;
  if (filteredRestoreStatuses.get(post)?.pending) return;
  const targets = _deps.findPosts().filter(article => {
    const content = _deps.extractPostContent(article);
    return post.post.postUrl
      ? _deps.adapter.getPostUrl(article) === post.post.postUrl
      : filteredKeyByArticle.get(article) === key && !!currentPostDecision(_deps.adapter, article)
        || formatPostForEvaluation(content) === post.evaluationText;
  }).map(article => {
    const identity = postIdentity(_deps.adapter, article);
    const decision = getPostDecision(article);
    let settlePersistence!: () => void;
    const persistence: DecisionPersistence = {
      state: 'writing', settled: new Promise(resolve => { settlePersistence = resolve; }),
      previousDecision: decision, previousReasoning: _deps.postReasonings.get(article),
    };
    // Claim this explicit action immediately, while preserving the current
    // hide until persistence succeeds. Earlier canonical lookups must yield.
    const reservation = { identity, shouldHide: decision?.shouldHide ?? true, matches: decision?.matches, userOverride: true, persistence };
    rememberPostDecision(article, reservation);
    return { article, identity, persistence, settlePersistence, restoreDecision: getPostDecision(article) };
  });
  const status: RestoreStatus = { pending: true };
  filteredRestoreStatuses.set(post, status);
  panel?.refresh();
  try {
    const response: { success?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage({
      type: 'overrideCacheEntry', post: post.evaluationText, shouldHide: false,
      reasoning: 'User reported: false positive',
    });
    if (!response?.success) throw new Error(response?.error || 'The local Restore action did not complete.');

    for (const target of targets) {
      completeDecisionPersistence(target.persistence, 'committed', {
        decision: { identity: target.identity, shouldHide: false, userOverride: true },
        reasoning: { shouldHide: false, reasoning: 'User reported: false positive', userOverride: true },
      });
    }

    const index = filteredPosts.findIndex(entry => filteredPostKey(entry) === key);
    // A later explicit Bounce owns its snapshot and live hide. Automatic
    // refreshes of the same post still yield to this successful user Restore.
    const snapshot = filteredPosts[index];
    const superseded = snapshot && snapshot !== post && snapshot.userOverride;
    if (!superseded) {
      // X may have unmounted every target, or mounted another copy while
      // the override was being persisted. Release its rule only on success.
      _deps.adapter.releaseHiddenPosts?.(url => url === key);
      const live = targets.filter(target => isPostIdentityCurrent(_deps.adapter, target.article, target.identity)
        && getPostDecision(target.article) === target.restoreDecision).map(target => target.article);
      if (_deps.adapter.virtualized && post.post.postUrl) {
        // Reserve any newly mounted copy against a late automatic verdict.
        for (const article of _deps.findPosts()) {
          if (_deps.adapter.getPostUrl(article) !== key || targets.some(target => target.article === article)) continue;
          if (!currentPostDecision(_deps.adapter, article)?.userOverride) live.push(article);
        }
      }
      for (const article of live) {
        restoreFilteredContainer(_deps.adapter.getPostContainer(article), article);
        const identity = postIdentity(_deps.adapter, article);
        rememberPostDecision(article, { identity, shouldHide: false, userOverride: true });
        _deps.postReasonings.set(article, { shouldHide: false, reasoning: 'User reported: false positive', userOverride: true });
        postDetectorStates.delete(article);
        _deps.processedPosts.delete(article);
        markPostVerified(article);
      }
      if (index !== -1) {
        filteredRestoreStatuses.delete(filteredPosts[index]);
        filteredPosts.splice(index, 1);
      }
      filteredPostKeys.delete(key);
      panel?.refresh();
    }
    filteredRestoreStatuses.delete(post);
  } catch (err) {
    console.error('[Bouncer] Restore action error:', err);
    for (const target of targets) {
      const previous = await settledPostDecision(target.persistence.previousDecision, target.persistence.previousReasoning);
      // Record the settled outcome even if another action now owns the live
      // post: that action may need this predecessor when it also fails.
      completeDecisionPersistence(target.persistence, 'failed', previous);
      const rollback = target.persistence.result!;
      if (!isPostIdentityCurrent(_deps.adapter, target.article, target.identity)
          || getPostDecision(target.article) !== target.restoreDecision) continue;
      if (rollback.decision) rememberPostDecision(target.article, rollback.decision);
      else forgetPostDecision(target.article);
      // A remount can be hidden by CSS alone while its cache read is pending.
      // A missing WeakMap entry is not a keep verdict. Leave Restore available.
      if (!rollback.decision && _deps.adapter.hasHiddenPermalink?.(key)) continue;
      if (!rollback.decision?.shouldHide) {
        restoreFilteredContainer(_deps.adapter.getPostContainer(target.article), target.article);
        removeFilteredPostForArticle(target.article);
        markPostVerified(target.article);
      }
      if (rollback.reasoning) {
        _deps.postReasonings.set(target.article, rollback.reasoning);
      } else {
        _deps.postReasonings.delete(target.article);
      }
      if (rollback.decision && !rollback.decision.userOverride && !rollback.decision.shouldHide) {
        postDetectorStates.delete(target.article);
        if (reconciledFilterPhrases && hasScoresForFilters(rollback.reasoning?.scores, reconciledFilterPhrases)) {
          _deps.processedPosts.add(target.article);
        } else {
          _deps.processedPosts.delete(target.article);
          _deps.processExistingPosts();
        }
      }
    }
    status.error = `Restore failed: ${err instanceof Error ? err.message : 'Try again.'}`;
  } finally {
    for (const target of targets) target.settlePersistence();
    status.pending = false;
    panel?.refresh();
  }
}

// ==================== Filtered Post Storage ====================

export function storeFilteredPost(article: HTMLElement, contentObj: PostContent, reasoning: string, rawResponse = '', category: string | null = null, matches?: string[], userOverride?: boolean, evaluationText?: string, classification?: ClassificationDetails) {
  // Use postUrl or content hash as dedup key
  const evalText = evaluationText ?? formatPostForEvaluation(contentObj);
  const key = contentObj.postUrl || evalText.substring(0, 200);
  const classificationSnapshot = classification && !userOverride ? {
    scores: classification.scores?.map(({ label, score }) => ({ label, score })),
    textSent: classification.textSent,
    model: classification.model,
    timestamp: classification.timestamp,
  } : undefined;
  filteredKeyByArticle.set(article, key);
  if (filteredPostKeys.has(key)) {
    const index = filteredPosts.findIndex(post => filteredPostKey(post) === key);
    if (index !== -1) {
      const previous = filteredPosts[index];
      const status = filteredRestoreStatuses.get(previous);
      const replacement = { ...previous, evaluationText: evaluationText ?? previous.evaluationText, reasoning, rawResponse, category, matches: matches ? [...matches] : undefined, userOverride, classification: classificationSnapshot };
      filteredPosts[index] = replacement;
      if (status && !userOverride) filteredRestoreStatuses.set(replacement, status);
      filteredRestoreStatuses.delete(previous);
      panel?.refresh();
    }
    return; // Already stored
  }
  filteredPostKeys.add(key);

  filteredPosts.push({
    post: contentObj,
    evaluationText: evalText,
    reasoning,
    rawResponse,
    category: category || null,
    matches: matches ? [...matches] : undefined,
    userOverride,
    classification: classificationSnapshot,
    timestamp: Date.now()
  });
  while (filteredPosts.length > MAX_FILTERED_POSTS) {
    const evicted = filteredPosts.shift()!;
    filteredPostKeys.delete(filteredPostKey(evicted));
    filteredRestoreStatuses.delete(evicted);
    if (_deps.adapter.virtualized) releaseUnmatchedPermalinks(_deps.findPosts());
  }
  panel?.refresh();
}

// ==================== Verification Bars ====================

export function getVerificationBar(article: HTMLElement) {
  let bar = article.querySelector('.post-verification-bar');
  if (!bar) {
    article.style.position = 'relative';
    bar = document.createElement('div');
    bar.className = 'post-verification-bar';
    article.insertBefore(bar, article.firstChild);
  }
  return bar;
}

// Cap how long a post stays visually greyed-out. Processing may continue past
// this — we just stop dimming the post so a slow classification doesn't leave
// the user staring at a grey card.
const PENDING_DIM_CAP_MS = 3000;
const pendingDimTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function clearPendingDimTimer(article: HTMLElement) {
  const t = pendingDimTimers.get(article);
  if (t) {
    clearTimeout(t);
    pendingDimTimers.delete(article);
  }
}

export function markPostPending(article: HTMLElement) {
  const bar = getVerificationBar(article);
  bar.classList.remove('verified');
  bar.classList.add('pending');
  article.setAttribute('data-ff-pending', '');
  article.classList.remove('ff-error');
  _deps.pendingPosts.add(article);
  article.dataset.pendingStartTime = Date.now().toString();

  clearPendingDimTimer(article);
  pendingDimTimers.set(article, setTimeout(() => {
    article.removeAttribute('data-ff-pending');
    bar.classList.remove('pending');
    pendingDimTimers.delete(article);
    // Defensively restore opacity on the article's direct children. The dim
    // is normally CSS-only via [data-ff-pending], so removing the attribute
    // should be enough — but if anything else left an inline opacity behind
    // the post would stay greyed past the cap. Skip the verification bar to
    // match the CSS exclusion.
    article.style.opacity = '';
    for (const child of Array.from(article.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.classList.contains('post-verification-bar')) continue;
      child.style.opacity = '';
    }
  }, PENDING_DIM_CAP_MS));
}

export function markPostVerified(article: HTMLElement) {
  const bar = getVerificationBar(article);
  bar.classList.remove('pending');
  bar.classList.add('verified');
  article.removeAttribute('data-ff-pending');
  article.classList.remove('ff-error');
  _deps.pendingPosts.delete(article);
  delete article.dataset.pendingStartTime;
  clearPendingDimTimer(article);
}

// ==================== Post Hiding ====================

export function hidePost(article: HTMLElement) {
  cancelScheduledFilteredHide(article);
  _deps.pendingPosts.delete(article);
  delete article.dataset.pendingStartTime;
  article.removeAttribute('data-ff-pending');
  clearPendingDimTimer(article);

  // The adapter owns deferred scroll hiding; explicit actions target one cell.
  _deps.adapter.hidePost(article, !currentPostDecision(_deps.adapter, article)?.userOverride,
    reply => { const decision = currentPostDecision(_deps.adapter, reply); return !!decision?.userOverride && !decision.shouldHide; });
}

function canBounce(article: HTMLElement): boolean {
  const { adapter } = _deps;
  return article.isConnected && adapter.shouldProcessCurrentPage() && !adapter.isMainPost(article);
}

/** One atomic background action establishes both the rule and durable override. */
export async function bouncePost(article: HTMLElement, content: PostContent, phrase: string, reasoning?: string): Promise<boolean> {
  if (typeof phrase !== 'string' || !canBounce(article)) return false;
  phrase = phrase.trim();
  if (!phrase) return false;
  reasoning ??= `User blocked: ${phrase}`;
  const identity = postIdentity(_deps.adapter, article);
  const currentContent = _deps.extractPostContent(article);
  if (currentContent.postUrl !== content.postUrl || formatPostForEvaluation(currentContent) !== formatPostForEvaluation(content)) return false;
  const matches = [phrase];
  let settlePersistence!: () => void;
  const persistence: DecisionPersistence = {
    state: 'extracting', settled: new Promise(resolve => { settlePersistence = resolve; }),
    previousDecision: getPostDecision(article), previousReasoning: _deps.postReasonings.get(article),
  };
  const decision = { identity, shouldHide: true, matches, userOverride: true, persistence };
  rememberPostDecision(article, decision);
  const manualDecision = getPostDecision(article);
  postDetectorStates.delete(article);
  const manualReasoning = { shouldHide: true, reasoning, category: phrase, matches, userOverride: true };
  _deps.postReasonings.set(article, manualReasoning);
  const fade = () => {
    article.style.transition = 'opacity 0.3s ease';
    article.style.opacity = '0';
    scheduleFilteredHide(article, () => {
      if (!isPostIdentityCurrent(_deps.adapter, article, identity)) return;
      // A failed newer action can roll back to an automatic hide. Respect the
      // current identity-valid verdict rather than the old fade's action kind.
      if (currentPostDecision(_deps.adapter, article)?.shouldHide) hidePost(article);
      else restoreFilteredContainer(_deps.adapter.getPostContainer(article), article);
    });
  };
  // Zeroing a virtual row can immediately unmount it, canceling extraction
  // and losing the live target for rollback. Wait for the durable write.
  if (!_deps.adapter.virtualized) fade();
  try {
    // Relay can evict a full note between evaluation and Bounce. The live
    // identity includes both the permalink and the current DOM excerpt.
    const prior = persistence.previousDecision;
    const judgedText = _deps.adapter.virtualized && currentContent.postUrl && prior?.identity === identity
      ? prior.evaluationText : undefined;
    const [evaluationText, descriptions] = await Promise.all([
      judgedText ?? _deps.adapter.extractPostContentFromStore(article).then(post => post && formatPostForEvaluation(post)),
      getDescriptions(_deps.descriptionsKey),
    ]);
    if (!isPostIdentityCurrent(_deps.adapter, article, identity) || getPostDecision(article) !== manualDecision) {
      const previous = await settledPostDecision(persistence.previousDecision, persistence.previousReasoning);
      completeDecisionPersistence(persistence, 'canceled', previous);
      return false;
    }
    if (!hasRoomFor(descriptions, phrase)) throw new Error(NO_ROOM);
    if (evaluationText == null) throw new Error('Could not extract post data from store. Try Bounce again.');
    if (_deps.adapter.virtualized && ownWords(evaluationText) === 0) {
      syncBounceButton(article, { identity, hasWords: false });
      throw new Error('This post has no text of its own.');
    }
    if (!canBounce(article)) throw new Error('This page no longer supports Bounce.');
    const storeSnapshot = () => storeFilteredPost(article, content, reasoning, '', phrase, matches, true, evaluationText);
    if (!_deps.adapter.virtualized) storeSnapshot();
    persistence.state = 'writing';
    const response: { success?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage({
      type: 'bouncePost', post: evaluationText, phrase, reasoning, siteId: _deps.adapter.siteId,
    });
    if (!response?.success) throw new Error(response?.error || 'The local Bounce action did not complete.');
    completeDecisionPersistence(persistence, 'committed', { decision: manualDecision, reasoning: manualReasoning });
    if (!isPostIdentityCurrent(_deps.adapter, article, identity) || getPostDecision(article) !== manualDecision) return false;
    if (_deps.adapter.virtualized && statusFilteringEnabled && _deps.adapter.shouldProcessCurrentPage()) {
      storeSnapshot();
      fade();
    }
    syncFilterPhrases();
    return true;
  } catch (err) {
    const predecessor = persistence.previousDecision;
    const previousReasoning = persistence.previousReasoning;
    const scoredPredecessor = predecessor && !predecessor.userOverride && previousReasoning?.scores?.length;
    completeDecisionPersistence(persistence, 'failed', scoredPredecessor
      ? { decision: predecessor, reasoning: previousReasoning } : {});
    console.error('[Bouncer] Bounce action error:', err);
    // A failed durable write must not leave a pretend-success hidden post.
    if (isPostIdentityCurrent(_deps.adapter, article, identity) && getPostDecision(article) === manualDecision) {
      restoreFilteredContainer(_deps.adapter.getPostContainer(article), article);
      forgetPostDecision(article);
      removeFilteredPostForArticle(article);
      _deps.postReasonings.delete(article);
      markPostVerified(article);
      if (scoredPredecessor && previousReasoning) {
        const restored = persistence.result!;
        if (restored.decision && restored.reasoning) {
          rememberPostDecision(article, restored.decision);
          _deps.postReasonings.set(article, restored.reasoning);
          if (restored.decision.shouldHide) {
            storeFilteredPost(article, content, restored.reasoning.reasoning, restored.reasoning.rawResponse || '',
              restored.reasoning.category || null, restored.decision.matches, false, predecessor.evaluationText, restored.reasoning);
            hidePost(article);
          } else if (!reconciledFilterPhrases || !hasScoresForFilters(restored.reasoning.scores, reconciledFilterPhrases)) {
            forgetPostDecision(article);
            _deps.processedPosts.delete(article);
            _deps.processExistingPosts();
          }
        } else {
          _deps.processedPosts.delete(article);
          _deps.processExistingPosts();
        }
      }
    }
    return false;
  } finally {
    settlePersistence();
  }
}

// ==================== Reasoning Popup ====================

export function showReasoningPopup(article: HTMLElement, x: number, y: number) {
  hideReasoningPopup();

  const content = _deps.extractPostContent(article);
  const stored = _deps.postReasonings.get(article);

  const popup = document.createElement('div');
  popup.className = 'post-filter-reasoning-popup';

  // Header status reflects the overall post-level state: PENDING until the
  // race resolves, then HIDDEN / KEPT / ERROR. Tabs below show per-detector
  // reasoning when the multi-detector flow is in play.
  let statusClass: string, statusText: string;
  if (stored?.isModelError) {
    statusClass = 'status-error';
    statusText = 'ERROR';
  } else if (stored?.shouldHide) {
    statusClass = 'status-hide';
    statusText = 'HIDDEN';
  } else if (stored) {
    statusClass = 'status-show';
    statusText = 'KEPT';
  } else {
    statusClass = 'status-pending';
    statusText = 'PENDING';
  }

  const detectorEntry = postDetectorStates.get(article);
  let bodyHtml: string;
  if (detectorEntry && detectorEntry.names.length > 0) {
    // Pick which tab is active. Preserve user selection if still valid;
    // otherwise default to the highest-priority detector (index 0).
    const activeName = (activePopupTab && detectorEntry.byName.has(activePopupTab))
      ? activePopupTab
      : detectorEntry.names[0];
    activePopupTab = activeName;

    const tabsHtml = detectorEntry.names.map(name => {
      const s = detectorEntry.byName.get(name)!;
      const dot = s.status === 'pending' ? 'pending'
                : s.status === 'error' ? 'error'
                : s.status === 'skipped' ? 'skipped'
                : s.shouldHide ? 'hide' : 'keep';
      const isActive = name === activeName;
      return `<button class="reasoning-tab ${isActive ? 'active' : ''}" data-detector="${escapeHtml(name)}">
        <span class="reasoning-tab-dot reasoning-tab-dot-${dot}"></span>
        ${escapeHtml(detectorLabel(name))}
      </button>`;
    }).join('');

    const active = detectorEntry.byName.get(activeName)!;
    let tabBody: string;
    if (active.status === 'pending') {
      tabBody = `<div class="reasoning-text reasoning-text-pending">Waiting for ${escapeHtml(detectorLabel(activeName))}…</div>`;
    } else if (active.status === 'error') {
      tabBody = `<div class="reasoning-text reasoning-text-error">${escapeHtml(detectorLabel(activeName))} failed: ${escapeHtml(active.error || 'unknown error')}</div>`;
    } else if (active.status === 'skipped') {
      tabBody = `
        <div class="reasoning-tab-verdict verdict-skipped">SKIPPED</div>
        <div class="reasoning-text reasoning-text-skipped">${escapeHtml(active.skipReason || 'No reason given')}</div>
      `;
    } else {
      const verdict = active.shouldHide ? 'HIDE' : 'KEEP';
      const verdictClass = active.shouldHide ? 'verdict-hide' : 'verdict-keep';
      // Show the classifier's exact matches without splitting labels on commas.
      // Current keeps and failed results can have no matches; show their text.
      const reasoningBody = displayedMatches(active).length
        ? `<div class="reasoning-match-label">Matched categories</div><div class="reasoning-match-chips">${displayedMatches(active).map(c => `<span class="reasoning-match-chip">${escapeHtml(c)}</span>`).join('')}</div>`
        : `<div class="reasoning-text">${escapeHtml(active.reasoning ?? '')}</div>`;
      tabBody = `
        <div class="reasoning-tab-verdict ${verdictClass}">${verdict}</div>
        ${reasoningBody}
      `;
    }

    bodyHtml = `
      <div class="reasoning-tabs">${tabsHtml}</div>
      <div class="reasoning-tab-body">${tabBody}</div>
    `;
  } else {
    // Current cached/manual decisions and unevaluated posts have no detector tabs.
    const reasoning = stored?.reasoning ?? 'Post not yet evaluated. It may be queued or no filter rules are set.';
    bodyHtml = displayedMatches(stored || {}).length
      ? `<div class="reasoning-match-label">Matched categories</div><div class="reasoning-match-chips">${displayedMatches(stored!).map(c => `<span class="reasoning-match-chip">${escapeHtml(c)}</span>`).join('')}</div>`
      : `<div class="reasoning-text">${escapeHtml(reasoning ?? '')}</div>`;
  }

  popup.replaceChildren(parseHTML(`
    <div class="reasoning-header">
      <span class="reasoning-status ${statusClass}">${statusText}</span>
      <button class="reasoning-close">&times;</button>
    </div>
    ${bodyHtml}
    <div class="reasoning-post">${escapeHtml(content.text.substring(0, 100))}${content.text.length > 100 ? '...' : ''}</div>
    <div class="reasoning-details"></div>
    <button class="reasoning-reeval-btn">${stored ? 'Re-evaluate' : 'Evaluate Now'}</button>
  `));
  if (stored && !stored.isModelError) {
    popup.querySelector('.reasoning-details')!.appendChild(createClassificationDetails(stored, content.postUrl, () => strictFilterPhrases));
  }

  popup.style.left = `${x}px`;
  popup.style.top = `${y}px`;

  document.body.appendChild(popup);
  activePopup = popup;
  activePopupArticle = article;

  popup.querySelector('.reasoning-close')!.addEventListener('click', hideReasoningPopup);

  popup.querySelectorAll<HTMLButtonElement>('.reasoning-tab').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const name = btn.dataset.detector;
      if (!name || name === activePopupTab) return;
      activePopupTab = name;
      refreshActivePopupIfFor(article);
    });
  });

  popup.querySelector('.reasoning-reeval-btn')!.addEventListener('click', () => {
    (async () => {
      hideReasoningPopup();
      try {
        await _deps.reEvaluateSinglePost(article);
      } catch (err) {
        console.error('[Bouncer] Re-evaluate error:', err);
      }
    })().catch(err => console.error('[UI] reeval handler failed:', err));
  });

  const rect = popup.getBoundingClientRect();
  if (rect.right > window.innerWidth) {
    popup.style.left = `${window.innerWidth - rect.width - 10}px`;
  }
  if (rect.bottom > window.innerHeight) {
    popup.style.top = `${window.innerHeight - rect.height - 10}px`;
  }

  setTimeout(() => {
    document.addEventListener('click', handleOutsideClick);
  }, 0);
}

export function hideReasoningPopup() {
  if (activePopup) {
    activePopup.remove();
    activePopup = null;
  }
  activePopupArticle = null;
  document.removeEventListener('click', handleOutsideClick);
}

// ---- Per-detector state for the tabbed popup ----------------------------
//
// Each evaluated post gets a small map of detector name → state. The popup
// renders one tab per detector and reads each tab's content from this map.
// Cache hits, manual decisions and no-filter results have no detector entry;
// the popup renders their current decision text directly.

interface DetectorPopupState {
  status: 'pending' | 'success' | 'error' | 'skipped';
  shouldHide?: boolean;
  reasoning?: string;
  category?: string | null;
  matches?: string[];
  error?: string;
  skipReason?: string;
}

interface DetectorPopupEntry {
  /** Ordered by priority: index 0 is the highest-priority detector. */
  names: string[];
  byName: Map<string, DetectorPopupState>;
}

const postDetectorStates = new WeakMap<HTMLElement, DetectorPopupEntry>();

export function clearDetectorStates(article: HTMLElement): void {
  postDetectorStates.delete(article);
  refreshActivePopupIfFor(article);
}

export function initDetectorStates(article: HTMLElement, names: string[]) {
  if (names.length === 0) return;
  const byName = new Map<string, DetectorPopupState>();
  for (const name of names) byName.set(name, { status: 'pending' });
  postDetectorStates.set(article, { names: [...names], byName });
  refreshActivePopupIfFor(article);
}

export function updateDetectorState(
  article: HTMLElement,
  name: string,
  patch: Partial<DetectorPopupState> & { status: DetectorPopupState['status'] },
) {
  let entry = postDetectorStates.get(article);
  if (!entry) {
    // initDetectorStates wasn't called (e.g. message ordering). Synthesize.
    entry = { names: [name], byName: new Map([[name, { status: patch.status }]]) };
    postDetectorStates.set(article, entry);
  }
  if (!entry.byName.has(name)) {
    entry.names.push(name);
    entry.byName.set(name, { status: patch.status });
  }
  Object.assign(entry.byName.get(name)!, patch);
  refreshActivePopupIfFor(article);
}

function refreshActivePopupIfFor(article: HTMLElement) {
  if (!activePopup || activePopupArticle !== article) return;
  const x = parseFloat(activePopup.style.left) || 0;
  const y = parseFloat(activePopup.style.top) || 0;
  showReasoningPopup(article, x, y);
}

// Display label for a detector tab. Falls back to the raw name for
// future detectors without an entry here.
function detectorLabel(name: string): string {
  switch (name) {
    case 'filter': return 'Filter';
    default: return name;
  }
}

function handleOutsideClick(e: MouseEvent) {
  if (activePopup && !activePopup.contains(e.target as Node)) {
    hideReasoningPopup();
  }
}

// ==================== Context Menu ====================

const contextMenuArticles = new WeakSet<HTMLElement>();

export function addContextMenuHandler(article: HTMLElement) {
  if (contextMenuArticles.has(article)) return;
  contextMenuArticles.add(article);
  const openPopup = (x: number, y: number) => {
    const identity = postIdentity(_deps.adapter, article);
    (async () => {
      await fetchReasoningIfNeeded(article);
      if (!isPostIdentityCurrent(_deps.adapter, article, identity)) return;
      showReasoningPopup(article, x, y);
    })().catch(err => console.error('[UI] getReasoning handler failed:', err));
  };

  // Desktop: ctrl+right-click
  article.addEventListener('contextmenu', (e) => {
    if (!e.ctrlKey) {
      return;
    }

    e.preventDefault();
    openPopup(e.clientX, e.clientY);
  });


}

async function fetchReasoningIfNeeded(article: HTMLElement) {
  if (_deps.postReasonings.has(article)) return;

  const identity = postIdentity(_deps.adapter, article);
  const decision = getPostDecision(article);

  try {
    const content = await _deps.adapter.extractPostContentFromStore(article);
    if (!content?.text.trim() || !isPostIdentityCurrent(_deps.adapter, article, identity)
        || getPostDecision(article) !== decision || _deps.postReasonings.has(article)) return;
    const response: (ClassificationDetails & { found?: boolean; shouldHide?: boolean; reasoning?: string; rawResponse?: string; matches?: string[]; category?: string | null; userOverride?: boolean }) | undefined = await chrome.runtime.sendMessage({
      type: 'getReasoning',
      post: formatPostForEvaluation(content)
    });

    if (response && response.found && isPostIdentityCurrent(_deps.adapter, article, identity)
        && getPostDecision(article) === decision && !_deps.postReasonings.has(article)) {
      _deps.postReasonings.set(article, {
        shouldHide: response.shouldHide ?? false,
        reasoning: response.reasoning ?? '',
        rawResponse: response.rawResponse ?? null,
        matches: response.matches,
        category: response.category,
        userOverride: response.userOverride,
        scores: response.scores,
        textSent: response.textSent,
        model: response.model,
        timestamp: response.userOverride ? undefined : response.timestamp,
      });
    }
  } catch (err) {
    console.debug('Failed to get reasoning:', err);
  }
}

// ==================== Bounce Button ====================

export function removeBounceControls() {
  document.querySelectorAll('.ff-bounce-tooltip').forEach(removeBounceTooltip);
  document.querySelectorAll('.ff-bounce-button').forEach(button => button.remove());
}

// Remember the result across action-bar hydration, never across row reuse.
type BounceEligibility = { identity: string; hasWords: boolean };
const bounceEligibility = new WeakMap<HTMLElement, BounceEligibility>();

export function syncBounceButton(article: HTMLElement, checked?: BounceEligibility) {
  if (_deps.adapter.virtualized) {
    if (checked) {
      bounceEligibility.set(article, checked);
    } else {
      const known = bounceEligibility.get(article);
      if (known && known.identity === postIdentity(_deps.adapter, article)) checked = known;
    }
    const hasWords = checked?.hasWords ?? ownWords(_deps.extractPostContent(article).text) > 0;
    if (!hasWords) {
      article.querySelector('.ff-bounce-button')?.remove();
      return;
    }
  }
  if (!_deps.adapter.getShareButton(article)) {
    return;
  }
  // Don't add twice
  if (article.querySelector('.ff-bounce-button')) {
    return;
  }

  // Not a <button>: legacy X's Share is found as the bar's last untagged one.
  const btn = document.createElement('div');
  btn.className = 'ff-bounce-button';
  btn.setAttribute('role', 'button');
  btn.setAttribute('aria-label', 'Bounce');
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  btn.tabIndex = 0;
  btn.title = 'Bounce';
  btn.replaceChildren(ropeIcon(18));
  btn.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) btn.click();
  });

  _deps.adapter.insertActionButton(article, btn);

  // Track tooltip reference on the button element
  let btnTooltip: HTMLElement | null = null;

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!canBounce(article)) return;

    // If tooltip already open on this button, close it
    if (btnTooltip && btnTooltip.isConnected) {
      removeBounceTooltip(btnTooltip);
      btnTooltip = null;
      return;
    }

    // Close any other open tooltips
    document.querySelectorAll('.ff-bounce-tooltip').forEach(removeBounceTooltip);

    const content = _deps.extractPostContent(article);
    const openedPostKey = `${_deps.adapter.getPostUrl(article) || ''}\n${formatPostForEvaluation(content)}`;

    // Create tooltip — append to body with fixed positioning so it escapes
    // any overflow:hidden ancestors in Twitter's DOM
    const tooltip = document.createElement('div');
    tooltip.className = 'ff-bounce-tooltip';
    tooltip.setAttribute('role', 'dialog');
    tooltip.setAttribute('aria-label', 'Bounce as');
    const tooltipContent = document.createElement('div');
    tooltipContent.className = 'ff-bounce-tooltip-content';
    tooltip.appendChild(tooltipContent);
    document.body.appendChild(tooltip);
    btnTooltip = tooltip;
    btn.setAttribute('aria-expanded', 'true');

    // Keep the menu inside both viewport axes. A ResizeObserver reruns this
    // when an error line changes its height.
    const positionTooltip = () => {
      if (!tooltip.isConnected || !btn.isConnected) return;
      const btnRect = btn.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
      tooltipContent.style.maxHeight = `${tooltipContentMaxHeight(viewportHeight)}px`;
      const horizontal = tooltipHorizontalPosition(
        btnRect,
        tooltip.offsetWidth,
        viewportWidth,
      );
      const vertical = tooltipVerticalPosition(
        btnRect,
        tooltip.offsetHeight,
        viewportHeight,
      );
      tooltip.style.position = 'fixed';
      tooltip.style.right = horizontal.right === undefined ? '' : `${horizontal.right}px`;
      tooltip.style.left = horizontal.left === undefined ? '' : `${horizontal.left}px`;
      tooltip.style.top = `${vertical}px`;
    };

    let positionFrame: number | null = null;
    const schedulePosition = () => {
      if (positionFrame !== null) return;
      positionFrame = requestAnimationFrame(() => {
        positionFrame = null;
        positionTooltip();
      });
    };
    const removeTooltip = () => {
      removeBounceTooltip(tooltip);
      if (btnTooltip === tooltip) btnTooltip = null;
    };

    const identityObserver = new MutationObserver(() => {
      const currentPostKey = `${_deps.adapter.getPostUrl(article) || ''}\n${formatPostForEvaluation(_deps.extractPostContent(article))}`;
      if (btn.isConnected && currentPostKey === openedPostKey) return;
      removeTooltip();
    });
    identityObserver.observe(_deps.adapter.getPostContainer(article), {
      childList: true,
      characterData: true,
      attributeFilter: ['href', 'data-href'],
      subtree: true,
    });

    // Reposition on scroll/resize; dismiss if X recycles the button or it
    // leaves the viewport.
    const onViewportChange = () => {
      if (!tooltip.isConnected || !btn.isConnected) {
        removeTooltip();
        return;
      }
      const btnRect = btn.getBoundingClientRect();
      const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
      if (btnRect.bottom < 0 || btnRect.top > viewportHeight) {
        removeTooltip();
        return;
      }
      schedulePosition();
    };
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(schedulePosition);
    resizeObserver?.observe(tooltip);
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      removeTooltip();
      btn.focus({ preventScroll: true });
    };
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('keydown', onEscape, true);
    bounceTooltipCleanup.set(tooltip, () => {
      btn.setAttribute('aria-expanded', 'false');
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
      resizeObserver?.disconnect();
      identityObserver.disconnect();
      if (positionFrame !== null) cancelAnimationFrame(positionFrame);
      positionFrame = null;
    });

    const isCurrent = () => tooltip.isConnected && canBounce(article)
      && `${_deps.adapter.getPostUrl(article) || ''}\n${formatPostForEvaluation(_deps.extractPostContent(article))}` === openedPostKey;
    const scores = new Map(_deps.postReasonings.get(article)?.scores?.map(({ label, score }) => [label, score]));
    const likeliest = [...savedFilterPhrases].sort((a, b) => (scores.get(b) ?? -1) - (scores.get(a) ?? -1));
    const menu = createBounceMenu(tooltipContent, likeliest, likeliest.length < MAX_ACTIVE_FILTERS, async phrase => {
      const hasRoom = async () => hasRoomFor(await getDescriptions(_deps.descriptionsKey), phrase);
      if (!isCurrent()) { removeTooltip(); return; }
      const room = await hasRoom();
      if (!isCurrent()) { removeTooltip(); return; }
      if (!room) { menu.fail(NO_ROOM); return; }
      if (await bouncePost(article, content, phrase)) { removeTooltip(); return; }
      // Another tab can fill the list between that check and the save.
      const message = await hasRoom() ? 'Couldn’t save. Try again.' : NO_ROOM;
      if (isCurrent()) menu.fail(message); else removeTooltip();
    });
    // Place the box before focusing its field. Unplaced, it sits in the page
    // flow at the end of <body>, so focusing it scrolled the feed away and
    // the scroll handler then closed the box.
    positionTooltip();
    menu.focus();
  });

  // Outside-click tooltip dismissal is handled by a single module-level
  // listener registered via setupBounceTooltipCloser — do NOT register a
  // per-button document listener here (it would accumulate one per post and
  // fire for every click on the page).
}

// Close any open .ff-bounce-tooltip when the user clicks outside of its
// button and the tooltip itself. Registered once per page from initUI.
export function setupBounceTooltipCloser() {
  document.addEventListener('click', (e) => {
    const target = e.target as Node;
    // If the click is on any Bounce button, let that button's own
    // click handler manage the tooltip. Skip.
    if (target instanceof Element && target.closest('.ff-bounce-button')) return;
    const tooltips = document.querySelectorAll('.ff-bounce-tooltip');
    if (tooltips.length === 0) return;
    tooltips.forEach((t) => {
      if (!t.contains(target)) {
        removeBounceTooltip(t);
      }
    });
  }, true);
}

// Hide the box while Twitter's search suggestions are open, so it doesn't cover them.
export function setupSearchBarHide() {
  // x-web's suggestions are a popover. Its form's second child is not the
  // legacy suggestions menu and can be populated even with search closed.
  if (_deps.adapter.positionSidebarBox) return;
  new MutationObserver(() => {
    const form = _deps.adapter.getSearchForm();
    const secondChild = form?.children[1];
    const menuOpen = secondChild && secondChild.innerHTML.trim() !== '';
    if (panel) panel.element.style.display = menuOpen && panelHome === 'column' ? 'none' : '';
  }).observe(document.body, { childList: true, subtree: true });
}
