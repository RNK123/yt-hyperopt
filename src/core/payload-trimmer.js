import { NATIVE_JSON_STRINGIFY, filterLazy, isFn, isObj, isStr } from './dom-helpers.js';
import {
  FEED_AD_SUBSTRING_RE,
  stripAdEngagementPanels,
  stripCinematicEffects,
  stripServiceTrackingParams,
  stripTopLevelAds,
  stripAdsFromFeedData,
  parseJsonSafe,
} from './payload-trimmer/feed-ads.js';

export * from './payload-trimmer/feed-ads.js';
export * from './payload-trimmer/menus.js';

const PROMOTED_ITEM_KEYS = ['adSlotRenderer', 'promotedSparklesWebRenderer', 'compactPromotedVideoRenderer', 'compactPromotedItemRenderer'];
const COMMERCIAL_SHELF_KEYS = ['merchandiseShelfRenderer', 'ticketShelfRenderer', 'brandVideoShelfRenderer', 'mealbarPromoRenderer'];

function hasAnyProp(obj, keys) {
  if (!isObj(obj)) return false;
  for (let i = 0; i < keys.length; i++) if (obj[keys[i]] !== undefined) return true;
  return false;
}

const isPromotedItem = (item) => hasAnyProp(item, PROMOTED_ITEM_KEYS);

function trimList(arr, budget) {
  const len = arr.length;
  let keptCount = 0;
  let needsCopy = false;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!isObj(item)) {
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
    if (!isObj(item)) continue;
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
    if (isStr(token) && token) return token;
  }
  return null;
}

function getWatchNextContainer(data) {
  const c = data?.contents;
  if (!isObj(c)) return null;
  return c.twoColumnWatchNextResults || c.singleColumnWatchNextResults || null;
}

export function extractCommentsTokenFromData(data) {
  const primary = getWatchNextContainer(data)?.results?.results?.contents;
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
  let uiTrimmed = 0;

  // 1. Top-level ad containers
  uiTrimmed += stripTopLevelAds(data);

  // 1b. Strip cinematic ambient mode data when disableAmbientMode is active
  uiTrimmed += stripCinematicEffects(data, config);

  // 1d. Strip commercial/promo shelves from primary watch results (desktop & mobile) & product overlays
  const wnContainer = getWatchNextContainer(data);
  const primaryResults = wnContainer?.results?.results;
  if (primaryResults && Array.isArray(primaryResults.contents)) {
    const pArr = primaryResults.contents;
    const pKept = filterLazy(pArr, (item) => !hasAnyProp(item, COMMERCIAL_SHELF_KEYS));
    if (pKept !== pArr) {
      primaryResults.contents = pKept;
      uiTrimmed += pArr.length - pKept.length;
    }
  }
  const overlayRenderer = data.playerOverlays?.playerOverlayRenderer;
  if (overlayRenderer && overlayRenderer.productsInVideoOverlayRenderer !== undefined) {
    delete overlayRenderer.productsInVideoOverlayRenderer;
    uiTrimmed += 1;
  }

  // 2. Commercial/shopping engagement panels (keep description, chapters, transcript, comments, chat)
  uiTrimmed += stripAdEngagementPanels(data);

  // 3. Cap initial sidebar recommendations (nested itemSectionRenderer.contents and flat results)
  const secObj = wnContainer?.secondaryResults?.secondaryResults;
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
        if (!isObj(item)) {
          if (!nextResults) nextResults = results.slice(0, i);
          continue;
        }
        if (isPromotedItem(item)) {
          if (!nextResults) nextResults = results.slice(0, i);
          uiTrimmed += 1;
          continue;
        }
        if (Array.isArray(item.itemSectionRenderer?.contents)) {
          const res = trimList(item.itemSectionRenderer.contents, remainingBudget);
          if (res.dropped > 0) {
            item.itemSectionRenderer.contents = res.list;
            uiTrimmed += res.dropped;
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
        uiTrimmed += res.dropped;
      }
    }
  }

  // 1c. Strip CSI/GFEEDBACK/ECATCHER serviceTrackingParams telemetry bloat
  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed, commentsToken };
}

export function trimWatchNextPayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.trimWatchPayload ||
    !rawJsonText ||
    !isStr(rawJsonText) ||
    (!rawJsonText.includes('twoColumnWatchNextResults') && !rawJsonText.includes('singleColumnWatchNextResults'))
  ) {
    return { text: rawJsonText, trimmedItems: 0, commentsToken: null };
  }

  const data = parseJsonSafe(rawJsonText);
  if (!isObj(data)) {
    return { text: rawJsonText, trimmedItems: 0, commentsToken: null };
  }

  const { trimmedItems, uiTrimmed, commentsToken } = trimWatchNextObject(data, config);
  if (uiTrimmed === 0) {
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
    !isStr(rawText) ||
    (!rawText.includes('twoColumnWatchNextResults') && !rawText.includes('singleColumnWatchNextResults'))
  ) {
    return { text: rawText, trimmedItems: 0, commentsToken: null };
  }

  const parsed = parseJsonSafe(isTail ? `[${rawText}` : rawText);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { text: rawText, trimmedItems: 0, commentsToken: null };
  }

  let totalTrimmed = 0;
  let totalUiTrimmed = 0;
  let commentsToken = null;
  for (let i = 0; i < parsed.length; i++) {
    const wn = parsed[i]?.watchNextResponse;
    if (isObj(wn) && getWatchNextContainer(wn)) {
      const res = trimWatchNextObject(wn, config);
      totalTrimmed += res.trimmedItems;
      totalUiTrimmed += res.uiTrimmed;
      if (!commentsToken && res.commentsToken) commentsToken = res.commentsToken;
    }
  }

  if (totalUiTrimmed === 0) {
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
  if (!config || !config.enabled || !isObj(data)) {
    return { trimmedItems: 0, commentsToken: null, stashedGrid: null };
  }

  if (getWatchNextContainer(data)) {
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

  const findContIdx = (arr) => {
    for (let i = 0; i < arr.length; i++) if (arr[i]?.continuationItemRenderer) return i;
    return arr.length;
  };
  let insertIdx = findContIdx(contents);

  let gridEl = null;
  if (doc) {
    const matchesStashed = (el) => {
      if (!el?.data) return false;
      if (el.data === stashedGrid.grid || el.data.contents === contents) return true;
      return contents.length > 0 && Array.isArray(el.data.contents) && el.data.contents[0] === contents[0];
    };
    if (isFn(doc.querySelectorAll)) {
      const grids = doc.querySelectorAll('ytd-rich-grid-renderer');
      for (let i = 0; i < grids.length; i++) {
        if (matchesStashed(grids[i])) {
          gridEl = grids[i];
          break;
        }
      }
    } else if (isFn(doc.querySelector)) {
      const candidate = doc.querySelector('ytd-rich-grid-renderer');
      if (matchesStashed(candidate)) gridEl = candidate;
    }
  }

  const gridContents = gridEl?.data?.contents;
  if (gridEl && Array.isArray(gridContents)) {
    let gridInsertIdx = findContIdx(gridContents);
    const syncOriginal = () => {
      if (gridContents !== contents) {
        contents.splice(insertIdx, 0, ...stashedGrid.items);
      }
    };
    if (isFn(gridEl.splice)) {
      try {
        gridEl.splice('data.contents', gridInsertIdx, 0, ...stashedGrid.items);
        syncOriginal();
        return true;
      } catch {
        // Fall through to direct mutation fallback
      }
    }
    if (isFn(gridEl.push) && gridInsertIdx === gridContents.length) {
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
    !isStr(rawJsonText) ||
    !FEED_AD_SUBSTRING_RE.test(rawJsonText)
  ) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const data = parseJsonSafe(rawJsonText);
  if (!isObj(data)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const { trimmedItems, uiTrimmed } = stripAdsFromFeedData(data, config, false);
  if (uiTrimmed === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  return { text: NATIVE_JSON_STRINGIFY(data), trimmedItems };
}
