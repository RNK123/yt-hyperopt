import { PLAYER_EXCLUDE_SELECTOR, isDocumentFullscreen, isFn } from '../dom-helpers.js';

const MR_IMG_SELECTOR = 'img[src]';
export const MR_IMG_EXCLUDE_SELECTOR = `${PLAYER_EXCLUDE_SELECTOR}, ytd-masthead`;
export const MR_ACTIVE_PAGE_SELECTOR = 'ytd-page-manager > :not([hidden])';
export const MR_SHORTS_EXCLUDE_SELECTOR =
  '.reel-video-in-sequence-thumbnail, .reel-video-in-sequence-new, ytd-reel-video-renderer, ytd-reel-video-renderer-cow, ytd-shorts';

const MR_STOP_TAGS = new Set([
  'YTD-RICH-ITEM-RENDERER', 'YT-LOCKUP-VIEW-MODEL', 'YTD-RICH-GRID-ROW', 'YTD-RICH-GRID-RENDERER',
  'YTD-COMMENTS', 'YTD-SHORTS', 'YTD-APP', 'BODY', 'HTML',
]);
const MR_EXCLUDED_CLASSES = ['html5-video-player', 'ytp-tooltip-bg', 'ytp-cued-thumbnail-overlay-image', 'reel-video-in-sequence-new', 'reel-video-in-sequence-thumbnail'];

export function dom2IsExcludedImgAncestor(img) {
  let el = img;
  while (el) {
    if (
      el.id === 'movie_player' ||
      el.id === 'shorts-player' ||
      el.tagName === 'YTD-MASTHEAD' ||
      el.tagName === 'YTD-REEL-VIDEO-RENDERER' ||
      el.tagName === 'YTD-REEL-VIDEO-RENDERER-COW'
    ) return true;
    if (MR_STOP_TAGS.has(el.tagName)) return false;
    const cls = el.className;
    if (typeof cls === 'string' && cls.length > 0 && (cls.includes('player') || cls.includes('ytp-') || cls.includes('reel-video'))) {
      const cl = el.classList;
      if (cl) {
        for (let i = 0; i < MR_EXCLUDED_CLASSES.length; i++) if (cl.contains(MR_EXCLUDED_CLASSES[i])) return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

export function mrIsExcludedImage(img, excludeSelector = MR_IMG_EXCLUDE_SELECTOR) {
  if (!img) return true;
  const w = img.naturalWidth || Number(img.getAttribute?.('width')) || 0;
  const h = img.naturalHeight || Number(img.getAttribute?.('height')) || 0;
  if (w > 0 && w <= 24 && h > 0 && h <= 24) return true;
  if (img.parentElement !== undefined) return dom2IsExcludedImgAncestor(img);
  return Boolean(isFn(img.closest) && img.closest(img.__ythoNonPlayer ? 'ytd-masthead' : excludeSelector));
}

// 0 = offloadable, 1 = temporarily not offloadable, 2 = permanently excluded
function classifyOffloadableImage(img) {
  if (!img || img.tagName !== 'IMG' || img.getAttribute?.('data-ytho-offloaded') === '1') return 1;
  const src = img.getAttribute('src');
  if (!src || src.startsWith('data:') || src.startsWith('blob:')) return 1;
  return mrIsExcludedImage(img) ? 2 : 0;
}

export function isOffloadableImage(img) { return classifyOffloadableImage(img) === 0; }

export function mrGetImgElements(root) {
  if (!root) return [];
  if (isFn(root.getElementsByTagName)) return root.getElementsByTagName('img');
  return isFn(root.querySelectorAll) ? root.querySelectorAll(MR_IMG_SELECTOR) : [];
}

export function mrGetPageManagerPartitions(doc) {
  const pm = isFn(doc.getElementsByTagName)
    ? doc.getElementsByTagName('ytd-page-manager')?.[0]
    : doc.querySelector?.('ytd-page-manager');
  const kids = pm?.children;
  if (kids && typeof kids.length === 'number') {
    const hiddenPages = [];
    const visiblePages = [];
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (!child) continue;
      const isHidden = Boolean(child.hidden || (isFn(child.hasAttribute) && child.hasAttribute('hidden')));
      if (isHidden) hiddenPages.push(child);
      else visiblePages.push(child);
    }
    return { hiddenPages, visiblePages };
  }
  if (!isFn(doc.querySelectorAll)) return { hiddenPages: [], visiblePages: [] };
  return {
    hiddenPages: doc.querySelectorAll('ytd-page-manager > [hidden]'),
    visiblePages: doc.querySelectorAll(MR_ACTIVE_PAGE_SELECTOR),
  };
}

export function mrDeleteChildRange(doc, kids, startIdx, endIdx) {
  if (!isFn(doc?.createRange) || !kids[startIdx] || !kids[endIdx - 1]) return false;
  try {
    const range = doc.createRange();
    range.setStartBefore(kids[startIdx]);
    range.setEndAfter(kids[endIdx - 1]);
    range.deleteContents();
    return true;
  } catch {
    return false;
  }
}

function mrSplicePolymerContents(el, keepCount, minThreshold, offloadedIndex = null) {
  const contents = el?.data?.contents;
  if (!Array.isArray(contents) || contents.length <= minThreshold || !isFn(el.splice)) return 0;
  const removeCount = contents.length - keepCount - (contents[contents.length - 1]?.continuationItemRenderer ? 1 : 0);
  if (removeCount <= 0) return 0;
  try {
    el.splice('data.contents', keepCount, removeCount);
    if (offloadedIndex) offloadedIndex.pruneDisconnected();
    return removeCount;
  } catch {
    return 0;
  }
}

function mrCountOffloadedInSubtree(node) {
  if (!node) return 0;
  let n = node.getAttribute?.('data-ytho-offloaded') === '1' ? 1 : 0;
  if (isFn(node.querySelectorAll)) n += node.querySelectorAll('img[data-ytho-offloaded="1"]').length;
  return n;
}

function mrTrimTrailingContinuations(kids, minIdx) {
  let endIdx = kids.length;
  while (endIdx > minIdx && kids[endIdx - 1]?.tagName === 'YTD-CONTINUATION-ITEM-RENDERER') endIdx -= 1;
  return endIdx;
}

function mrPruneHiddenContainerChildren(doc, stats, container, keepCount, minThreshold, offloadedIndex = null) {
  if (!container || !container.children) return 0;
  const kids = container.children;
  if (kids.length <= minThreshold) return 0;
  // Preserve trailing continuationItemRenderer so scrolling reloads losslessly if user navigates back
  const endIdx = mrTrimTrailingContinuations(kids, keepCount);
  if (endIdx <= keepCount) return 0;
  const removeCount = endIdx - keepCount;
  if (!offloadedIndex && stats.currentlyOffloadedImages > 0) {
    let offloadedRemoved = 0;
    for (let k = keepCount; k < endIdx; k++) {
      offloadedRemoved += mrCountOffloadedInSubtree(kids[k]);
      if (offloadedRemoved >= stats.currentlyOffloadedImages) {
        offloadedRemoved = stats.currentlyOffloadedImages;
        break;
      }
    }
    if (offloadedRemoved > 0) {
      stats.currentlyOffloadedImages = Math.max(0, stats.currentlyOffloadedImages - offloadedRemoved);
    }
  }
  if (!mrDeleteChildRange(doc, kids, keepCount, endIdx)) {
    for (let k = endIdx - 1; k >= keepCount; k--) kids[k]?.remove?.();
  }
  if (offloadedIndex) offloadedIndex.pruneDisconnected();
  return removeCount;
}

function mrQueryAllOrOne(root, sel) {
  if (isFn(root?.querySelectorAll)) {
    const list = root.querySelectorAll(sel);
    return list || [];
  }
  if (isFn(root?.querySelector)) {
    const one = root.querySelector(sel);
    if (one) return [one];
  }
  return [];
}

function mrSpliceOrPrune(doc, stats, el, keep, min, getFallback, spliceKeep = keep, spliceMin = min, offloadedIndex = null) {
  if (!el || mrSplicePolymerContents(el, spliceKeep, spliceMin, offloadedIndex) === 0) {
    const fb = getFallback();
    if (fb) mrPruneHiddenContainerChildren(doc, stats, fb, keep, min, offloadedIndex);
  }
}

function mrRemoveActiveRange(doc, stats, el, kids, startIdx, endIdx, offloadedIndex = null) {
  const count = endIdx - startIdx;
  if (count <= 0) return 0;
  // Active Polymer-managed containers must only be mutated via Polymer's splice()
  // so template stampers, scroll anchoring, and continuation sentinels stay intact.
  if (!Array.isArray(el?.data?.contents) || !isFn(el.splice) || el.data.contents.length !== kids.length) {
    return 0;
  }
  let offloadedRemoved = 0;
  if (!offloadedIndex) {
    for (let k = startIdx; k < endIdx; k++) offloadedRemoved += mrCountOffloadedInSubtree(kids[k]);
  }
  try {
    el.splice('data.contents', startIdx, count);
    if (offloadedIndex) {
      offloadedIndex.pruneDisconnected();
    } else if (offloadedRemoved > 0) {
      stats.currentlyOffloadedImages = Math.max(0, stats.currentlyOffloadedImages - offloadedRemoved);
    }
    return count;
  } catch {
    return 0;
  }
}

function mrHasInitializedRect(rect) {
  if (!rect) return false;
  if (typeof rect.height === 'number') return rect.height > 0;
  if (typeof rect.bottom === 'number' && typeof rect.top === 'number') return rect.bottom > rect.top;
  return true;
}

function mrMeasureActiveContainerPrune(win, doc, el, container, keepCount, highWater, opts = null) {
  const scrollQuietMs = opts?.scrollQuietMs > 0 ? opts.scrollQuietMs : 2000;
  if (opts?.lastScrollAt > 0 && Date.now() - opts.lastScrollAt < scrollQuietMs) return null;
  const kids = container?.children;
  if (!kids || kids.length === 0) return null;
  if (!Array.isArray(el?.data?.contents) || !isFn(el.splice) || el.data.contents.length !== kids.length) return null;
  const endIdx = mrTrimTrailingContinuations(kids, keepCount);
  if (endIdx <= highWater) return null;
  const vh = Number(opts?.vh) || Number(win?.innerHeight) || 0;
  if (!(vh > 0 && isFn(kids[0]?.getBoundingClientRect))) return null;

  const budget = opts?.budget || null;
  let probes = 0;
  const maxProbes = opts?.maxProbes > 0 ? opts.maxProbes : 8;
  const readRect = (node) => {
    if (probes >= maxProbes || (budget && budget.remaining <= 0)) return undefined;
    probes += 1;
    if (budget) budget.remaining -= 1;
    return node?.getBoundingClientRect?.();
  };

  const scrollY = opts?.scrollY !== undefined
    ? opts.scrollY
    : (Number(win?.scrollY) || Number(doc?.documentElement?.scrollTop) || Number(doc?.body?.scrollTop) || 0);
  // When scrolled down (scrollY > 120), only prune tail items strictly far below the viewport
  // (rect.top > vh * 2.5) so removing tail items NEVER shifts scrollY upward.
  const cutoffTop =
    scrollY > 120
      ? Math.max(Math.round(vh * 2.5), 2200)
      : vh + Math.max(Math.round(vh * 1.5), 1400);

  const lastRect = readRect(kids[endIdx - 1]);
  if (!mrHasInitializedRect(lastRect) || lastRect.top <= cutoffTop) return null;

  // Fast-path: estimate the cutoff index from container top & last item height to avoid O(log N) layout reads.
  let lo = keepCount;
  let hi = endIdx - 1;
  const span = hi - lo;
  if (span > 4) {
    const startRect = readRect(kids[lo]);
    if (mrHasInitializedRect(startRect)) {
      if (startRect.top > cutoffTop) {
        return { el, kids, startIdx: lo, endIdx };
      }
      const totalHeight = lastRect.top - startRect.top;
      if (totalHeight > 0) {
        const est = Math.min(hi, Math.max(lo, lo + Math.floor(((cutoffTop - startRect.top) / totalHeight) * span)));
        const estRect = readRect(kids[est]);
        if (mrHasInitializedRect(estRect)) {
          if (estRect.top > cutoffTop) {
            hi = est;
            if (est > lo) {
              const prevRect = readRect(kids[est - 1]);
              if (mrHasInitializedRect(prevRect) && prevRect.top <= cutoffTop) {
                return { el, kids, startIdx: est, endIdx };
              }
              hi = est - 1;
            }
          } else {
            lo = est + 1;
            if (lo <= hi) {
              const nextRect = readRect(kids[lo]);
              if (mrHasInitializedRect(nextRect) && nextRect.top > cutoffTop) {
                return { el, kids, startIdx: lo, endIdx };
              }
              lo += 1;
            }
          }
        }
      }
    }
  }
  while (lo < hi) {
    if (probes >= maxProbes || (budget && budget.remaining <= 0)) return null;
    const mid = (lo + hi) >>> 1;
    const rect = readRect(kids[mid]);
    if (rect === undefined) return null;
    if (mrHasInitializedRect(rect) && rect.top > cutoffTop) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  const tailStart = lo;
  return tailStart < endIdx ? { el, kids, startIdx: tailStart, endIdx } : null;
}

export function mrPruneActiveContainer(win, doc, stats, el, container, keepCount, highWater, opts = null, offloadedIndex = null) {
  const plan = mrMeasureActiveContainerPrune(win, doc, el, container, keepCount, highWater, opts);
  if (!plan) return 0;
  return mrRemoveActiveRange(doc, stats, plan.el, plan.kids, plan.startIdx, plan.endIdx, offloadedIndex);
}

export function mrPruneActivePageDom(win, doc, stats, page, seekPauseUntil, allowFeedTrim = true, lastScrollAt = 0, offloadedIndex = null) {
  if (!page || page.tagName === 'YTD-SHORTS' || (!isFn(page.querySelector) && !isFn(page.querySelectorAll))) return;
  if (Date.now() < seekPauseUntil || isDocumentFullscreen(doc)) return;
  // On live /watch pages, never remove comments or #secondary suggestions — rely on
  // lossless offscreen image offloading, CSS content-visibility, and hidden engagement panel pruning.
  if (page.tagName === 'YTD-WATCH-FLEXY' || page.tagName === 'YTD-WATCH-GRID') {
    mrPruneHiddenEngagementPanels(doc, stats, page, offloadedIndex);
    return;
  }
  if (!allowFeedTrim) return;
  if (lastScrollAt > 0 && Date.now() - lastScrollAt < 2000) return;

  // Read phase: measure viewport once and compute all splice ranges before mutating the DOM.
  const vh = Number(win?.innerHeight) || 0;
  const scrollY = Number(win?.scrollY) || Number(doc?.documentElement?.scrollTop) || Number(doc?.body?.scrollTop) || 0;
  const opts = { lastScrollAt, scrollQuietMs: 2000, maxProbes: 8, budget: { remaining: 16 }, vh, scrollY };
  const plans = [];

  for (const g of mrQueryAllOrOne(page, 'ytd-rich-grid-renderer')) {
    const gBox = g.querySelector?.('#contents');
    const isRow = Boolean(
      (Array.isArray(g.data?.contents) && g.data.contents[0]?.richGridRow) ||
      gBox?.children?.[0]?.tagName === 'YTD-RICH-GRID-ROW'
    );
    const plan = mrMeasureActiveContainerPrune(win, doc, g, gBox, isRow ? 6 : 20, isRow ? 10 : 32, opts);
    if (plan) plans.push(plan);
    if (opts.budget.remaining <= 0) break;
  }
  if (opts.budget.remaining > 0 && page.tagName === 'YTD-SEARCH') {
    for (const s of mrQueryAllOrOne(page, 'ytd-item-section-renderer')) {
      const plan = mrMeasureActiveContainerPrune(win, doc, s, s.querySelector?.('#contents'), 20, 32, opts);
      if (plan) plans.push(plan);
      if (opts.budget.remaining <= 0) break;
    }
  }

  // Write phase: apply all splices in a single batch without interleaved layout reads.
  if (plans.length === 0) return;
  for (let i = 0; i < plans.length; i++) {
    const p = plans[i];
    mrRemoveActiveRange(doc, stats, p.el, p.kids, p.startIdx, p.endIdx, null);
  }
  if (offloadedIndex) offloadedIndex.pruneDisconnected();
}

export function mrPruneWatchSections(_doc, _stats, page, cKeep, cMin, sKeep, sMin, opts, offloadedIndex = null) {
  // YouTube reuses the single <ytd-watch-flexy> element across SPA navigations:
  // only trim via Polymer's splice() so DOM children never desync from Polymer's stamper.
  // Skip splicing the comments section when the caller marks a same-video navigation.
  if (opts?.allowComments !== false) {
    mrSplicePolymerContents(page.querySelector?.('ytd-comments ytd-item-section-renderer'), cKeep, cMin, null);
  }
  const secResults = page.querySelector?.('#secondary ytd-watch-next-secondary-results-renderer');
  const secItem = secResults?.querySelector?.('ytd-item-section-renderer');
  mrSplicePolymerContents(secItem, sKeep, sMin, offloadedIndex);
}

export function mrPruneHiddenEngagementPanels(doc, stats, page, offloadedIndex = null) {
  if (!page || !isFn(page.querySelectorAll)) return;
  const hiddenPanels = page.querySelectorAll(
    'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]'
  );
  for (let i = 0; i < hiddenPanels.length; i++) {
    const panel = hiddenPanels[i];
    if (!panel || !isFn(panel.querySelector)) continue;
    const isr = panel.querySelector('ytd-item-section-renderer');
    if (isr) {
      mrSpliceOrPrune(doc, stats, isr, 2, 4, () => isr.querySelector?.('#contents'), 2, 4, null);
    }
    const transcriptSegments = panel.querySelector('ytd-transcript-segment-list-renderer #segments-container');
    if (transcriptSegments) {
      mrPruneHiddenContainerChildren(doc, stats, transcriptSegments, 2, 4, null);
    }
  }
  if (offloadedIndex && hiddenPanels.length > 0) offloadedIndex.pruneDisconnected();
}

export function mrPruneHiddenPageDom(doc, stats, page, offloadedIndex = null) {
  if (!page || (!isFn(page.querySelector) && !isFn(page.querySelectorAll))) return;
  const tag = page.tagName;
  if (tag === 'YTD-BROWSE' || tag === 'YTD-CHANNEL-PAGE') {
    const grids = mrQueryAllOrOne(page, 'ytd-rich-grid-renderer');
    for (let i = 0; i < grids.length; i++) {
      mrSpliceOrPrune(doc, stats, grids[i], 2, 4, () => grids[i].querySelector?.('#contents'), 2, 4, null);
    }
    if (grids.length === 0 || tag === 'YTD-CHANNEL-PAGE') {
      for (const el of mrQueryAllOrOne(page, 'ytd-section-list-renderer')) mrSplicePolymerContents(el, 2, 4, null);
      for (const el of mrQueryAllOrOne(page, 'ytd-item-section-renderer')) mrSplicePolymerContents(el, 2, 4, null);
    }
    if (offloadedIndex) offloadedIndex.pruneDisconnected();
  } else if (tag === 'YTD-SEARCH') {
    for (const el of mrQueryAllOrOne(page, 'ytd-section-list-renderer')) mrSplicePolymerContents(el, 2, 4, null);
    for (const el of mrQueryAllOrOne(page, 'ytd-item-section-renderer')) {
      mrSpliceOrPrune(doc, stats, el, 2, 4, () => el.querySelector?.('#contents'), 2, 4, null);
    }
    if (offloadedIndex) offloadedIndex.pruneDisconnected();
  } else if (tag === 'YTD-WATCH-FLEXY' || tag === 'YTD-WATCH-GRID') {
    mrPruneWatchSections(doc, stats, page, 2, 4, 2, 4, null, null);
    mrPruneHiddenEngagementPanels(doc, stats, page, offloadedIndex);
  }
}

export function mrReleaseInitialGlobals(win) {
  let released = false;
  try {
    if (win.ytInitialPlayerResponse) {
      win.ytInitialPlayerResponse = null;
      released = true;
    }
  } catch {}
  try {
    if (win.ytInitialData && typeof win.ytInitialData === 'object') {
      const hasHeavyPayload =
        win.ytInitialData.contents !== undefined ||
        win.ytInitialData.onResponseReceivedActions !== undefined ||
        win.ytInitialData.engagementPanels !== undefined ||
        win.ytInitialData.playerOverlays !== undefined;
      if (hasHeavyPayload) {
        const logo = win.ytInitialData.topbar?.desktopTopbarRenderer?.logo;
        win.ytInitialData = logo ? { topbar: { desktopTopbarRenderer: { logo } } } : null;
        released = true;
      }
    }
  } catch {}
  return released;
}

export function mrCanReleaseHydratedInitialGlobals(win, doc) {
  if (!win || !doc || doc.readyState !== 'complete') return false;
  if (!win.ytInitialPlayerResponse && !win.ytInitialData) return false;
  if (!isFn(doc.querySelector)) return false;
  const p = win.location?.pathname || '';
  if (p === '/watch' || p.startsWith('/live')) {
    const v = doc.querySelector('#movie_player video');
    const meta = doc.querySelector('ytd-watch-metadata, ytd-watch-flexy:not([hidden])');
    return Boolean((v && v.readyState >= 2) || meta);
  }
  if (p.startsWith('/shorts')) {
    const sv = doc.querySelector('#shorts-player video');
    return Boolean(sv && sv.readyState >= 2);
  }
  const activeRoot = doc.querySelector('ytd-browse:not([hidden]), ytd-search:not([hidden]), ytd-page-manager > :not([hidden])');
  return Boolean(activeRoot);
}

const MR_IO_RESTORE_BATCH_SIZE = 16;

export function mrCreateBatchedRestoreScheduler(win, config, savedImages, restoreImage) {
  const queue = new Set();
  let rafId = null;
  function clear() {
    if (rafId !== null && isFn(win?.cancelAnimationFrame)) {
      try { win.cancelAnimationFrame(rafId); } catch {}
    }
    rafId = null;
    queue.clear();
  }
  function flush() {
    rafId = null;
    if (!config.enabled || !config.offloadOffscreenImages) {
      queue.clear();
      return;
    }
    let processed = 0;
    for (const img of queue) {
      queue.delete(img);
      if (!img || img.isConnected === false) continue;
      restoreImage(img);
      processed += 1;
      if (processed >= MR_IO_RESTORE_BATCH_SIZE) break;
    }
    if (queue.size > 0 && isFn(win?.requestAnimationFrame)) {
      rafId = win.requestAnimationFrame(flush);
    }
  }
  function schedule(img) {
    if (!img || (img.__ythoSaved === undefined && !savedImages.has(img))) return;
    if (!isFn(win?.requestAnimationFrame)) {
      restoreImage(img);
      return;
    }
    queue.add(img);
    if (rafId === null) rafId = win.requestAnimationFrame(flush);
  }
  function remove(img) {
    if (queue.size > 0) queue.delete(img);
  }
  return { clearPendingRestores: clear, scheduleBatchedRestore: schedule, deletePendingRestore: remove };
}

export function mrCreateOffloadedImageIndex(offloadedImages, stats = null) {
  const byPage = new WeakMap();
  const imgToPage = new WeakMap();
  const syncStat = () => { if (stats) stats.currentlyOffloadedImages = offloadedImages.size; };

  function track(img) {
    offloadedImages.add(img);
    syncStat();
    const ownerPage = isFn(img?.closest) ? img.closest('ytd-page-manager > *') : null;
    if (!ownerPage) return;
    let pageSet = byPage.get(ownerPage);
    if (!pageSet) {
      pageSet = new Set();
      byPage.set(ownerPage, pageSet);
    }
    pageSet.add(img);
    imgToPage.set(img, ownerPage);
  }

  function untrack(img) {
    offloadedImages.delete(img);
    syncStat();
    const ownerPage = imgToPage.get(img);
    if (!ownerPage) return;
    const pageSet = byPage.get(ownerPage);
    if (pageSet) pageSet.delete(img);
    imgToPage.delete(img);
  }

  function pruneDisconnected() {
    if (offloadedImages.size === 0) {
      syncStat();
      return;
    }
    for (const img of offloadedImages) {
      if (!img || img.isConnected === false) untrack(img);
    }
    syncStat();
  }

  function forEachOnPage(page, cb) {
    if (offloadedImages.size === 0) return;
    const pageSet = byPage.get(page);
    if (pageSet && pageSet.size > 0) {
      for (const img of pageSet) {
        if (!img || img.isConnected === false || !offloadedImages.has(img)) {
          pageSet.delete(img);
          continue;
        }
        cb(img);
      }
      return;
    }
    if (pageSet) return;
    const canCheckContains = isFn(page?.contains);
    for (const img of offloadedImages) {
      if (imgToPage.has(img)) continue;
      if (canCheckContains && !page.contains(img)) continue;
      cb(img);
    }
  }

  return { track, untrack, pruneDisconnected, forEachOnPage };
}

export function mrCleanPreviewPlayers(doc, config, stopAndReleaseVideo) {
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

export function mrGetHiddenPages(doc, pageManager) {
  if (pageManager && isFn(pageManager.querySelectorAll)) {
    return pageManager.querySelectorAll(
      ':scope > ytd-browse[hidden], :scope > ytd-search[hidden], :scope > ytd-channel-page[hidden], :scope > ytd-watch-flexy[hidden], :scope > ytd-watch-grid[hidden]'
    );
  }
  return doc.querySelectorAll(
    'ytd-browse[hidden], ytd-search[hidden], ytd-channel-page[hidden], ytd-watch-flexy[hidden], ytd-watch-grid[hidden]'
  );
}
