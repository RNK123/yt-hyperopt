import { isFn, isObj } from '../dom-helpers.js';
import { poEnsureWritableSlot, poHasOwn, poResetRenderJob } from './cold-feed-helpers.js';
import { WATCH_UI_EXPANDED_VIS } from './watch-panels.js';

export const WATCH_META_ADS_SLOT = 'videoPrimaryInfoRenderer.videoActionsDuringAds';
export const WATCH_UI_MICROFORMAT_SLOT = 'playerData.microformat';

let watchUiSetsCache = null;
export function getWatchUiSets() {
  if (watchUiSetsCache) return watchUiSetsCache;
  const s = (a) => new Set(a);
  return (watchUiSetsCache = {
    panelSlots: s(['engagementPanels', 'inlineEngagementPanels']),
    hiddenFlexySlots: s(['info', 'meta', 'fixedSideMenu']),
    deferredAdSlots: s(['playerAds', 'data.survey', 'merchandise', 'ticketShelf', 'ticket', 'offerModule', 'donation', 'shoppingTimelyShelf', 'clarifyBox']),
    cardDeadPreviewSlots: s(['movingThumbnail', 'inlinePlayback', 'hoverOverlays']),
    cardDeadPreviewCids: s(['mouseover-overlay', 'hover-overlays']),
    flexyPromoteSlots: s(['watchMetadata', 'primary', 'secondary', 'related', 'watchNextResults', 'secondaryResults', 'videoPrimaryInfo', 'videoSecondaryInfo', 'commentsEntryPointTeaser']),
    flexyPromoteCids: s(['watch-metadata', 'above-the-fold', 'primary', 'primary-inner', 'secondary', 'secondary-inner', 'related']),
    metaPromoteSlots: s(['videoPrimaryInfoRenderer.videoActions', 'videoSecondaryInfoRenderer.subscribeButton', 'commentsEntryPointHeaderRenderer', 'title', 'videoPrimaryInfoRenderer', 'videoPrimaryInfoRenderer.title', 'videoPrimaryInfoRenderer.viewCount', 'videoSecondaryInfoRenderer', 'videoSecondaryInfoRenderer.owner', 'owner', 'videoOwner', 'description', 'topRow', 'bottomRow', 'aboveTheFold', 'actions', 'subscribeButton', 'commentTeaser']),
    metaPromoteCids: s(['menu', 'subscribe-button', 'title', 'owner', 'top-row', 'bottom-row', 'description', 'description-inner', 'actions', 'actions-inner', 'comment-teaser']),
    structuredDescSlots: s(['stampedItems', 'videoSummary', 'merchShelf', 'ticketShelf']),
    panelOpenActions: s(['changeEngagementPanelVisibilityAction', 'showEngagementPanelEndpoint', 'scrollToEngagementPanelCommand', 'updateEngagementPanelContentCommand', 'yt-show-engagement-panel', 'yt-toggle-engagement-panel', 'yt-change-engagement-panel-visibility-action', 'yt-scroll-to-engagement-panel-command', 'yt-activate-engagement-panel', 'yt-update-engagement-panel-action', 'yt-update-engagement-panel-content-command', 'yt-live-chat-toggle', 'yt-set-live-chat-collapsed', 'yt-show-playlist-panel']),
    panelCids: s(['panels', 'inline-panels']),
  });
}

export function flexyHasVisibleFullBleedPanels(ctrl, host) {
  if (ctrl?.liveChatPresentAndExpanded || ctrl?.fixedPanelExpanded || ctrl?.engagementPanelExpanded ||
    ctrl?.panelExpanded || ctrl?.isCommentsPanelVisible || ctrl?.watchNextPanelExpanded) return true;
  if (watchUiHasExpandedPanelDom(ctrl, host, 'panels') || watchUiHasExpandedPanelDom(ctrl, host, 'inline-panels')) return true;
  const chat = ctrl?.$?.['chat-container'];
  return Boolean(isFn(chat?.querySelector) ? chat.querySelector('ytd-live-chat-frame:not([collapsed]):not([hidden])')
    : (isFn(host?.querySelector) && host.querySelector('#chat-container ytd-live-chat-frame:not([collapsed]):not([hidden])')));
}

export function flexyFlushDeferredPanelsLocation(ctrl) {
  const snap = ctrl?.__ythoFsPanelsDeferred;
  if (!snap) return false;
  ctrl.__ythoFsPanelsDeferred = null;
  if (isFn(snap.orig)) { snap.orig.call(ctrl); return true; }
  return false;
}

export function watchUiMarkOwn(obj, key) {
  if (!isObj(obj) || poHasOwn(obj, key)) return false;
  try { Object.defineProperty(obj, key, { value: true, configurable: true }); } catch {}
  return true;
}

export function watchUiHasExpandedPanelData(val) {
  if (!val) return false;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) if (val[i]?.engagementPanelSectionListRenderer?.visibility === WATCH_UI_EXPANDED_VIS) return true;
    return false;
  }
  return val?.engagementPanelSectionListRenderer?.visibility === WATCH_UI_EXPANDED_VIS;
}

export function watchUiGetHost(doc, cachedHost = null) {
  if (cachedHost && cachedHost.isConnected !== false) return cachedHost;
  return isFn(doc?.querySelector) ? (doc.querySelector('ytd-watch-flexy, ytd-watch-grid') || null) : null;
}

export function watchUiQueryExpandedPanel(root, expandedVis = WATCH_UI_EXPANDED_VIS) {
  if (!root || !isFn(root.querySelector)) return null;
  return root.querySelector(`ytd-engagement-panel-section-list-renderer[visibility="${expandedVis}"]`) || null;
}

export function watchUiHasExpandedPanelDom(ctrl, host, cid) {
  if (!cid) return false;
  const container = ctrl?.$?.[cid] || (isFn(host?.querySelector) ? host.querySelector(`#${cid}`) : null);
  return Boolean(container && isFn(container.querySelector) && container.querySelector(`[visibility="${WATCH_UI_EXPANDED_VIS}"]`));
}

export function watchUiIsContainerHidden(ctrl, host, cid) {
  if (!cid) return false;
  const el = ctrl?.$?.[cid] || (isFn(host?.querySelector) ? host.querySelector(`#${cid}`) : null);
  return Boolean(el && el.hidden === true);
}

export function watchUiPromoteSlot(ctrl, prop) {
  const slot = poEnsureWritableSlot(ctrl, prop);
  if (!slot) return null;
  const hasLowInit = typeof slot.initialRenderPriority === 'number' && slot.initialRenderPriority < 4;
  const hasLowRender = typeof slot.renderPriority === 'number' && slot.renderPriority < 4;
  if (hasLowInit || hasLowRender) {
    if (hasLowInit || slot.initialRenderPriority === undefined) slot.initialRenderPriority = 4;
    if (hasLowRender || slot.renderPriority === undefined) slot.renderPriority = 4;
  }
  return slot;
}

export function watchUiDeferSlot(ctrl, prop, cid, prioMap, forceSlotWrite = false) {
  if (!cid) return;
  const slot = poEnsureWritableSlot(ctrl, prop);
  if (!slot) return;
  if (forceSlotWrite || prioMap[cid] !== 0) {
    delete slot.initialRenderPriority;
    slot.renderPriority = 0;
    if (prioMap[cid] !== 0) { poResetRenderJob(ctrl, cid); prioMap[cid] = 0; }
  }
}

export function watchUiFlushPendingCid(ctrl, cid, origApply) {
  const pending = ctrl?.__ythoPendingStamp;
  if (!pending || !pending.has(cid)) return false;
  const entry = pending.get(cid);
  pending.delete(cid);
  const slot = poEnsureWritableSlot(ctrl, entry.prop);
  if (slot) { delete slot.initialRenderPriority; slot.renderPriority = undefined; }
  poResetRenderJob(ctrl, cid);
  if (ctrl?.__ythoJobPrio) delete ctrl.__ythoJobPrio[cid];
  origApply.call(ctrl, entry.prop, entry.cid, entry.rec);
  return true;
}

export function watchUiFlushAllPending(ctrl, origApply, filterCids = null) {
  const pending = ctrl?.__ythoPendingStamp;
  if (!pending || pending.size === 0) return;
  const cids = filterCids || Array.from(pending.keys());
  for (let i = 0; i < cids.length; i++) watchUiFlushPendingCid(ctrl, cids[i], origApply);
}
