import {
  attachFullscreenListeners,
  hasAnyKey,
  isDocumentFullscreen,
  onSharedEvent,
  PLAYER_EXCLUDE_SELECTOR,
  runWhenDomReady,
  whenDocRootReady,
} from './dom-helpers.js';

export const TRANSPARENT_1X1_GIF =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const IMG_SELECTOR =
  'ytd-thumbnail img, yt-thumbnail-view-model img, yt-collection-thumbnail-view-model img, yt-image img, yt-img-shadow img, yt-avatar-shape img, yt-decorated-avatar-view-model img, ytm-shorts-lockup-view-model img, ytm-shorts-lockup-view-model-v2 img, #avatar img, img.yt-core-image, img.ytCoreImageHost, yt-core-image img, ytd-playlist-thumbnail img, ytd-moving-thumbnail-renderer img, yt-image-banner-view-model img, ytd-backstage-image-renderer img';

export function isOffloadableImage(img) {
  if (!img || img.tagName !== 'IMG') return false;
  if (img.getAttribute?.('data-ytho-offloaded') === '1') return false;
  const src = img.getAttribute('src');
  if (!src || src.startsWith('data:') || src.startsWith('blob:')) {
    return false;
  }
  const w = img.naturalWidth || Number(img.getAttribute?.('width')) || 0;
  const h = img.naturalHeight || Number(img.getAttribute?.('height')) || 0;
  if (w > 0 && w <= 24 && h > 0 && h <= 24) {
    return false;
  }
  if (typeof img.closest === 'function' && img.closest(PLAYER_EXCLUDE_SELECTOR)) {
    return false;
  }
  return true;
}

const STYLE_KEYS = new Set([
  'enabled',
  'cssContainment',
  'instantWatchPaint',
  'disableHeavyTransitions',
  'disableRipples',
  'reduceBlurFilters',
  'disableAmbientMode',
  'cleanMenus',
]);
const CSS_ATTR_FLAGS = [
  ['data-ytho-contain', 'cssContainment'],
  ['data-ytho-instant', 'instantWatchPaint'],
  ['data-ytho-notrans', 'disableHeavyTransitions'],
  ['data-ytho-noripples', 'disableRipples'],
  ['data-ytho-noblur', 'reduceBlurFilters'],
  ['data-ytho-noambient', 'disableAmbientMode'],
  ['data-ytho-cleanmenus', 'cleanMenus'],
];
const IO_KEYS = new Set(['enabled', 'offloadOffscreenImages', 'imageOffloadMarginPx']);
const CHAT_KEYS = new Set(['enabled', 'pruneLiveChat']);

export function installMemoryReclaimer(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const savedImages = new WeakMap();
  const purgedHiddenPages = new WeakSet();
  let observedImages = new WeakSet();
  let pushObservedCount = 0;
  let lastAttrMask = -1;
  let io = null;
  let domObserver = null;
  let observedChatItems = null;
  let scanScheduled = false;
  let chatPruneTimer = null;
  let chatRetryTimer = null;
  let scrollReclaimTimer = null;
  let scrollIdleHandle = null;
  let seekPauseUntil = 0;
  let cachedChatItems = null;
  let cachedChatScroller = null;

  // Native MV3 content.css applies all CSS rules at document_start keyed on html[data-ytho-*="1"]
  function syncCssAttributes() {
    const root = doc?.documentElement;
    if (!root) {
      if (doc && !doc.head) {
        whenDocRootReady(doc, win, syncCssAttributes);
      }
      return;
    }
    const enabled = Boolean(config.enabled);
    let mask = 0;
    if (enabled) {
      for (let i = 0; i < CSS_ATTR_FLAGS.length; i++) {
        if (config[CSS_ATTR_FLAGS[i][1]]) mask |= 1 << i;
      }
    }
    if (mask === lastAttrMask) return;
    lastAttrMask = mask;

    for (let i = 0; i < CSS_ATTR_FLAGS.length; i++) {
      const attr = CSS_ATTR_FLAGS[i][0];
      if ((mask & (1 << i)) !== 0) {
        root.setAttribute?.(attr, '1');
      } else {
        root.removeAttribute?.(attr);
      }
    }
  }

  function offloadImage(img) {
    if (!img || img.getAttribute?.('data-ytho-offloaded') === '1') return;
    if (!isOffloadableImage(img)) return;
    const src = img.getAttribute('src');
    const srcset = img.getAttribute('srcset');
    savedImages.set(img, { src, srcset });
    img.setAttribute('data-ytho-offloaded', '1');
    img.setAttribute('src', TRANSPARENT_1X1_GIF);
    if (srcset) img.removeAttribute('srcset');
    stats.imagesOffloaded += 1;
    stats.currentlyOffloadedImages += 1;
  }

  function restoreImage(img) {
    const saved = savedImages.get(img);
    if (!saved) return;
    const currentSrc = img.getAttribute('src');
    // Polymer recycling guard: only restore if still holding our 1x1 placeholder
    if (currentSrc === TRANSPARENT_1X1_GIF) {
      img.setAttribute('src', saved.src);
      if (saved.srcset) img.setAttribute('srcset', saved.srcset);
      stats.imagesRestored += 1;
    }
    savedImages.delete(img);
    img.removeAttribute('data-ytho-offloaded');
    if (stats.currentlyOffloadedImages > 0) {
      stats.currentlyOffloadedImages -= 1;
    }
  }

  function restoreAllOffloaded() {
    if (typeof doc.querySelectorAll !== 'function') return;
    const imgs = doc.querySelectorAll('img[data-ytho-offloaded="1"]');
    for (let i = 0; i < imgs.length; i++) {
      restoreImage(imgs[i]);
    }
    stats.currentlyOffloadedImages = 0;
  }

  function setupIntersectionObserver() {
    if (io) {
      io.disconnect();
      io = null;
    }
    observedImages = new WeakSet();
    pushObservedCount = 0;
    if (!config.enabled || !config.offloadOffscreenImages) {
      restoreAllOffloaded();
      return;
    }
    if (typeof win.IntersectionObserver !== 'function') return;

    io = new win.IntersectionObserver(
      (entries) => {
        const inTransition = Date.now() < seekPauseUntil;
        const fs = isDocumentFullscreen(doc);
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.isIntersecting) {
            restoreImage(entry.target);
          } else if (!inTransition && !fs) {
            offloadImage(entry.target);
          }
        }
      },
      { rootMargin: `${config.imageOffloadMarginPx}px 0px` }
    );
  }

  function observeImage(img) {
    if (!config.enabled || !config.offloadOffscreenImages || !img) return;
    if (!io) setupIntersectionObserver();
    if (!io || observedImages.has(img)) return;
    observedImages.add(img);
    pushObservedCount += 1;
    io.observe(img);
  }

  function scanImages(root = doc, force = false) {
    if (!config.enabled || !config.offloadOffscreenImages) return;
    if (!io) setupIntersectionObserver();
    if (!io) return;
    if (!force && Date.now() < seekPauseUntil) return;
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const imgs = root.querySelectorAll(IMG_SELECTOR);
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (observedImages.has(img)) continue;
      if (!img.__ythoImgHinted && !img.complete && (!img.decoding || img.decoding === 'auto') && !img.closest?.(PLAYER_EXCLUDE_SELECTOR)) {
        img.decoding = 'async';
      }
      observedImages.add(img);
      io.observe(img);
    }
  }

  function getLiveChatItems() {
    if (!cachedChatItems || !cachedChatItems.isConnected) {
      cachedChatItems = doc.querySelector?.('yt-live-chat-item-list-renderer #items') || null;
    }
    return cachedChatItems;
  }

  function getLiveChatScroller() {
    if (!cachedChatScroller || !cachedChatScroller.isConnected) {
      cachedChatScroller = doc.querySelector?.('yt-live-chat-item-list-renderer #item-scroller') || null;
    }
    return cachedChatScroller;
  }

  function pruneLiveChat() {
    if (!config.enabled || !config.pruneLiveChat) return;
    if (Date.now() < seekPauseUntil) return;
    const itemsContainer = getLiveChatItems();
    if (!itemsContainer || !itemsContainer.children) return;

    const max = config.maxLiveChatMessages;
    if (itemsContainer.children.length <= max) return;

    const scroller = getLiveChatScroller();
    if (scroller && scroller.scrollHeight > 0) {
      const distFromBottom =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (distFromBottom > 120) {
        return; // User is scrolled up reading history
      }
    }

    while (itemsContainer.children.length > max) {
      const first = itemsContainer.firstElementChild || itemsContainer.children[0];
      if (!first) break;
      first.remove();
      stats.liveChatPruned += 1;
    }
  }

  function scheduleChatPrune() {
    if (chatPruneTimer !== null) return;
    chatPruneTimer = natives.setTimeout(() => {
      chatPruneTimer = null;
      pruneLiveChat();
    }, 1500);
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    const run = () => {
      scanScheduled = false;
      scanImages(doc);
    };
    if (typeof natives.requestIdleCallback === 'function') {
      natives.requestIdleCallback(run, { timeout: 500 });
    } else {
      natives.setTimeout(run, 250);
    }
  }

  function isLiveChatFrame() {
    return Boolean(win.location?.pathname?.startsWith('/live_chat'));
  }

  function detachStaleChatObserver() {
    if (domObserver && (!observedChatItems || observedChatItems.isConnected === false)) {
      domObserver.disconnect();
      domObserver = null;
      observedChatItems = null;
      cachedChatItems = null;
      cachedChatScroller = null;
      return true;
    }
    return false;
  }

  function setupChatObserver(attempt = 0) {
    if (!config.enabled || !config.pruneLiveChat) return;
    detachStaleChatObserver();
    if (domObserver || typeof win.MutationObserver !== 'function') return;
    if (!isLiveChatFrame()) return;
    const chatItems = getLiveChatItems();
    if (!chatItems) {
      if (attempt < 8 && chatRetryTimer === null) {
        chatRetryTimer = natives.setTimeout.call(win, () => {
          chatRetryTimer = null;
          setupChatObserver(attempt + 1);
        }, 1500);
      }
      return;
    }

    observedChatItems = chatItems;
    domObserver = new win.MutationObserver((mutations) => {
      if (!config.enabled || !config.pruneLiveChat) return;
      if (detachStaleChatObserver()) {
        setupChatObserver(0);
        return;
      }
      if (Array.isArray(mutations)) {
        let added = false;
        for (let i = 0; i < mutations.length; i++) {
          if (mutations[i]?.addedNodes?.length > 0) {
            added = true;
            break;
          }
        }
        if (!added) return;
      }
      scheduleChatPrune();
    });
    domObserver.observe(chatItems, { childList: true });
    if (chatItems.parentNode && chatItems.parentNode !== chatItems) {
      try {
        domObserver.observe(chatItems.parentNode, { childList: true });
      } catch {
        // Ignore non-Node parent stubs in tests
      }
    }
  }

  function cleanPreviewPlayers() {
    if (!config.enabled) return;
    if (Date.now() < seekPauseUntil) return;
    if (typeof doc.getElementById === 'function' && !doc.getElementById('inline-preview-player')) return;
    const previews = doc.querySelectorAll('#inline-preview-player video');
    for (let i = 0; i < previews.length; i++) {
      const v = previews[i];
      if (v.paused && !v.getAttribute('src')) continue;
      const host = typeof v.closest === 'function' ? v.closest('ytd-video-preview') : null;
      const isHidden =
        doc.hidden ||
        !container ||
        container.hidden ||
        container.isConnected === false ||
        container.getAttribute?.('hidden') !== null ||
        container.style?.display === 'none' ||
        (host && (host.hidden || !host.hasAttribute?.('active')));
      if (isHidden) {
        try {
          if (typeof v.pause === 'function') v.pause();
          v.removeAttribute('src');
          if ('srcObject' in v) v.srcObject = null;
          if (typeof v.load === 'function') v.load();
          stats.previewPlayersCleaned += 1;
        } catch {
          // Ignore media element errors
        }
      }
    }
  }

  function restoreVisibleOffloaded() {
    if (!config.enabled || !config.offloadOffscreenImages || typeof doc.querySelectorAll !== 'function') return;
    const visiblePages = doc.querySelectorAll('ytd-page-manager > :not([hidden])');
    for (let i = 0; i < visiblePages.length; i++) {
      purgedHiddenPages.delete(visiblePages[i]);
      const imgs = visiblePages[i].querySelectorAll('img[data-ytho-offloaded="1"]');
      for (let j = 0; j < imgs.length; j++) {
        if (io) {
          io.unobserve?.(imgs[j]);
          io.observe(imgs[j]);
        } else {
          restoreImage(imgs[j]);
        }
      }
    }
  }

  function purgeNow() {
    syncCssAttributes();
    if (config.enabled && config.offloadOffscreenImages) {
      const hiddenPages = doc.querySelectorAll('ytd-page-manager > [hidden]');
      for (let i = 0; i < hiddenPages.length; i++) {
        const page = hiddenPages[i];
        if (purgedHiddenPages.has(page)) continue;
        purgedHiddenPages.add(page);
        const imgs = page.querySelectorAll(IMG_SELECTOR);
        for (let j = 0; j < imgs.length; j++) {
          offloadImage(imgs[j]);
        }
        // Safe Polymer-aware trimming of hidden browse grids (preserves continuationItemRenderer)
        if (page.tagName === 'YTD-BROWSE') {
          const gridEl = page.querySelector?.('ytd-rich-grid-renderer');
          const contents = gridEl?.data?.contents;
          if (Array.isArray(contents) && contents.length > 20 && typeof gridEl.splice === 'function') {
            const hasCont = Boolean(contents[contents.length - 1]?.continuationItemRenderer);
            const removeCount = contents.length - 16 - (hasCont ? 1 : 0);
            if (removeCount > 0) {
              try {
                gridEl.splice('data.contents', 16, removeCount);
              } catch {}
            }
          }
        }
        if (typeof page.querySelectorAll === 'function') {
          const videos = page.querySelectorAll('video');
          for (let j = 0; j < videos.length; j++) {
            const v = videos[j];
            if (!v || (v.paused && !v.getAttribute?.('src'))) continue;
            if (
              typeof v.closest === 'function' &&
              (v.closest('#movie_player') || v.closest('#shorts-player') || v.closest('ytd-miniplayer'))
            ) {
              continue;
            }
            try {
              if (typeof v.pause === 'function') v.pause();
              v.removeAttribute?.('src');
              if (typeof v.load === 'function') v.load();
              stats.previewPlayersCleaned += 1;
            } catch {
              // Ignore media element errors
            }
          }
        }
      }
      const visiblePages = doc.querySelectorAll('ytd-page-manager > :not([hidden])');
      for (let i = 0; i < visiblePages.length; i++) {
        purgedHiddenPages.delete(visiblePages[i]);
        const imgs = visiblePages[i].querySelectorAll('img[data-ytho-offloaded="1"]');
        for (let j = 0; j < imgs.length; j++) {
          if (io) {
            io.unobserve?.(imgs[j]);
            io.observe(imgs[j]);
          } else {
            restoreImage(imgs[j]);
          }
        }
        scanImages(visiblePages[i]);
      }
      if (visiblePages.length === 0) {
        scanImages(doc);
      }
    }
    if (isLiveChatFrame()) {
      pruneLiveChat();
    } else {
      cleanPreviewPlayers();
    }
  }

  const pauseReclaim = (ms) => {
    const until = Date.now() + ms;
    if (until > seekPauseUntil) seekPauseUntil = until;
  };
  onSharedEvent(doc, 'seeking', () => { pauseReclaim(1500); }, { passive: true, capture: true });
  onSharedEvent(doc, 'seeked', () => { seekPauseUntil = 0; }, { passive: true, capture: true });
  onSharedEvent(win, 'yt-navigate-start', () => {
    if (config.enabled) pauseReclaim(1500);
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', restoreVisibleOffloaded, { passive: true });
  attachFullscreenListeners(
    doc,
    config,
    (ms) => {
      seekPauseUntil = Date.now() + ms;
    },
    pauseReclaim
  );
  function cancelScrollReclaim() {
    if (scrollReclaimTimer !== null) {
      natives.clearTimeout?.call(win, scrollReclaimTimer);
      scrollReclaimTimer = null;
    }
    if (scrollIdleHandle !== null) {
      natives.cancelIdleCallback?.call(win, scrollIdleHandle);
      scrollIdleHandle = null;
    }
  }

  function runScrollReclaim() {
    scrollIdleHandle = null;
    if (!config.enabled || doc.hidden) return;
    const activePage = doc.querySelector?.('ytd-page-manager > :not([hidden])') || doc;
    scanImages(activePage);
    if (!isLiveChatFrame() && doc.getElementById?.('inline-preview-player')) {
      cleanPreviewPlayers();
    }
  }

  function scheduleScrollReclaim() {
    if (!config.enabled || doc.hidden) return;
    if (scrollReclaimTimer !== null) {
      natives.clearTimeout?.call(win, scrollReclaimTimer);
      scrollReclaimTimer = null;
    }
    scrollReclaimTimer = natives.setTimeout.call(win, () => {
      scrollReclaimTimer = null;
      if (!config.enabled || doc.hidden) return;
      if (typeof natives.requestIdleCallback === 'function') {
        if (scrollIdleHandle !== null) {
          natives.cancelIdleCallback?.call(win, scrollIdleHandle);
        }
        scrollIdleHandle = natives.requestIdleCallback(runScrollReclaim, { timeout: 1000 });
      } else {
        runScrollReclaim();
      }
    }, 1500);
  }

  let hiddenVisibleOffloadTimer = null;
  onSharedEvent(doc, 'visibilitychange', () => {
    const root = doc?.documentElement;
    if (doc.hidden) {
      root?.setAttribute?.('data-ytho-hidden', '1');
      cancelScrollReclaim();
      if (config.enabled) purgeNow();
      if (config.enabled && config.offloadOffscreenImages && hiddenVisibleOffloadTimer === null) {
        hiddenVisibleOffloadTimer = natives.setTimeout?.call(win, () => {
          hiddenVisibleOffloadTimer = null;
          if (!doc.hidden || !config.enabled || !config.offloadOffscreenImages) return;
          const visiblePages = doc.querySelectorAll?.('ytd-page-manager > :not([hidden])') || [];
          for (let i = 0; i < visiblePages.length; i++) {
            const imgs = visiblePages[i].querySelectorAll(IMG_SELECTOR);
            for (let j = 0; j < imgs.length; j++) offloadImage(imgs[j]);
          }
        }, 20_000);
      }
    } else {
      root?.removeAttribute?.('data-ytho-hidden');
      if (hiddenVisibleOffloadTimer !== null) {
        natives.clearTimeout?.call(win, hiddenVisibleOffloadTimer);
        hiddenVisibleOffloadTimer = null;
      }
      if (config.enabled && config.offloadOffscreenImages) {
        restoreVisibleOffloaded();
      }
    }
  }, { passive: true });

  function onNavigate() {
    purgeNow();
  }

  syncCssAttributes();
  setupIntersectionObserver();

  function scheduleDeferredInitialWork() {
    natives.setTimeout.call(win, () => {
      setupChatObserver();
      scheduleScan();
    }, 1500);
  }

  if (doc.readyState === 'complete') {
    scheduleDeferredInitialWork();
  } else {
    win.addEventListener?.('load', scheduleDeferredInitialWork, { once: true });
  }

  let deferredReclaimStarted = false;
  function startDeferredReclaim() {
    if (deferredReclaimStarted) return;
    deferredReclaimStarted = true;
    win.addEventListener?.('scroll', scheduleScrollReclaim, { passive: true, capture: true });
  }

  runWhenDomReady(ctx, startDeferredReclaim);

  ctx.onThumbnailImage = observeImage;

  return {
    purgeNow,
    onNavigate,
    observeImage,
    updateConfig(changedKeys) {
      if (hasAnyKey(changedKeys, STYLE_KEYS)) {
        syncCssAttributes();
      }
      if (hasAnyKey(changedKeys, IO_KEYS)) {
        setupIntersectionObserver();
        scanImages(doc, true);
      }
      if (hasAnyKey(changedKeys, CHAT_KEYS)) {
        if (!config.enabled || !config.pruneLiveChat) {
          if (domObserver) {
            domObserver.disconnect();
            domObserver = null;
          }
          observedChatItems = null;
          if (chatPruneTimer !== null) {
            natives.clearTimeout(chatPruneTimer);
            chatPruneTimer = null;
          }
          if (chatRetryTimer !== null) {
            natives.clearTimeout?.call(win, chatRetryTimer);
            chatRetryTimer = null;
          }
        } else if (isLiveChatFrame()) {
          detachStaleChatObserver();
          if (!domObserver) setupChatObserver(0);
        }
      }
    },
  };
}
