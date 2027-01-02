import { isFn, isObj, onSharedEvent } from '../dom-helpers.js';
import { poPatchPolymerTarget, poWrapMethod } from './patch-utils.js';

const PO_UI_ANIM_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const PO_UI_ANIM_COLLAPSE_MS = 140;
const PO_UI_ANIM_PANEL_MS = 180;
const PO_UI_ANIM_SCROLL_PAD_MS = 250;
const PO_UI_ANIM_SCROLL_MIN_MS = 350;
const PO_UI_ANIM_SCROLL_EPS = 1.5;
const PO_UI_ANIM_MARKER = '__ythoUiAnimPatched';
const PO_UI_ANIM_CANCEL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

function poUiReducedMotion(win) {
  try { return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches); } catch { return false; }
}

function poUiIsRootScroller(doc, el) {
  return Boolean(el && doc && (el === doc.scrollingElement || el === doc.documentElement || el === doc.body));
}

function poUiFindScrollAnimatorProp(obj) {
  if (!isObj(obj)) return null;
  if (isObj(obj.scrollToAnimation_) && isFn(obj.scrollToAnimation_.start)) return obj.scrollToAnimation_;
  if (isObj(obj.animation) && isFn(obj.animation.start) && isFn(obj.animation.isAnimating)) return obj.animation;
  let keys;
  try { keys = Object.keys(obj); } catch { return null; }
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k.indexOf('scrollAnimation') === -1 && k.indexOf('ScrollAnimation') === -1) continue;
    const val = obj[k];
    if (isObj(val) && isFn(val.start) && isFn(val.isAnimating)) return val;
  }
  return null;
}

function poUiRunGpuReveal(win, el, fromY = -6, durationMs = PO_UI_ANIM_COLLAPSE_MS) {
  if (!el || !isFn(el.animate) || poUiReducedMotion(win)) return;
  try {
    el.animate(
      [{ opacity: 0, transform: `translate3d(0, ${fromY}px, 0)` }, { opacity: 1, transform: 'none' }],
      { duration: durationMs, easing: PO_UI_ANIM_EASING, fill: 'none' }
    );
  } catch {}
}

export function poUpgradeScrollAnimator(anim, getTargetEl, ctx, activeCancels = null) {
  if (!isObj(anim) || anim.__ythoNativeScroll || !isFn(anim.start)) return false;
  const { win, doc, config, natives } = ctx || {};
  const setTimer = isFn(natives?.setTimeout) ? natives.setTimeout : (isFn(win?.setTimeout) ? win.setTimeout.bind(win) : setTimeout);
  const clearTimer = isFn(natives?.clearTimeout) ? natives.clearTimeout : (isFn(win?.clearTimeout) ? win.clearTimeout.bind(win) : clearTimeout);

  const origStart = anim.start.bind(anim);
  const origStop = isFn(anim.stop) ? anim.stop.bind(anim) : null;
  const origIsAnimating = isFn(anim.isAnimating) ? anim.isAnimating.bind(anim) : null;
  const origDispose = isFn(anim.disposeInternal) ? anim.disposeInternal.bind(anim) : null;

  let active = false;
  let safetyTimer = 0;
  let detachListeners = null;

  const finish = () => {
    active = false;
    if (safetyTimer) { try { clearTimer(safetyTimer); } catch {} safetyTimer = 0; }
    if (detachListeners) { const fn = detachListeners; detachListeners = null; fn(); }
    if (activeCancels) activeCancels.delete(finish);
  };

  const startNative = (from, to, duration) => {
    finish();
    if (origStop) { try { origStop(); } catch {} }
    if (!config?.enabled) return origStart(from, to, duration);

    let el = null;
    try { el = isFn(getTargetEl) ? getTargetEl() : null; } catch {}
    const isRoot = poUiIsRootScroller(doc, el);
    const scroller = isRoot ? (win && isFn(win.scrollTo) ? win : el) : el;
    if (!el || !scroller || !isFn(scroller.scrollTo)) return origStart(from, to, duration);

    const rawTo = Number(to);
    if (!Number.isFinite(rawTo)) return origStart(from, to, duration);
    const maxScroll = Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0));
    const targetTop = Math.max(0, maxScroll > 0 ? Math.min(rawTo, maxScroll) : rawTo);
    if (Math.abs((Number(el.scrollTop) || 0) - targetTop) <= PO_UI_ANIM_SCROLL_EPS) return;

    if (poUiReducedMotion(win)) {
      try { scroller.scrollTo({ top: targetTop, behavior: 'instant' }); } catch { el.scrollTop = targetTop; }
      return;
    }

    active = true;
    if (activeCancels) activeCancels.add(finish);
    const scrollEndHost = isRoot ? doc : el;
    const cancelHost = isRoot ? win : el;
    const onDone = () => finish();
    const passiveCapture = { capture: true, passive: true };
    const onceOpts = { once: true, passive: true };

    if (scrollEndHost && isFn(scrollEndHost.addEventListener)) {
      try { scrollEndHost.addEventListener('scrollend', onDone, onceOpts); } catch {}
    }
    if (isRoot && win && isFn(win.addEventListener)) {
      try { win.addEventListener('scrollend', onDone, onceOpts); } catch {}
    }
    if (cancelHost && isFn(cancelHost.addEventListener)) {
      for (let i = 0; i < PO_UI_ANIM_CANCEL_EVENTS.length; i++) {
        try { cancelHost.addEventListener(PO_UI_ANIM_CANCEL_EVENTS[i], onDone, passiveCapture); } catch {}
      }
    }
    detachListeners = () => {
      if (scrollEndHost && isFn(scrollEndHost.removeEventListener)) {
        try { scrollEndHost.removeEventListener('scrollend', onDone, onceOpts); } catch {}
      }
      if (isRoot && win && isFn(win.removeEventListener)) {
        try { win.removeEventListener('scrollend', onDone, onceOpts); } catch {}
      }
      if (cancelHost && isFn(cancelHost.removeEventListener)) {
        for (let i = 0; i < PO_UI_ANIM_CANCEL_EVENTS.length; i++) {
          try { cancelHost.removeEventListener(PO_UI_ANIM_CANCEL_EVENTS[i], onDone, passiveCapture); } catch {}
        }
      }
    };

    const durMs = Math.max(Number(duration) || PO_UI_ANIM_SCROLL_MIN_MS, PO_UI_ANIM_SCROLL_MIN_MS);
    try { safetyTimer = setTimer(finish, durMs + PO_UI_ANIM_SCROLL_PAD_MS); } catch {}

    try {
      scroller.scrollTo({ top: targetTop, behavior: 'smooth' });
    } catch {
      finish();
      return origStart(from, to, duration);
    }
  };

  try { Object.defineProperty(anim, '__ythoNativeScroll', { value: true, configurable: true }); } catch { anim.__ythoNativeScroll = true; }
  anim.__ythoCancelNativeScroll = finish;
  anim.start = startNative;
  anim.isAnimating = () => active || (origIsAnimating ? Boolean(origIsAnimating()) : false);
  if (origStop) anim.stop = function hyperScrollStop() { finish(); return origStop.apply(this, arguments); };
  if (origDispose) anim.disposeInternal = function hyperScrollDispose() { finish(); return origDispose.apply(this, arguments); };
  return true;
}

export function installDeferredUiAnimations(ctx) {
  const { win, doc, config, natives } = ctx || {};
  if (!win || !doc) return null;
  if (ctx.__ythoUiAnimationsInstalled) return ctx.__ythoUiAnimationsHandle || null;
  ctx.__ythoUiAnimationsInstalled = true;

  const raf = isFn(natives?.requestAnimationFrame)
    ? natives.requestAnimationFrame
    : (isFn(win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : (cb) => setTimeout(cb, 0));
  const patchedCtrlProtos = new WeakSet();
  const activeScrollCancels = new Set();

  const getPageScrollEl = (inst) => {
    try {
      if (isFn(inst?.getPageScrollingElement)) {
        const el = inst.getPageScrollingElement();
        if (el) return el;
      }
    } catch {}
    return inst?.pageScrollElement || doc.scrollingElement || doc.documentElement;
  };

  const upgradeWatchInstance = (inst) => {
    if (!isObj(inst)) return;
    if (isObj(inst.scrollToAnimation_)) poUpgradeScrollAnimator(inst.scrollToAnimation_, () => getPageScrollEl(inst), ctx, activeScrollCancels);
    const mgr = inst.watchController?.watchScrollManager;
    if (isObj(mgr)) {
      const anim = poUiFindScrollAnimatorProp(mgr);
      if (anim) poUpgradeScrollAnimator(anim, () => getPageScrollEl(inst), ctx, activeScrollCancels);
    }
  };

  const upgradeSyncedListInstance = (inst) => {
    if (!isObj(inst)) return;
    const sc = inst.scrollController;
    if (!isObj(sc)) return;
    const anim = poUiFindScrollAnimatorProp(sc);
    if (anim) poUpgradeScrollAnimator(anim, () => sc.containerElement || inst.contents || inst.hostElement || inst, ctx, activeScrollCancels);
  };

  const upgradeSectionListInstance = (inst) => {
    if (!isObj(inst)) return;
    const anim = poUiFindScrollAnimatorProp(inst);
    if (anim) poUpgradeScrollAnimator(anim, () => inst.hostElement || inst, ctx, activeScrollCancels);
  };

  const applyWatchScrollProto = (target) => {
    if (!isObj(target)) return;
    poWrapMethod(target, 'setScrollTop', (orig) => function hyperSetScrollTop(targetY) {
      if (!config?.enabled) return orig.apply(this, arguments);
      const nextTop = Number(targetY);
      if (!Number.isFinite(nextTop)) return orig.apply(this, arguments);
      this.scrollToAnimation_?.__ythoCancelNativeScroll?.();
      this.watchController?.watchScrollManager?.animation?.__ythoCancelNativeScroll?.();
      this.__ythoPendingScrollTop = nextTop;
      if (this.__ythoScrollTopRafPending) return;
      this.__ythoScrollTopRafPending = true;
      raf(() => {
        this.__ythoScrollTopRafPending = false;
        const latest = this.__ythoPendingScrollTop;
        const el = getPageScrollEl(this);
        if (el && Number.isFinite(latest)) el.scrollTop = latest;
      });
    });

    for (const method of ['onYtScrollToWatchElement_', 'onYtSignalActionScrollToComments', 'onFullerscreenEduClicked_']) {
      poWrapMethod(target, method, (orig) => function hyperWatchScrollAction() {
        upgradeWatchInstance(this);
        return orig.apply(this, arguments);
      });
    }

    poWrapMethod(target, 'startCenteredPlayerTransition', (orig) => function hyperCenteredTransition(cb) {
      if (!config?.enabled || !config?.disableHeavyTransitions) return orig.apply(this, arguments);
      const host = this.hostElement || this;
      const hasPlaylist = Boolean(
        this.playlist ||
        this.hasPlaylist_ ||
        host?.hasAttribute?.('playlist') ||
        host?.querySelector?.('ytd-playlist-panel-renderer:not([hidden])')
      );
      if (hasPlaylist || arguments.length > 1 || (!isFn(this.onWindowResized_) && !isFn(this.schedulePlayerSizeUpdate_))) {
        return orig.apply(this, arguments);
      }
      try { this.cleanUpDismissiblePanelsTransition_?.(); } catch {}
      if (!this.isAttached || !this.active || host?.hidden || !this.defaultTwoColumnLayout) return false;
      try {
        if (isFn(this.onWindowResized_)) this.onWindowResized_({ detail: { force: true } });
        else if (isFn(this.schedulePlayerSizeUpdate_)) this.schedulePlayerSizeUpdate_(true);
      } catch {}
      if (isFn(cb)) { try { cb(); } catch {} }
      const sec = isFn(host?.querySelector) ? host.querySelector('#secondary') : null;
      if (sec) poUiRunGpuReveal(win, sec, 6, PO_UI_ANIM_PANEL_MS);
      return true;
    });
  };

  const applySyncedListProto = (target) => {
    if (!isObj(target)) return;
    poWrapMethod(target, 'initScrollController', (orig) => function hyperInitScrollCtrl() {
      const res = orig.apply(this, arguments);
      upgradeSyncedListInstance(this);
      return res;
    });
    poWrapMethod(target, 'panelContentVisibleChanged', (orig) => function hyperPanelVisChanged() {
      upgradeSyncedListInstance(this);
      return orig.apply(this, arguments);
    });
  };

  const applySectionListProto = (target) => {
    if (!isObj(target)) return;
    poWrapMethod(target, 'scrollToItemSection', (orig) => function hyperScrollSection() {
      upgradeSectionListInstance(this);
      return orig.apply(this, arguments);
    });
  };

  const applyIronCollapseProto = (target) => {
    if (!isObj(target)) return;
    poWrapMethod(target, 'updateSize', (orig) => function hyperCollapseUpdateSize(size, animate) {
      if (!config?.enabled || !config?.disableHeavyTransitions) return orig.apply(this, arguments);
      const shouldReveal = Boolean(animate && this.opened && this.isAttached);
      const res = orig.call(this, size, false);
      if (shouldReveal) poUiRunGpuReveal(win, this.hostElement || this, -6, PO_UI_ANIM_COLLAPSE_MS);
      return res;
    });
  };

  const patchHostAndCtrl = (host, applyProto, upgradeInst) => {
    if (!isObj(host)) return;
    const ctrl = host.polymerController || host.inst || host.__dataHost || host;
    if (isObj(ctrl)) {
      const ctrlProto = Object.getPrototypeOf(ctrl);
      if (ctrlProto && ctrlProto !== Object.prototype && !patchedCtrlProtos.has(ctrlProto)) {
        patchedCtrlProtos.add(ctrlProto);
        applyProto(ctrlProto);
      }
      if (isFn(upgradeInst)) upgradeInst(ctrl);
    }
    if (host !== ctrl) {
      const hostProto = Object.getPrototypeOf(host);
      if (hostProto && hostProto !== Object.prototype && !patchedCtrlProtos.has(hostProto)) {
        patchedCtrlProtos.add(hostProto);
        applyProto(hostProto);
      }
      if (isFn(upgradeInst)) upgradeInst(host);
    }
  };

  const watchTags = [
    ['ytd-watch-flexy', applyWatchScrollProto, upgradeWatchInstance],
    ['ytd-watch-grid', applyWatchScrollProto, upgradeWatchInstance],
    ['ytd-macro-markers-list-renderer', applySyncedListProto, upgradeSyncedListInstance],
    ['ytd-transcript-segment-list-renderer', applySyncedListProto, upgradeSyncedListInstance],
    ['ytd-section-list-renderer', applySectionListProto, upgradeSectionListInstance],
    ['tp-yt-iron-collapse', applyIronCollapseProto, null],
  ];

  const scanMounted = () => {
    if (!isFn(doc.querySelectorAll)) return;
    for (let i = 0; i < watchTags.length; i++) {
      const [tag, applyProto, upgradeInst] = watchTags[i];
      let nodes;
      try { nodes = doc.querySelectorAll(tag); } catch { continue; }
      for (let j = 0; j < nodes.length; j++) patchHostAndCtrl(nodes[j], applyProto, upgradeInst);
    }
  };

  const ce = win.customElements;
  if (ce) {
    for (let i = 0; i < watchTags.length; i++) {
      const [tag, applyProto, upgradeInst] = watchTags[i];
      const patchCtor = (ctor) => {
        if (!ctor) return;
        poPatchPolymerTarget(ctor, applyProto, PO_UI_ANIM_MARKER);
        if (isFn(doc.querySelectorAll)) {
          try {
            const nodes = doc.querySelectorAll(tag);
            for (let j = 0; j < nodes.length; j++) patchHostAndCtrl(nodes[j], applyProto, upgradeInst);
          } catch {}
        }
      };
      if (isFn(ctx.__ythoRegPolyTag)) {
        ctx.__ythoRegPolyTag(tag, patchCtor);
      } else {
        const existing = ce.get?.(tag);
        if (existing) patchCtor(existing);
        else if (isFn(ce.whenDefined)) {
          try { ce.whenDefined(tag).then(() => { const c = ce.get?.(tag); if (c) patchCtor(c); }, () => {}); } catch {}
        }
      }
    }
  }

  scanMounted();
  const offNav = onSharedEvent(win, 'yt-navigate-finish', scanMounted);
  const offPanel = onSharedEvent(doc, 'yt-engagement-panel-visible-changed', scanMounted);
  const offPageHide = onSharedEvent(win, 'pagehide', () => dispose());

  function dispose() {
    for (const cancel of Array.from(activeScrollCancels)) {
      try { cancel(); } catch {}
    }
    activeScrollCancels.clear();
    offNav?.();
    offPanel?.();
    offPageHide?.();
    ctx.__ythoUiAnimationsInstalled = false;
    ctx.__ythoUiAnimationsHandle = null;
  }

  const handle = { scanMounted, dispose };
  ctx.__ythoUiAnimationsHandle = handle;
  return handle;
}
