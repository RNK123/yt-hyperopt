import { attachFullscreenListeners, bumpDeadline, isFn, isObj, onSharedEvent } from '../dom-helpers.js';
import { createWatchCommentsHelpers } from './watch-comments.js';
import { poEnsureWritableSlot, poHasOwn, poResetRenderJob, registerColdFeedPatches } from './cold-feed.js';
import { WATCH_UI_EXPANDED_VIS, createActivePanelItemSync } from './watch-panels.js';

const WATCH_UI_FS_POLISH_WINDOW_MS = 32;

const WATCH_META_ADS_SLOT = 'videoPrimaryInfoRenderer.videoActionsDuringAds';
const WATCH_UI_MICROFORMAT_SLOT = 'playerData.microformat';
let watchUiSetsCache = null;
function getWatchUiSets() {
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
export function poMarkWrapped(fn) {
  try { fn.__ytHyperOptWrapped = true; } catch { try { Object.defineProperty(fn, '__ytHyperOptWrapped', { value: true }); } catch {} }
  return fn;
}

function flexyHasVisibleFullBleedPanels(ctrl, host) {
  if (ctrl?.liveChatPresentAndExpanded || ctrl?.fixedPanelExpanded || ctrl?.engagementPanelExpanded ||
    ctrl?.panelExpanded || ctrl?.isCommentsPanelVisible || ctrl?.watchNextPanelExpanded) return true;
  if (watchUiHasExpandedPanelDom(ctrl, host, 'panels') || watchUiHasExpandedPanelDom(ctrl, host, 'inline-panels')) return true;
  const chat = ctrl?.$?.['chat-container'];
  return Boolean(isFn(chat?.querySelector) ? chat.querySelector('ytd-live-chat-frame:not([collapsed]):not([hidden])')
    : (isFn(host?.querySelector) && host.querySelector('#chat-container ytd-live-chat-frame:not([collapsed]):not([hidden])')));
}

function flexyFlushDeferredPanelsLocation(ctrl) {
  const snap = ctrl?.__ythoFsPanelsDeferred;
  if (!snap) return false;
  ctrl.__ythoFsPanelsDeferred = null;
  if (isFn(snap.orig)) { snap.orig.call(ctrl); return true; }
  return false;
}

function watchUiMarkOwn(obj, key) {
  if (!isObj(obj) || poHasOwn(obj, key)) return false;
  try { Object.defineProperty(obj, key, { value: true, configurable: true }); } catch {}
  return true;
}

function watchUiHasExpandedPanelData(val) {
  if (!val) return false;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) if (val[i]?.engagementPanelSectionListRenderer?.visibility === WATCH_UI_EXPANDED_VIS) return true;
    return false;
  }
  return val?.engagementPanelSectionListRenderer?.visibility === WATCH_UI_EXPANDED_VIS;
}

function watchUiHasExpandedPanelDom(ctrl, host, cid) {
  if (!cid) return false;
  const container = ctrl?.$?.[cid] || (isFn(host?.querySelector) ? host.querySelector(`#${cid}`) : null);
  return Boolean(container && isFn(container.querySelector) && container.querySelector(`[visibility="${WATCH_UI_EXPANDED_VIS}"]`));
}

function watchUiIsContainerHidden(ctrl, host, cid) {
  if (!cid) return false;
  const el = ctrl?.$?.[cid] || (isFn(host?.querySelector) ? host.querySelector(`#${cid}`) : null);
  return Boolean(el && el.hidden === true);
}

function watchUiPromoteSlot(ctrl, prop) {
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

function watchUiDeferSlot(ctrl, prop, cid, prioMap, forceSlotWrite = false) {
  if (!cid) return;
  const slot = poEnsureWritableSlot(ctrl, prop);
  if (!slot) return;
  if (forceSlotWrite || prioMap[cid] !== 0) {
    delete slot.initialRenderPriority;
    slot.renderPriority = 0;
    if (prioMap[cid] !== 0) { poResetRenderJob(ctrl, cid); prioMap[cid] = 0; }
  }
}

function watchUiFlushPendingCid(ctrl, cid, origApply) {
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

function watchUiFlushAllPending(ctrl, origApply, filterCids = null) {
  const pending = ctrl?.__ythoPendingStamp;
  if (!pending || pending.size === 0) return;
  const cids = filterCids || Array.from(pending.keys());
  for (let i = 0; i < cids.length; i++) watchUiFlushPendingCid(ctrl, cids[i], origApply);
}

function registerWatchUiPatches(ctx, pendingTags, helpers) {
  const { win, doc, config } = ctx;
  const { wrapMethod, patchPolymerTarget, isInFsPolishWindow, deferAfterFsPolish, extraTagPatches } = helpers;

  let activeFlexyCtrl = null;
  const runWatchUiBoost = (fn) => (isFn(ctx?.runWithWatchUiUpdate) ? ctx.runWithWatchUiUpdate(fn) : isFn(ctx?.runWithWatchPageDataUpdate) ? ctx.runWithWatchPageDataUpdate(fn) : fn());
  const runWatchHeroMetaBoost = (fn) => (isFn(ctx?.isVideoLoading) && !ctx.isVideoLoading() && isFn(ctx?.runWithWatchPageDataUpdate) ? ctx.runWithWatchPageDataUpdate(fn) : runWatchUiBoost(fn));

  const fallbackPatchedCtrlProtos = new WeakSet();
  let cHelpers = null;
  const initCommentHelpers = (factory) => {
    if (cHelpers || !isFn(factory)) return cHelpers;
    cHelpers = factory(ctx, {
      wrapMethod,
      markWrapped: poMarkWrapped,
      markOwn: watchUiMarkOwn,
      hasOwnMarker: poHasOwn,
      setSidebarInitialCount: (inst, apply, targetCount) => setSidebarInitialCount(inst, apply, targetCount),
    });
    return cHelpers;
  };
  if (typeof createWatchCommentsHelpers === 'function') {
    initCommentHelpers(createWatchCommentsHelpers);
    ctx.__ythoWatchCommentsInstalled = true;
  }
  const panelSync = createActivePanelItemSync(win, doc, config, () => activeFlexyCtrl, () => cHelpers?.pendingExpanders?.clear());
  const getTargetSidebarInitialCount = () => Math.max(6, Number(config.maxInitialSidebarItems) || 12) + 2;

  function applyStamperSlotPolicy(ctrl, prop, cid, rec, origApply, wantIdle) {
    const slot = poEnsureWritableSlot(ctrl, prop);
    if (!slot) return origApply.call(ctrl, prop, cid, rec);
    const isRootPath = rec && prop === rec.path;
    const prioMap = (ctrl.__ythoJobPrio ||= Object.create(null));
    const pending = (ctrl.__ythoPendingStamp ||= new Map());
    if (isRootPath) {
      if (wantIdle) {
        watchUiDeferSlot(ctrl, prop, cid, prioMap, true);
        pending.set(cid, { prop, cid, rec });
      } else {
        if (prioMap[cid] === 0 || slot.renderPriority === 0) {
          delete slot.initialRenderPriority;
          slot.renderPriority = undefined;
          poResetRenderJob(ctrl, cid);
        }
        delete prioMap[cid];
        pending.delete(cid);
      }
      return origApply.call(ctrl, prop, cid, rec);
    }
    // Sub-path mutation (e.g. panel visibility flip) before idle stamp ran -> flush synchronously first
    if (!wantIdle && pending.has(cid)) watchUiFlushPendingCid(ctrl, cid, origApply);
    return origApply.call(ctrl, prop, cid, rec);
  }

  function wrapStampDomArray(target, isFlexy = false) {
    wrapMethod(target, 'stampDomArray_', (orig) => function hyperStampDone(_arr, cid) {
      if (cid) this.__ythoPendingStamp?.delete(cid);
      const res = orig.apply(this, arguments);
      if (isFlexy && cid && getWatchUiSets().panelCids.has(cid)) panelSync.onPanelsStamped(this.hostElement || this);
      return res;
    });
  }

  function bindFlexyPanelFlushListener(ctrl, host) {
    const target = host || ctrl?.hostElement || ctrl;
    if (!target || !isFn(target.addEventListener) || !watchUiMarkOwn(target, '__ythoFlexyFlushBound')) return;
    onSharedEvent(target, 'yt-action', (ev) => {
      const actionName = ev?.detail?.actionName;
      const args = ev?.detail?.args;
      const hasPanelArg = Boolean(actionName === 'yt-service-request' && Array.isArray(args) && args[1] &&
        (args[1].changeEngagementPanelVisibilityAction || args[1].showEngagementPanelEndpoint || args[1].scrollToEngagementPanelCommand || args[1].updateEngagementPanelContentCommand));
      if (actionName === 'yt-engagement-panel-visible-changed') {
        const argExpanded = (Array.isArray(args) && args[0]?.visibility === WATCH_UI_EXPANDED_VIS) || ev?.target?.visibility === WATCH_UI_EXPANDED_VIS;
        if (argExpanded || flexyHasVisibleFullBleedPanels(ctrl, target)) {
          const flushed = flexyFlushDeferredPanelsLocation(ctrl);
          panelSync.onPanelVisibilityOrExpand(target, flushed);
        }
        return;
      }
      if (!hasPanelArg && !getWatchUiSets().panelOpenActions.has(actionName)) return;
      const origApply = ctrl?.__ythoOrigStamperApply;
      if (isFn(origApply)) watchUiFlushAllPending(ctrl, origApply, ['panels', 'inline-panels']);
      const flushed = flexyFlushDeferredPanelsLocation(ctrl);
      if (flushed) panelSync.onPanelVisibilityOrExpand(target, true);
    }, { capture: true, passive: true });
    onSharedEvent(target, 'yt-engagement-panel-visible-changed', () => {
      if (flexyHasVisibleFullBleedPanels(ctrl, target)) {
        const flushed = flexyFlushDeferredPanelsLocation(ctrl);
        panelSync.onPanelVisibilityOrExpand(target, flushed);
      }
    }, { capture: true, passive: true });
  }

  function wrapFsPolishMethod(target, method, slotKey) {
    wrapMethod(target, method, (orig) => function hyperFsPolishWrap() {
      if (config.enabled && config.disableHeavyTransitions && isFn(isInFsPolishWindow) && isInFsPolishWindow() && isFn(deferAfterFsPolish)) {
        const self = this;
        const args = Array.from(arguments);
        deferAfterFsPolish(self, slotKey, () => orig.apply(self, args));
        return undefined;
      }
      return orig.apply(this, arguments);
    });
  }
  const applyMastheadProto = (target) => wrapFsPolishMethod(target, 'updateMastheadBackgroundOpacity', '__ythoFsMastheadOpacity');
  const applyAppProto = (target) => wrapFsPolishMethod(target, 'updateNetworkStatusBannerDisplayStatus', '__ythoFsNetBanner');

  function applyPageManagerProto(target) {
    wrapMethod(target, 'shouldRunWatchNextLoadedTransition', (orig) => function hyperSkipWatchViewTransition() {
      return config.enabled && (config.instantWatchPaint || config.disableHeavyTransitions) ? false : orig.apply(this, arguments);
    });
    for (const m of ['updatePageData', 'setPageData', 'attachPage']) {
      wrapMethod(target, m, (orig) => function hyperFastWatchPageData(pageData) {
        const p = win?.location?.pathname || '';
        const isWatchCall = (pageData?.page === 'watch' && !pageData.filler) ||
          (m !== 'updatePageData' && (p === '/watch' || p.startsWith('/live/')) && !pageData?.filler && (!pageData?.page || pageData.page === 'watch'));
        const isShortsCall = (pageData?.page === 'shorts' && !pageData.filler) ||
          (m !== 'updatePageData' && p.startsWith('/shorts/') && !pageData?.filler && (!pageData?.page || pageData.page === 'shorts'));
        const isColdPageCall = Boolean(
          ctx.isColdFeedBoostActive?.() &&
          !pageData?.filler &&
          (!pageData?.page || pageData.page === 'browse' || pageData.page === 'search')
        );
        if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost) && (isWatchCall || isShortsCall || isColdPageCall) && isFn(ctx.runWithWatchPageDataUpdate)) {
          return ctx.runWithWatchPageDataUpdate(() => orig.apply(this, arguments));
        }
        return orig.apply(this, arguments);
      });
    }
  }

  function applyWatchFlexyProto(target) {
    wrapStampDomArray(target, true);
    wrapWithWatchDataBoost(target, ['pageDataChanged', 'dataChanged', 'dataChanged_', 'watchNextDataChanged_', 'videoDataChanged_', 'playerDataChanged_', 'loadPage', 'loadPage_', 'updatePageData_']);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperFlexyStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
      activeFlexyCtrl = this;
      const active = Boolean(config.enabled && config.instantWatchPaint), host = this.hostElement || this, s = getWatchUiSets();
      bindFlexyPanelFlushListener(this, host);
      if (config.enabled && (config.trimPayloads || config.trimWatchPayload || config.instantWatchPaint) && s.deferredAdSlots.has(prop)) {
        const adSlot = poEnsureWritableSlot(this, prop);
        if (adSlot) { adSlot.initialRenderPriority = 0; adSlot.renderPriority = 0; }
        return origApply.apply(this, arguments);
      }
      if (active && (s.flexyPromoteSlots.has(prop) || s.flexyPromoteCids.has(cid))) {
        watchUiPromoteSlot(this, prop);
        const res = runWatchUiBoost(() => origApply.apply(this, arguments));
        if (prop === 'watchMetadata' || prop === 'secondary' || cid === 'watch-metadata' || cid === 'secondary') ctx?.onWatchHeroUiPainted?.();
        return res;
      }
      if (s.panelSlots.has(prop)) {
        const isRoot = Boolean(rec && prop === rec.path);
        const expanded = (isRoot && watchUiHasExpandedPanelData(rec.value)) || (!isRoot && String(rec?.value || '') === WATCH_UI_EXPANDED_VIS) || watchUiHasExpandedPanelDom(this, host, cid);
        return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active && !expanded);
      }
      if (prop === WATCH_UI_MICROFORMAT_SLOT) return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active);
      if (s.hiddenFlexySlots.has(prop)) return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active && watchUiIsContainerHidden(this, host, cid));
      return origApply.apply(this, arguments);
    });

    wrapMethod(target, 'updateEngagementPanelExpanded_', (orig) => function hyperFlexyPanelExpanded() {
      activeFlexyCtrl = this;
      const origApply = this.__ythoOrigStamperApply;
      if (isFn(origApply)) watchUiFlushAllPending(this, origApply, ['panels', 'inline-panels']);
      const host = this.hostElement || this;
      let flushedFs = false;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flushedFs = flexyFlushDeferredPanelsLocation(this);
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flushedFs = flexyFlushDeferredPanelsLocation(this) || flushedFs;
      panelSync.onPanelVisibilityOrExpand(host, flushedFs);
      return res;
    });

    wrapMethod(target, 'onYtEngagementPanelVisibleChanged', (orig) => function hyperFlexyPanelVisibleChanged() {
      const host = this.hostElement || this;
      let flushedFs = false;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flushedFs = flexyFlushDeferredPanelsLocation(this);
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flushedFs = flexyFlushDeferredPanelsLocation(this) || flushedFs;
      panelSync.onPanelVisibilityOrExpand(host, flushedFs);
      return res;
    });

    wrapMethod(target, 'updatePanelsLocation', (orig) => function hyperFlexyUpdatePanelsLocation() {
      if (!config.enabled || !config.disableHeavyTransitions) {
        if (this.__ythoFsPanelsDeferred) this.__ythoFsPanelsDeferred = null;
        return orig.apply(this, arguments);
      }
      const host = this.hostElement || this;
      bindFlexyPanelFlushListener(this, host);
      const isFs = Boolean(this.fullscreen);
      const isImaxTheater = Boolean(this.theater && this.iMaxTheaterMode);
      if (isFs && !isImaxTheater) {
        if (flexyHasVisibleFullBleedPanels(this, host)) {
          this.__ythoFsPanelsDeferred = null;
          const res = orig.apply(this, arguments);
          panelSync.onPanelVisibilityOrExpand(host, true);
          return res;
        }
        if (!this.__ythoFsPanelsDeferred) {
          this.__ythoFsPanelsDeferred = {
            orig, theater: Boolean(this.theater), iMaxTheaterMode: isImaxTheater, isTwoColumns: Boolean(this.isTwoColumns_),
            liveChat: Boolean(this.liveChatPresentAndExpanded), fixedPanel: Boolean(this.fixedPanelExpanded), centeredPlayerMode: Boolean(this.centeredPlayerMode),
          };
        }
        this.fixedPanels = false;
        return undefined;
      }
      const snap = this.__ythoFsPanelsDeferred;
      if (snap) {
        this.__ythoFsPanelsDeferred = null;
        const panelsEl = this.$?.panels || (isFn(host?.querySelector) ? host.querySelector('#panels') : null);
        const fullBleedEl = this.$?.['panels-full-bleed-container'] || (isFn(host?.querySelector) ? host.querySelector('#panels-full-bleed-container') : null);
        if (panelsEl && fullBleedEl && panelsEl.parentElement !== fullBleedEl &&
          snap.theater === Boolean(this.theater) && snap.iMaxTheaterMode === isImaxTheater && snap.isTwoColumns === Boolean(this.isTwoColumns_) &&
          snap.liveChat === Boolean(this.liveChatPresentAndExpanded) && snap.fixedPanel === Boolean(this.fixedPanelExpanded) && snap.centeredPlayerMode === Boolean(this.centeredPlayerMode)) {
          this.fixedPanels = false;
          return undefined;
        }
      }
      const prevPanelsParent = (this.$?.panels || (isFn(host?.querySelector) ? host.querySelector('#panels') : null))?.parentElement || null;
      const res = orig.apply(this, arguments);
      const nextPanelsParent = (this.$?.panels || (isFn(host?.querySelector) ? host.querySelector('#panels') : null))?.parentElement || null;
      if (prevPanelsParent && nextPanelsParent && prevPanelsParent !== nextPanelsParent) {
        panelSync.onPanelVisibilityOrExpand(host, true);
      }
      return res;
    });
  }

  function primeFlexyInstance(ctrl, host) {
    if (!ctrl) return;
    activeFlexyCtrl = ctrl;
    if (!config.enabled) return;
    const sd = ctrl.stampDom;
    const s = getWatchUiSets();
    if ((config.trimWatchPayload || config.trimPayloads) && isObj(sd)) {
      for (const prop of s.deferredAdSlots) {
        const adSlot = poEnsureWritableSlot(ctrl, prop);
        if (adSlot) { adSlot.initialRenderPriority = 0; adSlot.renderPriority = 0; }
      }
    }
    if (!config.instantWatchPaint) return;
    const el = host || ctrl.hostElement || ctrl;
    bindFlexyPanelFlushListener(ctrl, el);
    if (!isObj(sd)) return;
    const prioMap = (ctrl.__ythoJobPrio ||= Object.create(null));
    for (const prop of s.panelSlots) {
      const cid = sd[prop]?.id || sd[prop]?.container;
      if (cid && !watchUiHasExpandedPanelDom(ctrl, el, cid)) watchUiDeferSlot(ctrl, prop, cid, prioMap);
    }
    for (const prop of s.hiddenFlexySlots) {
      const cid = sd[prop]?.id || sd[prop]?.container;
      if (cid && watchUiIsContainerHidden(ctrl, el, cid)) watchUiDeferSlot(ctrl, prop, cid, prioMap);
    }
    const mf = sd[WATCH_UI_MICROFORMAT_SLOT];
    if (mf) watchUiDeferSlot(ctrl, WATCH_UI_MICROFORMAT_SLOT, mf.id || mf.container, prioMap);
    for (const prop of s.flexyPromoteSlots) if (isObj(sd[prop])) watchUiPromoteSlot(ctrl, prop);
  }

  function applyStructuredDescProto(target) {
    wrapStampDomArray(target);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperSdcStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
      if (!getWatchUiSets().structuredDescSlots.has(prop)) return origApply.apply(this, arguments);
      const host = this.hostElement || this;
      return applyStamperSlotPolicy(this, prop, cid, rec, origApply, Boolean(config.enabled && config.instantWatchPaint && host?.hidden === true));
    });
    const flushIfVisible = (orig) => function hyperSdcFlushVisible() {
      const host = this.hostElement || this;
      if ((!host || host.hidden !== true) && isFn(this.__ythoOrigStamperApply)) watchUiFlushAllPending(this, this.__ythoOrigStamperApply);
      return orig.apply(this, arguments);
    };
    wrapMethod(target, 'onHiddenChanged', flushIfVisible);
    wrapMethod(target, 'panelContentVisibleChanged', flushIfVisible);
  }

  function primeStructuredDescInstance(ctrl, host) {
    if (!ctrl || !config.enabled || !config.instantWatchPaint) return;
    const el = host || ctrl.hostElement || ctrl;
    if (!el || el.hidden !== true) return;
    const sd = ctrl.stampDom;
    if (!isObj(sd)) return;
    const prioMap = (ctrl.__ythoJobPrio ||= Object.create(null));
    for (const prop of getWatchUiSets().structuredDescSlots) watchUiDeferSlot(ctrl, prop, sd[prop]?.id || sd[prop]?.container, prioMap);
  }

  // Override initialCount for the watch sidebar and cap watch comments initial stamping,
  // remembering the original so it is restored when disabled or reused elsewhere.
  function setSidebarInitialCount(inst, apply, targetCount = null) {
    if (apply) {
      if (!inst.__ythoInitCountSaved) { inst.__ythoInitCountSaved = true; inst.__ythoOrigInitialCount = inst.initialCount; }
      inst.initialCount = targetCount !== null ? targetCount : getTargetSidebarInitialCount();
    } else if (inst.__ythoInitCountSaved) {
      inst.initialCount = inst.__ythoOrigInitialCount;
      inst.__ythoInitCountSaved = false;
    }
  }

  function wrapWithWatchDataBoost(target, methods, boostFn = runWatchUiBoost) {
    for (let i = 0; i < methods.length; i++) {
      wrapMethod(target, methods[i], (orig) => function hyperAroundVideoFast() {
        if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost)) return boostFn(() => orig.apply(this, arguments));
        return orig.apply(this, arguments);
      });
    }
  }

  function applySecondaryResultsProto(target) {
    wrapMethod(target, 'setInitialItemsOnDataChanged', (orig) => function hyperSecInitCount() {
      setSidebarInitialCount(this, Boolean(config.enabled && config.instantWatchPaint));
      if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost)) {
        return runWatchUiBoost(() => orig.apply(this, arguments));
      }
      return orig.apply(this, arguments);
    });
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperSecStamper(prop) {
      if (config.enabled && (config.trimPayloads || config.trimWatchPayload || config.instantWatchPaint) && prop === 'data.offerModule') {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { delete slot.initialRenderPriority; slot.renderPriority = 0; }
        return origApply.apply(this, arguments);
      }
      if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost)) {
        return runWatchUiBoost(() => origApply.apply(this, arguments));
      }
      return origApply.apply(this, arguments);
    });
    wrapWithWatchDataBoost(target, ['dataChanged', 'ytRendererBehaviorDataObserver_']);
  }

  function applyAroundVideoFastProto(target) {
    wrapWithWatchDataBoost(target, ['dataChanged', 'pageDataChanged', 'ytRendererBehaviorDataObserver_', 'rendererStamperApplyChangeRecord_']);
  }

  function applyCompactSidebarCardProto(target) {
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperCompactCardStamper(prop, cid) {
      const s = getWatchUiSets();
      if (config.enabled && (config.maxInlinePreviewPlayers ?? 0) === 0 && (s.cardDeadPreviewSlots.has(prop) || s.cardDeadPreviewCids.has(cid))) {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { delete slot.initialRenderPriority; slot.renderPriority = 0; }
      }
      return origApply.apply(this, arguments);
    });
  }

  function primeCompactSidebarCardInstance(ctrl) {
    if (!ctrl || !config.enabled || (config.maxInlinePreviewPlayers ?? 0) !== 0 || !isObj(ctrl.stampDom)) return;
    for (const prop of getWatchUiSets().cardDeadPreviewSlots) {
      const slot = poEnsureWritableSlot(ctrl, prop);
      if (slot) { delete slot.initialRenderPriority; slot.renderPriority = 0; }
    }
  }

  function buildWatchComponentPatcher(tag, applyCtrlProto, applyCtrlInstance = null, hookControllerDiscovery = false) {
    const installGhostTrap = Boolean(cHelpers && (applyCtrlProto === cHelpers.applyGhostCommentsProto || applyCtrlProto === cHelpers.applyItemSectionProto));
    const canTeardownTraps = !applyCtrlInstance && !hookControllerDiscovery && !installGhostTrap;
    return (ctor, mountedSyncBatch = null) => {
      const proto = ctor?.prototype;
      const isPolySiWrapper = isObj(proto) && (isFn(proto.mountComponent) || isFn(proto.createElement));
      let ctrlProtoDone = false, patchedMethodNames = null, trapsTornDown = false, origCreateElement = null, origMountComponent = null;
      const savedPropDescs = [];
      const hasOwnUnwrappedMethod = (obj) => {
        if (!patchedMethodNames || !isObj(obj)) return true;
        for (let i = 0; i < patchedMethodNames.length; i++) if (poHasOwn(obj, patchedMethodNames[i]) && isFn(obj[patchedMethodNames[i]]) && !obj[patchedMethodNames[i]].__ytHyperOptWrapped) return true;
        return false;
      };
      const teardownProtoTraps = () => {
        if (trapsTornDown || !canTeardownTraps || !isObj(proto)) return;
        trapsTornDown = true;
        for (let i = 0; i < savedPropDescs.length; i++) { const [cProp, origDesc] = savedPropDescs[i]; try { if (origDesc) Object.defineProperty(proto, cProp, origDesc); else delete proto[cProp]; } catch {} }
        if (origCreateElement && proto.createElement?.__ytHyperOptWrapped) try { proto.createElement = origCreateElement; } catch {}
        if (origMountComponent && proto.mountComponent?.__ytHyperOptWrapped) try { proto.mountComponent = origMountComponent; } catch {}
      };
      const onTrappedCtrl = (host, v) => {
        if (!isObj(v)) return;
        patchCtrlObj(v, host); if (!ctrlProtoDone || hasOwnUnwrappedMethod(v)) applyCtrlProto(v);
        if (hookControllerDiscovery) cHelpers?.patchOwnWatchMethods(v); host.__ythoSynced = v;
      };
      const patchCtrlObj = (ctrl, host) => {
        if (!isObj(ctrl)) return false;
        const ctrlProto = Object.getPrototypeOf(ctrl), protosSet = cHelpers?.patchedCtrlProtos || fallbackPatchedCtrlProtos;
        let patched = false;
        if (ctrlProto && ctrlProto !== Object.prototype) {
          const needPatch = !protosSet.has(ctrlProto) && watchUiMarkOwn(ctrlProto, `__ythoWatchUi_${tag}`);
          if (needPatch || !patchedMethodNames) {
            const prevCollector = poActiveWrapCollector, collected = []; poActiveWrapCollector = collected;
            try { applyCtrlProto(ctrlProto); } finally { poActiveWrapCollector = prevCollector; }
            if (needPatch) patched = true; if (collected.length > 0) { patchedMethodNames = collected; ctrlProtoDone = true; }
          }
          if (isFn(ctrlProto._registered)) {
            if (!Array.isArray(ctrlProto.__ythoCtrlRegCbs)) {
              const cbs = [];
              try { Object.defineProperty(ctrlProto, '__ythoCtrlRegCbs', { value: cbs, configurable: true }); } catch {}
              poWrapMethod(ctrlProto, '_registered', (origReg) => function hyperCtrlAfterReg() {
                const res = origReg.apply(this, arguments);
                for (let i = 0; i < cbs.length; i++) cbs[i](ctrlProto, this);
                return res;
              });
            }
            const cbs = ctrlProto.__ythoCtrlRegCbs;
            const tags = Array.isArray(cbs) ? (cbs.__ythoTags ||= new Set()) : null;
            if (tags && !tags.has(tag)) {
              tags.add(tag);
              cbs.push((p, inst) => {
                const prev = poActiveWrapCollector, col = []; poActiveWrapCollector = col;
                try { applyCtrlProto(p); } finally { poActiveWrapCollector = prev; }
                if (col.length > 0) { patchedMethodNames = col; ctrlProtoDone = true; }
                if (hookControllerDiscovery) cHelpers?.patchControllerProtoFromObj(inst);
                if (applyCtrlInstance) applyCtrlInstance(inst, inst?.hostElement || inst);
                if (ctrlProtoDone && canTeardownTraps) teardownProtoTraps();
              });
            }
          }
        }
        if (hookControllerDiscovery && cHelpers?.patchControllerProtoFromObj(ctrl)) patched = true;
        if (applyCtrlInstance) applyCtrlInstance(ctrl, host);
        if (ctrlProtoDone && canTeardownTraps) teardownProtoTraps();
        return patched;
      };
      const syncHostController = (host) => {
        if (!host) return false;
        const ctrl = host.polymerController || host.inst || host.__dataHost || (isPolySiWrapper ? null : host);
        const syncVal = ctrl || (isPolySiWrapper ? null : true);
        if (syncVal && host.__ythoSynced === syncVal) return false;
        let ctrlProtoPatched = false;
        if (ctrl) {
          if (patchCtrlObj(ctrl, host)) ctrlProtoPatched = true;
          if (hookControllerDiscovery && cHelpers?.unwrapAndPatchCtrl(host)) ctrlProtoPatched = true;
          if (ctrl !== host && (!ctrlProtoDone || hasOwnUnwrappedMethod(ctrl))) applyCtrlProto(ctrl);
          if (hookControllerDiscovery) cHelpers?.patchOwnWatchMethods(ctrl);
          host.__ythoSynced = ctrl;
        } else if (!isPolySiWrapper) host.__ythoSynced = true;
        if (!ctrlProtoDone || hasOwnUnwrappedMethod(host)) applyCtrlProto(host);
        if (hookControllerDiscovery) cHelpers?.patchOwnWatchMethods(host);
        return ctrlProtoPatched;
      };

      patchPolymerTarget(ctor, (target) => {
        applyCtrlProto(target);
        if (applyCtrlInstance) {
          for (const hook of ['created', 'attached']) {
            wrapMethod(target, hook, (orig) => function hyperWatchUiHook() {
              const res = orig.apply(this, arguments);
              applyCtrlInstance(this, this.hostElement || this);
              return res;
            });
          }
        }
      });

      if (installGhostTrap && isObj(proto)) cHelpers?.installGhostCommentsProtoTrap(proto);
      if (isObj(proto)) {
        for (const cProp of ['polymerController', 'inst']) {
          const ownDesc = Object.getOwnPropertyDescriptor(proto, cProp);
          if (ownDesc?.set?.__ythoCtrlTrap) continue;
          let inhDesc = ownDesc;
          for (let p = Object.getPrototypeOf(proto); !inhDesc && p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
            inhDesc = Object.getOwnPropertyDescriptor(p, cProp);
          }
          if (inhDesc && isFn(inhDesc.set) && (inhDesc.configurable || !ownDesc)) {
            savedPropDescs.push([cProp, ownDesc]);
            const trapSet = function (v) { inhDesc.set.call(this, v); onTrappedCtrl(this, v); };
            trapSet.__ythoCtrlTrap = true;
            try { Object.defineProperty(proto, cProp, { configurable: true, enumerable: true, get: inhDesc.get ? function () { return inhDesc.get.call(this); } : undefined, set: trapSet }); } catch {}
          } else if (!ownDesc && !(cProp in proto)) {
            savedPropDescs.push([cProp, undefined]);
            const trapSet = function (v) { try { Object.defineProperty(this, cProp, { value: v, writable: true, configurable: true, enumerable: true }); } catch {} onTrappedCtrl(this, v); };
            trapSet.__ythoCtrlTrap = true;
            try { Object.defineProperty(proto, cProp, { configurable: true, enumerable: true, get() { return undefined; }, set: trapSet }); } catch {}
          }
        }
        if (isFn(proto.createElement) && !proto.createElement.__ytHyperOptWrapped) {
          origCreateElement = proto.createElement;
          wrapMethod(proto, 'createElement', (orig) => function hyperWatchUiCreateEl() {
            const res = orig.apply(this, arguments);
            const patched = isObj(res) && patchCtrlObj(res, this);
            if (isObj(res) && hookControllerDiscovery) cHelpers?.patchOwnWatchMethods(res);
            if (!patched || (this.polymerController !== res && this.inst !== res && this.__dataHost !== res)) syncHostController(this);
            else if (hookControllerDiscovery) cHelpers?.patchOwnWatchMethods(this);
            return res;
          });
        }
        if (isFn(proto.mountComponent) && !proto.mountComponent.__ytHyperOptWrapped) {
          origMountComponent = proto.mountComponent;
          wrapMethod(proto, 'mountComponent', (orig) => function hyperWatchUiMount() {
            if (this.polymerController || this.inst || this.__dataHost) syncHostController(this);
            const res = orig.apply(this, arguments);
            syncHostController(this);
            if (isObj(res) && res !== this.polymerController && res !== this.inst && res !== this.__dataHost) {
              patchCtrlObj(res, this); if (!ctrlProtoDone || hasOwnUnwrappedMethod(res)) applyCtrlProto(res); if (hookControllerDiscovery) cHelpers?.patchOwnWatchMethods(res);
            }
            return res;
          });
        }
        if (hookControllerDiscovery) {
          const hooks = ['connectedCallback', 'attached', 'ready', 'dataChanged'];
          const originals = [];
          const restoreHooks = () => {
            for (let i = 0; i < originals.length; i++) {
              const [h, fn] = originals[i];
              try { if (proto[h]?.__ytHyperOptWrapped) proto[h] = fn; } catch {}
            }
          };
          for (let i = 0; i < hooks.length; i++) {
            const h = hooks[i];
            const origFn = proto[h];
            if (!isFn(origFn) || origFn.__ytHyperOptWrapped) continue;
            originals.push([h, origFn]);
            wrapMethod(proto, h, (orig) => function hyperCtrlDiscover() {
              const prePatched = syncHostController(this);
              const res = orig.apply(this, arguments);
              const postPatched = syncHostController(this);
              if (prePatched || postPatched) restoreHooks();
              return res;
            });
          }
        }
      }

      if (doc && doc.readyState !== 'loading' && isFn(doc.querySelectorAll)) {
        if (mountedSyncBatch) mountedSyncBatch.set(tag, syncHostController);
        else { const mounted = doc.querySelectorAll(tag); for (let i = 0; i < mounted.length; i++) syncHostController(mounted[i]); }
      }
    };
  }

  function patchWatchComponent(tag, applyCtrlProto, applyCtrlInstance = null, isExtra = false, hookControllerDiscovery = false) {
    const registerPatch = buildWatchComponentPatcher(tag, applyCtrlProto, applyCtrlInstance, hookControllerDiscovery);
    if (isExtra && extraTagPatches) extraTagPatches.set(tag, registerPatch);
    else pendingTags[tag] = registerPatch;
  }

  function wrapWinPolymerForComments(ch) {
    if (!ch || !isFn(win?.Polymer) || win.Polymer.__ytHyperOptWrapped) return;
    const origPolymer = win.Polymer;
    const wrappedPolymer = function hyperPolymerWrap(info) {
      if (isObj(info)) {
        if (isFn(info.numberOfGhostCommentsChanged)) ch.applyGhostCommentsProto(info);
        if (isFn(info.calculateCanCollapse)) ch.applyExpanderProto(info);
      }
      return origPolymer.apply(this, arguments);
    };
    try { Object.assign(wrappedPolymer, origPolymer); Object.defineProperty(wrappedPolymer, '__ytHyperOptWrapped', { value: true }); win.Polymer = wrappedPolymer; } catch {}
  }

  const WATCH_META_METHODS = ['dataChanged', 'pageDataChanged', 'videoDataChanged_', 'watchNextDataChanged_', 'ytRendererBehaviorDataObserver_', 'videoPrimaryInfoRendererChanged', 'videoSecondaryInfoRendererChanged', 'structuredDescriptionContentRendererChanged'];
  function applyWatchMetadataProto(target) {
    wrapWithWatchDataBoost(target, WATCH_META_METHODS, runWatchHeroMetaBoost);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperWatchMetaStamper(prop, cid) {
      const s = getWatchUiSets();
      if (config.enabled && config.instantWatchPaint && (s.metaPromoteSlots.has(prop) || s.metaPromoteCids.has(cid))) {
        watchUiPromoteSlot(this, prop);
        const res = runWatchHeroMetaBoost(() => origApply.apply(this, arguments));
        ctx?.onWatchHeroUiPainted?.();
        return res;
      } else if (config.enabled && (config.instantWatchPaint || config.trimWatchPayload || config.trimPayloads) && prop === WATCH_META_ADS_SLOT) {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { delete slot.initialRenderPriority; slot.renderPriority = 0; }
      }
      return origApply.apply(this, arguments);
    });
  }

  function primeWatchMetadataInstance(ctrl) {
    if (!ctrl || !config.enabled || !isObj(ctrl.stampDom)) return;
    if (config.instantWatchPaint) for (const prop of getWatchUiSets().metaPromoteSlots) watchUiPromoteSlot(ctrl, prop);
    if (config.instantWatchPaint || config.trimWatchPayload || config.trimPayloads) {
      const adsSlot = poEnsureWritableSlot(ctrl, WATCH_META_ADS_SLOT);
      if (adsSlot) { delete adsSlot.initialRenderPriority; adsSlot.renderPriority = 0; }
    }
  }

  const initPath = win?.location?.pathname;
  const deferWatchTags = typeof initPath === 'string' && !initPath.startsWith('/watch') && !initPath.startsWith('/live/');
  patchWatchComponent('ytd-masthead', applyMastheadProto, null, true);
  patchWatchComponent('ytd-page-manager', applyPageManagerProto);
  patchWatchComponent('ytd-watch-flexy', applyWatchFlexyProto, primeFlexyInstance, deferWatchTags);
  patchWatchComponent('ytd-watch-grid', applyWatchFlexyProto, primeFlexyInstance, deferWatchTags);
  patchWatchComponent('ytd-watch-metadata', applyWatchMetadataProto, primeWatchMetadataInstance, deferWatchTags);
  registerColdFeedPatches(ctx, patchWatchComponent, wrapMethod, applyAppProto, patchPolymerTarget);
  function applyMacroMarkersListProto(target) {
    wrapMethod(target, 'attached', (orig) => function hyperMarkerListAttached() {
      const res = orig.apply(this, arguments);
      if (config.enabled) panelSync.reconcileMarkerList(this, Boolean(this.panelContentVisible));
      return res;
    });
    wrapMethod(target, 'panelContentVisibleChanged', (orig) => function hyperMarkerListVisible() {
      const res = orig.apply(this, arguments);
      if (config.enabled && this.panelContentVisible) panelSync.reconcileMarkerList(this, true);
      return res;
    });
  }

  function primeMacroMarkersListInstance(ctrl) {
    if (ctrl && config.enabled) panelSync.reconcileMarkerList(ctrl, Boolean(ctrl.panelContentVisible));
  }

  patchWatchComponent('ytd-structured-description-content-renderer', applyStructuredDescProto, primeStructuredDescInstance, deferWatchTags);
  patchWatchComponent('ytd-macro-markers-list-renderer', applyMacroMarkersListProto, primeMacroMarkersListInstance, true);
  patchWatchComponent('ytd-watch-next-secondary-results-renderer', applySecondaryResultsProto, null, deferWatchTags);
  patchWatchComponent('ytd-compact-video-renderer', applyCompactSidebarCardProto, primeCompactSidebarCardInstance, true);
  patchWatchComponent('yt-related-chip-cloud-renderer', (t) => { applyAroundVideoFastProto(t); cHelpers?.applyMenuLayoutCoalesceProto(t); }, null, true);
  for (const t of ['ytd-video-owner-renderer', 'ytd-video-primary-info-renderer', 'ytd-video-secondary-info-renderer']) {
    patchWatchComponent(t, applyAroundVideoFastProto, null, deferWatchTags);
  }
  const registerCommentTags = (ch, registerFn) => {
    wrapWinPolymerForComments(ch);
    registerFn('ytd-menu-renderer', ch.applyMenuLayoutCoalesceProto, null, true, false);
    registerFn('ytd-item-section-renderer', ch.applyItemSectionProto, null, deferWatchTags, true);
    for (const t of ['ytd-continuation-item-renderer', 'ytd-comments-entry-point-header-renderer', 'ytd-comments-header-renderer', 'ytd-comment-replies-renderer', 'ytd-comments']) {
      registerFn(t, ch.applyGhostCommentsProto, null, true, true);
    }
    for (const t of ['ytd-expander', 'ytd-text-inline-expander', 'ytd-comment-view-model', 'ytd-comment-thread-renderer']) {
      registerFn(t, ch.applyExpanderProto, null, true, true);
    }
  };
  if (cHelpers) {
    registerCommentTags(cHelpers, patchWatchComponent);
  } else {
    ctx.__ythoMountWatchComments = (factory) => {
      const ch = initCommentHelpers(factory);
      const ce = win?.customElements;
      if (!ch || !ce) return;
      const chipCtor = ce.get?.('yt-related-chip-cloud-renderer');
      if (chipCtor) {
        if (isObj(chipCtor.generatedFrom)) ch.applyMenuLayoutCoalesceProto(chipCtor.generatedFrom);
        if (isObj(chipCtor.prototype)) ch.applyMenuLayoutCoalesceProto(chipCtor.prototype);
      }
      const mountedBatch = new Map();
      registerCommentTags(ch, (tag, applyProto, applyInst, _isExtra, hookDisc) => {
        const patch = buildWatchComponentPatcher(tag, applyProto, applyInst, hookDisc);
        const existing = ce.get?.(tag);
        if (existing) patch(existing, mountedBatch);
        else if (isFn(ce.whenDefined)) { try { ce.whenDefined(tag).then(() => { const c = ce.get?.(tag); if (c) patch(c); }, () => {}); } catch {} }
      });
      if (mountedBatch.size > 0 && isFn(doc?.querySelectorAll)) {
        const mounted = doc.querySelectorAll(Array.from(mountedBatch.keys()).join(','));
        for (let i = 0; i < mounted.length; i++) mountedBatch.get(mounted[i]?.tagName?.toLowerCase?.())?.(mounted[i]);
      }
    };
  }
}

export function poMarkPatched(proto, markerKey = '__ytHyperOptPatched') {
  if (!proto || proto[markerKey]) return false;
  try { Object.defineProperty(proto, markerKey, { value: true, configurable: true }); } catch {}
  return true;
}
let poActiveWrapCollector = null;
export function poWrapMethod(target, method, buildWrapper) {
  if (!isObj(target)) return;
  const orig = target[method];
  if (!isFn(orig)) return;
  if (orig.__ytHyperOptWrapped) { if (poActiveWrapCollector && !poActiveWrapCollector.includes(method)) poActiveWrapCollector.push(method); return; }
  const wrapped = poMarkWrapped(buildWrapper(orig));
  try { target[method] = wrapped; if (poActiveWrapCollector && !poActiveWrapCollector.includes(method)) poActiveWrapCollector.push(method); } catch {}
}
// Polymer.legacyOptimizations=true (watch.html) defers copying methods from ctor.generatedFrom onto ctor.prototype until _registered() runs on first instantiation.
export function poPatchPolymerTarget(ctor, applyToTarget, markerKey = '__ytHyperOptPatched') {
  const proto = ctor?.prototype;
  if (!poMarkPatched(proto, markerKey)) return;
  if (isObj(ctor.generatedFrom)) applyToTarget(ctor.generatedFrom);
  applyToTarget(proto);
  if (isFn(proto._registered)) {
    if (!Array.isArray(proto.__ythoRegCbs)) {
      const cbs = [applyToTarget];
      try { Object.defineProperty(proto, '__ythoRegCbs', { value: cbs, configurable: true }); } catch {}
      poWrapMethod(proto, '_registered', (origRegistered) => function hyperAfterRegistered() {
        const res = origRegistered.apply(this, arguments);
        for (let i = 0; i < cbs.length; i++) cbs[i](proto);
        return res;
      });
    } else proto.__ythoRegCbs.push(applyToTarget);
  }
}
export function poDeferAfterFsPolish(win, getUntil, instance, slotKey, invoke) {
  let state = instance[slotKey];
  if (!state) {
    state = { pending: false, invoke: null };
    try { Object.defineProperty(instance, slotKey, { value: state, configurable: true, writable: true }); } catch { instance[slotKey] = state; }
  }
  state.invoke = invoke;
  if (state.pending) return;
  state.pending = true;
  const scheduleTimer = isFn(win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
  const runAfterWindow = () => {
    const rem = getUntil() - Date.now();
    if (rem > 0) { scheduleTimer(runAfterWindow, rem); return; }
    const raf = isFn(win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : (cb) => scheduleTimer(cb, 0);
    raf(() => { state.pending = false; const fn = state.invoke; state.invoke = null; if (isFn(fn)) fn(); });
  };
  scheduleTimer(runAfterWindow, Math.max(0, getUntil() - Date.now()));
}

export function installDeferredWatchUi(ctx) {
  const { win, doc, config } = ctx || {};
  const ce = win?.customElements;
  if (!ce) return;
  if (ctx.__ythoWatchUiInstalled) return;
  ctx.__ythoWatchUiInstalled = true;

  let localFsPolishUntil = 0;
  const getFsPolishUntil = () => (isObj(ctx) && typeof ctx.fsPolishUntil === 'number' ? ctx.fsPolishUntil : localFsPolishUntil);
  if (!ctx?.__ythoFsInstalled && ctx?.fsPolishUntil === undefined) {
    attachFullscreenListeners(doc, config, () => {
      localFsPolishUntil = bumpDeadline(getFsPolishUntil(), WATCH_UI_FS_POLISH_WINDOW_MS);
      if (isObj(ctx)) ctx.fsPolishUntil = localFsPolishUntil;
    }, null);
  }
  const isInFsPolishWindow = () => { const until = getFsPolishUntil(); return until > 0 && Date.now() < until; };
  const deferAfterFsPolish = (instance, slotKey, invoke) => poDeferAfterFsPolish(win, getFsPolishUntil, instance, slotKey, invoke);

  const pendingTags = Object.create(null);
  const extraMap = new Map();
  registerWatchUiPatches(ctx, pendingTags, {
    markPatched: poMarkPatched, wrapMethod: poWrapMethod, patchPolymerTarget: poPatchPolymerTarget,
    isInFsPolishWindow, deferAfterFsPolish, extraTagPatches: extraMap,
  });

  const pendingMap = new Map();
  for (const tag of Object.keys(pendingTags)) pendingMap.set(tag, pendingTags[tag]);
  if (doc?.readyState === 'loading' && ctx?.__ythoColdThumbSyncPatches instanceof Map) {
    for (const [tag, patch] of ctx.__ythoColdThumbSyncPatches) if (!pendingMap.has(tag)) pendingMap.set(tag, patch);
    ctx.__ythoColdThumbSyncPatches.clear();
  }
  if (isFn(ce.get)) {
    const mountedSyncBatch = new Map();
    for (const [tag, patch] of pendingMap) { const existing = ce.get(tag); if (existing) { patch(existing, mountedSyncBatch); pendingMap.delete(tag); } }
    for (const [tag, patch] of extraMap) { const existing = ce.get(tag); if (existing) { patch(existing, mountedSyncBatch); extraMap.delete(tag); } }
    if (mountedSyncBatch.size === 1) {
      const [[tag, syncFn]] = mountedSyncBatch, mounted = doc.querySelectorAll(tag);
      for (let i = 0; i < mounted.length; i++) syncFn(mounted[i]);
    } else if (mountedSyncBatch.size > 1) {
      const mounted = doc.querySelectorAll(Array.from(mountedSyncBatch.keys()).join(','));
      for (let i = 0; i < mounted.length; i++) mountedSyncBatch.get(mounted[i]?.tagName?.toLowerCase?.())?.(mounted[i]);
    }
  }
  if (pendingMap.size === 0 && extraMap.size === 0) return;

  // On loading documents, synchronously hook ce.define for pendingMap ONLY so Polymer constructors
  // are patched BEFORE customElements.define upgrades initial <ytd-watch-flexy>/<ytd-watch-metadata>.
  const useSyncDefineForPending = Boolean(doc?.readyState === 'loading' && pendingMap.size > 0 && isFn(ce.define));
  const whenDefinedTargets = useSyncDefineForPending ? extraMap : new Map([...extraMap, ...pendingMap]);

  if (isFn(ce.whenDefined)) {
    for (const [tag, patch] of whenDefinedTargets) { try { ce.whenDefined(tag).then(() => { const ctor = ce.get?.(tag); if (ctor) patch(ctor); }, () => {}); } catch {} }
    if (!useSyncDefineForPending) return;
  }

  const defineTargets = isFn(ce.whenDefined) ? pendingMap : new Map([...extraMap, ...pendingMap]);
  if (defineTargets.size > 0 && isFn(ce.define)) {
    const rawDefine = ce.define;
    const nativeDefine = isFn(rawDefine.bind) ? rawDefine.bind(ce) : (n, c, o) => (o !== undefined ? rawDefine.call(ce, n, c, o) : rawDefine.call(ce, n, c));
    const hadOwnDefine = Object.prototype.hasOwnProperty.call(ce, 'define');
    function deferredDefine(name, ctor, options) {
      const patch = defineTargets.get(name);
      if (patch !== undefined) {
        patch(ctor);
        defineTargets.delete(name);
        if (defineTargets.size === 0 && ce.define === deferredDefine) {
          try {
            if (hadOwnDefine) ce.define = rawDefine;
            else { delete ce.define; if (ce.define !== rawDefine) ce.define = rawDefine; }
          } catch {}
        }
      }
      return options !== undefined ? nativeDefine(name, ctor, options) : nativeDefine(name, ctor);
    }
    ce.define = deferredDefine;
  }
}
