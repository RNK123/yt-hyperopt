import { isFn, isObj, isShortsPath, onSharedEvent } from '../dom-helpers.js';
import { wcgIsStaleCommentCommand } from '../watch-comment-guard.js';

const WATCH_UI_MAX_GHOST_COMMENTS = 0;
const WATCH_UI_COMMENTS_INITIAL_COUNT = 4;
const WATCH_COMMENTS_SCROLL_BURST_MS = 260;
const WATCH_SHORTS_PANEL_ANIM_MS = 180;
const WATCH_LAYOUT_TOGGLE_DEFER_MS = 180;
const WATCH_LAYOUT_TOGGLE_ACTIONS = new Set([
  'yt-set-theater-mode-enabled',
  'yt-toggle-theater-mode',
  'yt-watch-theater-mode-changed',
]);
const WATCH_SHORTS_PANEL_OPEN_ACTIONS = new Set([
  'yt-show-engagement-panel',
  'yt-toggle-engagement-panel',
  'yt-change-engagement-panel-visibility-action',
  'yt-activate-engagement-panel',
  'yt-engagement-panel-visible-changed',
]);
const WATCH_UI_SECONDARY_ANCESTOR = '#secondary, ytd-watch-next-secondary-results-renderer';
const WATCH_UI_COMMENTS_ANCESTOR = 'ytd-comments, #comments';
const WATCH_UI_GHOST_FN_SYM = Symbol('ythoGhostFn');
const WATCH_COMMENTS_EMPTY_ARGS = Object.freeze([]);

export function createWatchCommentsHelpers(ctx, deps) {
  const { win, doc, config } = ctx || {};
  const { wrapMethod, markWrapped, markOwn, hasOwnMarker, setSidebarInitialCount } = deps;
  const nativeRaf = ctx?.natives?.requestAnimationFrame || (isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame : null);

  const pendingExpanders = new Map();
  let commentsScrollActiveUntil = 0;
  let shortsPanelAnimUntil = 0;
  let layoutToggleDeferUntil = 0;
  const patchedCtrlProtos = new WeakSet();

  const isShortsRouteNow = () => isShortsPath(win?.location?.pathname || '');

  const isShortsPanelOpeningAction = (actionName, ev) => {
    const detail = ev?.detail;
    const arg = Array.isArray(detail?.args) ? detail.args[0] : null;
    const vis = detail?.visibility ?? arg?.visibility;
    if (actionName === 'yt-engagement-panel-visible-changed') {
      return vis === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
    }
    if (actionName === 'yt-toggle-engagement-panel' || actionName === 'yt-change-engagement-panel-visibility-action') {
      if (vis === 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' || detail?.open === false || detail?.visible === false || arg?.open === false || arg?.visible === false) {
        return false;
      }
      const shortsEl = isFn(doc?.querySelector) ? doc.querySelector('ytd-shorts') : null;
      if (shortsEl && isFn(shortsEl.hasAttribute) && shortsEl.hasAttribute('is-watch-while-mode')) {
        return false;
      }
    }
    return true;
  };

  const isInsideShortsComments = (target) => {
    if (!target || !isFn(target.closest)) return false;
    return Boolean(target.closest('#anchored-panel, #shorts-panel-container, ytd-shorts ytd-comments'));
  };

  const markShortsPanelAnim = () => {
    if (!config?.enabled || !isShortsRouteNow()) return;
    const until = Date.now() + WATCH_SHORTS_PANEL_ANIM_MS;
    if (until > shortsPanelAnimUntil) shortsPanelAnimUntil = until;
  };

  const markLayoutToggleDefer = () => {
    if (!config?.enabled || !config?.instantWatchPaint) return;
    const until = Date.now() + WATCH_LAYOUT_TOGGLE_DEFER_MS;
    if (until > layoutToggleDeferUntil) layoutToggleDeferUntil = until;
  };

  const getCommentsDeferRemMs = () => {
    const now = Date.now();
    const scrollRem = commentsScrollActiveUntil - now;
    const panelRem = shortsPanelAnimUntil - now;
    const layoutRem = layoutToggleDeferUntil - now;
    return Math.max(scrollRem, panelRem, layoutRem);
  };

  const getRaf = () => nativeRaf || (isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame : null);

  function createDeferredBatchFlusher(map, maxBatch, budgetMs, runCalls) {
    let rafId = null;
    let deferTimer = null;

    function flush() {
      rafId = null;
      if (map.size === 0) return;
      const deferRem = getCommentsDeferRemMs();
      const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
      const rafFn = getRaf();
      if (deferRem > 0 && isFn(st) && rafFn) {
        if (deferTimer === null) {
          deferTimer = st(() => {
            deferTimer = null;
            if (map.size > 0 && rafId === null) rafId = rafFn.call(win, flush);
          }, Math.min(WATCH_SHORTS_PANEL_ANIM_MS, deferRem));
        }
        return;
      }
      const nowFn = isFn(win?.performance?.now) ? () => win.performance.now() : Date.now;
      const startMs = nowFn();
      let processed = 0;
      for (const [inst, calls] of map) {
        map.delete(inst);
        const host = inst?.hostElement || inst;
        if (host && host.isConnected === false) continue;
        runCalls(inst, calls);
        processed += 1;
        if (processed >= maxBatch || (processed >= 1 && nowFn() - startMs >= budgetMs)) break;
      }
      if (map.size > 0 && rafFn) rafId = rafFn.call(win, flush);
    }

    return {
      schedule(rafFn) {
        if (rafId === null) rafId = rafFn.call(win, flush);
      },
      clear() {
        map.clear();
        if (rafId !== null) {
          try { (ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame)?.(rafId); } catch {}
          rafId = null;
        }
        if (deferTimer !== null) {
          try { (ctx?.natives?.clearTimeout || clearTimeout)(deferTimer); } catch {}
          deferTimer = null;
        }
      },
      pruneDisconnected() {
        for (const [inst] of map) {
          const host = inst?.hostElement || inst;
          if (host && host.isConnected === false) map.delete(inst);
        }
        if (map.size === 0) {
          if (rafId !== null) {
            try { (ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame)?.(rafId); } catch {}
            rafId = null;
          }
          if (deferTimer !== null) {
            try { (ctx?.natives?.clearTimeout || clearTimeout)(deferTimer); } catch {}
            deferTimer = null;
          }
        }
      },
    };
  }

  const expanderBatch = createDeferredBatchFlusher(pendingExpanders, 8, 4, (inst, calls) => {
    for (const m in calls) {
      try { calls[m].call(inst); } catch {}
    }
  });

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
    return markWrapped(wrapped);
  }

  const applyGhostCommentsProto = (target) => wrapMethod(target, 'numberOfGhostCommentsChanged', buildGhostCommentsWrapper);

  function installGhostCommentsProtoTrap(proto) {
    if (!isObj(proto) || hasOwnMarker(proto, '__ythoGhostTrap')) return;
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
        enumerable: ownDesc ? ownDesc.enumerable : true,
        get() {
          if (this !== proto && Object.prototype.hasOwnProperty.call(this, WATCH_UI_GHOST_FN_SYM)) return this[WATCH_UI_GHOST_FN_SYM];
          if (hasOwn) return protoDefault;
          const up = Object.getPrototypeOf(proto);
          return up ? up.numberOfGhostCommentsChanged : undefined;
        },
        set(val) {
          const next = isFn(val) ? buildGhostCommentsWrapper(val) : val;
          if (this === proto) { hasOwn = true; protoDefault = next; return; }
          try { Object.defineProperty(this, WATCH_UI_GHOST_FN_SYM, { value: next, writable: true, configurable: true }); }
          catch { this[WATCH_UI_GHOST_FN_SYM] = next; }
        },
      });
      markOwn(proto, '__ythoGhostTrap');
    } catch {}
  }

  const WATCH_EXPANDER_METHODS = ['calculateCanCollapse', 'calculateIsExpandable_', 'updateTruncation_', 'computeShouldTruncate_'];
  const WATCH_MENU_REFLOW_METHODS = ['onResize', 'recalculateFlexibleItems_', 'updateFlexibleItems_'];
  const pendingMenuReflows = new Map();
  const menuReflowBatch = createDeferredBatchFlusher(pendingMenuReflows, 6, 3, (inst, calls) => {
    for (const m in calls) {
      const entry = calls[m];
      try { entry.orig.apply(inst, entry.args); } catch {}
    }
  });

  function applyExpanderProto(target) {
    for (let i = 0; i < WATCH_EXPANDER_METHODS.length; i++) {
      const method = WATCH_EXPANDER_METHODS[i];
      wrapMethod(target, method, (orig) => function hyperBatchCanCollapse() {
        if (!config.enabled || (!config.instantWatchPaint && !config.disableHeavyTransitions)) return orig.apply(this, arguments);
        const host = this?.hostElement || this;
        if (host && host.isConnected === false) return undefined;
        if (isShortsRouteNow() && getCommentsDeferRemMs() <= 0) return orig.apply(this, arguments);
        const rafFn = getRaf();
        if (!rafFn) return orig.apply(this, arguments);
        let calls = pendingExpanders.get(this);
        if (!calls) {
          calls = Object.create(null);
          pendingExpanders.set(this, calls);
        }
        calls[method] = orig;
        expanderBatch.schedule(rafFn);
        return undefined;
      });
    }
  }

  function applyMenuLayoutCoalesceProto(target) {
    for (let i = 0; i < WATCH_MENU_REFLOW_METHODS.length; i++) {
      const method = WATCH_MENU_REFLOW_METHODS[i];
      wrapMethod(target, method, (orig) => function hyperCoalesceMenuReflow() {
        if (!config.enabled || !config.instantWatchPaint) return orig.apply(this, arguments);
        const host = this?.hostElement || this;
        if (host && host.isConnected === false) return undefined;
        const rafFn = getRaf();
        if (!rafFn) return orig.apply(this, arguments);
        let calls = pendingMenuReflows.get(this);
        if (!calls) {
          calls = Object.create(null);
          pendingMenuReflows.set(this, calls);
        }
        calls[method] = { orig, args: arguments.length === 0 ? WATCH_COMMENTS_EMPTY_ARGS : Array.from(arguments) };
        menuReflowBatch.schedule(rafFn);
        return undefined;
      });
    }
  }

  function patchControllerProtoFromObj(obj) {
    if (!isObj(obj)) return false;
    let p = Object.getPrototypeOf(obj);
    let patched = false;
    for (let d = 0; d < 4 && p && p !== Object.prototype; d++) {
      if (!patchedCtrlProtos.has(p)) {
        let hit = false;
        if (isFn(p.numberOfGhostCommentsChanged) && !p.numberOfGhostCommentsChanged.__ytHyperOptWrapped) {
          applyGhostCommentsProto(p); hit = true;
        }
        for (let i = 0; i < WATCH_EXPANDER_METHODS.length; i++) {
          const m = WATCH_EXPANDER_METHODS[i];
          if (isFn(p[m]) && !p[m].__ytHyperOptWrapped) { applyExpanderProto(p); hit = true; break; }
        }
        if (hit) { patchedCtrlProtos.add(p); patched = true; }
      }
      p = Object.getPrototypeOf(p);
    }
    return patched;
  }

  function unwrapAndPatchCtrl(el) {
    if (!isObj(el)) return false;
    return patchControllerProtoFromObj(el.inst) || patchControllerProtoFromObj(el.polymerController) ||
      patchControllerProtoFromObj(el.__dataHost) || patchControllerProtoFromObj(el);
  }

  function patchOwnWatchMethods(obj, depth = 0) {
    if (!isObj(obj) || depth > 2) return false;
    let patched = false;
    if (isFn(obj.numberOfGhostCommentsChanged) && !obj.numberOfGhostCommentsChanged.__ytHyperOptWrapped) { applyGhostCommentsProto(obj); patched = true; }
    for (let i = 0; i < WATCH_EXPANDER_METHODS.length; i++) {
      const m = WATCH_EXPANDER_METHODS[i];
      if (isFn(obj[m]) && !obj[m].__ytHyperOptWrapped) { applyExpanderProto(obj); patched = true; break; }
    }
    if (isObj(obj.hostElement) && obj.hostElement !== obj && patchOwnWatchMethods(obj.hostElement, depth + 1)) patched = true;
    if (isObj(obj.continuationItemRenderer) && obj.continuationItemRenderer !== obj && patchOwnWatchMethods(obj.continuationItemRenderer, depth + 1)) patched = true;
    return patched;
  }

  const onCommentsScrollBurst = (ev) => {
    if (isInsideShortsComments(ev?.target)) return;
    commentsScrollActiveUntil = Date.now() + WATCH_COMMENTS_SCROLL_BURST_MS;
  };
  if (isFn(win?.addEventListener)) {
    onSharedEvent(win, 'yt-navigate-start', () => {
      layoutToggleDeferUntil = 0;
      shortsPanelAnimUntil = 0;
      expanderBatch.pruneDisconnected();
      menuReflowBatch.pruneDisconnected();
    }, { passive: true });
    onSharedEvent(win, 'resize', markLayoutToggleDefer, { passive: true });
    onSharedEvent(win, 'scroll', onCommentsScrollBurst, { passive: true });
    onSharedEvent(win, 'wheel', onCommentsScrollBurst, { passive: true });
    onSharedEvent(win, 'yt-set-theater-mode-enabled', markLayoutToggleDefer, { passive: true });
    onSharedEvent(win, 'yt-watch-theater-mode-changed', markLayoutToggleDefer, { passive: true });
    onSharedEvent(win, 'yt-action', (ev) => {
      if (!config.enabled) return;
      const detail = ev?.detail;
      const actionName = detail?.actionName;
      if (
        (actionName === 'yt-reload-continuation-items-command' ||
          actionName === 'yt-append-continuation-items-action') &&
        (wcgIsStaleCommentCommand(detail?.args?.[0], win, ctx) ||
          wcgIsStaleCommentCommand(detail?.args?.[1], win, ctx))
      ) {
        try { ev.stopImmediatePropagation?.(); } catch {}
        return;
      }
      if (!config.instantWatchPaint) return;
      if (WATCH_SHORTS_PANEL_OPEN_ACTIONS.has(actionName)) {
        if (isShortsPanelOpeningAction(actionName, ev)) markShortsPanelAnim();
        return;
      }
      if (WATCH_LAYOUT_TOGGLE_ACTIONS.has(actionName)) markLayoutToggleDefer();
    }, { capture: true, passive: true });
  }
  if (isFn(doc?.addEventListener)) {
    onSharedEvent(doc, 'yt-engagement-panel-visible-changed', (ev) => {
      if (isShortsPanelOpeningAction('yt-engagement-panel-visible-changed', ev)) markShortsPanelAnim();
    }, { passive: true });
    onSharedEvent(doc, 'click', (ev) => {
      if (!config?.enabled || !config?.instantWatchPaint) return;
      if (ev?.target?.closest?.('.ytp-size-button, .ytp-fullscreen-button')) markLayoutToggleDefer();
    }, { capture: true, passive: true });
  }

  function applyItemSectionProto(target) {
    applyGhostCommentsProto(target);
    for (const method of ['handleReloadContinuationItemsCommand', 'handleAppendContinuationItemsAction']) {
      wrapMethod(target, method, (orig) => function hyperDropStaleCommentContinuation(cmd) {
        if (config.enabled && wcgIsStaleCommentCommand(cmd, win, ctx)) return undefined;
        return orig.apply(this, arguments);
      });
    }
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

  }

  return {
    pendingExpanders,
    patchedCtrlProtos,
    applyGhostCommentsProto,
    installGhostCommentsProtoTrap,
    patchControllerProtoFromObj,
    unwrapAndPatchCtrl,
    patchOwnWatchMethods,
    applyExpanderProto,
    applyMenuLayoutCoalesceProto,
    applyItemSectionProto,
  };
}

export function installDeferredWatchComments(ctx) {
  if (!ctx || ctx.__ythoWatchCommentsInstalled) return false;
  const mount = ctx.__ythoMountWatchComments;
  if (!isFn(mount)) return false;
  ctx.__ythoWatchCommentsInstalled = true;
  mount(createWatchCommentsHelpers);
  return true;
}
