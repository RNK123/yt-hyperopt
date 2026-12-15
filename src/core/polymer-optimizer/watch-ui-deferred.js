import { attachFullscreenListeners, bumpDeadline, enqueueMicrotask, isFn, isObj, onSharedEvent } from '../dom-helpers.js';
import { poEnsureWritableSlot } from './cold-feed.js';
import { createWatchCommentsHelpers } from './watch-comments.js';

const WATCH_UI_DEF_FS_POLISH_WINDOW_MS = 32;
const WATCH_UI_DEF_SET_ACTIVE_PANEL_ITEM = 'yt-set-active-panel-item-action';
const WATCH_UI_DEF_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';

let watchUiDefSetsCache = null;
function getWatchUiDefSets() {
  if (watchUiDefSetsCache) return watchUiDefSetsCache;
  const s = (a) => new Set(a);
  return (watchUiDefSetsCache = {
    cardDeadPreviewSlots: s(['movingThumbnail', 'inlinePlayback', 'hoverOverlays']),
    cardDeadPreviewCids: s(['mouseover-overlay', 'hover-overlays']),
    structuredDescSlots: s(['stampedItems', 'videoSummary', 'merchShelf', 'ticketShelf']),
    panelOpenActions: s(['changeEngagementPanelVisibilityAction', 'showEngagementPanelEndpoint', 'scrollToEngagementPanelCommand', 'yt-show-engagement-panel', 'yt-toggle-engagement-panel', 'yt-change-engagement-panel-visibility-action', 'yt-scroll-to-engagement-panel-command', 'yt-activate-engagement-panel', 'yt-update-engagement-panel-action', 'yt-live-chat-toggle', 'yt-set-live-chat-collapsed', 'yt-show-playlist-panel']),
  });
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

function flexyHasVisibleFullBleedPanels(ctrl, host, hasExpandedPanelDom) {
  if (ctrl?.liveChatPresentAndExpanded || ctrl?.fixedPanelExpanded || ctrl?.engagementPanelExpanded ||
    ctrl?.panelExpanded || ctrl?.isCommentsPanelVisible || ctrl?.watchNextPanelExpanded) return true;
  if (hasExpandedPanelDom(ctrl, host, 'panels') || hasExpandedPanelDom(ctrl, host, 'inline-panels')) return true;
  const chatContainer = ctrl?.$?.['chat-container'];
  if (chatContainer && isFn(chatContainer.querySelector)) {
    return Boolean(chatContainer.querySelector('ytd-live-chat-frame:not([collapsed]):not([hidden])'));
  }
  return Boolean(isFn(host?.querySelector) && host.querySelector('#chat-container ytd-live-chat-frame:not([collapsed]):not([hidden])'));
}

function flexyFlushDeferredPanelsLocation(ctrl) {
  const snap = ctrl?.__ythoFsPanelsDeferred;
  if (!snap) return false;
  ctrl.__ythoFsPanelsDeferred = null;
  if (isFn(snap.orig)) { snap.orig.call(ctrl); return true; }
  return false;
}

function registerWatchUiDeferredTagMap(ce, doc, tagMap, sharedBatch = null) {
  if (!ce || !tagMap || tagMap.size === 0) return;
  if (isFn(ce.get)) {
    const mountedSyncBatch = sharedBatch || new Map();
    for (const [tag, patch] of tagMap) {
      const existing = ce.get(tag);
      if (existing) {
        patch(existing, mountedSyncBatch);
        tagMap.delete(tag);
      }
    }
    if (!sharedBatch && isFn(doc?.querySelectorAll)) {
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
  if (tagMap.size > 0 && isFn(ce.whenDefined)) {
    for (const [tag, patch] of tagMap) {
      try {
        ce.whenDefined(tag).then(() => {
          const ctor = ce.get?.(tag);
          if (ctor) patch(ctor);
        }, () => {});
      } catch {}
    }
  } else if (tagMap.size > 0 && isFn(ce.define)) {
    const rawDefine = ce.define;
    const nativeDefine = isFn(rawDefine.bind) ? rawDefine.bind(ce) : (n, c, o) => (o !== undefined ? rawDefine.call(ce, n, c, o) : rawDefine.call(ce, n, c));
    const hadOwnDefine = Object.prototype.hasOwnProperty.call(ce, 'define');
    function watchUiDefDefine(name, ctor, options) {
      const patch = tagMap.get(name);
      if (patch !== undefined) {
        patch(ctor);
        tagMap.delete(name);
        if (tagMap.size === 0 && ce.define === watchUiDefDefine) {
          try {
            if (hadOwnDefine) ce.define = rawDefine;
            else { delete ce.define; if (ce.define !== rawDefine) ce.define = rawDefine; }
          } catch {}
        }
      }
      return options !== undefined ? nativeDefine(name, ctor, options) : nativeDefine(name, ctor);
    }
    ce.define = watchUiDefDefine;
  }
}

export function mountDeferredWatchUi(ctx, bootApi, sharedMountedBatch = null) {
  if (!ctx || !bootApi || ctx.__ythoWatchUiDeferredInstalled) return false;
  const { win, doc, config } = ctx;
  const ce = win?.customElements;
  if (!ce) return false;
  ctx.__ythoWatchUiDeferredInstalled = true;

  const {
    wrapMethod,
    markWrapped,
    markOwn,
    hasOwnMarker,
    deferAfterFsPolish: bootDeferAfterFsPolish,
    buildWatchComponentPatcher,
    hasExpandedPanelDom,
    deferSlot,
    flushAllPending,
    applyStamperSlotPolicy,
    wrapStampDomArray,
    applyAroundVideoFastProto,
    setSidebarInitialCount,
    extraMap,
    deferredHooks,
    flushDeferredTargets,
    getActiveFlexyCtrl,
    setActiveFlexyCtrl,
  } = bootApi;

  let localFsPolishUntil = 0;
  const getFsPolishUntil = () => (isObj(ctx) && typeof ctx.fsPolishUntil === 'number' ? ctx.fsPolishUntil : localFsPolishUntil);
  if (!ctx?.__ythoFsInstalled && ctx?.fsPolishUntil === undefined) {
    attachFullscreenListeners(doc, config, () => {
      localFsPolishUntil = bumpDeadline(getFsPolishUntil(), WATCH_UI_DEF_FS_POLISH_WINDOW_MS);
      if (isObj(ctx)) ctx.fsPolishUntil = localFsPolishUntil;
    }, null);
  }
  const isInFsPolishWindow = () => { const until = getFsPolishUntil(); return until > 0 && Date.now() < until; };
  const deferAfterFsPolish = (instance, slotKey, invoke) => bootDeferAfterFsPolish(win, getFsPolishUntil, instance, slotKey, invoke);

  const pendingActivePanelItems = new Map();
  let awaitingPanelsStamp = false;
  let replayingActivePanelItem = false;
  let replayScheduled = false;

  let cHelpers = null;
  const initCommentHelpers = (factory) => {
    if (cHelpers || !isFn(factory)) return cHelpers;
    cHelpers = factory(ctx, {
      wrapMethod,
      markWrapped,
      markOwn,
      hasOwnMarker,
      setSidebarInitialCount,
    });
    deferredHooks.getCommentHelpers = () => cHelpers;
    return cHelpers;
  };
  if (typeof createWatchCommentsHelpers === 'function') {
    initCommentHelpers(createWatchCommentsHelpers);
    ctx.__ythoWatchCommentsInstalled = true;
  }

  function hasPendingDeferredPanels() {
    const pending = getActiveFlexyCtrl()?.__ythoPendingStamp;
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
      const replayDetail = Array.isArray(entry.detail?.returnValue)
        ? entry.detail
        : { ...entry.detail, optionalAction: entry.detail?.optionalAction ?? false, returnValue: [] };
      replayingActivePanelItem = true;
      try { dispatchTarget.dispatchEvent(new CustomEv('yt-action', { bubbles: true, composed: true, detail: replayDetail })); }
      catch {} finally { replayingActivePanelItem = false; }
    }
  }

  function scheduleActivePanelItemReplay(host) {
    if (replayScheduled || pendingActivePanelItems.size === 0) return;
    replayScheduled = true;
    enqueueMicrotask(win, () => { replayScheduled = false; replayPendingActivePanelItems(host); });
  }

  deferredHooks.onFlexyPanelsStamped = (host) => {
    awaitingPanelsStamp = false;
    if (pendingActivePanelItems.size > 0) scheduleActivePanelItemReplay(host);
  };

  if (win && isFn(win.addEventListener)) {
    onSharedEvent(win, 'yt-action', (ev) => {
      if (replayingActivePanelItem || !config.enabled || !config.instantWatchPaint) return;
      const detail = ev?.detail;
      if (detail?.actionName !== WATCH_UI_DEF_SET_ACTIVE_PANEL_ITEM) return;
      const panelTargetId = detail?.args?.[0]?.setActivePanelItemAction?.panelTargetId;
      if (!panelTargetId) return;
      const activeCtrl = getActiveFlexyCtrl();
      const host = activeCtrl?.hostElement || activeCtrl;
      const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
      if (awaitingPanelsStamp || hasPendingDeferredPanels() || !isPanelContentReady(panel)) pendingActivePanelItems.set(panelTargetId, { detail, target: ev.target || null });
      else pendingActivePanelItems.delete(panelTargetId);
    }, { capture: true, passive: true });
    onSharedEvent(win, 'yt-navigate-start', () => {
      pendingActivePanelItems.clear();
      cHelpers?.pendingExpanders?.clear();
      awaitingPanelsStamp = true;
    }, { passive: true });
  }

  function bindFlexyPanelFlushListener(ctrl, host) {
    const target = host || ctrl?.hostElement || ctrl;
    if (!target || !isFn(target.addEventListener) || !markOwn(target, '__ythoFlexyFlushBound')) return;
    onSharedEvent(target, 'yt-action', (ev) => {
      const actionName = ev?.detail?.actionName;
      const args = ev?.detail?.args;
      const hasPanelArg = Boolean(actionName === 'yt-service-request' && Array.isArray(args) && args[1] &&
        (args[1].changeEngagementPanelVisibilityAction || args[1].showEngagementPanelEndpoint || args[1].scrollToEngagementPanelCommand));
      if (actionName === 'yt-engagement-panel-visible-changed') {
        const argExpanded = (Array.isArray(args) && args[0]?.visibility === WATCH_UI_DEF_EXPANDED_VIS) || ev?.target?.visibility === WATCH_UI_DEF_EXPANDED_VIS;
        if (argExpanded || flexyHasVisibleFullBleedPanels(ctrl, target, hasExpandedPanelDom)) flexyFlushDeferredPanelsLocation(ctrl);
        return;
      }
      if (!hasPanelArg && !getWatchUiDefSets().panelOpenActions.has(actionName)) return;
      const origApply = ctrl?.__ythoOrigStamperApply;
      if (isFn(origApply)) flushAllPending(ctrl, origApply, ['panels', 'inline-panels']);
      flexyFlushDeferredPanelsLocation(ctrl);
    }, { capture: true, passive: true });
    onSharedEvent(target, 'yt-engagement-panel-visible-changed', () => {
      if (flexyHasVisibleFullBleedPanels(ctrl, target, hasExpandedPanelDom)) flexyFlushDeferredPanelsLocation(ctrl);
    }, { capture: true, passive: true });
  }

  deferredHooks.bindFlexyFlush = bindFlexyPanelFlushListener;

  function wrapFsPolishMethod(target, method, slotKey) {
    wrapMethod(target, method, (orig) => function hyperFsPolishWrap() {
      if (config.enabled && config.disableHeavyTransitions && isInFsPolishWindow()) {
        const self = this;
        const args = Array.from(arguments);
        deferAfterFsPolish(self, slotKey, () => orig.apply(self, args));
        return undefined;
      }
      return orig.apply(this, arguments);
    });
  }
  const applyMastheadProto = (target) => wrapFsPolishMethod(target, 'updateMastheadBackgroundOpacity', '__ythoFsMastheadOpacity');
  const applyAppFsProto = (target) => wrapFsPolishMethod(target, 'updateNetworkStatusBannerDisplayStatus', '__ythoFsNetBanner');

  function applyWatchFlexyDeferredProto(target) {
    wrapMethod(target, 'updateEngagementPanelExpanded_', (orig) => function hyperFlexyPanelExpanded() {
      setActiveFlexyCtrl(this);
      const origApply = this.__ythoOrigStamperApply;
      if (isFn(origApply)) flushAllPending(this, origApply, ['panels', 'inline-panels']);
      const host = this.hostElement || this;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host, hasExpandedPanelDom)) flexyFlushDeferredPanelsLocation(this);
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host, hasExpandedPanelDom)) flexyFlushDeferredPanelsLocation(this);
      if (pendingActivePanelItems.size > 0) scheduleActivePanelItemReplay(host);
      return res;
    });

    wrapMethod(target, 'onYtEngagementPanelVisibleChanged', (orig) => function hyperFlexyPanelVisibleChanged() {
      const host = this.hostElement || this;
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host, hasExpandedPanelDom)) flexyFlushDeferredPanelsLocation(this);
      const res = orig.apply(this, arguments);
      if (this.__ythoFsPanelsDeferred && flexyHasVisibleFullBleedPanels(this, host, hasExpandedPanelDom)) flexyFlushDeferredPanelsLocation(this);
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
        if (flexyHasVisibleFullBleedPanels(this, host, hasExpandedPanelDom)) { this.__ythoFsPanelsDeferred = null; return orig.apply(this, arguments); }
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
      return orig.apply(this, arguments);
    });
  }

  function primeFlexyDeferredInstance(ctrl, host) {
    if (!ctrl || !config.enabled || !config.instantWatchPaint) return;
    bindFlexyPanelFlushListener(ctrl, host || ctrl.hostElement || ctrl);
  }

  deferredHooks.applyFlexyDeferredProto = applyWatchFlexyDeferredProto;
  deferredHooks.primeFlexyDeferredInstance = primeFlexyDeferredInstance;
  deferredHooks.applyAppDeferredProto = applyAppFsProto;
  flushDeferredTargets?.();

  function applyStructuredDescProto(target) {
    wrapStampDomArray(target);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperSdcStamper(prop, cid, rec) {
      if (!this.__ythoOrigStamperApply) this.__ythoOrigStamperApply = origApply;
      if (!getWatchUiDefSets().structuredDescSlots.has(prop)) return origApply.apply(this, arguments);
      const host = this.hostElement || this;
      return applyStamperSlotPolicy(this, prop, cid, rec, origApply, Boolean(config.enabled && config.instantWatchPaint && host?.hidden === true));
    });
    const flushIfVisible = (orig) => function hyperSdcFlushVisible() {
      const host = this.hostElement || this;
      if ((!host || host.hidden !== true) && isFn(this.__ythoOrigStamperApply)) flushAllPending(this, this.__ythoOrigStamperApply);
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
    for (const prop of getWatchUiDefSets().structuredDescSlots) deferSlot(ctrl, prop, sd[prop]?.id || sd[prop]?.container, prioMap);
  }

  function applyCompactSidebarCardProto(target) {
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperCompactCardStamper(prop, cid) {
      const s = getWatchUiDefSets();
      if (config.enabled && (config.maxInlinePreviewPlayers ?? 0) === 0 && (s.cardDeadPreviewSlots.has(prop) || s.cardDeadPreviewCids.has(cid))) {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { delete slot.initialRenderPriority; slot.renderPriority = 0; }
      }
      return origApply.apply(this, arguments);
    });
  }

  function primeCompactSidebarCardInstance(ctrl) {
    if (!ctrl || !config.enabled || (config.maxInlinePreviewPlayers ?? 0) !== 0 || !isObj(ctrl.stampDom)) return;
    for (const prop of getWatchUiDefSets().cardDeadPreviewSlots) {
      const slot = poEnsureWritableSlot(ctrl, prop);
      if (slot) { delete slot.initialRenderPriority; slot.renderPriority = 0; }
    }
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

  const deferredTagMap = new Map();
  const addDefTag = (tag, applyProto, applyInst = null, hookDisc = false, markerKey = '__ytHyperOptPatched', installGhostTrap = false) => {
    deferredTagMap.set(tag, buildWatchComponentPatcher(tag, applyProto, applyInst, hookDisc, { markerKey, installGhostTrap }));
  };

  addDefTag('ytd-masthead', applyMastheadProto);
  addDefTag('ytd-structured-description-content-renderer', applyStructuredDescProto, primeStructuredDescInstance);
  addDefTag('ytd-compact-video-renderer', applyCompactSidebarCardProto, primeCompactSidebarCardInstance);
  addDefTag('yt-related-chip-cloud-renderer', (t) => { applyAroundVideoFastProto(t); cHelpers?.applyMenuLayoutCoalesceProto(t); });

  const registerCommentTags = (ch, registerFn) => {
    wrapWinPolymerForComments(ch);
    registerFn('ytd-menu-renderer', ch.applyMenuLayoutCoalesceProto, null, false, false);
    registerFn('ytd-item-section-renderer', ch.applyItemSectionProto, null, true, true);
    for (const t of ['ytd-continuation-item-renderer', 'ytd-comments-entry-point-header-renderer', 'ytd-comments-header-renderer', 'ytd-comment-replies-renderer', 'ytd-comments']) {
      registerFn(t, ch.applyGhostCommentsProto, null, true, true);
    }
    for (const t of ['ytd-expander', 'ytd-text-inline-expander', 'ytd-comment-view-model', 'ytd-comment-thread-renderer']) {
      registerFn(t, ch.applyExpanderProto, null, true, false);
    }
  };

  if (cHelpers) {
    registerCommentTags(cHelpers, (tag, applyProto, applyInst, hookDisc, ghostTrap) => {
      addDefTag(tag, applyProto, applyInst, hookDisc, '__ytHyperOptPatched', ghostTrap);
    });
  } else {
    ctx.__ythoMountWatchComments = (factory) => {
      const ch = initCommentHelpers(factory);
      if (!ch) return;
      const chipCtor = ce.get?.('yt-related-chip-cloud-renderer');
      if (chipCtor) {
        if (isObj(chipCtor.generatedFrom)) ch.applyMenuLayoutCoalesceProto(chipCtor.generatedFrom);
        if (isObj(chipCtor.prototype)) ch.applyMenuLayoutCoalesceProto(chipCtor.prototype);
      }
      const commentMap = new Map();
      registerCommentTags(ch, (tag, applyProto, applyInst, hookDisc, ghostTrap) => {
        commentMap.set(tag, buildWatchComponentPatcher(tag, applyProto, applyInst, hookDisc, { installGhostTrap: ghostTrap }));
      });
      registerWatchUiDeferredTagMap(ce, doc, commentMap);
    };
  }

  // Register any off-route boot extraMap tags + deferred tags in one shared DOM batch
  const localBatch = sharedMountedBatch || (isFn(ce.get) ? new Map() : null);
  if (extraMap && extraMap.size > 0) {
    const bootExtras = new Map(extraMap);
    extraMap.clear();
    registerWatchUiDeferredTagMap(ce, doc, bootExtras, localBatch);
  }
  registerWatchUiDeferredTagMap(ce, doc, deferredTagMap, localBatch);
  if (!sharedMountedBatch && localBatch && isFn(doc?.querySelectorAll)) {
    if (localBatch.size === 1) {
      const [[tag, syncFn]] = localBatch;
      const mounted = doc.querySelectorAll(tag);
      for (let i = 0; i < mounted.length; i++) syncFn(mounted[i]);
    } else if (localBatch.size > 1) {
      const mounted = doc.querySelectorAll(Array.from(localBatch.keys()).join(','));
      for (let i = 0; i < mounted.length; i++) localBatch.get(mounted[i]?.tagName?.toLowerCase?.())?.(mounted[i]);
    }
  }

  const activeFlexy = getActiveFlexyCtrl();
  if (activeFlexy) {
    const activeProto = Object.getPrototypeOf(activeFlexy);
    if (activeProto && activeProto !== Object.prototype) applyWatchFlexyDeferredProto(activeProto);
    primeFlexyDeferredInstance(activeFlexy, activeFlexy.hostElement || activeFlexy);
  }
  return true;
}

export function installDeferredWatchUiExtras(ctx) {
  if (!ctx || ctx.__ythoWatchUiDeferredInstalled) return false;
  const bootApi = ctx.__ythoWatchUiBootApi;
  if (!bootApi) return false;
  return mountDeferredWatchUi(ctx, bootApi);
}
