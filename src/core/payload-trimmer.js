import { NATIVE_JSON_STRINGIFY, filterLazy, isObj, isStr } from './dom-helpers.js';
import {
  FEED_AD_SUBSTRING_RE,
  hasAnyProp,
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

function getWatchNextContainer(data) {
  const c = data?.contents;
  if (!isObj(c)) return null;
  return c.twoColumnWatchNextResults || c.singleColumnWatchNextResults || null;
}

export function extractCommentsTokenFromWatchNext(data) {
  const wn = getWatchNextContainer(data);
  const contents = wn?.results?.results?.contents;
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
  let uiTrimmed = 0;

  uiTrimmed += stripTopLevelAds(data);
  uiTrimmed += stripCinematicEffects(data, config);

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
  if (
    !config ||
    !config.enabled ||
    !config.trimWatchPayload ||
    !rawJsonText ||
    !isStr(rawJsonText) ||
    (!rawJsonText.includes('twoColumnWatchNextResults') && !rawJsonText.includes('singleColumnWatchNextResults'))
  ) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const data = parseJsonSafe(rawJsonText);
  if (!isObj(data)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const { trimmedItems, uiTrimmed } = trimWatchNextObject(data, config);
  if (uiTrimmed === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  return { text: NATIVE_JSON_STRINGIFY(data), trimmedItems };
}

export function trimGetWatchPayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.trimWatchPayload ||
    !rawJsonText ||
    !isStr(rawJsonText) ||
    (!rawJsonText.includes('twoColumnWatchNextResults') && !rawJsonText.includes('singleColumnWatchNextResults'))
  ) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const parsed = parseJsonSafe(rawJsonText);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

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

  if (totalUiTrimmed === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  return { text: NATIVE_JSON_STRINGIFY(parsed), trimmedItems: totalTrimmed };
}

export function trimInitialDataObject(data, config) {
  if (!config || !config.enabled || !isObj(data)) {
    return { trimmedItems: 0 };
  }

  if (getWatchNextContainer(data)) {
    if (config.trimWatchPayload === false) {
      return { trimmedItems: stripCinematicEffects(data, config) };
    }
    return { trimmedItems: trimWatchNextObject(data, config).trimmedItems };
  }

  if (config.trimWatchPayload === false) {
    return { trimmedItems: stripCinematicEffects(data, config) };
  }

  return { trimmedItems: stripAdsFromFeedData(data, config).trimmedItems };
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

  const { trimmedItems, uiTrimmed } = stripAdsFromFeedData(data, config);
  if (uiTrimmed === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  return { text: NATIVE_JSON_STRINGIFY(data), trimmedItems };
}
