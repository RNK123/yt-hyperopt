import { isFn, isShortsPath, isStr, onSharedEvent, unwrapTextNode } from '../dom-helpers.js';
import { poDeferAfterFsPolish, poMarkPatched, poPatchPolymerTarget, poWrapMethod } from './patch-utils.js';
import { createShortsSelfHeal, SHORTS_WATCHDOG_FAST_MS } from './shorts-recovery.js';
import {
  SHORTS_CINEMATIC_METHODS, SHORTS_WHEEL_EXCLUDE_SELECTOR, SHORTS_WHEEL_COOLDOWN_MS,
  SHORTS_TRACKPAD_COOLDOWN_MS, SHORTS_DISCRETE_WHEEL_THRESHOLD, SHORTS_WHEEL_PIXEL_THRESHOLD,
  SHORTS_WHEEL_ACCUM_RESET_MS, SHORTS_PAUSE_CONTROLS_SELECTOR, SHORTS_SNAP_EPSILON_PX,
  SHORTS_SCROLLABLE_CACHE_MS, POLYMER_OVERLAY_TAGS, SHORTS_NON_SCROLLABLE_TAGS,
  getShortsSyncService,
} from './shorts-snap-constants.js';
export function installDeferredShortsSnap(ctx) {
  if (!ctx || ctx.__ythoShortsSnapInstalled) return;
  const { win, doc, config } = ctx;
  if (!win?.customElements || !isFn(win.customElements.define)) return;
  ctx.__ythoShortsSnapInstalled = true;
  const syncSvc = getShortsSyncService(win, ctx);
  const boundShortsScrollers = new WeakSet();
  const shortsJumpControllers = new WeakMap();
  const scrollableNodeCache = new WeakMap();
  const activeShortsEntries = new Set();
  const navResetCallbacks = new Set();
  const scrollerTeardowns = new Set();
  const docTeardowns = [];
  const initPath = win.location?.pathname;
  let shortsResizeTimer = null;
  let shortsFsDeferredTimer = null;
  let shortsFsDeferRetries = 0;
  const setFsTimer = ctx?.natives?.setTimeout || win?.setTimeout?.bind?.(win) || setTimeout;
  const clearFsTimer = ctx?.natives?.clearTimeout || win?.clearTimeout?.bind?.(win) || clearTimeout;
  const offResize = onSharedEvent(win, 'resize', () => {
    if (shortsResizeTimer !== null) { try { clearFsTimer(shortsResizeTimer); } catch {} }
    shortsResizeTimer = setFsTimer(() => {
      shortsResizeTimer = null;
      syncSvc.invalidateResize();
    }, 100);
  }, { passive: true });
  const getFsPolishUntil = () => ctx.fsPolishUntil || 0;
  const isInFsPolishWindow = () => getFsPolishUntil() > 0 && Date.now() < getFsPolishUntil();
  const offNavStart = onSharedEvent(win, 'yt-navigate-start', () => {
    if (shortsFsDeferredTimer !== null) { try { clearFsTimer(shortsFsDeferredTimer); } catch {} shortsFsDeferredTimer = null; }
    ctx.__ythoShortsFsDeferredTimer = null;
    shortsFsDeferRetries = 0;
    syncSvc.invalidateNav();
    for (const entry of navResetCallbacks) {
      try { entry.reset(); } catch {}
      if (entry.scroller?.isConnected === false || !entry.scroller?.parentNode || entry.scroller.parentNode !== entry.parentNode) {
        navResetCallbacks.delete(entry);
      }
    }
    for (const entry of activeShortsEntries) {
      try { entry.clearHeal?.(); } catch {}
      if (entry.scroller?.isConnected === false || !entry.scroller?.parentNode || entry.scroller.parentNode !== entry.parentNode) {
        activeShortsEntries.delete(entry);
      }
    }
  }, { passive: true });
  if (doc && isFn(doc.addEventListener)) {
    const isEditableTarget = (raw) => {
      const t = unwrapTextNode(raw);
      if (!t) return false;
      const tag = t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (t.isContentEditable) return true;
      return Boolean(isFn(t.closest) && t.closest('[contenteditable="true"], [contenteditable=""], input, textarea, select'));
    };
    docTeardowns.push(onSharedEvent(doc, 'keydown', (ev) => {
      if (!config.enabled || activeShortsEntries.size === 0) return;
      if (isEditableTarget(ev?.target)) return;
      const k = ev?.key;
      const isNavKey = k === 'ArrowDown' || k === 'ArrowUp';
      const isPauseKey = k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K';
      if (!isNavKey && !isPauseKey) return;
      for (const entry of activeShortsEntries) {
        if (entry.scroller?.isConnected === false) {
          entry.clearHeal?.();
          activeShortsEntries.delete(entry);
          continue;
        }
        if (isNavKey) {
          entry.onNavActivity();
        } else {
          entry.markPauseIntent();
        }
      }
    }, { capture: true, passive: true }));
    docTeardowns.push(onSharedEvent(doc, 'click', (ev) => {
      if (!config.enabled || activeShortsEntries.size === 0) return;
      const t = unwrapTextNode(ev?.target);
      if (!t || !isFn(t.closest)) return;
      const isFsBtn = Boolean(t.closest('#fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape, .ytp-fullscreen-button, #ytho-shorts-fs-btn'));
      const isNavBtn = Boolean(t.closest('#navigation-button-down, #navigation-button-up'));
      const isPlayerClick = !isNavBtn && !isFsBtn && Boolean(t.closest(SHORTS_PAUSE_CONTROLS_SELECTOR));
      if (!isNavBtn && !isPlayerClick) return;
      for (const entry of activeShortsEntries) {
        if (entry.scroller?.isConnected === false) {
          entry.clearHeal?.();
          activeShortsEntries.delete(entry);
          continue;
        }
        if (isNavBtn) {
          entry.onNavActivity();
        } else {
          entry.markPauseIntent();
        }
      }
    }, { capture: true, passive: true }));
    docTeardowns.push(onSharedEvent(doc, 'pause', (ev) => {
      if (!config.enabled || activeShortsEntries.size === 0) return;
      const t = unwrapTextNode(ev?.target);
      if (!t || t.tagName !== 'VIDEO') return;
      const now = Date.now();
      for (const entry of activeShortsEntries) {
        if (entry.scroller?.isConnected === false) {
          entry.clearHeal?.();
          activeShortsEntries.delete(entry);
          continue;
        }
        if (entry.containsNode?.(t) && entry.hasRecentPauseIntent(now)) {
          entry.setUserPaused(true);
        }
      }
    }, { capture: true, passive: true }));
    docTeardowns.push(onSharedEvent(doc, 'play', (ev) => {
      if (!config.enabled || activeShortsEntries.size === 0) return;
      const t = unwrapTextNode(ev?.target);
      if (!t || t.tagName !== 'VIDEO') return;
      for (const entry of activeShortsEntries) {
        if (entry.scroller?.isConnected === false) {
          entry.clearHeal?.();
          activeShortsEntries.delete(entry);
          continue;
        }
        if (entry.containsNode?.(t)) {
          entry.setUserPaused(false);
        }
      }
    }, { capture: true, passive: true }));
  }
  function wrapShortsScrollThrottle(instance) {
    poWrapMethod(instance?.scrollToVideoThrottle, 'fire', (origFire) => function hyperInstantShortsScroll(index, behavior) {
      if (config.enabled && config.disableHeavyTransitions) {
        if (behavior === undefined || behavior === 'smooth') {
          return origFire.call(this, index, 'instant');
        }
      }
      return origFire.apply(this, arguments);
    });
  }
  function hasScrollableAncestor(node, boundary, now = Date.now()) {
    let el = unwrapTextNode(node);
    if (!el || el.tagName === 'VIDEO' || el.id === 'shorts-player') return false;
    const navGen = syncSvc.navGen;
    const resizeGen = syncSvc.resizeGen;
    const cachedStart = scrollableNodeCache.get(el);
    if (cachedStart && cachedStart.gen === navGen && cachedStart.resizeGen === resizeGen && now - cachedStart.at < SHORTS_SCROLLABLE_CACHE_MS) {
      return cachedStart.result;
    }
    if (isFn(el.closest) && el.closest('#shorts-player, video, .player-wrapper, .reel-video-in-sequence-new')) {
      scrollableNodeCache.set(el, { result: false, at: now, gen: navGen, resizeGen });
      return false;
    }
    const visited = [];
    let result = false;
    for (; el && el !== boundary; el = el.parentElement) {
      const cached = scrollableNodeCache.get(el);
      if (cached && cached.gen === navGen && cached.resizeGen === resizeGen && now - cached.at < SHORTS_SCROLLABLE_CACHE_MS) {
        result = cached.result;
        break;
      }
      const tag = el.tagName;
      if (
        tag === 'YTD-SHORTS-CAROUSEL' ||
        el.id === 'shorts-player' ||
        el.classList?.contains?.('reel-video-in-sequence-new')
      ) {
        visited.push(el);
        result = false;
        break;
      }
      visited.push(el);
      if (SHORTS_NON_SCROLLABLE_TAGS.has(tag)) {
        continue;
      }
      const cls = el.classList;
      if (
        cls?.contains?.('reel-player-overlay-renderer') ||
        cls?.contains?.('player-wrapper') ||
        cls?.contains?.('shorts-container')
      ) {
        continue;
      }
      if ((el.scrollHeight || 0) > (el.clientHeight || 0) + 1) {
        const inlineOy = el.style?.overflowY;
        const oy = inlineOy || win.getComputedStyle?.(el)?.overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
          result = true;
          break;
        }
      }
    }
    const entry = { result, at: now, gen: navGen, resizeGen };
    for (let i = 0; i < visited.length; i++) {
      scrollableNodeCache.set(visited[i], entry);
    }
    return result;
  }
  const getShortsSlideEl = (shortsEl, index) => syncSvc.getSlideForIndex(shortsEl, index);
  const computeSnapTop = (scroller, slideEl, preSr = null, preTr = null) =>
    syncSvc.computeSnapTop(scroller, slideEl, preSr, preTr);
  function scrollScrollerInstant(scroller, top) {
    if (isFn(scroller.scrollTo)) {
      scroller.scrollTo({ top, behavior: 'instant' });
    } else {
      scroller.scrollTop = top;
    }
    syncSvc.invalidateFrame();
  }
  function snapScrollerToSlide(scroller, slideEl, onlyIfMisaligned = false, preSr = null, preTr = null) {
    if (!scroller || !slideEl) return false;
    const nextTop = computeSnapTop(scroller, slideEl, preSr, preTr);
    if (nextTop !== null) {
      if (onlyIfMisaligned && Math.abs(nextTop - (scroller.scrollTop || 0)) <= SHORTS_SNAP_EPSILON_PX) {
        return false;
      }
      scrollScrollerInstant(scroller, nextTop);
      return true;
    }
    if (!onlyIfMisaligned && isFn(slideEl.scrollIntoView)) {
      slideEl.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      syncSvc.invalidateFrame();
      return true;
    }
    return false;
  }
  const findNearestShortsSlide = (shortsEl, scroller) => syncSvc.findNearestSlide(shortsEl, scroller);
  function attachShortsWheelSnap(shortsEl) {
    const scroller =
      shortsEl?.shortsContainer ||
      shortsEl?.pageScrollElement ||
      shortsEl?.querySelector?.('#shorts-container');
    if (!scroller || !isFn(scroller.addEventListener) || boundShortsScrollers.has(scroller)) {
      return;
    }
    boundShortsScrollers.add(scroller);
    const setTimer = (ctx?.natives?.setTimeout || win?.setTimeout?.bind?.(win) || setTimeout);
    const clearTimer = (ctx?.natives?.clearTimeout || win?.clearTimeout?.bind?.(win) || clearTimeout);
    let lastJumpAt = 0;
    let lastWheelCooldownMs = SHORTS_WHEEL_COOLDOWN_MS;
    let lastProgrammaticSnapAt = 0;
    let pendingFromIndex = null;
    let pendingTargetIndex = null;
    let pendingTargetTop = null;
    let pendingTargetAt = 0;
    let pendingNavGen = -1;
    let wheelAccum = 0;
    let lastDeltaAt = 0;
    const resetPending = () => {
      pendingFromIndex = null;
      pendingTargetIndex = null;
      pendingTargetTop = null;
      wheelAccum = 0;
    };
    const getFsTransitionUntil = () => ctx.fsTransitionUntil || 0;
    const heal = createShortsSelfHeal({
      win,
      doc,
      config,
      shortsEl,
      scroller,
      findNearestSlide: findNearestShortsSlide,
      setTimer,
      clearTimer,
      resetPending,
      getFsTransitionUntil,
      onIndexChanged: (idx) => {
        try { ctx.onShortsActiveIndexChanged?.(idx); } catch {}
      },
    });
    const { reset, scheduleHeal, syncIndexResetPause, onJumpCommitted, touch } = heal;
    shortsJumpControllers.set(shortsEl, {
      onExternalJump({ fromIdx = null, targetIdx = null, targetTop = null, now = Date.now() } = {}) {
        lastProgrammaticSnapAt = now;
        pendingFromIndex = fromIdx;
        pendingTargetIndex = targetIdx;
        pendingTargetTop = targetTop;
        pendingTargetAt = now;
        pendingNavGen = syncSvc.navGen;
        wheelAccum = 0;
        onJumpCommitted(now, targetIdx, { autoSkip: true });
      },
    });
    navResetCallbacks.add({ scroller, parentNode: scroller.parentNode, reset });
    heal.parentNode = scroller.parentNode;
    activeShortsEntries.add(heal);
    const onScrollerScroll = () => {
      syncSvc.invalidateFrame();
      const now = Date.now();
      if (now - lastProgrammaticSnapAt >= SHORTS_WATCHDOG_FAST_MS) {
        touch(now);
      }
      syncIndexResetPause();
    };
    const onScrollerWheel = (ev) => {
      if (!config.enabled || !config.disableHeavyTransitions) return;
      if (!ev || ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
      if (Date.now() < (ctx.fsTransitionUntil || 0)) return;
      const dy = Number(ev.deltaY) || 0;
      const dx = Number(ev.deltaX) || 0;
      if (dy === 0 || Math.abs(dx) > Math.abs(dy)) return;
      const rawTarget = unwrapTextNode(ev.target);
      if (rawTarget && isFn(rawTarget.closest) && rawTarget.closest(SHORTS_WHEEL_EXCLUDE_SELECTOR)) {
        return;
      }
      const now = Date.now();
      if (rawTarget && hasScrollableAncestor(rawTarget, scroller, now)) return;
      const isDiscrete = (ev.deltaMode || 0) !== 0 || Math.abs(dy) >= SHORTS_DISCRETE_WHEEL_THRESHOLD;
      if (now - lastJumpAt < lastWheelCooldownMs) {
        ev.preventDefault?.();
        return;
      }
      let effectiveDelta;
      if ((ev.deltaMode || 0) === 0 && Math.abs(dy) < SHORTS_WHEEL_PIXEL_THRESHOLD) {
        if (
          now - lastDeltaAt > SHORTS_WHEEL_ACCUM_RESET_MS ||
          (wheelAccum > 0 && dy < 0) ||
          (wheelAccum < 0 && dy > 0)
        ) {
          wheelAccum = 0;
        }
        wheelAccum += dy;
        lastDeltaAt = now;
        if (Math.abs(wheelAccum) < SHORTS_WHEEL_PIXEL_THRESHOLD) {
          ev.preventDefault?.();
          return;
        }
        effectiveDelta = wheelAccum;
        wheelAccum = 0;
      } else {
        wheelAccum = 0;
        lastDeltaAt = now;
        effectiveDelta = dy;
      }
      const dir = effectiveDelta > 0 ? 1 : -1;
      const rawIndex = Number.isFinite(shortsEl.index) ? shortsEl.index : 0;
      const usePending =
        pendingTargetIndex !== null &&
        pendingNavGen === syncSvc.navGen &&
        now - pendingTargetAt < 500 &&
        rawIndex === pendingFromIndex &&
        (pendingTargetTop === null || Math.abs((scroller.scrollTop || 0) - pendingTargetTop) <= 40);
      const baseIndex = usePending ? pendingTargetIndex : rawIndex;
      const nextIndex = baseIndex + dir;
      if (shortsEl.cowCarousel && isFn(shortsEl.carouselScrollToIndex)) {
        if (isFn(shortsEl.getShortAtIndex) && !shortsEl.getShortAtIndex(nextIndex)) {
          if (dir < 0) {
            ev.preventDefault?.();
            shortsEl.carouselScrollToIndex(baseIndex, 'instant');
          }
          return;
        }
        ev.preventDefault?.();
        lastJumpAt = now;
        lastWheelCooldownMs = isDiscrete ? SHORTS_WHEEL_COOLDOWN_MS : SHORTS_TRACKPAD_COOLDOWN_MS;
        lastProgrammaticSnapAt = now;
        pendingFromIndex = rawIndex;
        pendingTargetIndex = nextIndex;
        pendingTargetTop = null;
        pendingTargetAt = now;
        pendingNavGen = syncSvc.navGen;
        shortsEl.carouselScrollToIndex(nextIndex, 'instant');
        onJumpCommitted(now);
        return;
      }
      const targetSlide = getShortsSlideEl(shortsEl, nextIndex);
      if (!targetSlide) {
        if (dir < 0) {
          ev.preventDefault?.();
          const curSlide = getShortsSlideEl(shortsEl, baseIndex);
          if (curSlide) snapScrollerToSlide(scroller, curSlide, true);
        }
        return;
      }
      ev.preventDefault?.();
      lastJumpAt = now;
      lastWheelCooldownMs = isDiscrete ? SHORTS_WHEEL_COOLDOWN_MS : SHORTS_TRACKPAD_COOLDOWN_MS;
      lastProgrammaticSnapAt = now;
      if (shortsEl.shouldUpdateItemHeight || (Number.isFinite(shortsEl.measuredContainerHeight) && (scroller.clientHeight || 0) > 0 && scroller.clientHeight !== shortsEl.measuredContainerHeight)) {
        try { shortsEl.updateItemHeight?.(); } catch {}
        syncSvc.invalidateResize();
      }
      // Strictly separate all layout reads before issuing scrollTop/scrollTo write.
      const targetTop = computeSnapTop(scroller, targetSlide);
      pendingFromIndex = rawIndex;
      pendingTargetIndex = nextIndex;
      pendingTargetTop = targetTop;
      pendingTargetAt = now;
      pendingNavGen = syncSvc.navGen;
      if (targetTop !== null) {
        scrollScrollerInstant(scroller, targetTop);
      } else {
        snapScrollerToSlide(scroller, targetSlide, false);
      }
      onJumpCommitted(now, nextIndex);
    };
    const onScrollerScrollEnd = () => {
      syncSvc.invalidateFrame();
      if (Date.now() < (ctx.fsTransitionUntil || 0)) return;
      const now = Date.now();
      if (now - lastProgrammaticSnapAt >= SHORTS_WATCHDOG_FAST_MS) {
        touch(now);
      }
      syncIndexResetPause();
      if (!config.enabled || !config.disableHeavyTransitions || shortsEl.cowCarousel) return;
      if (now - lastProgrammaticSnapAt < 120) return;
      if (shortsEl.shouldUpdateItemHeight) return;
      const nearest = findNearestShortsSlide(shortsEl, scroller);
      if (nearest) {
        const nextTop = computeSnapTop(scroller, nearest.slide, nearest.sr, nearest.tr);
        if (nextTop !== null && Math.abs(nextTop - (scroller.scrollTop || 0)) > SHORTS_SNAP_EPSILON_PX) {
          syncSvc.scheduleWrite(() => scrollScrollerInstant(scroller, nextTop));
        } else if (nextTop === null) {
          snapScrollerToSlide(scroller, nearest.slide, true, nearest.sr, nearest.tr);
        }
      }
      scheduleHeal();
    };
    scroller.addEventListener('scroll', onScrollerScroll, { passive: true });
    scroller.addEventListener('wheel', onScrollerWheel, { passive: false });
    scroller.addEventListener('scrollend', onScrollerScrollEnd, { passive: true });
    scrollerTeardowns.add(() => {
      try { scroller.removeEventListener?.('scroll', onScrollerScroll); } catch {}
      try { scroller.removeEventListener?.('wheel', onScrollerWheel); } catch {}
      try { scroller.removeEventListener?.('scrollend', onScrollerScrollEnd); } catch {}
    });
    // initial? no
  }
  function syncShortsAfterFullscreen() {
    if (shortsFsDeferredTimer !== null) { try { clearFsTimer(shortsFsDeferredTimer); } catch {} shortsFsDeferredTimer = null; }
    ctx.__ythoShortsFsDeferredTimer = null;
    for (const entry of activeShortsEntries) {
      if (entry.scroller?.isConnected === false) {
        activeShortsEntries.delete(entry);
        continue;
      }
      try { entry.resetForFullscreenTransition?.(); } catch {}
      try { entry.resetPending?.(); } catch {}
      try { entry.touch?.(); } catch {}
    }

    const now = Date.now();
    const fsUntil = ctx.fsTransitionUntil || 0;
    if (fsUntil > now) {
      if (shortsFsDeferRetries >= 12) return; // protects against synchronous setTimeout mocks (no stack overflow)
      shortsFsDeferRetries += 1;
      let syncFired = false;
      let inSet = true;
      const timerId = setFsTimer(() => {
        if (inSet) syncFired = true;
        shortsFsDeferredTimer = null;
        ctx.__ythoShortsFsDeferredTimer = null;
        syncShortsAfterFullscreen();
      }, Math.max(60, fsUntil - now + 60));
      inSet = false;
      if (!syncFired) { shortsFsDeferredTimer = timerId; ctx.__ythoShortsFsDeferredTimer = timerId; }
      return;
    }
    shortsFsDeferRetries = 0;

    syncSvc.invalidateResize();
    const path = win.location?.pathname;
    if (!path || isShortsPath(path)) {
      const els = new Set();
      for (const entry of activeShortsEntries) {
        if (entry.shortsEl?.isConnected !== false) els.add(entry.shortsEl);
      }
      const mounted = isFn(doc?.querySelector) ? doc.querySelector('ytd-shorts') : null;
      if (mounted) els.add(mounted);
      const connectedEls = new Set([...els].filter((se) => se && se.isConnected !== false));
      const navGen = syncSvc.navGen;
      const runRaf = () => {
        if (navGen !== syncSvc.navGen) return;
        for (const shortsEl of connectedEls) {
          if (!shortsEl || shortsEl.isConnected === false) continue;
          if (!isShortsPath(win.location?.pathname)) return;
          const scroller =
            shortsEl.shortsContainer ||
            shortsEl.pageScrollElement ||
            shortsEl.querySelector?.('#shorts-container');
          try { shortsEl.shouldUpdateItemHeight = true; } catch {}
          if (scroller && (scroller.clientHeight || 0) > 0) {
            try { shortsEl.updateItemHeight?.(); } catch {}
          }
        }
      };
      const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
      if (isFn(raf)) {
        raf(runRaf);
      } else {
        runRaf();
      }
    } else {
      for (const entry of activeShortsEntries) {
        try { entry.clearHeal?.(); } catch {}
      }
    }
  }
  ctx.syncShortsAfterFullscreen = syncShortsAfterFullscreen;
  ctx.notifyShortsAutoJump = (shortsEl, opts) => {
    if (!shortsEl) return false;
    let ctrl = shortsJumpControllers.get(shortsEl);
    if (!ctrl) {
      attachShortsWheelSnap(shortsEl);
      ctrl = shortsJumpControllers.get(shortsEl);
    }
    if (!ctrl) return false;
    ctrl.onExternalJump(opts);
    return true;
  };
  if (doc && isFn(doc.addEventListener)) {
    const fsHandler = () => {
      if (!config.enabled) return;
      if (ctx.__ythoFsInstalled) return;
      ctx.fsTransitionUntil = Math.max(ctx.fsTransitionUntil || 0, Date.now() + 1000);
      syncShortsAfterFullscreen();
    };
    for (const type of ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange']) {
      try {
        doc.addEventListener(type, fsHandler, { passive: true });
        docTeardowns.push(() => { try { doc.removeEventListener?.(type, fsHandler); } catch {} });
      } catch {}
    }
  }
  ctx.destroyShortsSnap = () => {
    if (shortsResizeTimer !== null) { try { clearFsTimer(shortsResizeTimer); } catch {} shortsResizeTimer = null; }
    if (shortsFsDeferredTimer !== null) { try { clearFsTimer(shortsFsDeferredTimer); } catch {} shortsFsDeferredTimer = null; }
    ctx.__ythoShortsFsDeferredTimer = null;
    offResize?.();
    offNavStart?.();
    for (let i = 0; i < docTeardowns.length; i++) docTeardowns[i]?.();
    docTeardowns.length = 0;
    for (const fn of scrollerTeardowns) fn();
    scrollerTeardowns.clear();
    for (const entry of activeShortsEntries) {
      try { entry.clearHeal?.(); } catch {}
    }
    activeShortsEntries.clear();
    navResetCallbacks.clear();
    syncSvc.destroy();
    ctx.__ythoShortsSnapInstalled = false;
  };
  function applyShortsMethods(target) {
    for (let i = 0; i < SHORTS_CINEMATIC_METHODS.length; i++) {
      poWrapMethod(target, SHORTS_CINEMATIC_METHODS[i], (orig) => function hyperShortsNoAmbient() {
        if (config.enabled && config.disableAmbientMode) {
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
    poWrapMethod(target, 'created', (origCreated) => function hyperShortsCreated() {
      const res = origCreated.apply(this, arguments);
      wrapShortsScrollThrottle(this);
      return res;
    });
    poWrapMethod(target, 'attached', (origAttached) => function hyperShortsAttached() {
      const res = origAttached.apply(this, arguments);
      attachShortsWheelSnap(this);
      return res;
    });
  }
  function rewriteSmoothScrollMethod(ctor, method) {
    const proto = ctor?.prototype;
    if (!poMarkPatched(proto)) return;
    poWrapMethod(proto, method, (orig) => function hyperInstantScroll(arg) {
      if (
        config.enabled &&
        config.disableHeavyTransitions &&
        arg &&
        typeof arg === 'object' &&
        arg.behavior === 'smooth'
      ) {
        return orig.call(this, { ...arg, behavior: 'instant' });
      }
      return orig.apply(this, arguments);
    });
  }
  function applyOverlayMethods(target) {
    poWrapMethod(target, 'refit', (orig) => function hyperOverlayRefit() {
      if (!config.enabled || !config.disableHeavyTransitions) {
        return orig.apply(this, arguments);
      }
      if (!this || this.opened === false) {
        return undefined;
      }
      if (isInFsPolishWindow()) {
        const self = this;
        const args = Array.from(arguments);
        poDeferAfterFsPolish(win, getFsPolishUntil, self, '__ythoFsRefit', () => {
          if (self.opened !== false) orig.apply(self, args);
        });
        return undefined;
      }
      return orig.apply(this, arguments);
    });
  }
  const ce = win.customElements;
  const hasWhenDefined = isFn(ce.whenDefined);
  const isShortsNow = () => isShortsPath(win.location?.pathname);
  const isInitialShorts = isShortsPath(initPath) || isShortsNow();
  const bindMountedShorts = () => {
    if (!doc || doc.readyState === 'loading' || !isFn(doc.querySelector)) return;
    const mounted = doc.querySelector('ytd-shorts');
    if (mounted) {
      wrapShortsScrollThrottle(mounted);
      attachShortsWheelSnap(mounted);
    }
  };
  const patchShortsCtor = (ctor) => {
    poPatchPolymerTarget(ctor, applyShortsMethods);
    bindMountedShorts();
  };
  const shortsEntries = [
    ['ytd-shorts', patchShortsCtor, isInitialShorts],
    ['ytd-reel-video-renderer', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollIntoView'), isInitialShorts],
    ['ytd-shorts-carousel', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollTo'), isInitialShorts],
  ];
  for (let i = 0; i < POLYMER_OVERLAY_TAGS.length; i++) {
    shortsEntries.push([POLYMER_OVERLAY_TAGS[i], (ctor) => poPatchPolymerTarget(ctor, applyOverlayMethods), false]);
  }
  // Share installPolymerOptimizer's single self-unwrapping customElements hook when available
  // so we never stack a second ce.define wrapper when ce.whenDefined is absent.
  if (isFn(ctx.__ythoRegPolyTag)) {
    for (let i = 0; i < shortsEntries.length; i++) {
      ctx.__ythoRegPolyTag(shortsEntries[i][0], shortsEntries[i][1], shortsEntries[i][2]);
    }
    if (isFn(ce.get) && (isInitialShorts || isShortsNow())) bindMountedShorts();
    return;
  }
  const tagPatches = new Map();
  for (let i = 0; i < shortsEntries.length; i++) {
    tagPatches.set(shortsEntries[i][0], shortsEntries[i][1]);
  }
  if (isFn(ce.get)) {
    for (const [tag, patch] of tagPatches) {
      const existing = ce.get(tag);
      if (existing) {
        patch(existing);
        tagPatches.delete(tag);
      }
    }
    if (isInitialShorts || isShortsNow()) bindMountedShorts();
  }
  if (tagPatches.size === 0) return;
  if (hasWhenDefined) {
    for (const [tag, patch] of tagPatches) {
      try {
        ce.whenDefined(tag).then(() => {
          const ctor = ce.get?.(tag);
          if (ctor) patch(ctor);
        }, () => {});
      } catch {}
    }
    tagPatches.clear();
    return;
  }
  // Standalone fallback when called without installPolymerOptimizer and without ce.whenDefined
  const rawDefine = ce.define;
  const nativeDefine =
    isFn(rawDefine.bind)
      ? rawDefine.bind(ce)
      : (n, c, o) => (o !== undefined ? rawDefine.call(ce, n, c, o) : rawDefine.call(ce, n, c));
  const hadOwnDefine = Object.prototype.hasOwnProperty.call(ce, 'define');
  function maybeRestoreDefine() {
    if (tagPatches.size > 0 || ce.define !== hyperShortsDefine) return;
    try {
      if (hadOwnDefine) {
        ce.define = rawDefine;
      } else {
        delete ce.define;
        if (ce.define !== rawDefine) ce.define = rawDefine;
      }
    } catch {}
  }
  function hyperShortsDefine(name, ctor, options) {
    const patch = tagPatches.get(name);
    if (patch !== undefined) {
      patch(ctor);
      tagPatches.delete(name);
      maybeRestoreDefine();
    }
    return options !== undefined ? nativeDefine(name, ctor, options) : nativeDefine(name, ctor);
  }
  ce.define = hyperShortsDefine;
}
