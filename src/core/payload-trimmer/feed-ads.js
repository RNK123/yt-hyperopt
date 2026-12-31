import { isObj } from '../dom-helpers.js';
import {
  isHomeFeedBrowseData,
  isLowViewRecommendation,
  shouldFilterContinuationAction,
} from './low-view-filter.js';

export const ptMkSet = (s) => new Set(s.split(' '));
export * from './deferred-feed.js';

const PT_HAS_OWN = Object.prototype.hasOwnProperty;
const WATCH_NEXT_AD_KEYS = ['playerAds', 'adSlots', 'adPlacements'];
export const PROMOTED_ITEM_KEY_SET = ptMkSet(
  'adSlotRenderer adSlotViewModel promotedSparklesWebRenderer compactPromotedVideoRenderer compactPromotedItemRenderer inFeedAdLayoutRenderer inFeedAdLayoutViewModel statementBannerRenderer merchandiseShelfRenderer ticketShelfRenderer brandVideoShelfRenderer feedNudgeRenderer inlineSurveyRenderer actionCompanionAdRenderer imageCompanionAdRenderer'
);
export const AD_PANEL_RE = /shopping_panel|product-item|engagement-panel-ads|ad-slot|PAproduct_list|merchandise|promoted-sparkles|offers-panel/i;

export const FEED_AD_KEY_SET = ptMkSet(
  'adSlotRenderer adSlotViewModel promotedSparklesWebRenderer displayAdRenderer bannerPromoRenderer statementBannerRenderer brandVideoSingletonRenderer primetimePromoRenderer mealbarPromoRenderer compactPromotedVideoRenderer compactPromotedItemRenderer inFeedAdLayoutRenderer inFeedAdLayoutViewModel adInlinePlaybackMetaBlock pageTopAdLayoutRenderer carouselAdRenderer videoMastheadAdV3Renderer premiumSpotlightBannerRenderer adBadgeViewModel adButtonViewModel adDisclosureBannerViewModel inlineSurveyRenderer searchPyvRenderer promotedVideoRenderer promotedSparklesTextSearchRenderer brandVideoShelfRenderer merchandiseShelfRenderer ticketShelfRenderer actionCompanionAdRenderer imageCompanionAdRenderer feedNudgeRenderer defaultPromoPanelRenderer compactTextPromoRenderer imageBannerViewModel statementBannerViewModel bannerPromoViewModel feedNudgeViewModel promoBannerViewModel brandVideoSingletonViewModel enforcementMessageViewModel bkaEnforcementMessageViewModel'
);

export const INFO_PANEL_KEY_SET = ptMkSet(
  'infoPanel infoPanelRenderer infoPanelContainerRenderer infoPanelContentRenderer infoPanelSectionRenderer infoPanelViewModel infoPanelContainerViewModel clarificationRenderer clarificationCardRenderer knowledgePanelRenderer knowledgePanelContentRenderer emergencyOneboxRenderer'
);

export const INFO_PANEL_SUBSTRING_RE = /infoPanel|clarificationRenderer|knowledgePanelRenderer|emergencyOneboxRenderer|clarificationCardRenderer|knowledgePanelContentRenderer/;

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
    if (PT_HAS_OWN.call(obj, k) && FEED_AD_KEY_SET.has(k) && obj[k] !== undefined) return true;
  }
  return false;
}

function hasInfoPanelKey(obj) {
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
    if (PT_HAS_OWN.call(obj, k) && INFO_PANEL_KEY_SET.has(k) && obj[k] !== undefined) return true;
  }
  return false;
}

function isInfoPanelItem(item) {
  if (!isObj(item)) return false;
  const rich = item.richItemRenderer;
  if (rich !== undefined) {
    const c = rich?.content;
    return Boolean(c && (hasInfoPanelKey(c) || (c.feedEntryRenderer?.item && hasInfoPanelKey(c.feedEntryRenderer.item))));
  }
  if (hasInfoPanelKey(item)) return true;
  const sec = item.richSectionRenderer;
  if (sec !== undefined) return Boolean(sec?.content && hasInfoPanelKey(sec.content));
  const itemSecContents = item.itemSectionRenderer?.contents;
  return Array.isArray(itemSecContents) && itemSecContents.length === 1 && hasInfoPanelKey(itemSecContents[0]);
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

function stripAdsFromArrayInPlace(arr, lowViewCfg = null, stripAds = true, stripInfo = false) {
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  let w = 0;
  const len = arr.length;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!((stripAds && isFeedAdItem(item)) || (stripInfo && isInfoPanelItem(item)) || (lowViewCfg && isLowViewRecommendation(item, lowViewCfg)))) {
      if (w !== i) arr[w] = item;
      w += 1;
    }
  }
  if (w === len) return 0;
  arr.length = w;
  return len - w;
}

function stripAdsFromSectionListInPlace(sections, lowViewCfg = null, stripAds = true, stripInfo = false) {
  if (!Array.isArray(sections) || sections.length === 0) return 0;
  let w = 0;
  let totalRemoved = 0;
  const len = sections.length;
  for (let i = 0; i < len; i++) {
    const item = sections[i];
    if ((stripAds && isFeedAdItem(item)) || (stripInfo && isInfoPanelItem(item)) || (lowViewCfg && isLowViewRecommendation(item, lowViewCfg))) {
      totalRemoved += 1;
      continue;
    }
    const sec = item?.itemSectionRenderer;
    if (sec && Array.isArray(sec.contents)) {
      const secRemoved = stripAdsFromArrayInPlace(sec.contents, lowViewCfg, stripAds, stripInfo);
      if (secRemoved > 0) {
        totalRemoved += secRemoved;
        if (sec.contents.length === 0) continue;
      }
    }
    const row = item?.richGridRow;
    if (row && Array.isArray(row.contents)) {
      const rowRemoved = stripAdsFromArrayInPlace(row.contents, lowViewCfg, stripAds, stripInfo);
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

function stripAdsFromRichGrid(richGrid, lowViewCfg = null, stripAds = true, stripInfo = false) {
  if (!isObj(richGrid)) return 0;
  let removed = 0;
  if (stripAds) {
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
  }
  const contents = richGrid.contents;
  if (Array.isArray(contents) && contents.length > 0) {
    // A feed nudge may be YouTube's only explanation for an empty home feed.
    // Keep it when no other non-promotional content is available (single-pass).
    let hasNonAdContent = false;
    let keptNudges = 0;
    let w = 0;
    const len = contents.length;
    for (let i = 0; i < len; i++) {
      const entry = contents[i];
      if (stripAds && entry?.richSectionRenderer?.content?.feedNudgeRenderer !== undefined) {
        if (hasNonAdContent) {
          removed += 1;
          continue;
        }
        keptNudges += 1;
        if (w !== i) contents[w] = entry;
        w += 1;
        continue;
      }
      if ((stripAds && isFeedAdItem(entry)) || (stripInfo && isInfoPanelItem(entry)) || (lowViewCfg && isLowViewRecommendation(entry, lowViewCfg))) {
        removed += 1;
        continue;
      }
      if (entry?.continuationItemRenderer === undefined) {
        hasNonAdContent = true;
      }
      const row = entry?.richGridRow;
      if (row && Array.isArray(row.contents)) {
        const rowRemoved = stripAdsFromArrayInPlace(row.contents, lowViewCfg, stripAds, stripInfo);
        if (rowRemoved > 0) {
          removed += rowRemoved;
          if (row.contents.length === 0) continue;
        }
      }
      const shelf = entry?.richSectionRenderer?.content?.richShelfRenderer;
      if (shelf && Array.isArray(shelf.contents)) {
        const shelfRemoved = stripAdsFromArrayInPlace(shelf.contents, lowViewCfg, stripAds, stripInfo);
        if (shelfRemoved > 0) {
          removed += shelfRemoved;
          if (shelf.contents.length === 0) continue;
        }
      }
      if (w !== i) contents[w] = entry;
      w += 1;
    }
    if (stripAds && keptNudges > 0 && hasNonAdContent) {
      let nw = 0;
      for (let i = 0; i < w; i++) {
        const entry = contents[i];
        if (entry?.richSectionRenderer?.content?.feedNudgeRenderer !== undefined) {
          removed += 1;
          continue;
        }
        if (nw !== i) contents[nw] = entry;
        nw += 1;
      }
      w = nw;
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

const INFO_PANEL_ENGAGEMENT_RE = /info.?panel|clarification|knowledge.?panel|emergency.?onebox/i;
function stripAdEngagementPanels(data, stripAds = true, stripInfo = false) {
  const panels = data?.engagementPanels;
  if (!Array.isArray(panels) || panels.length === 0) return 0;
  let w = 0;
  const len = panels.length;
  for (let i = 0; i < len; i++) {
    const panel = panels[i];
    const r = panel?.engagementPanelSectionListRenderer;
    const id = r ? r.panelIdentifier || r.targetId || '' : '';
    const isAd = stripAds && Boolean(id && AD_PANEL_RE.test(id));
    const isInfo = stripInfo && Boolean(id && INFO_PANEL_ENGAGEMENT_RE.test(id));
    const isInfoContent = stripInfo && isObj(r) && hasInfoPanelKey(r);
    if (!(isAd || isInfo || isInfoContent)) {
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

function stripPromoActionsInPlace(actions, config = null, opts = null, stripAds = true, stripInfo = false) {
  if (!Array.isArray(actions) || actions.length === 0) return 0;
  let w = 0;
  let removed = 0;
  const len = actions.length;
  for (let i = 0; i < len; i++) {
    const act = actions[i];
    const popup = act?.openPopupAction?.popup;
    if (stripAds && popup && hasFeedAdKey(popup)) {
      removed += 1;
      continue;
    }
    const lowViewCfg = config?.hideLowViewRecs && shouldFilterContinuationAction(act, opts) ? config : null;
    if (stripAds || lowViewCfg || stripInfo) {
      const contItems = act?.appendContinuationItemsAction?.continuationItems;
      if (Array.isArray(contItems)) {
        removed += stripAdsFromSectionListInPlace(contItems, lowViewCfg, stripAds, stripInfo);
      }
      const reloadItems = act?.reloadContinuationItemsCommand?.continuationItems;
      if (Array.isArray(reloadItems)) {
        removed += stripAdsFromSectionListInPlace(reloadItems, lowViewCfg, stripAds, stripInfo);
      }
    }
    if (w !== i) actions[w] = act;
    w += 1;
  }
  if (w !== len) actions.length = w;
  return removed;
}

export function isShortsAdEntry(entry) {
  if (!isObj(entry)) return false;
  if (entry.isAd === true || entry.adSlotRenderer !== undefined || entry.adSlotViewModel !== undefined) return true;
  const cmd = entry.command;
  if (isObj(cmd)) {
    if (cmd.adSlotRenderer !== undefined || cmd.adSlotViewModel !== undefined) return true;
    const rwe = cmd.reelWatchEndpoint;
    if (isObj(rwe) && (rwe.adClientParams?.isAd || rwe.isAd === true || rwe.adSlotRenderer !== undefined)) {
      return true;
    }
  }
  const directRwe = entry.reelWatchEndpoint;
  return Boolean(
    isObj(directRwe) &&
      (directRwe.adClientParams?.isAd || directRwe.isAd === true || directRwe.adSlotRenderer !== undefined)
  );
}

function stripShortsAdsFromEntriesInPlace(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  let w = 0;
  const len = entries.length;
  for (let i = 0; i < len; i++) {
    const entry = entries[i];
    if (!isShortsAdEntry(entry)) {
      if (w !== i) entries[w] = entry;
      w += 1;
    }
  }
  if (w === len) return 0;
  entries.length = w;
  return len - w;
}

export function stripAdsFromFeedData(data, config, opts = null) {
  const stripAds = config?.trimWatchPayload !== false;
  const stripInfo = config?.hideInfoPanels !== false;
  const lowViewHomeCfg = config?.hideLowViewRecs && isHomeFeedBrowseData(data, opts) ? config : null;
  let uiTrimmed = stripCinematicEffects(data, config);
  if (stripAds) uiTrimmed += stripTopLevelAds(data);
  if (stripAds || stripInfo) uiTrimmed += stripAdEngagementPanels(data, stripAds, stripInfo);

  if (stripAds) {
    if (Array.isArray(data.entries)) {
      uiTrimmed += stripShortsAdsFromEntriesInPlace(data.entries);
    }
    if (isObj(data.reelWatchSequenceResponse)) {
      uiTrimmed += stripTopLevelAds(data.reelWatchSequenceResponse);
      if (Array.isArray(data.reelWatchSequenceResponse.entries)) {
        uiTrimmed += stripShortsAdsFromEntriesInPlace(data.reelWatchSequenceResponse.entries);
      }
    }
  }

  if (Array.isArray(data.onResponseReceivedActions)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedActions, config, opts, stripAds, stripInfo);
  }
  if (Array.isArray(data.onResponseReceivedCommands)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedCommands, config, opts, stripAds, stripInfo);
  }
  if (Array.isArray(data.onResponseReceivedEndpoints)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedEndpoints, config, opts, stripAds, stripInfo);
  }

  const browseTabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(browseTabs) && (stripAds || lowViewHomeCfg || stripInfo)) {
    for (let i = 0; i < browseTabs.length; i++) {
      const content = browseTabs[i]?.tabRenderer?.content;
      if (!isObj(content)) continue;
      if (content.richGridRenderer) uiTrimmed += stripAdsFromRichGrid(content.richGridRenderer, lowViewHomeCfg, stripAds, stripInfo);
      const slr = content.sectionListRenderer;
      if (slr && Array.isArray(slr.contents)) uiTrimmed += stripAdsFromSectionListInPlace(slr.contents, lowViewHomeCfg, stripAds, stripInfo);
    }
  }

  if (stripAds || stripInfo) {
    const searchRes = data.contents?.twoColumnSearchResultsRenderer;
    if (isObj(searchRes)) {
      const primarySlr = searchRes.primaryContents?.sectionListRenderer;
      if (primarySlr && Array.isArray(primarySlr.contents)) {
        uiTrimmed += stripAdsFromSectionListInPlace(primarySlr.contents, null, stripAds, stripInfo);
      }
      const secondaryScr = searchRes.secondaryContents?.secondarySearchContainerRenderer;
      if (secondaryScr && Array.isArray(secondaryScr.contents)) {
        uiTrimmed += stripAdsFromArrayInPlace(secondaryScr.contents, null, stripAds, stripInfo);
      }
    }
  }

  const topSlr = data.contents?.sectionListRenderer;
  if (topSlr && Array.isArray(topSlr.contents) && (stripAds || lowViewHomeCfg || stripInfo)) {
    uiTrimmed += stripAdsFromSectionListInPlace(topSlr.contents, lowViewHomeCfg, stripAds, stripInfo);
  }

  const stpTrimmed = stripAds ? stripServiceTrackingParams(data, config) : 0;
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed };
}

const isPromotedItem = (item) =>
  isObj(item) &&
  item.compactVideoRenderer === undefined &&
  item.lockupViewModel === undefined &&
  hasKeyInSet(item, PROMOTED_ITEM_KEY_SET);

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

function trimListInPlace(arr, budget, stripMovingThumbs = false, lowViewCfg = null, stripAds = true, stripInfo = false) {
  let w = 0;
  let continuations = null;
  let keptCount = 0;
  let dropped = 0;
  let infoDropped = 0;
  const len = arr.length;
  let hasContinuation = false;
  if (stripAds) {
    for (let i = 0; i < len; i++) {
      if (arr[i]?.continuationItemRenderer !== undefined) {
        hasContinuation = true;
        break;
      }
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
    if (stripInfo && isInfoPanelItem(item)) {
      infoDropped += 1;
      dropped += 1;
      continue;
    }
    if ((stripAds && isPromotedItem(item)) || (lowViewCfg && isLowViewRecommendation(item, lowViewCfg))) {
      dropped += 1;
      continue;
    }
    const isStructural = isSidebarStructuralItem(item);
    if (stripAds && !isStructural && hasContinuation && keptCount >= budget) {
      dropped += 1;
      continue;
    }
    if (!isStructural) keptCount += 1;
    if (stripAds) dropped += stripWatchSidebarCardBloat(item, stripMovingThumbs);
    if (w !== i) arr[w] = item;
    w += 1;
  }

  if (!continuations && w === len) {
    return { dropped, used: keptCount, infoDropped };
  }
  if (continuations) {
    for (let i = 0; i < continuations.length; i++) {
      arr[w++] = continuations[i];
    }
  }
  arr.length = w;
  return { dropped, used: keptCount, infoDropped };
}

export function getWatchNextContainer(data) {
  const c = data?.contents;
  return isObj(c) ? c.twoColumnWatchNextResults || c.singleColumnWatchNextResults || null : null;
}

export function trimWatchNextObject(data, config) {
  const stripAds = config?.trimWatchPayload !== false;
  const stripInfo = config?.hideInfoPanels !== false;
  const lowViewCfg = config?.hideLowViewRecs ? config : null;
  let uiTrimmed = (stripAds ? stripTopLevelAds(data) : 0) + stripCinematicEffects(data, config);
  const watchOpts = { isWatchPath: true };
  if (Array.isArray(data.onResponseReceivedActions)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedActions, config, watchOpts, stripAds, stripInfo);
  }
  if (Array.isArray(data.onResponseReceivedEndpoints)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedEndpoints, config, watchOpts, stripAds, stripInfo);
  }
  const stripMovingThumbs = stripAds && (config?.maxInlinePreviewPlayers ?? 0) === 0;

  const wnContainer = getWatchNextContainer(data);
  if (stripAds || stripInfo) {
    const primaryResults = wnContainer?.results?.results;
    if (primaryResults && Array.isArray(primaryResults.contents)) {
      const pArr = primaryResults.contents;
      let pw = 0;
      const pLen = pArr.length;
      let dropped = 0;
      for (let i = 0; i < pLen; i++) {
        const item = pArr[i];
        if (stripInfo && isInfoPanelItem(item)) { dropped += 1; continue; }
        if (stripAds && isCommercialShelfItem(item)) { dropped += 1; continue; }
        if (stripAds) uiTrimmed += stripWatchPrimaryBloat(item, config);
        if (pw !== i) pArr[pw] = item;
        pw += 1;
      }
      if (pw !== pLen) {
        pArr.length = pw;
        uiTrimmed += dropped;
      }
    }
    const overlayRenderer = data.playerOverlays?.playerOverlayRenderer;
    if (overlayRenderer) {
      if (stripAds && overlayRenderer.productsInVideoOverlayRenderer !== undefined) {
        delete overlayRenderer.productsInVideoOverlayRenderer;
        uiTrimmed += 1;
      }
      if (stripInfo) {
        if (overlayRenderer.infoPanel !== undefined) {
          delete overlayRenderer.infoPanel;
          uiTrimmed += 1;
        }
        for (const k in overlayRenderer) {
          if (INFO_PANEL_KEY_SET.has(k) && overlayRenderer[k] !== undefined) {
            delete overlayRenderer[k];
            uiTrimmed += 1;
          }
        }
      }
    }

    uiTrimmed += stripAdEngagementPanels(data, stripAds, stripInfo);
  }

  const secObj = wnContainer?.secondaryResults?.secondaryResults;
  if (secObj && Array.isArray(secObj.results) && (stripAds || lowViewCfg || stripInfo)) {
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
        if ((stripAds && isPromotedItem(item)) || (lowViewCfg && isLowViewRecommendation(item, lowViewCfg)) || (stripInfo && isInfoPanelItem(item))) {
          uiTrimmed += 1;
          continue;
        }
        if (Array.isArray(item.itemSectionRenderer?.contents)) {
          const res = trimListInPlace(item.itemSectionRenderer.contents, remainingBudget, stripMovingThumbs, lowViewCfg, stripAds, stripInfo);
          if (res.dropped > 0) uiTrimmed += res.dropped;
          remainingBudget = Math.max(0, remainingBudget - res.used);
          if (item.itemSectionRenderer.contents.length === 0 && (res.infoDropped || 0) > 0) {
            uiTrimmed += 1;
            continue;
          }
        } else if (stripAds) {
          uiTrimmed += stripWatchSidebarCardBloat(item, stripMovingThumbs);
        }
        if (rw !== i) results[rw] = item;
        rw += 1;
      }
      if (rw !== rLen) results.length = rw;
    } else {
      const res = trimListInPlace(results, maxItems, stripMovingThumbs, lowViewCfg, stripAds, stripInfo);
      if (res.dropped > 0) uiTrimmed += res.dropped;
    }
  }

  const stpTrimmed = stripAds ? stripServiceTrackingParams(data, config) : 0;
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed };
}

export function trimInitialDataObject(data, config, opts = null) {
  if (!config?.enabled || !isObj(data)) return { trimmedItems: 0 };
  if (config.trimWatchPayload === false && !config.hideLowViewRecs && config.hideInfoPanels === false) {
    return { trimmedItems: stripCinematicEffects(data, config) };
  }
  return {
    trimmedItems: (getWatchNextContainer(data) ? trimWatchNextObject(data, config) : stripAdsFromFeedData(data, config, opts)).trimmedItems,
  };
}
