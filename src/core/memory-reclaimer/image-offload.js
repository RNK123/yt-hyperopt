import { isFn } from '../dom-helpers.js';
import { mrCreateBatchedRestoreScheduler, mrIsExcludedImage } from './dom-pruner.js';

export function mrCreateImageOffloadManager({ win, doc, config, stats, natives, savedImages, restoredAt, offloadedImages, offloadedIndex, verifiedNonExcluded, getPauseUntil, getLastScrollAt, cancelHiddenOffloadSlices, clearTimer, isDocumentFullscreen, excludeSelector, transparentGif, getImgElements }) {
  const POST_RESTORE_COOLDOWN_MS = 60_000;
  const OFFLOAD_SCROLL_QUIET_MS = 2000;
  const SCAN_CHUNK_SIZE = 32;
  const deferredRestoreQueue = new Set();
  const pendingOffloadQueue = new Set();
  let deferredRestoreTimer = null;
  let pendingOffloadIdleId = null;
  let pendingOffloadDelayTimer = null;
  let scanChunkIdleId = null;
  let observedImages = new WeakSet();
  let io = null;
  let tornDown = false;

  const getSavedImage = (img) => {
    if (!img) return undefined;
    const v = img.__ythoSaved;
    return v !== undefined ? v : savedImages.get(img);
  };
  const setSavedImage = (img, val) => { try { img.__ythoSaved = val; } catch { savedImages.set(img, val); } };
  const deleteSavedImage = (img) => {
    if (img.__ythoSaved !== undefined) { try { img.__ythoSaved = undefined; } catch {} }
    savedImages.delete(img);
  };
  const verifyImageNotExcluded = (img) => {
    if (img.__ythoOk === true || verifiedNonExcluded.has(img)) return true;
    const excluded = mrIsExcludedImage(img, excludeSelector);
    if (excluded) { io?.unobserve?.(img); return false; }
    try { img.__ythoOk = true; } catch { verifiedNonExcluded.add(img); }
    return true;
  };
  const offloadImage = (img) => {
    if (!img || img.__ythoSaved !== undefined || savedImages.has(img) || img.tagName !== 'IMG') return;
    const src = img.getAttribute('src');
    if (!src) return;
    const c0 = src.charCodeAt(0);
    if ((c0 === 100 && src.startsWith('data:')) || (c0 === 98 && src.startsWith('blob:'))) return;
    if (img.__ythoOk !== true && !verifiedNonExcluded.has(img) && !verifyImageNotExcluded(img)) return;
    const srcset = img.getAttribute('srcset');
    setSavedImage(img, srcset ? { src, srcset } : src);
    img.setAttribute('data-ytho-offloaded', '1'); img.setAttribute('src', transparentGif);
    if (srcset) img.removeAttribute('srcset');
    offloadedIndex.track(img); stats.imagesOffloaded += 1;
  };
  const restoreImage = (img) => {
    const saved = getSavedImage(img); if (!saved) return;
    if (img.getAttribute('src') === transparentGif) {
      if (!img.__ythoAsyncDec) { try { if (!img.decoding || img.decoding === 'auto') img.decoding = 'async'; img.__ythoAsyncDec = true; } catch {} }
      if (typeof saved === 'string') img.setAttribute('src', saved);
      else { img.setAttribute('src', saved.src); if (saved.srcset) img.setAttribute('srcset', saved.srcset); }
      stats.imagesRestored += 1; restoredAt.set(img, Date.now());
    }
    deleteSavedImage(img); offloadedIndex.untrack(img); img.removeAttribute('data-ytho-offloaded');
  };
  const clearPendingScan = () => {
    if (scanChunkIdleId !== null) {
      natives.cancelIdleCallback?.call(win, scanChunkIdleId);
      scanChunkIdleId = null;
    }
  };
  const clearPendingOffloads = () => {
    clearPendingScan();
    if (pendingOffloadIdleId !== null) { natives.cancelIdleCallback?.call(win, pendingOffloadIdleId); pendingOffloadIdleId = null; }
    pendingOffloadDelayTimer = clearTimer(natives, pendingOffloadDelayTimer, win); pendingOffloadQueue.clear();
  };
  const flushPendingOffloads = () => {
    pendingOffloadIdleId = null; if (!pendingOffloadQueue.size) return;
    const now = Date.now();
    if (!config.enabled || !config.offloadOffscreenImages || now < getPauseUntil() || isDocumentFullscreen(doc)) { pendingOffloadQueue.clear(); return; }
    const lastScroll = getLastScrollAt();
    if (!doc.hidden && lastScroll > 0 && now - lastScroll < OFFLOAD_SCROLL_QUIET_MS) {
      const waitMs = Math.max(120, OFFLOAD_SCROLL_QUIET_MS - (now - lastScroll));
      if (pendingOffloadDelayTimer === null && isFn(natives?.setTimeout)) pendingOffloadDelayTimer = natives.setTimeout.call(win, () => { pendingOffloadDelayTimer = null; if (pendingOffloadQueue.size) pendingOffloadIdleId = isFn(natives?.requestIdleCallback) ? natives.requestIdleCallback(flushPendingOffloads, { timeout: 800 }) : (flushPendingOffloads(), null); }, waitMs);
      return;
    }
    for (const img of pendingOffloadQueue) {
      if (!img || img.isConnected === false) continue;
      const lastRestored = !doc.hidden ? restoredAt.get(img) : undefined;
      if (lastRestored !== undefined && now - lastRestored < POST_RESTORE_COOLDOWN_MS) continue;
      offloadImage(img);
    }
    pendingOffloadQueue.clear();
  };
  const clearDeferredRestores = () => { deferredRestoreTimer = clearTimer(natives, deferredRestoreTimer, win); deferredRestoreQueue.clear(); };
  const flushDeferredRestores = () => {
    deferredRestoreTimer = null;
    if (!config.enabled || !config.offloadOffscreenImages) { deferredRestoreQueue.clear(); return; }
    const remaining = getPauseUntil() - Date.now();
    if (remaining > 0) { scheduleDeferredRestoreFlush(remaining + 250); return; }
    for (const img of deferredRestoreQueue) if (img && img.isConnected !== false) restoreImage(img);
    deferredRestoreQueue.clear();
  };
  const scheduleDeferredRestoreFlush = (delayMs) => { if (deferredRestoreTimer === null) deferredRestoreTimer = natives.setTimeout.call(win, flushDeferredRestores, Math.max(250, delayMs || 250)); };
  const queueDeferredRestore = (img) => { if (!img || (img.__ythoSaved === undefined && !savedImages.has(img))) return; deferredRestoreQueue.add(img); scheduleDeferredRestoreFlush(Math.max(0, getPauseUntil() - Date.now()) + 250); };
  const { clearPendingRestores, scheduleBatchedRestore, deletePendingRestore } = mrCreateBatchedRestoreScheduler(win, config, savedImages, restoreImage);
  const restoreAllOffloaded = () => {
    clearPendingRestores(); clearDeferredRestores(); clearPendingOffloads(); cancelHiddenOffloadSlices();
    if (offloadedImages.size) { for (const img of offloadedImages) { if (img && img.isConnected !== false) restoreImage(img); else offloadedIndex.untrack(img); } stats.currentlyOffloadedImages = offloadedImages.size; return; }
    if (!isFn(doc.querySelectorAll)) return; const imgs = doc.querySelectorAll('img[data-ytho-offloaded="1"]'); for (let i = 0; i < imgs.length; i++) restoreImage(imgs[i]); stats.currentlyOffloadedImages = offloadedImages.size;
  };
  const setupIntersectionObserver = () => {
    clearPendingRestores(); clearDeferredRestores(); clearPendingOffloads(); cancelHiddenOffloadSlices(); if (io) { io.disconnect(); io = null; }
    observedImages = new WeakSet();
    if (tornDown || !config.enabled || !config.offloadOffscreenImages) { restoreAllOffloaded(); return; }
    if (!isFn(win.IntersectionObserver)) return;
    const hasRic = isFn(natives?.requestIdleCallback);
    io = new win.IntersectionObserver((entries) => {
      if (tornDown) return;
      const pauseUntil = getPauseUntil(); const inTransition = pauseUntil > 0 && Date.now() < pauseUntil; const fs = isDocumentFullscreen(doc);
      for (let i = 0; i < entries.length; i++) { const entry = entries[i], target = entry.target;
        if (entry.isIntersecting) { pendingOffloadQueue.delete(target); if (inTransition) queueDeferredRestore(target); else scheduleBatchedRestore(target); }
        else if (!inTransition && !fs) { deferredRestoreQueue.delete(target); deletePendingRestore(target); if (hasRic) { const lastRestored = !doc.hidden ? restoredAt.get(target) : undefined; if (target && target.__ythoSaved === undefined && !savedImages.has(target) && (lastRestored === undefined || Date.now() - lastRestored >= POST_RESTORE_COOLDOWN_MS)) pendingOffloadQueue.add(target); } else offloadImage(target); }
      }
      if (hasRic && pendingOffloadQueue.size && pendingOffloadIdleId === null && pendingOffloadDelayTimer === null) pendingOffloadIdleId = natives.requestIdleCallback(flushPendingOffloads, { timeout: 800 });
    }, { rootMargin: `${config.imageOffloadMarginPx}px 0px` });
  };
  const observeImage = (img) => { if (tornDown || !config.enabled || !config.offloadOffscreenImages || !img) return; if (!io) setupIntersectionObserver(); if (!io || observedImages.has(img)) return; observedImages.add(img); io.observe(img); };
  const scanImages = (root = doc, force = false, deadline = null, startIndex = 0) => {
    if (tornDown || !config.enabled || !config.offloadOffscreenImages) return; if (!io) setupIntersectionObserver(); if (!io || (!force && Date.now() < getPauseUntil())) return; if (!root || (!isFn(root.getElementsByTagName) && !isFn(root.querySelectorAll))) return;
    const usedTagName = Boolean(isFn(root?.getElementsByTagName)); const imgs = getImgElements(root);
    const hasDeadline = isFn(deadline?.timeRemaining) && isFn(natives?.requestIdleCallback);
    let processed = 0;
    for (let i = startIndex; i < imgs.length; i++) {
      if (hasDeadline && processed > 0 && (processed % SCAN_CHUNK_SIZE) === 0 && deadline.timeRemaining() < 4) {
        clearPendingScan();
        const nextIdx = i;
        scanChunkIdleId = natives.requestIdleCallback((nextDeadline) => {
          scanChunkIdleId = null;
          scanImages(root, false, nextDeadline, nextIdx);
        }, { timeout: 500 });
        return;
      }
      const img = imgs[i]; if (!img || observedImages.has(img)) continue;
      if (usedTagName && (isFn(img.hasAttribute) ? !img.hasAttribute('src') : !img.getAttribute?.('src'))) continue;
      if (!img.__ythoImgHinted && !img.complete && (!img.decoding || img.decoding === 'auto')) {
        if (!mrIsExcludedImage(img, excludeSelector)) img.decoding = 'async';
        img.__ythoImgHinted = true;
      }
      observedImages.add(img); io.observe(img);
      processed += 1;
    }
  };
  const restoreVisibleOffloaded = (scanAfter = false, forceReobserve = false, preVisiblePages = null) => {
    if (tornDown || !config.enabled || (!preVisiblePages && !isFn(doc.querySelectorAll))) return; const visiblePages = preVisiblePages || doc.querySelectorAll('ytd-page-manager > :not([hidden])'); const shouldOffload = Boolean(config.offloadOffscreenImages); if (shouldOffload) offloadedIndex.pruneDisconnected();
    const reobserveImg = (img) => { if (!io) { restoreImage(img); return; } if (forceReobserve || !observedImages.has(img)) { if (forceReobserve) io.unobserve?.(img); observedImages.add(img); io.observe(img); } };
    for (let i = 0; i < visiblePages.length; i++) { const page = visiblePages[i]; if (shouldOffload) { offloadedIndex.forEachOnPage(page, reobserveImg); if (scanAfter) scanImages(page); } }
    if (shouldOffload && scanAfter && visiblePages.length === 0) scanImages(doc);
  };
  const teardown = () => {
    tornDown = true;
    clearPendingRestores(); clearDeferredRestores(); clearPendingOffloads(); cancelHiddenOffloadSlices();
    if (io) { try { io.disconnect(); } catch {} io = null; }
    observedImages = new WeakSet();
  };
  return { offloadImage, restoreImage, clearPendingRestores, clearPendingOffloads, clearDeferredRestores, setupIntersectionObserver, observeImage, scanImages, restoreVisibleOffloaded, teardown };
}
