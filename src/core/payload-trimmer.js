const AD_PANEL_RE = /shopping_panel|product-item|engagement-panel-ads|ad-slot/i;

const WATCH_NEXT_AD_KEYS = ['playerAds', 'adSlots', 'adPlacements'];

const FEED_AD_SUBSTRING_RE =
  /adSlotRenderer|promotedSparkles|displayAdRenderer|bannerPromoRenderer|statementBannerRenderer|brandVideoSingletonRenderer|primetimePromoRenderer|mealbarPromoRenderer/;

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
    obj.compactPromotedItemRenderer !== undefined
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
    for (let i = 0; i < richGrid.contents.length; i++) {
      const shelf = richGrid.contents[i]?.richSectionRenderer?.content?.richShelfRenderer;
      if (shelf && Array.isArray(shelf.contents)) {
        const shelfRes = stripAdsFromArray(shelf.contents);
        if (shelfRes.removed > 0) {
          shelf.contents = shelfRes.list;
          removed += shelfRes.removed;
        }
      }
    }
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

function stageRichGridContents(richGrid) {
  const contents = richGrid?.contents;
  if (!Array.isArray(contents) || contents.length === 0) return null;
  let totalRealItems = 0;
  for (let i = 0; i < contents.length; i++) {
    const item = contents[i];
    if (!item || typeof item !== 'object' || item.continuationItemRenderer) continue;
    totalRealItems += countGridItemUnits(item);
  }
  if (totalRealItems <= STAGED_GRID_THRESHOLD) return null;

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
    if (initialRealCount < STAGED_GRID_INITIAL_COUNT) {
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

function stripCinematicEffects(data, config) {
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

function stripTopLevelAds(data) {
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

function stripAdsFromFeedData(data, config, stageGrid) {
  let trimmedItems = 0;
  let stashedGrid = null;

  trimmedItems += stripTopLevelAds(data);
  trimmedItems += stripCinematicEffects(data, config);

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
      stashedGrid = stageRichGridContents(stageTarget);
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

function parseJsonSafe(rawText) {
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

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

function trimWatchNextObject(data, config) {
  const commentsToken = extractCommentsTokenFromData(data);
  let trimmedItems = 0;

  // 1. Top-level ad containers
  trimmedItems += stripTopLevelAds(data);

  // 1b. Strip cinematic ambient mode data when disableAmbientMode is active
  trimmedItems += stripCinematicEffects(data, config);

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

  return { text: JSON.stringify(data), trimmedItems, commentsToken };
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

  const serialized = JSON.stringify(parsed);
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

  const { trimmedItems, stashedGrid } = stripAdsFromFeedData(data, config, Boolean(options?.stageGrid));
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
    if (typeof doc.querySelectorAll === 'function') {
      const grids = doc.querySelectorAll('ytd-rich-grid-renderer');
      for (let i = 0; i < grids.length; i++) {
        if (grids[i]?.data === stashedGrid.grid || grids[i]?.data?.contents === contents) {
          gridEl = grids[i];
          break;
        }
      }
      if (!gridEl && grids.length === 1) gridEl = grids[0];
    } else if (typeof doc.querySelector === 'function') {
      gridEl = doc.querySelector('ytd-rich-grid-renderer');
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

const BASE_YT_ORIGIN = 'https://www.youtube.com';

const ACCOUNT_MENU_HIDDEN_ICONS = new Set([
  'YOUTUBE_STUDIO',
  'CREATOR_STUDIO',
  'MONOCHROME_YOUTUBE_STUDIO',
  'YOUTUBE_STUDIO_LOGO',
  'YOUTUBE_STUDIO_OUTLINE',
  'SHIELD_WITH_AVATAR',
  'PRIVACY_INFO',
  'MENU_YOUR_DATA',
  'HELP',
  'HELP_OUTLINE',
  'FEEDBACK',
  'FEEDBACK_OUTLINE',
]);

const GUIDE_CORE_BROWSE_IDS = new Set([
  'FEwhat_to_watch',
  'FEsubscriptions',
  'FElibrary',
  'FEhistory',
  'FEplaylist_aggregation',
  'FEchannels',
  'FEclips',
  'FEdownloads',
  'FEmy_videos',
  'SPaccount_overview',
  'VLWL',
  'VLLL',
]);

const GUIDE_EXPLORE_BROWSE_IDS = new Set([
  'FEtrending',
  'FEexplore',
  'FEstorefront',
  'FEpodcasts_destination',
  'FEmini_app_destination',
  'FEchannel_memberships',
  'FEcourses_destination',
  'FEshopping',
  'FEnews',
  'FEgaming',
  'UC-9-kyTW8ZkZNDHQJ6FgpwQ',
  'UC4R8DWoMoI7CAwX8_LjQHig',
  'UCOpNcN46UbXVtpKMrmU4Abg',
  'UCEgdi0XIXXZ-qJOFPf4JSKw',
  'UCYfdidRxbB8Qhf0Nx7ioOYw',
  'UCtFRv9O2AHqOZjjynzrv-xg',
  'UCrpQ4p1Ql_hG8rKXIKM1MOQ',
]);

const GUIDE_EXPLORE_ICONS = new Set([
  'WHAT_TO_WATCH_TRENDING',
  'TRENDING',
  'EXPLORE_DESTINATION',
  'MUSIC',
  'CLAPPERBOARD',
  'MOVIES',
  'LIVE',
  'GAMING',
  'GAMING_LOGO',
  'BROADCAST',
  'PODCASTS',
  'PLAYABLES_LOGO',
  'PLAYABLES',
  'SPONSORSHIP_STAR',
  'NEWS',
  'TROPHY',
  'SPORTS',
  'LIGHTBULB',
  'FASHION',
  'SHOPPING_BAG',
]);

const GUIDE_MORE_YT_BROWSE_IDS = new Set([
  'SPunlimited',
  'SPyoutube_labs',
]);

const GUIDE_MORE_YT_ICONS = new Set([
  'YOUTUBE_ROUND',
  'YOUTUBE_RED',
  'YOUTUBE_PREMIERE',
  'YOUTUBE_MUSIC',
  'YOUTUBE_MUSIC_MONOCHROME',
  'YOUTUBE_KIDS_ROUND',
  'YOUTUBE_KIDS',
  'UNPLUGGED_LOGO',
  'YOUTUBE_TV',
  'YOUTUBE_LABS_RED_LOGO',
  'YOUTUBE_STUDIO',
  'CREATOR_STUDIO',
  'MONOCHROME_YOUTUBE_STUDIO',
]);

const GUIDE_MORE_YT_HOSTS = new Set([
  'music.youtube.com',
  'www.youtubekids.com',
  'youtubekids.com',
  'tv.youtube.com',
  'studio.youtube.com',
]);

function normalizeIconType(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw.endsWith('_CAIRO') ? raw.slice(0, -6) : raw;
}

function parseEndpointUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return new URL(raw, BASE_YT_ORIGIN);
  } catch {
    return null;
  }
}

function matchHiddenAccountUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  if (raw.startsWith('https://studio.youtube.com')) {
    const ch = raw.charCodeAt(26);
    if (Number.isNaN(ch) || ch === 47 || ch === 63 || ch === 35) return true;
  }
  if (
    !raw.includes('studio.youtube.com') &&
    !raw.includes('/yourdata/youtube') &&
    !raw.includes('/create_channel')
  ) {
    return false;
  }
  const u = parseEndpointUrl(raw);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'studio.youtube.com') return true;
  if (host === 'myaccount.google.com' && u.pathname.includes('/yourdata/youtube')) return true;
  return (
    (host === 'www.youtube.com' || host === 'm.youtube.com') &&
    u.pathname === '/create_channel' &&
    u.searchParams.get('upsell') === 'studio'
  );
}

function getCommandBrowseId(cmd) {
  const id = cmd?.browseEndpoint?.browseId;
  return typeof id === 'string' ? id : '';
}

function isHiddenAccountMenuCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return false;
  if (cmd.userFeedbackEndpoint || cmd.sendFeedbackEndpoint) return true;
  const sigActions =
    cmd.signalServiceEndpoint?.actions || cmd.signalNavigationEndpoint?.actions;
  if (Array.isArray(sigActions)) {
    for (let i = 0; i < sigActions.length; i++) {
      const act = sigActions[i];
      if (!act || typeof act !== 'object') continue;
      if (act.signalAction?.signal === 'HELP' || act.sendFeedbackAction) return true;
    }
  }
  const u1 = cmd.urlEndpoint?.url;
  if (u1 && matchHiddenAccountUrl(u1)) return true;
  const u2 = cmd.commandMetadata?.webCommandMetadata?.url;
  return Boolean(u2 && u2 !== u1 && matchHiddenAccountUrl(u2));
}

function isHiddenAccountMenuItem(item) {
  if (!item || typeof item !== 'object') return false;
  const link = item.compactLinkRenderer;
  if (link && typeof link === 'object') {
    if (ACCOUNT_MENU_HIDDEN_ICONS.has(normalizeIconType(link.icon?.iconType))) {
      return true;
    }
    if (isHiddenAccountMenuCommand(link.navigationEndpoint)) return true;
    if (isHiddenAccountMenuCommand(link.serviceEndpoint)) return true;
    return false;
  }
  const vm = item.listItemViewModel;
  if (vm && typeof vm === 'object') {
    const icon = normalizeIconType(
      vm.leadingImage?.sources?.[0]?.clientResource?.imageName
    );
    if (ACCOUNT_MENU_HIDDEN_ICONS.has(icon)) return true;
    const cmd = vm.rendererContext?.commandContext?.onTap?.innertubeCommand;
    if (isHiddenAccountMenuCommand(cmd)) return true;
  }
  return false;
}

function estimateAccountMenuHeight(mpm) {
  if (!mpm || !Array.isArray(mpm.sections) || mpm.sections.length === 0) return null;
  let height = 0;
  const hdr = mpm.header?.activeAccountHeaderRenderer;
  if (hdr && typeof hdr === 'object') {
    height += 33; // 16px top/bottom padding + 1px bottom border
    if (hdr.accountName) height += 22;
    if (hdr.channelHandle) height += 22;
    else if (hdr.email) height += 20;
    if (hdr.manageAccountTitle || hdr.createChannel) height += 28;
  }
  let validSections = 0;
  for (let s = 0; s < mpm.sections.length; s++) {
    const items = mpm.sections[s]?.multiPageMenuSectionRenderer?.items;
    if (!Array.isArray(items) || items.length === 0) continue;
    height += items.length * 40 + 16;
    validSections += 1;
  }
  if (validSections === 0) return null;
  height += Math.max(0, validSections - 1);
  return Math.max(200, Math.min(900, Math.round(height)));
}

export function trimAccountMenuPayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.cleanMenus ||
    !rawJsonText ||
    typeof rawJsonText !== 'string' ||
    !rawJsonText.includes('multiPageMenuRenderer')
  ) {
    return { text: rawJsonText, trimmedItems: 0, menuStyle: null, estimatedHeight: null };
  }

  const data = parseJsonSafe(rawJsonText);
  const actions = Array.isArray(data?.actions) ? data.actions : null;
  if (!actions) return { text: rawJsonText, trimmedItems: 0, menuStyle: null, estimatedHeight: null };

  let trimmedItems = 0;
  let menuStyle = null;
  let estimatedHeight = null;
  for (let i = 0; i < actions.length; i++) {
    const mpm =
      actions[i]?.openPopupAction?.popup?.multiPageMenuRenderer ||
      actions[i]?.updateMultiPageMenuAction?.menu?.multiPageMenuRenderer;
    if (!mpm || !Array.isArray(mpm.sections)) continue;
    let nextSections = null;
    for (let s = 0; s < mpm.sections.length; s++) {
      const sec = mpm.sections[s];
      const mpmSec = sec?.multiPageMenuSectionRenderer;
      if (!mpmSec || !Array.isArray(mpmSec.items)) {
        if (nextSections) nextSections.push(sec);
        continue;
      }
      const items = mpmSec.items;
      let kept = null;
      let removed = 0;
      for (let j = 0; j < items.length; j++) {
        if (isHiddenAccountMenuItem(items[j])) {
          if (!kept) kept = items.slice(0, j);
          removed += 1;
        } else if (kept) {
          kept.push(items[j]);
        }
      }
      if (removed > 0) {
        trimmedItems += removed;
        if (kept.length === 0) {
          if (!nextSections) nextSections = mpm.sections.slice(0, s);
          continue;
        }
        mpmSec.items = kept;
      }
      if (nextSections) nextSections.push(sec);
    }
    if (nextSections) mpm.sections = nextSections;
    if (!menuStyle) {
      if (mpm.style === 'MULTI_PAGE_MENU_STYLE_TYPE_ACCOUNT') {
        menuStyle = 'account';
      } else if (mpm.style === 'MULTI_PAGE_MENU_STYLE_TYPE_SYSTEM') {
        menuStyle = 'system';
      } else if (mpm.header?.activeAccountHeaderRenderer) {
        menuStyle = 'account';
      }
      if (menuStyle) {
        estimatedHeight = estimateAccountMenuHeight(mpm);
      }
    }
  }

  if (trimmedItems === 0) {
    return { text: rawJsonText, trimmedItems: 0, menuStyle, estimatedHeight };
  }

  return { text: JSON.stringify(data), trimmedItems, menuStyle, estimatedHeight };
}

function hasGuideFormattedTitle(sec) {
  const ft = sec?.formattedTitle;
  if (!ft || typeof ft !== 'object') return false;
  if (typeof ft.simpleText === 'string' && ft.simpleText.trim()) return true;
  return (
    Array.isArray(ft.runs) &&
    ft.runs.some((r) => typeof r?.text === 'string' && r.text.trim())
  );
}

function hasMoreYtHostUrl(cmd) {
  if (!cmd || typeof cmd !== 'object') return false;
  const u1 = cmd.urlEndpoint?.url;
  if (typeof u1 === 'string' && u1.includes('youtube')) {
    const u = parseEndpointUrl(u1);
    if (u && GUIDE_MORE_YT_HOSTS.has(u.hostname.toLowerCase())) return true;
  }
  const u2 = cmd.commandMetadata?.webCommandMetadata?.url;
  if (typeof u2 === 'string' && u2 !== u1 && u2.includes('youtube')) {
    const u = parseEndpointUrl(u2);
    if (u && GUIDE_MORE_YT_HOSTS.has(u.hostname.toLowerCase())) return true;
  }
  return false;
}

function hasReportHistoryUrl(cmd) {
  if (!cmd || typeof cmd !== 'object') return false;
  const u1 = cmd.urlEndpoint?.url;
  if (typeof u1 === 'string' && u1.includes('/reporthistory')) {
    const u = parseEndpointUrl(u1);
    if (u && u.pathname === '/reporthistory') return true;
  }
  const u2 = cmd.commandMetadata?.webCommandMetadata?.url;
  if (typeof u2 === 'string' && u2 !== u1 && u2.includes('/reporthistory')) {
    const u = parseEndpointUrl(u2);
    if (u && u.pathname === '/reporthistory') return true;
  }
  return false;
}

function isHiddenGuideSection(sec) {
  if (!sec || !Array.isArray(sec.items) || sec.items.length === 0) return false;
  if (!hasGuideFormattedTitle(sec)) return false;

  const entries = [];
  for (let i = 0; i < sec.items.length; i++) {
    const it = sec.items[i];
    if (!it || typeof it !== 'object') continue;
    if (it.guideCollapsibleSectionEntryRenderer) return false;
    if (it.guideEntryRenderer) {
      entries.push(it.guideEntryRenderer);
    } else if (Array.isArray(it.guideCollapsibleEntryRenderer?.expandableItems)) {
      const exp = it.guideCollapsibleEntryRenderer.expandableItems;
      for (let j = 0; j < exp.length; j++) {
        if (exp[j]?.guideEntryRenderer) entries.push(exp[j].guideEntryRenderer);
      }
    }
  }
  if (entries.length < 2) return false;

  let exploreHits = 0;
  let moreYtHits = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.thumbnail) return false;
    const nav = e.navigationEndpoint;
    const bid = getCommandBrowseId(nav);
    if (bid && (GUIDE_CORE_BROWSE_IDS.has(bid) || bid.startsWith('VL'))) {
      return false;
    }
    const icon = normalizeIconType(e.icon?.iconType);
    if (GUIDE_EXPLORE_BROWSE_IDS.has(bid) || GUIDE_EXPLORE_ICONS.has(icon)) {
      exploreHits += 1;
    }
    if (
      GUIDE_MORE_YT_BROWSE_IDS.has(bid) ||
      GUIDE_MORE_YT_ICONS.has(icon) ||
      hasMoreYtHostUrl(nav)
    ) {
      moreYtHits += 1;
    }
  }

  return (
    (exploreHits >= 2 && exploreHits * 2 >= entries.length) ||
    (moreYtHits >= 2 && moreYtHits * 2 >= entries.length)
  );
}

function isReportHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const nav = entry.navigationEndpoint;
  if (getCommandBrowseId(nav) === 'SPreport_history') return true;
  if (normalizeIconType(entry.icon?.iconType) === 'FLAG') return true;
  return hasReportHistoryUrl(nav);
}

export function trimGuidePayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.cleanMenus ||
    !rawJsonText ||
    typeof rawJsonText !== 'string' ||
    !rawJsonText.includes('guideSectionRenderer')
  ) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const data = parseJsonSafe(rawJsonText);
  if (!Array.isArray(data?.items)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  let trimmedItems = 0;
  let nextItems = null;
  for (let i = 0; i < data.items.length; i++) {
    const item = data.items[i];
    const sec = item?.guideSectionRenderer;
    if (!sec || !Array.isArray(sec.items)) {
      if (nextItems) nextItems.push(item);
      continue;
    }
    if (isHiddenGuideSection(sec)) {
      trimmedItems += sec.items.length;
      if (!nextItems) nextItems = data.items.slice(0, i);
      continue;
    }
    const items = sec.items;
    let kept = null;
    let removed = 0;
    for (let j = 0; j < items.length; j++) {
      const entry = items[j];
      if (entry?.guideEntryRenderer && isReportHistoryEntry(entry.guideEntryRenderer)) {
        if (!kept) kept = items.slice(0, j);
        removed += 1;
      } else if (kept) {
        kept.push(entry);
      }
    }
    if (removed > 0) {
      trimmedItems += removed;
      if (kept.length === 0) {
        if (!nextItems) nextItems = data.items.slice(0, i);
        continue;
      }
      sec.items = kept;
    }
    if (nextItems) nextItems.push(item);
  }

  if (trimmedItems === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  if (nextItems) data.items = nextItems;
  return { text: JSON.stringify(data), trimmedItems };
}
