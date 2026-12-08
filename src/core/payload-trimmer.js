import { NATIVE_JSON_STRINGIFY } from './dom-helpers.js';
import {
  FEED_AD_SUBSTRING_RE,
  stripCinematicEffects,
  stripServiceTrackingParams,
  stripTopLevelAds,
  stripAdsFromFeedData,
  parseJsonSafe,
} from './payload-trimmer/feed-ads.js';

export * from './payload-trimmer/feed-ads.js';
export * from './payload-trimmer/menus.js';

const AD_PANEL_RE = /shopping_panel|product-item|engagement-panel-ads|ad-slot|PAproduct_list|merchandise/i;

function isPromotedItem(item) {
  if (!item || typeof item !== 'object') return false;
  return (
    item.adSlotRenderer !== undefined ||
    item.promotedSparklesWebRenderer !== undefined ||
    item.compactPromotedVideoRenderer !== undefined ||
    item.compactPromotedItemRenderer !== undefined
  );
}

function trimList(arr, budget) {
  const len = arr.length;
  let keptCount = 0;
  let needsCopy = false;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!item || typeof item !== 'object') {
      needsCopy = true;
      break;
    }
    if (item.continuationItemRenderer !== undefined) continue;
    if (isPromotedItem(item)) {
      needsCopy = true;
      break;
    }
    if (keptCount < budget) {
      keptCount += 1;
    } else {
      needsCopy = true;
      break;
    }
  }
  if (!needsCopy) {
    return { list: arr, dropped: 0, used: keptCount };
  }

  const kept = [];
  const continuations = [];
  let dropped = 0;

  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!item || typeof item !== 'object') continue;
    if (item.continuationItemRenderer !== undefined) {
      continuations.push(item);
      continue;
    }
    if (isPromotedItem(item)) {
      dropped += 1;
      continue;
    }
    if (kept.length < budget) {
      kept.push(item);
    } else {
      dropped += 1;
    }
  }

  if (dropped === 0) {
    return { list: arr, dropped: 0, used: kept.length };
  }
  for (let i = 0; i < continuations.length; i++) kept.push(continuations[i]);
  return { list: kept, dropped, used: kept.length - continuations.length };
}

function findContinuationTokenInContents(contents) {
  if (!Array.isArray(contents)) return null;
  for (let i = 0; i < contents.length; i++) {
    const token =
      contents[i]?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (typeof token === 'string' && token) return token;
  }
  return null;
}

export function extractCommentsTokenFromData(data) {
  const primary = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
  if (Array.isArray(primary)) {
    for (let i = 0; i < primary.length; i++) {
      const sec = primary[i]?.itemSectionRenderer;
      if (!sec) continue;
      if (sec.sectionIdentifier === 'comment-item-section' || sec.targetId === 'comments-section') {
        const token = findContinuationTokenInContents(sec.contents);
        if (token) return token;
      }
    }
  }

  const panels = data?.engagementPanels;
  if (Array.isArray(panels)) {
    for (let i = 0; i < panels.length; i++) {
      const r = panels[i]?.engagementPanelSectionListRenderer;
      if (!r || r.panelIdentifier !== 'engagement-panel-comments-section') continue;
      const slContents = r.content?.sectionListRenderer?.contents;
      if (!Array.isArray(slContents)) continue;
      for (let j = 0; j < slContents.length; j++) {
        const token = findContinuationTokenInContents(slContents[j]?.itemSectionRenderer?.contents);
        if (token) return token;
      }
    }
  }

  return null;
}

export function trimWatchNextObject(data, config) {
  const commentsToken = extractCommentsTokenFromData(data);
  let trimmedItems = 0;

  // 1. Top-level ad containers
  trimmedItems += stripTopLevelAds(data);

  // 1b. Strip cinematic ambient mode data when disableAmbientMode is active
  trimmedItems += stripCinematicEffects(data, config);

  // 1c. Strip CSI/GFEEDBACK/ECATCHER serviceTrackingParams telemetry bloat
  trimmedItems += stripServiceTrackingParams(data, config);

  // 1d. Strip commercial/promo shelves from primary watch results & product overlays
  const primaryResults = data.contents?.twoColumnWatchNextResults?.results?.results;
  if (primaryResults && Array.isArray(primaryResults.contents)) {
    const pArr = primaryResults.contents;
    let pKept = null;
    for (let i = 0; i < pArr.length; i++) {
      const item = pArr[i];
      if (
        item &&
        typeof item === 'object' &&
        (item.merchandiseShelfRenderer !== undefined ||
          item.ticketShelfRenderer !== undefined ||
          item.brandVideoShelfRenderer !== undefined ||
          item.mealbarPromoRenderer !== undefined)
      ) {
        if (!pKept) pKept = pArr.slice(0, i);
        trimmedItems += 1;
      } else if (pKept) {
        pKept.push(item);
      }
    }
    if (pKept) primaryResults.contents = pKept;
  }
  const overlayRenderer = data.playerOverlays?.playerOverlayRenderer;
  if (overlayRenderer && overlayRenderer.productsInVideoOverlayRenderer !== undefined) {
    delete overlayRenderer.productsInVideoOverlayRenderer;
    trimmedItems += 1;
  }

  // 2. Commercial/shopping engagement panels (keep description, chapters, transcript, comments, chat)
  if (Array.isArray(data.engagementPanels)) {
    const panels = data.engagementPanels;
    let kept = null;
    for (let i = 0; i < panels.length; i++) {
      const panel = panels[i];
      const r = panel && panel.engagementPanelSectionListRenderer;
      const id = r ? r.panelIdentifier || r.targetId || '' : '';
      if (id && AD_PANEL_RE.test(id)) {
        if (!kept) kept = panels.slice(0, i);
        trimmedItems += 1;
      } else if (kept) {
        kept.push(panel);
      }
    }
    if (kept) data.engagementPanels = kept;
  }

  // 3. Cap initial sidebar recommendations (nested itemSectionRenderer.contents and flat results)
  const secObj = data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults;
  if (secObj && Array.isArray(secObj.results)) {
    const results = secObj.results;
    const maxItems = Math.max(6, Number(config.maxInitialSidebarItems) || 12);
    let hasNestedSections = false;
    for (let i = 0; i < results.length; i++) {
      if (Array.isArray(results[i]?.itemSectionRenderer?.contents)) {
        hasNestedSections = true;
        break;
      }
    }

    if (hasNestedSections) {
      let remainingBudget = maxItems;
      let nextResults = null;
      for (let i = 0; i < results.length; i++) {
        const item = results[i];
        if (!item || typeof item !== 'object') {
          if (!nextResults) nextResults = results.slice(0, i);
          continue;
        }
        if (isPromotedItem(item)) {
          if (!nextResults) nextResults = results.slice(0, i);
          trimmedItems += 1;
          continue;
        }
        if (Array.isArray(item.itemSectionRenderer?.contents)) {
          const res = trimList(item.itemSectionRenderer.contents, remainingBudget);
          if (res.dropped > 0) {
            item.itemSectionRenderer.contents = res.list;
            trimmedItems += res.dropped;
          }
          remainingBudget = Math.max(0, remainingBudget - res.used);
        }
        if (nextResults) nextResults.push(item);
      }
      if (nextResults) secObj.results = nextResults;
    } else {
      const res = trimList(results, maxItems);
      if (res.dropped > 0) {
        secObj.results = res.list;
        trimmedItems += res.dropped;
      }
    }
  }

  return { trimmedItems, commentsToken };
}

export function trimWatchNextPayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.trimWatchPayload ||
    !rawJsonText ||
    typeof rawJsonText !== 'string' ||
    !rawJsonText.includes('twoColumnWatchNextResults')
  ) {
    return { text: rawJsonText, trimmedItems: 0, commentsToken: null };
  }

  const data = parseJsonSafe(rawJsonText);
  if (!data || typeof data !== 'object') {
    return { text: rawJsonText, trimmedItems: 0, commentsToken: null };
  }

  const { trimmedItems, commentsToken } = trimWatchNextObject(data, config);
  if (trimmedItems === 0) {
    return { text: rawJsonText, trimmedItems: 0, commentsToken };
  }

  return { text: NATIVE_JSON_STRINGIFY(data), trimmedItems, commentsToken };
}

function trimGetWatchArray(rawText, isTail, config) {
  if (
    !config ||
    !config.enabled ||
    !config.trimWatchPayload ||
    !rawText ||
    typeof rawText !== 'string' ||
    !rawText.includes('twoColumnWatchNextResults')
  ) {
    return { text: rawText, trimmedItems: 0, commentsToken: null };
  }

  const parsed = parseJsonSafe(isTail ? `[${rawText}` : rawText);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { text: rawText, trimmedItems: 0, commentsToken: null };
  }

  let totalTrimmed = 0;
  let commentsToken = null;
  for (let i = 0; i < parsed.length; i++) {
    const wn = parsed[i]?.watchNextResponse;
    if (wn && typeof wn === 'object' && wn.contents?.twoColumnWatchNextResults) {
      const res = trimWatchNextObject(wn, config);
      totalTrimmed += res.trimmedItems;
      if (!commentsToken && res.commentsToken) commentsToken = res.commentsToken;
    }
  }

  if (totalTrimmed === 0) {
    return { text: rawText, trimmedItems: 0, commentsToken };
  }

  const serialized = NATIVE_JSON_STRINGIFY(parsed);
  return { text: isTail ? serialized.slice(1) : serialized, trimmedItems: totalTrimmed, commentsToken };
}

export function trimGetWatchTail(tailText, config) {
  return trimGetWatchArray(tailText, true, config);
}

export function trimGetWatchPayload(rawJsonText, config) {
  return trimGetWatchArray(rawJsonText, false, config);
}

export function trimInitialDataObject(data, config, options = null) {
  if (!config || !config.enabled || !data || typeof data !== 'object') {
    return { trimmedItems: 0, commentsToken: null, stashedGrid: null };
  }

  if (data.contents?.twoColumnWatchNextResults) {
    if (config.trimWatchPayload === false) {
      const commentsToken = extractCommentsTokenFromData(data);
      const trimmedItems = stripCinematicEffects(data, config);
      return { trimmedItems, commentsToken, stashedGrid: null };
    }
    const { trimmedItems, commentsToken } = trimWatchNextObject(data, config);
    return { trimmedItems, commentsToken, stashedGrid: null };
  }

  if (config.trimWatchPayload === false) {
    const trimmedItems = stripCinematicEffects(data, config);
    return { trimmedItems, commentsToken: null, stashedGrid: null };
  }

  const { trimmedItems, stashedGrid } = stripAdsFromFeedData(
    data,
    config,
    Boolean(options?.stageGrid),
    options?.stageInitialCount
  );
  return { trimmedItems, commentsToken: null, stashedGrid };
}

export function restoreStagedGrid(stashedGrid, doc) {
  if (!stashedGrid || stashedGrid.restored || !Array.isArray(stashedGrid.items) || stashedGrid.items.length === 0) {
    return false;
  }
  const contents = stashedGrid.grid?.contents;
  if (!Array.isArray(contents)) {
    stashedGrid.restored = true;
    return false;
  }
  stashedGrid.restored = true;

  let insertIdx = contents.length;
  for (let i = 0; i < contents.length; i++) {
    if (contents[i]?.continuationItemRenderer) {
      insertIdx = i;
      break;
    }
  }

  let gridEl = null;
  if (doc) {
    const matchesStashed = (el) => {
      if (!el?.data) return false;
      if (el.data === stashedGrid.grid || el.data.contents === contents) return true;
      return contents.length > 0 && Array.isArray(el.data.contents) && el.data.contents[0] === contents[0];
    };
    if (typeof doc.querySelectorAll === 'function') {
      const grids = doc.querySelectorAll('ytd-rich-grid-renderer');
      for (let i = 0; i < grids.length; i++) {
        if (matchesStashed(grids[i])) {
          gridEl = grids[i];
          break;
        }
      }
    } else if (typeof doc.querySelector === 'function') {
      const candidate = doc.querySelector('ytd-rich-grid-renderer');
      if (matchesStashed(candidate)) gridEl = candidate;
    }
  }

  const gridContents = gridEl?.data?.contents;
  if (gridEl && Array.isArray(gridContents)) {
    let gridInsertIdx = gridContents.length;
    for (let i = 0; i < gridContents.length; i++) {
      if (gridContents[i]?.continuationItemRenderer) {
        gridInsertIdx = i;
        break;
      }
    }
    const syncOriginal = () => {
      if (gridContents !== contents) {
        contents.splice(insertIdx, 0, ...stashedGrid.items);
      }
    };
    if (typeof gridEl.splice === 'function') {
      try {
        gridEl.splice('data.contents', gridInsertIdx, 0, ...stashedGrid.items);
        syncOriginal();
        return true;
      } catch {
        // Fall through to direct mutation fallback
      }
    }
    if (typeof gridEl.push === 'function' && gridInsertIdx === gridContents.length) {
      try {
        gridEl.push('data.contents', ...stashedGrid.items);
        syncOriginal();
        return true;
      } catch {
        // Fall through to direct mutation fallback
      }
    }
    gridContents.splice(gridInsertIdx, 0, ...stashedGrid.items);
    syncOriginal();
    try {
      gridEl.data = { ...gridEl.data };
    } catch {
      // Ignore read-only data mock
    }
    return true;
  }

  contents.splice(insertIdx, 0, ...stashedGrid.items);
  return true;
}

export function trimBrowseOrSearchPayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.trimWatchPayload ||
    !rawJsonText ||
    typeof rawJsonText !== 'string' ||
    !FEED_AD_SUBSTRING_RE.test(rawJsonText)
  ) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const data = parseJsonSafe(rawJsonText);
  if (!data || typeof data !== 'object') {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const { trimmedItems } = stripAdsFromFeedData(data, config, false);
  if (trimmedItems === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  return { text: JSON.stringify(data), trimmedItems };
}
