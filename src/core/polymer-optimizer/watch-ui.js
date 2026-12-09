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
  'yt-show-engagement-panel',
]);
const WATCH_UI_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
const WATCH_UI_SECONDARY_ANCESTOR = '#secondary, ytd-watch-next-secondary-results-renderer';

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

function watchUiGetPendingMap(ctrl, create = false) {
  if (!ctrl) return null;
  if (!ctrl.__ythoPendingStamp && create) {
    ctrl.__ythoPendingStamp = new Map();
  }
  return ctrl.__ythoPendingStamp || null;
}

function watchUiGetJobPrioMap(ctrl, create = false) {
  if (!ctrl) return null;
  if (!ctrl.__ythoJobPrio && create) {
    ctrl.__ythoJobPrio = Object.create(null);
  }
  return ctrl.__ythoJobPrio || null;
}

function watchUiFlushPendingCid(ctrl, cid, origApply) {
  const pending = watchUiGetPendingMap(ctrl, false);
  if (!pending || !pending.has(cid)) return false;
  const entry = pending.get(cid);
  pending.delete(cid);
  const slot = watchUiEnsureWritableSlot(ctrl, entry.prop);
  if (slot) {
    delete slot.initialRenderPriority;
    slot.renderPriority = undefined;
  }
  watchUiResetRenderJob(ctrl, cid);
  const prioMap = watchUiGetJobPrioMap(ctrl, false);
  if (prioMap) delete prioMap[cid];
  origApply.call(ctrl, entry.prop, entry.cid, entry.rec);
  return true;
}

function watchUiFlushAllPending(ctrl, origApply, filterCids = null) {
  const pending = watchUiGetPendingMap(ctrl, false);
  if (!pending || pending.size === 0) return;
  const cids = filterCids || Array.from(pending.keys());
  for (let i = 0; i < cids.length; i++) {
    watchUiFlushPendingCid(ctrl, cids[i], origApply);
  }
}

export function registerWatchUiPatches(ctx, pendingTags, helpers) {
  const { doc, config } = ctx;
  const { wrapMethod, patchPolymerTarget } = helpers;

  function getTargetSidebarInitialCount() {
    const cfgCap = Number(config.maxInitialSidebarItems) || 12;
    return Math.max(6, Math.min(cfgCap, 8));
  }

  function applyStamperSlotPolicy(ctrl, prop, cid, rec, origApply, wantIdle) {
    const slot = watchUiEnsureWritableSlot(ctrl, prop);
    if (!slot) return origApply.call(ctrl, prop, cid, rec);
    const isRootPath = rec && prop === rec.path;
    const prioMap = watchUiGetJobPrioMap(ctrl, true);
    const pending = watchUiGetPendingMap(ctrl, true);

    if (isRootPath) {
      if (wantIdle) {
        delete slot.initialRenderPriority;
        slot.renderPriority = 0;
        if (prioMap[cid] !== 0) {
          watchUiResetRenderJob(ctrl, cid);
          prioMap[cid] = 0;
        }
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
          (args[1].changeEngagementPanelVisibilityAction || args[1].showEngagementPanelEndpoint)
      );
      if (!hasPanelArg && !WATCH_UI_PANEL_OPEN_ACTIONS.has(actionName)) return;
      const origApply = ctrl?.__ythoOrigStamperApply;
      if (isFn(origApply)) {
        watchUiFlushAllPending(ctrl, origApply, ['panels', 'inline-panels']);
      }
    }, { capture: true, passive: true });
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
    wrapMethod(target, 'stampDomArray_', (orig) => function hyperFlexyStampDone(_arr, cid) {
      const pending = watchUiGetPendingMap(this, false);
      if (pending && cid) pending.delete(cid);
      return orig.apply(this, arguments);
    });

    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperFlexyStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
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
      const origApply = this.__ythoOrigStamperApply;
      if (isFn(origApply)) {
        watchUiFlushAllPending(this, origApply, ['panels', 'inline-panels']);
      }
      return orig.apply(this, arguments);
    });
  }

  function primeFlexyInstance(ctrl, host) {
    if (!ctrl || !config.enabled || !config.instantWatchPaint) return;
    const el = host || ctrl.hostElement || ctrl;
    bindFlexyPanelFlushListener(ctrl, el);
    const sd = ctrl.stampDom;
    if (!isObj(sd)) return;
    const prioMap = watchUiGetJobPrioMap(ctrl, true);
    for (const prop of WATCH_UI_PANEL_SLOTS) {
      const cid = sd[prop]?.id || sd[prop]?.container;
      if (!cid || watchUiHasExpandedPanelDom(el, cid)) continue;
      const slot = watchUiEnsureWritableSlot(ctrl, prop);
      if (slot && prioMap[cid] !== 0) {
        delete slot.initialRenderPriority;
        slot.renderPriority = 0;
        watchUiResetRenderJob(ctrl, cid);
        prioMap[cid] = 0;
      }
    }
    for (const prop of WATCH_UI_HIDDEN_FLEXY_SLOTS) {
      const cid = sd[prop]?.id || sd[prop]?.container;
      if (!cid || !watchUiIsContainerHidden(ctrl, el, cid)) continue;
      const slot = watchUiEnsureWritableSlot(ctrl, prop);
      if (slot && prioMap[cid] !== 0) {
        delete slot.initialRenderPriority;
        slot.renderPriority = 0;
        watchUiResetRenderJob(ctrl, cid);
        prioMap[cid] = 0;
      }
    }
    if (sd[WATCH_UI_MICROFORMAT_SLOT]) {
      const cid = sd[WATCH_UI_MICROFORMAT_SLOT].id || sd[WATCH_UI_MICROFORMAT_SLOT].container;
      const slot = watchUiEnsureWritableSlot(ctrl, WATCH_UI_MICROFORMAT_SLOT);
      if (slot && cid && prioMap[cid] !== 0) {
        delete slot.initialRenderPriority;
        slot.renderPriority = 0;
        watchUiResetRenderJob(ctrl, cid);
        prioMap[cid] = 0;
      }
    }
  }

  function applyStructuredDescProto(target) {
    wrapMethod(target, 'stampDomArray_', (orig) => function hyperSdcStampDone(_arr, cid) {
      const pending = watchUiGetPendingMap(this, false);
      if (pending && cid) pending.delete(cid);
      return orig.apply(this, arguments);
    });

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
    const prioMap = watchUiGetJobPrioMap(ctrl, true);
    for (const prop of WATCH_UI_STRUCTURED_DESC_SLOTS) {
      const cid = sd[prop]?.id || sd[prop]?.container;
      if (!cid) continue;
      const slot = watchUiEnsureWritableSlot(ctrl, prop);
      if (slot && prioMap[cid] !== 0) {
        delete slot.initialRenderPriority;
        slot.renderPriority = 0;
        watchUiResetRenderJob(ctrl, cid);
        prioMap[cid] = 0;
      }
    }
  }

  function applySecondaryResultsProto(target) {
    wrapMethod(target, 'setInitialItemsOnDataChanged', (orig) => function hyperSecInitCount() {
      if (config.enabled && config.instantWatchPaint) {
        this.initialCount = getTargetSidebarInitialCount();
      }
      return orig.apply(this, arguments);
    });
  }

  function applyItemSectionProto(target) {
    wrapMethod(target, 'setInitialItemsOnDataChanged', (orig) => function hyperSecIsrInitCount() {
      if (config.enabled && config.instantWatchPaint) {
        const host = this.hostElement || this;
        if (isFn(host?.closest) && host.closest(WATCH_UI_SECONDARY_ANCESTOR)) {
          this.initialCount = getTargetSidebarInitialCount();
        }
      }
      return orig.apply(this, arguments);
    });
  }

  function patchWatchComponent(tag, applyCtrlProto, applyCtrlInstance = null) {
    pendingTags[tag] = (ctor) => {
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
          wrapMethod(target, 'created', (orig) => function hyperWatchUiCreated() {
            const res = orig.apply(this, arguments);
            applyCtrlInstance(this, this.hostElement || this);
            return res;
          });
          wrapMethod(target, 'attached', (orig) => function hyperWatchUiAttached() {
            const res = orig.apply(this, arguments);
            applyCtrlInstance(this, this.hostElement || this);
            return res;
          });
        }
      });

      if (isObj(proto)) {
        if (isFn(proto.mountComponent)) {
          wrapMethod(proto, 'mountComponent', (origMount) => function hyperWatchUiMount() {
            const res = origMount.apply(this, arguments);
            syncHostController(this);
            return res;
          });
        }
        if (isFn(proto.createElement)) {
          wrapMethod(proto, 'createElement', (origCreate) => function hyperWatchUiCreate() {
            const res = origCreate.apply(this, arguments);
            syncHostController(this);
            return res;
          });
        }
      }

      if (doc && isFn(doc.querySelectorAll)) {
        const mounted = doc.querySelectorAll(tag);
        for (let i = 0; i < mounted.length; i++) {
          syncHostController(mounted[i]);
        }
      }
    };
  }

  patchWatchComponent('ytd-page-manager', applyPageManagerProto);
  patchWatchComponent('ytd-watch-flexy', applyWatchFlexyProto, primeFlexyInstance);
  patchWatchComponent(
    'ytd-structured-description-content-renderer',
    applyStructuredDescProto,
    primeStructuredDescInstance
  );
  patchWatchComponent('ytd-watch-next-secondary-results-renderer', applySecondaryResultsProto);
  patchWatchComponent('ytd-item-section-renderer', applyItemSectionProto);
}
