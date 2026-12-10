import { PLAYER_EXCLUDE_SELECTOR, attachFullscreenListeners, bumpDeadline, clearTimer, hasAnyKey, isDocumentFullscreen, isFn, onSharedEvent, runWhenDomReady, scheduleIdle, whenDocRootReady } from './dom-helpers.js';

export const TRANSPARENT_1X1_GIF =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const IMG_SELECTOR = 'img[src]';
const IMG_EXCLUDE_SELECTOR = `${PLAYER_EXCLUDE_SELECTOR}, ytd-masthead`;

const MR_STOP_TAGS = new Set([
  'YTD-RICH-ITEM-RENDERER', 'YTD-RICH-GRID-ROW', 'YTD-RICH-GRID-RENDERER',
  'YTD-COMMENTS', 'YTD-APP', 'BODY', 'HTML',
]);
const MR_EXCLUDED_CLASSES = ['html5-video-player', 'ytp-tooltip-bg', 'ytp-cued-thumbnail-overlay-image', 'reel-video-in-sequence-new'];

function dom2IsExcludedImgAncestor(img) {
  let el = img;
  let sawPlayerWrapper = false;
  while (el) {
    if (el.id === 'movie_player' || el.id === 'shorts-player' || el.tagName === 'YTD-MASTHEAD') return true;
    if (MR_STOP_TAGS.has(el.tagName)) return false;
    if (sawPlayerWrapper && (el.tagName === 'YTD-REEL-VIDEO-RENDERER' || el.tagName === 'YTD-REEL-VIDEO-RENDERER-COW')) return true;
    const cls = el.className;
    if (typeof cls === 'string' && cls.length > 0 && (cls.includes('player') || cls.includes('ytp-') || cls.includes('reel-video'))) {
      const cl = el.classList;
      if (cl) {
        for (let i = 0; i < MR_EXCLUDED_CLASSES.length; i++) if (cl.contains(MR_EXCLUDED_CLASSES[i])) return true;
        if (cl.contains('player-wrapper')) sawPlayerWrapper = true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

// 0 = offloadable, 1 = temporarily not offloadable, 2 = permanently excluded
function classifyOffloadableImage(img) {
  if (!img || img.tagName !== 'IMG' || img.getAttribute?.('data-ytho-offloaded') === '1') return 1;
  const src = img.getAttribute('src');
  if (!src || src.startsWith('data:') || src.startsWith('blob:')) return 1;
  const w = img.naturalWidth || Number(img.getAttribute?.('width')) || 0;
  const h = img.naturalHeight || Number(img.getAttribute?.('height')) || 0;
  if (w > 0 && w <= 24 && h > 0 && h <= 24) return 2;
  if (img.parentElement !== undefined) return dom2IsExcludedImgAncestor(img) ? 2 : 0;
  if (isFn(img.closest) && img.closest(img.__ythoNonPlayer ? 'ytd-masthead' : IMG_EXCLUDE_SELECTOR)) return 2;
  return 0;
}

export function isOffloadableImage(img) { return classifyOffloadableImage(img) === 0; }

function getImgElements(root) {
  if (!root) return [];
  if (isFn(root.querySelectorAll)) return root.querySelectorAll(IMG_SELECTOR);
  return isFn(root.getElementsByTagName) ? root.getElementsByTagName('img') : [];
}

function mrDeleteChildRange(doc, kids, startIdx, endIdx) {
  if (!isFn(doc.createRange) || !kids[startIdx] || !kids[endIdx - 1]) return false;
  try {
    const range = doc.createRange();
    range.setStartBefore(kids[startIdx]);
    range.setEndAfter(kids[endIdx - 1]);
    range.deleteContents();
    return true;
  } catch { return false; }
}

const STYLE_KEYS = new Set(['enabled', 'cssContainment', 'instantWatchPaint', 'disableHeavyTransitions', 'disableRipples', 'reduceBlurFilters', 'disableAmbientMode', 'cleanMenus']);
const CSS_ATTR_FLAGS = [
  ['data-ytho-enabled', 'enabled'], ['data-ytho-contain', 'cssContainment'],
  ['data-ytho-instant', 'instantWatchPaint'], ['data-ytho-notrans', 'disableHeavyTransitions'],
  ['data-ytho-noripples', 'disableRipples'], ['data-ytho-noblur', 'reduceBlurFilters'],
  ['data-ytho-noambient', 'disableAmbientMode'], ['data-ytho-cleanmenus', 'cleanMenus'],
];
const IO_KEYS = new Set(['enabled', 'offloadOffscreenImages', 'imageOffloadMarginPx']);
const CHAT_KEYS = new Set(['enabled', 'pruneLiveChat']);

export function installMemoryReclaimer(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const savedImages = new WeakMap();
  const deferredRestoreQueue = new Set();
  const pendingOffloadQueue = new Set();
  let deferredRestoreTimer = null;
  let pendingOffloadIdleId = null;
  let offloadedWhileTabHidden = false;
  const verifiedNonExcluded = new WeakSet();
  const purgedHiddenPages = new WeakSet();
  let observedImages = new WeakSet();
  let lastAttrMask = -1;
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
  let lastScrollScanChildCount = -1;
  let lastScrollScanHeight = 0;
  const SCROLL_SCAN_COOLDOWN_MS = 20_000;
  let seekPauseUntil = 0;
  const chatEls = { items: null, scroller: null };
  let previewHostObserver = null;

  function resetScrollScanState() {
    lastScrollScanAt = 0;
    lastScrollScanPage = null;
    lastScrollScanChildCount = -1;
    lastScrollScanHeight = 0;
  }
  let observedPreviewHost = null;
  let previewEndTimer = null;
  const initialHref = win.location?.href || '';
  let initialGlobalsReleased = false;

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

  function verifyImageNotExcluded(img) {
    if (verifiedNonExcluded.has(img)) return true;
    const w = img.naturalWidth || Number(img.getAttribute?.('width')) || 0;
    const h = img.naturalHeight || Number(img.getAttribute?.('height')) || 0;
    const excluded = (w > 0 && w <= 24 && h > 0 && h <= 24) || (img.parentElement !== undefined
      ? dom2IsExcludedImgAncestor(img)
      : Boolean(isFn(img.closest) && img.closest(img.__ythoNonPlayer ? 'ytd-masthead' : IMG_EXCLUDE_SELECTOR)));
    if (excluded) {
      io?.unobserve?.(img);
      return false;
    }
    verifiedNonExcluded.add(img);
    return true;
  }

  function offloadImage(img) {
    if (!img || savedImages.has(img) || img.tagName !== 'IMG') return;
    const src = img.getAttribute('src');
    if (!src) return;
    const c0 = src.charCodeAt(0);
    if ((c0 === 100 && src.startsWith('data:')) || (c0 === 98 && src.startsWith('blob:'))) return;
    if (!verifiedNonExcluded.has(img) && !verifyImageNotExcluded(img)) return;
    const srcset = img.getAttribute('srcset');
    savedImages.set(img, srcset ? { src, srcset } : src);
    img.setAttribute('data-ytho-offloaded', '1');
    img.setAttribute('src', TRANSPARENT_1X1_GIF);
    if (srcset) img.removeAttribute('srcset');
    stats.imagesOffloaded += 1;
    stats.currentlyOffloadedImages += 1;
  }

  function restoreImage(img) {
    const saved = savedImages.get(img);
    if (!saved) return;
    if (img.getAttribute('src') === TRANSPARENT_1X1_GIF) {
      if (!img.__ythoAsyncDec) {
        if (!img.decoding || img.decoding === 'auto') img.decoding = 'async';
        img.__ythoAsyncDec = true;
      }
      if (typeof saved === 'string') {
        img.setAttribute('src', saved);
      } else {
        img.setAttribute('src', saved.src);
        if (saved.srcset) img.setAttribute('srcset', saved.srcset);
      }
      stats.imagesRestored += 1;
    }
    savedImages.delete(img);
    img.removeAttribute('data-ytho-offloaded');
    if (stats.currentlyOffloadedImages > 0) stats.currentlyOffloadedImages -= 1;
  }

  function clearPendingOffloads() {
    if (pendingOffloadIdleId !== null) {
      natives.cancelIdleCallback?.call(win, pendingOffloadIdleId);
      pendingOffloadIdleId = null;
    }
    pendingOffloadQueue.clear();
  }

  function flushPendingOffloads() {
    pendingOffloadIdleId = null;
    if (pendingOffloadQueue.size === 0) return;
    if (!config.enabled || !config.offloadOffscreenImages || Date.now() < seekPauseUntil || isDocumentFullscreen(doc)) {
      pendingOffloadQueue.clear();
      return;
    }
    for (const img of pendingOffloadQueue) {
      if (img && img.isConnected !== false) offloadImage(img);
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
    const remaining = seekPauseUntil - Date.now();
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
    if (!img || !savedImages.has(img)) return;
    deferredRestoreQueue.add(img);
    scheduleDeferredRestoreFlush(Math.max(0, seekPauseUntil - Date.now()) + 250);
  }

  function restoreAllOffloaded() {
    clearDeferredRestores();
    clearPendingOffloads();
    if (!isFn(doc.querySelectorAll)) return;
    const imgs = doc.querySelectorAll('img[data-ytho-offloaded="1"]');
    for (let i = 0; i < imgs.length; i++) restoreImage(imgs[i]);
    stats.currentlyOffloadedImages = 0;
  }

  function setupIntersectionObserver() {
    clearDeferredRestores();
    clearPendingOffloads();
    if (io) { io.disconnect(); io = null; }
    observedImages = new WeakSet();
    resetScrollScanState();
    if (!config.enabled || !config.offloadOffscreenImages) { restoreAllOffloaded(); return; }
    if (!isFn(win.IntersectionObserver)) return;
    const hasRic = isFn(natives?.requestIdleCallback);
    io = new win.IntersectionObserver((entries) => {
      const inTransition = Date.now() < seekPauseUntil;
      const fs = isDocumentFullscreen(doc);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const target = entry.target;
        if (entry.isIntersecting) {
          if (pendingOffloadQueue.size > 0) pendingOffloadQueue.delete(target);
          if (inTransition) queueDeferredRestore(target);
          else restoreImage(target);
        } else if (!inTransition && !fs) {
          if (deferredRestoreQueue.size > 0) deferredRestoreQueue.delete(target);
          if (hasRic) {
            if (target && !savedImages.has(target) && (verifiedNonExcluded.has(target) || verifyImageNotExcluded(target))) {
              pendingOffloadQueue.add(target);
            }
          } else {
            offloadImage(target);
          }
        }
      }
      if (hasRic && pendingOffloadQueue.size > 0 && pendingOffloadIdleId === null) {
        pendingOffloadIdleId = natives.requestIdleCallback(flushPendingOffloads, { timeout: 250 });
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
    if (!force && Date.now() < seekPauseUntil) return;
    if (!root || (!isFn(root.getElementsByTagName) && !isFn(root.querySelectorAll))) return;
    const usedTagName = Boolean(!isFn(root?.querySelectorAll) && isFn(root?.getElementsByTagName));
    const imgs = getImgElements(root);
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (!img || observedImages.has(img)) continue;
      if (usedTagName && (isFn(img.hasAttribute) ? !img.hasAttribute('src') : !img.getAttribute?.('src'))) continue;
      if (!img.__ythoImgHinted && !img.complete && (!img.decoding || img.decoding === 'auto') && !img.closest?.(PLAYER_EXCLUDE_SELECTOR)) {
        img.decoding = 'async';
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
    if (!config.enabled || !config.pruneLiveChat || Date.now() < seekPauseUntil) return;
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
        for (let i = 0; i < mutations.length; i++) if (mutations[i]?.addedNodes?.length > 0) { added = true; break; }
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

  function attachPreviewHostObserver() {
    if (!config.enabled || previewHostObserver || !isFn(win.MutationObserver) || !isFn(doc.querySelector)) return;
    const host = doc.querySelector('ytd-video-preview');
    if (!host) return;
    observedPreviewHost = host;
    previewHostObserver = new win.MutationObserver(() => {
      if (!config.enabled || doc.hidden) { previewEndTimer = clearTimer(natives, previewEndTimer, win); return; }
      if (observedPreviewHost?.isConnected === false) {
        previewHostObserver.disconnect();
        previewHostObserver = null;
        observedPreviewHost = null;
        previewEndTimer = clearTimer(natives, previewEndTimer, win);
        return;
      }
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
    if (!config.enabled || Date.now() < seekPauseUntil) return;
    attachPreviewHostObserver();
    if (isFn(doc.getElementById) && !doc.getElementById('inline-preview-player')) return;
    const previews = doc.querySelectorAll('#inline-preview-player video');
    for (let i = 0; i < previews.length; i++) {
      const v = previews[i];
      if (v.paused && !v.getAttribute('src')) continue;
      const container = v.closest?.('#inline-preview-player');
      const host = v.closest?.('ytd-video-preview');
      if (
        doc.hidden || !container || container.hidden || container.isConnected === false ||
        container.getAttribute?.('hidden') !== null || container.style?.display === 'none' ||
        (host && (host.hidden || !host.hasAttribute?.('active')))
      ) stopAndReleaseVideo(v, true);
    }
  }

  function restoreVisibleOffloaded(scanAfter = false, forceReobserve = false) {
    if (!config.enabled || !isFn(doc.querySelectorAll)) return;
    const visiblePages = doc.querySelectorAll('ytd-page-manager > :not([hidden])');
    const shouldOffload = Boolean(config.offloadOffscreenImages);
    for (let i = 0; i < visiblePages.length; i++) {
      purgedHiddenPages.delete(visiblePages[i]);
      if (!shouldOffload) continue;
      const imgs = visiblePages[i].querySelectorAll('img[data-ytho-offloaded="1"]');
      for (let j = 0; j < imgs.length; j++) {
        const img = imgs[j];
        if (!io) { restoreImage(img); continue; }
        if (forceReobserve || !observedImages.has(img)) {
          if (forceReobserve) io.unobserve?.(img);
          observedImages.add(img);
          io.observe(img);
        }
      }
      if (scanAfter) scanImages(visiblePages[i]);
    }
    if (shouldOffload && scanAfter && visiblePages.length === 0) scanImages(doc);
  }

  function splicePolymerContents(el, keepCount, minThreshold) {
    const contents = el?.data?.contents;
    if (!Array.isArray(contents) || contents.length <= minThreshold || !isFn(el.splice)) return 0;
    const removeCount = contents.length - keepCount - (contents[contents.length - 1]?.continuationItemRenderer ? 1 : 0);
    if (removeCount <= 0) return 0;
    try { el.splice('data.contents', keepCount, removeCount); return removeCount; } catch { return 0; }
  }

  function countOffloadedInSubtree(node) {
    if (!node) return 0;
    let n = node.getAttribute?.('data-ytho-offloaded') === '1' ? 1 : 0;
    if (isFn(node.querySelectorAll)) n += node.querySelectorAll('img[data-ytho-offloaded="1"]').length;
    return n;
  }

  function pruneHiddenContainerChildren(container, keepCount, minThreshold) {
    if (!container || !container.children) return 0;
    const kids = container.children;
    if (kids.length <= minThreshold) return 0;
    // Preserve trailing continuationItemRenderer so scrolling reloads if user navigates back
    let endIdx = kids.length;
    while (endIdx > keepCount && kids[endIdx - 1]?.tagName === 'YTD-CONTINUATION-ITEM-RENDERER') {
      endIdx -= 1;
    }
    if (endIdx <= keepCount) return 0;
    const removeCount = endIdx - keepCount;
    let offloadedRemoved = 0;
    for (let k = keepCount; k < endIdx; k++) {
      offloadedRemoved += countOffloadedInSubtree(kids[k]);
    }
    if (offloadedRemoved > 0) {
      stats.currentlyOffloadedImages = Math.max(0, stats.currentlyOffloadedImages - offloadedRemoved);
    }
    if (!mrDeleteChildRange(doc, kids, keepCount, endIdx)) {
      for (let k = endIdx - 1; k >= keepCount; k--) kids[k]?.remove?.();
    }
    return removeCount;
  }

  function queryAllOrOne(root, sel) {
    if (isFn(root.querySelectorAll)) {
      const list = root.querySelectorAll(sel);
      if (list && list.length > 0) return list;
    }
    if (isFn(root.querySelector)) {
      const one = root.querySelector(sel);
      if (one) return [one];
    }
    return [];
  }

  function spliceOrPrune(el, keep, min, getFallback, spliceKeep = keep, spliceMin = min) {
    if (!el || splicePolymerContents(el, spliceKeep, spliceMin) === 0) {
      const fb = getFallback();
      if (fb) pruneHiddenContainerChildren(fb, keep, min);
    }
  }

  function trimTrailingContinuations(kids, minIdx) {
    let endIdx = kids.length;
    while (endIdx > minIdx && kids[endIdx - 1]?.tagName === 'YTD-CONTINUATION-ITEM-RENDERER') endIdx -= 1;
    return endIdx;
  }

  function removeActiveRange(el, kids, startIdx, endIdx) {
    const count = endIdx - startIdx;
    if (count <= 0) return 0;
    let offloadedRemoved = 0;
    for (let k = startIdx; k < endIdx; k++) offloadedRemoved += countOffloadedInSubtree(kids[k]);
    if (offloadedRemoved > 0) stats.currentlyOffloadedImages = Math.max(0, stats.currentlyOffloadedImages - offloadedRemoved);
    if (Array.isArray(el?.data?.contents) && isFn(el.splice) && el.data.contents.length === kids.length) {
      try { el.splice('data.contents', startIdx, count); return count; } catch {}
    }
    if (!mrDeleteChildRange(doc, kids, startIdx, endIdx)) {
      for (let k = endIdx - 1; k >= startIdx; k--) kids[k]?.remove?.();
    }
    return count;
  }

  function pruneActiveContainer(el, container, keepCount, highWater) {
    const kids = container?.children;
    if (!kids || kids.length === 0) return el ? splicePolymerContents(el, keepCount, highWater) : 0;
    const endIdx = trimTrailingContinuations(kids, keepCount);
    if (endIdx <= highWater) return 0;
    const vh = Number(win.innerHeight) || 0;
    if (!(vh > 0 && isFn(kids[0]?.getBoundingClientRect))) return removeActiveRange(el, kids, keepCount, endIdx);

    const margin = Math.max(vh * 2, 1600);
    let removed = 0;
    let tailStart = endIdx;
    while (tailStart > keepCount) {
      const rect = kids[tailStart - 1]?.getBoundingClientRect?.();
      if (!rect || rect.top <= vh + margin) break;
      tailStart -= 1;
    }
    if (tailStart < endIdx) removed += removeActiveRange(el, kids, tailStart, endIdx);

    const curEnd = trimTrailingContinuations(kids, keepCount);
    if (curEnd > highWater) {
      const maxHead = curEnd - keepCount;
      let headCount = 0;
      for (let k = 0; k < maxHead; k++) {
        if (kids[k]?.tagName === 'YTD-CONTINUATION-ITEM-RENDERER') break;
        const rect = kids[k]?.getBoundingClientRect?.();
        if (!rect || rect.bottom >= -margin) break;
        headCount = k + 1;
      }
      if (headCount > 0) {
        const scroller = doc.scrollingElement || doc.documentElement;
        const prevHeight = scroller?.scrollHeight || 0;
        const prevTop = typeof scroller?.scrollTop === 'number' ? scroller.scrollTop : (win.scrollY || 0);
        removed += removeActiveRange(el, kids, 0, headCount);
        if (scroller && prevHeight > 0 && typeof scroller.scrollTop === 'number') {
          const delta = prevHeight - (scroller.scrollHeight || 0);
          if (delta > 0) scroller.scrollTop = Math.max(0, prevTop - delta);
        }
      }
    }
    return removed;
  }

  function pruneShortsReels(page, maxRadius) {
    const shortsEl = page.tagName === 'YTD-SHORTS' ? page : page.querySelector?.('ytd-shorts');
    if (!shortsEl) return 0;
    const inner = shortsEl.querySelector?.('#shorts-inner-container');
    const reels = inner?.children?.length ? Array.from(inner.children)
      : (isFn(shortsEl.querySelectorAll) ? Array.from(shortsEl.querySelectorAll('ytd-reel-video-renderer, ytd-reel-video-renderer-cow')) : []);
    if (reels.length <= maxRadius * 2 + 1) return 0;
    const isActiveReel = (r) => Boolean(r && (r.hasAttribute?.('is-active') || (isFn(r.getAttribute) && r.getAttribute('is-active') !== null)));
    let activeIdx = Number.isInteger(shortsEl.index) && shortsEl.index >= 0 && shortsEl.index < reels.length
      ? shortsEl.index : reels.findIndex(isActiveReel);
    if (activeIdx < 0) activeIdx = 0;
    let removed = 0;
    for (let i = reels.length - 1; i >= 0; i--) {
      if (Math.abs(i - activeIdx) <= maxRadius) continue;
      const reel = reels[i];
      if (!reel || isActiveReel(reel)) continue;
      const off = countOffloadedInSubtree(reel);
      if (off > 0) stats.currentlyOffloadedImages = Math.max(0, stats.currentlyOffloadedImages - off);
      reel.remove?.();
      removed += 1;
    }
    return removed;
  }

  function pruneActivePageDom(page) {
    if (!page || (!isFn(page.querySelector) && !isFn(page.querySelectorAll))) return;
    if (Date.now() < seekPauseUntil || isDocumentFullscreen(doc)) return;
    for (const g of queryAllOrOne(page, 'ytd-rich-grid-renderer')) {
      const gBox = g.querySelector?.('#contents');
      const isRow = Boolean((Array.isArray(g.data?.contents) && g.data.contents[0]?.richGridRow) || gBox?.children?.[0]?.tagName === 'YTD-RICH-GRID-ROW');
      pruneActiveContainer(g, gBox, isRow ? 8 : 24, isRow ? 12 : 36);
    }
    const commentsIsr = page.querySelector?.('ytd-comments ytd-item-section-renderer');
    const commentsBox = commentsIsr?.querySelector?.('#contents') || page.querySelector?.('ytd-comments #contents');
    if (commentsIsr || commentsBox) pruneActiveContainer(commentsIsr, commentsBox, 24, 40);
    const secResults = page.querySelector?.('#secondary ytd-watch-next-secondary-results-renderer');
    const secItem = secResults?.querySelector?.('ytd-item-section-renderer');
    const secBox = secItem?.querySelector?.('#contents') || secResults?.querySelector?.('#items');
    if (secItem || secBox) pruneActiveContainer(secItem, secBox, 20, 32);
    if (page.tagName === 'YTD-SEARCH') {
      for (const s of queryAllOrOne(page, 'ytd-item-section-renderer')) pruneActiveContainer(s, s.querySelector?.('#contents'), 24, 36);
    } else if (page.tagName === 'YTD-SHORTS') pruneShortsReels(page, 5);
  }

  function pruneWatchSections(page, cKeep, cMin, sKeep, sMin) {
    spliceOrPrune(page.querySelector?.('ytd-comments ytd-item-section-renderer'), cKeep, cMin, () => page.querySelector?.('ytd-comments #contents'));
    const secResults = page.querySelector?.('#secondary ytd-watch-next-secondary-results-renderer');
    const secItem = secResults?.querySelector?.('ytd-item-section-renderer');
    spliceOrPrune(secItem, sKeep, sMin, () => secItem?.querySelector?.('#contents') || secResults?.querySelector?.('#items'));
  }

  function pruneStaleWatchOnNavStart() {
    if (!config.enabled || !isFn(doc.querySelector)) return;
    const watchPage = doc.querySelector('ytd-page-manager > ytd-watch-flexy:not([hidden]), ytd-page-manager > ytd-watch-grid:not([hidden])') || doc.querySelector('ytd-watch-flexy:not([hidden]), ytd-watch-grid:not([hidden])');
    if (watchPage) pruneWatchSections(watchPage, 6, 10, 12, 18);
  }

  function pruneHiddenPageDom(page) {
    if (!page || (!isFn(page.querySelector) && !isFn(page.querySelectorAll))) return;
    const tag = page.tagName;
    if (tag === 'YTD-BROWSE' || tag === 'YTD-CHANNEL-PAGE') {
      const grids = queryAllOrOne(page, 'ytd-rich-grid-renderer');
      for (let i = 0; i < grids.length; i++) spliceOrPrune(grids[i], 6, 8, () => grids[i].querySelector?.('#contents'), 6, 8);
      if (grids.length === 0 || tag === 'YTD-CHANNEL-PAGE') {
        for (const el of queryAllOrOne(page, 'ytd-section-list-renderer')) splicePolymerContents(el, 6, 8);
        for (const el of queryAllOrOne(page, 'ytd-item-section-renderer')) splicePolymerContents(el, 6, 8);
      }
    } else if (tag === 'YTD-SEARCH') {
      for (const el of queryAllOrOne(page, 'ytd-section-list-renderer')) splicePolymerContents(el, 6, 8);
      for (const el of queryAllOrOne(page, 'ytd-item-section-renderer')) spliceOrPrune(el, 6, 8, () => el.querySelector?.('#contents'));
    } else if (tag === 'YTD-WATCH-FLEXY' || tag === 'YTD-WATCH-GRID') pruneWatchSections(page, 6, 8, 6, 8);
    else if (tag === 'YTD-SHORTS') pruneShortsReels(page, 1);
  }

  function purgeNow() {
    syncCssAttributes();
    if (config.enabled) {
      const hiddenPages = doc.querySelectorAll('ytd-page-manager > [hidden]');
      for (let i = 0; i < hiddenPages.length; i++) {
        const page = hiddenPages[i];
        if (purgedHiddenPages.has(page)) continue;
        purgedHiddenPages.add(page);
        pruneHiddenPageDom(page);
        if (config.offloadOffscreenImages) {
          const imgs = getImgElements(page);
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
      if (!doc.hidden) {
        restoreVisibleOffloaded(Boolean(config.offloadOffscreenImages));
      }
    }
    if (isLiveChatFrame()) {
      pruneLiveChat();
    } else {
      cleanPreviewPlayers();
    }
  }

  let navStartPruneTimer = null;
  let navFinishPruneTimer = null;
  const pauseReclaim = (ms) => { seekPauseUntil = bumpDeadline(seekPauseUntil, ms); };
  onSharedEvent(doc, 'seeking', () => { pauseReclaim(1500); }, { passive: true, capture: true });
  onSharedEvent(doc, 'seeked', () => { seekPauseUntil = 0; }, { passive: true, capture: true });
  onSharedEvent(win, 'yt-navigate-start', () => {
    if (config.enabled) {
      pauseReclaim(1500);
      navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
      navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
      const sched = isFn(natives?.setTimeout) ? (fn, ms) => natives.setTimeout.call(win, fn, ms) : setTimeout;
      navStartPruneTimer = sched(() => {
        navStartPruneTimer = null;
        pruneStaleWatchOnNavStart();
      }, 0);
    }
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', () => {
    restoreVisibleOffloaded(false);
    if (!config.enabled || !isFn(doc.querySelectorAll)) return;
    navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
    const sched = isFn(natives?.setTimeout) ? (fn, ms) => natives.setTimeout.call(win, fn, ms) : setTimeout;
    navFinishPruneTimer = sched(() => {
      navFinishPruneTimer = null;
      scheduleIdle(natives, () => {
        if (!config.enabled || doc.hidden || isDocumentFullscreen(doc)) return;
        const hiddenBrowse = doc.querySelectorAll('ytd-browse[hidden], ytd-search[hidden], ytd-shorts[hidden], ytd-channel-page[hidden]');
        for (let i = 0; i < hiddenBrowse.length; i++) pruneHiddenPageDom(hiddenBrowse[i]);
      }, 150, 0);
    }, 100);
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
    if (deadline?.didTimeout === true && isFn(deadline.timeRemaining) && deadline.timeRemaining() < 8 && now - lastScrollAt < 250) {
      scrollReclaimDueAt = now + 500;
      if (scrollReclaimTimer === null) scrollReclaimTimer = natives.setTimeout.call(win, onScrollReclaimTimer, 500);
      return;
    }
    const activePage = doc.querySelector?.('ytd-page-manager > :not([hidden])') || doc;
    let shouldScan = lastScrollScanAt === 0;
    let pageHeight = lastScrollScanHeight;
    const childCount = typeof activePage?.childElementCount === 'number' ? activePage.childElementCount : -1;
    if (!shouldScan && now - lastScrollScanAt >= SCROLL_SCAN_COOLDOWN_MS) {
      if (activePage !== lastScrollScanPage) { shouldScan = true; pageHeight = 0; }
      else if (childCount >= 0 && lastScrollScanChildCount >= 0 && childCount !== lastScrollScanChildCount) shouldScan = true;
      else { pageHeight = activePage?.scrollHeight || 0; shouldScan = pageHeight === 0 || pageHeight !== lastScrollScanHeight; }
    }
    if (shouldScan) {
      lastScrollScanAt = now;
      lastScrollScanPage = activePage;
      lastScrollScanChildCount = childCount;
      lastScrollScanHeight = pageHeight;
      scanImages(activePage);
    }
    pruneActivePageDom(activePage);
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
  onSharedEvent(doc, 'visibilitychange', () => {
    const root = doc?.documentElement;
    if (doc.hidden) {
      root?.setAttribute?.('data-ytho-hidden', '1');
      cancelScrollReclaim();
      if (config.enabled && hiddenPurgeTimer === null) {
        hiddenPurgeTimer = natives.setTimeout?.call(win, () => {
          hiddenPurgeTimer = null;
          if (doc.hidden && config.enabled) purgeNow();
        }, 0);
      }
      if (config.enabled && config.offloadOffscreenImages && hiddenVisibleOffloadTimer === null) {
        hiddenVisibleOffloadTimer = natives.setTimeout?.call(win, () => {
          hiddenVisibleOffloadTimer = null;
          if (!doc.hidden || !config.enabled || !config.offloadOffscreenImages) return;
          const visiblePages = doc.querySelectorAll?.('ytd-page-manager > :not([hidden])') || [];
          for (let i = 0; i < visiblePages.length; i++) {
            const imgs = getImgElements(visiblePages[i]);
            for (let j = 0; j < imgs.length; j++) offloadImage(imgs[j]);
            if (imgs.length > 0) offloadedWhileTabHidden = true;
          }
        }, 5_000);
      }
    } else {
      root?.removeAttribute?.('data-ytho-hidden');
      hiddenPurgeTimer = clearTimer(natives, hiddenPurgeTimer, win);
      hiddenVisibleOffloadTimer = clearTimer(natives, hiddenVisibleOffloadTimer, win);
      if (config.enabled && config.offloadOffscreenImages) {
        const needsReobserve = offloadedWhileTabHidden;
        offloadedWhileTabHidden = false;
        restoreVisibleOffloaded(false, needsReobserve);
      }
    }
  }, { passive: true });

  function releaseStaleInitialGlobals() {
    if (!initialGlobalsReleased && config.enabled && initialHref && win.location?.href && win.location.href !== initialHref) {
      initialGlobalsReleased = true;
      try {
        if (win.ytInitialPlayerResponse) win.ytInitialPlayerResponse = null;
      } catch {}
      try {
        if (win.ytInitialData && typeof win.ytInitialData === 'object') {
          const logo = win.ytInitialData.topbar?.desktopTopbarRenderer?.logo;
          win.ytInitialData = logo ? { topbar: { desktopTopbarRenderer: { logo } } } : null;
        }
      } catch {}
    }
    if (isFn(win.performance?.clearResourceTimings) && (win.performance.getEntriesByType?.('resource')?.length || 0) > 150) {
      try { win.performance.clearResourceTimings(); win.performance.clearMarks?.(); win.performance.clearMeasures?.(); } catch {}
    }
  }

  function onNavigate() {
    navStartPruneTimer = clearTimer(natives, navStartPruneTimer, win);
    navFinishPruneTimer = clearTimer(natives, navFinishPruneTimer, win);
    clearDeferredRestores();
    clearPendingOffloads();
    resetScrollScanState();
    releaseStaleInitialGlobals();
    purgeNow();
  }

  syncCssAttributes();
  setupIntersectionObserver();

  function scheduleDeferredInitialWork() {
    natives.setTimeout.call(win, () => { if (isLiveChatFrame()) setupChatObserver(); scheduleScan(); }, 1500);
  }
  if (doc.readyState === 'complete') scheduleDeferredInitialWork();
  else win.addEventListener?.('load', scheduleDeferredInitialWork, { once: true });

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
