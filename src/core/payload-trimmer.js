import { filterLazy, isObj, isStr } from './dom-helpers.js';
import {
  FEED_AD_SUBSTRING_RE,
  hasAnyProp,
  ptTrimJsonPayload,
  stripAdEngagementPanels,
  stripAdsFromFeedData,
  stripCinematicEffects,
  stripServiceTrackingParams,
  stripTopLevelAds,
} from './payload-trimmer/feed-ads.js';

export * from './payload-trimmer/feed-ads.js';
export * from './payload-trimmer/menus.js';

const PROMOTED_ITEM_KEYS = ['adSlotRenderer', 'promotedSparklesWebRenderer', 'compactPromotedVideoRenderer', 'compactPromotedItemRenderer'];
const COMMERCIAL_SHELF_KEYS = ['merchandiseShelfRenderer', 'ticketShelfRenderer', 'brandVideoShelfRenderer', 'mealbarPromoRenderer'];

const isPromotedItem = (item) => hasAnyProp(item, PROMOTED_ITEM_KEYS);
const hasWatchNextMarker = (s) => s.includes('twoColumnWatchNextResults') || s.includes('singleColumnWatchNextResults');

function trimList(arr, budget) {
  let kept = null;
  let continuations = null;
  let keptCount = 0;
  let dropped = 0;

  const ensureCopy = (idx) => {
    if (kept) return;
    kept = [];
    continuations = [];
    for (let j = 0; j < idx; j++) {
      if (arr[j].continuationItemRenderer !== undefined) continuations.push(arr[j]);
      else kept.push(arr[j]);
    }
  };

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!isObj(item)) { ensureCopy(i); continue; }
    if (item.continuationItemRenderer !== undefined) {
      if (continuations) continuations.push(item);
      continue;
    }
    if (isPromotedItem(item) || keptCount >= budget) {
      ensureCopy(i);
      dropped += 1;
      continue;
    }
    keptCount += 1;
    if (kept) kept.push(item);
  }

  if (dropped === 0) return { list: arr, dropped: 0, used: keptCount };
  for (let i = 0; i < continuations.length; i++) kept.push(continuations[i]);
  return { list: kept, dropped, used: keptCount };
}

function getWatchNextContainer(data) {
  const c = data?.contents;
  return isObj(c) ? c.twoColumnWatchNextResults || c.singleColumnWatchNextResults || null : null;
}

export function extractCommentsTokenFromWatchNext(data) {
  const contents = getWatchNextContainer(data)?.results?.results?.contents;
  if (!Array.isArray(contents)) return null;
  for (let i = contents.length - 1; i >= 0; i--) {
    const isr = contents[i]?.itemSectionRenderer;
    if (!isr) continue;
    if (isr.targetId === 'comments-section' || isr.sectionIdentifier === 'comment-item-section') {
      const items = isr.contents;
      if (!Array.isArray(items)) return null;
      for (let j = 0; j < items.length; j++) {
        const tok = items[j]?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (isStr(tok) && tok.length > 8) return tok;
      }
      return null;
    }
  }
  return null;
}

export function trimWatchNextObject(data, config) {
  let uiTrimmed = stripTopLevelAds(data) + stripCinematicEffects(data, config);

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

  uiTrimmed += stripAdEngagementPanels(data);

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

  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed };
}

export function trimWatchNextPayload(rawJsonText, config) {
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    'trimWatchPayload',
    hasWatchNextMarker,
    (data) => (isObj(data) ? trimWatchNextObject(data, config) : null)
  );
}

export function trimGetWatchPayload(rawJsonText, config) {
  return ptTrimJsonPayload(rawJsonText, config, 'trimWatchPayload', hasWatchNextMarker, (parsed) => {
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    let totalTrimmed = 0;
    let totalUiTrimmed = 0;
    for (let i = 0; i < parsed.length; i++) {
      const wn = parsed[i]?.watchNextResponse;
      if (isObj(wn) && getWatchNextContainer(wn)) {
        const res = trimWatchNextObject(wn, config);
        totalTrimmed += res.trimmedItems;
        totalUiTrimmed += res.uiTrimmed;
      }
    }
    return { trimmedItems: totalTrimmed, uiTrimmed: totalUiTrimmed };
  });
}

export function trimInitialDataObject(data, config) {
  if (!config?.enabled || !isObj(data)) return { trimmedItems: 0 };
  if (config.trimWatchPayload === false) return { trimmedItems: stripCinematicEffects(data, config) };
  return {
    trimmedItems: (getWatchNextContainer(data) ? trimWatchNextObject(data, config) : stripAdsFromFeedData(data, config)).trimmedItems,
  };
}

export function trimBrowseOrSearchPayload(rawJsonText, config) {
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    'trimWatchPayload',
    (s) => FEED_AD_SUBSTRING_RE.test(s),
    (data) => (isObj(data) ? stripAdsFromFeedData(data, config) : null)
  );
}
