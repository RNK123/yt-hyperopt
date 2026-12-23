import { attachFullscreenListeners, bumpDeadline, clearTimer, extractCurrentVideoId, hasAnyKey, isDocumentFullscreen, isFn, onSharedEvent, runWhenDomReady, scheduleIdle, syncYthoCssAttributes } from './dom-helpers.js';
import {
  MR_IMG_EXCLUDE_SELECTOR,
  dom2IsExcludedImgAncestor,
  mrCanReleaseHydratedInitialGlobals,
  mrCreateBatchedRestoreScheduler,
  mrDeleteChildRange,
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
  const POST_RESTORE_COOLDOWN_MS = 15_000;
  const OFFLOAD_SCROLL_QUIET_MS = 2000;
  const SCROLL_RECLAIM_QUIET_MS = 400;
  const offloadedImages = new Set();
  const offloadedByPage = new WeakMap();
  const offloadedImagePage = new WeakMap();
  let cachedPageManager = null;
  function getPageManager() {
    if (cachedPageManager && cachedPageManager.isConnected !== false) return cachedPageManager;
    cachedPageManager = doc.querySelector?.('ytd-page-manager') || null;
    return cachedPageManager;
  }
  const deferredRestoreQueue = new Set();
  const pendingOffloadQueue = new Set();
  let deferredRestoreTimer = null;
  let pendingOffloadIdleId = null;
  let pendingOffloadDelayTimer = null;
  let offloadedWhileTabHidden = false;
  const verifiedNonExcluded = new WeakSet();
  const purgedHiddenPages = new WeakSet();
  let observedImages = new WeakSet();
  let io = null;
  let domObserver = null;
  let observedChatItems = null;
  let scanScheduled = false;
  let chatPruneTimer = null;
  let chatRetryTimer = null;
  let scrollReclaimTimer = null;
  let scrollReclaimDueAt = 0;
  let scrollIdleHandle = null;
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

  function getSavedImage(img) {
    if (!img) return undefined;
    const v = img.__ythoSaved;
    return v !== undefined ? v : savedImages.get(img);
  }

  function setSavedImage(img, val) {
    try { img.__ythoSaved = val; } catch { savedImages.set(img, val); }
  }

  function deleteSavedImage(img) {
    if (img.__ythoSaved !== undefined) {
      try { img.__ythoSaved = undefined; } catch {}
    }
    savedImages.delete(img);
  }

  function verifyImageNotExcluded(img) {
    if (img.__ythoOk === true || verifiedNonExcluded.has(img)) return true;
    const w = img.naturalWidth || Number(img.getAttribute?.('width')) || 0;
    const h = img.naturalHeight || Number(img.getAttribute?.('height')) || 0;
    const excluded = (w > 0 && w <= 24 && h > 0 && h <= 24) || (img.parentElement !== undefined
      ? dom2IsExcludedImgAncestor(img)
      : Boolean(isFn(img.closest) && img.closest(img.__ythoNonPlayer ? 'ytd-masthead' : MR_IMG_EXCLUDE_SELECTOR)));
    if (excluded) {
      io?.unobserve?.(img);
      return false;
    }
    try { img.__ythoOk = true; } catch { verifiedNonExcluded.add(img); }
    return true;
  }

  function offloadImage(img) {
    if (!img || img.__ythoSaved !== undefined || savedImages.has(img) || img.tagName !== 'IMG') return;
    const src = img.getAttribute('src');
    if (!src) return;
    const c0 = src.charCodeAt(0);
    if ((c0 === 100 && src.startsWith('data:')) || (c0 === 98 && src.startsWith('blob:'))) return;
    if (img.__ythoOk !== true && !verifiedNonExcluded.has(img) && !verifyImageNotExcluded(img)) return;
    const srcset = img.getAttribute('srcset');
    setSavedImage(img, srcset ? { src, srcset } : src);
    img.setAttribute('data-ytho-offloaded', '1');
    img.setAttribute('src', TRANSPARENT_1X1_GIF);
    if (srcset) img.removeAttribute('srcset');
    offloadedImages.add(img);
    const ownerPage = isFn(img.closest) ? img.closest('ytd-page-manager > *') : null;
    if (ownerPage) {
      let pageSet = offloadedByPage.get(ownerPage);
      if (!pageSet) {
        pageSet = new Set();
        offloadedByPage.set(ownerPage, pageSet);
      }
      pageSet.add(img);
      offloadedImagePage.set(img, ownerPage);
    }
    stats.imagesOffloaded += 1;
    stats.currentlyOffloadedImages += 1;
  }

  function restoreImage(img) {
    const saved = getSavedImage(img);
    if (!saved) return;
    if (img.getAttribute('src') === TRANSPARENT_1X1_GIF) {
      if (!img.__ythoAsyncDec) {
        try {
          if (!img.decoding || img.decoding === 'auto') img.decoding = 'async';
          img.__ythoAsyncDec = true;
        } catch {}
      }
      if (typeof saved === 'string') {
        img.setAttribute('src', saved);
      } else {
        img.setAttribute('src', saved.src);
        if (saved.srcset) img.setAttribute('srcset', saved.srcset);
      }
      stats.imagesRestored += 1;
      restoredAt.set(img, Date.now());
    }
    deleteSavedImage(img);
    offloadedImages.delete(img);
    const ownerPage = offloadedImagePage.get(img);
    if (ownerPage) {
      const pageSet = offloadedByPage.get(ownerPage);
      if (pageSet) pageSet.delete(img);
      offloadedImagePage.delete(img);
    }
    img.removeAttribute('data-ytho-offloaded');
    if (stats.currentlyOffloadedImages > 0) stats.currentlyOffloadedImages -= 1;
  }

  function clearPendingOffloads() {
    if (pendingOffloadIdleId !== null) {
      natives.cancelIdleCallback?.call(win, pendingOffloadIdleId);
      pendingOffloadIdleId = null;
    }
    pendingOffloadDelayTimer = clearTimer(natives, pendingOffloadDelayTimer, win);
    pendingOffloadQueue.clear();
  }

  function flushPendingOffloads() {
    pendingOffloadIdleId = null;
    if (pendingOffloadQueue.size === 0) return;
    const now = Date.now();
    if (!config.enabled || !config.offloadOffscreenImages || now < getPauseUntil() || isDocumentFullscreen(doc)) {
      pendingOffloadQueue.clear();
      return;
    }
    if (!doc.hidden && lastScrollAt > 0 && now - lastScrollAt < OFFLOAD_SCROLL_QUIET_MS) {
      const waitMs = Math.max(120, OFFLOAD_SCROLL_QUIET_MS - (now - lastScrollAt));
      if (pendingOffloadDelayTimer === null && isFn(natives?.setTimeout)) {
        pendingOffloadDelayTimer = natives.setTimeout.call(win, () => {
          pendingOffloadDelayTimer = null;
          if (pendingOffloadQueue.size === 0) return;
          if (isFn(natives?.requestIdleCallback)) {
            pendingOffloadIdleId = natives.requestIdleCallback(flushPendingOffloads, { timeout: 800 });
          } else {
            flushPendingOffloads();
          }
        }, waitMs);
      }
      return;
    }
    for (const img of pendingOffloadQueue) {
      if (!img || img.isConnected === false) continue;
      if (!doc.hidden) {
        const lastRestored = restoredAt.get(img);
        if (lastRestored !== undefined && now - lastRestored < POST_RESTORE_COOLDOWN_MS) continue;
      }
      offloadImage(img);
    }
    pendingOffloadQueue.clear();
  }

  function clearDeferredRestores() {
    deferredRestoreTimer = clearTimer(natives, deferredRestoreTimer, win);
    deferredRestoreQueue.clear();
  }

  function flushDeferredRestores() {
    deferredRestoreTimer = null;
    if (!config.enabled || !config.offloadOffscreenImages) { deferredRestoreQueue.clear(); return; }
    const remaining = getPauseUntil() - Date.now();
    if (remaining > 0) { scheduleDeferredRestoreFlush(remaining + 250); return; }
    if (deferredRestoreQueue.size === 0) return;
    for (const img of deferredRestoreQueue) {
      if (img && img.isConnected !== false) restoreImage(img);
    }
    deferredRestoreQueue.clear();
  }

  function scheduleDeferredRestoreFlush(delayMs) {
    if (deferredRestoreTimer === null) {
      deferredRestoreTimer = natives.setTimeout.call(win, flushDeferredRestores, Math.max(250, delayMs || 250));
    }
  }

  function queueDeferredRestore(img) {
    if (!img || (img.__ythoSaved === undefined && !savedImages.has(img))) return;
    deferredRestoreQueue.add(img);
    scheduleDeferredRestoreFlush(Math.max(0, getPauseUntil() - Date.now()) + 250);
  }

  const { clearPendingRestores, scheduleBatchedRestore, deletePendingRestore } =
    mrCreateBatchedRestoreScheduler(win, config, savedImages, restoreImage);

  function restoreAllOffloaded() {
    clearPendingRestores();
    clearDeferredRestores();
    clearPendingOffloads();
    cancelHiddenOffloadSlices();
    if (offloadedImages.size > 0) {
      for (const img of offloadedImages) {
        if (img && img.isConnected !== false) restoreImage(img);
        else offloadedImages.delete(img);
      }
      stats.currentlyOffloadedImages = 0;
      return;
    }
    if (!isFn(doc.querySelectorAll)) return;
    const imgs = doc.querySelectorAll('img[data-ytho-offloaded="1"]');
    for (let i = 0; i < imgs.length; i++) restoreImage(imgs[i]);
    stats.currentlyOffloadedImages = 0;
  }

  function setupIntersectionObserver() {
    clearPendingRestores();
    clearDeferredRestores();
    clearPendingOffloads();
    cancelHiddenOffloadSlices();
    if (io) { io.disconnect(); io = null; }
    observedImages = new WeakSet();
    resetScrollScanState();
    if (!config.enabled || !config.offloadOffscreenImages) { restoreAllOffloaded(); return; }
    if (!isFn(win.IntersectionObserver)) return;
    const hasRic = isFn(natives?.requestIdleCallback);
    io = new win.IntersectionObserver((entries) => {
      const pauseUntil = getPauseUntil();
      const inTransition = pauseUntil > 0 && Date.now() < pauseUntil;
      const fs = isDocumentFullscreen(doc);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const target = entry.target;
        if (entry.isIntersecting) {
          if (pendingOffloadQueue.size > 0) pendingOffloadQueue.delete(target);
          if (inTransition) queueDeferredRestore(target);
          else scheduleBatchedRestore(target);
        } else if (!inTransition && !fs) {
          if (deferredRestoreQueue.size > 0) deferredRestoreQueue.delete(target);
          deletePendingRestore(target);
          if (hasRic) {
            const lastRestored = !doc.hidden ? restoredAt.get(target) : undefined;
            if (
              target &&
              target.__ythoSaved === undefined &&
              !savedImages.has(target) &&
              (lastRestored === undefined || Date.now() - lastRestored >= POST_RESTORE_COOLDOWN_MS)
            ) {
              pendingOffloadQueue.add(target);
            }
          } else {
            offloadImage(target);
          }
        }
      }
      if (hasRic && pendingOffloadQueue.size > 0 && pendingOffloadIdleId === null && pendingOffloadDelayTimer === null) {
        pendingOffloadIdleId = natives.requestIdleCallback(flushPendingOffloads, { timeout: 800 });
      }
    }, { rootMargin: `${config.imageOffloadMarginPx}px 0px` });
  }

  function observeImage(img) {
    if (!config.enabled || !config.offloadOffscreenImages || !img) return;
    if (!io) setupIntersectionObserver();
    if (!io || observedImages.has(img)) return;
    observedImages.add(img);
    io.observe(img);
  }

  function scanImages(root = doc, force = false) {
    if (!config.enabled || !config.offloadOffscreenImages) return;
    if (!io) setupIntersectionObserver();
    if (!io) return;
    if (!force && Date.now() < getPauseUntil()) return;
    if (!root || (!isFn(root.getElementsByTagName) && !isFn(root.querySelectorAll))) return;
    const usedTagName = Boolean(isFn(root?.getElementsByTagName));
    const imgs = mrGetImgElements(root);
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (!img || observedImages.has(img)) continue;
      if (usedTagName && (isFn(img.hasAttribute) ? !img.hasAttribute('src') : !img.getAttribute?.('src'))) continue;
      if (!img.__ythoImgHinted && !img.complete && (!img.decoding || img.decoding === 'auto')) {
        const excluded = img.parentElement !== undefined
          ? dom2IsExcludedImgAncestor(img)
          : Boolean(img.closest?.(MR_IMG_EXCLUDE_SELECTOR));
        if (!excluded) img.decoding = 'async';
        img.__ythoImgHinted = true;
      }
      observedImages.add(img);
      io.observe(img);
    }
  }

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
    chatPruneTimer = natives.setTimeout(() => { chatPruneTimer = null; pruneLiveChat(); }, 1500);
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    scheduleIdle(natives, () => { scanScheduled = false; scanImages(doc); }, 500, 250);
  }

  function isLiveChatFrame() { return Boolean(win.location?.pathname?.startsWith('/live_chat')); }

  function clearChatObserver() {
    chatRetryTimer = clearTimer(natives, chatRetryTimer, win);
    if (domObserver) { domObserver.disconnect(); domObserver = null; }
    observedChatItems = null;
  }

  function detachStaleChatObserver() {
    if (!domObserver || (observedChatItems && observedChatItems.isConnected !== false)) return false;
    clearChatObserver();
    chatEls.items = null;
    chatEls.scroller = null;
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

  function cleanupDetachedPreviewHost() {
    if (observedPreviewHost?.isConnected === false) {
      previewHostObserver?.disconnect?.();
      previewHostObserver = null;
      observedPreviewHost = null;
      previewEndTimer = clearTimer(natives, previewEndTimer, win);
      return true;
    }
    return false;
  }

  function attachPreviewHostObserver() {
    if (!config.enabled || previewHostObserver || !isFn(win.MutationObserver) || !isFn(doc.querySelector)) return;
    const host = doc.querySelector('ytd-video-preview');
    if (!host) return;
    observedPreviewHost = host;
    previewHostObserver = new win.MutationObserver(() => {
      if (!config.enabled || doc.hidden) { previewEndTimer = clearTimer(natives, previewEndTimer, win); return; }
      if (cleanupDetachedPreviewHost()) return;
      if (host.hidden || !host.hasAttribute?.('active')) {
        if (previewEndTimer === null && isFn(natives.setTimeout)) {
          previewEndTimer = natives.setTimeout.call(win, () => { previewEndTimer = null; cleanPreviewPlayers(); }, 1500);
        }
      } else {
        previewEndTimer = clearTimer(natives, previewEndTimer, win);
      }
    });
    previewHostObserver.observe(host, { attributes: true, attributeFilter: ['active', 'hidden'] });
  }

  function cleanPreviewPlayers() {
    if (!config.enabled || Date.now() < getPauseUntil()) return;
    cleanupDetachedPreviewHost();
    attachPreviewHostObserver();
    if (isFn(doc.getElementById) && !doc.getElementById('inline-preview-player')) return;
    const previews = doc.querySelectorAll('#inline-preview-player video');
    const blockAllPreviews = config.maxInlinePreviewPlayers === 0;
    for (let i = 0; i < previews.length; i++) {
      const v = previews[i];
      if (v.paused && !v.getAttribute('src') && !v.srcObject) continue;
      const container = v.closest?.('#inline-preview-player');
      const host = v.closest?.('ytd-video-preview');
      if (
        blockAllPreviews ||
        doc.hidden || !container || container.hidden || container.isConnected === false ||
        container.getAttribute?.('hidden') !== null || container.style?.display === 'none' ||
        (host && (host.hidden || !host.hasAttribute?.('active')))
      ) stopAndReleaseVideo(v, true);
    }
  }

  function restoreVisibleOffloaded(scanAfter = false, forceReobserve = false, preVisiblePages = null) {
    if (!config.enabled || (!preVisiblePages && !isFn(doc.querySelectorAll))) return;
    const visiblePages = preVisiblePages || doc.querySelectorAll('ytd-page-manager > :not([hidden])');
    const shouldOffload = Boolean(config.offloadOffscreenImages);
    if (shouldOffload && offloadedImages.size > 0) {
      for (const img of offloadedImages) {
        if (!img || img.isConnected === false) {
          offloadedImages.delete(img);
          const ownerPage = offloadedImagePage.get(img);
          if (ownerPage) {
            offloadedByPage.get(ownerPage)?.delete(img);
            offloadedImagePage.delete(img);
          }
        }
      }
    }
    const reobserveImg = (img) => {
      if (!io) { restoreImage(img); return; }
      if (forceReobserve || !observedImages.has(img)) {
        if (forceReobserve) io.unobserve?.(img);
        observedImages.add(img);
        io.observe(img);
      }
    };
    for (let i = 0; i < visiblePages.length; i++) {
      const page = visiblePages[i];
      purgedHiddenPages.delete(page);
      if (!shouldOffload) continue;
      if (offloadedImages.size > 0) {
        const pageSet = offloadedByPage.get(page);
        if (pageSet && pageSet.size > 0) {
          for (const img of pageSet) {
            if (!img || img.isConnected === false || !offloadedImages.has(img)) {
              pageSet.delete(img);
              continue;
            }
            reobserveImg(img);
          }
        } else if (!pageSet) {
          const canCheckContains = isFn(page?.contains);
          for (const img of offloadedImages) {
            if (offloadedImagePage.has(img)) continue;
            if (canCheckContains && !page.contains(img)) continue;
            reobserveImg(img);
          }
        }
      }
      if (scanAfter) scanImages(page);
    }
    if (shouldOffload && scanAfter && visiblePages.length === 0) scanImages(doc);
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
      mrPruneWatchSections(doc, stats, watchPage, 2, 4, 2, 4, { allowComments: !sameVideo });
      mrPruneHiddenEngagementPanels(doc, stats, watchPage);
    }
  }

  function reclaimHiddenPageResources(page) {
    if (!page || purgedHiddenPages.has(page)) return;
    purgedHiddenPages.add(page);
    mrPruneHiddenPageDom(doc, stats, page);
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
        if (isFn(v.closest) && (v.closest('#movie_player') || v.closest('#shorts-player') || v.closest('ytd-miniplayer'))) continue;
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
  const pauseReclaim = (ms) => { navFsPauseUntil = bumpDeadline(navFsPauseUntil, ms); };
  const isInlinePreviewVideo = (target) => Boolean(target?.closest?.('#inline-preview-player'));
  onSharedEvent(doc, 'seeking', (ev) => {
    if (isInlinePreviewVideo(ev?.target)) return;
    seekOnlyPauseUntil = bumpDeadline(seekOnlyPauseUntil, 1500);
  }, { passive: true, capture: true });
  onSharedEvent(doc, 'seeked', (ev) => {
    if (isInlinePreviewVideo(ev?.target)) return;
    seekOnlyPauseUntil = 0;
  }, { passive: true, capture: true });
  onSharedEvent(win, 'yt-navigate-start', (ev) => {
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
        extractCurrentVideoId(destUrl);
      const sameVideo = Boolean(curVid && destVid && destVid === curVid);
      const sched = isFn(natives?.setTimeout) ? (fn, ms) => natives.setTimeout.call(win, fn, ms) : setTimeout;
      navStartPruneTimer = sched(() => {
        navStartPruneTimer = null;
        pruneStaleWatchOnNavStart(sameVideo);
      }, 0);
    }
  }, { passive: true });
  onSharedEvent(win, 'yt-page-data-fetched', () => {
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', () => {
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
    if (!isLiveChatFrame()) chatRetryTimer = clearTimer(natives, chatRetryTimer, win);
    restoreVisibleOffloaded(false);
    releaseStaleInitialGlobals();
    if (!config.enabled || !isFn(doc.querySelectorAll)) return;
    navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
    const sched = isFn(natives?.setTimeout) ? (fn, ms) => natives.setTimeout.call(win, fn, ms) : setTimeout;
    navFinishPruneTimer = sched(() => {
      navFinishPruneTimer = null;
      scheduleIdle(natives, () => {
        if (!config.enabled || doc.hidden || isDocumentFullscreen(doc)) return;
        const pageManager = getPageManager();
        const hiddenPages = pageManager && isFn(pageManager.querySelectorAll)
          ? pageManager.querySelectorAll(
              ':scope > ytd-browse[hidden], :scope > ytd-search[hidden], :scope > ytd-channel-page[hidden], :scope > ytd-watch-flexy[hidden], :scope > ytd-watch-grid[hidden]'
            )
          : doc.querySelectorAll(
              'ytd-browse[hidden], ytd-search[hidden], ytd-channel-page[hidden], ytd-watch-flexy[hidden], ytd-watch-grid[hidden]'
            );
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
    const activePage = doc.querySelector?.('ytd-page-manager > :not([hidden])') || doc;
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
      scanImages(activePage);
    }
    mrPruneActivePageDom(win, doc, stats, activePage, getPauseUntil(), Boolean(config.smartSpaHeapReset));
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

  onSharedEvent(doc, 'visibilitychange', () => {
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
          const visiblePages = doc.querySelectorAll?.('ytd-page-manager > :not([hidden])') || [];
          const pageImgLists = [];
          for (let i = 0; i < visiblePages.length; i++) {
            mrPruneActivePageDom(win, doc, stats, visiblePages[i], getPauseUntil(), Boolean(config.smartSpaHeapReset));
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
                if (imgIdx < list.length) { offloadImage(list[imgIdx++]); done += 1; }
                else { pageIdx += 1; imgIdx = 0; }
              }
              if (pageIdx < pageImgLists.length && natives.setTimeout) {
                hiddenOffloadSliceTimer = natives.setTimeout.call(win, runSlice, 50);
              }
            };
            runSlice();
          }
        }, 20_000);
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
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
    navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
    cleanupDetachedPreviewHost();
    clearPendingRestores();
    clearDeferredRestores();
    clearPendingOffloads();
    cancelHiddenOffloadSlices();
    resetScrollScanState();
    releaseStaleInitialGlobals();
    if (config.enabled && ++navResourceTick % 3 === 0) clearExcessResourceTimings(40);
    purgeNow();
  }

  syncCssAttributes();
  setupIntersectionObserver();

  function scheduleDeferredInitialWork() {
    natives.setTimeout.call(win, () => { if (isLiveChatFrame()) setupChatObserver(); scheduleScan(); }, 1500);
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
    onSharedEvent(doc, 'playing', (ev) => {
      if (!config.enabled || config.maxInlinePreviewPlayers !== 0) return;
      const v = ev?.target;
      if (v && v.tagName === 'VIDEO' && isFn(v.closest) && v.closest('#inline-preview-player')) {
        stopAndReleaseVideo(v, true);
      }
    }, { passive: true, capture: true });
  }
  runWhenDomReady(ctx, startDeferredReclaim);
  ctx.onThumbnailImage = observeImage;

  return {
    purgeNow,
    onNavigate,
    updateConfig(changedKeys) {
      if (hasAnyKey(changedKeys, STYLE_KEYS)) syncCssAttributes();
      if (hasAnyKey(changedKeys, IO_KEYS)) { setupIntersectionObserver(); scanImages(doc, true); }
      if (hasAnyKey(changedKeys, CHAT_KEYS)) {
        if (!config.enabled || !config.pruneLiveChat) {
          clearChatObserver();
          chatPruneTimer = clearTimer(natives, chatPruneTimer);
          chatRetryTimer = clearTimer(natives, chatRetryTimer, win);
        } else if (isLiveChatFrame()) { detachStaleChatObserver(); if (!domObserver) setupChatObserver(0); }
      }
    },
  };
}
