import { attachFullscreenListeners, bumpDeadline, clearTimer, extractCurrentVideoId, hasAnyKey, isDocumentFullscreen, isFn, observeSharedMutations, onSharedEvent, runWhenDomReady, scheduleIdle, syncYthoCssAttributes } from './dom-helpers.js';
import { mrCreateImageOffloadManager } from './memory-reclaimer/image-offload.js';
import {
  MR_ACTIVE_PAGE_SELECTOR,
  MR_IMG_EXCLUDE_SELECTOR,
  MR_SHORTS_EXCLUDE_SELECTOR,
  mrCanReleaseHydratedInitialGlobals,
  mrCleanPreviewPlayers,
  mrCreateOffloadedImageIndex,
  mrDeleteChildRange,
  mrGetHiddenPages,
  mrGetImgElements,
  mrGetPageManagerPartitions,
  mrPruneActivePageDom,
  mrPruneHiddenEngagementPanels,
  mrPruneHiddenPageDom,
  mrPruneWatchSections,
  mrReleaseInitialGlobals,
} from './memory-reclaimer/dom-pruner.js';

export * from './memory-reclaimer/dom-pruner.js';

export const TRANSPARENT_1X1_GIF =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const STYLE_KEYS = new Set(['enabled', 'cssContainment', 'instantWatchPaint', 'disableHeavyTransitions', 'disableRipples', 'reduceBlurFilters', 'disableAmbientMode', 'cleanMenus']);
const IO_KEYS = new Set(['enabled', 'offloadOffscreenImages', 'imageOffloadMarginPx']);
const CHAT_KEYS = new Set(['enabled', 'pruneLiveChat']);

export function installMemoryReclaimer(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const savedImages = new WeakMap();
  const restoredAt = new WeakMap();
  const SCROLL_RECLAIM_QUIET_MS = 400;
  const offloadedImages = new Set();
  const offloadedIndex = mrCreateOffloadedImageIndex(offloadedImages, stats);
  let cachedPageManager = null;
  function getPageManager() {
    if (cachedPageManager && cachedPageManager.isConnected === true) return cachedPageManager;
    cachedPageManager = doc.querySelector?.('ytd-page-manager') || null;
    return cachedPageManager;
  }
  let offloadedWhileTabHidden = false;
  const verifiedNonExcluded = new WeakSet();
  const purgedHiddenPages = new WeakSet();
  let domObserver = null;
  let observedChatItems = null;
  let scanScheduled = false;
  let chatPruneTimer = null;
  let chatRetryTimer = null;
  let scrollReclaimTimer = null;
  let scrollReclaimDueAt = 0;
  let scrollIdleHandle = null;
  let initialDeferredTimer = null;
  let navEpoch = 0;
  let lastScrollAt = 0;
  let lastScrollScanAt = 0;
  let lastScrollScanPage = null;
  let lastScrollScanContentsEl = null;
  let lastScrollScanChildCount = -1;
  let lastScrollScanContentsCount = -1;
  let lastScrollScanImgCount = -1;
  let lastScrollScanHeight = 0;
  const SCROLL_SCAN_COOLDOWN_MS = 8_000;
  let seekOnlyPauseUntil = 0;
  let navFsPauseUntil = 0;
  const getPauseUntil = () => (seekOnlyPauseUntil > navFsPauseUntil ? seekOnlyPauseUntil : navFsPauseUntil);
  const chatEls = { items: null, scroller: null };
  let previewHostObserver = null;

  function resetScrollScanState() {
    lastScrollScanAt = 0;
    lastScrollScanPage = null;
    lastScrollScanContentsEl = null;
    lastScrollScanChildCount = -1;
    lastScrollScanContentsCount = -1;
    lastScrollScanImgCount = -1;
    lastScrollScanHeight = 0;
  }
  let observedPreviewHost = null;
  let previewEndTimer = null;
  const initialHref = win.location?.href || '';
  let initialGlobalsReleased = false;
  let navResourceTick = 0;
  if (config.enabled) {
    try { win.performance?.setResourceTimingBufferSize?.(40); } catch {}
  }

  // Native MV3 content.css applies all CSS rules at document_start keyed on html[data-ytho-*="1"]
  const syncCssAttributes = () => syncYthoCssAttributes(ctx);

  const { offloadImage, restoreImage, clearPendingRestores, clearPendingOffloads, clearDeferredRestores, setupIntersectionObserver, observeImage, scanImages, restoreVisibleOffloaded, teardown: teardownImageOffload } = mrCreateImageOffloadManager({
    win, doc, config, stats, natives, savedImages, restoredAt, offloadedImages, offloadedIndex, verifiedNonExcluded,
    getPauseUntil, getLastScrollAt: () => lastScrollAt, cancelHiddenOffloadSlices, clearTimer, isDocumentFullscreen,
    excludeSelector: MR_IMG_EXCLUDE_SELECTOR, transparentGif: TRANSPARENT_1X1_GIF, getImgElements: mrGetImgElements,
  });

  function getLiveChatEl(key, sel) {
    if (!chatEls[key] || !chatEls[key].isConnected) chatEls[key] = doc.querySelector?.(sel) || null;
    return chatEls[key];
  }

  function pruneLiveChat() {
    if (!config.enabled || !config.pruneLiveChat || Date.now() < getPauseUntil()) return;
    const itemsContainer = getLiveChatEl('items', 'yt-live-chat-item-list-renderer #items');
    if (!itemsContainer?.children) return;
    const max = config.maxLiveChatMessages;
    if (itemsContainer.children.length <= max) return;
    const scroller = getLiveChatEl('scroller', 'yt-live-chat-item-list-renderer #item-scroller');
    if (scroller && scroller.scrollHeight > 0 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 120) return;
    const excessCount = itemsContainer.children.length - max;
    if (excessCount <= 0) return;
    if (mrDeleteChildRange(doc, itemsContainer.children, 0, excessCount)) { stats.liveChatPruned += excessCount; return; }
    while (itemsContainer.children.length > max) {
      const first = itemsContainer.firstElementChild || itemsContainer.children[0];
      if (!first) break;
      first.remove();
      stats.liveChatPruned += 1;
    }
  }

  function scheduleChatPrune() {
    if (chatPruneTimer !== null) return;
    chatPruneTimer = natives.setTimeout.call(win, () => { chatPruneTimer = null; pruneLiveChat(); }, 1500);
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    scheduleIdle(natives, (deadline) => { scanScheduled = false; scanImages(doc, false, deadline); }, 500, 250);
  }

  function isLiveChatFrame() { return Boolean(win.location?.pathname?.startsWith('/live_chat')); }

  function clearChatObserver() {
    chatRetryTimer = clearTimer(natives, chatRetryTimer, win);
    chatPruneTimer = clearTimer(natives, chatPruneTimer, win);
    if (domObserver) { domObserver.disconnect(); domObserver = null; }
    observedChatItems = null;
    chatEls.items = null;
    chatEls.scroller = null;
  }

  function detachStaleChatObserver() {
    if (!domObserver || (observedChatItems && observedChatItems.isConnected !== false)) return false;
    clearChatObserver();
    return true;
  }

  function setupChatObserver(attempt = 0) {
    if (!config.enabled || !config.pruneLiveChat) return;
    detachStaleChatObserver();
    if (domObserver || !isFn(win.MutationObserver) || !isLiveChatFrame()) return;
    const chatItems = getLiveChatEl('items', 'yt-live-chat-item-list-renderer #items');
    if (!chatItems) {
      if (attempt < 8 && chatRetryTimer === null) {
        chatRetryTimer = natives.setTimeout.call(win, () => { chatRetryTimer = null; setupChatObserver(attempt + 1); }, 1500);
      }
      return;
    }
    observedChatItems = chatItems;
    domObserver = new win.MutationObserver((mutations) => {
      if (!config.enabled || !config.pruneLiveChat) return;
      if (detachStaleChatObserver()) { setupChatObserver(0); return; }
      if (Array.isArray(mutations)) {
        let added = false;
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (m?.target === chatItems && m?.addedNodes?.length > 0) { added = true; break; }
        }
        if (!added) return;
      }
      scheduleChatPrune();
    });
    domObserver.observe(chatItems, { childList: true });
    if (chatItems.parentNode && chatItems.parentNode !== chatItems) {
      try { domObserver.observe(chatItems.parentNode, { childList: true }); } catch {}
    }
  }

  function stopAndReleaseVideo(v, clearSrcObject = false) {
    try {
      if (isFn(v.pause)) v.pause();
      v.removeAttribute?.('src');
      if (clearSrcObject && 'srcObject' in v) v.srcObject = null;
      if (isFn(v.load)) v.load();
      stats.previewPlayersCleaned += 1;
    } catch {}
  }

  function clearPreviewHostObserver() {
    if (previewHostObserver) {
      previewHostObserver.disconnect?.();
      previewHostObserver = null;
    }
    observedPreviewHost = null;
    previewEndTimer = clearTimer(natives, previewEndTimer, win);
  }

  function cleanupDetachedPreviewHost() {
    if (observedPreviewHost?.isConnected === false) {
      clearPreviewHostObserver();
      return true;
    }
    return false;
  }

  function attachPreviewHostObserver() {
    if (!config.enabled || previewHostObserver || !isFn(win.MutationObserver) || !isFn(doc.querySelector)) return;
    const host = doc.querySelector('ytd-video-preview');
    if (!host) return;
    observedPreviewHost = host;
    const dispose = observeSharedMutations(win, host, () => {
      if (!config.enabled || doc.hidden) { previewEndTimer = clearTimer(natives, previewEndTimer, win); return; }
      if (cleanupDetachedPreviewHost()) return;
      if (host.hidden || !host.hasAttribute?.('active')) {
        if (previewEndTimer === null && isFn(natives.setTimeout)) {
          previewEndTimer = natives.setTimeout.call(win, () => { previewEndTimer = null; cleanPreviewPlayers(); }, 1500);
        }
      } else {
        previewEndTimer = clearTimer(natives, previewEndTimer, win);
      }
    }, { attributes: true, attributeFilter: ['active', 'hidden'], batch: 'sync' });
    previewHostObserver = { disconnect: dispose };
  }

  function cleanPreviewPlayers() {
    if (!config.enabled || Date.now() < getPauseUntil()) return;
    cleanupDetachedPreviewHost();
    attachPreviewHostObserver();
    mrCleanPreviewPlayers(doc, config, stopAndReleaseVideo);
  }

  function pruneStaleWatchOnNavStart(sameVideo = false) {
    if (!config.enabled || !isFn(doc.querySelector)) return;
    const watchPage =
      doc.querySelector('ytd-page-manager > ytd-watch-flexy:not([hidden]), ytd-page-manager > ytd-watch-grid:not([hidden])') ||
      doc.querySelector('ytd-watch-flexy:not([hidden]), ytd-watch-grid:not([hidden])');
    if (watchPage) {
      // Same-video navigations (playlist item switch, ?t= / &list= param change, reload of the
      // same watch URL) keep the previous comments list mounted until YouTube's own comments
      // reload lands. Splicing it then drops threads the user already sees and desyncs the
      // continuation sentinel, so the next append shows the wrong threads. Only prune the
      // comments list on a real cross-video navigation.
      mrPruneWatchSections(doc, stats, watchPage, 2, 4, 2, 4, { allowComments: !sameVideo }, offloadedIndex);
      mrPruneHiddenEngagementPanels(doc, stats, watchPage, offloadedIndex);
    }
  }

  function reclaimHiddenPageResources(page) {
    if (!page || purgedHiddenPages.has(page)) return;
    purgedHiddenPages.add(page);
    mrPruneHiddenPageDom(doc, stats, page, offloadedIndex);
    if (config.offloadOffscreenImages) {
      const imgs = mrGetImgElements(page);
      for (let j = 0; j < imgs.length; j++) {
        offloadImage(imgs[j]);
      }
    }
    if (isFn(page.querySelectorAll)) {
      const videos = page.querySelectorAll('video');
      for (let j = 0; j < videos.length; j++) {
        const v = videos[j];
        if (!v || (v.paused && !v.getAttribute?.('src'))) continue;
        if (isFn(v.closest) && (v.closest('#movie_player') || v.closest('#shorts-player') || v.closest('ytd-miniplayer') || v.closest('ytd-reel-video-renderer') || v.closest('ytd-reel-video-renderer-cow') || v.closest('ytd-shorts'))) continue;
        stopAndReleaseVideo(v, false);
      }
    }
  }

  function clearExcessResourceTimings(maxEntries = 40) {
    if (!isFn(win.performance?.clearResourceTimings)) return;
    if ((win.performance.getEntriesByType?.('resource')?.length || 0) > maxEntries) {
      try {
        win.performance.clearResourceTimings();
        win.performance.clearMarks?.();
        win.performance.clearMeasures?.();
      } catch {}
    }
  }

  function purgeNow() {
    syncCssAttributes();
    if (config.enabled) {
      const { hiddenPages, visiblePages } = mrGetPageManagerPartitions(doc);
      for (let i = 0; i < hiddenPages.length; i++) {
        reclaimHiddenPageResources(hiddenPages[i]);
      }
      if (!doc.hidden) {
        for (let i = 0; i < visiblePages.length; i++) purgedHiddenPages.delete(visiblePages[i]);
        restoreVisibleOffloaded(Boolean(config.offloadOffscreenImages), false, visiblePages);
      } else {
        clearExcessResourceTimings(40);
      }
      ctx.onMemoryPurge?.({ hidden: Boolean(doc.hidden) });
    }
    if (isLiveChatFrame()) {
      pruneLiveChat();
    } else {
      cleanPreviewPlayers();
    }
  }

  let navStartPruneTimer = null;
  let navFinishPruneTimer = null;
  let postLoadGlobalsTimer = null;
  const eventUnsubs = [];
  const trackSharedEvent = (target, type, fn, opts) => {
    eventUnsubs.push(onSharedEvent(target, type, fn, opts));
  };
  const pauseReclaim = (ms) => { navFsPauseUntil = bumpDeadline(navFsPauseUntil, ms); };
  const isInlinePreviewVideo = (target) => Boolean(target?.closest?.('#inline-preview-player'));
  trackSharedEvent(doc, 'seeking', (ev) => {
    if (isInlinePreviewVideo(ev?.target)) return;
    seekOnlyPauseUntil = bumpDeadline(seekOnlyPauseUntil, 1500);
  }, { passive: true, capture: true });
  trackSharedEvent(doc, 'seeked', (ev) => {
    if (isInlinePreviewVideo(ev?.target)) return;
    seekOnlyPauseUntil = 0;
  }, { passive: true, capture: true });
  trackSharedEvent(win, 'yt-navigate-start', (ev) => {
    if (config.enabled) {
      pauseReclaim(1500);
      navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
      navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
      const detail = ev?.detail;
      const destUrl = typeof detail?.url === 'string' ? detail.url : '';
      const ep = detail?.endpoint;
      const isNonWatchDest = Boolean(
        detail &&
          !ep?.watchEndpoint &&
          ((destUrl && !destUrl.includes('/watch') && !destUrl.includes('/live/')) ||
            ep?.browseEndpoint ||
            ep?.searchEndpoint ||
            ep?.reelWatchEndpoint)
      );
      if (isNonWatchDest) return;
      const curVid = extractCurrentVideoId(win?.location?.href);
      const destVid =
        (typeof ep?.watchEndpoint?.videoId === 'string' && ep.watchEndpoint.videoId) ||
        extractCurrentVideoId(destUrl, win?.location?.origin || 'https://www.youtube.com');
      const sameVideo = Boolean(curVid && destVid && destVid === curVid);
      const sched = isFn(natives?.setTimeout) ? (fn, ms) => natives.setTimeout.call(win, fn, ms) : setTimeout;
      navStartPruneTimer = sched(() => {
        navStartPruneTimer = null;
        pruneStaleWatchOnNavStart(sameVideo);
      }, 0);
    }
  }, { passive: true });
  trackSharedEvent(win, 'yt-page-data-fetched', () => {
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
  }, { passive: true });
  trackSharedEvent(win, 'yt-navigate-finish', () => {
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
    if (!isLiveChatFrame()) chatRetryTimer = clearTimer(natives, chatRetryTimer, win);
    restoreVisibleOffloaded(false);
    releaseStaleInitialGlobals();
    if (!config.enabled || !isFn(doc.querySelectorAll)) return;
    navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
    const epoch = ++navEpoch;
    const sched = isFn(natives?.setTimeout) ? (fn, ms) => natives.setTimeout.call(win, fn, ms) : setTimeout;
    navFinishPruneTimer = sched(() => {
      navFinishPruneTimer = null;
      if (epoch !== navEpoch) return;
      scheduleIdle(natives, () => {
        if (epoch !== navEpoch || !config.enabled || doc.hidden || isDocumentFullscreen(doc)) return;
        const hiddenPages = mrGetHiddenPages(doc, getPageManager());
        for (let i = 0; i < hiddenPages.length; i++) {
          if (!purgedHiddenPages.has(hiddenPages[i])) reclaimHiddenPageResources(hiddenPages[i]);
        }
      }, 500, 0);
    }, 350);
  }, { passive: true });
  attachFullscreenListeners(doc, config, pauseReclaim, pauseReclaim);
  function cancelScrollReclaim() {
    scrollReclaimTimer = clearTimer(natives, scrollReclaimTimer, win);
    scrollReclaimDueAt = 0;
    if (scrollIdleHandle !== null) {
      natives.cancelIdleCallback?.call(win, scrollIdleHandle);
      scrollIdleHandle = null;
    }
  }

  function runScrollReclaim(deadline) {
    scrollIdleHandle = null;
    if (!config.enabled || doc.hidden) return;
    const now = Date.now();
    if (lastScrollAt > 0 && now - lastScrollAt < SCROLL_RECLAIM_QUIET_MS) {
      const waitMs = Math.max(120, SCROLL_RECLAIM_QUIET_MS - (now - lastScrollAt));
      scrollReclaimDueAt = now + waitMs;
      if (scrollReclaimTimer === null) scrollReclaimTimer = natives.setTimeout.call(win, onScrollReclaimTimer, waitMs);
      return;
    }
    if (isFn(deadline?.timeRemaining) && deadline.timeRemaining() < 12) {
      scrollReclaimDueAt = now + 500;
      if (scrollReclaimTimer === null) scrollReclaimTimer = natives.setTimeout.call(win, onScrollReclaimTimer, 500);
      return;
    }
    if (lastScrollScanPage && lastScrollScanPage.isConnected === false) {
      resetScrollScanState();
    }
    const activePage = doc.querySelector?.(MR_ACTIVE_PAGE_SELECTOR) || doc;
    let shouldScan = lastScrollScanAt === 0;
    let pageHeight = lastScrollScanHeight;
    let childCount = lastScrollScanChildCount;
    let contentsCount = lastScrollScanContentsCount;
    let imgCount = lastScrollScanImgCount;
    if (shouldScan || activePage !== lastScrollScanPage || now - lastScrollScanAt >= SCROLL_SCAN_COOLDOWN_MS) {
      childCount = typeof activePage?.childElementCount === 'number' ? activePage.childElementCount : -1;
      const contentsEl =
        activePage === lastScrollScanPage && lastScrollScanContentsEl && lastScrollScanContentsEl.isConnected !== false
          ? lastScrollScanContentsEl
          : (isFn(activePage?.querySelector) ? activePage.querySelector('#contents') : null);
      lastScrollScanContentsEl = contentsEl;
      contentsCount = typeof contentsEl?.childElementCount === 'number' ? contentsEl.childElementCount : -1;
      imgCount = isFn(activePage?.getElementsByTagName) ? activePage.getElementsByTagName('img').length : -1;
      if (!shouldScan) {
        if (activePage !== lastScrollScanPage) {
          shouldScan = true;
          pageHeight = 0;
        } else if (childCount >= 0 && lastScrollScanChildCount >= 0 && childCount !== lastScrollScanChildCount) {
          shouldScan = true;
        } else if (contentsCount >= 0 || imgCount >= 0) {
          shouldScan =
            (contentsCount >= 0 && contentsCount !== lastScrollScanContentsCount) ||
            (imgCount >= 0 && imgCount !== lastScrollScanImgCount);
        } else {
          pageHeight = activePage?.scrollHeight || 0;
          shouldScan = pageHeight === 0 || pageHeight !== lastScrollScanHeight;
        }
      }
    }
    if (shouldScan) {
      lastScrollScanAt = now;
      lastScrollScanPage = activePage;
      lastScrollScanChildCount = childCount;
      lastScrollScanContentsCount = contentsCount;
      lastScrollScanImgCount = imgCount;
      lastScrollScanHeight = pageHeight;
      scanImages(activePage, false, deadline);
    }
    mrPruneActivePageDom(win, doc, stats, activePage, getPauseUntil(), Boolean(config.smartSpaHeapReset), lastScrollAt, offloadedIndex);
    if (!isLiveChatFrame() && doc.getElementById?.('inline-preview-player')) cleanPreviewPlayers();
  }

  function onScrollReclaimTimer() {
    scrollReclaimTimer = null;
    if (!config.enabled || doc.hidden) return;
    const remaining = scrollReclaimDueAt - Date.now();
    if (remaining > 50) { scrollReclaimTimer = natives.setTimeout.call(win, onScrollReclaimTimer, remaining); return; }
    if (isFn(natives.requestIdleCallback)) {
      if (scrollIdleHandle !== null) natives.cancelIdleCallback?.call(win, scrollIdleHandle);
      scrollIdleHandle = natives.requestIdleCallback(runScrollReclaim, { timeout: 1000 });
    } else runScrollReclaim();
  }

  function scheduleScrollReclaim() {
    if (!config.enabled || doc.hidden) return;
    const now = Date.now();
    lastScrollAt = now;
    scrollReclaimDueAt = now + 1500;
    if (scrollReclaimTimer === null) scrollReclaimTimer = natives.setTimeout.call(win, onScrollReclaimTimer, 1500);
  }

  let hiddenPurgeTimer = null;
  let hiddenVisibleOffloadTimer = null;
  let hiddenOffloadSliceTimer = null;
  let hiddenOffloadToken = 0;
  let rootHiddenSet = false;
  let rootScrolledSet = false;

  function cancelHiddenOffloadSlices() {
    hiddenOffloadToken += 1;
    hiddenOffloadSliceTimer = clearTimer(natives, hiddenOffloadSliceTimer, win);
  }

  trackSharedEvent(doc, 'visibilitychange', () => {
    const root = doc?.documentElement;
    if (doc.hidden) {
      const scrollY = Number(win.scrollY) || Number(root?.scrollTop) || Number(doc.body?.scrollTop) || 0;
      const isScrolled = scrollY > 50;
      if (isScrolled && !rootScrolledSet) {
        root?.setAttribute?.('data-ytho-scrolled', '1');
        rootScrolledSet = true;
      } else if (!isScrolled && rootScrolledSet) {
        root?.removeAttribute?.('data-ytho-scrolled');
        rootScrolledSet = false;
      }
      if (!rootHiddenSet) {
        root?.setAttribute?.('data-ytho-hidden', '1');
        rootHiddenSet = true;
      }
      cancelScrollReclaim();
      if (config.enabled && hiddenPurgeTimer === null) {
        hiddenPurgeTimer = natives.setTimeout?.call(win, () => {
          hiddenPurgeTimer = null;
          if (doc.hidden && config.enabled) purgeNow();
        }, 0);
      }
      if (config.enabled && hiddenVisibleOffloadTimer === null) {
        hiddenVisibleOffloadTimer = natives.setTimeout?.call(win, () => {
          hiddenVisibleOffloadTimer = null;
          if (!doc.hidden || !config.enabled) return;
          const visiblePages = doc.querySelectorAll?.(MR_ACTIVE_PAGE_SELECTOR) || [];
          const pageImgLists = [];
          for (let i = 0; i < visiblePages.length; i++) {
            mrPruneActivePageDom(win, doc, stats, visiblePages[i], getPauseUntil(), Boolean(config.smartSpaHeapReset), lastScrollAt, offloadedIndex);
            if (config.offloadOffscreenImages) {
              const imgs = mrGetImgElements(visiblePages[i]);
              if (imgs.length > 0) pageImgLists.push(imgs);
            }
          }
          if (pageImgLists.length > 0) {
            offloadedWhileTabHidden = true;
            const token = ++hiddenOffloadToken;
            const CHUNK_SIZE = 24;
            let pageIdx = 0;
            let imgIdx = 0;
            const runSlice = () => {
              hiddenOffloadSliceTimer = null;
              if (token !== hiddenOffloadToken || !doc.hidden || !config.enabled) return;
              let done = 0;
              while (pageIdx < pageImgLists.length && done < CHUNK_SIZE) {
                const list = pageImgLists[pageIdx];
                if (imgIdx < list.length) {
                  const candidate = list[imgIdx++];
                  if (!(isFn(candidate?.closest) && candidate.closest(MR_SHORTS_EXCLUDE_SELECTOR))) {
                    offloadImage(candidate);
                  }
                  done += 1;
                }
                else { pageIdx += 1; imgIdx = 0; }
              }
              if (pageIdx < pageImgLists.length && natives.setTimeout) {
                hiddenOffloadSliceTimer = natives.setTimeout.call(win, runSlice, 50);
              }
            };
            runSlice();
          }
        }, 60_000);
      }
    } else {
      if (rootHiddenSet) {
        root?.removeAttribute?.('data-ytho-hidden');
        rootHiddenSet = false;
      }
      if (rootScrolledSet) {
        root?.removeAttribute?.('data-ytho-scrolled');
        rootScrolledSet = false;
      }
      hiddenPurgeTimer = clearTimer(natives, hiddenPurgeTimer, win);
      hiddenVisibleOffloadTimer = clearTimer(natives, hiddenVisibleOffloadTimer, win);
      cancelHiddenOffloadSlices();
      if (config.enabled && config.offloadOffscreenImages) {
        const needsReobserve = offloadedWhileTabHidden;
        offloadedWhileTabHidden = false;
        restoreVisibleOffloaded(false, needsReobserve);
      }
    }
  }, { passive: true });

  function releaseStaleInitialGlobals() {
    if (
      !initialGlobalsReleased &&
      config.enabled &&
      ((initialHref && win.location?.href && win.location.href !== initialHref) ||
        mrCanReleaseHydratedInitialGlobals(win, doc))
    ) {
      initialGlobalsReleased = true;
      postLoadGlobalsTimer = clearTimer(natives, postLoadGlobalsTimer, win);
      mrReleaseInitialGlobals(win);
    }
  }

  function onNavigate() {
    navEpoch += 1;
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
    navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
    clearChatObserver();
    cleanupDetachedPreviewHost();
    clearPendingRestores();
    clearDeferredRestores();
    clearPendingOffloads();
    cancelHiddenOffloadSlices();
    resetScrollScanState();
    offloadedIndex.pruneDisconnected();
    releaseStaleInitialGlobals();
    if (config.enabled && ++navResourceTick % 3 === 0) clearExcessResourceTimings(40);
    purgeNow();
  }

  syncCssAttributes();
  setupIntersectionObserver();

  function scheduleDeferredInitialWork() {
    initialDeferredTimer = clearTimer(natives, initialDeferredTimer, win);
    initialDeferredTimer = natives.setTimeout.call(win, () => {
      initialDeferredTimer = null;
      if (!config.enabled) return;
      if (isLiveChatFrame()) setupChatObserver();
      scheduleScan();
    }, 1500);
    if (!isLiveChatFrame() && !initialGlobalsReleased && isFn(natives?.setTimeout)) {
      postLoadGlobalsTimer = natives.setTimeout.call(win, () => {
        postLoadGlobalsTimer = null;
        if (initialGlobalsReleased || !config.enabled) return;
        scheduleIdle(natives, () => {
          if (initialGlobalsReleased || !config.enabled) return;
          if (mrCanReleaseHydratedInitialGlobals(win, doc)) {
            initialGlobalsReleased = true;
            mrReleaseInitialGlobals(win);
          }
        }, 1500, 0);
      }, 2_500);
    }
  }
  if (doc.readyState === 'complete') scheduleDeferredInitialWork();
  else win.addEventListener?.('load', scheduleDeferredInitialWork, { once: true });

  let deferredReclaimStarted = false;
  function startDeferredReclaim() {
    if (deferredReclaimStarted) return;
    deferredReclaimStarted = true;
    win.addEventListener?.('scroll', scheduleScrollReclaim, { passive: true, capture: true });
    trackSharedEvent(doc, 'playing', (ev) => {
      if (!config.enabled || config.maxInlinePreviewPlayers !== 0) return;
      const v = ev?.target;
      if (v && v.tagName === 'VIDEO' && isFn(v.closest) && v.closest('#inline-preview-player')) {
        stopAndReleaseVideo(v, true);
      }
    }, { passive: true, capture: true });
  }
  runWhenDomReady(ctx, startDeferredReclaim);
  ctx.onThumbnailImage = observeImage;

  function destroy() {
    navEpoch += 1;
    initialDeferredTimer = clearTimer(natives, initialDeferredTimer, win);
    postLoadGlobalsTimer = clearTimer(natives, postLoadGlobalsTimer, win);
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
    navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
    hiddenPurgeTimer = clearTimer(natives, hiddenPurgeTimer, win);
    hiddenVisibleOffloadTimer = clearTimer(natives, hiddenVisibleOffloadTimer, win);
    cancelHiddenOffloadSlices();
    cancelScrollReclaim();
    clearChatObserver();
    clearPreviewHostObserver();
    teardownImageOffload();
    resetScrollScanState();
    for (let i = 0; i < eventUnsubs.length; i++) {
      try { eventUnsubs[i](); } catch {}
    }
    eventUnsubs.length = 0;
    win.removeEventListener?.('load', scheduleDeferredInitialWork);
    win.removeEventListener?.('scroll', scheduleScrollReclaim, { capture: true });
  }

  return {
    purgeNow,
    onNavigate,
    destroy,
    updateConfig(changedKeys) {
      if (hasAnyKey(changedKeys, STYLE_KEYS)) syncCssAttributes();
      if (hasAnyKey(changedKeys, IO_KEYS)) { setupIntersectionObserver(); scanImages(doc, true); }
      if (!config.enabled) {
        clearPreviewHostObserver();
        resetScrollScanState();
        initialDeferredTimer = clearTimer(natives, initialDeferredTimer, win);
      }
      if (hasAnyKey(changedKeys, CHAT_KEYS)) {
        if (!config.enabled || !config.pruneLiveChat) {
          clearChatObserver();
        } else if (isLiveChatFrame()) { detachStaleChatObserver(); if (!domObserver) setupChatObserver(0); }
      }
    },
  };
}
