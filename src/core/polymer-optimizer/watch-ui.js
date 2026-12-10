import { isFn, isObj, onSharedEvent } from '../dom-helpers.js';

const WATCH_UI_PANEL_SLOTS = new Set(['engagementPanels', 'inlineEngagementPanels']);
const WATCH_UI_HIDDEN_FLEXY_SLOTS = new Set(['info', 'meta', 'fixedSideMenu']);
const WATCH_UI_MICROFORMAT_SLOT = 'playerData.microformat';
const WATCH_UI_STRUCTURED_DESC_SLOTS = new Set([
  'stampedItems',
  'videoSummary',
  'merchShelf',
  'ticketShelf',
]);
const WATCH_UI_PANEL_OPEN_ACTIONS = new Set([
  'changeEngagementPanelVisibilityAction',
  'showEngagementPanelEndpoint',
  'scrollToEngagementPanelCommand',
  'yt-show-engagement-panel',
  'yt-toggle-engagement-panel',
  'yt-change-engagement-panel-visibility-action',
  'yt-scroll-to-engagement-panel-command',
  'yt-activate-engagement-panel',
  'yt-update-engagement-panel-action',
  'yt-live-chat-toggle',
  'yt-set-live-chat-collapsed',
  'yt-show-playlist-panel',
]);
const WATCH_UI_PANEL_CIDS = new Set(['panels', 'inline-panels']);
const WATCH_UI_SET_ACTIVE_PANEL_ITEM = 'yt-set-active-panel-item-action';
const WATCH_UI_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
const WATCH_UI_SECONDARY_ANCESTOR = '#secondary, ytd-watch-next-secondary-results-renderer';
const WATCH_UI_COMMENTS_ANCESTOR = 'ytd-comments, #comments';
const WATCH_UI_COMMENTS_INITIAL_COUNT = 6;

function watchUiFindPanelByTargetId(host, doc, targetId) {
  if (!targetId) return null;
  const root = isFn(host?.querySelectorAll) ? host : (isFn(doc?.querySelectorAll) ? doc : null);
  if (!root) return null;
  const panels = root.querySelectorAll('ytd-engagement-panel-section-list-renderer');
  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    if (p?.getAttribute?.('target-id') === targetId) return p;
  }
  return null;
}

function flexyHasVisibleFullBleedPanels(ctrl, host) {
  if (
    ctrl?.liveChatPresentAndExpanded ||
    ctrl?.fixedPanelExpanded ||
    ctrl?.engagementPanelExpanded ||
    ctrl?.panelExpanded ||
    ctrl?.isCommentsPanelVisible ||
    ctrl?.watchNextPanelExpanded
  ) {
    return true;
  }
  if (watchUiHasExpandedPanelDom(host, 'panels') || watchUiHasExpandedPanelDom(host, 'inline-panels')) {
    return true;
  }
  if (isFn(host?.querySelector)) {
    if (host.querySelector('#chat-container ytd-live-chat-frame:not([collapsed]):not([hidden])')) {
      return true;
    }
  }
  return false;
}

function flexyFlushDeferredPanelsLocation(ctrl) {
  const snap = ctrl?.__ythoFsPanelsDeferred;
  if (!snap) return false;
  ctrl.__ythoFsPanelsDeferred = null;
  if (isFn(snap.orig)) {
    snap.orig.call(ctrl);
    return true;
  }
  return false;
}

function watchUiHasOwnMarker(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

function watchUiMarkOwn(obj, key) {
  if (!isObj(obj) || watchUiHasOwnMarker(obj, key)) return false;
  try {
    Object.defineProperty(obj, key, { value: true, configurable: true });
  } catch {
    // Ignore frozen/non-extensible prototype
  }
  return true;
}

function watchUiHasExpandedPanelData(val) {
  if (!val) return false;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      const p = val[i];
      if (p?.engagementPanelSectionListRenderer?.visibility === WATCH_UI_EXPANDED_VIS) {
        return true;
      }
    }
    return false;
  }
  return val?.engagementPanelSectionListRenderer?.visibility === WATCH_UI_EXPANDED_VIS;
}

function watchUiHasExpandedPanelDom(host, cid) {
  if (!host || !cid || !isFn(host.querySelector)) return false;
  const container = host.querySelector(`#${cid}`);
  if (!container || !isFn(container.querySelector)) return false;
  return Boolean(container.querySelector(`[visibility="${WATCH_UI_EXPANDED_VIS}"]`));
}

function watchUiIsContainerHidden(ctrl, host, cid) {
  if (!cid) return false;
  const byDollar = ctrl?.$?.[cid];
  const el = byDollar || (isFn(host?.querySelector) ? host.querySelector(`#${cid}`) : null);
  return Boolean(el && el.hidden === true);
}

function watchUiEnsureWritableSlot(ctrl, prop) {
  const sd = ctrl?.stampDom;
  if (!isObj(sd) || !isObj(sd[prop])) return null;
  if (!watchUiHasOwnMarker(ctrl, 'stampDom')) {
    try {
      ctrl.stampDom = { ...sd };
    } catch {
      return sd[prop];
    }
  }
  if (!ctrl.__ythoClonedSlots) {
    ctrl.__ythoClonedSlots = Object.create(null);
  }
  if (!ctrl.__ythoClonedSlots[prop]) {
    ctrl.stampDom[prop] = { ...ctrl.stampDom[prop] };
    ctrl.__ythoClonedSlots[prop] = true;
  }
  return ctrl.stampDom[prop];
}

function watchUiResetRenderJob(ctrl, cid) {
  const map = ctrl?.renderJobsMap_;
  if (!map || !cid || !map[cid]) return;
  try {
    map[cid].cancel?.();
  } catch {
    // Ignore job cancel errors
  }
  delete map[cid];
}

function watchUiDeferSlot(ctrl, prop, cid, prioMap, forceSlotWrite = false) {
  if (!cid) return;
  const slot = watchUiEnsureWritableSlot(ctrl, prop);
  if (!slot) return;
  if (forceSlotWrite || prioMap[cid] !== 0) {
    delete slot.initialRenderPriority;
    slot.renderPriority = 0;
    if (prioMap[cid] !== 0) {
      watchUiResetRenderJob(ctrl, cid);
      prioMap[cid] = 0;
    }
  }
}

function watchUiFlushPendingCid(ctrl, cid, origApply) {
  const pending = ctrl?.__ythoPendingStamp;
  if (!pending || !pending.has(cid)) return false;
  const entry = pending.get(cid);
  pending.delete(cid);
  const slot = watchUiEnsureWritableSlot(ctrl, entry.prop);
  if (slot) {
    delete slot.initialRenderPriority;
    slot.renderPriority = undefined;
  }
  watchUiResetRenderJob(ctrl, cid);
  if (ctrl?.__ythoJobPrio) delete ctrl.__ythoJobPrio[cid];
  origApply.call(ctrl, entry.prop, entry.cid, entry.rec);
  return true;
}

function watchUiFlushAllPending(ctrl, origApply, filterCids = null) {
  const pending = ctrl?.__ythoPendingStamp;
  if (!pending || pending.size === 0) return;
  const cids = filterCids || Array.from(pending.keys());
  for (let i = 0; i < cids.length; i++) {
    watchUiFlushPendingCid(ctrl, cids[i], origApply);
  }
}

export function registerWatchUiPatches(ctx, pendingTags, helpers) {
  const { win, doc, config } = ctx;
  const {
    wrapMethod,
    patchPolymerTarget,
    isInFsPolishWindow,
    deferAfterFsPolish,
    extraTagPatches,
  } = helpers;

  const pendingActivePanelItems = new Map();
  let activeFlexyCtrl = null;
  let awaitingPanelsStamp = false;
  let replayingActivePanelItem = false;
  let replayScheduled = false;

  function hasPendingDeferredPanels() {
    const pending = activeFlexyCtrl?.__ythoPendingStamp;
    return Boolean(pending && (pending.has('panels') || pending.has('inline-panels')));
  }

  function isPanelContentReady(panel) {
    if (!panel) return false;
    if (!isFn(panel.querySelector)) return true;
    const content = panel.querySelector('#content');
    if (content && typeof content.childElementCount === 'number') {
      return content.childElementCount > 0;
    }
    return true;
  }

  function replayPendingActivePanelItems(host) {
    if (pendingActivePanelItems.size === 0 || !config.enabled || !config.instantWatchPaint) return;
    const CustomEv = win?.CustomEvent;
    if (!isFn(CustomEv)) return;
    for (const [panelTargetId, entry] of Array.from(pendingActivePanelItems.entries())) {
      const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
      if (!isPanelContentReady(panel)) continue;
      pendingActivePanelItems.delete(panelTargetId);
      const dispatchTarget =
        entry.target && entry.target.isConnected !== false && isFn(entry.target.dispatchEvent)
          ? entry.target
          : host && isFn(host.dispatchEvent)
            ? host
            : panel;
      if (!dispatchTarget || !isFn(dispatchTarget.dispatchEvent)) continue;
      replayingActivePanelItem = true;
      try {
        dispatchTarget.dispatchEvent(
          new CustomEv('yt-action', {
            bubbles: true,
            composed: true,
            detail: entry.detail,
          })
        );
      } catch {
        // Ignore dispatch errors
      } finally {
        replayingActivePanelItem = false;
      }
    }
  }

  function scheduleActivePanelItemReplay(host) {
    if (replayScheduled || pendingActivePanelItems.size === 0) return;
    replayScheduled = true;
    const run = () => {
      replayScheduled = false;
      replayPendingActivePanelItems(host);
    };
    if (isFn(win?.queueMicrotask)) {
      win.queueMicrotask(run);
    } else if (typeof queueMicrotask === 'function') {
      queueMicrotask(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  if (win && isFn(win.addEventListener)) {
    onSharedEvent(
      win,
      'yt-action',
      (ev) => {
        if (replayingActivePanelItem || !config.enabled || !config.instantWatchPaint) return;
        const detail = ev?.detail;
        if (detail?.actionName !== WATCH_UI_SET_ACTIVE_PANEL_ITEM) return;
        const panelTargetId = detail?.args?.[0]?.setActivePanelItemAction?.panelTargetId;
        if (!panelTargetId) return;
        const host = activeFlexyCtrl?.hostElement || activeFlexyCtrl;
        const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
        if (awaitingPanelsStamp || hasPendingDeferredPanels() || !isPanelContentReady(panel)) {
          pendingActivePanelItems.set(panelTargetId, { detail, target: ev.target || null });
        } else {
          pendingActivePanelItems.delete(panelTargetId);
        }
      },
      { capture: true, passive: true }
    );
    onSharedEvent(
      win,
      'yt-navigate-start',
      () => {
        pendingActivePanelItems.clear();
        awaitingPanelsStamp = true;
      },
      { passive: true }
    );
  }

  function getTargetSidebarInitialCount() {
    const cfgCap = Number(config.maxInitialSidebarItems) || 12;
    return Math.max(6, Math.min(cfgCap, 8));
  }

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
    if (!wantIdle && pending.has(cid)) {
      watchUiFlushPendingCid(ctrl, cid, origApply);
    }
    return origApply.call(ctrl, prop, cid, rec);
  }

  function wrapStampDomArray(target, isFlexy = false) {
    wrapMethod(target, 'stampDomArray_', (orig) => function hyperStampDone(_arr, cid) {
      if (cid) this.__ythoPendingStamp?.delete(cid);
      const res = orig.apply(this, arguments);
      if (isFlexy && cid && WATCH_UI_PANEL_CIDS.has(cid)) {
        awaitingPanelsStamp = false;
        if (pendingActivePanelItems.size > 0) {
          scheduleActivePanelItemReplay(this.hostElement || this);
        }
      }
      return res;
    });
  }

  function bindFlexyPanelFlushListener(ctrl, host) {
    const target = host || ctrl?.hostElement || ctrl;
    if (!target || !isFn(target.addEventListener) || !watchUiMarkOwn(target, '__ythoFlexyFlushBound')) {
      return;
    }
    onSharedEvent(target, 'yt-action', (ev) => {
      const actionName = ev?.detail?.actionName;
      const args = ev?.detail?.args;
      const hasPanelArg = Boolean(
        actionName === 'yt-service-request' &&
          Array.isArray(args) &&
          args[1] &&
          (args[1].changeEngagementPanelVisibilityAction ||
            args[1].showEngagementPanelEndpoint ||
            args[1].scrollToEngagementPanelCommand)
      );
      if (actionName === 'yt-engagement-panel-visible-changed') {
        const argExpanded =
          (Array.isArray(args) && args[0]?.visibility === WATCH_UI_EXPANDED_VIS) ||
          ev?.target?.visibility === WATCH_UI_EXPANDED_VIS;
        if (argExpanded || flexyHasVisibleFullBleedPanels(ctrl, target)) {
          flexyFlushDeferredPanelsLocation(ctrl);
        }
        return;
      }
      if (!hasPanelArg && !WATCH_UI_PANEL_OPEN_ACTIONS.has(actionName)) return;
      const origApply = ctrl?.__ythoOrigStamperApply;
      if (isFn(origApply)) {
        watchUiFlushAllPending(ctrl, origApply, ['panels', 'inline-panels']);
      }
      flexyFlushDeferredPanelsLocation(ctrl);
    }, { capture: true, passive: true });
    onSharedEvent(target, 'yt-engagement-panel-visible-changed', () => {
      if (flexyHasVisibleFullBleedPanels(ctrl, target)) {
        flexyFlushDeferredPanelsLocation(ctrl);
      }
    }, { capture: true, passive: true });
  }

  function applyMastheadProto(target) {
    wrapMethod(target, 'updateMastheadBackgroundOpacity', (orig) => function hyperFsMastheadOpacity() {
      if (
        config.enabled &&
        config.disableHeavyTransitions &&
        isFn(isInFsPolishWindow) &&
        isInFsPolishWindow() &&
        isFn(deferAfterFsPolish)
      ) {
        const self = this;
        const args = Array.from(arguments);
        deferAfterFsPolish(self, '__ythoFsMastheadOpacity', () => orig.apply(self, args));
        return undefined;
      }
      return orig.apply(this, arguments);
    });
  }

  function applyAppProto(target) {
    wrapMethod(target, 'updateNetworkStatusBannerDisplayStatus', (orig) => function hyperFsNetBanner() {
      if (
        config.enabled &&
        config.disableHeavyTransitions &&
        isFn(isInFsPolishWindow) &&
        isInFsPolishWindow() &&
        isFn(deferAfterFsPolish)
      ) {
        const self = this;
        const args = Array.from(arguments);
        deferAfterFsPolish(self, '__ythoFsNetBanner', () => orig.apply(self, args));
        return undefined;
      }
      return orig.apply(this, arguments);
    });
  }

  function applyPageManagerProto(target) {
    wrapMethod(target, 'shouldRunWatchNextLoadedTransition', (orig) => function hyperSkipWatchViewTransition() {
      if (config.enabled && (config.instantWatchPaint || config.disableHeavyTransitions)) {
        return false;
      }
      return orig.apply(this, arguments);
    });

    wrapMethod(target, 'updatePageData', (orig) => function hyperFastWatchPageData(pageData) {
      if (
        config.enabled &&
        (config.instantWatchPaint || config.warpHydrationBoost) &&
        pageData &&
        pageData.page === 'watch' &&
        !pageData.filler &&
        isFn(ctx.runWithWatchPageDataUpdate)
      ) {
        return ctx.runWithWatchPageDataUpdate(() => orig.apply(this, arguments));
      }
      return orig.apply(this, arguments);
    });
  }

  function applyWatchFlexyProto(target) {
    wrapStampDomArray(target, true);

    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperFlexyStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
      activeFlexyCtrl = this;
      const active = Boolean(config.enabled && config.instantWatchPaint);
      const host = this.hostElement || this;
      bindFlexyPanelFlushListener(this, host);

      if (WATCH_UI_PANEL_SLOTS.has(prop)) {
        const isRoot = Boolean(rec && prop === rec.path);
        const expanded =
          (isRoot && watchUiHasExpandedPanelData(rec.value)) ||
          (!isRoot && String(rec?.value || '') === WATCH_UI_EXPANDED_VIS) ||
          watchUiHasExpandedPanelDom(host, cid);
        return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active && !expanded);
      }

      if (prop === WATCH_UI_MICROFORMAT_SLOT) {
        return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active);
      }

      if (WATCH_UI_HIDDEN_FLEXY_SLOTS.has(prop)) {
        const isHidden = watchUiIsContainerHidden(this, host, cid);
        return applyStamperSlotPolicy(this, prop, cid, rec, origApply, active && isHidden);
      }

      return origApply.apply(this, arguments);
    });

    wrapMethod(target, 'updateEngagementPanelExpanded_', (orig) => function hyperFlexyPanelExpanded() {
      activeFlexyCtrl = this;
      const origApply = this.__ythoOrigStamperApply;
      if (isFn(origApply)) {
        watchUiFlushAllPending(this, origApply, ['panels', 'inline-panels']);
      }
      const host = this.hostElement || this;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) {
        flexyFlushDeferredPanelsLocation(this);
      }
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) {
        flexyFlushDeferredPanelsLocation(this);
      }
      if (pendingActivePanelItems.size > 0) {
        scheduleActivePanelItemReplay(host);
      }
      return res;
    });

    wrapMethod(target, 'onYtEngagementPanelVisibleChanged', (orig) => function hyperFlexyPanelVisibleChanged() {
      const host = this.hostElement || this;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) {
        flexyFlushDeferredPanelsLocation(this);
      }
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host)) {
        flexyFlushDeferredPanelsLocation(this);
      }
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
          return orig.apply(this, arguments);
        }
        if (!this.__ythoFsPanelsDeferred) {
          this.__ythoFsPanelsDeferred = {
            orig,
            theater: Boolean(this.theater),
            iMaxTheaterMode: isImaxTheater,
            isTwoColumns: Boolean(this.isTwoColumns_),
            liveChat: Boolean(this.liveChatPresentAndExpanded),
            fixedPanel: Boolean(this.fixedPanelExpanded),
            centeredPlayerMode: Boolean(this.centeredPlayerMode),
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
        const panelsStillInNormalSlot = Boolean(panelsEl && fullBleedEl && panelsEl.parentElement !== fullBleedEl);
        if (
          panelsStillInNormalSlot &&
          snap.theater === Boolean(this.theater) &&
          snap.iMaxTheaterMode === isImaxTheater &&
          snap.isTwoColumns === Boolean(this.isTwoColumns_) &&
          snap.liveChat === Boolean(this.liveChatPresentAndExpanded) &&
          snap.fixedPanel === Boolean(this.fixedPanelExpanded) &&
          snap.centeredPlayerMode === Boolean(this.centeredPlayerMode)
        ) {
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
      if (!WATCH_UI_STRUCTURED_DESC_SLOTS.has(prop)) {
        return origApply.apply(this, arguments);
      }
      const host = this.hostElement || this;
      const wantIdle = Boolean(config.enabled && config.instantWatchPaint && host?.hidden === true);
      return applyStamperSlotPolicy(this, prop, cid, rec, origApply, wantIdle);
    });

    const flushIfVisible = (orig) => function hyperSdcFlushVisible() {
      const host = this.hostElement || this;
      if ((!host || host.hidden !== true) && isFn(this.__ythoOrigStamperApply)) {
        watchUiFlushAllPending(this, this.__ythoOrigStamperApply);
      }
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
    for (const prop of WATCH_UI_STRUCTURED_DESC_SLOTS) {
      watchUiDeferSlot(ctrl, prop, sd[prop]?.id || sd[prop]?.container, prioMap);
    }
  }

  // Override initialCount for the watch sidebar and cap watch comments initial stamping,
  // remembering the original so it is restored when disabled or reused elsewhere.
  function setSidebarInitialCount(inst, apply, targetCount = null) {
    if (apply) {
      if (!inst.__ythoInitCountSaved) {
        inst.__ythoInitCountSaved = true;
        inst.__ythoOrigInitialCount = inst.initialCount;
      }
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

  function applyItemSectionProto(target) {
    wrapMethod(target, 'setInitialItemsOnDataChanged', (orig) => function hyperSecIsrInitCount() {
      let apply = false;
      let targetCount = null;
      if (config.enabled && config.instantWatchPaint) {
        const host = this.hostElement || this;
        if (isFn(host?.closest)) {
          if (host.closest(WATCH_UI_SECONDARY_ANCESTOR)) {
            apply = true;
          } else if (host.closest(WATCH_UI_COMMENTS_ANCESTOR)) {
            const baseCount = this.__ythoInitCountSaved ? this.__ythoOrigInitialCount : this.initialCount;
            if (!Number.isFinite(baseCount) || baseCount <= 0 || baseCount > WATCH_UI_COMMENTS_INITIAL_COUNT) {
              apply = true;
              targetCount = WATCH_UI_COMMENTS_INITIAL_COUNT;
            }
          }
        }
      }
      setSidebarInitialCount(this, apply, targetCount);
      return orig.apply(this, arguments);
    });
  }

  function patchWatchComponent(tag, applyCtrlProto, applyCtrlInstance = null, isExtra = false) {
    const registerPatch = (ctor) => {
      const proto = ctor?.prototype;
      const isPolySiWrapper = isObj(proto) && (isFn(proto.mountComponent) || isFn(proto.createElement));
      const syncHostController = (host) => {
        if (!host) return;
        const ctrl = host.polymerController || host.inst || (isPolySiWrapper ? null : host);
        if (!ctrl) return;
        const ctrlProto = isObj(ctrl) ? Object.getPrototypeOf(ctrl) : null;
        if (ctrlProto && ctrlProto !== Object.prototype && watchUiMarkOwn(ctrlProto, `__ythoWatchUi_${tag}`)) {
          applyCtrlProto(ctrlProto);
        }
        if (applyCtrlInstance) applyCtrlInstance(ctrl, host);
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

      if (isObj(proto)) {
        for (const hook of ['mountComponent', 'createElement']) {
          if (isFn(proto[hook])) {
            wrapMethod(proto, hook, (orig) => function hyperWatchUiPolySi() {
              const res = orig.apply(this, arguments);
              syncHostController(this);
              return res;
            });
          }
        }
      }

      if (doc && doc.readyState !== 'loading' && isFn(doc.querySelectorAll)) {
        const mounted = doc.querySelectorAll(tag);
        for (let i = 0; i < mounted.length; i++) {
          syncHostController(mounted[i]);
        }
      }
    };
    if (isExtra && extraTagPatches) {
      extraTagPatches.set(tag, registerPatch);
    } else {
      pendingTags[tag] = registerPatch;
    }
  }

  const initPath = win?.location?.pathname;
  const deferWatchTags = typeof initPath === 'string' && !initPath.startsWith('/watch') && !initPath.startsWith('/live/');

  patchWatchComponent('ytd-masthead', applyMastheadProto, null, true);
  patchWatchComponent('ytd-app', applyAppProto, null, true);
  patchWatchComponent('ytd-page-manager', applyPageManagerProto);
  patchWatchComponent('ytd-watch-flexy', applyWatchFlexyProto, primeFlexyInstance, deferWatchTags);
  patchWatchComponent(
    'ytd-structured-description-content-renderer',
    applyStructuredDescProto,
    primeStructuredDescInstance,
    deferWatchTags
  );
  patchWatchComponent('ytd-watch-next-secondary-results-renderer', applySecondaryResultsProto, null, deferWatchTags);
  patchWatchComponent('ytd-item-section-renderer', applyItemSectionProto);
}
