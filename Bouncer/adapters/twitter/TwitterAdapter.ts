import type { PlatformAdapter, PlatformSelectors, PostContent, QuoteContent } from '../../src/types';

const XWEB_QUOTE_FRAME = '[data-slot="embedded-tweet-frame"]';
const XWEB_TEXT = 'div[dir="auto"][lang]';
const XWEB_STATUS_PATH = /^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)\/?$/;
const XWEB_HEADER = '[data-anchor-to-hovered-child]';
const XWEB_EMBEDS = `article, ${XWEB_QUOTE_FRAME}, [role="link"]:not(a), [data-press-control],
  [data-slot="xds-context-menu-trigger"], [role="group"], [data-engagement-action], header, button`;

function xwebStatusUrl(href: string | null): string | null {
  if (!href) return null;
  try {
    const url = new URL(href, 'https://x.com');
    if (url.protocol !== 'https:' || !/^(?:www\.)?(?:x|twitter)\.com$/i.test(url.host)
        || !XWEB_STATUS_PATH.test(url.pathname)) return null;
    return 'https://x.com' + url.pathname.replace(/\/$/, '');
  } catch {
    return null;
  }
}

/** Display fields shared by a store post and its optional quote. */
interface StorePost {
  fullText: string;
  userName: string;
  userHandle: string;
  userAvatarUrl: string | null;
  imageUrls: string[];
}

interface TweetStoreData extends StorePost {
  postUrl: string | null;
  videoThumbnailUrls: string[];
  mediaBlurred?: boolean;
  quotedTweet?: StorePost | null;
}

interface StoreResult {
  requestId: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

function isRelayPost(value: unknown): value is StorePost & Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const post = value as Record<string, unknown>;
  return typeof post.fullText === 'string' && typeof post.userName === 'string'
    && typeof post.userHandle === 'string' && /^@\w{1,15}$/.test(post.userHandle)
    && (post.userAvatarUrl === null || isXWebImage(post.userAvatarUrl))
    && Array.isArray(post.imageUrls) && post.imageUrls.every(isXWebImage);
}

function isXWebImage(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://pbs.twimg.com/');
}

// The page owns the event channel. Accept only the requested post, with
// separately validated display metadata and no page-supplied HTML.
function isRelayData(value: unknown, id: string, url: string): value is TweetStoreData {
  return isRelayPost(value) && value.tweetId === id
    && typeof value.postUrl === 'string' && value.postUrl.toLowerCase() === url.toLowerCase()
    && value.postUrl === `https://x.com/${value.userHandle.slice(1)}/status/${id}`
    && Array.isArray(value.videoThumbnailUrls) && value.videoThumbnailUrls.every(isXWebImage)
    && (value.mediaBlurred === undefined || typeof value.mediaBlurred === 'boolean')
    && (value.quotedTweet == null || isRelayPost(value.quotedTweet));
}

interface FilteredCellPost {
  article: HTMLElement;
  identity: string;
}

const FIBER_EXTRACTOR_LOAD_TIMEOUT_MS = 2_000;

window.BouncerAdapter = class TwitterAdapter implements PlatformAdapter {
  siteId = 'twitter' as const;

  private readonly _xweb = document.documentElement.hasAttribute('data-app-version');
  readonly virtualized = this._xweb;

  selectors: PlatformSelectors = this._xweb ? {
    // The opened permalink has no clickable wrapper. Its quoted article is
    // still a descendant of the same li and must never become a second post.
    post: `li article:not(article article):not(${XWEB_QUOTE_FRAME} article)`,
    sidebar: 'main ~ aside',
    sidebarContent: 'main ~ aside > div > div:last-child',
    primaryColumn: 'main',
    nav: 'nav[role="navigation"]',
    bottomBar: '[data-bottom-bar]',
    mutations: XWEB_TEXT,
    textContent: XWEB_TEXT,
  } : {
    post: 'article[data-testid="tweet"]',
    sidebar: '[data-testid="sidebarColumn"]',
    sidebarContent: 'div[data-testid="sidebarColumn"] > div > div > div > div',
    primaryColumn: '[data-testid="primaryColumn"]',
    nav: 'nav[role="navigation"]',
    bottomBar: 'div[data-testid="BottomBar"]',
    mutations: '[data-testid="tweetText"]',
    textContent: '[data-testid="tweetText"]',
  };

  private _fiberExtractorReady = false;
  private _fiberExtractorLoading: Promise<boolean> | null = null;
  private _fiberExtractorResultListenerAttached = false;
  private _pendingStoreRequests = new Map<string, (result: StoreResult) => void>();
  private _filteredCellPosts = new WeakMap<HTMLElement, FilteredCellPost>();
  private readonly _hiddenUrls = new Set<string>();
  private readonly _deferredRestores = new Set<string>();
  private _hiddenStyle?: HTMLStyleElement;

  constructor() {
    // Start loading eagerly; initial posts must still await its real load event.
    void this.initFiberExtractor();
    if (!this._xweb) this._initFilteredPostObserver();
  }

  _initFilteredPostObserver() {
    // Watches tweets marked data-filtered-by-extension (above viewport when filtered).
    // Fades them out once their top is 100px below the top of the viewport.
    const fadingOut = new Set<Element>();
    const scrollHandler = () => {
      const marked = document.querySelectorAll('[data-filtered-by-extension="true"]');
      for (const el of marked) {
        if (!(el instanceof HTMLElement)) continue;
        const filteredPost = this._filteredCellPosts.get(el);
        if (!filteredPost) continue;
        const isCurrentPost = () => this._isFilteredCellPostCurrent(el, filteredPost);
        if (!isCurrentPost()) {
          this._restoreOwnedCell(el);
          continue;
        }
        if (el.style.display === 'none' || fadingOut.has(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top >= 100) {
          fadingOut.add(el);
          el.style.transition = 'opacity 0.3s ease';
          el.style.opacity = '0';
          setTimeout(() => {
            // Restoration or X cell recycling can happen during the fade.
            // An older timer may only hide the post it was scheduled for.
            const ownsMarker = this._filteredCellPosts.get(el) === filteredPost;
            const postIsCurrent = isCurrentPost();
            if (ownsMarker && postIsCurrent && el.dataset.filteredByExtension === 'true') {
              el.style.display = 'none';
            } else {
              el.style.opacity = '';
              el.style.transition = '';
              if (ownsMarker) {
                if (!postIsCurrent) this._restoreOwnedCell(el);
                else this._filteredCellPosts.delete(el);
              }
            }
            fadingOut.delete(el);
          }, 300);
        }
      }
    };
    window.addEventListener('scroll', scrollHandler, { passive: true });
  }

  extractPostContent(article: HTMLElement): PostContent {
    if (this._xweb) return this._extractXWebPostContent(article);

    const authorEl = article.querySelector('[data-testid="User-Name"]');
    const author = authorEl ? (authorEl.textContent ?? '') : '';

    // Handle: look for @-prefixed text in User-Name links
    const userNameLinks = article.querySelectorAll('[data-testid="User-Name"] a[role="link"]');
    let handle = '';
    userNameLinks.forEach(link => {
      const linkText = link.textContent ?? '';
      if (linkText.startsWith('@')) handle = linkText;
    });

    // Avatar — require [src] to skip unloaded placeholders; try multiple patterns
    const avatarImg = article.querySelector('[data-testid="Tweet-User-Avatar"] img[src*="twimg.com"]')
      || article.querySelector('[data-testid="Tweet-User-Avatar"] img[src]')
      || article.querySelector('img[src*="profile_images"]');
    const avatarSrc = (avatarImg as HTMLImageElement | null)?.src || '';
    const avatarUrl = (avatarSrc && !avatarSrc.startsWith('data:') && avatarSrc !== '') ? avatarSrc : null;

    // Timestamp text
    const timeEl = article.querySelector('time');
    const timeText = timeEl ? timeEl.textContent : null;

    const tweetTextEls = Array.from(article.querySelectorAll('[data-testid="tweetText"]'));
    // Only the first own text block enters classification. A bare quote can
    // have a tweetText block only inside its quote card or nested article.
    const mainTextEl = tweetTextEls.find(el => el.parentElement && this._isOwnPostElement(article, el.parentElement));
    const text = mainTextEl?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

    // Main tweet text as HTML (preserves links, emojis, formatting)
    const textHtml = mainTextEl ? mainTextEl.innerHTML : '';

    // Quote tweet — extract full metadata from the quote card container
    let quote: QuoteContent | null = null;
    const quoteTextEl = tweetTextEls.find(el => el !== mainTextEl);
    if (quoteTextEl) {
      // The quote card is the nearest ancestor with role="link"
      const quoteCard = quoteTextEl.closest('[role="link"]');

      let qAuthor = '', qHandle = '', qAvatarUrl: string | null = null, qTimeText: string | null = null;
      if (quoteCard) {
        // Author and handle from User-Name inside the quote card
        const qUserName = quoteCard.querySelector('[data-testid="User-Name"]');
        if (qUserName) {
          const qNameLinks = qUserName.querySelectorAll('a[role="link"]');
          qNameLinks.forEach(link => {
            const qLinkText = link.textContent ?? '';
            if (qLinkText.startsWith('@')) {
              qHandle = qLinkText;
            }
          });
          // Display name: text before the handle
          const fullText = qUserName.textContent || '';
          if (qHandle) {
            const idx = fullText.indexOf(qHandle);
            if (idx > 0) qAuthor = fullText.substring(0, idx);
          } else {
            qAuthor = fullText;
          }
        }
        // Avatar
        const qAvatarImg = quoteCard.querySelector('[data-testid="Tweet-User-Avatar"] img[src]')
          || quoteCard.querySelector('img[src*="profile_images"]');
        const qSrc = (qAvatarImg as HTMLImageElement | null)?.src || '';
        qAvatarUrl = (qSrc && !qSrc.startsWith('data:')) ? qSrc : null;

        // Timestamp
        const qTime = quoteCard.querySelector('time');
        qTimeText = qTime ? qTime.textContent : null;
      }

      quote = {
        textHtml: quoteTextEl.innerHTML,
        author: qAuthor,
        handle: qHandle,
        avatarUrl: qAvatarUrl,
        timeText: qTimeText,
      };
    }

    return {
      text, author, handle, avatarUrl, timeText, textHtml, quote,
      postUrl: this.getPostUrl(article),
      ...this._extractMedia(article),
    };
  }

  // The same text and status selectors also match quotes, cards, headers
  // and media. Stop at the owning article (or the quote being displayed).
  private _xwebOwn(scope: Element, element: Element): boolean {
    const boundary = element.parentElement?.closest(`${XWEB_EMBEDS}, ${XWEB_HEADER}, ${XWEB_TEXT}, a`);
    return !boundary || boundary === scope || !scope.contains(boundary);
  }

  private _xwebStatus(scope: Element) {
    // A timeline row has a clickable wrapper. A permalink's opened post
    // only has the timestamp. During row reuse the two can briefly disagree.
    const wrapper = scope.parentElement?.closest('[role="link"][data-href]');
    const wrapperUrl = wrapper && scope.closest('li')?.contains(wrapper)
      ? xwebStatusUrl(wrapper.getAttribute('data-href')) : null;
    for (const link of scope.querySelectorAll('a[href*="/status/"]')) {
      if (!this._xwebOwn(scope, link) || link.querySelector(`${XWEB_TEXT}, ${XWEB_EMBEDS}`)) continue;
      const postUrl = xwebStatusUrl(link.getAttribute('href'));
      if (!postUrl) continue;
      if (wrapperUrl && wrapperUrl.toLowerCase() !== postUrl.toLowerCase()) {
        return { postUrl: null, timeText: null, conflict: true };
      }
      return { postUrl, timeText: link.textContent?.trim() || null, conflict: false };
    }
    return { postUrl: wrapperUrl, timeText: null, conflict: false };
  }

  private _xwebText(scope: Element) {
    const block = Array.from(scope.querySelectorAll(XWEB_TEXT)).find(el => this._xwebOwn(scope, el));
    if (!block) return { text: '', textHtml: '' };
    // Keep rich links in the panel, but omit link previews and controls
    // from the model text, just as the store path strips t.co references.
    const exclude = `${XWEB_EMBEDS}, ${XWEB_HEADER}`;
    let own = block;
    let textHtml = block.innerHTML;
    if (block.querySelector(`${exclude}, a`)) {
      own = block.cloneNode(true) as Element;
      own.querySelectorAll(exclude).forEach(el => el.remove());
      textHtml = own.innerHTML;
      for (const link of own.querySelectorAll('a')) {
        if (!/^[@#$]/.test(link.textContent?.trim() ?? '')) link.replaceWith(' ');
      }
    }
    const text = (own.textContent ?? '').replace(/https?:\/\/t\.co\/\w+/gi, '').replace(/\s+/g, ' ').trim();
    return { text, textHtml };
  }

  private _xwebAuthor(scope: Element) {
    const header = Array.from(scope.querySelectorAll(XWEB_HEADER)).find(el => this._xwebOwn(scope, el));
    const author = header?.querySelector('a div[dir="auto"]')?.textContent?.trim() ?? '';
    const handle = Array.from(header?.querySelectorAll('a span') ?? [])
      .map(el => el.textContent?.trim() ?? '').find(text => /^@\w+$/.test(text)) ?? '';
    // An affiliation badge can also use profile_images and follows the avatar.
    const avatarUrl = header?.querySelector<HTMLImageElement>('img[src^="https://pbs.twimg.com/profile_images/"]')?.src ?? null;
    return { author, handle, avatarUrl };
  }

  private _extractXWebPostContent(article: HTMLElement): PostContent {
    const { postUrl, timeText, conflict } = this._xwebStatus(article);
    const frame = Array.from(article.querySelectorAll(XWEB_QUOTE_FRAME)).find(el => this._xwebOwn(article, el));
    const quoted = frame?.querySelector('article') ?? frame;
    const quote = quoted ? {
      ...this._xwebAuthor(quoted),
      textHtml: this._xwebText(quoted).textHtml,
      timeText: this._xwebStatus(quoted).timeText,
    } : null;
    const { text, textHtml } = this._xwebText(article);
    return {
      ...this._xwebAuthor(article), ...this._extractMedia(article),
      text: conflict ? '' : text, textHtml, quote, postUrl, timeText,
    };
  }

  private _extractMedia(article: HTMLElement) {
    const imageEls = article.querySelectorAll('img[src*="pbs.twimg.com/media"]');
    const imageUrls: string[] = [];
    imageEls.forEach(img => {
      let url = (img as HTMLImageElement).src;
      if (url.includes('?')) {
        url = url.split('?')[0] + '?format=jpg&name=medium';
      }
      if (!imageUrls.includes(url)) {
        imageUrls.push(url);
      }
    });

    const videoEls = article.querySelectorAll('video[poster]');
    videoEls.forEach(video => {
      const posterUrl = (video as HTMLVideoElement).poster;
      if (posterUrl && !imageUrls.includes(posterUrl)) {
        imageUrls.push(posterUrl);
      }
    });

    const videoThumbEls = article.querySelectorAll('img[src*="pbs.twimg.com/ext_tw_video_thumb"], img[src*="pbs.twimg.com/amplify_video_thumb"]');
    videoThumbEls.forEach(img => {
      const url = (img as HTMLImageElement).src;
      if (!imageUrls.includes(url)) {
        imageUrls.push(url);
      }
    });

    const hasMediaContainer = article.querySelector(this._xweb
      ? '[data-press-control], a[href*="/photo/"], img[alt="Video thumbnail"]'
      : '[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="card.wrapper"]'
    ) !== null;


    const imgElements = article.querySelectorAll('img');
    const hasLargeImages = Array.from(imgElements).some(img => {
      const src = img.src || '';
      if (src.includes('profile_images') || src.includes('emoji') || src.includes('hashflag')) {
        return false;
      }
      if (src.includes('pbs.twimg.com') && !src.includes('profile')) {
        return true;
      }
      const width = img.naturalWidth || img.width || parseInt(img.getAttribute('width') || '0') || 0;
      const height = img.naturalHeight || img.height || parseInt(img.getAttribute('height') || '0') || 0;
      return width > 200 || height > 200;
    });

    const hasPotentialMedia = hasMediaContainer || hasLargeImages || article.querySelectorAll('video').length > 0;

    return { imageUrls: this._xweb ? imageUrls.filter(isXWebImage) : imageUrls, hasMediaContainer: hasPotentialMedia };
  }

  shouldProcessCurrentPage() {
    const path = window.location.pathname;

    if ((path === '/home' || path === '/') && this._isHomeTab()) {
      return true;
    }

    if (this.isPermalinkView()) {
      return true;
    }

    if (path === '/explore' || path === '/search' || path.startsWith('/search/')) {
      return true;
    }

    return false;
  }

  private _isHomeTab() {
    const path = window.location.pathname;
    if (path !== '/home' && path !== '/') {
      return false;
    }

    if (this._xweb) {
      const tabBar = Array.from(document.querySelectorAll('[role="tablist"]'))
        .find(bar => !bar.closest('[role="dialog"], dialog'));
      // For you and Following are first in every locale. Pinned lists follow.
      const tabs = tabBar?.querySelectorAll('[role="tab"]');
      return !!tabs && [tabs[0], tabs[1]].some(tab => tab?.getAttribute('aria-selected') === 'true');
    }

    // Scope the signal to the primary timeline navigation. X also renders
    // selected tablists in composers and media pickers; a document-wide match
    // can mistake those controls for the active Home feed.
    const primaryColumn = document.querySelector(this.selectors.primaryColumn);
    const tabBar = primaryColumn?.querySelector('nav[role="navigation"] [role="tablist"]');
    if (!tabBar) return false;

    // X localizes tab labels. On /home, the selected timeline tab is the
    // locale-independent signal; matching English labels silently disables
    // Bouncer for non-English users.
    return tabBar.querySelector('[role="tab"][aria-selected="true"]') !== null;
  }

  isOverlayRoute(): boolean {
    if (!this._xweb) return false;
    const path = window.location.pathname;
    return path.startsWith('/compose/') || /^\/\w{1,15}\/status\/\d+\/(?:photo|video)\/\d+\/?$/.test(path);
  }

  isPermalinkView() {
    return !this.isOverlayRoute() && /^\/.+\/status\/\d+/.test(window.location.pathname);
  }

  isMainPost(article: HTMLElement) {
    if (!this.isPermalinkView()) {
      return false;
    }

    // Ancestors can precede the opened reply, in every locale. Identify the
    // opened post by its own timestamp, never a nested quoted timestamp.
    const pageStatusId = window.location.pathname.match(/\/status\/(\d+)/)?.[1];
    if (!pageStatusId) return false;
    const postUrl = this.getPostUrl(article);
    // Some detail layouts render the opened post's timestamp without a
    // self-link. Keep that post visible when no own status URL is available;
    // a quoted post's link must not defeat this protective fallback.
    if (!postUrl) return true;
    return this._getStatusId(postUrl) === pageStatusId;
  }

  private _isOwnPostElement(article: HTMLElement, element: Element): boolean {
    if (element.closest(this.selectors.post) !== article) return false;
    // X's quote card is a non-anchor role=link container. Media, link cards,
    // and tweet text may also contain controls or timestamps unrelated to
    // the containing post. Walk only within this article.
    for (let parent: Element | null = element; parent && parent !== article; parent = parent.parentElement) {
      if (parent.matches('[role="link"]:not(a), [data-testid="tweetText"], [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="card.wrapper"]')) {
        return false;
      }
      // Also handle an anchor wrapping a whole quote card, rather than just
      // the timestamp link used by the containing post.
      if (parent.matches('a') && parent.querySelector('[data-testid="tweetText"]')) return false;
    }
    return true;
  }

  private _getStatusId(href: string): string | null {
    try {
      const url = new URL(href, window.location.href);
      if (!/(^|\.)(x|twitter)\.com$/i.test(url.hostname)) return null;
      return url.pathname.match(/^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/|$)/)?.[1] || null;
    } catch {
      return null;
    }
  }

  getPostUrl(article: HTMLElement) {
    if (this._xweb) return this._xwebStatus(article).postUrl;
    for (const time of article.querySelectorAll('time')) {
      if (!this._isOwnPostElement(article, time)) continue;
      const group = time.closest('[role="group"]');
      if (group && article.contains(group)) continue;
      const timeLink = time.closest('a');
      if (!timeLink || !article.contains(timeLink)) continue;
      if (this._getStatusId(timeLink.href)) return timeLink.href;
    }
    return null;
  }

  getPostContentKey(article: HTMLElement) {
    if (this._xweb) {
      const { postUrl, conflict } = this._xwebStatus(article);
      return conflict ? '' : postUrl ?? this._xwebText(article).text.substring(0, 200);
    }
    return this.getPostUrl(article) || article.querySelector(this.selectors.textContent)?.textContent?.substring(0, 200) || '';
  }

  getPostContainer(article: HTMLElement): HTMLElement {
    if (this._xweb) return article.closest<HTMLElement>('li') || article;
    return article.closest<HTMLElement>('[data-testid="cellInnerDiv"]') || article;
  }

  hidePost(article: HTMLElement, includeThread = true, keepVisible?: (article: HTMLElement) => boolean) {
    const element = this.getPostContainer(article);
    if (this._xweb) {
      // Adjacent virtual rows need not be related. The legacy connector
      // heuristic has no equivalent in x-web's observed markup.
      this._hideXWebRow(element, article);
      return;
    }
    this._hideCell(element);
    if (!includeThread) return;

    // Also hide threaded replies that follow this tweet
    let sibling = element.nextElementSibling as HTMLElement | null;
    while (sibling) {
      if (!this._isReplyInThread(sibling)) break;
      const reply = this._primaryCellArticle(sibling);
      if (!reply || !keepVisible?.(reply)) this._hideCell(sibling);
      sibling = sibling.nextElementSibling as HTMLElement | null;
    }
  }

  private _hideXWebRow(row: HTMLElement, article: HTMLElement) {
    if (!article.matches(this.selectors.post)) return;
    const url = this.getPostUrl(article);
    this._filteredCellPosts.set(row, { article, identity: this._scrollFadeIdentity(article) });
    row.dataset.filteredByExtension = 'true';
    // A recycled article must not inherit the final frame of a fade.
    article.style.opacity = '';
    article.style.transition = '';
    if (url && !this._hiddenUrls.has(url)) {
      this._deferredRestores.delete(url);
      this._hiddenUrls.add(url);
      this._writeHiddenRules();
    }
    // Prefer the permalink CSS over a sticky inline hide. X can detach,
    // recycle and reinsert the very same element, including during pause.
    const wrapper = article.parentElement?.closest('[role="link"][data-href]');
    const href = wrapper?.getAttribute('data-href');
    if (!url || (href !== url && href !== new URL(url).pathname)) row.style.display = 'none';
    if (url && row.hasAttribute('data-index')) {
      row.dispatchEvent(new Event('ff-xweb-collapse-row', { bubbles: true }));
    }
  }

  private _writeHiddenRules() {
    if (!this._hiddenUrls.size) {
      this._hiddenStyle?.remove();
      return;
    }
    if (!this._hiddenStyle?.isConnected) {
      this._hiddenStyle = document.createElement('style');
      (document.head || document.documentElement).appendChild(this._hiddenStyle);
    }
    // Only xwebStatusUrl's canonical, restricted paths reach CSS. Match the
    // clickable wrapper outside the article, never a quote or a text link.
    const targets = Array.from(this._hiddenUrls, url => {
      const path = new URL(url).pathname;
      return `[data-href="${path}"],[data-href="${url}"]`;
    });
    this._hiddenStyle.textContent = `li:not([data-ff-changing]):has([role="link"]:is(${targets.join(',')}):not(article *, ${XWEB_QUOTE_FRAME})) { display: none !important; }`;
  }

  hasHiddenPermalink(url: string) {
    return this._hiddenUrls.has(url);
  }

  get hasDeferredRestores(): boolean {
    return this._deferredRestores.size > 0;
  }

  releaseHiddenPosts(release: (url: string) => boolean) {
    const released = new Set<string>();
    for (const url of this._hiddenUrls) {
      if (!release(url)) continue;
      this._hiddenUrls.delete(url);
      this._deferredRestores.add(url);
      released.add(url);
    }
    if (!released.size) return;
    // Drop CSS before measuring, including on rows which just remounted and
    // have only the CSS hide. A removed row has no marker to observe.
    this._writeHiddenRules();
    for (const article of document.querySelectorAll<HTMLElement>(this.selectors.post)) {
      const url = this.getPostUrl(article);
      if (!url || !released.has(url)) continue;
      const row = this.getPostContainer(article);
      if (this._filteredCellPosts.has(row)) this._restoreOwnedCell(row);
      this._restoreRowSize(row, url);
    }
  }

  private _restoreRowSize(row: HTMLElement, url: string | null) {
    // An offscreen index can already belong to a different post. Wait for
    // the permalink to mount with a live index, then measure it once.
    if (!row.isConnected || !/^\d+$/.test(row.dataset.index ?? '')) return;
    if (url) this._deferredRestores.delete(url);
    row.dispatchEvent(new Event('ff-xweb-restore-row', { bubbles: true }));
  }

  _hideCell(element: HTMLElement) {
    const article = this._primaryCellArticle(element);
    if (article) this.restoreRecycledPost(article);
    const rect = element.getBoundingClientRect();
    if (article) {
      this._filteredCellPosts.set(element, { article, identity: this._scrollFadeIdentity(article) });
    }
    element.dataset.filteredByExtension = 'true';
    if (rect.bottom > 0) {
      // Overlaps the viewport or is below it — hide immediately
      element.style.display = 'none';
    }
    // If entirely above viewport, just mark it; the scroll handler will hide it
    // once its top is 100px below the top of the viewport
  }

  restoreRecycledPost(article: HTMLElement): boolean {
    const element = this.getPostContainer(article);
    const filteredPost = this._filteredCellPosts.get(element);
    if (this._xweb && article.matches(this.selectors.post)) {
      if (!element.isConnected) return false;
      // Wrapper and timestamp can be patched in separate React commits.
      // Suppress the *old wrapper's* rule during that disagreement.
      const { postUrl, conflict } = this._xwebStatus(article);
      element.toggleAttribute('data-ff-changing', conflict);
      const owned = !!filteredPost && element.dataset.filteredByExtension === 'true';
      const recycled = owned && !this._isFilteredCellPostCurrent(element, filteredPost);
      if (owned && !recycled && (!postUrl || this._hiddenUrls.has(postUrl))) return false;
      if (owned) this._restoreOwnedCell(element);
      if (recycled || (postUrl && this._deferredRestores.has(postUrl))) {
        this._restoreRowSize(element, postUrl);
      }
      return owned;
    }
    // A nested quoted article cannot revoke ownership of its containing
    // post. Native hidden state and already-restored cells are not ours.
    if (!article.isConnected || this._primaryCellArticle(element) !== article
        || !filteredPost || element.dataset.filteredByExtension !== 'true'
        || this._isFilteredCellPostCurrent(element, filteredPost)) return false;
    this._restoreOwnedCell(element);
    return true;
  }

  private _primaryCellArticle(element: HTMLElement): HTMLElement | null {
    return element.matches(this.selectors.post)
      ? element : element.querySelector<HTMLElement>(this.selectors.post);
  }

  private _isFilteredCellPostCurrent(element: HTMLElement, filteredPost: FilteredCellPost): boolean {
    return element.isConnected && filteredPost.article.isConnected
      && this._primaryCellArticle(element) === filteredPost.article
      && this.getPostContainer(filteredPost.article) === element
      && this._scrollFadeIdentity(filteredPost.article) === filteredPost.identity;
  }

  private _restoreOwnedCell(element: HTMLElement): void {
    element.style.display = '';
    element.style.opacity = '';
    element.style.transition = '';
    delete element.dataset.filteredByExtension;
    this._filteredCellPosts.delete(element);
  }

  private _scrollFadeIdentity(article: HTMLElement): string {
    const content = this.extractPostContent(article);
    return JSON.stringify([this.getPostContentKey(article), content.author, content.handle, content.text]);
  }

  /**
   * Detect if a cellInnerDiv is a threaded reply to the tweet above it.
   * article[role="article"] > div:nth-child(2) > div > div:first-child > div
   * has 2 children when the tweet is part of a thread, otherwise fewer.
   */
  _isReplyInThread(cellInnerDiv: Element) {
    const article = cellInnerDiv.querySelector(this.selectors.post);
    if (!article) return false;

    const col = article.querySelector(':scope > div:nth-child(2) > div > div:first-child > div');
    return col !== null && col.children.length === 2;
  }

  getThemeMode(): 'light' | 'dim' | 'dark' {
    // x-web can leave body transparent and paint the root or feed instead.
    const layers = this._xweb ? [document.body, document.documentElement, document.querySelector('main')] : [document.body];
    for (const layer of layers) {
      if (!layer) continue;
      const color = window.getComputedStyle(layer).backgroundColor;
      const match = color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/);
      if (!match || (match[4] && (!this._xweb || Number(match[4]) === 0))) continue;
      const [, r, g, b] = match.map(Number);
      if (r > 200 && g > 200 && b > 200) {
        return 'light';
      }
      if (b > r && r < 50) {
        return 'dim';
      }
      return 'dark';
    }
    return 'dark';
  }

  /**
   * Inject the main-world script that reads X's Redux or Relay store.
   * Content scripts run in an isolated world and can't access __reactFiber$ or the store,
   * so we inject into the page context and communicate via CustomEvent.
   */
  private initFiberExtractor(): Promise<boolean> {
    if (this._fiberExtractorReady) return Promise.resolve(true);
    if (this._fiberExtractorLoading) return this._fiberExtractorLoading;

    // Install the response listener before the script can run, including on a
    // retry after a failed load. There must only be one listener per adapter.
    if (!this._fiberExtractorResultListenerAttached) {
      this._fiberExtractorResultListenerAttached = true;
      document.addEventListener('ff-tweet-data-result', (e) => {
        try {
          const detail: unknown = (e as CustomEvent).detail;
          if (typeof detail !== 'string') return;
          const result = JSON.parse(detail) as StoreResult | null;
          if (typeof result?.requestId !== 'string') return;
          const resolve = this._pendingStoreRequests.get(result.requestId);
          if (resolve) {
            this._pendingStoreRequests.delete(result.requestId);
            resolve(result);
          }
        } catch (err) {
          console.log('[Bouncer][Store] Parse error:', err);
        }
      });
    }

    const script = document.createElement('script');
    let resolveLoad!: (ready: boolean) => void;
    const loading = new Promise<boolean>(resolve => {
      resolveLoad = resolve;
    });
    this._fiberExtractorLoading = loading;
    const timeout = setTimeout(() => {
      console.log('[Bouncer][Store] Extractor load timed out');
      // Keep this in-flight script rather than injecting duplicate listeners.
      // Timed-out callers finish with null; a genuine late load can still make
      // the bridge available to future operations.
      resolveLoad(false);
    }, FIBER_EXTRACTOR_LOAD_TIMEOUT_MS);

    script.onload = () => {
      clearTimeout(timeout);
      this._fiberExtractorReady = true;
      this._fiberExtractorLoading = null;
      script.remove();
      script.onload = null;
      script.onerror = null;
      resolveLoad(true);
    };
    const failLoad = () => {
      clearTimeout(timeout);
      this._fiberExtractorLoading = null;
      script.remove();
      script.onload = null;
      script.onerror = null;
      console.log('[Bouncer][Store] Extractor load failed');
      resolveLoad(false);
    };
    script.onerror = failLoad;
    try {
      script.src = chrome.runtime.getURL('adapters/twitter/fiber-extractor.js');
      (document.head || document.documentElement).appendChild(script);
    } catch {
      failLoad();
    }
    return loading;
  }

  /**
   * x-web renders useful DOM text even if Relay is unavailable (for example,
   * before hydration). A missing legacy Redux record still signals a retry.
   */
  async extractPostContentFromStore(article: HTMLElement): Promise<PostContent | null> {
    if (this._xweb) {
      const url = this.getPostUrl(article);
      const id = url?.match(/\/status\/(\d+)$/)?.[1];
      if (url && id) {
        const data = await this._extractTweetDataFromStore(article, id);
        const current = this._xwebStatus(article);
        if (url === current.postUrl && isRelayData(data, id, url)) {
          // Retain the DOM spelling of the handle for the panel and CSS key.
          return { ...this._normalizeStoreData(data), postUrl: url, timeText: current.timeText };
        }
      }
      return this.extractPostContent(article);
    }
    const storeData = await this._extractTweetDataFromStore(article);
    if (!storeData) return null;
    return this._normalizeStoreData(storeData);
  }

  /**
   * Request the legacy Redux entry by cell, or the x-web Relay record by status ID.
   * Returns a Promise that resolves to store data or null (on timeout/error).
   */
  private async _extractTweetDataFromStore(article: HTMLElement, relayId?: string): Promise<unknown> {
    if (!await this.initFiberExtractor()) return null;

    const target = relayId ? article : article.closest<HTMLElement>('[data-testid="cellInnerDiv"]') || article;
    const requestId = 'ff-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        cleanup();
        console.log('[Bouncer][Store] Request timed out for', requestId);
        resolve(null);
      }, 200);
      const cleanup = () => {
        clearTimeout(timeout);
        this._pendingStoreRequests.delete(requestId);
        if (target.getAttribute('data-ff-request') === requestId) {
          target.removeAttribute('data-ff-request');
          if (relayId) target.removeAttribute('data-ff-tweet-id');
        }
      };

      this._pendingStoreRequests.set(requestId, (result) => {
        cleanup();
        if (result.success === true && result.data) {
          resolve(result.data);
        } else {
          console.log('[Bouncer][Store] Extraction failed:', result.error);
          resolve(null);
        }
      });

      try {
        target.setAttribute('data-ff-request', requestId);
        if (relayId) target.setAttribute('data-ff-tweet-id', relayId);
        document.dispatchEvent(new CustomEvent('ff-extract-tweet-data'));
      } catch {
        cleanup();
        resolve(null);
      }
    });
  }

  /**
   * Convert store data into the same shape as extractPostContent returns.
   */
  private _normalizeStoreData(storeData: unknown): PostContent {
    const data = storeData as TweetStoreData;

    const allImageUrls = [
      ...(data.imageUrls || []),
      ...(data.videoThumbnailUrls || []),
      ...(data.quotedTweet?.imageUrls || []),
    ];

    // Build quote object if quoted tweet exists
    let quote: QuoteContent | null = null;
    if (data.quotedTweet) {
      const qt = data.quotedTweet;
      let textHtml = '';
      if (this._xweb) {
        // A quote may not be rendered yet. Keep its plain text available
        // for the panel without interpreting the page's text as markup.
        const span = document.createElement('span');
        span.textContent = qt.fullText;
        textHtml = span.innerHTML;
      }
      quote = {
        textHtml,
        author: qt.userName || '',
        handle: qt.userHandle || '',
        avatarUrl: qt.userAvatarUrl || null,
        timeText: null,
      };
    }

    const author = data.userName || '';
    const handle = data.userHandle || '';
    const text = data.fullText;

    return {
      text,
      author,
      handle,
      avatarUrl: data.userAvatarUrl || null,
      timeText: null, // Not available in store
      textHtml: '', // Store has plain text; DOM provides HTML
      quote,
      postUrl: data.postUrl || null,
      imageUrls: allImageUrls,
      hasMediaContainer: allImageUrls.length > 0,
      fromStore: true,
      mediaBlurred: data.mediaBlurred || false,
    };
  }

  cleanupFilteredPostHtml(tweetContent: HTMLElement, imageUrls: string[]) {
    // Remove any hidden state from the injected post
    const cell = tweetContent.querySelector<HTMLElement>('[data-testid="cellInnerDiv"]');
    if (cell) {
      cell.style.display = '';
      cell.style.position = 'relative';
      cell.style.top = 'auto';
      cell.removeAttribute('data-filtered-by-extension');
    }
    const articles = tweetContent.querySelectorAll('article');
    articles.forEach(art => {
      art.style.display = '';
      art.style.opacity = '1';
      art.style.transform = '';
      art.classList.remove('ff-pending', 'ff-error');
      art.removeAttribute('data-filtered-by-extension');
      const bar = art.querySelector('.post-verification-bar');
      if (bar) bar.remove();
    });

    // Find the media section container
    const firstMediaElement = tweetContent.querySelector('[data-testid="tweetPhoto"], [data-testid="videoPlayer"], img[src*="pbs.twimg.com/media"], video');
    let mediaInsertionPoint: Element | null = null;

    if (firstMediaElement) {
      let container: Element = firstMediaElement;
      while (container.parentElement && !container.parentElement.matches('article, [data-testid="tweet"]')) {
        if (container.parentElement.querySelector('[data-testid="tweetPhoto"], [data-testid="videoPlayer"]') === container ||
            container.parentElement.children.length <= 2) {
          container = container.parentElement;
        } else {
          break;
        }
      }
      mediaInsertionPoint = container;
    }

    // Remove all broken media elements
    const brokenImages = tweetContent.querySelectorAll('img[src*="pbs.twimg.com/media"], img[src*="pbs.twimg.com/ext_tw_video_thumb"], img[src*="pbs.twimg.com/amplify_video_thumb"]');
    brokenImages.forEach(img => img.remove());
    const videos = tweetContent.querySelectorAll('video');
    videos.forEach(video => video.remove());
    const mediaContainers = tweetContent.querySelectorAll('[data-testid="tweetPhoto"], [data-testid="videoPlayer"]');
    mediaContainers.forEach(c => c.remove());

    // Insert fresh images at original media location
    if (imageUrls && imageUrls.length > 0) {
      const newMediaContainer = document.createElement('div');
      newMediaContainer.className = 'slop-media-container';
      imageUrls.forEach(url => {
        const img = document.createElement('img');
        img.src = url;
        img.className = 'slop-media-image';
        img.loading = 'lazy';
        newMediaContainer.appendChild(img);
      });

      if (mediaInsertionPoint && mediaInsertionPoint.parentElement) {
        mediaInsertionPoint.parentElement.insertBefore(newMediaContainer, mediaInsertionPoint);
        mediaInsertionPoint.remove();
      } else {
        const article = tweetContent.querySelector('article');
        if (article) {
          article.appendChild(newMediaContainer);
        } else {
          tweetContent.appendChild(newMediaContainer);
        }
      }
    } else if (mediaInsertionPoint) {
      mediaInsertionPoint.remove();
    }
  }

  getShareButton(article: HTMLElement): HTMLElement | null {
    if (this._xweb) {
      if (!article.matches(this.selectors.post)) return null;
      return Array.from(article.querySelectorAll<HTMLElement>('[data-engagement-action="share"]'))
        .find(action => action.closest('article') === article && !action.closest(XWEB_QUOTE_FRAME)) ?? null;
    }
    // Keep the English fast path, scoped away from nested quoted/media UI.
    const byLabel = Array.from(article.querySelectorAll<HTMLElement>('button[aria-label="Share post"]'))
      .find(button => this._isOwnPostElement(article, button));
    if (byLabel) return byLabel;

    // The native share button has no data-testid and is last in the action
    // bar. Anchor that bar through this post's reply button so unrelated
    // role=group widgets cannot attract the Bounce action.
    const reply = Array.from(article.querySelectorAll('[data-testid="reply"]'))
      .find(button => this._isOwnPostElement(article, button));
    const group = reply?.closest('[role="group"]');
    if (!group || !article.contains(group)) return null;
    const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('button'))
      .filter(button => button.closest('[role="group"]') === group && this._isOwnPostElement(article, button));
    const untagged = buttons.filter(button => !button.dataset.testid);
    return untagged[untagged.length - 1] || null;
  }

  insertActionButton(article: HTMLElement, button: HTMLElement): void {
    const shareBtn = this.getShareButton(article);
    if (!shareBtn) return;

    if (this._xweb) {
      shareBtn.insertAdjacentElement('afterend', button);
      return;
    }

    const group = shareBtn.closest('[role="group"]');
    if (group && article.contains(group)) {
      // X varies the number of wrappers around each action. Insert after
      // the share action's direct child of the bar, keeping Bounce in it.
      let action: HTMLElement = shareBtn;
      while (action.parentElement && action.parentElement !== group) {
        action = action.parentElement;
      }
      action.insertAdjacentElement('afterend', button);
      return;
    }
    shareBtn.insertAdjacentElement('afterend', button);
  }

  getSearchForm(): HTMLElement | null {
    if (this._xweb) {
      return document.querySelector(this.selectors.sidebar)?.querySelector('form[role="search"], form[aria-label="Search"]') ?? null;
    }
    return document.querySelector('form[role="search"]') || document.querySelector('form[aria-label="Search"]');
  }

  readonly positionSidebarBox = this._xweb ? (box: HTMLElement, column: Element) => {
    const search = this.getSearchForm();
    const wrapper = search && Array.from(column.children).find(child => child.contains(search));
    const before = wrapper ? wrapper.nextSibling : column.firstChild;
    if (before !== box && (box.parentElement !== column || box.nextSibling !== before)) {
      column.insertBefore(box, before);
    }
  } : undefined;
};
