import { NATIVE_JSON_PARSE } from '../dom-helpers.js';

const WATCH_NEXT_AD_KEYS = ['playerAds', 'adSlots', 'adPlacements'];

export const FEED_AD_SUBSTRING_RE =
  /adSlotRenderer|promotedSparkles|displayAdRenderer|bannerPromoRenderer|statementBannerRenderer|brandVideoSingletonRenderer|primetimePromoRenderer|mealbarPromoRenderer|compactPromotedVideoRenderer|compactPromotedItemRenderer|inFeedAdLayoutRenderer|inlineSurveyRenderer|cinematicContainerRenderer|serviceTrackingParams/;

const STAGED_GRID_THRESHOLD = 10;
const STAGED_GRID_INITIAL_COUNT = 8;

function hasFeedAdKey(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return (
    obj.adSlotRenderer !== undefined ||
    obj.promotedSparklesWebRenderer !== undefined ||
    obj.displayAdRenderer !== undefined ||
    obj.bannerPromoRenderer !== undefined ||
    obj.statementBannerRenderer !== undefined ||
    obj.brandVideoSingletonRenderer !== undefined ||
    obj.primetimePromoRenderer !== undefined ||
    obj.mealbarPromoRenderer !== undefined ||
    obj.compactPromotedVideoRenderer !== undefined ||
    obj.compactPromotedItemRenderer !== undefined ||
    obj.inFeedAdLayoutRenderer !== undefined ||
    obj.inlineSurveyRenderer !== undefined ||
    obj.searchPyvRenderer !== undefined ||
    obj.promotedVideoRenderer !== undefined ||
    obj.promotedSparklesTextSearchRenderer !== undefined ||
    obj.brandVideoShelfRenderer !== undefined ||
    obj.merchandiseShelfRenderer !== undefined ||
    obj.ticketShelfRenderer !== undefined ||
    obj.actionCompanionAdRenderer !== undefined ||
    obj.imageCompanionAdRenderer !== undefined
  );
}

function isFeedAdItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (hasFeedAdKey(item)) return true;
  const richContent = item.richItemRenderer?.content;
  if (richContent && hasFeedAdKey(richContent)) return true;
  const secContent = item.richSectionRenderer?.content;
  if (secContent && hasFeedAdKey(secContent)) return true;
  const itemSecContents = item.itemSectionRenderer?.contents;
  if (Array.isArray(itemSecContents) && itemSecContents.length === 1 && hasFeedAdKey(itemSecContents[0])) {
    return true;
  }
  return false;
}

function stripAdsFromArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return { list: arr, removed: 0 };
  let kept = null;
  let removed = 0;
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (isFeedAdItem(item)) {
      if (!kept) kept = arr.slice(0, i);
      removed += 1;
    } else if (kept) {
      kept.push(item);
    }
  }
  return { list: kept || arr, removed };
}

function stripAdsFromSectionList(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return { list: sections, removed: 0 };
  let totalRemoved = 0;
  const outer = stripAdsFromArray(sections);
  const list = outer.list;
  totalRemoved += outer.removed;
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
  if (!richGrid || typeof richGrid !== 'object') return 0;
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

function countGridItemUnits(item) {
  const rowContents = item?.richGridRow?.contents;
  if (Array.isArray(rowContents) && rowContents.length > 0) {
    return rowContents.length;
  }
  return 1;
}

function stageRichGridContents(richGrid, initialCount = STAGED_GRID_INITIAL_COUNT) {
  const contents = richGrid?.contents;
  if (!Array.isArray(contents) || contents.length === 0) return null;
  const count = Math.max(STAGED_GRID_INITIAL_COUNT, Number(initialCount) || STAGED_GRID_INITIAL_COUNT);
  const threshold = Math.max(STAGED_GRID_THRESHOLD, count + 2);
  let totalRealItems = 0;
  for (let i = 0; i < contents.length; i++) {
    const item = contents[i];
    if (!item || typeof item !== 'object' || item.continuationItemRenderer) continue;
    totalRealItems += countGridItemUnits(item);
  }
  if (totalRealItems <= threshold) return null;

  const initial = [];
  const stashed = [];
  const continuations = [];
  let initialRealCount = 0;
  for (let i = 0; i < contents.length; i++) {
    const item = contents[i];
    if (!item || typeof item !== 'object') continue;
    if (item.continuationItemRenderer) {
      continuations.push(item);
      continue;
    }
    if (initialRealCount < count) {
      initial.push(item);
      initialRealCount += countGridItemUnits(item);
    } else {
      stashed.push(item);
    }
  }
  if (stashed.length === 0) return null;
  richGrid.contents = [...initial, ...continuations];
  return { grid: richGrid, items: stashed, restored: false };
}

export function stripCinematicEffects(data, config) {
  const fxList = config?.disableAmbientMode && Array.isArray(data.pageVisualEffects)
    ? data.pageVisualEffects
    : null;
  if (!fxList || fxList.length === 0) return 0;
  let kept = null;
  let removed = 0;
  for (let i = 0; i < fxList.length; i++) {
    const fx = fxList[i];
    if (fx && typeof fx === 'object' && fx.cinematicContainerRenderer !== undefined) {
      if (!kept) kept = fxList.slice(0, i);
      removed += 1;
    } else if (kept) {
      kept.push(fx);
    }
  }
  if (removed > 0) {
    if (kept.length === 0) delete data.pageVisualEffects;
    else data.pageVisualEffects = kept;
  }
  return removed;
}

export function stripServiceTrackingParams(data, config) {
  if (
    config?.silenceTelemetry !== false &&
    data.responseContext &&
    Array.isArray(data.responseContext.serviceTrackingParams) &&
    data.responseContext.serviceTrackingParams.length > 0
  ) {
    delete data.responseContext.serviceTrackingParams;
    return 1;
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

export function stripAdsFromFeedData(data, config, stageGrid, stageInitialCount) {
  let trimmedItems = 0;
  let stashedGrid = null;

  trimmedItems += stripTopLevelAds(data);
  trimmedItems += stripCinematicEffects(data, config);
  trimmedItems += stripServiceTrackingParams(data, config);

  if (Array.isArray(data.onResponseReceivedActions)) {
    const res = stripPromoActions(data.onResponseReceivedActions);
    if (res.removed > 0) {
      data.onResponseReceivedActions = res.list;
      trimmedItems += res.removed;
    }
  }
  if (Array.isArray(data.onResponseReceivedEndpoints)) {
    const res = stripPromoActions(data.onResponseReceivedEndpoints);
    if (res.removed > 0) {
      data.onResponseReceivedEndpoints = res.list;
      trimmedItems += res.removed;
    }
  }

  const browseTabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(browseTabs)) {
    let selectedGrid = null;
    let fallbackGrid = null;
    for (let i = 0; i < browseTabs.length; i++) {
      const tab = browseTabs[i]?.tabRenderer;
      const content = tab?.content;
      if (!content || typeof content !== 'object') continue;
      if (content.richGridRenderer) {
        trimmedItems += stripAdsFromRichGrid(content.richGridRenderer);
        if (stageGrid) {
          if (tab.selected === true) {
            selectedGrid = content.richGridRenderer;
          } else if (!fallbackGrid) {
            fallbackGrid = content.richGridRenderer;
          }
        }
      }
      if (content.sectionListRenderer && Array.isArray(content.sectionListRenderer.contents)) {
        const res = stripAdsFromSectionList(content.sectionListRenderer.contents);
        if (res.removed > 0) {
          content.sectionListRenderer.contents = res.list;
          trimmedItems += res.removed;
        }
      }
    }
    const stageTarget = selectedGrid || fallbackGrid;
    if (stageGrid && stageTarget) {
      stashedGrid = stageRichGridContents(stageTarget, stageInitialCount);
    }
  }

  const searchRes = data.contents?.twoColumnSearchResultsRenderer;
  if (searchRes && typeof searchRes === 'object') {
    const primarySl = searchRes.primaryContents?.sectionListRenderer;
    if (primarySl && Array.isArray(primarySl.contents)) {
      const res = stripAdsFromSectionList(primarySl.contents);
      if (res.removed > 0) {
        primarySl.contents = res.list;
        trimmedItems += res.removed;
      }
    }
    const secContainer = searchRes.secondaryContents?.secondarySearchContainerRenderer;
    if (secContainer && Array.isArray(secContainer.contents)) {
      const res = stripAdsFromArray(secContainer.contents);
      if (res.removed > 0) {
        secContainer.contents = res.list;
        trimmedItems += res.removed;
      }
    }
  }

  const topSl = data.contents?.sectionListRenderer;
  if (topSl && Array.isArray(topSl.contents)) {
    const res = stripAdsFromSectionList(topSl.contents);
    if (res.removed > 0) {
      topSl.contents = res.list;
      trimmedItems += res.removed;
    }
  }

  return { trimmedItems, stashedGrid };
}

export function parseJsonSafe(rawText) {
  try {
    return NATIVE_JSON_PARSE(rawText);
  } catch {
    return null;
  }
}
