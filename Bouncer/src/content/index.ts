// Bouncer - Content Script
// Entry point: post processing, observers, init, storage/message listeners

import type { PlatformAdapter, PostContent, PostState, PipelineResponse, BackgroundToContentMessage, DescriptionKey } from '../types';
import { getStorage, getFilterSettings } from '../shared/storage';
import { ownWords } from '../shared/decision-model';
import { postViewportPriority } from './geometry';
import { hasScheduledFilteredHide, restoreFilteredContainer, scheduleFilteredHide } from './dom-state';
import { currentPostDecision, forgetPostDecision, hasScoresForFilters, isPostIdentityCurrent, postIdentity, rememberPostDecision } from './filter-actions';

import {
  initUI,
  updateTheme,
  startPanel, placePanel, initPanelState,
  syncFilterPhrases,
  markPostPending, markPostVerified, getVerificationBar,
  storeFilteredPost, hidePost, reattachManualHide,
  addContextMenuHandler,
  syncBounceButton, removeBounceControls,
  setupSearchBarHide,
  initDetectorStates,
  updateDetectorState,
  reconcileFilterChanges,
  reconcileFilterStrictness,
  getStrictFilterPhrases,
  removeFilteredPostForArticle,
  resetPostForRecycling,
  clearDetectorStates,
} from './ui';

import { formatPostForEvaluation } from '../shared/utils';

(function() {
  'use strict';

  // A repeated injection when extension permissions change on
  // an already-loaded tab. Each re-injection has a fresh module scope and
  // would register duplicate listeners + create duplicate UI. Guard with a
  // window-level sentinel so only the first injection per page runs.
  interface BouncerWindow extends Window { __bouncerContentScriptLoaded?: boolean }
  const w = window as unknown as BouncerWindow;
  if (w.__bouncerContentScriptLoaded) {
    console.log('[Bouncer] Content script already loaded in this tab — skipping re-init');
    return;
  }
  w.__bouncerContentScriptLoaded = true;

  // Platform adapter (loaded by manifest before content.js)
  if (typeof BouncerAdapter === 'undefined') {
    console.error('[Bouncer] No platform adapter found');
    return;
  }
  console.log('[Bouncer] Content script starting');
  const adapter: PlatformAdapter = new BouncerAdapter();
  console.log('[Bouncer] Adapter loaded:', adapter.siteId);
  document.body.classList.add(`site-${adapter.siteId}`);

  // Site-specific storage key for filter phrases
  const descriptionsKey: DescriptionKey = `descriptions_${adapter.siteId}`;
  const strictFiltersKey = `strictFilters_${adapter.siteId}` as const;
  const activePhrases = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((phrase): phrase is string => typeof phrase === 'string' && !!phrase.trim()) : [];

  // ==================== Core State ====================

  const processedPosts = new WeakSet<HTMLElement>();
  // Posts whose last check ended in an error. They stay visible until the next try.
  const failedPosts = new WeakSet<HTMLElement>();
  // X reuses row elements, so each count belongs to one post.
  const failures = new WeakMap<HTMLElement, { identity: string; count: number }>();
  // Some posts can never be scored, so stop until the reader comes back or asks.
  const MAX_POST_FAILURES = 3;
  const postReasonings: PostState['postReasonings'] = new WeakMap();
  const errorPostUrls = new Set<string>();
  const lastProcessedContent = new WeakMap<HTMLElement, string>();
  const pendingPostReeval = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  const POST_REEVAL_DELAY = 50;

  const pendingPosts = new Set<HTMLElement>();
  const stuckPostCheckDelay = 5000;
  let enabled = true;
  let filterGeneration = 0;
  let settingsInitialized = false;
  const settingsChangedDuringInit = new Set<string>();
  // Cached `filterReplies` setting; loaded on init and kept current by the
  // storage-change listener below. Defaults to true so the gate is a no-op
  // until the user explicitly opts out.
  let filterReplies = true;
  let filterPhrases: string[] = [];
  let pendingStrictnessReconcile = false;

  function reconcileCurrentStrictness(next = getStrictFilterPhrases()): void {
    const posts = settingsInitialized && enabled && adapter.shouldProcessCurrentPage()
      ? findPosts().filter(article => !adapter.isMainPost(article) && !replyFilteringIsDisabled(article)) : [];
    reconcileFilterStrictness(filterPhrases, next, posts);
  }

  function applyStrictFilters(next: string[]): void {
    const current = getStrictFilterPhrases();
    if (current.length === next.length && current.every(phrase => next.includes(phrase))) return;
    filterGeneration++;
    reconcileCurrentStrictness(next);
    pendingStrictnessReconcile = !settingsInitialized || !enabled;
    reEvaluateAllPosts(true);
  }

  // ==================== Wire up modules ====================

  initUI({
    adapter,
    descriptionsKey,
    // Index functions
    findPosts: () => findPosts(),
    extractPostContent: (article: HTMLElement) => extractPostContent(article),
    reEvaluateAllPosts: () => reEvaluateAllPosts(),
    processExistingPosts: () => processExistingPosts(),
    retryAllFailedPosts,
    evaluatePost: (article: HTMLElement) => evaluatePost(article),
    reEvaluateSinglePost: (article: HTMLElement) => reEvaluateSinglePost(article),
    // Shared state (refs)
    processedPosts,
    postReasonings,
    pendingPosts,
  });

  // ==================== Core Functions ====================

  function findPosts(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(adapter.selectors.post));
  }

  // Tab-dispatch messages from background reference an evaluation by a UUID
  // we generated when sending the evaluatePost message. This map gives us the
  // article back regardless of postUrl (some posts have no time link / no
  // store URL). Entries auto-expire 30s after the evaluation completes so
  // late-arriving detector responses (e.g. AI taking 14s post-race) still
  // route correctly.
  const articleByEvaluationId = new Map<string, { article: HTMLElement; identity: string; generation: number }>();
  const EVALUATION_ID_TTL_MS = 30000;

  function registerEvaluation(id: string, article: HTMLElement, identity: string, generation: number) {
    articleByEvaluationId.set(id, { article, identity, generation });
  }
  function releaseEvaluation(id: string) {
    setTimeout(() => articleByEvaluationId.delete(id), EVALUATION_ID_TTL_MS);
  }
  function articleForEvaluation(id: string | undefined): HTMLElement | null {
    if (!id) return null;
    const entry = articleByEvaluationId.get(id);
    return entry && enabled && entry.generation === filterGeneration
      && isPostIdentityCurrent(adapter, entry.article, entry.identity)
      && !currentPostDecision(adapter, entry.article)?.userOverride
      && !replyFilteringIsDisabled(entry.article) ? entry.article : null;
  }

  function extractPostContent(article: HTMLElement): PostContent {
    return adapter.extractPostContent(article);
  }

  function replyFilteringIsDisabled(article: HTMLElement): boolean {
    return !filterReplies && adapter.isPermalinkView() && !adapter.isMainPost(article);
  }

  function restoreReplyPost(article: HTMLElement, force = false): boolean {
    const decision = currentPostDecision(adapter, article);
    // A deliberate single reply Bounce remains available while auto filtering
    // is disabled. A new toggle-off action still restores every existing reply.
    if (!force && reattachManualHide(article, decision)) return false;
    const restored = restoreFilteredContainer(adapter.getPostContainer(article), article);
    forgetPostDecision(article);
    removeFilteredPostForArticle(article);
    postReasonings.set(article, { shouldHide: false, reasoning: 'Reply filtering is disabled.' });
    clearDetectorStates(article);
    if (article.hasAttribute('data-ff-pending')) {
      // Also cancel the pending-dim timer owned by the UI module. A reply can
      // be mid-evaluation (not yet hidden) when the setting changes.
      markPostVerified(article);
    }
    if (restored) processedPosts.delete(article);
    return restored;
  }

  // Re-evaluate a single post
  async function reEvaluateSinglePost(article: HTMLElement) {
    const identity = postIdentity(adapter, article);
    // Use store data for cache clearing (same source as evaluatePost)
    let content: PostContent | undefined;
    try {
      content = await adapter.extractPostContentFromStore(article) ?? undefined;
    } catch { /* store not ready */ }
    if (!content) return;
    if (!isPostIdentityCurrent(adapter, article, identity)) return;

    if (!content.text.trim()) return;

    const response: { success?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage({
      type: 'clearSinglePost',
      post: formatPostForEvaluation(content)
    });

    if (!isPostIdentityCurrent(adapter, article, identity)) return;
    if (!response?.success) throw new Error(response?.error || 'The post cache could not be cleared.');
    restoreFilteredContainer(adapter.getPostContainer(article), article);
    removeFilteredPostForArticle(article);
    forgetPostDecision(article);

    postReasonings.delete(article);
    await evaluatePost(article);
  }

  const MAX_STORE_RETRIES = 3;

  // A re-mounted row may still be covered by a first-frame CSS rule while
  // its worker/cache lookup runs. An unreadable post or a keep must show.
  function releaseRemount(article: HTMLElement) {
    if (!adapter.virtualized) return;
    const url = adapter.getPostUrl(article);
    if (url) adapter.releaseHiddenPosts?.(hidden => hidden === url);
  }

  // Evaluate a post using the background script
  async function evaluatePost(article: HTMLElement, requirePageScope = false) {
    failedPosts.delete(article);
    if (!enabled || replyFilteringIsDisabled(article) || currentPostDecision(adapter, article)?.userOverride) return;
    const identity = postIdentity(adapter, article);
    const generation = filterGeneration;
    let content: PostContent | undefined;

    // Extract post content from platform store (preferred source)
    try {
      content = await adapter.extractPostContentFromStore(article) ?? undefined;
    } catch { /* store not ready */ }

    if (!isPostIdentityCurrent(adapter, article, identity) || generation !== filterGeneration
        || !enabled || currentPostDecision(adapter, article)?.userOverride) return;
    if (replyFilteringIsDisabled(article)) {
      restoreReplyPost(article);
      processedPosts.delete(article);
      return;
    }
    if ((requirePageScope && !adapter.shouldProcessCurrentPage()) || adapter.isOverlayRoute?.()) {
      processedPosts.delete(article);
      return;
    }

    // If store returned nothing, defer for MutationObserver to retry
    if (!content) {
      releaseRemount(article);
      const retries = parseInt(article.dataset.ffStoreRetries || '0', 10);
      if (retries >= MAX_STORE_RETRIES) {
        console.warn('[Bouncer] Store extraction failed after', MAX_STORE_RETRIES, 'retries, skipping post');
        postReasonings.set(article, {
          shouldHide: false,
          reasoning: 'Could not extract post data from store.'
        });
        markPostVerified(article);
        return;
      }
      article.dataset.ffStoreRetries = String(retries + 1);
      processedPosts.delete(article);
      return;
    }

    if (!isPostIdentityCurrent(adapter, article, identity) || generation !== filterGeneration
        || !enabled || currentPostDecision(adapter, article)?.userOverride) return;

    // Clear retry counter on success
    delete article.dataset.ffStoreRetries;

    const hasText = adapter.virtualized ? ownWords(content.text) > 0 : content.text.trim().length > 0;
    if (adapter.virtualized) syncBounceButton(article, { identity, hasWords: hasText });
    if (!hasText) {
      releaseRemount(article);
      postReasonings.set(article, {
        shouldHide: false,
        reasoning: 'No text to evaluate.'
      });
      markPostVerified(article);
      return;
    }

    const evaluationId = crypto.randomUUID();
    registerEvaluation(evaluationId, article, identity, generation);
    try {
      console.log('[Bouncer] Sending evaluatePost message for:', content.text?.substring(0, 60));
      const evaluatePromise = chrome.runtime.sendMessage({
          type: 'evaluatePost',
          evaluationId,
          post: formatPostForEvaluation(content),
          postUrl: content.postUrl || null,
          siteId: adapter.siteId
        });
      // Queue retirement has no verdict. Release the article through the same
      // guarded retry path so surviving SPA content can submit fresh work.
      const response = (await evaluatePromise as PipelineResponse) ?? {
        retry: true, reasoning: 'Post evaluation interrupted.', retryAfterMs: 1000,
      };
      releaseEvaluation(evaluationId);
      console.log('[Bouncer] evaluatePost response:', JSON.stringify(response)?.substring(0, 200));

      if (!isPostIdentityCurrent(adapter, article, identity) || generation !== filterGeneration
          || !enabled || currentPostDecision(adapter, article)?.userOverride) return;

      // The setting may have changed while inference was in flight. Do not let
      // a late response fade or hide a reply after the user has opted out.
      if (replyFilteringIsDisabled(article)) {
        restoreReplyPost(article);
        processedPosts.delete(article);
        return;
      }

      if (!('shouldHide' in response) || !response.shouldHide) releaseRemount(article);
      if ('retry' in response) {
        // Retryable native-service or settings changes —
        // remove from processed so the post is re-evaluated once a model is ready.
        // The feed-level model-status indicator (storage-driven) explains what to do.
        processedPosts.delete(article);
        markPostVerified(article);
        if (response.retryAfterMs !== undefined) {
          setTimeout(() => {
            if (article.isConnected
                && isPostIdentityCurrent(adapter, article, identity)
                && generation === filterGeneration && enabled
                && adapter.shouldProcessCurrentPage()
                && !currentPostDecision(adapter, article)?.userOverride
                && !article.dataset.filteredByExtension
                && !processedPosts.has(article)) {
              processPost(article);
            }
          }, response.retryAfterMs);
        }
        return;
      }

      if ('error' in response) {
        // Per-post failure: retain the error and keep this post visible.
        markPostFailed(article, identity);
        postReasonings.set(article, { shouldHide: false, isModelError: true, reasoning: response.reasoning });
        if (content.postUrl) errorPostUrls.add(content.postUrl);
        article.dataset.errorType = response.error;
        const verificationBar = getVerificationBar(article);
        verificationBar.classList.remove('pending', 'verified');
        // This post keeps its error marker; later posts continue normally.
        article.removeAttribute('data-ff-pending');
        article.classList.add('ff-error');
        return;
      }

      failures.delete(article);
      // A new score proves the model works, so earlier failures are worth another try.
      if (response.scores && !response.cached) retryFailedPosts();

      postReasonings.set(article, {
        shouldHide: response.shouldHide,
        reasoning: response.reasoning || 'No reasoning available',
        category: response.category ?? null,
        matches: response.matches,
        userOverride: response.userOverride,
        scores: response.scores,
        textSent: response.textSent,
        model: response.model,
        timestamp: response.userOverride ? undefined : response.timestamp,
      });
      rememberPostDecision(article, { identity, shouldHide: response.shouldHide, matches: response.matches, userOverride: response.userOverride, evaluationText: formatPostForEvaluation(content) });

      if (response.shouldHide) {
        if (content.postUrl) {
          errorPostUrls.delete(content.postUrl);
        }

        // Re-extract fresh DOM data for display HTML (links, emojis, formatting)
        const freshContent = extractPostContent(article);
        const mergedContent: PostContent = {
          ...content,
          // Images: always use store data (complete from the start)
          imageUrls: content.imageUrls?.length > 0 ? content.imageUrls : freshContent.imageUrls,
          // Display HTML: always prefer DOM (has rich formatting)
          textHtml: freshContent.textHtml || content.textHtml,
          quote: freshContent.quote || content.quote,
          // Best of both for metadata
          postUrl: content.postUrl || freshContent.postUrl,
          avatarUrl: freshContent.avatarUrl || content.avatarUrl,
        };

        // Store in filtered posts list
        storeFilteredPost(article, mergedContent, response.reasoning, response.category || null, response.matches, response.userOverride, formatPostForEvaluation(content), response);

        const hideIfCurrent = () => {
          const decision = currentPostDecision(adapter, article);
          if (isPostIdentityCurrent(adapter, article, identity) && generation === filterGeneration
              && enabled && !replyFilteringIsDisabled(article) && decision?.shouldHide) {
            hidePost(article);
          } else if (!decision?.userOverride) {
            restoreFilteredContainer(adapter.getPostContainer(article), article);
          }
        };

        const bar = article.querySelector('.post-verification-bar');
        const wasVerified = bar && bar.classList.contains('verified');

        // Nobody sees a fade outside the viewport. Posts above it are
        // hidden later by the observer when they scroll into view.
        const { top, bottom } = adapter.getPostContainer(article).getBoundingClientRect();

        if (bottom <= 0 || top >= window.innerHeight) {
          hideIfCurrent();
        } else if (wasVerified) {
          article.style.transition = 'opacity 0.3s ease';
          article.style.opacity = '0';
          scheduleFilteredHide(article, hideIfCurrent);
        } else if (response.cached) {
          // Instant hide for cache hits (post was already evaluated in a prior scroll)
          hideIfCurrent();
        } else {
          // Animated fade-out for fresh evaluations
          article.style.transition = 'opacity 0.3s ease';
          article.style.opacity = '0';
          scheduleFilteredHide(article, hideIfCurrent);
        }
      } else {
        if (content.postUrl) {
          errorPostUrls.delete(content.postUrl);
        }
        markPostVerified(article);
      }
    } catch (err) {
      console.debug('Post evaluation error:', err);
      releaseEvaluation(evaluationId);
      if (!isPostIdentityCurrent(adapter, article, identity) || generation !== filterGeneration
          || !enabled || currentPostDecision(adapter, article)?.userOverride) return;
      releaseRemount(article);
      markPostFailed(article, identity);
      postReasonings.set(article, {
        shouldHide: false,
        reasoning: `Error evaluating: ${(err instanceof Error) ? err.message : 'Unknown error'}`
      });
      markPostVerified(article);
    }
  }

  // Process a single post - sends it to background for evaluation
  function processPost(article: HTMLElement, forceForYou = false) {
    if (!article.isConnected || !article.matches(adapter.selectors.post) || adapter.isOverlayRoute?.()) return;
    if (adapter.restoreRecycledPost(article)) resetPostForRecycling(article);
    if (!enabled) return;
    if (!forceForYou && !adapter.shouldProcessCurrentPage()) { console.log('[Bouncer] processPost: skipped (shouldProcessCurrentPage false, path:', window.location.pathname, ')'); return; }

    if (adapter.isMainPost(article)) return;

    addContextMenuHandler(article);
    syncBounceButton(article);

    // "Filter replies/comments" toggle: on a permalink page everything
    // below the main post is a reply. The main-timeline filter is
    // unaffected because adapter.isPermalinkView() is false there.
    if (replyFilteringIsDisabled(article)) {
      // X can resurface cached conversation DOM after the toggle-off sweep.
      // Restore any reply that still carries Bouncer's hidden-container state.
      restoreReplyPost(article);
      return;
    }

    if (adapter.virtualized && processedPosts.has(article)
        && lastProcessedContent.get(article) !== postIdentity(adapter, article)) {
      resetPostForRecycling(article);
    }
    if (processedPosts.has(article)) return;
    if (article.dataset.filteredByExtension) return;

    processedPosts.add(article);

    const contentKey = postIdentity(adapter, article);
    lastProcessedContent.set(article, contentKey);

    const explicit = adapter.virtualized && currentPostDecision(adapter, article);
    if (explicit && explicit.userOverride) {
      reattachManualHide(article, explicit);
      return;
    }
    if (forceForYou || adapter.shouldProcessCurrentPage()) {
      evaluatePost(article, !forceForYou).catch(err => console.error('[Bouncer] evaluatePost failed:', err));
    }
  }

  function markPostFailed(article: HTMLElement, identity: string) {
    failedPosts.add(article);
    const previous = failures.get(article);
    failures.set(article, { identity, count: previous?.identity === identity ? previous.count + 1 : 1 });
  }

  function retryFailedPosts() {
    for (const article of findPosts()) {
      if (!failedPosts.has(article) || (failures.get(article)?.count ?? 0) >= MAX_POST_FAILURES) continue;
      const url = adapter.getPostUrl(article);
      if (url) errorPostUrls.delete(url);
      article.classList.remove('ff-error');
      delete article.dataset.errorType;
      processedPosts.delete(article);
      processPost(article);
    }
  }

  function retryAllFailedPosts() {
    findPosts().forEach(article => failures.delete(article));
    retryFailedPosts();
  }

  function processExistingPosts(forceForYou = false) {
    retryFailedPosts();
    findPosts().forEach(article => processPost(article, forceForYou));
  }

  function reEvaluateAllPosts(reuseScored = false) {
    if (!settingsInitialized || !enabled || !adapter.shouldProcessCurrentPage()) return;
    const posts = findPosts();
    const skipReplies = !filterReplies && adapter.isPermalinkView();
    posts.forEach(article => {
      if (adapter.getPostContainer(article).dataset.filteredByExtension) {
        return;
      }
      if (adapter.isMainPost(article)) return;
      if (skipReplies) return;
      if (currentPostDecision(adapter, article)?.userOverride) return;
      if (reuseScored && currentPostDecision(adapter, article)
          && hasScoresForFilters(postReasonings.get(article)?.scores, filterPhrases)) return;

      processedPosts.delete(article);

      // Defer the pending indicator — cache hits resolve quickly and we don't
      // want posts to flash the dim/bar state when the evaluation comes back
      // before the timer fires. If the evaluation resolves before the timer
      // fires, the post never goes through the pending UI; true cache misses
      // still show pending after the short delay.
      const generation = filterGeneration;
      const identity = postIdentity(adapter, article);
      const pendingTimer = setTimeout(() => {
        if (generation === filterGeneration && isPostIdentityCurrent(adapter, article, identity)
            && enabled && !replyFilteringIsDisabled(article) && !currentPostDecision(adapter, article)?.userOverride) markPostPending(article);
      }, 120);
      evaluatePost(article)
        .catch(err => console.error('[Bouncer] evaluatePost failed:', err))
        .finally(() => clearTimeout(pendingTimer));
    });
  }

  // ==================== Post Re-evaluation ====================

  function schedulePostReeval(article: HTMLElement) {
    if (!article.isConnected) return;

    if (pendingPostReeval.has(article)) {
      clearTimeout(pendingPostReeval.get(article));
    }

    const timeoutId = setTimeout(() => {
      pendingPostReeval.delete(article);

      if (!article.isConnected || !article.matches(adapter.selectors.post)) return;
      if (adapter.virtualized && (!enabled || !adapter.shouldProcessCurrentPage() || adapter.isMainPost(article))) return;

      // Lightweight content key to detect DOM recycling
      const contentKey = postIdentity(adapter, article);

      const previousKey = lastProcessedContent.get(article);
      if (previousKey === contentKey) {
        // The action bar can hydrate after both the text and verdict.
        if (adapter.virtualized) syncBounceButton(article);
        return;
      }

      lastProcessedContent.set(article, contentKey);
      if (currentPostDecision(adapter, article)?.userOverride) return;
      resetPostForRecycling(article);
      processPost(article, !adapter.virtualized);
    }, POST_REEVAL_DELAY);

    pendingPostReeval.set(article, timeoutId);
  }

  // ==================== Observer ====================

  function suspendVirtualizedFeed() {
    adapter.releaseHiddenPosts?.(() => true);
    for (const article of findPosts()) {
      restoreFilteredContainer(adapter.getPostContainer(article), article);
      if (pendingPosts.has(article)) markPostVerified(article);
      processedPosts.delete(article);
    }
  }

  let observingPosts = false;
  function observePosts() {
    if (observingPosts) return;
    observingPosts = true;
    let scope = adapter.shouldProcessCurrentPage() ? location.pathname : null;
    let overlaid = false;
    const observer = new MutationObserver((mutations) => {
      // Overlays temporarily stop discovery, but the underlying feed still
      // owns its decisions, hidden permalinks and virtualizer measurements.
      if (adapter.isOverlayRoute?.()) {
        overlaid = true;
        return;
      }
      if (!enabled && !adapter.hasDeferredRestores) return;
      const nextScope = adapter.shouldProcessCurrentPage() ? location.pathname : null;
      if (enabled && adapter.virtualized && nextScope !== scope) {
        // SPA navigation can reuse both a timeline and the exact same rows.
        // Rules from Home must not leak onto profiles or the opened post.
        scope = nextScope;
        overlaid = false;
        filterGeneration++;
        suspendVirtualizedFeed();
        removeBounceControls();
        placePanel();
        if (scope) processExistingPosts();
        return;
      }
      if (enabled && overlaid && nextScope) {
        overlaid = false;
        for (const article of findPosts()) {
          if (!currentPostDecision(adapter, article)) processPost(article);
        }
        return;
      }
      const active = enabled && !!nextScope;
      if (!active && !adapter.hasDeferredRestores) return;

      const mounted = (article: HTMLElement) => active ? processPost(article) : adapter.restoreRecycledPost(article);
      for (const mutation of mutations) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        // The x-web wrapper and virtualizer row both enclose the article.
        const changedArticle = mutation.attributeName === 'data-href' || mutation.attributeName === 'data-index'
          ? target?.querySelector<HTMLElement>(adapter.selectors.post)
          : target?.closest<HTMLElement>(adapter.selectors.post);
        if (changedArticle) {
          if (adapter.virtualized && (adapter.restoreRecycledPost(changedArticle)
              || (hasScheduledFilteredHide(changedArticle) && !currentPostDecision(adapter, changedArticle)))) {
            resetPostForRecycling(changedArticle);
            lastProcessedContent.delete(changedArticle);
          }
          if (active) schedulePostReeval(changedArticle);
        }
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const el = node as HTMLElement;
          if (!el.querySelectorAll) continue;

          if (el.matches?.(adapter.selectors.post)) mounted(el);
          el.querySelectorAll<HTMLElement>(adapter.selectors.post).forEach(mounted);
          if (!active) continue;

          // Watch for text mutations (DOM recycling detection)
          el.querySelectorAll(adapter.selectors.mutations)
            .forEach(mutEl => {
              const article = mutEl.closest<HTMLElement>(adapter.selectors.post);
              if (article) {
                schedulePostReeval(article);
              }
            });
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: adapter.virtualized ? ['href', 'data-href', 'data-index', 'aria-selected'] : ['href'],
      subtree: true
    });
  }

  // ==================== Init ====================

  // Listen before the initial snapshot so setting changes outrank that read.
  chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName && areaName !== 'local') return;
      if (!settingsInitialized) Object.keys(changes).forEach(key => settingsChangedDuringInit.add(key));
      if (changes.enabled) {
        filterGeneration++;
        enabled = changes.enabled.newValue as boolean;
        if (enabled && settingsInitialized) {
          if (pendingStrictnessReconcile) {
            reconcileCurrentStrictness();
            pendingStrictnessReconcile = false;
          }
          observePosts();
          processExistingPosts();
        } else if (adapter.virtualized) {
          suspendVirtualizedFeed();
        } else {
          findPosts().forEach(article => {
            if (currentPostDecision(adapter, article)?.userOverride) return;
            if (hasScheduledFilteredHide(article) || pendingPosts.has(article)) {
              resetPostForRecycling(article);
            } else if (adapter.getPostContainer(article).dataset.filteredByExtension !== 'true') {
              // Release visible/in-flight posts so re-enabling can process them.
              processedPosts.delete(article);
            }
          });
        }
      }
      if (changes[descriptionsKey]) {
        syncFilterPhrases();
        const oldDescs = activePhrases(changes[descriptionsKey].oldValue);
        const newDescs = activePhrases(changes[descriptionsKey].newValue);
        filterPhrases = newDescs;
        if (oldDescs.length !== newDescs.length || oldDescs.some((phrase, index) => phrase !== newDescs[index])) {
          filterGeneration++;
          reconcileFilterChanges(newDescs, false);
          reEvaluateAllPosts();
        }
      }
      if (changes[strictFiltersKey]) {
        // The descriptions branch owns filterPhrases from the event's own values;
        // an async read here could land after a newer phrase event.
        getFilterSettings(descriptionsKey).then(({ strictFilters }) => applyStrictFilters(strictFilters))
          .catch(error => console.error('[Bouncer] Failed to read filter strictness:', error));
      }
      if (changes.filterReplies) {
        filterReplies = changes.filterReplies.newValue !== false;
        if (filterReplies) {
          // Toggling back on: replies the user scrolled past while the
          // setting was off were never submitted; re-evaluate them now.
          reEvaluateAllPosts();
        } else if (adapter.isPermalinkView()) {
          // Toggling off: undo what we'd already hidden on this permalink
          // page so the user sees the replies they wanted without a
          // reload. We deliberately only touch replies on this page —
          // home-timeline filtering is unaffected by this setting.
          adapter.releaseHiddenPosts?.(() => true);
          findPosts().forEach(article => {
            if (adapter.isMainPost(article)) return;
            restoreReplyPost(article, true);
            processedPosts.delete(article);
          });
        }
      }
    });


  async function init() {
    const [data, filters] = await Promise.all([
      getStorage(['enabled', 'filterReplies', 'panelOpen']), getFilterSettings(descriptionsKey),
    ]);
    if (!settingsChangedDuringInit.has('enabled')) enabled = data.enabled !== false;
    // Fresh profiles filter replies until the setting is explicitly disabled.
    if (!settingsChangedDuringInit.has('filterReplies')) filterReplies = data.filterReplies !== false;
    if (!settingsChangedDuringInit.has(descriptionsKey)) filterPhrases = filters.descriptions;
    const strict = settingsChangedDuringInit.has(strictFiltersKey) ? getStrictFilterPhrases() : filters.strictFilters;
    reconcileFilterStrictness(filterPhrases, strict, []);
    settingsInitialized = true;

    if (enabled) {
      observePosts();
      processExistingPosts();
    }

    // Chrome can stop the worker, and drop its requests, while this tab is hidden.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) retryAllFailedPosts();
    });

    startPanel(data.panelOpen === true);
    initPanelState();

    // Observe for sidebar appearing later or being replaced during SPA navigation
    const uiObserver = new MutationObserver(placePanel);
    uiObserver.observe(document.body, { childList: true, subtree: true });

    // Hide bouncer sidebar when Twitter's search bar is focused
    setupSearchBarHide();

    // Observe for theme changes (platform changes body background color)
    const themeObserver = new MutationObserver(() => {
      updateTheme();
    });
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
    if (adapter.virtualized) {
      themeObserver.observe(document.documentElement, { attributeFilter: ['style', 'class', 'data-theme'] });
    }

    // Restore BottomBar opacity when clicked
    document.addEventListener('click', (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const bottomBar = adapter.selectors.bottomBar && target ? target.closest<HTMLElement>(adapter.selectors.bottomBar) : null;
      if (bottomBar) {
        bottomBar.style.opacity = '1';
      }
    });

    // Fallback recovery: periodically check for posts stuck in pending state
    setInterval(() => {
      if (!enabled || adapter.isOverlayRoute?.()) return;
      if (pendingPosts.size === 0) return;

      const now = Date.now();

      for (const article of pendingPosts) {
        if (!article.isConnected) {
          pendingPosts.delete(article);
          continue;
        }

        if (article.dataset.filteredByExtension) {
          pendingPosts.delete(article);
          continue;
        }
        const startTime = parseInt(article.dataset.pendingStartTime || '0', 10);
        if (now - startTime < stuckPostCheckDelay) continue;

        if (processedPosts.has(article)) {
          const content = extractPostContent(article);
          if (content.postUrl && errorPostUrls.has(content.postUrl)) continue;
          processedPosts.delete(article);
          pendingPosts.delete(article);
          processPost(article, true);
        } else {
          // Article stuck in pendingPosts with no active evaluation (e.g. came
          // from reEvaluateAllPosts which clears processedPosts before evaluating).
          // Release it so it's visible at full opacity instead of lingering.
          markPostVerified(article);
        }
      }
    }, stuckPostCheckDelay);
  }

  // ==================== Message Listener ====================

  chrome.runtime.onMessage.addListener((message: BackgroundToContentMessage, _sender, sendResponse) => {
    switch (message.type) {
      case 'ping':
        sendResponse({ alive: true });
        return;
      case 'errorStatusUpdate':
        sendResponse({ received: true });
        break;
      case 'evaluationStarted': {
        const article = articleForEvaluation(message.evaluationId);
        if (article) initDetectorStates(article, message.detectorNames);
        sendResponse({ received: true });
        break;
      }
      case 'detectorResponse': {
        const article = articleForEvaluation(message.evaluationId);
        if (article) {
          const status = message.skipped ? 'skipped'
                       : message.error ? 'error'
                       : 'success';
          updateDetectorState(article, message.detectorName, {
            status,
            shouldHide: message.shouldHide,
            reasoning: message.reasoning,
            category: message.category ?? null,
            matches: message.matches,
            error: message.error,
            skipReason: message.skipReason,
          });
        } else {
          console.debug('[Bouncer] detectorResponse: no article for id', message.evaluationId);
        }
        sendResponse({ received: true });
        break;
      }
      case 'getPositions': {
        const positions: Record<string, number> = {};
        const postUrlsSet = new Set<string>(message.postUrls || []);
        const evaluationIds = message.evaluationIds || [];

        const distanceFor = (article: HTMLElement): number => {
          return postViewportPriority(article.getBoundingClientRect(), window.innerHeight);
        };

        const allPosts = findPosts();
        allPosts.forEach(article => {
          const content = extractPostContent(article);
          if (!content.postUrl) return;

          if (postUrlsSet.has(content.postUrl)) {
            positions[content.postUrl] = distanceFor(article);
          }
        });

        for (const id of evaluationIds) {
          const article = articleForEvaluation(id);
          if (article?.isConnected) {
            positions[id] = distanceFor(article);
          }
        }

        sendResponse({ positions });
        break;
      }
    }
  });

  // Notify background to reset queue state for this page load
  chrome.runtime.sendMessage({ type: 'pageLoad' }).catch(() => {
    // Ignore errors if background isn't ready yet
  });

  // Start when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { init().catch(err => console.error('[Bouncer] Init failed:', err)); });
  } else {
    init().catch(err => console.error('[Bouncer] Init failed:', err));
  }
})();
