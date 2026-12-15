import { isFn, isObj } from '../dom-helpers.js';
import { poEnsureWritableSlot, poHasOwn, poResetRenderJob, registerColdFeedPatches } from './cold-feed.js';
import { mountDeferredWatchUi } from './watch-ui-deferred.js';

// Active panel replay (guarding Array.isArray(entry.detail?.returnValue)) lives in watch-ui-deferred.js.
const WATCH_META_ADS_SLOT = 'videoPrimaryInfoRenderer.videoActionsDuringAds';
const WATCH_UI_MICROFORMAT_SLOT = 'playerData.microformat';
const WATCH_UI_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';

let watchUiBootSetsCache = null;
function getWatchUiBootSets() {
  if (watchUiBootSetsCache) return watchUiBootSetsCache;
  const s = (a) => new Set(a);
  return (watchUiBootSetsCache = {
    panelSlots: s(['engagementPanels', 'inlineEngagementPanels']),
    hiddenFlexySlots: s(['info', 'meta', 'fixedSideMenu']),
    deferredAdSlots: s(['playerAds', 'data.survey', 'merchandise', 'ticketShelf', 'clarifyBox']),
    flexyPromoteSlots: s(['watchMetadata', 'primary', 'secondary', 'related', 'watchNextResults', 'secondaryResults', 'videoPrimaryInfo', 'videoSecondaryInfo', 'commentsEntryPointTeaser']),
    flexyPromoteCids: s(['watch-metadata', 'above-the-fold', 'primary', 'primary-inner', 'secondary', 'secondary-inner', 'related']),
    metaPromoteSlots: s(['videoPrimaryInfoRenderer.videoActions', 'videoSecondaryInfoRenderer.subscribeButton', 'title', 'videoPrimaryInfoRenderer', 'videoPrimaryInfoRenderer.title', 'videoPrimaryInfoRenderer.viewCount', 'videoSecondaryInfoRenderer', 'videoSecondaryInfoRenderer.owner', 'owner', 'videoOwner', 'description', 'topRow', 'bottomRow', 'aboveTheFold', 'actions', 'subscribeButton', 'commentTeaser']),
    metaPromoteCids: s(['menu', 'subscribe-button', 'title', 'owner', 'top-row', 'bottom-row', 'description', 'description-inner', 'actions', 'actions-inner', 'comment-teaser']),
    panelCids: s(['panels', 'inline-panels']),
  });
}

export function poMarkWrapped(fn) {
  try { fn.__ytHyperOptWrapped = true; } catch { try { Object.defineProperty(fn, '__ytHyperOptWrapped', { value: true }); } catch {} }
  return fn;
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

function watchUiApplyStamperSlotPolicy(ctrl, prop, cid, rec, origApply, wantIdle) {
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

export function poMarkPatched(proto, markerKey = '__ytHyperOptPatched') {
  if (!proto || proto[markerKey]) return false;
  try { Object.defineProperty(proto, markerKey, { value: true, configurable: true }); } catch {}
  return true;
}

export function poWrapMethod(target, method, buildWrapper) {
  if (!isObj(target)) return;
  const orig = target[method];
  if (!isFn(orig) || orig.__ytHyperOptWrapped) return;
  const wrapped = poMarkWrapped(buildWrapper(orig));
  try { target[method] = wrapped; } catch {}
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
    } else {
      proto.__ythoRegCbs.push(applyToTarget);
    }
  }
}

export function poDeferAfterFsPolish(win, getUntil, instance, slotKey, invoke) {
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
    const rem = getUntil() - Date.now();
    if (rem > 0) { scheduleTimer(runAfterWindow, rem); return; }
    const raf = isFn(win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : (cb) => scheduleTimer(cb, 0);
    raf(() => { state.pending = false; const fn = state.invoke; state.invoke = null; if (isFn(fn)) fn(); });
  };
  scheduleTimer(runAfterWindow, Math.max(0, getUntil() - Date.now()));
}

function registerWatchUiBootPatches(ctx, pendingTags, extraTagPatches) {
  const { win, doc, config } = ctx;
  let activeFlexyCtrl = null;
  const fallbackPatchedCtrlProtos = new WeakSet();
  const discoveredFlexyTargets = new Set();
  const discoveredAppTargets = new Set();
  const deferredHooks = {
    getCommentHelpers: null,
    onFlexyPanelsStamped: null,
    bindFlexyFlush: null,
    applyFlexyDeferredProto: null,
    primeFlexyDeferredInstance: null,
    applyAppDeferredProto: null,
  };

  const runWatchUiBoost = (fn) => {
    if (isFn(ctx?.runWithWatchUiUpdate)) return ctx.runWithWatchUiUpdate(fn);
    if (isFn(ctx?.runWithWatchPageDataUpdate)) return ctx.runWithWatchPageDataUpdate(fn);
    return fn();
  };

  const getTargetSidebarInitialCount = () => Math.max(6, Number(config.maxInitialSidebarItems) || 12) + 2;

  function setSidebarInitialCount(inst, apply, targetCount = null) {
    if (apply) {
      if (!inst.__ythoInitCountSaved) { inst.__ythoInitCountSaved = true; inst.__ythoOrigInitialCount = inst.initialCount; }
      inst.initialCount = targetCount !== null ? targetCount : getTargetSidebarInitialCount();
    } else if (inst.__ythoInitCountSaved) {
      inst.initialCount = inst.__ythoOrigInitialCount;
      inst.__ythoInitCountSaved = false;
    }
  }

  function wrapStampDomArray(target, isFlexy = false) {
    poWrapMethod(target, 'stampDomArray_', (orig) => function hyperStampDone(_arr, cid) {
      if (cid) this.__ythoPendingStamp?.delete(cid);
      const res = orig.apply(this, arguments);
      if (isFlexy && cid && getWatchUiBootSets().panelCids.has(cid)) {
        deferredHooks.onFlexyPanelsStamped?.(this.hostElement || this);
      }
      return res;
    });
  }

  function wrapWithWatchDataBoost(target, methods) {
    for (let i = 0; i < methods.length; i++) {
      poWrapMethod(target, methods[i], (orig) => function hyperAroundVideoFast() {
        if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost)) {
          return runWatchUiBoost(() => orig.apply(this, arguments));
        }
        return orig.apply(this, arguments);
      });
    }
  }

  function applyPageManagerProto(target) {
    poWrapMethod(target, 'shouldRunWatchNextLoadedTransition', (orig) => function hyperSkipWatchViewTransition() {
      return config.enabled && (config.instantWatchPaint || config.disableHeavyTransitions) ? false : orig.apply(this, arguments);
    });
    for (const m of ['updatePageData', 'setPageData', 'attachPage']) {
      poWrapMethod(target, m, (orig) => function hyperFastWatchPageData(pageData) {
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

  function applyWatchFlexyBootProto(target) {
    wrapStampDomArray(target, true);
    wrapWithWatchDataBoost(target, ['pageDataChanged', 'dataChanged', 'watchNextDataChanged_', 'videoDataChanged_']);
    poWrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperFlexyStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
      activeFlexyCtrl = this;
      const active = Boolean(config.enabled && config.instantWatchPaint);
      const host = this.hostElement || this;
      deferredHooks.bindFlexyFlush?.(this, host);
      const s = getWatchUiBootSets();
      if ((config.enabled && (config.trimPayloads || config.trimWatchPayload || config.instantWatchPaint)) && s.deferredAdSlots.has(prop)) {
        const adSlot = poEnsureWritableSlot(this, prop);
        if (adSlot) { adSlot.initialRenderPriority = 0; adSlot.renderPriority = 0; }
        return origApply.apply(this, arguments);
      }
      if (active && (s.flexyPromoteSlots.has(prop) || s.flexyPromoteCids.has(cid))) {
        const promSlot = poEnsureWritableSlot(this, prop);
        if (promSlot) { promSlot.initialRenderPriority = 4; promSlot.renderPriority = 4; }
        const res = runWatchUiBoost(() => origApply.apply(this, arguments));
        if (prop === 'watchMetadata' || prop === 'secondary' || cid === 'watch-metadata' || cid === 'secondary') {
          ctx?.onWatchHeroUiPainted?.();
        }
        return res;
      }
      if (s.panelSlots.has(prop)) {
        const isRoot = Boolean(rec && prop === rec.path);
        const expanded = (isRoot && watchUiHasExpandedPanelData(rec.value)) || (!isRoot && String(rec?.value || '') === WATCH_UI_EXPANDED_VIS) || watchUiHasExpandedPanelDom(this, host, cid);
        return watchUiApplyStamperSlotPolicy(this, prop, cid, rec, origApply, active && !expanded);
      }
      if (prop === WATCH_UI_MICROFORMAT_SLOT) return watchUiApplyStamperSlotPolicy(this, prop, cid, rec, origApply, active);
      if (s.hiddenFlexySlots.has(prop)) return watchUiApplyStamperSlotPolicy(this, prop, cid, rec, origApply, active && watchUiIsContainerHidden(this, host, cid));
      return origApply.apply(this, arguments);
    });
    if (deferredHooks.applyFlexyDeferredProto) deferredHooks.applyFlexyDeferredProto(target);
    else if (isObj(target)) discoveredFlexyTargets.add(target);
  }

  function primeFlexyInstance(ctrl, host) {
    if (!ctrl) return;
    activeFlexyCtrl = ctrl;
    if (!config.enabled) return;
    const sd = ctrl.stampDom;
    const s = getWatchUiBootSets();
    if ((config.trimWatchPayload || config.trimPayloads) && isObj(sd)) {
      for (const prop of s.deferredAdSlots) {
        const adSlot = poEnsureWritableSlot(ctrl, prop);
        if (adSlot) { adSlot.initialRenderPriority = 0; adSlot.renderPriority = 0; }
      }
    }
    if (!config.instantWatchPaint) return;
    const el = host || ctrl.hostElement || ctrl;
    deferredHooks.primeFlexyDeferredInstance?.(ctrl, el);
    deferredHooks.bindFlexyFlush?.(ctrl, el);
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
    for (const prop of s.flexyPromoteSlots) {
      if (isObj(sd[prop])) {
        const promSlot = poEnsureWritableSlot(ctrl, prop);
        if (promSlot) { promSlot.initialRenderPriority = 4; promSlot.renderPriority = 4; }
      }
    }
  }

  function applySecondaryResultsProto(target) {
    poWrapMethod(target, 'setInitialItemsOnDataChanged', (orig) => function hyperSecInitCount() {
      setSidebarInitialCount(this, Boolean(config.enabled && config.instantWatchPaint));
      if (config.enabled && (config.instantWatchPaint || config.warpHydrationBoost)) {
        return runWatchUiBoost(() => orig.apply(this, arguments));
      }
      return orig.apply(this, arguments);
    });
    wrapWithWatchDataBoost(target, ['dataChanged', 'rendererStamperApplyChangeRecord_']);
  }

  function applyAroundVideoFastProto(target) {
    wrapWithWatchDataBoost(target, ['dataChanged', 'pageDataChanged', 'rendererStamperApplyChangeRecord_']);
  }

  const WATCH_META_METHODS = ['dataChanged', 'pageDataChanged', 'videoDataChanged_', 'watchNextDataChanged_'];
  function applyWatchMetadataProto(target) {
    wrapWithWatchDataBoost(target, WATCH_META_METHODS);
    poWrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperWatchMetaStamper(prop, cid) {
      const s = getWatchUiBootSets();
      if (config.enabled && config.instantWatchPaint && (s.metaPromoteSlots.has(prop) || s.metaPromoteCids.has(cid))) {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { slot.initialRenderPriority = 4; slot.renderPriority = 4; }
        const res = runWatchUiBoost(() => origApply.apply(this, arguments));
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
    if (config.instantWatchPaint) {
      for (const prop of getWatchUiBootSets().metaPromoteSlots) {
        const slot = poEnsureWritableSlot(ctrl, prop);
        if (slot) { slot.initialRenderPriority = 4; slot.renderPriority = 4; }
      }
    }
    if (config.instantWatchPaint || config.trimWatchPayload || config.trimPayloads) {
      const adsSlot = poEnsureWritableSlot(ctrl, WATCH_META_ADS_SLOT);
      if (adsSlot) { delete adsSlot.initialRenderPriority; adsSlot.renderPriority = 0; }
    }
  }

  function buildWatchComponentPatcher(tag, applyCtrlProto, applyCtrlInstance = null, hookControllerDiscovery = false, opts = null) {
    const markerKey = opts?.markerKey || '__ytHyperOptPatched';
    const syncedKey = markerKey === '__ytHyperOptPatched' ? '__ythoSynced' : `__ythoSynced_${markerKey}`;
    const installGhostTrap = Boolean(opts?.installGhostTrap);
    const canTeardownTraps = !applyCtrlInstance && !hookControllerDiscovery && !installGhostTrap && !opts?.keepTraps;

    return (ctor, mountedSyncBatch = null) => {
      const proto = ctor?.prototype;
      const isPolySiWrapper = isObj(proto) && (isFn(proto.mountComponent) || isFn(proto.createElement));
      let ctrlProtoDone = false;
      let patchedMethodNames = null;
      let trapsTornDown = false;
      const savedPropDescs = [];
      let origCreateElement = null;
      let origMountComponent = null;

      const collectWrappedMethods = (obj) => {
        const names = [];
        try {
          const keys = Object.getOwnPropertyNames(obj);
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (k === 'constructor') continue;
            const d = Object.getOwnPropertyDescriptor(obj, k);
            if (d && isFn(d.value) && d.value.__ytHyperOptWrapped) names.push(k);
          }
        } catch {}
        return names;
      };

      const hasOwnUnwrappedMethod = (obj) => {
        if (!patchedMethodNames || !isObj(obj)) return true;
        for (let i = 0; i < patchedMethodNames.length; i++) {
          const m = patchedMethodNames[i];
          if (poHasOwn(obj, m) && isFn(obj[m]) && !obj[m].__ytHyperOptWrapped) return true;
        }
        return false;
      };

      const teardownProtoTraps = () => {
        if (trapsTornDown || !canTeardownTraps || !isObj(proto)) return;
        trapsTornDown = true;
        for (let i = 0; i < savedPropDescs.length; i++) {
          const [cProp, origDesc] = savedPropDescs[i];
          try {
            if (origDesc) Object.defineProperty(proto, cProp, origDesc);
            else delete proto[cProp];
          } catch {}
        }
        if (origCreateElement && proto.createElement?.__ytHyperOptWrapped) {
          try { proto.createElement = origCreateElement; } catch {}
        }
        if (origMountComponent && proto.mountComponent?.__ytHyperOptWrapped) {
          try { proto.mountComponent = origMountComponent; } catch {}
        }
      };

      const patchCtrlObj = (ctrl, host) => {
        if (!isObj(ctrl)) return false;
        const ch = deferredHooks.getCommentHelpers?.();
        const ctrlProto = Object.getPrototypeOf(ctrl);
        const protosSet = ch?.patchedCtrlProtos || fallbackPatchedCtrlProtos;
        let patched = false;
        if (ctrlProto && ctrlProto !== Object.prototype) {
          if (!protosSet.has(ctrlProto) && watchUiMarkOwn(ctrlProto, `__ythoWatchUi_${markerKey}_${tag}`)) {
            applyCtrlProto(ctrlProto);
            patched = true;
          }
          if (!patchedMethodNames) {
            const found = collectWrappedMethods(ctrlProto);
            if (found.length > 0) {
              patchedMethodNames = found;
              ctrlProtoDone = true;
            }
          }
        }
        if (hookControllerDiscovery && ch?.patchControllerProtoFromObj(ctrl)) patched = true;
        if (applyCtrlInstance) applyCtrlInstance(ctrl, host);
        if (ctrlProtoDone && canTeardownTraps) teardownProtoTraps();
        return patched;
      };

      const syncHostController = (host) => {
        if (!host) return false;
        const ctrl = host.polymerController || host.inst || host.__dataHost || (isPolySiWrapper ? null : host);
        const syncVal = ctrl || (isPolySiWrapper ? null : true);
        if (syncVal && host[syncedKey] === syncVal) return false;
        const ch = deferredHooks.getCommentHelpers?.();
        let ctrlProtoPatched = false;
        if (ctrl) {
          if (patchCtrlObj(ctrl, host)) ctrlProtoPatched = true;
          if (hookControllerDiscovery && ch?.unwrapAndPatchCtrl(host)) ctrlProtoPatched = true;
          if (ctrl !== host && (!ctrlProtoDone || hasOwnUnwrappedMethod(ctrl))) applyCtrlProto(ctrl);
          if (hookControllerDiscovery) ch?.patchOwnWatchMethods(ctrl);
          host[syncedKey] = ctrl;
        } else if (!isPolySiWrapper) {
          host[syncedKey] = true;
        }
        if (!ctrlProtoDone || hasOwnUnwrappedMethod(host)) applyCtrlProto(host);
        if (hookControllerDiscovery) ch?.patchOwnWatchMethods(host);
        return ctrlProtoPatched;
      };

      poPatchPolymerTarget(ctor, (target) => {
        applyCtrlProto(target);
        if (applyCtrlInstance) {
          for (const hook of ['created', 'attached']) {
            poWrapMethod(target, hook, (orig) => function hyperWatchUiHook() {
              const res = orig.apply(this, arguments);
              applyCtrlInstance(this, this.hostElement || this);
              return res;
            });
          }
        }
      }, markerKey);

      if (installGhostTrap && isObj(proto)) deferredHooks.getCommentHelpers?.()?.installGhostCommentsProtoTrap(proto);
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
            const trapSet = function (v) {
              inhDesc.set.call(this, v);
              if (isObj(v)) {
                patchCtrlObj(v, this);
                if (!ctrlProtoDone) applyCtrlProto(v);
                if (hookControllerDiscovery) deferredHooks.getCommentHelpers?.()?.patchOwnWatchMethods(v);
                this[syncedKey] = v;
              }
            };
            trapSet.__ythoCtrlTrap = true;
            try { Object.defineProperty(proto, cProp, { configurable: true, enumerable: true, get: inhDesc.get ? function () { return inhDesc.get.call(this); } : undefined, set: trapSet }); } catch {}
          } else if (!ownDesc && !(cProp in proto)) {
            savedPropDescs.push([cProp, undefined]);
            const trapSet = function (v) {
              try { Object.defineProperty(this, cProp, { value: v, writable: true, configurable: true, enumerable: true }); } catch {}
              if (isObj(v)) {
                patchCtrlObj(v, this);
                if (!ctrlProtoDone) applyCtrlProto(v);
                if (hookControllerDiscovery) deferredHooks.getCommentHelpers?.()?.patchOwnWatchMethods(v);
                this[syncedKey] = v;
              }
            };
            trapSet.__ythoCtrlTrap = true;
            try { Object.defineProperty(proto, cProp, { configurable: true, enumerable: true, get() { return undefined; }, set: trapSet }); } catch {}
          }
        }
        if (isFn(proto.createElement) && !proto.createElement.__ytHyperOptWrapped) {
          origCreateElement = proto.createElement;
          poWrapMethod(proto, 'createElement', (orig) => function hyperWatchUiCreateEl() {
            const res = orig.apply(this, arguments);
            const patched = isObj(res) && patchCtrlObj(res, this);
            if (isObj(res) && hookControllerDiscovery) deferredHooks.getCommentHelpers?.()?.patchOwnWatchMethods(res);
            if (!patched || (this.polymerController !== res && this.inst !== res && this.__dataHost !== res)) syncHostController(this);
            else if (hookControllerDiscovery) deferredHooks.getCommentHelpers?.()?.patchOwnWatchMethods(this);
            return res;
          });
        }
        if (isFn(proto.mountComponent) && !proto.mountComponent.__ytHyperOptWrapped) {
          origMountComponent = proto.mountComponent;
          poWrapMethod(proto, 'mountComponent', (orig) => function hyperWatchUiMount() {
            if (this.polymerController || this.inst || this.__dataHost) syncHostController(this);
            const res = orig.apply(this, arguments);
            syncHostController(this);
            if (isObj(res) && res !== this.polymerController && res !== this.inst && res !== this.__dataHost) {
              patchCtrlObj(res, this);
              if (!ctrlProtoDone) applyCtrlProto(res);
              if (hookControllerDiscovery) deferredHooks.getCommentHelpers?.()?.patchOwnWatchMethods(res);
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
            poWrapMethod(proto, h, (orig) => function hyperCtrlDiscover() {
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
        if (mountedSyncBatch) {
          const prev = mountedSyncBatch.get(tag);
          mountedSyncBatch.set(tag, prev ? (el) => { prev(el); syncHostController(el); } : syncHostController);
        } else { const mounted = doc.querySelectorAll(tag); for (let i = 0; i < mounted.length; i++) syncHostController(mounted[i]); }
      }
    };
  }

  function patchWatchComponent(tag, applyCtrlProto, applyCtrlInstance = null, isExtra = false, hookControllerDiscovery = false) {
    let effectiveApplyProto = applyCtrlProto;
    let opts = null;
    if (tag === 'ytd-app') {
      effectiveApplyProto = (target) => {
        applyCtrlProto(target);
        if (deferredHooks.applyAppDeferredProto) deferredHooks.applyAppDeferredProto(target);
        else if (isObj(target)) discoveredAppTargets.add(target);
      };
      opts = { keepTraps: true };
    } else if (tag === 'ytd-watch-flexy' || tag === 'ytd-watch-grid') {
      opts = { keepTraps: true };
    }
    const registerPatch = buildWatchComponentPatcher(tag, effectiveApplyProto, applyCtrlInstance, hookControllerDiscovery, opts);
    if (isExtra && extraTagPatches) extraTagPatches.set(tag, registerPatch);
    else pendingTags[tag] = registerPatch;
  }

  const initPath = win?.location?.pathname;
  const deferWatchTags = typeof initPath === 'string' && !initPath.startsWith('/watch') && !initPath.startsWith('/live/');
  patchWatchComponent('ytd-page-manager', applyPageManagerProto);
  patchWatchComponent('ytd-watch-flexy', applyWatchFlexyBootProto, primeFlexyInstance, deferWatchTags);
  patchWatchComponent('ytd-watch-grid', applyWatchFlexyBootProto, primeFlexyInstance, deferWatchTags);
  patchWatchComponent('ytd-watch-metadata', applyWatchMetadataProto, primeWatchMetadataInstance, deferWatchTags);
  registerColdFeedPatches(ctx, patchWatchComponent, poWrapMethod, null, poPatchPolymerTarget);
  patchWatchComponent('ytd-watch-next-secondary-results-renderer', applySecondaryResultsProto, null, deferWatchTags);
  for (const t of ['ytd-video-owner-renderer', 'ytd-video-primary-info-renderer', 'ytd-video-secondary-info-renderer']) {
    patchWatchComponent(t, applyAroundVideoFastProto, null, deferWatchTags);
  }

  return {
    wrapMethod: poWrapMethod,
    markWrapped: poMarkWrapped,
    markOwn: watchUiMarkOwn,
    hasOwnMarker: poHasOwn,
    deferAfterFsPolish: poDeferAfterFsPolish,
    buildWatchComponentPatcher,
    hasExpandedPanelDom: watchUiHasExpandedPanelDom,
    deferSlot: watchUiDeferSlot,
    flushAllPending: watchUiFlushAllPending,
    applyStamperSlotPolicy: watchUiApplyStamperSlotPolicy,
    wrapStampDomArray,
    applyAroundVideoFastProto,
    setSidebarInitialCount,
    extraMap: extraTagPatches,
    deferredHooks,
    flushDeferredTargets: () => {
      if (deferredHooks.applyFlexyDeferredProto && discoveredFlexyTargets.size > 0) {
        for (const t of discoveredFlexyTargets) deferredHooks.applyFlexyDeferredProto(t);
        discoveredFlexyTargets.clear();
      }
      if (deferredHooks.applyAppDeferredProto && discoveredAppTargets.size > 0) {
        for (const t of discoveredAppTargets) deferredHooks.applyAppDeferredProto(t);
        discoveredAppTargets.clear();
      }
    },
    getActiveFlexyCtrl: () => activeFlexyCtrl,
    setActiveFlexyCtrl: (c) => { activeFlexyCtrl = c; },
  };
}

export function installDeferredWatchUi(ctx) {
  const { win, doc } = ctx || {};
  const ce = win?.customElements;
  if (!ce) return;
  if (ctx.__ythoWatchUiInstalled) return;
  ctx.__ythoWatchUiInstalled = true;

  const pendingTags = Object.create(null);
  const extraMap = new Map();
  const bootApi = registerWatchUiBootPatches(ctx, pendingTags, extraMap);
  ctx.__ythoWatchUiBootApi = bootApi;

  const pendingMap = new Map();
  for (const tag of Object.keys(pendingTags)) pendingMap.set(tag, pendingTags[tag]);
  if (doc?.readyState === 'loading' && ctx?.__ythoColdThumbSyncPatches instanceof Map) {
    for (const [tag, patch] of ctx.__ythoColdThumbSyncPatches) {
      if (!pendingMap.has(tag)) pendingMap.set(tag, patch);
    }
    ctx.__ythoColdThumbSyncPatches.clear();
  }
  const mountedSyncBatch = isFn(ce.get) ? new Map() : null;
  if (mountedSyncBatch) {
    for (const [tag, patch] of pendingMap) {
      const existing = ce.get(tag);
      if (existing) { patch(existing, mountedSyncBatch); pendingMap.delete(tag); }
    }
  }

  // On loading documents, synchronously hook ce.define for route-relevant pendingMap ONLY so Polymer
  // constructors are patched BEFORE customElements.define upgrades initial elements.
  // Off-route extraMap tags are NOT registered via ce.whenDefined at document_start; they wait for watch-ui-deferred.js.
  const useSyncDefineForPending = Boolean(doc?.readyState === 'loading' && pendingMap.size > 0 && isFn(ce.define));
  if (pendingMap.size > 0) {
    if (!useSyncDefineForPending && isFn(ce.whenDefined)) {
      for (const [tag, patch] of pendingMap) {
        try { ce.whenDefined(tag).then(() => { const ctor = ce.get?.(tag); if (ctor) patch(ctor); }, () => {}); } catch {}
      }
    } else if (isFn(ce.define)) {
      const defineTargets = pendingMap;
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

  // In Node ESM unit tests, mountDeferredWatchUi is directly imported and mounts immediately;
  // in built core.js, the import is stripped and core-deferred.js invokes installDeferredWatchUiExtras(ctx).
  if (typeof mountDeferredWatchUi === 'function') {
    mountDeferredWatchUi(ctx, bootApi, mountedSyncBatch);
  }

  if (mountedSyncBatch && isFn(doc?.querySelectorAll)) {
    if (mountedSyncBatch.size === 1) {
      const [[tag, syncFn]] = mountedSyncBatch;
      const mounted = doc.querySelectorAll(tag);
      for (let i = 0; i < mounted.length; i++) syncFn(mounted[i]);
    } else if (mountedSyncBatch.size > 1) {
      const mounted = doc.querySelectorAll(Array.from(mountedSyncBatch.keys()).join(','));
      for (let i = 0; i < mounted.length; i++) mountedSyncBatch.get(mounted[i]?.tagName?.toLowerCase?.())?.(mounted[i]);
    }
  }
}
