import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, isObj, isStr } from '../dom-helpers.js';

export const ptMkSet = (s) => new Set(s.split(' '));

export function ptTrimJsonPayload(raw, cfg, flagKey, precheck, trimFn, emptyExtra = null) {
  if (!cfg?.enabled || !cfg[flagKey] || !raw || !isStr(raw) || (precheck && !precheck(raw))) {
    return emptyExtra ? { text: raw, trimmedItems: 0, ...emptyExtra } : { text: raw, trimmedItems: 0 };
  }
  let data = null;
  try { data = NATIVE_JSON_PARSE(raw); } catch { data = null; }
  if (data === null) {
    return emptyExtra ? { text: raw, trimmedItems: 0, ...emptyExtra } : { text: raw, trimmedItems: 0 };
  }
  const res = trimFn(data);
  if (!res || !(res.uiTrimmed > 0)) {
    return emptyExtra
      ? { text: raw, trimmedItems: 0, menuStyle: res?.menuStyle ?? null, estimatedHeight: res?.estimatedHeight ?? null }
      : { text: raw, trimmedItems: 0 };
  }
  const text = NATIVE_JSON_STRINGIFY(data);
  return emptyExtra
    ? { text, trimmedItems: res.trimmedItems, menuStyle: res.menuStyle ?? null, estimatedHeight: res.estimatedHeight ?? null }
    : { text, trimmedItems: res.trimmedItems };
}

const WATCH_NEXT_AD_KEYS = ['playerAds', 'adSlots', 'adPlacements'];
export const PROMOTED_ITEM_KEY_SET = ptMkSet(
  'adSlotRenderer adSlotViewModel promotedSparklesWebRenderer compactPromotedVideoRenderer compactPromotedItemRenderer inFeedAdLayoutRenderer inFeedAdLayoutViewModel statementBannerRenderer merchandiseShelfRenderer ticketShelfRenderer brandVideoShelfRenderer feedNudgeRenderer inlineSurveyRenderer actionCompanionAdRenderer imageCompanionAdRenderer'
);
export const COMMERCIAL_SHELF_KEY_SET = ptMkSet(
  'merchandiseShelfRenderer ticketShelfRenderer brandVideoShelfRenderer mealbarPromoRenderer inlineSurveyRenderer feedNudgeRenderer'
);
export const SIDEBAR_STRUCTURAL_KEY_SET = ptMkSet(
  'relatedChipCloudRenderer chipCloudRenderer feedFilterChipBarRenderer messageRenderer'
);
export const AD_PANEL_RE = /shopping_panel|product-item|engagement-panel-ads|ad-slot|PAproduct_list|merchandise|promoted-sparkles|offers-panel/i;

export const FEED_AD_KEY_SET = ptMkSet(
  'adSlotRenderer adSlotViewModel promotedSparklesWebRenderer displayAdRenderer bannerPromoRenderer statementBannerRenderer brandVideoSingletonRenderer primetimePromoRenderer mealbarPromoRenderer compactPromotedVideoRenderer compactPromotedItemRenderer inFeedAdLayoutRenderer inFeedAdLayoutViewModel adInlinePlaybackMetaBlock pageTopAdLayoutRenderer carouselAdRenderer videoMastheadAdV3Renderer premiumSpotlightBannerRenderer adBadgeViewModel adButtonViewModel adDisclosureBannerViewModel inlineSurveyRenderer searchPyvRenderer promotedVideoRenderer promotedSparklesTextSearchRenderer brandVideoShelfRenderer merchandiseShelfRenderer ticketShelfRenderer actionCompanionAdRenderer imageCompanionAdRenderer feedNudgeRenderer defaultPromoPanelRenderer compactTextPromoRenderer imageBannerViewModel statementBannerViewModel bannerPromoViewModel feedNudgeViewModel promoBannerViewModel brandVideoSingletonViewModel'
);

function hasKeyInSet(obj, keySet) {
  if (!isObj(obj)) return false;
  for (const k in obj) {
    if (keySet.has(k) && obj[k] !== undefined) return true;
  }
  return false;
}

function isSidebarStructuralItem(item) {
  if (item.compactVideoRenderer !== undefined || item.lockupViewModel !== undefined) return false;
  return (
    item.relatedChipCloudRenderer !== undefined ||
    item.chipCloudRenderer !== undefined ||
    item.feedFilterChipBarRenderer !== undefined ||
    item.messageRenderer !== undefined
  );
}

function isCommercialShelfItem(item) {
  if (!isObj(item)) return false;
  return (
    item.merchandiseShelfRenderer !== undefined ||
    item.ticketShelfRenderer !== undefined ||
    item.brandVideoShelfRenderer !== undefined ||
    item.mealbarPromoRenderer !== undefined ||
    item.inlineSurveyRenderer !== undefined ||
    item.feedNudgeRenderer !== undefined
  );
}

function hasFeedAdKey(obj) {
  if (!isObj(obj)) return false;
  if (
    obj.videoRenderer !== undefined ||
    obj.richItemRenderer !== undefined ||
    obj.continuationItemRenderer !== undefined ||
    obj.lockupViewModel !== undefined ||
    obj.compactVideoRenderer !== undefined ||
    obj.richGridRow !== undefined ||
    obj.shortsLockupViewModel !== undefined ||
    obj.gridVideoRenderer !== undefined ||
    obj.playlistVideoRenderer !== undefined ||
    obj.channelRenderer !== undefined ||
    obj.playlistRenderer !== undefined
  ) {
    return false;
  }
  for (const k in obj) {
    if (FEED_AD_KEY_SET.has(k) && obj[k] !== undefined) return true;
  }
  return false;
}

function isFeedAdItem(item) {
  if (!isObj(item)) return false;
  const rich = item.richItemRenderer;
  if (rich !== undefined) {
    const c = rich?.content;
    return Boolean(c && (hasFeedAdKey(c) || (c.feedEntryRenderer?.item && hasFeedAdKey(c.feedEntryRenderer.item))));
  }
  if (hasFeedAdKey(item)) return true;
  const sec = item.richSectionRenderer;
  if (sec !== undefined) return Boolean(sec?.content && hasFeedAdKey(sec.content));
  const itemSecContents = item.itemSectionRenderer?.contents;
  return Array.isArray(itemSecContents) && itemSecContents.length === 1 && hasFeedAdKey(itemSecContents[0]);
}

function stripAdsFromArrayInPlace(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  let w = 0;
  const len = arr.length;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!isFeedAdItem(item)) {
      if (w !== i) arr[w] = item;
      w += 1;
    }
  }
  if (w === len) return 0;
  arr.length = w;
  return len - w;
}

function stripAdsFromSectionListInPlace(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return 0;
  let w = 0;
  let totalRemoved = 0;
  const len = sections.length;
  for (let i = 0; i < len; i++) {
    const item = sections[i];
    if (isFeedAdItem(item)) {
      totalRemoved += 1;
      continue;
    }
    const sec = item?.itemSectionRenderer;
    if (sec && Array.isArray(sec.contents)) {
      const secRemoved = stripAdsFromArrayInPlace(sec.contents);
      if (secRemoved > 0) {
        totalRemoved += secRemoved;
        if (sec.contents.length === 0) continue;
      }
    }
    const row = item?.richGridRow;
    if (row && Array.isArray(row.contents)) {
      const rowRemoved = stripAdsFromArrayInPlace(row.contents);
      if (rowRemoved > 0) {
        totalRemoved += rowRemoved;
        if (row.contents.length === 0) continue;
      }
    }
    if (w !== i) sections[w] = item;
    w += 1;
  }
  if (w !== len) sections.length = w;
  return totalRemoved;
}

function stripAdsFromRichGrid(richGrid) {
  if (!isObj(richGrid)) return 0;
  let removed = 0;
  if (richGrid.masthead && hasFeedAdKey(richGrid.masthead)) {
    delete richGrid.masthead;
    removed += 1;
  }
  if (richGrid.topBanner && hasFeedAdKey(richGrid.topBanner)) {
    delete richGrid.topBanner;
    removed += 1;
  }
  if (richGrid.header && hasFeedAdKey(richGrid.header)) {
    delete richGrid.header;
    removed += 1;
  }
  const contents = richGrid.contents;
  if (Array.isArray(contents) && contents.length > 0) {
    // A feed nudge may be YouTube's only explanation for an empty home feed.
    // Keep it when no other non-promotional content is available.
    const hasNudge = contents.some((item) => item?.richSectionRenderer?.content?.feedNudgeRenderer !== undefined);
    const preserveNudge = hasNudge && !contents.some((item) =>
      item?.continuationItemRenderer === undefined && !isFeedAdItem(item)
    );
    let w = 0;
    const len = contents.length;
    for (let i = 0; i < len; i++) {
      const entry = contents[i];
      const isEmptyFeedNudge = preserveNudge && entry?.richSectionRenderer?.content?.feedNudgeRenderer !== undefined;
      if (!isEmptyFeedNudge && isFeedAdItem(entry)) {
        removed += 1;
        continue;
      }
      const row = entry?.richGridRow;
      if (row && Array.isArray(row.contents)) {
        const rowRemoved = stripAdsFromArrayInPlace(row.contents);
        if (rowRemoved > 0) {
          removed += rowRemoved;
          if (row.contents.length === 0) continue;
        }
      }
      const shelf = entry?.richSectionRenderer?.content?.richShelfRenderer;
      if (shelf && Array.isArray(shelf.contents)) {
        const shelfRemoved = stripAdsFromArrayInPlace(shelf.contents);
        if (shelfRemoved > 0) {
          removed += shelfRemoved;
          if (shelf.contents.length === 0) continue;
        }
      }
      if (w !== i) contents[w] = entry;
      w += 1;
    }
    if (w !== len) contents.length = w;
  }
  return removed;
}

function stripCinematicEffects(data, config) {
  const fxList = config?.disableAmbientMode && Array.isArray(data.pageVisualEffects) ? data.pageVisualEffects : null;
  if (!fxList || fxList.length === 0) return 0;
  let w = 0;
  const len = fxList.length;
  for (let i = 0; i < len; i++) {
    const fx = fxList[i];
    if (!(isObj(fx) && fx.cinematicContainerRenderer !== undefined)) {
      if (w !== i) fxList[w] = fx;
      w += 1;
    }
  }
  const removed = len - w;
  if (removed > 0) {
    if (w === 0) delete data.pageVisualEffects;
    else fxList.length = w;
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

function stripAdEngagementPanels(data) {
  const panels = data?.engagementPanels;
  if (!Array.isArray(panels) || panels.length === 0) return 0;
  let w = 0;
  const len = panels.length;
  for (let i = 0; i < len; i++) {
    const panel = panels[i];
    const r = panel?.engagementPanelSectionListRenderer;
    const id = r ? r.panelIdentifier || r.targetId || '' : '';
    if (!(id && AD_PANEL_RE.test(id))) {
      if (w !== i) panels[w] = panel;
      w += 1;
    }
  }
  if (w === len) return 0;
  panels.length = w;
  return len - w;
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

function stripPromoActionsInPlace(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return 0;
  let w = 0;
  let removed = 0;
  const len = actions.length;
  for (let i = 0; i < len; i++) {
    const act = actions[i];
    const popup = act?.openPopupAction?.popup;
    if (popup && hasFeedAdKey(popup)) {
      removed += 1;
      continue;
    }
    const contItems = act?.appendContinuationItemsAction?.continuationItems;
    if (Array.isArray(contItems)) {
      removed += stripAdsFromSectionListInPlace(contItems);
    }
    const reloadItems = act?.reloadContinuationItemsCommand?.continuationItems;
    if (Array.isArray(reloadItems)) {
      removed += stripAdsFromSectionListInPlace(reloadItems);
    }
    if (w !== i) actions[w] = act;
    w += 1;
  }
  if (w !== len) actions.length = w;
  return removed;
}

export function stripAdsFromFeedData(data, config) {
  let uiTrimmed = stripTopLevelAds(data) + stripCinematicEffects(data, config) + stripAdEngagementPanels(data);

  if (Array.isArray(data.onResponseReceivedActions)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedActions);
  }
  if (Array.isArray(data.onResponseReceivedCommands)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedCommands);
  }
  if (Array.isArray(data.onResponseReceivedEndpoints)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedEndpoints);
  }

  const browseTabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(browseTabs)) {
    for (let i = 0; i < browseTabs.length; i++) {
      const content = browseTabs[i]?.tabRenderer?.content;
      if (!isObj(content)) continue;
      if (content.richGridRenderer) uiTrimmed += stripAdsFromRichGrid(content.richGridRenderer);
      const slr = content.sectionListRenderer;
      if (slr && Array.isArray(slr.contents)) uiTrimmed += stripAdsFromSectionListInPlace(slr.contents);
    }
  }

  const searchRes = data.contents?.twoColumnSearchResultsRenderer;
  if (isObj(searchRes)) {
    const primarySlr = searchRes.primaryContents?.sectionListRenderer;
    if (primarySlr && Array.isArray(primarySlr.contents)) {
      uiTrimmed += stripAdsFromSectionListInPlace(primarySlr.contents);
    }
    const secondaryScr = searchRes.secondaryContents?.secondarySearchContainerRenderer;
    if (secondaryScr && Array.isArray(secondaryScr.contents)) {
      uiTrimmed += stripAdsFromArrayInPlace(secondaryScr.contents);
    }
  }

  const topSlr = data.contents?.sectionListRenderer;
  if (topSlr && Array.isArray(topSlr.contents)) {
    uiTrimmed += stripAdsFromSectionListInPlace(topSlr.contents);
  }

  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed };
}

const isPromotedItem = (item) =>
  isObj(item) &&
  item.compactVideoRenderer === undefined &&
  item.lockupViewModel === undefined &&
  hasKeyInSet(item, PROMOTED_ITEM_KEY_SET);
/* @ytho-strip-start */
const watchNextMetaCache = new WeakMap();

export function ptExtractThumbListFromItem(item) {
  if (!isObj(item)) return null;
  const vr =
    item.videoRenderer ||
    item.compactVideoRenderer ||
    item.compactPlaylistRenderer ||
    item.gridVideoRenderer ||
    item.richItemRenderer?.content?.videoRenderer;
  if (Array.isArray(vr?.thumbnail?.thumbnails)) return vr.thumbnail.thumbnails;
  const lvm = item.lockupViewModel || item.richItemRenderer?.content?.lockupViewModel;
  const sources =
    lvm?.contentImage?.thumbnailViewModel?.image?.sources ||
    lvm?.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel?.image?.sources;
  if (Array.isArray(sources)) return sources;
  const slvm = item.shortsLockupViewModel || item.richItemRenderer?.content?.shortsLockupViewModel;
  const shortsSources = slvm?.thumbnail?.sources;
  return Array.isArray(shortsSources) ? shortsSources : null;
}
/* @ytho-strip-end */

export function extractDeferredHomeRichGridItems(data, initialKeep = 8) {
  if (!isObj(data) || initialKeep < 1) return null;
  const tabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (!Array.isArray(tabs)) return null;
  let richGrid = null;
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i]?.tabRenderer;
    const rg = tab?.content?.richGridRenderer;
    if (!isObj(rg)) continue;
    if (tab.selected === true) {
      richGrid = rg;
      break;
    }
    if (!richGrid) richGrid = rg;
  }
  const contents = richGrid?.contents;
  if (!Array.isArray(contents) || contents.length <= initialKeep) return null;

  let nonContCount = 0;
  for (let i = 0; i < contents.length; i++) {
    if (contents[i]?.continuationItemRenderer === undefined) nonContCount += 1;
  }
  if (nonContCount <= initialKeep) return null;

  const initial = [];
  const deferred = [];
  const continuations = [];
  let kept = 0;
  for (let i = 0; i < contents.length; i++) {
    const item = contents[i];
    if (item?.continuationItemRenderer !== undefined) {
      continuations.push(item);
    } else if (kept < initialKeep && item?.richSectionRenderer === undefined) {
      initial.push(item);
      kept += 1;
    } else {
      deferred.push(item);
    }
  }
  if (deferred.length === 0) return null;

  contents.length = 0;
  for (let i = 0; i < initial.length; i++) contents.push(initial[i]);
  for (let i = 0; i < continuations.length; i++) contents.push(continuations[i]);
  return { richGrid, contents, deferred };
}

function ptSliceArrayLossless(arr, initialKeep, isSkippedForInitial = null) {
  if (!Array.isArray(arr) || arr.length <= initialKeep) return null;
  let nonContCount = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]?.continuationItemRenderer === undefined) nonContCount += 1;
  }
  if (nonContCount <= initialKeep) return null;

  const initial = [];
  const deferred = [];
  const continuations = [];
  let kept = 0;
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (item?.continuationItemRenderer !== undefined) {
      continuations.push(item);
    } else if (kept < initialKeep && !(isSkippedForInitial && isSkippedForInitial(item))) {
      initial.push(item);
      kept += 1;
    } else {
      deferred.push(item);
    }
  }
  if (initial.length === 0 || deferred.length === 0) return null;
  for (let i = 0; i < continuations.length; i++) deferred.push(continuations[i]);
  arr.length = 0;
  for (let i = 0; i < initial.length; i++) arr.push(initial[i]);
  return deferred;
}

function ptExtractFromSectionList(slr, initialItems, initialSections) {
  const sections = slr?.contents;
  if (!Array.isArray(sections) || sections.length === 0) return null;

  // 1. Playlist pages (/playlist?list=...): slice playlistVideoListRenderer.contents (often 50-200 items)
  for (let i = 0; i < sections.length; i++) {
    const isrContents = sections[i]?.itemSectionRenderer?.contents;
    if (!Array.isArray(isrContents)) continue;
    for (let j = 0; j < isrContents.length; j++) {
      const pvlr = isrContents[j]?.playlistVideoListRenderer;
      if (isObj(pvlr) && Array.isArray(pvlr.contents) && pvlr.contents.length > initialItems + 2) {
        const deferred = ptSliceArrayLossless(pvlr.contents, initialItems + 2);
        if (deferred) {
          return {
            kind: 'playlist',
            container: pvlr,
            contents: pvlr.contents,
            deferred,
            targetId: pvlr.targetId || null,
          };
        }
      }
    }
  }

  // 2. Primary itemSectionRenderer with many items (Search results, History day list, Subscriptions list, Channel lists)
  for (let i = 0; i < sections.length; i++) {
    const isr = sections[i]?.itemSectionRenderer;
    const isrContents = isr?.contents;
    if (!Array.isArray(isrContents) || isrContents.length <= initialItems + 2) continue;
    // Skip sections whose single child is a shelf/grid (handled at sectionList level below)
    let renderableCards = 0;
    for (let j = 0; j < isrContents.length; j++) {
      const it = isrContents[j];
      if (
        it?.videoRenderer !== undefined ||
        it?.lockupViewModel !== undefined ||
        it?.channelRenderer !== undefined ||
        it?.playlistRenderer !== undefined ||
        it?.gridVideoRenderer !== undefined ||
        it?.radioRenderer !== undefined ||
        it?.movieRenderer !== undefined ||
        it?.reelShelfRenderer !== undefined ||
        it?.shelfRenderer !== undefined
      ) {
        renderableCards += 1;
      }
    }
    if (renderableCards > initialItems + 2) {
      const deferred = ptSliceArrayLossless(isrContents, initialItems);
      if (deferred) {
        return {
          kind: 'itemSection',
          container: isr,
          contents: isrContents,
          deferred,
          targetId: isr.targetId || null,
        };
      }
    }
  }

  // 3. Multi-section feeds / Channel Home shelves / multi-day History / Explore / Trending
  const deferredSections = ptSliceArrayLossless(sections, initialSections);
  if (deferredSections) {
    return {
      kind: 'sectionList',
      container: slr,
      contents: sections,
      deferred: deferredSections,
      targetId: slr.targetId || null,
    };
  }
  return null;
}

export function extractDeferredColdPageItems(data, initialItems = 6, initialSections = 3) {
  if (!isObj(data) || initialItems < 1) return null;

  // 1. RichGrid browse routes (Home, Subscriptions grid, Channel Videos/Shorts/Live tabs)
  const rgPlan = extractDeferredHomeRichGridItems(data, initialItems);
  if (rgPlan && rgPlan.deferred.length > 0) {
    // Move any trailing continuationItemRenderers from contents onto end of deferred
    const movedConts = [];
    while (
      rgPlan.contents.length > 0 &&
      rgPlan.contents[rgPlan.contents.length - 1]?.continuationItemRenderer !== undefined
    ) {
      movedConts.unshift(rgPlan.contents.pop());
    }
    if (movedConts.length > 0) rgPlan.deferred.push(...movedConts);
    return {
      kind: 'richGrid',
      richGrid: rgPlan.richGrid,
      container: rgPlan.richGrid,
      contents: rgPlan.contents,
      deferred: rgPlan.deferred,
      targetId: rgPlan.richGrid?.targetId || null,
    };
  }

  // 2. Search results (/results)
  const searchSlr = data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer;
  if (isObj(searchSlr)) {
    const plan = ptExtractFromSectionList(searchSlr, initialItems, initialSections);
    if (plan) return plan;
  }

  // 3. Browse sectionListRenderer tabs (Channel Home, Playlists, History, Library, You, Trending, Explore, Gaming)
  const tabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(tabs)) {
    let selectedSlr = null;
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i]?.tabRenderer;
      const slr = tab?.content?.sectionListRenderer;
      if (!isObj(slr)) continue;
      if (tab.selected === true) {
        selectedSlr = slr;
        break;
      }
      if (!selectedSlr) selectedSlr = slr;
    }
    if (selectedSlr) {
      const plan = ptExtractFromSectionList(selectedSlr, initialItems, initialSections);
      if (plan) return plan;
    }
  }

  // 4. Top-level sectionListRenderer fallback
  if (isObj(data.contents?.sectionListRenderer)) {
    return ptExtractFromSectionList(data.contents.sectionListRenderer, initialItems, initialSections);
  }

  return null;
}

function stripWatchSidebarCardBloat(item, stripMovingThumbs) {
  if (!stripMovingThumbs || !isObj(item)) return 0;
  let removed = 0;
  const cvr = item.compactVideoRenderer;
  if (isObj(cvr) && cvr.richThumbnail !== undefined) {
    delete cvr.richThumbnail;
    removed += 1;
  }
  const lvm = item.lockupViewModel;
  const imgModel = lvm?.contentImage?.thumbnailViewModel;
  if (isObj(imgModel) && imgModel.hoverOverlay !== undefined) {
    delete imgModel.hoverOverlay;
    removed += 1;
  }
  return removed;
}

function stripWatchButtonBloat(btnObj, stripLottie) {
  if (!isObj(btnObj)) return 0;
  let removed = 0;
  if (btnObj.hint !== undefined) {
    delete btnObj.hint;
    removed += 1;
  }
  if (btnObj.hintRenderer !== undefined) {
    delete btnObj.hintRenderer;
    removed += 1;
  }
  if (stripLottie) {
    if (btnObj.lottieAnimationData !== undefined) { delete btnObj.lottieAnimationData; removed += 1; }
    if (btnObj.likeAnimationData !== undefined) { delete btnObj.likeAnimationData; removed += 1; }
    if (btnObj.animationData !== undefined) { delete btnObj.animationData; removed += 1; }
  }
  return removed;
}

function stripWatchPrimaryBloat(item, config) {
  if (!isObj(item)) return 0;
  const stripLottie = config?.disableLottieAnimations !== false;
  let removed = 0;
  const pir = item.videoPrimaryInfoRenderer;
  if (isObj(pir)) {
    const tlb = pir.videoActions?.menuRenderer?.topLevelButtons;
    if (Array.isArray(tlb)) {
      for (let i = 0; i < tlb.length; i++) {
        const b = tlb[i];
        if (!isObj(b)) continue;
        removed += stripWatchButtonBloat(b, stripLottie);
        const seg = b.segmentedLikeDislikeButtonViewModel;
        if (isObj(seg)) {
          removed += stripWatchButtonBloat(seg, stripLottie);
          const lb = seg.likeButtonViewModel?.likeButtonViewModel;
          const db = seg.dislikeButtonViewModel?.dislikeButtonViewModel;
          for (let j = 0; j < 2; j++) {
            const sub = j === 0 ? lb : db;
            if (!isObj(sub)) continue;
            removed += stripWatchButtonBloat(sub, stripLottie);
            const tb = sub.toggleButtonViewModel?.toggleButtonViewModel;
            if (isObj(tb)) {
              removed += stripWatchButtonBloat(tb, stripLottie);
              const defBm = tb.defaultButtonViewModel?.buttonViewModel;
              if (isObj(defBm)) removed += stripWatchButtonBloat(defBm, stripLottie);
              const togBm = tb.toggledButtonViewModel?.buttonViewModel;
              if (isObj(togBm)) removed += stripWatchButtonBloat(togBm, stripLottie);
            }
          }
        }
        if (isObj(b.buttonViewModel)) removed += stripWatchButtonBloat(b.buttonViewModel, stripLottie);
        if (isObj(b.buttonRenderer)) removed += stripWatchButtonBloat(b.buttonRenderer, stripLottie);
        if (isObj(b.toggleButtonRenderer)) removed += stripWatchButtonBloat(b.toggleButtonRenderer, stripLottie);
      }
    }
  }
  const sir = item.videoSecondaryInfoRenderer;
  if (isObj(sir)) {
    const subBtn = sir.subscribeButton;
    if (isObj(subBtn)) {
      removed += stripWatchButtonBloat(subBtn, stripLottie);
      if (isObj(subBtn.subscribeButtonRenderer)) removed += stripWatchButtonBloat(subBtn.subscribeButtonRenderer, stripLottie);
      if (isObj(subBtn.buttonRenderer)) removed += stripWatchButtonBloat(subBtn.buttonRenderer, stripLottie);
    }
  }
  return removed;
}

function trimListInPlace(arr, budget, stripMovingThumbs = false /* @ytho-strip-start */, thumbLists = null, maxThumbs = 0 /* @ytho-strip-end */) {
  let w = 0;
  let continuations = null;
  let keptCount = 0;
  let dropped = 0;
  const len = arr.length;
  let hasContinuation = false;
  for (let i = 0; i < len; i++) {
    if (arr[i]?.continuationItemRenderer !== undefined) {
      hasContinuation = true;
      break;
    }
  }

  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!isObj(item)) continue;
    if (item.continuationItemRenderer !== undefined) {
      if (!continuations) continuations = [item];
      else continuations.push(item);
      continue;
    }
    if (isPromotedItem(item)) {
      dropped += 1;
      continue;
    }
    const isStructural = isSidebarStructuralItem(item);
    if (!isStructural && hasContinuation && keptCount >= budget) {
      dropped += 1;
      continue;
    }
    if (!isStructural) keptCount += 1;
    dropped += stripWatchSidebarCardBloat(item, stripMovingThumbs);
    /* @ytho-strip-start */
    if (thumbLists && thumbLists.length < maxThumbs) {
      const list = ptExtractThumbListFromItem(item);
      if (list) thumbLists.push(list);
    }
    /* @ytho-strip-end */
    if (w !== i) arr[w] = item;
    w += 1;
  }

  if (!continuations && w === len) {
    return { dropped, used: keptCount };
  }
  if (continuations) {
    for (let i = 0; i < continuations.length; i++) {
      arr[w++] = continuations[i];
    }
  }
  arr.length = w;
  return { dropped, used: keptCount };
}

export function getWatchNextContainer(data) {
  const c = data?.contents;
  return isObj(c) ? c.twoColumnWatchNextResults || c.singleColumnWatchNextResults || null : null;
}

/* @ytho-strip-start */
export function getWatchNextCachedMeta(data) {
  return isObj(data) ? watchNextMetaCache.get(data) || null : null;
}

function extractCommentsTokenFromSection(isr) {
  if (!isr || (isr.targetId !== 'comments-section' && isr.sectionIdentifier !== 'comment-item-section')) return null;
  const items = isr.contents;
  if (!Array.isArray(items)) return null;
  for (let j = 0; j < items.length; j++) {
    const tok = items[j]?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (isStr(tok) && tok.length > 8) return tok;
  }
  return null;
}

export function extractCommentsTokenFromWatchNext(data) {
  if (isObj(data)) {
    const cached = watchNextMetaCache.get(data);
    if (cached) return cached.commentsToken;
  }
  const contents = getWatchNextContainer(data)?.results?.results?.contents;
  if (!Array.isArray(contents)) return null;
  for (let i = contents.length - 1; i >= 0; i--) {
    const tok = extractCommentsTokenFromSection(contents[i]?.itemSectionRenderer);
    if (tok) return tok;
  }
  return null;
}
/* @ytho-strip-end */

export function trimWatchNextObject(data, config, options = null) {
  let uiTrimmed = stripTopLevelAds(data) + stripCinematicEffects(data, config);
  if (Array.isArray(data.onResponseReceivedActions)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedActions);
  }
  if (Array.isArray(data.onResponseReceivedEndpoints)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedEndpoints);
  }
  /* @ytho-strip-start */
  let avatarList = null;
  let commentsToken = null;
  const thumbLists = [];
  const maxThumbs = 4;
  /* @ytho-strip-end */
  const stripMovingThumbs = (config?.maxInlinePreviewPlayers ?? 0) === 0;

  const wnContainer = getWatchNextContainer(data);
  const primaryResults = wnContainer?.results?.results;
  if (primaryResults && Array.isArray(primaryResults.contents)) {
    const pArr = primaryResults.contents;
    let pw = 0;
    const pLen = pArr.length;
    for (let i = 0; i < pLen; i++) {
      const item = pArr[i];
      if (!isCommercialShelfItem(item)) {
        uiTrimmed += stripWatchPrimaryBloat(item, config);
        /* @ytho-strip-start */
        if (!avatarList) {
          const thumbs = item?.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer?.thumbnail?.thumbnails;
          if (Array.isArray(thumbs) && thumbs.length > 0) avatarList = thumbs;
        }
        if (!commentsToken && item?.itemSectionRenderer) {
          const tok = extractCommentsTokenFromSection(item.itemSectionRenderer);
          if (tok) commentsToken = tok;
        }
        /* @ytho-strip-end */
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
          const res = trimListInPlace(item.itemSectionRenderer.contents, remainingBudget, stripMovingThumbs /* @ytho-strip-start */, thumbLists, maxThumbs /* @ytho-strip-end */);
          if (res.dropped > 0) uiTrimmed += res.dropped;
          remainingBudget = Math.max(0, remainingBudget - res.used);
        } else {
          uiTrimmed += stripWatchSidebarCardBloat(item, stripMovingThumbs);
          /* @ytho-strip-start */
          if (thumbLists.length < maxThumbs) {
            const list = ptExtractThumbListFromItem(item);
            if (list) thumbLists.push(list);
          }
          /* @ytho-strip-end */
        }
        if (rw !== i) results[rw] = item;
        rw += 1;
      }
      if (rw !== rLen) results.length = rw;
    } else {
      const res = trimListInPlace(results, maxItems, stripMovingThumbs /* @ytho-strip-start */, thumbLists, maxThumbs /* @ytho-strip-end */);
      if (res.dropped > 0) uiTrimmed += res.dropped;
    }
  }

  /* @ytho-strip-start */
  watchNextMetaCache.set(data, { avatarList, thumbLists, commentsToken });
  /* @ytho-strip-end */
  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed /* @ytho-strip-start */, avatarList, thumbLists, commentsToken /* @ytho-strip-end */ };
}

export function trimInitialDataObject(data, config) {
  if (!config?.enabled || !isObj(data)) return { trimmedItems: 0 };
  if (config.trimWatchPayload === false) return { trimmedItems: stripCinematicEffects(data, config) };
  return {
    trimmedItems: (getWatchNextContainer(data) ? trimWatchNextObject(data, config, { coldInitial: true }) : stripAdsFromFeedData(data, config)).trimmedItems,
  };
}
