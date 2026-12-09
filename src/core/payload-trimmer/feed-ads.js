import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, filterLazy, isObj, isStr } from '../dom-helpers.js';

export const ptMkSet = (s) => new Set(s.split(' '));

const WATCH_NEXT_AD_KEYS = ['playerAds', 'adSlots', 'adPlacements'];
const AD_PANEL_RE = /shopping_panel|product-item|engagement-panel-ads|ad-slot|PAproduct_list|merchandise/i;

export const FEED_AD_SUBSTRING_RE =
  /adSlotRenderer|promotedSparkles|displayAdRenderer|bannerPromoRenderer|statementBannerRenderer|brandVideoSingletonRenderer|primetimePromoRenderer|mealbarPromoRenderer|compactPromotedVideoRenderer|compactPromotedItemRenderer|inFeedAdLayoutRenderer|inlineSurveyRenderer|searchPyvRenderer|promotedVideoRenderer|merchandiseShelfRenderer|ticketShelfRenderer|brandVideoShelfRenderer|actionCompanionAdRenderer|imageCompanionAdRenderer|cinematicContainerRenderer/;

const FEED_AD_KEY_SET = ptMkSet(
  'adSlotRenderer promotedSparklesWebRenderer displayAdRenderer bannerPromoRenderer statementBannerRenderer brandVideoSingletonRenderer primetimePromoRenderer mealbarPromoRenderer compactPromotedVideoRenderer compactPromotedItemRenderer inFeedAdLayoutRenderer inlineSurveyRenderer searchPyvRenderer promotedVideoRenderer promotedSparklesTextSearchRenderer brandVideoShelfRenderer merchandiseShelfRenderer ticketShelfRenderer actionCompanionAdRenderer imageCompanionAdRenderer'
);

export function hasAnyProp(obj, keys) {
  if (!isObj(obj)) return false;
  for (let i = 0; i < keys.length; i++) {
    if (obj[keys[i]] !== undefined) return true;
  }
  return false;
}

function hasFeedAdKey(obj) {
  if (!isObj(obj)) return false;
  for (const k in obj) {
    if (FEED_AD_KEY_SET.has(k) && obj[k] !== undefined) return true;
  }
  return false;
}

function isFeedAdItem(item) {
  if (!isObj(item)) return false;
  if (hasFeedAdKey(item)) return true;
  const rich = item.richItemRenderer;
  if (rich !== undefined) return Boolean(rich?.content && hasFeedAdKey(rich.content));
  const sec = item.richSectionRenderer;
  if (sec !== undefined) return Boolean(sec?.content && hasFeedAdKey(sec.content));
  const itemSecContents = item.itemSectionRenderer?.contents;
  return Array.isArray(itemSecContents) && itemSecContents.length === 1 && hasFeedAdKey(itemSecContents[0]);
}

function stripAdsFromArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return { list: arr, removed: 0 };
  const list = filterLazy(arr, (item) => !isFeedAdItem(item));
  return { list, removed: arr.length - list.length };
}

function stripAdsFromSectionList(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return { list: sections, removed: 0 };
  const outer = stripAdsFromArray(sections);
  const list = outer.list;
  let totalRemoved = outer.removed;
  for (let i = 0; i < list.length; i++) {
    const sec = list[i]?.itemSectionRenderer;
    if (sec && Array.isArray(sec.contents)) {
      const inner = stripAdsFromArray(sec.contents);
      if (inner.removed > 0) {
        sec.contents = inner.list;
        totalRemoved += inner.removed;
      }
    }
  }
  return { list, removed: totalRemoved };
}

function stripAdsFromRichGrid(richGrid) {
  if (!isObj(richGrid)) return 0;
  let removed = 0;
  if (richGrid.masthead && hasFeedAdKey(richGrid.masthead)) {
    delete richGrid.masthead;
    removed += 1;
  }
  if (Array.isArray(richGrid.contents)) {
    const res = stripAdsFromArray(richGrid.contents);
    if (res.removed > 0) {
      richGrid.contents = res.list;
      removed += res.removed;
    }
    let dropEmptyRows = null;
    for (let i = 0; i < richGrid.contents.length; i++) {
      const entry = richGrid.contents[i];
      const row = entry?.richGridRow;
      if (row && Array.isArray(row.contents)) {
        const rowRes = stripAdsFromArray(row.contents);
        if (rowRes.removed > 0) {
          row.contents = rowRes.list;
          removed += rowRes.removed;
          if (rowRes.list.length === 0) {
            if (!dropEmptyRows) dropEmptyRows = richGrid.contents.slice(0, i);
            continue;
          }
        }
      }
      const shelf = entry?.richSectionRenderer?.content?.richShelfRenderer;
      if (shelf && Array.isArray(shelf.contents)) {
        const shelfRes = stripAdsFromArray(shelf.contents);
        if (shelfRes.removed > 0) {
          shelf.contents = shelfRes.list;
          removed += shelfRes.removed;
        }
      }
      if (dropEmptyRows) dropEmptyRows.push(entry);
    }
    if (dropEmptyRows) richGrid.contents = dropEmptyRows;
  }
  return removed;
}

export function stripCinematicEffects(data, config) {
  const fxList = config?.disableAmbientMode && Array.isArray(data.pageVisualEffects) ? data.pageVisualEffects : null;
  if (!fxList || fxList.length === 0) return 0;
  const kept = filterLazy(fxList, (fx) => !(isObj(fx) && fx.cinematicContainerRenderer !== undefined));
  const removed = fxList.length - kept.length;
  if (removed > 0) {
    if (kept.length === 0) delete data.pageVisualEffects;
    else data.pageVisualEffects = kept;
  }
  return removed;
}

export function stripServiceTrackingParams(data, config) {
  if (
    config?.silenceTelemetry !== false &&
    Array.isArray(data.responseContext?.serviceTrackingParams) &&
    data.responseContext.serviceTrackingParams.length > 0
  ) {
    delete data.responseContext.serviceTrackingParams;
    return 1;
  }
  return 0;
}

export function stripAdEngagementPanels(data) {
  if (!Array.isArray(data?.engagementPanels)) return 0;
  const panels = data.engagementPanels;
  const kept = filterLazy(panels, (panel) => {
    const r = panel?.engagementPanelSectionListRenderer;
    const id = r ? r.panelIdentifier || r.targetId || '' : '';
    return !(id && AD_PANEL_RE.test(id));
  });
  if (kept !== panels) {
    data.engagementPanels = kept;
    return panels.length - kept.length;
  }
  return 0;
}

export function stripTopLevelAds(data) {
  let removed = 0;
  for (let i = 0; i < WATCH_NEXT_AD_KEYS.length; i++) {
    const key = WATCH_NEXT_AD_KEYS[i];
    if (key in data) {
      delete data[key];
      removed += 1;
    }
  }
  if (data.overlay && hasFeedAdKey(data.overlay)) {
    delete data.overlay;
    removed += 1;
  }
  return removed;
}

function stripPromoActions(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return { list: actions, removed: 0 };
  let kept = null;
  let removed = 0;
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i];
    const popup = act?.openPopupAction?.popup;
    if (popup && hasFeedAdKey(popup)) {
      if (!kept) kept = actions.slice(0, i);
      removed += 1;
      continue;
    }
    const contItems = act?.appendContinuationItemsAction?.continuationItems;
    if (Array.isArray(contItems)) {
      const inner = stripAdsFromArray(contItems);
      if (inner.removed > 0) {
        act.appendContinuationItemsAction.continuationItems = inner.list;
        removed += inner.removed;
      }
    }
    if (kept) kept.push(act);
  }
  return { list: kept || actions, removed };
}

export function stripAdsFromFeedData(data, config) {
  let uiTrimmed = stripTopLevelAds(data) + stripCinematicEffects(data, config) + stripAdEngagementPanels(data);

  const stripListProp = (owner, prop, fn) => {
    if (owner && Array.isArray(owner[prop])) {
      const r = fn(owner[prop]);
      if (r.removed > 0) {
        owner[prop] = r.list;
        uiTrimmed += r.removed;
      }
    }
  };

  stripListProp(data, 'onResponseReceivedActions', stripPromoActions);
  stripListProp(data, 'onResponseReceivedEndpoints', stripPromoActions);

  const browseTabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(browseTabs)) {
    for (let i = 0; i < browseTabs.length; i++) {
      const content = browseTabs[i]?.tabRenderer?.content;
      if (!isObj(content)) continue;
      if (content.richGridRenderer) uiTrimmed += stripAdsFromRichGrid(content.richGridRenderer);
      stripListProp(content.sectionListRenderer, 'contents', stripAdsFromSectionList);
    }
  }

  const searchRes = data.contents?.twoColumnSearchResultsRenderer;
  if (isObj(searchRes)) {
    stripListProp(searchRes.primaryContents?.sectionListRenderer, 'contents', stripAdsFromSectionList);
    stripListProp(searchRes.secondaryContents?.secondarySearchContainerRenderer, 'contents', stripAdsFromArray);
  }

  stripListProp(data.contents?.sectionListRenderer, 'contents', stripAdsFromSectionList);

  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed };
}

export function parseJsonSafe(rawText) {
  try { return NATIVE_JSON_PARSE(rawText); } catch { return null; }
}

export function ptTrimJsonPayload(raw, cfg, flagKey, precheck, trimFn, emptyExtra = null) {
  if (!cfg?.enabled || !cfg[flagKey] || !raw || !isStr(raw) || !precheck(raw)) {
    return emptyExtra ? { text: raw, trimmedItems: 0, ...emptyExtra } : { text: raw, trimmedItems: 0 };
  }
  const data = parseJsonSafe(raw);
  const res = trimFn(data);
  const changed = Boolean(res && res.uiTrimmed > 0);
  const text = changed ? NATIVE_JSON_STRINGIFY(data) : raw;
  const trimmedItems = changed ? res.trimmedItems : 0;
  return emptyExtra
    ? { text, trimmedItems, menuStyle: res?.menuStyle ?? null, estimatedHeight: res?.estimatedHeight ?? null }
    : { text, trimmedItems };
}
