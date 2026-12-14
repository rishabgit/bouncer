(function() {
  const isXWeb = document.documentElement.hasAttribute('data-app-version');

  // x-web positions rows from cached sizes. DOM display alone leaves gaps.
  // These events go only from the adapter to the page, never to the worker.
  if (isXWeb) {
    function resizeRow(row, collapse) {
      try {
        if (!(row instanceof HTMLLIElement) || !row.isConnected || !/^\d+$/.test(row.dataset.index)) return;
        const index = Number(row.dataset.index);
        if (!Number.isSafeInteger(index)) return;
        const key = Object.keys(row).find(k => k.startsWith('__reactFiber$'));
        let node = key && row[key];
        for (let depth = 0; node && depth < 15; depth++, node = node.return) {
          const virtualizer = node.memoizedProps?.virtualizer;
          if (typeof virtualizer?.resizeItem !== 'function') continue;
          const height = collapse ? 0 : row.getBoundingClientRect().height;
          if (collapse || (Number.isFinite(height) && height > 0)) virtualizer.resizeItem(index, height);
          return;
        }
      } catch { /* X may already have dropped this row or timeline. */ }
    }

    document.addEventListener('ff-xweb-collapse-row', event => resizeRow(event.target, true));
    document.addEventListener('ff-xweb-restore-row', event => resizeRow(event.target, false));
  }

  // Chromium injects this at document_idle. Read the provider above the
  // requested article, without installing a hook or retaining a stale store
  // when X replaces the timeline.
  function findRelaySource(article) {
    const key = Object.keys(article).find(k => k.startsWith('__reactFiber$'));
    let node = key && article[key];
    for (let i = 0; i < 1000 && node; i++, node = node.return) {
      const props = node.memoizedProps;
      const env = props?.value?.environment || props?.environment;
      if (typeof env?.getStore === 'function') return env.getStore().getSource();
    }
    return null;
  }

  // Relay normalizes nested fields as links and can key a field with its
  // query arguments, e.g. user_results(...).
  function relayPath(source, record, path) {
    for (const name of path.split('.')) {
      if (!record || typeof record !== 'object') return undefined;
      let value = record[name];
      if (value === undefined) {
        const key = Object.keys(record).find(k => k.startsWith(name + '('));
        if (!key) return undefined;
        value = record[key];
      }
      if (typeof value?.__ref === 'string') record = source.get(value.__ref);
      else if (Array.isArray(value?.__refs)) record = value.__refs.map(id => source.get(id));
      else record = value;
    }
    return record;
  }

  function relayMedia(source, tweet) {
    const imageUrls = new Set();
    const videoThumbnailUrls = new Set();
    let media = relayPath(source, tweet, 'media_entities2');
    if (!media?.length) media = relayPath(source, tweet, 'legacy.entities.media');
    for (const item of media || []) {
      const url = relayPath(source, item, 'media_url_https') || relayPath(source, item, 'media_url');
      if (!url) continue;
      const type = relayPath(source, item, 'type');
      if (type === 'video' || type === 'animated_gif') videoThumbnailUrls.add(url);
      else imageUrls.add(url.split('?')[0] + '?format=jpg&name=medium');
    }
    const bindings = relayPath(source, tweet, 'card.legacy.binding_values');
    if (Array.isArray(bindings)) {
      for (const key of ['thumbnail_image_original', 'thumbnail_image', 'photo_image_full_size_original']) {
        const binding = bindings.find(item => relayPath(source, item, 'key') === key);
        const url = relayPath(source, binding, 'value.image_value.url');
        if (url) {
          imageUrls.add(url);
          break;
        }
      }
    }
    return { imageUrls: [...imageUrls], videoThumbnailUrls: [...videoThumbnailUrls] };
  }

  function extractRelayTweet(source, record, includeQuoted = true) {
    const tweet = relayPath(source, record, 'tweet') || record;
    const read = path => relayPath(source, tweet, path);
    const tweetId = read('rest_id');
    if (read('__typename') !== 'Tweet' || typeof tweetId !== 'string' || !/^\d+$/.test(tweetId)) return null;
    // A repost wrapper has a different status ID from the visible original.
    // Use the rendered post in that case instead of classifying its RT prefix.
    if (read('retweeted_status_results') || read('legacy.retweeted_status_result')) return null;

    const rawText = read('grok_translated_post_with_availability.translation')
      || read('note_tweet.note_tweet_results.result.text')
      || (read('details.full_text') ?? read('legacy.full_text'));
    if (typeof rawText !== 'string') return null;
    const fullText = rawText.replace(/https?:\/\/t\.co\/\w+/gi, '').replace(/\s+/g, ' ').trim()
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const user = read('core.user_results.result');
    const userField = path => relayPath(source, user, path);
    const screenName = userField('core.screen_name') || userField('legacy.screen_name');
    if (typeof screenName !== 'string' || !/^\w{1,15}$/.test(screenName)) return null;

    let quotedTweet = null;
    if (includeQuoted) {
      const quoted = read('quoted_tweet_results.result') || read('quoted_status_result.result');
      const q = quoted && extractRelayTweet(source, quoted, false);
      if (q) {
        quotedTweet = {
          fullText: q.fullText, userName: q.userName, userHandle: q.userHandle,
          userAvatarUrl: q.userAvatarUrl, imageUrls: [...q.imageUrls, ...q.videoThumbnailUrls],
        };
      }
    }
    return {
      tweetId, fullText, ...relayMedia(source, tweet), quotedTweet,
      userName: userField('core.name') || userField('legacy.name') || '',
      userHandle: '@' + screenName,
      userAvatarUrl: userField('avatar.image_url') || userField('legacy.profile_image_url_https') || null,
      postUrl: 'https://x.com/' + screenName + '/status/' + tweetId,
      mediaBlurred: !!read('mediaVisibilityResults.blurred_image_interstitial'),
    };
  }

  function extractFromRelay(article, id) {
    if (!id || !/^\d+$/.test(id)) return null;
    const source = findRelaySource(article);
    if (!source) return null;
    const data = extractRelayTweet(source, source.get(btoa('Tweet:' + id)));
    return data?.tweetId === id ? data : null;
  }

  function getStore() {
    const reactRoot = document.getElementById('react-root');
    if (!reactRoot) return null;
    const rootKey = Object.keys(reactRoot).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
    if (!rootKey) return null;
    let node = reactRoot[rootKey];
    for (let i = 0; i < 30 && node; i++) {
      for (const propSet of [node.memoizedProps, node.pendingProps]) {
        if (!propSet) continue;
        try {
          if (propSet.store && typeof propSet.store.getState === 'function') return propSet.store;
        } catch { /* property access may throw */ }
        try {
          if (propSet.value?.store && typeof propSet.value.store.getState === 'function') return propSet.value.store;
        } catch { /* property access may throw */ }
      }
      node = node.child;
    }
    return null;
  }

  function getTweetIdFromFiber(cellInnerDiv) {
    const fiberKey = Object.keys(cellInnerDiv).find(k => k.startsWith('__reactFiber$'));
    if (!fiberKey) return null;
    let current = cellInnerDiv[fiberKey];
    for (let d = 0; d < 5; d++) {
      if (!current) break;
      const props = current.memoizedProps;
      const entry = props?.children?.props?.entry || props?.entry;
      if (entry?.entryId) {
        const raw = entry.entryId;
        // Extract tweet ID: find the numeric ID after "tweet-" in any format:
        //   tweet-123, promoted-tweet-123-hex, conversationthread-456-tweet-123
        const match = raw.match(/tweet-(\d+)/);
        const cleaned = match ? match[1] : raw;
        return cleaned;
      }
      current = current.return;
    }
    return null;
  }

  function extractTweetData(tweetId, state, includeQuoted = true) {
    const tweetEntity = state.entities?.tweets?.entities?.[tweetId];
    if (!tweetEntity) return null;

    // Text: prefer Grok translation (non-English), then note_tweet (long tweets), then full_text
    // Strip t.co URLs from text — they're just media/link references, not useful for classification
    const rawText = tweetEntity.grok_translated_post?.translation || tweetEntity.note_tweet?.text || tweetEntity.full_text || '';
    const fullText = rawText.replace(/https?:\/\/t\.co\/\w+/g, '').replace(/\s+/g, ' ').trim();

    // Media from tweet entities
    const mediaEntities = tweetEntity.entities?.media || tweetEntity.extended_entities?.media || [];
    const imageUrls = [];
    const videoThumbnailUrls = [];
    for (const m of mediaEntities) {
      const url = m.media_url_https || m.media_url || '';
      if (!url) continue;
      if (m.type === 'photo') {
        imageUrls.push(url + '?format=jpg&name=medium');
      } else if (m.type === 'video' || m.type === 'animated_gif') {
        videoThumbnailUrls.push(url);
      }
    }

    // Media from link cards (unified_card contains media_entities with card images)
    let cardUrl = null;
    if (tweetEntity.card) {
      const cardEntity = state.entities?.cards?.entities?.[tweetEntity.card];
      if (cardEntity?.binding_values) {
        const bv = cardEntity.binding_values;

        // unified_card: JSON string with media_entities
        if (bv.unified_card?.string_value) {
          try {
            const uc = JSON.parse(bv.unified_card.string_value);
            if (uc.media_entities) {
              for (const me of Object.values(uc.media_entities)) {
                const url = me.media_url_https || me.media_url || '';
                if (url && !imageUrls.includes(url) && !imageUrls.includes(url + '?format=jpg&name=medium')) {
                  imageUrls.push(url + '?format=jpg&name=medium');
                }
              }
            }
            // Extract card destination URL
            if (uc.destination_objects) {
              for (const dest of Object.values(uc.destination_objects)) {
                const u = dest.data?.url_data?.url;
                if (u) { cardUrl = u; break; }
              }
            }
          } catch (e) {
            console.log('[Bouncer][Store] Failed to parse unified_card:', e.message);
          }
        }

        // Non-unified cards: thumbnail_image_original or thumbnail_image
        const thumbKey = bv.thumbnail_image_original || bv.thumbnail_image;
        if (thumbKey?.image_value?.url) {
          const url = thumbKey.image_value.url;
          if (!imageUrls.includes(url)) {
            imageUrls.push(url);
          }
        }

        // Card destination URL fallback
        if (!cardUrl && bv.card_url?.string_value) {
          cardUrl = bv.card_url.string_value;
        }
      }
    }

    // User
    const userId = tweetEntity.user_id_str || tweetEntity.user;
    const userEntity = userId ? state.entities?.users?.entities?.[userId] : null;
    const userName = userEntity?.name || '';
    const userHandle = userEntity?.screen_name ? '@' + userEntity.screen_name : '';
    const userAvatarUrl = userEntity?.profile_image_url_https || null;

    // Post URL
    const screenName = userEntity?.screen_name || '';
    const postUrl = screenName ? 'https://x.com/' + screenName + '/status/' + tweetId : null;

    // Quoted tweet
    let quotedTweet = null;
    const quotedId = tweetEntity.quoted_status_id_str || tweetEntity.quoted_status;
    if (quotedId && includeQuoted) {
      const quotedData = extractTweetData(quotedId, state, false);
      if (quotedData) {
        quotedTweet = {
          fullText: quotedData.fullText,
          userName: quotedData.userName,
          userHandle: quotedData.userHandle,
          userAvatarUrl: quotedData.userAvatarUrl,
          imageUrls: [...quotedData.imageUrls, ...quotedData.videoThumbnailUrls],
        };
      }
    }

    // Check if media is blurred (age-restricted / sensitive content interstitial)
    const mediaBlurred = !!tweetEntity.mediaVisibilityResults?.blurred_image_interstitial;

    return {
      tweetId,
      fullText,
      imageUrls,
      videoThumbnailUrls,
      cardUrl,
      userName,
      userHandle,
      userAvatarUrl,
      postUrl,
      quotedTweet,
      mediaBlurred,
    };
  }

  document.addEventListener('ff-extract-tweet-data', function() {
    // Process ALL pending requests to avoid race conditions when multiple
    // extractTweetDataFromStore calls set their attribute before the event fires
    const targets = document.querySelectorAll('[data-ff-request]');
    if (!targets.length) return;

    const store = isXWeb ? null : getStore();
    const state = store ? store.getState() : null;

    targets.forEach(targetEl => {
      const requestId = targetEl.getAttribute('data-ff-request');
      targetEl.removeAttribute('data-ff-request');
      try {
        if (isXWeb) {
          const id = targetEl.getAttribute('data-ff-tweet-id');
          targetEl.removeAttribute('data-ff-tweet-id');
          const data = extractFromRelay(targetEl, id);
          document.dispatchEvent(new CustomEvent('ff-tweet-data-result', {
            detail: JSON.stringify({ requestId, success: !!data, data })
          }));
          return;
        }
        if (!store || !state) {
          document.dispatchEvent(new CustomEvent('ff-tweet-data-result', {
            detail: JSON.stringify({ requestId, success: false, error: 'No Redux store found' })
          }));
          return;
        }

        const tweetId = getTweetIdFromFiber(targetEl);
        if (!tweetId) {
          document.dispatchEvent(new CustomEvent('ff-tweet-data-result', {
            detail: JSON.stringify({ requestId, success: false, error: 'No tweet ID found in fiber' })
          }));
          return;
        }

        const data = extractTweetData(tweetId, state);
        if (!data) {
          document.dispatchEvent(new CustomEvent('ff-tweet-data-result', {
            detail: JSON.stringify({ requestId, success: false, error: 'Tweet entity not found: ' + tweetId })
          }));
          return;
        }

        document.dispatchEvent(new CustomEvent('ff-tweet-data-result', {
          detail: JSON.stringify({ requestId, success: true, data })
        }));
      } catch (e) {
        document.dispatchEvent(new CustomEvent('ff-tweet-data-result', {
          detail: JSON.stringify({ requestId, success: false, error: e?.message })
        }));
      }
    });
  });
})();
