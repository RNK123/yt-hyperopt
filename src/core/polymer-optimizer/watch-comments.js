import { extractCurrentVideoId, isFn, isObj, onSharedEvent } from '../dom-helpers.js';

const WATCH_UI_MAX_GHOST_COMMENTS = 0;
const WATCH_UI_COMMENTS_INITIAL_COUNT = 4;
const WATCH_UI_COMMENTS_SLICE_SIZE = 4;
const WATCH_UI_SHORTS_COMMENTS_SLICE_SIZE = 2;
const WATCH_COMMENTS_SCROLL_BURST_MS = 220;
const WATCH_SHORTS_PANEL_ANIM_MS = 340;
const WATCH_SHORTS_PANEL_OPEN_ACTIONS = new Set([
  'yt-show-engagement-panel',
  'yt-toggle-engagement-panel',
  'yt-change-engagement-panel-visibility-action',
  'yt-activate-engagement-panel',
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
  let expanderRafScheduled = false;
  let expanderScrollTimer = null;
  let commentsScrollActiveUntil = 0;
  let shortsPanelAnimUntil = 0;
  const patchedCtrlProtos = new WeakSet();

  const isShortsRouteNow = () => {
    const p = win?.location?.pathname || '';
    return p === '/shorts' || p.startsWith('/shorts/');
  };

  const markShortsPanelAnim = () => {
    if (!config?.enabled || !isShortsRouteNow()) return;
    const until = Date.now() + WATCH_SHORTS_PANEL_ANIM_MS;
    if (until > shortsPanelAnimUntil) shortsPanelAnimUntil = until;
  };

  const getCommentsDeferRemMs = () => {
    const now = Date.now();
    const scrollRem = commentsScrollActiveUntil - now;
    const panelRem = shortsPanelAnimUntil - now;
    return panelRem > scrollRem ? panelRem : scrollRem;
  };

  function flushPendingExpanders() {
    expanderRafScheduled = false;
    if (pendingExpanders.size === 0) return;
    const deferRem = getCommentsDeferRemMs();
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    const rafFn = nativeRaf || (isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame : null);
    if (deferRem > 0 && isFn(st) && rafFn) {
      if (expanderScrollTimer === null) {
        expanderScrollTimer = st(() => {
          expanderScrollTimer = null;
          if (pendingExpanders.size > 0 && !expanderRafScheduled) {
            expanderRafScheduled = true;
            rafFn.call(win, flushPendingExpanders);
          }
        }, Math.min(WATCH_SHORTS_PANEL_ANIM_MS, deferRem));
      }
      return;
    }
    const nowFn = isFn(win?.performance?.now) ? () => win.performance.now() : Date.now;
    const startMs = nowFn();
    let processed = 0;
    for (const [inst, calls] of pendingExpanders) {
      pendingExpanders.delete(inst);
      const host = inst?.hostElement || inst;
      if (host && host.isConnected === false) continue;
      for (const m in calls) {
        try { calls[m].call(inst); } catch {}
      }
      processed += 1;
      if (processed >= 2 || (processed >= 1 && nowFn() - startMs >= 1.5)) break;
    }
    if (pendingExpanders.size > 0 && rafFn) {
      expanderRafScheduled = true;
      rafFn.call(win, flushPendingExpanders);
    }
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
  let menuReflowRafScheduled = false;
  let menuReflowScrollTimer = null;

  function flushPendingMenuReflows() {
    menuReflowRafScheduled = false;
    if (pendingMenuReflows.size === 0) return;
    const deferRem = getCommentsDeferRemMs();
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    const rafFn = nativeRaf || (isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame : null);
    if (deferRem > 0 && isFn(st) && rafFn) {
      if (menuReflowScrollTimer === null) {
        menuReflowScrollTimer = st(() => {
          menuReflowScrollTimer = null;
          if (pendingMenuReflows.size > 0 && !menuReflowRafScheduled) {
            menuReflowRafScheduled = true;
            rafFn.call(win, flushPendingMenuReflows);
          }
        }, Math.min(WATCH_SHORTS_PANEL_ANIM_MS, deferRem));
      }
      return;
    }
    const nowFn = isFn(win?.performance?.now) ? () => win.performance.now() : Date.now;
    const startMs = nowFn();
    let processed = 0;
    for (const [inst, calls] of pendingMenuReflows) {
      pendingMenuReflows.delete(inst);
      const host = inst?.hostElement || inst;
      if (host && host.isConnected === false) continue;
      for (const m in calls) {
        const entry = calls[m];
        try { entry.orig.apply(inst, entry.args); } catch {}
      }
      processed += 1;
      if (processed >= 3 || (processed >= 1 && nowFn() - startMs >= 2)) break;
    }
    if (pendingMenuReflows.size > 0 && rafFn) {
      menuReflowRafScheduled = true;
      rafFn.call(win, flushPendingMenuReflows);
    }
  }

  function applyExpanderProto(target) {
    for (let i = 0; i < WATCH_EXPANDER_METHODS.length; i++) {
      const method = WATCH_EXPANDER_METHODS[i];
      wrapMethod(target, method, (orig) => function hyperBatchCanCollapse() {
        if (!config.enabled || (!config.instantWatchPaint && !config.disableHeavyTransitions)) return orig.apply(this, arguments);
        const host = this?.hostElement || this;
        if (host && host.isConnected === false) return undefined;
        const rafFn = nativeRaf || (isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame : null);
        if (!rafFn) return orig.apply(this, arguments);
        let calls = pendingExpanders.get(this);
        if (!calls) {
          calls = Object.create(null);
          pendingExpanders.set(this, calls);
        }
        calls[method] = orig;
        if (!expanderRafScheduled) { expanderRafScheduled = true; rafFn.call(win, flushPendingExpanders); }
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
        const rafFn = nativeRaf || (isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame : null);
        if (!rafFn) return orig.apply(this, arguments);
        let calls = pendingMenuReflows.get(this);
        if (!calls) {
          calls = Object.create(null);
          pendingMenuReflows.set(this, calls);
        }
        calls[method] = { orig, args: arguments.length === 0 ? WATCH_COMMENTS_EMPTY_ARGS : Array.from(arguments) };
        if (!menuReflowRafScheduled) {
          menuReflowRafScheduled = true;
          rafFn.call(win, flushPendingMenuReflows);
        }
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

  let commentsSliceGen = 0;
  let commentsSliceRaf = null;
  let commentsSliceDelayTimer = null;
  let activeSliceVideoId = null;
  const slicedItemArrays = new WeakSet();
  const cancelCommentsSlice = () => {
    commentsSliceGen += 1;
    activeSliceVideoId = null;
    if (commentsSliceRaf !== null) {
      try { (ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame)?.(commentsSliceRaf); } catch {}
      commentsSliceRaf = null;
    }
    if (commentsSliceDelayTimer !== null) {
      try { (ctx?.natives?.clearTimeout || clearTimeout)(commentsSliceDelayTimer); } catch {}
      commentsSliceDelayTimer = null;
    }
  };
  const onCommentsScrollBurst = () => {
    commentsScrollActiveUntil = Date.now() + WATCH_COMMENTS_SCROLL_BURST_MS;
  };
  if (isFn(win?.addEventListener)) {
    onSharedEvent(win, 'yt-navigate-start', () => {
      cancelCommentsSlice();
      shortsPanelAnimUntil = 0;
      pendingExpanders.clear();
      pendingMenuReflows.clear();
      if (expanderScrollTimer !== null) {
        try { (ctx?.natives?.clearTimeout || clearTimeout)(expanderScrollTimer); } catch {}
        expanderScrollTimer = null;
      }
      if (menuReflowScrollTimer !== null) {
        try { (ctx?.natives?.clearTimeout || clearTimeout)(menuReflowScrollTimer); } catch {}
        menuReflowScrollTimer = null;
      }
    }, { passive: true });
    onSharedEvent(win, 'popstate', cancelCommentsSlice, { passive: true });
    onSharedEvent(win, 'scroll', onCommentsScrollBurst, { passive: true });
    onSharedEvent(win, 'wheel', onCommentsScrollBurst, { passive: true });
  }
  if (isFn(doc?.addEventListener)) {
    onSharedEvent(doc, 'yt-engagement-panel-visible-changed', markShortsPanelAnim, { passive: true });
  }

  function isCommentsTargetId(tid) {
    return (
      tid === 'comments-section' ||
      tid === 'engagement-panel-comments-section' ||
      tid === 'shorts-engagement-panel-comments-section'
    );
  }

  function isCommentsReloadTarget(host, cmd) {
    if (!cmd) return false;
    if (isCommentsTargetId(cmd.targetId) || cmd.slot === 'RELOAD_CONTINUATION_SLOT_BODY') {
      return true;
    }
    return Boolean(isFn(host?.closest) && host.closest(WATCH_UI_COMMENTS_ANCESTOR));
  }

  function shouldCancelSliceOnReload(host, cmd) {
    if (!cmd) return false;
    if (cmd.slot === 'RELOAD_CONTINUATION_SLOT_HEADER') {
      const curVid = extractCurrentVideoId(win?.location?.href);
      return Boolean(activeSliceVideoId && curVid && activeSliceVideoId !== curVid);
    }
    if (isCommentsTargetId(cmd.targetId)) return true;
    if (Array.isArray(cmd.continuationItems) && cmd.continuationItems.some((it) => it?.commentThreadRenderer !== undefined)) {
      return true;
    }
    return Boolean(isFn(host?.closest) && host.closest(WATCH_UI_COMMENTS_ANCESTOR));
  }

  function isCommentsContinuationCmd(host, cmd) {
    if (!cmd || !Array.isArray(cmd.continuationItems) || cmd.continuationItems.length <= 5) return false;
    if (cmd.slot === 'RELOAD_CONTINUATION_SLOT_HEADER') return false;
    const hasCommentThread = cmd.continuationItems.some((it) => it?.commentThreadRenderer !== undefined);
    if (!hasCommentThread) return false;
    return isCommentsReloadTarget(host, cmd);
  }

  function resolveCommentsDispatchTarget(origTarget, targetId) {
    if (origTarget && origTarget.isConnected !== false) return origTarget;
    if (targetId === 'shorts-engagement-panel-comments-section' || targetId === 'engagement-panel-comments-section') {
      const shortsTarget = doc?.querySelector?.(
        'ytd-engagement-panel-section-list-renderer:is([target-id="engagement-panel-comments-section"], [target-id="shorts-engagement-panel-comments-section"]) ytd-item-section-renderer, ytd-engagement-panel-section-list-renderer:is([target-id="engagement-panel-comments-section"], [target-id="shorts-engagement-panel-comments-section"]), ytd-app'
      );
      if (shortsTarget) return shortsTarget;
    }
    return doc?.querySelector?.('ytd-comments ytd-item-section-renderer#sections, ytd-comments') || null;
  }

  function getCommentsSliceSize(targetId) {
    return targetId === 'shorts-engagement-panel-comments-section' || isShortsRouteNow()
      ? WATCH_UI_SHORTS_COMMENTS_SLICE_SIZE
      : WATCH_UI_COMMENTS_SLICE_SIZE;
  }

  function scheduleCommentsSlicePump(queue, targetId, myGen, dispatchChunk, sliceSize = WATCH_UI_COMMENTS_SLICE_SIZE) {
    const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
    if (!isFn(raf)) return;
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    const startVid = extractCurrentVideoId(win?.location?.href);
    activeSliceVideoId = startVid;
    const pumpNext = () => {
      commentsSliceRaf = null;
      if (myGen !== commentsSliceGen || !config.enabled || queue.length === 0) return;
      if (startVid && extractCurrentVideoId(win?.location?.href) !== startVid) {
        cancelCommentsSlice();
        return;
      }
      const deferRem = getCommentsDeferRemMs();
      if (deferRem > 0 && isFn(st)) {
        commentsSliceDelayTimer = st(() => {
          commentsSliceDelayTimer = null;
          if (myGen === commentsSliceGen && queue.length > 0) commentsSliceRaf = raf(pumpNext);
        }, Math.min(WATCH_SHORTS_PANEL_ANIM_MS, deferRem));
        return;
      }
      const chunk = queue.splice(0, sliceSize);
      if (queue.length === 1 && queue[0]?.continuationItemRenderer !== undefined) chunk.push(queue.shift());
      slicedItemArrays.add(chunk);
      const appendCmd = { targetId, continuationItems: chunk, __ythoSliced: true };
      try { dispatchChunk(appendCmd); } catch {}
      if (queue.length > 0 && myGen === commentsSliceGen) commentsSliceRaf = raf(pumpNext);
      else if (myGen === commentsSliceGen) activeSliceVideoId = null;
    };
    const initDeferRem = getCommentsDeferRemMs();
    if (initDeferRem > 0 && isFn(st)) {
      commentsSliceDelayTimer = st(() => {
        commentsSliceDelayTimer = null;
        if (myGen === commentsSliceGen && queue.length > 0) commentsSliceRaf = raf(pumpNext);
      }, Math.min(WATCH_SHORTS_PANEL_ANIM_MS, initDeferRem));
    } else {
      commentsSliceRaf = raf(pumpNext);
    }
  }

  if (isFn(win?.addEventListener)) {
    onSharedEvent(win, 'yt-action', (ev) => {
      if (!config.enabled || !config.instantWatchPaint) return;
      const detail = ev?.detail;
      const actionName = detail?.actionName;
      if (WATCH_SHORTS_PANEL_OPEN_ACTIONS.has(actionName)) {
        markShortsPanelAnim();
        return;
      }
      if (actionName !== 'yt-reload-continuation-items-command' && actionName !== 'yt-append-continuation-items-action') return;
      const arg0 = Array.isArray(detail.args) ? detail.args[0] : null;
      const cmd = arg0?.reloadContinuationItemsCommand || arg0?.appendContinuationItemsAction || arg0;
      if (!cmd || cmd.__ythoSliced || arg0?.__ythoSliced || (Array.isArray(cmd.continuationItems) && slicedItemArrays.has(cmd.continuationItems))) return;
      const isReload = actionName === 'yt-reload-continuation-items-command';
      if (isReload && shouldCancelSliceOnReload(ev.target, cmd)) cancelCommentsSlice();
      const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
      if (!isFn(raf) || !isCommentsContinuationCmd(ev.target, cmd)) return;
      const regular = [];
      const contTail = [];
      for (let i = 0; i < cmd.continuationItems.length; i++) {
        const it = cmd.continuationItems[i];
        (it?.continuationItemRenderer !== undefined ? contTail : regular).push(it);
      }
      const targetId = cmd.targetId || 'comments-section';
      const sliceSize = getCommentsSliceSize(targetId);
      const headSize = sliceSize === WATCH_UI_SHORTS_COMMENTS_SLICE_SIZE && shortsPanelAnimUntil > Date.now()
        ? WATCH_UI_SHORTS_COMMENTS_SLICE_SIZE
        : WATCH_UI_COMMENTS_SLICE_SIZE;
      if (regular.length <= headSize) return;
      const head = regular.slice(0, headSize);
      slicedItemArrays.add(head);
      cmd.__ythoSliced = true;
      if (isObj(arg0) && arg0 !== cmd) arg0.__ythoSliced = true;
      cmd.continuationItems = head;
      const queue = regular.slice(headSize);
      if (contTail.length > 0) queue.push(...contTail);
      const myGen = commentsSliceGen;
      const origTarget = ev.target;
      scheduleCommentsSlicePump(queue, targetId, myGen, (appendCmd) => {
        const dispatchTarget = resolveCommentsDispatchTarget(origTarget, targetId);
        if (dispatchTarget && isFn(dispatchTarget.dispatchEvent) && isFn(win?.CustomEvent)) {
          dispatchTarget.dispatchEvent(new win.CustomEvent('yt-action', {
            bubbles: true,
            composed: true,
            detail: {
              actionName: 'yt-append-continuation-items-action',
              optionalAction: false,
              args: [{ appendContinuationItemsAction: appendCmd, __ythoSliced: true }, dispatchTarget, {}],
              returnValue: [],
            },
          }));
        }
      }, sliceSize);
    }, { capture: true });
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

    const wrapCont = (methodName, isReload) => wrapMethod(target, methodName, (orig) => function hyperSliceCommentsCont(rawCmd) {
      if (!config.enabled || !config.instantWatchPaint || !rawCmd) return orig.apply(this, arguments);
      const cmd = rawCmd.reloadContinuationItemsCommand || rawCmd.appendContinuationItemsAction || rawCmd;
      if (!cmd || rawCmd.__ythoSliced || cmd.__ythoSliced || (Array.isArray(cmd.continuationItems) && slicedItemArrays.has(cmd.continuationItems))) {
        return orig.apply(this, arguments);
      }
      const host = this.hostElement || this;
      if (isReload && shouldCancelSliceOnReload(host, cmd)) cancelCommentsSlice();
      const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
      if (!isFn(raf) || !isCommentsContinuationCmd(host, cmd)) return orig.apply(this, arguments);
      const regular = [];
      const contTail = [];
      for (let i = 0; i < cmd.continuationItems.length; i++) {
        const it = cmd.continuationItems[i];
        (it?.continuationItemRenderer !== undefined ? contTail : regular).push(it);
      }
      const targetId = cmd.targetId || 'comments-section';
      const sliceSize = getCommentsSliceSize(targetId);
      const headSize = sliceSize === WATCH_UI_SHORTS_COMMENTS_SLICE_SIZE && shortsPanelAnimUntil > Date.now()
        ? WATCH_UI_SHORTS_COMMENTS_SLICE_SIZE
        : WATCH_UI_COMMENTS_SLICE_SIZE;
      if (regular.length <= headSize) return orig.apply(this, arguments);
      const head = regular.slice(0, headSize);
      slicedItemArrays.add(head);
      const queue = regular.slice(headSize);
      if (contTail.length > 0) queue.push(...contTail);
      const myGen = commentsSliceGen;
      const self = this;
      const nextCmd = { ...cmd, continuationItems: head, __ythoSliced: true };
      const callArg = rawCmd === cmd
        ? nextCmd
        : rawCmd.reloadContinuationItemsCommand
          ? { ...rawCmd, reloadContinuationItemsCommand: nextCmd, __ythoSliced: true }
          : { ...rawCmd, appendContinuationItemsAction: nextCmd, __ythoSliced: true };
      const res = orig.call(self, callArg);
      scheduleCommentsSlicePump(queue, targetId, myGen, (appendCmd) => {
        if (host?.isConnected === false) return;
        if (isFn(self.handleAppendContinuationItemsAction)) self.handleAppendContinuationItemsAction(appendCmd);
        else if (isFn(host?.dispatchEvent) && isFn(win?.CustomEvent)) {
          host.dispatchEvent(new win.CustomEvent('yt-action', { bubbles: true, composed: true, detail: { actionName: 'yt-append-continuation-items-action', optionalAction: false, args: [{ appendContinuationItemsAction: appendCmd, __ythoSliced: true }, host, {}], returnValue: [] } }));
        }
      }, sliceSize);
      return res;
    });
    wrapCont('handleReloadContinuationItemsCommand', true);
    wrapCont('handleAppendContinuationItemsAction', false);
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
