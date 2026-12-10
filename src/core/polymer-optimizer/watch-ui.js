import { attachFullscreenListeners, bumpDeadline, isFn, isObj, onSharedEvent } from '../dom-helpers.js';

const WATCH_UI_FS_POLISH_WINDOW_MS = 32;
const WATCH_UI_MAX_GHOST_COMMENTS = 0;
const WATCH_UI_GHOST_FN_SYM = Symbol('ythoGhostFn');

const WATCH_UI_PANEL_SLOTS = new Set(['engagementPanels', 'inlineEngagementPanels']);
const WATCH_UI_HIDDEN_FLEXY_SLOTS = new Set(['info', 'meta', 'fixedSideMenu']);
const WATCH_UI_MICROFORMAT_SLOT = 'playerData.microformat';
const WATCH_UI_STRUCTURED_DESC_SLOTS = new Set(['stampedItems', 'videoSummary', 'merchShelf', 'ticketShelf']);
const WATCH_UI_PANEL_OPEN_ACTIONS = new Set([
  'changeEngagementPanelVisibilityAction', 'showEngagementPanelEndpoint', 'scrollToEngagementPanelCommand',
  'yt-show-engagement-panel', 'yt-toggle-engagement-panel', 'yt-change-engagement-panel-visibility-action',
  'yt-scroll-to-engagement-panel-command', 'yt-activate-engagement-panel', 'yt-update-engagement-panel-action',
  'yt-live-chat-toggle', 'yt-set-live-chat-collapsed', 'yt-show-playlist-panel',
]);
const WATCH_UI_PANEL_CIDS = new Set(['panels', 'inline-panels']);
const WATCH_UI_SET_ACTIVE_PANEL_ITEM = 'yt-set-active-panel-item-action';
const WATCH_UI_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
const WATCH_UI_SECONDARY_ANCESTOR = '#secondary, ytd-watch-next-secondary-results-renderer';
const WATCH_UI_COMMENTS_ANCESTOR = 'ytd-comments, #comments';
const WATCH_UI_COMMENTS_INITIAL_COUNT = 4;
const WATCH_UI_COMMENTS_SLICE_SIZE = 4;
function watchUiMarkWrapped(fn) {
  try { fn.__ytHyperOptWrapped = true; } catch { try { Object.defineProperty(fn, '__ytHyperOptWrapped', { value: true }); } catch {} }
  return fn;
}
function watchUiFindPanelByTargetId(host, doc, targetId) {
  if (!targetId) return null;
  const root = isFn(host?.querySelector) || isFn(host?.querySelectorAll)
    ? host
    : (isFn(doc?.querySelector) || isFn(doc?.querySelectorAll) ? doc : null);
  if (!root) return null;
  if (isFn(root.querySelector) && /^[\w-]+$/.test(targetId)) {
    return root.querySelector(`ytd-engagement-panel-section-list-renderer[target-id="${targetId}"]`) || null;
  }
  if (!isFn(root.querySelectorAll)) return null;
  const panels = root.querySelectorAll('ytd-engagement-panel-section-list-renderer');
  for (let i = 0; i < panels.length; i++) if (panels[i]?.getAttribute?.('target-id') === targetId) return panels[i];
  return null;
}

function flexyHasVisibleFullBleedPanels(ctrl, host) {
  if (ctrl?.liveChatPresentAndExpanded || ctrl?.fixedPanelExpanded || ctrl?.engagementPanelExpanded ||
    ctrl?.panelExpanded || ctrl?.isCommentsPanelVisible || ctrl?.watchNextPanelExpanded) return true;
  if (watchUiHasExpandedPanelDom(host, 'panels') || watchUiHasExpandedPanelDom(host, 'inline-panels')) return true;
  return Boolean(isFn(host?.querySelector) && host.querySelector('#chat-container ytd-live-chat-frame:not([collapsed]):not([hidden])'));
}

function flexyFlushDeferredPanelsLocation(ctrl) {
  const snap = ctrl?.__ythoFsPanelsDeferred;
  if (!snap) return false;
  ctrl.__ythoFsPanelsDeferred = null;
  if (isFn(snap.orig)) { snap.orig.call(ctrl); return true; }
  return false;
}

function watchUiHasOwnMarker(obj, key) { return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key)); }
function watchUiMarkOwn(obj, key) {
  if (!isObj(obj) || watchUiHasOwnMarker(obj, key)) return false;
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

function watchUiHasExpandedPanelDom(host, cid) {
  if (!host || !cid || !isFn(host.querySelector)) return false;
  const container = host.querySelector(`#${cid}`);
  return Boolean(container && isFn(container.querySelector) && container.querySelector(`[visibility="${WATCH_UI_EXPANDED_VIS}"]`));
}

function watchUiIsContainerHidden(ctrl, host, cid) {
  if (!cid) return false;
  const el = ctrl?.$?.[cid] || (isFn(host?.querySelector) ? host.querySelector(`#${cid}`) : null);
  return Boolean(el && el.hidden === true);
}

function watchUiEnsureWritableSlot(ctrl, prop) {
  const sd = ctrl?.stampDom;
  if (!isObj(sd) || !isObj(sd[prop])) return null;
  if (!watchUiHasOwnMarker(ctrl, 'stampDom')) {
    try { ctrl.stampDom = { ...sd }; } catch { return sd[prop]; }
  }
  if (!ctrl.__ythoClonedSlots) ctrl.__ythoClonedSlots = Object.create(null);
  if (!ctrl.__ythoClonedSlots[prop]) {
    ctrl.stampDom[prop] = { ...ctrl.stampDom[prop] };
    ctrl.__ythoClonedSlots[prop] = true;
  }
  return ctrl.stampDom[prop];
}

function watchUiResetRenderJob(ctrl, cid) {
  const map = ctrl?.renderJobsMap_;
  if (!map || !cid || !map[cid]) return;
  try { map[cid].cancel?.(); } catch {}
  delete map[cid];
}

function watchUiDeferSlot(ctrl, prop, cid, prioMap, forceSlotWrite = false) {
  if (!cid) return;
  const slot = watchUiEnsureWritableSlot(ctrl, prop);
  if (!slot) return;
  if (forceSlotWrite || prioMap[cid] !== 0) {
    delete slot.initialRenderPriority;
    slot.renderPriority = 0;
    if (prioMap[cid] !== 0) { watchUiResetRenderJob(ctrl, cid); prioMap[cid] = 0; }
  }
}

function watchUiFlushPendingCid(ctrl, cid, origApply) {
  const pending = ctrl?.__ythoPendingStamp;
  if (!pending || !pending.has(cid)) return false;
  const entry = pending.get(cid);
  pending.delete(cid);
  const slot = watchUiEnsureWritableSlot(ctrl, entry.prop);
  if (slot) { delete slot.initialRenderPriority; slot.renderPriority = undefined; }
  watchUiResetRenderJob(ctrl, cid);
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

export function registerWatchUiPatches(ctx, pendingTags, helpers) {
  const { win, doc, config } = ctx;
  const { wrapMethod, patchPolymerTarget, isInFsPolishWindow, deferAfterFsPolish, extraTagPatches } = helpers;

  const pendingActivePanelItems = new Map();
  const pendingExpanders = new Map();
  const patchedCtrlProtos = new WeakSet();
  let expanderRafScheduled = false, activeFlexyCtrl = null, awaitingPanelsStamp = false, replayingActivePanelItem = false, replayScheduled = false;

  function patchControllerProtoFromObj(obj) {
    if (!isObj(obj)) return false;
    const proto = Object.getPrototypeOf(obj);
    if (!proto || proto === Object.prototype || patchedCtrlProtos.has(proto)) return false;
    let matched = false;
    if (isFn(proto.numberOfGhostCommentsChanged)) { applyGhostCommentsProto(proto); matched = true; }
    if (isFn(proto.calculateCanCollapse)) { applyExpanderProto(proto); matched = true; }
    if (matched) patchedCtrlProtos.add(proto);
    return matched;
  }

  function unwrapAndPatchCtrl(el) {
    if (!isObj(el)) return false;
    return patchControllerProtoFromObj(el.inst) || patchControllerProtoFromObj(el.polymerController) ||
      patchControllerProtoFromObj(el.__dataHost) || patchControllerProtoFromObj(el);
  }

  function flushPendingExpanders() {
    expanderRafScheduled = false;
    if (pendingExpanders.size === 0) return;
    const nowFn = isFn(win?.performance?.now) ? () => win.performance.now() : Date.now;
    const startMs = nowFn();
    let processed = 0;
    for (const [inst, origFn] of pendingExpanders) {
      pendingExpanders.delete(inst);
      const host = inst?.hostElement || inst;
      if (host && host.isConnected === false) continue;
      try { origFn.call(inst); } catch {}
      processed += 1;
      if (processed >= 2 || (processed >= 1 && nowFn() - startMs >= 1.5)) break;
    }
    if (pendingExpanders.size > 0 && isFn(win?.requestAnimationFrame)) {
      expanderRafScheduled = true;
      win.requestAnimationFrame(flushPendingExpanders);
    }
  }

  function hasPendingDeferredPanels() {
    const pending = activeFlexyCtrl?.__ythoPendingStamp;
    return Boolean(pending && (pending.has('panels') || pending.has('inline-panels')));
  }

  function isPanelContentReady(panel) {
    if (!panel) return false;
    if (!isFn(panel.querySelector)) return true;
    const content = panel.querySelector('#content');
    return content && typeof content.childElementCount === 'number' ? content.childElementCount > 0 : true;
  }

  function replayPendingActivePanelItems(host) {
    if (pendingActivePanelItems.size === 0 || !config.enabled || !config.instantWatchPaint) return;
    const CustomEv = win?.CustomEvent;
    if (!isFn(CustomEv)) return;
    for (const [panelTargetId, entry] of Array.from(pendingActivePanelItems.entries())) {
      const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
      if (!isPanelContentReady(panel)) continue;
      pendingActivePanelItems.delete(panelTargetId);
      const dispatchTarget = (entry.target && entry.target.isConnected !== false && isFn(entry.target.dispatchEvent))
        ? entry.target : (host && isFn(host.dispatchEvent) ? host : panel);
      if (!dispatchTarget || !isFn(dispatchTarget.dispatchEvent)) continue;
      replayingActivePanelItem = true;
      try { dispatchTarget.dispatchEvent(new CustomEv('yt-action', { bubbles: true, composed: true, detail: entry.detail })); }
      catch {} finally { replayingActivePanelItem = false; }
    }
  }

  function scheduleActivePanelItemReplay(host) {
    if (replayScheduled || pendingActivePanelItems.size === 0) return;
    replayScheduled = true;
    const run = () => { replayScheduled = false; replayPendingActivePanelItems(host); };
    if (isFn(win?.queueMicrotask)) win.queueMicrotask(run);
    else if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else Promise.resolve().then(run);
  }
  if (win && isFn(win.addEventListener)) {
    onSharedEvent(win, 'yt-action', (ev) => {
      if (replayingActivePanelItem || !config.enabled || !config.instantWatchPaint) return;
      const detail = ev?.detail;
      if (detail?.actionName !== WATCH_UI_SET_ACTIVE_PANEL_ITEM) return;
      const panelTargetId = detail?.args?.[0]?.setActivePanelItemAction?.panelTargetId;
      if (!panelTargetId) return;
      const host = activeFlexyCtrl?.hostElement || activeFlexyCtrl;
      const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
      if (awaitingPanelsStamp || hasPendingDeferredPanels() || !isPanelContentReady(panel)) pendingActivePanelItems.set(panelTargetId, { detail, target: ev.target || null });
      else pendingActivePanelItems.delete(panelTargetId);
    }, { capture: true, passive: true });
    onSharedEvent(win, 'yt-navigate-start', () => { pendingActivePanelItems.clear(); pendingExpanders.clear(); awaitingPanelsStamp = true; }, { passive: true });
  }
  const getTargetSidebarInitialCount = () => Math.max(6, Math.min(Number(config.maxInitialSidebarItems) || 12, 8));

  function applyStamperSlotPolicy(ctrl, prop, cid, rec, origApply, wantIdle) {
    const slot = watchUiEnsureWritableSlot(ctrl, prop);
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
          watchUiResetRenderJob(ctrl, cid);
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
      if (isFlexy && cid && WATCH_UI_PANEL_CIDS.has(cid)) {
        awaitingPanelsStamp = false;
        if (pendingActivePanelItems.size > 0) scheduleActivePanelItemReplay(this.hostElement || this);
      }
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
        (args[1].changeEngagementPanelVisibilityAction || args[1].showEngagementPanelEndpoint || args[1].scrollToEngagementPanelCommand));
      if (actionName === 'yt-engagement-panel-visible-changed') {
        const argExpanded = (Array.isArray(args) && args[0]?.visibility === WATCH_UI_EXPANDED_VIS) || ev?.target?.visibility === WATCH_UI_EXPANDED_VIS;
        if (argExpanded || flexyHasVisibleFullBleedPanels(ctrl, target)) flexyFlushDeferredPanelsLocation(ctrl);
        return;
      }
      if (!hasPanelArg && !WATCH_UI_PANEL_OPEN_ACTIONS.has(actionName)) return;
      const origApply = ctrl?.__ythoOrigStamperApply;
      if (isFn(origApply)) watchUiFlushAllPending(ctrl, origApply, ['panels', 'inline-panels']);
      flexyFlushDeferredPanelsLocation(ctrl);
    }, { capture: true, passive: true });
    onSharedEvent(target, 'yt-engagement-panel-visible-changed', () => {
      if (flexyHasVisibleFullBleedPanels(ctrl, target)) flexyFlushDeferredPanelsLocation(ctrl);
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
    wrapMethod(target, 'updatePageData', (orig) => function hyperFastWatchPageData(pageData) {
      if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost) && pageData?.page === 'watch' && !pageData.filler && isFn(ctx.runWithWatchPageDataUpdate)) {
        return ctx.runWithWatchPageDataUpdate(() => orig.apply(this, arguments));
      }
      return orig.apply(this, arguments);
    });
  }

  function applyWatchFlexyProto(target) {
    wrapStampDomArray(target, true);
    for (const m of ['pageDataChanged', 'watchNextDataChanged_', 'videoDataChanged_']) {
      wrapMethod(target, m, (orig) => function hyperFlexyDataUpdate() {
        if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost) && isFn(ctx?.runWithWatchPageDataUpdate)) {
          return ctx.runWithWatchPageDataUpdate(() => orig.apply(this, arguments));
        }
        return orig.apply(this, arguments);
      });
    }
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperFlexyStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
      activeFlexyCtrl = this;
      const active = Boolean(config.enabled && config.instantWatchPaint);
      const host = this.hostElement || this;
      bindFlexyPanelFlushListener(this, host);
      if (WATCH_UI_PANEL_SLOTS.has(prop)) {
        const isRoot = Boolean(rec && prop === rec.path);
        const expanded = (isRoot && watchUiHasExpandedPanelData(rec.value)) || (!isRoot && String(rec?.value || '') === WATCH_UI_EXPANDED_VIS) || watchUiHasExpandedPanelDom(host, cid);
        return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active && !expanded);
      }
      if (prop === WATCH_UI_MICROFORMAT_SLOT) return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active);
      if (WATCH_UI_HIDDEN_FLEXY_SLOTS.has(prop)) return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active && watchUiIsContainerHidden(this, host, cid));
      return origApply.apply(this, arguments);
    });

    wrapMethod(target, 'updateEngagementPanelExpanded_', (orig) => function hyperFlexyPanelExpanded() {
      activeFlexyCtrl = this;
      const origApply = this.__ythoOrigStamperApply;
      if (isFn(origApply)) watchUiFlushAllPending(this, origApply, ['panels', 'inline-panels']);
      const host = this.hostElement || this;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flexyFlushDeferredPanelsLocation(this);
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flexyFlushDeferredPanelsLocation(this);
      if (pendingActivePanelItems.size > 0) scheduleActivePanelItemReplay(host);
      return res;
    });

    wrapMethod(target, 'onYtEngagementPanelVisibleChanged', (orig) => function hyperFlexyPanelVisibleChanged() {
      const host = this.hostElement || this;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flexyFlushDeferredPanelsLocation(this);
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) flexyFlushDeferredPanelsLocation(this);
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
        if (flexyHasVisibleFullBleedPanels(this, host)) { this.__ythoFsPanelsDeferred = null; return orig.apply(this, arguments); }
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
        const panelsEl = isFn(host?.querySelector) ? host.querySelector('#panels') : null;
        const fullBleedEl = isFn(host?.querySelector) ? host.querySelector('#panels-full-bleed-container') : null;
        if (panelsEl && fullBleedEl && panelsEl.parentElement !== fullBleedEl &&
          snap.theater === Boolean(this.theater) && snap.iMaxTheaterMode === isImaxTheater && snap.isTwoColumns === Boolean(this.isTwoColumns_) &&
          snap.liveChat === Boolean(this.liveChatPresentAndExpanded) && snap.fixedPanel === Boolean(this.fixedPanelExpanded) && snap.centeredPlayerMode === Boolean(this.centeredPlayerMode)) {
          this.fixedPanels = false;
          return undefined;
        }
      }
      return orig.apply(this, arguments);
    });
  }

  function primeFlexyInstance(ctrl, host) {
    if (!ctrl) return;
    activeFlexyCtrl = ctrl;
    if (!config.enabled || !config.instantWatchPaint) return;
    const el = host || ctrl.hostElement || ctrl;
    bindFlexyPanelFlushListener(ctrl, el);
    const sd = ctrl.stampDom;
    if (!isObj(sd)) return;
    const prioMap = (ctrl.__ythoJobPrio ||= Object.create(null));
    for (const prop of WATCH_UI_PANEL_SLOTS) {
      const cid = sd[prop]?.id || sd[prop]?.container;
      if (cid && !watchUiHasExpandedPanelDom(el, cid)) watchUiDeferSlot(ctrl, prop, cid, prioMap);
    }
    for (const prop of WATCH_UI_HIDDEN_FLEXY_SLOTS) {
      const cid = sd[prop]?.id || sd[prop]?.container;
      if (cid && watchUiIsContainerHidden(ctrl, el, cid)) watchUiDeferSlot(ctrl, prop, cid, prioMap);
    }
    const mf = sd[WATCH_UI_MICROFORMAT_SLOT];
    if (mf) watchUiDeferSlot(ctrl, WATCH_UI_MICROFORMAT_SLOT, mf.id || mf.container, prioMap);
  }

  function applyStructuredDescProto(target) {
    wrapStampDomArray(target);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperSdcStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
      if (!WATCH_UI_STRUCTURED_DESC_SLOTS.has(prop)) return origApply.apply(this, arguments);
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
    for (const prop of WATCH_UI_STRUCTURED_DESC_SLOTS) watchUiDeferSlot(ctrl, prop, sd[prop]?.id || sd[prop]?.container, prioMap);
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

  function applySecondaryResultsProto(target) {
    wrapMethod(target, 'setInitialItemsOnDataChanged', (orig) => function hyperSecInitCount() {
      setSidebarInitialCount(this, Boolean(config.enabled && config.instantWatchPaint));
      return orig.apply(this, arguments);
    });
  }

  function buildGhostCommentsWrapper(orig) {
    if (!isFn(orig) || orig.__ytHyperOptWrapped) return orig;
    const wrapped = function hyperClampGhostComments(n) {
      if (config.enabled && (config.instantWatchPaint || config.disableHeavyTransitions)) {
        const clamped = typeof n === 'number' && n > WATCH_UI_MAX_GHOST_COMMENTS ? WATCH_UI_MAX_GHOST_COMMENTS : n;
        if (this && !this.polymerController && !this.inst && typeof this.numberOfGhostComments === 'number' && this.numberOfGhostComments > WATCH_UI_MAX_GHOST_COMMENTS) {
          try { const d = Object.getOwnPropertyDescriptor(this, 'numberOfGhostComments'); if (!d || 'value' in d) this.numberOfGhostComments = WATCH_UI_MAX_GHOST_COMMENTS; } catch {}
        }
        if (clamped !== n) { const args = Array.from(arguments); args[0] = clamped; return orig.apply(this, args); }
      }
      return orig.apply(this, arguments);
    };
    return watchUiMarkWrapped(wrapped);
  }

  const applyGhostCommentsProto = (target) => wrapMethod(target, 'numberOfGhostCommentsChanged', buildGhostCommentsWrapper);

  function installGhostCommentsProtoTrap(proto) {
    if (!isObj(proto) || watchUiHasOwnMarker(proto, '__ythoGhostTrap')) return;
    const ownDesc = Object.getOwnPropertyDescriptor(proto, 'numberOfGhostCommentsChanged');
    if (ownDesc && (!('value' in ownDesc) || ownDesc.configurable === false)) {
      if (isFn(proto.numberOfGhostCommentsChanged)) applyGhostCommentsProto(proto);
      return;
    }
    let hasOwn = Boolean(ownDesc);
    let protoDefault = hasOwn ? (isFn(ownDesc.value) ? buildGhostCommentsWrapper(ownDesc.value) : ownDesc.value) : undefined;
    try {
      Object.defineProperty(proto, 'numberOfGhostCommentsChanged', {
        configurable: true,
        enumerable: ownDesc ? Boolean(ownDesc.enumerable) : false,
        get() {
          if (this && Object.prototype.hasOwnProperty.call(this, WATCH_UI_GHOST_FN_SYM)) return this[WATCH_UI_GHOST_FN_SYM];
          if (hasOwn) return protoDefault;
          const inherited = Object.getPrototypeOf(proto)?.numberOfGhostCommentsChanged;
          return isFn(inherited) ? buildGhostCommentsWrapper(inherited) : inherited;
        },
        set(v) {
          const val = isFn(v) ? buildGhostCommentsWrapper(v) : v;
          if (this === proto) { protoDefault = val; hasOwn = true; return; }
          try { Object.defineProperty(this, WATCH_UI_GHOST_FN_SYM, { value: val, writable: true, configurable: true }); }
          catch { try { this[WATCH_UI_GHOST_FN_SYM] = val; } catch {} }
        },
      });
      watchUiMarkOwn(proto, '__ythoGhostTrap');
    } catch {}
  }

  function patchOwnWatchMethods(obj, depth = 0) {
    if (!isObj(obj) || depth > 2) return false;
    let patched = false;
    if (isFn(obj.numberOfGhostCommentsChanged) && !obj.numberOfGhostCommentsChanged.__ytHyperOptWrapped) { applyGhostCommentsProto(obj); patched = true; }
    if (isFn(obj.calculateCanCollapse) && !obj.calculateCanCollapse.__ytHyperOptWrapped) { applyExpanderProto(obj); patched = true; }
    if (isObj(obj.hostElement) && obj.hostElement !== obj && patchOwnWatchMethods(obj.hostElement, depth + 1)) patched = true;
    if (isObj(obj.continuationItemRenderer) && obj.continuationItemRenderer !== obj && patchOwnWatchMethods(obj.continuationItemRenderer, depth + 1)) patched = true;
    return patched;
  }

  function applyExpanderProto(target) {
    wrapMethod(target, 'calculateCanCollapse', (orig) => function hyperBatchCanCollapse() {
      if (!config.enabled || (!config.instantWatchPaint && !config.disableHeavyTransitions)) return orig.apply(this, arguments);
      const host = this?.hostElement || this;
      if (host && host.isConnected === false) return undefined;
      const raf = isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : null;
      if (!raf) return orig.apply(this, arguments);
      pendingExpanders.set(this, orig);
      if (!expanderRafScheduled) { expanderRafScheduled = true; raf(flushPendingExpanders); }
      return undefined;
    });
  }

  let commentsSliceGen = 0;
  let commentsSliceRaf = null;
  const cancelCommentsSlice = () => {
    commentsSliceGen += 1;
    if (commentsSliceRaf !== null) {
      try { (ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame)?.(commentsSliceRaf); } catch {}
      commentsSliceRaf = null;
    }
  };
  if (isFn(win?.addEventListener)) onSharedEvent(win, 'yt-navigate-start', cancelCommentsSlice, { passive: true });

  function isCommentsContinuationCmd(host, cmd) {
    if (!cmd || !Array.isArray(cmd.continuationItems) || cmd.continuationItems.length <= 5) return false;
    const tid = cmd.targetId;
    if (tid !== 'comments-section' && tid !== 'engagement-panel-comments-section' && !(isFn(host?.closest) && host.closest(WATCH_UI_COMMENTS_ANCESTOR))) return false;
    return cmd.continuationItems.some((it) => it?.commentThreadRenderer !== undefined);
  }

  function applyItemSectionProto(target) {
    applyGhostCommentsProto(target);
    wrapMethod(target, 'setInitialItemsOnDataChanged', (orig) => function hyperSecIsrInitCount() {
      let apply = false;
      let targetCount = null;
      if (config.enabled && config.instantWatchPaint) {
        const host = this.hostElement || this;
        if (isFn(host?.closest)) {
          if (host.closest(WATCH_UI_SECONDARY_ANCESTOR)) apply = true;
          else if (host.closest(WATCH_UI_COMMENTS_ANCESTOR)) {
            const baseCount = this.__ythoInitCountSaved ? this.__ythoOrigInitialCount : this.initialCount;
            if (!Number.isFinite(baseCount) || baseCount <= 0 || baseCount > WATCH_UI_COMMENTS_INITIAL_COUNT) {
              apply = true; targetCount = WATCH_UI_COMMENTS_INITIAL_COUNT;
            }
          }
        }
      }
      setSidebarInitialCount(this, apply, targetCount);
      return orig.apply(this, arguments);
    });

    const wrapCont = (methodName, isReload) => wrapMethod(target, methodName, (orig) => function hyperSliceCommentsCont(cmd) {
      if (!config.enabled || !config.instantWatchPaint || !cmd || cmd.__ythoSliced) return orig.apply(this, arguments);
      const host = this.hostElement || this;
      const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
      if (!isFn(raf) || !isCommentsContinuationCmd(host, cmd)) return orig.apply(this, arguments);
      if (isReload) cancelCommentsSlice();
      const regular = [];
      const contTail = [];
      for (let i = 0; i < cmd.continuationItems.length; i++) {
        const it = cmd.continuationItems[i];
        (it?.continuationItemRenderer !== undefined ? contTail : regular).push(it);
      }
      if (regular.length <= WATCH_UI_COMMENTS_SLICE_SIZE) return orig.apply(this, arguments);
      const queue = regular.slice(WATCH_UI_COMMENTS_SLICE_SIZE);
      if (contTail.length > 0) queue.push(...contTail);
      const myGen = commentsSliceGen;
      const self = this;
      const targetId = cmd.targetId || 'comments-section';
      const res = orig.call(self, { ...cmd, continuationItems: regular.slice(0, WATCH_UI_COMMENTS_SLICE_SIZE), __ythoSliced: true });
      const pumpNext = () => {
        commentsSliceRaf = null;
        if (myGen !== commentsSliceGen || !config.enabled || host?.isConnected === false || queue.length === 0) return;
        const chunk = queue.splice(0, WATCH_UI_COMMENTS_SLICE_SIZE);
        if (queue.length === 1 && queue[0]?.continuationItemRenderer !== undefined) chunk.push(queue.shift());
        const appendCmd = { targetId, continuationItems: chunk, __ythoSliced: true };
        try {
          if (isFn(self.handleAppendContinuationItemsAction)) self.handleAppendContinuationItemsAction(appendCmd);
          else if (isFn(host?.dispatchEvent) && isFn(win?.CustomEvent)) {
            host.dispatchEvent(new win.CustomEvent('yt-action', { bubbles: true, composed: true, detail: { actionName: 'yt-append-continuation-items-action', args: [{ appendContinuationItemsAction: appendCmd }] } }));
          }
        } catch {}
        if (queue.length > 0 && myGen === commentsSliceGen) commentsSliceRaf = raf(pumpNext);
      };
      commentsSliceRaf = raf(pumpNext);
      return res;
    });
    wrapCont('handleReloadContinuationItemsCommand', true);
    wrapCont('handleAppendContinuationItemsAction', false);
  }

  function patchWatchComponent(tag, applyCtrlProto, applyCtrlInstance = null, isExtra = false, hookControllerDiscovery = false) {
    const installGhostTrap = applyCtrlProto === applyGhostCommentsProto || applyCtrlProto === applyItemSectionProto;
    const registerPatch = (ctor, mountedSyncBatch = null) => {
      const proto = ctor?.prototype;
      const isPolySiWrapper = isObj(proto) && (isFn(proto.mountComponent) || isFn(proto.createElement));
      const patchCtrlObj = (ctrl, host) => {
        if (!isObj(ctrl)) return false;
        const ctrlProto = Object.getPrototypeOf(ctrl);
        let patched = false;
        if (ctrlProto && ctrlProto !== Object.prototype && !patchedCtrlProtos.has(ctrlProto) && watchUiMarkOwn(ctrlProto, `__ythoWatchUi_${tag}`)) {
          applyCtrlProto(ctrlProto); patched = true;
        }
        if (hookControllerDiscovery && patchControllerProtoFromObj(ctrl)) patched = true;
        if (applyCtrlInstance) applyCtrlInstance(ctrl, host);
        return patched;
      };
      const syncHostController = (host) => {
        if (!host) return false;
        const ctrl = host.polymerController || host.inst || host.__dataHost || (isPolySiWrapper ? null : host);
        let ctrlProtoPatched = false;
        if (ctrl) {
          if (patchCtrlObj(ctrl, host)) ctrlProtoPatched = true;
          if (hookControllerDiscovery && unwrapAndPatchCtrl(host)) ctrlProtoPatched = true;
          if (ctrl !== host) applyCtrlProto(ctrl);
          patchOwnWatchMethods(ctrl);
        }
        applyCtrlProto(host);
        patchOwnWatchMethods(host);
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

      if (installGhostTrap && isObj(proto)) installGhostCommentsProtoTrap(proto);
      if (isObj(proto)) {
        for (const cProp of ['polymerController', 'inst']) {
          if (Object.getOwnPropertyDescriptor(proto, cProp) || cProp in proto) continue;
          try { Object.defineProperty(proto, cProp, { configurable: true, enumerable: true, get() { return undefined; }, set(v) {
            try { Object.defineProperty(this, cProp, { value: v, writable: true, configurable: true, enumerable: true }); } catch {}
            if (isObj(v)) { patchCtrlObj(v, this); patchOwnWatchMethods(v); }
          } }); } catch {}
        }
        if (isFn(proto.createElement)) {
          wrapMethod(proto, 'createElement', (orig) => function hyperWatchUiCreateEl() {
            const res = orig.apply(this, arguments);
            const patched = isObj(res) && patchCtrlObj(res, this);
            if (isObj(res)) patchOwnWatchMethods(res);
            if (!patched || (this.polymerController !== res && this.inst !== res && this.__dataHost !== res)) syncHostController(this);
            else patchOwnWatchMethods(this);
            return res;
          });
        }
        if (isFn(proto.mountComponent)) {
          wrapMethod(proto, 'mountComponent', (orig) => function hyperWatchUiMount() {
            syncHostController(this);
            const res = orig.apply(this, arguments);
            syncHostController(this);
            if (isObj(res) && res !== this.polymerController && res !== this.inst && res !== this.__dataHost) {
              patchCtrlObj(res, this); patchOwnWatchMethods(res);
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
    if (isExtra && extraTagPatches) extraTagPatches.set(tag, registerPatch);
    else pendingTags[tag] = registerPatch;
  }

  // Wrap win.Polymer safely so late Polymer registrations defining ghost/expander methods are patched immediately
  if (isFn(win?.Polymer) && !win.Polymer.__ytHyperOptWrapped) {
    const origPolymer = win.Polymer;
    const wrappedPolymer = function hyperPolymerWrap(info) {
      if (isObj(info)) {
        if (isFn(info.numberOfGhostCommentsChanged)) applyGhostCommentsProto(info);
        if (isFn(info.calculateCanCollapse)) applyExpanderProto(info);
      }
      return origPolymer.apply(this, arguments);
    };
    try { Object.assign(wrappedPolymer, origPolymer); Object.defineProperty(wrappedPolymer, '__ytHyperOptWrapped', { value: true }); win.Polymer = wrappedPolymer; } catch {}
  }

  const WATCH_META_METHODS = ['dataChanged', 'pageDataChanged', 'videoDataChanged_', 'watchNextDataChanged_'];
  function applyWatchMetadataProto(target) {
    for (let i = 0; i < WATCH_META_METHODS.length; i++) {
      wrapMethod(target, WATCH_META_METHODS[i], (orig) => function hyperWatchMetaUpdate() {
        if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost) && isFn(ctx?.runWithWatchPageDataUpdate)) {
          return ctx.runWithWatchPageDataUpdate(() => orig.apply(this, arguments));
        }
        return orig.apply(this, arguments);
      });
    }
  }

  const initPath = win?.location?.pathname;
  const deferWatchTags = typeof initPath === 'string' && !initPath.startsWith('/watch') && !initPath.startsWith('/live/');
  patchWatchComponent('ytd-masthead', applyMastheadProto, null, true);
  patchWatchComponent('ytd-app', applyAppProto, null, true);
  patchWatchComponent('ytd-page-manager', applyPageManagerProto);
  patchWatchComponent('ytd-watch-flexy', applyWatchFlexyProto, primeFlexyInstance, deferWatchTags);
  patchWatchComponent('ytd-watch-metadata', applyWatchMetadataProto, null, deferWatchTags);
  patchWatchComponent('ytd-structured-description-content-renderer', applyStructuredDescProto, primeStructuredDescInstance, deferWatchTags);
  patchWatchComponent('ytd-watch-next-secondary-results-renderer', applySecondaryResultsProto, null, deferWatchTags);
  patchWatchComponent('ytd-item-section-renderer', applyItemSectionProto, null, deferWatchTags, true);
  for (const t of ['ytd-continuation-item-renderer', 'ytd-comments-entry-point-header-renderer', 'ytd-comments-header-renderer', 'ytd-comment-replies-renderer', 'ytd-comments']) {
    patchWatchComponent(t, applyGhostCommentsProto, null, true, true);
  }
  for (const t of ['ytd-expander', 'ytd-comment-view-model', 'ytd-comment-thread-renderer']) {
    patchWatchComponent(t, applyExpanderProto, null, true, true);
  }
}

function watchUiMarkPatched(proto) {
  if (!proto || proto.__ytHyperOptPatched) return false;
  try { Object.defineProperty(proto, '__ytHyperOptPatched', { value: true, configurable: true }); } catch {}
  return true;
}
function watchUiWrapMethod(target, method, buildWrapper) {
  if (!isObj(target)) return;
  const orig = target[method];
  if (!isFn(orig) || orig.__ytHyperOptWrapped) return;
  const wrapped = watchUiMarkWrapped(buildWrapper(orig));
  try { target[method] = wrapped; } catch {}
}
function watchUiPatchPolymerTarget(ctor, applyToTarget) {
  const proto = ctor?.prototype;
  if (!watchUiMarkPatched(proto)) return;
  if (isObj(ctor.generatedFrom)) applyToTarget(ctor.generatedFrom);
  applyToTarget(proto);
  if (isFn(proto._registered)) {
    watchUiWrapMethod(proto, '_registered', (origRegistered) => function hyperAfterRegistered() {
      const res = origRegistered.apply(this, arguments);
      applyToTarget(proto);
      return res;
    });
  }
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

  function deferAfterFsPolish(instance, slotKey, invoke) {
    let state = instance[slotKey];
    if (!state) {
      state = { pending: false, invoke: null };
      try { Object.defineProperty(instance, slotKey, { value: state, configurable: true, writable: true }); }
      catch { instance[slotKey] = state; }
    }
    state.invoke = invoke;
    if (state.pending) return;
    state.pending = true;
    const scheduleTimer = isFn(win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
    const runAfterWindow = () => {
      const rem = getFsPolishUntil() - Date.now();
      if (rem > 0) { scheduleTimer(runAfterWindow, rem); return; }
      const raf = isFn(win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : (cb) => scheduleTimer(cb, 0);
      raf(() => { state.pending = false; const fn = state.invoke; state.invoke = null; if (isFn(fn)) fn(); });
    };
    scheduleTimer(runAfterWindow, Math.max(0, getFsPolishUntil() - Date.now()));
  }

  const pendingTags = Object.create(null);
  const extraTagPatches = new Map();
  registerWatchUiPatches(ctx, pendingTags, {
    markPatched: watchUiMarkPatched, wrapMethod: watchUiWrapMethod, patchPolymerTarget: watchUiPatchPolymerTarget,
    isInFsPolishWindow, deferAfterFsPolish, extraTagPatches,
  });

  const pendingMap = new Map();
  for (const tag of Object.keys(pendingTags)) pendingMap.set(tag, pendingTags[tag]);
  const extraMap = new Map(extraTagPatches);
  if (isFn(ce.get)) {
    const mountedSyncBatch = new Map();
    for (const [tag, patch] of pendingMap) { const existing = ce.get(tag); if (existing) { patch(existing, mountedSyncBatch); pendingMap.delete(tag); } }
    for (const [tag, patch] of extraMap) { const existing = ce.get(tag); if (existing) { patch(existing, mountedSyncBatch); extraMap.delete(tag); } }
    if (mountedSyncBatch.size === 1) {
      const [[tag, syncFn]] = mountedSyncBatch;
      const mounted = doc.querySelectorAll(tag);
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
    for (const [tag, patch] of whenDefinedTargets) {
      try { ce.whenDefined(tag).then(() => { const ctor = ce.get?.(tag); if (ctor) patch(ctor); }, () => {}); } catch {}
    }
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
