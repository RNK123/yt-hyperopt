import { isDocumentFullscreen, isFn } from '../dom-helpers.js';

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

export function mrSplicePolymerContents(el, keepCount, minThreshold) {
  const contents = el?.data?.contents;
  if (!Array.isArray(contents) || contents.length <= minThreshold || !isFn(el.splice)) return 0;
  const removeCount = contents.length - keepCount - (contents[contents.length - 1]?.continuationItemRenderer ? 1 : 0);
  if (removeCount <= 0) return 0;
  try {
    el.splice('data.contents', keepCount, removeCount);
    return removeCount;
  } catch {
    return 0;
  }
}

export function mrCountOffloadedInSubtree(node) {
  if (!node) return 0;
  let n = node.getAttribute?.('data-ytho-offloaded') === '1' ? 1 : 0;
  if (isFn(node.querySelectorAll)) n += node.querySelectorAll('img[data-ytho-offloaded="1"]').length;
  return n;
}

export function mrTrimTrailingContinuations(kids, minIdx) {
  let endIdx = kids.length;
  while (endIdx > minIdx && kids[endIdx - 1]?.tagName === 'YTD-CONTINUATION-ITEM-RENDERER') endIdx -= 1;
  return endIdx;
}

export function mrPruneHiddenContainerChildren(doc, stats, container, keepCount, minThreshold) {
  if (!container || !container.children) return 0;
  const kids = container.children;
  if (kids.length <= minThreshold) return 0;
  // Preserve trailing continuationItemRenderer so scrolling reloads losslessly if user navigates back
  const endIdx = mrTrimTrailingContinuations(kids, keepCount);
  if (endIdx <= keepCount) return 0;
  const removeCount = endIdx - keepCount;
  let offloadedRemoved = 0;
  for (let k = keepCount; k < endIdx; k++) {
    offloadedRemoved += mrCountOffloadedInSubtree(kids[k]);
  }
  if (offloadedRemoved > 0) {
    stats.currentlyOffloadedImages = Math.max(0, stats.currentlyOffloadedImages - offloadedRemoved);
  }
  if (!mrDeleteChildRange(doc, kids, keepCount, endIdx)) {
    for (let k = endIdx - 1; k >= keepCount; k--) kids[k]?.remove?.();
  }
  return removeCount;
}

export function mrQueryAllOrOne(root, sel) {
  if (isFn(root?.querySelectorAll)) {
    const list = root.querySelectorAll(sel);
    if (list && list.length > 0) return list;
  }
  if (isFn(root?.querySelector)) {
    const one = root.querySelector(sel);
    if (one) return [one];
  }
  return [];
}

export function mrSpliceOrPrune(doc, stats, el, keep, min, getFallback, spliceKeep = keep, spliceMin = min) {
  if (!el || mrSplicePolymerContents(el, spliceKeep, spliceMin) === 0) {
    const fb = getFallback();
    if (fb) mrPruneHiddenContainerChildren(doc, stats, fb, keep, min);
  }
}

export function mrRemoveActiveRange(doc, stats, el, kids, startIdx, endIdx) {
  const count = endIdx - startIdx;
  if (count <= 0) return 0;
  let offloadedRemoved = 0;
  for (let k = startIdx; k < endIdx; k++) offloadedRemoved += mrCountOffloadedInSubtree(kids[k]);
  if (offloadedRemoved > 0) {
    stats.currentlyOffloadedImages = Math.max(0, stats.currentlyOffloadedImages - offloadedRemoved);
  }
  if (Array.isArray(el?.data?.contents) && isFn(el.splice) && el.data.contents.length === kids.length) {
    try {
      el.splice('data.contents', startIdx, count);
      return count;
    } catch {}
  }
  if (!mrDeleteChildRange(doc, kids, startIdx, endIdx)) {
    for (let k = endIdx - 1; k >= startIdx; k--) kids[k]?.remove?.();
  }
  return count;
}

export function mrPruneActiveContainer(win, doc, stats, el, container, keepCount, highWater) {
  const kids = container?.children;
  if (!kids || kids.length === 0) return el ? mrSplicePolymerContents(el, keepCount, highWater) : 0;
  const endIdx = mrTrimTrailingContinuations(kids, keepCount);
  if (endIdx <= highWater) return 0;
  const vh = Number(win?.innerHeight) || 0;
  if (!(vh > 0 && isFn(kids[0]?.getBoundingClientRect))) return mrRemoveActiveRange(doc, stats, el, kids, keepCount, endIdx);

  const margin = Math.max(Math.round(vh * 1.25), 900);
  let removed = 0;
  let tailStart = endIdx;
  while (tailStart > keepCount) {
    const rect = kids[tailStart - 1]?.getBoundingClientRect?.();
    if (!rect || rect.top <= vh + margin) break;
    tailStart -= 1;
  }
  if (tailStart < endIdx) removed += mrRemoveActiveRange(doc, stats, el, kids, tailStart, endIdx);

  const curEnd = mrTrimTrailingContinuations(kids, keepCount);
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
      const prevTop = typeof scroller?.scrollTop === 'number' ? scroller.scrollTop : (win?.scrollY || 0);
      removed += mrRemoveActiveRange(doc, stats, el, kids, 0, headCount);
      if (scroller && prevHeight > 0 && typeof scroller.scrollTop === 'number') {
        const delta = prevHeight - (scroller.scrollHeight || 0);
        if (delta > 0) scroller.scrollTop = Math.max(0, prevTop - delta);
      }
    }
  }
  return removed;
}

export function mrPruneActivePageDom(win, doc, stats, page, seekPauseUntil) {
  if (!page || page.tagName === 'YTD-SHORTS' || (!isFn(page.querySelector) && !isFn(page.querySelectorAll))) return;
  if (Date.now() < seekPauseUntil || isDocumentFullscreen(doc)) return;
  for (const g of mrQueryAllOrOne(page, 'ytd-rich-grid-renderer')) {
    const gBox = g.querySelector?.('#contents');
    const isRow = Boolean(
      (Array.isArray(g.data?.contents) && g.data.contents[0]?.richGridRow) ||
      gBox?.children?.[0]?.tagName === 'YTD-RICH-GRID-ROW'
    );
    mrPruneActiveContainer(win, doc, stats, g, gBox, isRow ? 4 : 12, isRow ? 6 : 18);
  }
  const commentsIsr = page.querySelector?.('ytd-comments ytd-item-section-renderer');
  const commentsBox = commentsIsr?.querySelector?.('#contents') || page.querySelector?.('ytd-comments #contents');
  if (commentsIsr || commentsBox) mrPruneActiveContainer(win, doc, stats, commentsIsr, commentsBox, 12, 20);
  const secResults = page.querySelector?.('#secondary ytd-watch-next-secondary-results-renderer');
  const secItem = secResults?.querySelector?.('ytd-item-section-renderer');
  const secBox = secItem?.querySelector?.('#contents') || secResults?.querySelector?.('#items');
  if (secItem || secBox) mrPruneActiveContainer(win, doc, stats, secItem, secBox, 12, 18);
  if (page.tagName === 'YTD-WATCH-FLEXY' || page.tagName === 'YTD-WATCH-GRID') {
    mrPruneHiddenEngagementPanels(doc, stats, page);
  }
  if (page.tagName === 'YTD-SEARCH') {
    for (const s of mrQueryAllOrOne(page, 'ytd-item-section-renderer')) {
      mrPruneActiveContainer(win, doc, stats, s, s.querySelector?.('#contents'), 12, 18);
    }
  }
}

export function mrPruneWatchSections(doc, stats, page, cKeep, cMin, sKeep, sMin) {
  mrSpliceOrPrune(
    doc,
    stats,
    page.querySelector?.('ytd-comments ytd-item-section-renderer'),
    cKeep,
    cMin,
    () => page.querySelector?.('ytd-comments #contents')
  );
  const secResults = page.querySelector?.('#secondary ytd-watch-next-secondary-results-renderer');
  const secItem = secResults?.querySelector?.('ytd-item-section-renderer');
  mrSpliceOrPrune(
    doc,
    stats,
    secItem,
    sKeep,
    sMin,
    () => secItem?.querySelector?.('#contents') || secResults?.querySelector?.('#items')
  );
}

export function mrPruneHiddenEngagementPanels(doc, stats, page) {
  if (!page || !isFn(page.querySelectorAll)) return;
  const hiddenPanels = page.querySelectorAll(
    'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]'
  );
  for (let i = 0; i < hiddenPanels.length; i++) {
    const panel = hiddenPanels[i];
    if (!panel || !isFn(panel.querySelector)) continue;
    const isr = panel.querySelector('ytd-item-section-renderer');
    if (isr) {
      mrSpliceOrPrune(doc, stats, isr, 2, 4, () => isr.querySelector?.('#contents'));
    }
    const transcriptSegments = panel.querySelector('ytd-transcript-segment-list-renderer #segments-container');
    if (transcriptSegments) {
      mrPruneHiddenContainerChildren(doc, stats, transcriptSegments, 2, 4);
    }
  }
}

export function mrPruneHiddenPageDom(doc, stats, page) {
  if (!page || (!isFn(page.querySelector) && !isFn(page.querySelectorAll))) return;
  const tag = page.tagName;
  if (tag === 'YTD-BROWSE' || tag === 'YTD-CHANNEL-PAGE') {
    const grids = mrQueryAllOrOne(page, 'ytd-rich-grid-renderer');
    for (let i = 0; i < grids.length; i++) {
      mrSpliceOrPrune(doc, stats, grids[i], 2, 4, () => grids[i].querySelector?.('#contents'), 2, 4);
    }
    if (grids.length === 0 || tag === 'YTD-CHANNEL-PAGE') {
      for (const el of mrQueryAllOrOne(page, 'ytd-section-list-renderer')) mrSplicePolymerContents(el, 2, 4);
      for (const el of mrQueryAllOrOne(page, 'ytd-item-section-renderer')) mrSplicePolymerContents(el, 2, 4);
    }
  } else if (tag === 'YTD-SEARCH') {
    for (const el of mrQueryAllOrOne(page, 'ytd-section-list-renderer')) mrSplicePolymerContents(el, 2, 4);
    for (const el of mrQueryAllOrOne(page, 'ytd-item-section-renderer')) {
      mrSpliceOrPrune(doc, stats, el, 2, 4, () => el.querySelector?.('#contents'));
    }
  } else if (tag === 'YTD-WATCH-FLEXY' || tag === 'YTD-WATCH-GRID') {
    mrPruneWatchSections(doc, stats, page, 2, 4, 2, 4);
    mrPruneHiddenEngagementPanels(doc, stats, page);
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
