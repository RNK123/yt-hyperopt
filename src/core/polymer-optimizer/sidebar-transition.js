import { isFn, onSharedEvent } from '../dom-helpers.js';

const PO_SIDEBAR_FLIP_MS = 240;
const PO_SIDEBAR_FLIP_EASING = 'cubic-bezier(0.4, 0, 0.2, 1)';
const PO_SIDEBAR_MAX_CARDS = 16;
const PO_SIDEBAR_MAX_SLIDES = 8;
const PO_SIDEBAR_SNAP_MAX_AGE_MS = 600;
const PO_SIDEBAR_MAX_WAIT_RAFS = 8;
const PO_SIDEBAR_MIN_DELTA_PX = 1;
const PO_SIDEBAR_MIN_SCALE_DELTA = 0.005;

function poSidebarReducedMotion(win) {
  try {
    return !!(win && isFn(win.matchMedia) && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

function poSidebarFindActivePage(doc) {
  if (!doc || !isFn(doc.querySelector)) return null;
  return (
    doc.querySelector('ytd-page-manager > ytd-browse:not([hidden])') ||
    doc.querySelector('ytd-page-manager > ytd-search:not([hidden])') ||
    doc.querySelector('ytd-page-manager > :not([hidden])') ||
    doc.querySelector('ytd-browse:not([hidden])') ||
    null
  );
}

function poSidebarFindActiveGrid(doc, activePage) {
  if (activePage && isFn(activePage.querySelector)) {
    const g = activePage.querySelector('ytd-rich-grid-renderer');
    if (g) return g;
  }
  if (!doc || !isFn(doc.querySelector)) return null;
  const browse = doc.querySelector('ytd-browse:not([hidden])');
  return (browse && isFn(browse.querySelector) && browse.querySelector('ytd-rich-grid-renderer')) || doc.querySelector('ytd-rich-grid-renderer');
}

function poSidebarReadCols(win, grid) {
  if (!grid) return 0;
  try {
    const inlineVal = grid.style && isFn(grid.style.getPropertyValue)
      ? grid.style.getPropertyValue('--ytd-rich-grid-items-per-row')
      : '';
    const raw = (inlineVal && inlineVal.trim()) ||
      (win && isFn(win.getComputedStyle) ? win.getComputedStyle(grid).getPropertyValue('--ytd-rich-grid-items-per-row') : '');
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function poSidebarIsNestedInSet(el, set) {
  let p = el && el.parentElement;
  let depth = 0;
  while (p && depth < 6) {
    if (set.has(p)) return true;
    p = p.parentElement;
    depth++;
  }
  return false;
}

function poSidebarCollectTargets(doc, win) {
  const vh = (win && win.innerHeight) || 900;
  const vw = (win && win.innerWidth) || 1440;
  const pm = doc && isFn(doc.querySelector) ? doc.querySelector('ytd-page-manager') : null;
  const activePage = poSidebarFindActivePage(doc);
  const grid = poSidebarFindActiveGrid(doc, activePage);
  const slideTargets = [];
  const cardTargets = [];
  const seen = new Set();

  const addIfVisible = (el, list, maxCount) => {
    if (!el || seen.has(el) || !isFn(el.getBoundingClientRect) || !isFn(el.animate)) return;
    if (list.length >= maxCount) return;
    if (poSidebarIsNestedInSet(el, seen)) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return;
    seen.add(el);
    list.push({
      el,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    });
  };

  // 1. #chips-wrapper (pure translate3d, no scale distortion)
  const chipRoot = activePage || doc;
  if (chipRoot && isFn(chipRoot.querySelector)) {
    const chips = chipRoot.querySelector('ytd-feed-filter-chip-bar-renderer #chips-wrapper') ||
      chipRoot.querySelector('#chips-wrapper') ||
      chipRoot.querySelector('ytd-feed-filter-chip-bar-renderer');
    addIfVisible(chips, slideTargets, PO_SIDEBAR_MAX_SLIDES);
  }

  // 2. Channel header & tabs on visible channel pages (pure translate3d, including 2026 Wiz renderers)
  if (doc && isFn(doc.querySelector)) {
    const channelPage = doc.querySelector('ytd-browse[page-subtype="channels"]:not([hidden])');
    if (channelPage && isFn(channelPage.querySelectorAll)) {
      const headers = channelPage.querySelectorAll('#page-header-container, #tabs-container, ytd-page-header-renderer, yt-tab-group-renderer');
      for (let i = 0; i < headers.length; i++) addIfVisible(headers[i], slideTargets, PO_SIDEBAR_MAX_SLIDES);
    }
  }

  // 3. Full-width shelves (ytd-rich-section-renderer) -> pure slide (never scale/squash)
  const cardRoot = grid || activePage;
  if (cardRoot && isFn(cardRoot.querySelectorAll)) {
    const shelves = cardRoot.querySelectorAll('#contents > ytd-rich-section-renderer');
    for (let i = 0; i < shelves.length && slideTargets.length < PO_SIDEBAR_MAX_SLIDES; i++) {
      addIfVisible(shelves[i], slideTargets, PO_SIDEBAR_MAX_SLIDES);
    }
    // 4. Up to 16 strictly-viewport-visible non-nested video cards
    let nodes = cardRoot.querySelectorAll('#contents > ytd-rich-item-renderer');
    if (!nodes || nodes.length === 0) {
      nodes = cardRoot.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer');
    }
    for (let i = 0; i < nodes.length && cardTargets.length < PO_SIDEBAR_MAX_CARDS; i++) {
      addIfVisible(nodes[i], cardTargets, PO_SIDEBAR_MAX_CARDS);
    }
  }

  const pmLeft = pm && isFn(pm.getBoundingClientRect) ? pm.getBoundingClientRect().left : null;
  return { pm, pmLeft, grid, cols: poSidebarReadCols(win, grid), slideTargets, cardTargets };
}

function poSidebarScheduleMicrotask(fn) {
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(fn);
  } else {
    Promise.resolve().then(fn);
  }
}

export function installDeferredSidebarTransition(ctx) {
  if (ctx.__ythoSidebarTransitionInstalled) return { dispose() {} };
  const { win, doc, config, natives } = ctx;
  if (!win || !doc) return { dispose() {} };
  ctx.__ythoSidebarTransitionInstalled = true;

  const raf = natives && isFn(natives.requestAnimationFrame)
    ? (fn) => natives.requestAnimationFrame.call(win, fn)
    : (fn) => win.requestAnimationFrame(fn);
  const cancelRaf = natives && isFn(natives.cancelAnimationFrame)
    ? (id) => natives.cancelAnimationFrame.call(win, id)
    : (id) => win.cancelAnimationFrame(id);
  const setTimer = natives && isFn(natives.setTimeout) ? natives.setTimeout : (fn, ms) => win.setTimeout(fn, ms);
  const clearTimerFn = natives && isFn(natives.clearTimeout) ? natives.clearTimeout : (id) => win.clearTimeout(id);
  const nowMs = () => (win.performance && isFn(win.performance.now) ? win.performance.now() : Date.now());

  let drawerObserver = null;
  let observedDrawer = null;
  let pendingSnap = null;
  let pendingRafId = 0;
  let pendingRafCount = 0;
  let colResizeObserver = null;
  let colResizeTimer = 0;
  let colResizeRafId = 0;
  let flipStartMs = 0;
  let activeGrid = null;
  let activeCols = 0;
  let activeCardEls = [];
  // Map<Element, { anim: Animation, prevOrigin: string | null, touchedOrigin: boolean }>
  const activeAnims = new Map();

  const restoreOrigin = (el, entry) => {
    if (!entry || !entry.touchedOrigin) return;
    try {
      if (el && el.style) el.style.transformOrigin = entry.prevOrigin || '';
    } catch {}
  };

  const cancelActiveAnims = () => {
    if (activeAnims.size === 0) return;
    for (const [el, entry] of activeAnims) {
      try { entry.anim.cancel(); } catch {}
      restoreOrigin(el, entry);
    }
    activeAnims.clear();
  };

  const stopColWatcher = () => {
    if (colResizeRafId) {
      cancelRaf(colResizeRafId);
      colResizeRafId = 0;
    }
    if (colResizeTimer) {
      clearTimerFn(colResizeTimer);
      colResizeTimer = 0;
    }
    if (colResizeObserver) {
      try { colResizeObserver.disconnect(); } catch {}
      colResizeObserver = null;
    }
    activeGrid = null;
    activeCols = 0;
    activeCardEls = [];
  };

  const cancelPendingCheck = () => {
    if (pendingRafId) {
      cancelRaf(pendingRafId);
      pendingRafId = 0;
    }
    pendingRafCount = 0;
  };

  const stopAll = () => {
    cancelPendingCheck();
    stopColWatcher();
    cancelActiveAnims();
    pendingSnap = null;
  };

  const runAnim = (el, fromTransform, toTransform, durationMs, touchedOrigin, prevOrigin) => {
    if (!el || !isFn(el.animate)) return;
    try {
      const anim = el.animate(
        [{ transform: fromTransform }, { transform: toTransform }],
        { duration: durationMs, easing: PO_SIDEBAR_FLIP_EASING, fill: 'none' }
      );
      const entry = { anim, prevOrigin, touchedOrigin };
      activeAnims.set(el, entry);
      const clearRef = () => {
        if (activeAnims.get(el) === entry) {
          activeAnims.delete(el);
          restoreOrigin(el, entry);
        }
      };
      anim.onfinish = clearRef;
      anim.oncancel = clearRef;
    } catch {
      if (touchedOrigin && el.style) el.style.transformOrigin = prevOrigin || '';
    }
  };

  const applyFlip = (slideTargets, cardTargets, durationMs) => {
    // 1. READ PHASE: batch-read all layout rects and existing transformOrigin values before ANY writes
    const slideNew = new Array(slideTargets.length);
    for (let i = 0; i < slideTargets.length; i++) {
      slideNew[i] = slideTargets[i].el.getBoundingClientRect();
    }
    const cardNew = new Array(cardTargets.length);
    const cardPrevOrigins = new Array(cardTargets.length);
    for (let i = 0; i < cardTargets.length; i++) {
      const el = cardTargets[i].el;
      cardNew[i] = el.getBoundingClientRect();
      cardPrevOrigins[i] = el.style ? (el.style.transformOrigin || '') : '';
    }

    // Compute transforms purely from read values
    const animJobs = [];
    for (let i = 0; i < slideTargets.length; i++) {
      const oldR = slideTargets[i].rect;
      const newR = slideNew[i];
      if (!newR || newR.width <= 0 || newR.height <= 0) continue;
      const dx = oldR.left - newR.left;
      const dy = oldR.top - newR.top;
      if (Math.abs(dx) < PO_SIDEBAR_MIN_DELTA_PX && Math.abs(dy) < PO_SIDEBAR_MIN_DELTA_PX) continue;
      animJobs.push({
        el: slideTargets[i].el,
        fromTransform: dy === 0 ? `translate3d(${dx}px, 0, 0)` : `translate3d(${dx}px, ${dy}px, 0)`,
        toTransform: 'translate3d(0, 0, 0)',
        setOrigin: false,
        prevOrigin: null,
      });
    }

    for (let i = 0; i < cardTargets.length; i++) {
      const oldR = cardTargets[i].rect;
      const newR = cardNew[i];
      if (!newR || newR.width <= 0 || newR.height <= 0) continue;
      const dx = oldR.left - newR.left;
      const dy = oldR.top - newR.top;
      const sx = oldR.width / newR.width;
      const sy = oldR.height / newR.height;
      const moved = Math.abs(dx) >= PO_SIDEBAR_MIN_DELTA_PX || Math.abs(dy) >= PO_SIDEBAR_MIN_DELTA_PX;
      const scaled = Math.abs(sx - 1) >= PO_SIDEBAR_MIN_SCALE_DELTA || Math.abs(sy - 1) >= PO_SIDEBAR_MIN_SCALE_DELTA;
      if (!moved && !scaled) continue;

      animJobs.push({
        el: cardTargets[i].el,
        fromTransform: scaled && sx > 0 && sy > 0
          ? `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sx})`
          : `translate3d(${dx}px, ${dy}px, 0)`,
        toTransform: scaled && sx > 0 && sy > 0
          ? 'translate3d(0, 0, 0) scale(1, 1)'
          : 'translate3d(0, 0, 0)',
        setOrigin: scaled,
        prevOrigin: scaled ? cardPrevOrigins[i] : null,
      });
    }

    // 2. WRITE PHASE: batch transformOrigin updates together before starting WAAPI animations
    for (let i = 0; i < animJobs.length; i++) {
      const job = animJobs[i];
      if (job.setOrigin && job.el?.style) {
        try { job.el.style.transformOrigin = 'top left'; } catch {}
      }
    }
    for (let i = 0; i < animJobs.length; i++) {
      const job = animJobs[i];
      runAnim(job.el, job.fromTransform, job.toTransform, durationMs, job.setOrigin && Boolean(job.el?.style), job.prevOrigin);
    }
    return animJobs.length;
  };

  const attachColWatcher = (grid, initialCols, cardTargets, initialGridWidth) => {
    stopColWatcher();
    if (!grid || !win.ResizeObserver || cardTargets.length === 0) return;
    if (Date.now() < (ctx.fsTransitionUntil || 0)) return;
    activeGrid = grid;
    activeCols = initialCols;
    activeCardEls = cardTargets.map((t) => t.el);
    let lastGridWidth = initialGridWidth || 0;
    try {
      const flushColResize = () => {
        colResizeRafId = 0;
        if (!activeGrid || !config.enabled || poSidebarReducedMotion(win) || Date.now() < (ctx.fsTransitionUntil || 0)) {
          stopColWatcher();
          return;
        }
        const curWidth = activeGrid.clientWidth || 0;
        if (lastGridWidth > 0 && curWidth > 0 && curWidth === lastGridWidth) return;
        lastGridWidth = curWidth;
        const nextCols = poSidebarReadCols(win, activeGrid);
        if (!nextCols || nextCols === activeCols) return;
        activeCols = nextCols;
        // Read live visual rects FIRST (no rich-item DOM scan), then cancel old animations, then re-invert
        const liveCards = [];
        for (let i = 0; i < activeCardEls.length; i++) {
          const el = activeCardEls[i];
          if (!el || el.isConnected === false || !isFn(el.getBoundingClientRect)) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          liveCards.push({ el, rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
        }
        cancelActiveAnims();
        const elapsed = Math.max(0, nowMs() - flipStartMs);
        const remaining = Math.max(80, Math.round(PO_SIDEBAR_FLIP_MS - elapsed));
        applyFlip([], liveCards, remaining);
      };
      colResizeObserver = new win.ResizeObserver(() => {
        if (!colResizeRafId) colResizeRafId = raf(flushColResize);
      });
      colResizeObserver.observe(grid);
      colResizeTimer = setTimer(() => {
        colResizeTimer = 0;
        stopColWatcher();
      }, PO_SIDEBAR_FLIP_MS);
    } catch {
      stopColWatcher();
    }
  };

  const tryInvertOnce = (snap, isFinalAttempt) => {
    if (!snap || !config.enabled || poSidebarReducedMotion(win)) {
      pendingSnap = null;
      return true;
    }
    let flipped = false;
    if (snap.pm && snap.pmLeft !== null && isFn(snap.pm.getBoundingClientRect)) {
      const curPmLeft = snap.pm.getBoundingClientRect().left;
      if (Math.abs(curPmLeft - snap.pmLeft) >= PO_SIDEBAR_MIN_DELTA_PX) flipped = true;
    } else {
      // No ytd-page-manager in DOM (e.g. minimal test): check if cols changed or any target moved
      const curCols = poSidebarReadCols(win, snap.grid);
      if (curCols && snap.cols && curCols !== snap.cols) {
        flipped = true;
      } else {
        const probe = snap.cardTargets[0] || snap.slideTargets[0];
        if (probe && isFn(probe.el.getBoundingClientRect)) {
          const r = probe.el.getBoundingClientRect();
          if (
            Math.abs(r.left - probe.rect.left) >= PO_SIDEBAR_MIN_DELTA_PX ||
            Math.abs(r.top - probe.rect.top) >= PO_SIDEBAR_MIN_DELTA_PX ||
            Math.abs(r.width - probe.rect.width) >= PO_SIDEBAR_MIN_DELTA_PX
          ) {
            flipped = true;
          }
        }
      }
    }
    if (!flipped && !isFinalAttempt) return false;

    pendingSnap = null;
    if (!flipped) return true;

    // Read current column count and grid width BEFORE applyFlip() writes transformOrigin /
    // WAAPI animations to avoid a forced synchronous style recalc + layout across dirty cards.
    const curCols = poSidebarReadCols(win, snap.grid);
    const curGridWidth = snap.grid ? (snap.grid.clientWidth || 0) : 0;
    flipStartMs = nowMs();
    applyFlip(snap.slideTargets, snap.cardTargets, PO_SIDEBAR_FLIP_MS);
    attachColWatcher(snap.grid, curCols || snap.cols, snap.cardTargets, curGridWidth);
    return true;
  };

  const scheduleInvert = () => {
    cancelPendingCheck();
    const snap = pendingSnap;
    if (!snap) return;
    if (nowMs() - snap.ts > PO_SIDEBAR_SNAP_MAX_AGE_MS) {
      pendingSnap = null;
      return;
    }
    poSidebarScheduleMicrotask(() => {
      if (pendingSnap !== snap) return;
      if (tryInvertOnce(snap, false)) return;
      const step = () => {
        pendingRafId = 0;
        if (pendingSnap !== snap) return;
        pendingRafCount++;
        const isFinal = pendingRafCount >= PO_SIDEBAR_MAX_WAIT_RAFS;
        if (tryInvertOnce(snap, isFinal) || isFinal) return;
        pendingRafId = raf(step);
      };
      pendingRafId = raf(step);
    });
  };

  const takeSnapshot = () => {
    if (!config.enabled || poSidebarReducedMotion(win)) return;
    cancelPendingCheck();
    stopColWatcher();
    // 1. Capture live visual rects BEFORE cancelling any active mid-flight animations
    const collected = poSidebarCollectTargets(doc, win);
    // 2. Cancel active animations cleanly so mid-flight reversals start from exact visual position
    cancelActiveAnims();
    if (collected.slideTargets.length === 0 && collected.cardTargets.length === 0) {
      pendingSnap = null;
      return;
    }
    pendingSnap = { ...collected, ts: nowMs() };
  };

  const ensureDrawerObserver = () => {
    if (!win.MutationObserver || !isFn(doc.querySelector)) return;
    if (observedDrawer && observedDrawer.isConnected === false) {
      if (drawerObserver) {
        try { drawerObserver.disconnect(); } catch {}
        drawerObserver = null;
      }
      observedDrawer = null;
    }
    const drawer = doc.querySelector('tp-yt-app-drawer.ytd-app[persistent]');
    if (!drawer || drawer === observedDrawer) return;
    if (drawerObserver) {
      try { drawerObserver.disconnect(); } catch {}
    }
    observedDrawer = drawer;
    drawerObserver = new win.MutationObserver(() => {
      if (!config.enabled) return;
      const val = drawer.getAttribute('mini-guide-transition');
      if (val === 'expand' || val === 'collapse') {
        if (isFn(ctx.notifySidebarTransition)) ctx.notifySidebarTransition(600);
        scheduleInvert();
      }
    });
    drawerObserver.observe(drawer, { attributes: true, attributeFilter: ['mini-guide-transition'] });
  };

  const onGuideClick = (ev) => {
    const t = ev && ev.target;
    if (!t || !isFn(t.closest) || !t.closest('#guide-button')) return;
    if (isFn(ctx.notifySidebarTransition)) ctx.notifySidebarTransition(600);
    ensureDrawerObserver();
    takeSnapshot();
  };

  const onVisibilityChange = () => {
    if (doc.visibilityState === 'hidden') stopAll();
  };

  if (isFn(win.addEventListener)) {
    win.addEventListener('click', onGuideClick, { capture: true, passive: true });
  }
  if (isFn(doc.addEventListener)) {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }
  const offNavStart = onSharedEvent(win, 'yt-navigate-start', stopAll);
  const offPageHide = onSharedEvent(win, 'pagehide', stopAll);

  if (doc.readyState === 'interactive' || doc.readyState === 'complete') {
    ensureDrawerObserver();
  } else if (isFn(ctx.onDomReady)) {
    ctx.onDomReady(ensureDrawerObserver);
  }

  return {
    dispose() {
      stopAll();
      offNavStart?.();
      offPageHide?.();
      if (drawerObserver) {
        try { drawerObserver.disconnect(); } catch {}
        drawerObserver = null;
      }
      observedDrawer = null;
      if (isFn(win.removeEventListener)) {
        win.removeEventListener('click', onGuideClick, true);
      }
      if (isFn(doc.removeEventListener)) {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
      ctx.__ythoSidebarTransitionInstalled = false;
    },
  };
}
