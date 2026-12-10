import { isObj, isStr } from './dom-helpers.js';
import {
  FEED_AD_OR_AMBIENT_SUBSTRING_RE,
  FEED_AD_SUBSTRING_RE,
  hasAnyProp,
  ptTrimJsonPayload,
  ptTrySpliceFeedAds,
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

function trimListInPlace(arr, budget) {
  let w = 0;
  let continuations = null;
  let keptCount = 0;
  let dropped = 0;
  const len = arr.length;

  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!isObj(item)) continue;
    if (item.continuationItemRenderer !== undefined) {
      if (!continuations) continuations = [item];
      else continuations.push(item);
      continue;
    }
    if (isPromotedItem(item) || keptCount >= budget) {
      dropped += 1;
      continue;
    }
    keptCount += 1;
    if (w !== i) arr[w] = item;
    w += 1;
  }

  if (!continuations && w === len) {
    return { dropped: 0, used: keptCount };
  }
  if (continuations) {
    for (let i = 0; i < continuations.length; i++) {
      arr[w++] = continuations[i];
    }
  }
  arr.length = w;
  return { dropped, used: keptCount };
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

export function trimWatchNextObject(data, config, options = null) {
  let uiTrimmed = stripTopLevelAds(data) + stripCinematicEffects(data, config);

  const wnContainer = getWatchNextContainer(data);
  const primaryResults = wnContainer?.results?.results;
  if (primaryResults && Array.isArray(primaryResults.contents)) {
    const pArr = primaryResults.contents;
    let pw = 0;
    const pLen = pArr.length;
    for (let i = 0; i < pLen; i++) {
      const item = pArr[i];
      if (!hasAnyProp(item, COMMERCIAL_SHELF_KEYS)) {
        if (pw !== i) pArr[pw] = item;
        pw += 1;
      }
    }
    if (pw !== pLen) {
      pArr.length = pw;
      uiTrimmed += pLen - pw;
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
    let maxItems = Math.max(6, Number(config.maxInitialSidebarItems) || 12);
    if (options?.coldInitial) maxItems = Math.min(maxItems, 8);
    let hasNestedSections = false;
    for (let i = 0; i < results.length; i++) {
      if (Array.isArray(results[i]?.itemSectionRenderer?.contents)) {
        hasNestedSections = true;
        break;
      }
    }

    if (hasNestedSections) {
      let remainingBudget = maxItems;
      let rw = 0;
      const rLen = results.length;
      for (let i = 0; i < rLen; i++) {
        const item = results[i];
        if (!isObj(item)) continue;
        if (isPromotedItem(item)) {
          uiTrimmed += 1;
          continue;
        }
        if (Array.isArray(item.itemSectionRenderer?.contents)) {
          const res = trimListInPlace(item.itemSectionRenderer.contents, remainingBudget);
          if (res.dropped > 0) uiTrimmed += res.dropped;
          remainingBudget = Math.max(0, remainingBudget - res.used);
        }
        if (rw !== i) results[rw] = item;
        rw += 1;
      }
      if (rw !== rLen) results.length = rw;
    } else {
      const res = trimListInPlace(results, maxItems);
      if (res.dropped > 0) uiTrimmed += res.dropped;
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
    trimmedItems: (getWatchNextContainer(data) ? trimWatchNextObject(data, config, { coldInitial: true }) : stripAdsFromFeedData(data, config)).trimmedItems,
  };
}

export function trimBrowseOrSearchPayload(rawJsonText, config) {
  if (!config?.enabled || !config.trimWatchPayload || !rawJsonText || !isStr(rawJsonText)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }
  const spliced = ptTrySpliceFeedAds(rawJsonText, config);
  if (spliced !== null) return spliced;
  const re = config.disableAmbientMode ? FEED_AD_OR_AMBIENT_SUBSTRING_RE : FEED_AD_SUBSTRING_RE;
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    'trimWatchPayload',
    (s) => re.test(s),
    (data) => (isObj(data) ? stripAdsFromFeedData(data, config) : null)
  );
}
