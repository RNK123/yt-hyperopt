import { isFn, onSharedEvent } from '../dom-helpers.js';

const PO_SIDEBAR_FLIP_MS = 180;
const PO_SIDEBAR_FLIP_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const PO_SIDEBAR_MAX_CARDS = 24;
const PO_SIDEBAR_GRACE_MS = 80;
const PO_SIDEBAR_MAX_WATCH_MS = 420;
const PO_SIDEBAR_VIEWPORT_PAD = 120;
const PO_SIDEBAR_SHIFT_X = 120;
const PO_SIDEBAR_SHIFT_Y = 48;
const PO_SIDEBAR_MIN_DELTA = 4;

function poSidebarReducedMotion(win) {
  try {
    return Boolean(isFn(win?.matchMedia) && win.matchMedia('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return false;
  }
}

function poSidebarFindActiveGrid(doc) {
  if (!isFn(doc?.querySelector)) return null;
  const browse = doc.querySelector('ytd-browse:not([hidden])');
  if (browse && isFn(browse.querySelector)) {
    const grid = browse.querySelector('ytd-rich-grid-renderer');
    if (grid) return grid;
  }
  return doc.querySelector('ytd-rich-grid-renderer');
}

function poSidebarReadCols(win, grid) {
  if (!grid) return '';
  try {
    const inlineVal = grid.style?.getPropertyValue?.('--ytd-rich-grid-items-per-row')?.trim();
    if (inlineVal) return inlineVal;
    if (isFn(win?.getComputedStyle)) {
      return win.getComputedStyle(grid).getPropertyValue('--ytd-rich-grid-items-per-row').trim();
    }
  } catch {}
  return '';
}

export function installDeferredSidebarTransition(ctx) {
  if (!ctx || ctx.__ythoSidebarTransitionInstalled) return null;
  const { win, doc, config, natives } = ctx;
  if (!win || !doc) return null;
  ctx.__ythoSidebarTransitionInstalled = true;

  const raf = isFn(natives?.requestAnimationFrame)
    ? (fn) => natives.requestAnimationFrame(fn)
    : (isFn(win.requestAnimationFrame) ? (fn) => win.requestAnimationFrame(fn) : null);
  const cancelRaf = isFn(natives?.cancelAnimationFrame)
    ? (id) => natives.cancelAnimationFrame(id)
    : (isFn(win.cancelAnimationFrame) ? (id) => win.cancelAnimationFrame(id) : null);
  const setTimer = isFn(natives?.setTimeout) ? (fn, ms) => natives.setTimeout(fn, ms) : (isFn(win.setTimeout) ? (fn, ms) => win.setTimeout(fn, ms) : null);
  const clearTimerFn = isFn(natives?.clearTimeout) ? (id) => natives.clearTimeout(id) : (isFn(win.clearTimeout) ? (id) => win.clearTimeout(id) : null);
  const nowMs = () => (isFn(win.performance?.now) ? win.performance.now() : Date.now());

  let drawerEl = null;
  let drawerObserver = null;
  let rafId = null;
  let graceTimer = null;
  let watchStartTime = 0;
  let activeGrid = null;
  let trackedCards = [];
  let prevVisuals = new Map();
  let prevLayouts = new Map();
  let lastCols = '';
  const activeAnims = new Map();

  const cancelActiveAnims = () => {
    if (activeAnims.size === 0) return;
    for (const anim of activeAnims.values()) {
      try { anim.cancel(); } catch {}
    }
    activeAnims.clear();
  };

  const stopWatchLoop = (cancelAnims = false) => {
    if (rafId !== null && cancelRaf) {
      try { cancelRaf(rafId); } catch {}
      rafId = null;
    }
    if (graceTimer !== null && clearTimerFn) {
      try { clearTimerFn(graceTimer); } catch {}
      graceTimer = null;
    }
    if (cancelAnims) cancelActiveAnims();
    watchStartTime = 0;
    activeGrid = null;
    trackedCards = [];
    prevVisuals.clear();
    prevLayouts.clear();
    lastCols = '';
  };

  const snapshotVisibleCards = () => {
    const grid = poSidebarFindActiveGrid(doc);
    if (!grid || !isFn(grid.querySelectorAll)) return false;
    const nodes = grid.querySelectorAll('ytd-rich-item-renderer');
    if (!nodes || nodes.length === 0) return false;
    const viewH = win.innerHeight || 900;
    const cards = [];
    const vis = new Map();
    const lay = new Map();
    for (let i = 0; i < nodes.length && cards.length < PO_SIDEBAR_MAX_CARDS; i++) {
      const card = nodes[i];
      if (!card || !isFn(card.getBoundingClientRect)) continue;
      const rect = card.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.bottom <= -PO_SIDEBAR_VIEWPORT_PAD || rect.top >= viewH + PO_SIDEBAR_VIEWPORT_PAD) continue;
      cards.push(card);
      vis.set(card, { left: rect.left, top: rect.top });
      lay.set(card, { offsetLeft: card.offsetLeft || 0, offsetTop: card.offsetTop || 0 });
    }
    if (cards.length === 0) return false;
    activeGrid = grid;
    trackedCards = cards;
    prevVisuals = vis;
    prevLayouts = lay;
    lastCols = poSidebarReadCols(win, grid);
    return true;
  };

  const tick = () => {
    rafId = null;
    if (!config?.enabled || poSidebarReducedMotion(win)) {
      stopWatchLoop(true);
      return;
    }
    const elapsed = nowMs() - watchStartTime;
    if (elapsed > PO_SIDEBAR_MAX_WATCH_MS || trackedCards.length === 0) {
      stopWatchLoop(false);
      return;
    }

    // 1. Detect discrete layout rearrangement (column flip or row jump), unaffected by our WAAPI transforms
    const curCols = poSidebarReadCols(win, activeGrid);
    let discreteJump = curCols !== lastCols;
    if (!discreteJump) {
      for (let i = 0; i < trackedCards.length; i++) {
        const card = trackedCards[i];
        const prevLay = prevLayouts.get(card);
        if (!prevLay) continue;
        const ox = Math.abs((card.offsetLeft || 0) - prevLay.offsetLeft);
        const oy = Math.abs((card.offsetTop || 0) - prevLay.offsetTop);
        if (ox >= PO_SIDEBAR_SHIFT_X || oy >= PO_SIDEBAR_SHIFT_Y) {
          discreteJump = true;
          break;
        }
      }
    }

    if (discreteJump) {
      // Cancel prior FLIP transforms before measuring destination layout rects so reversals stay exact
      cancelActiveAnims();
      const dests = new Array(trackedCards.length);
      for (let i = 0; i < trackedCards.length; i++) {
        const card = trackedCards[i];
        const rect = card.getBoundingClientRect();
        dests[i] = {
          left: rect.left,
          top: rect.top,
          offsetLeft: card.offsetLeft || 0,
          offsetTop: card.offsetTop || 0,
        };
      }
      for (let i = 0; i < trackedCards.length; i++) {
        const card = trackedCards[i];
        const prev = prevVisuals.get(card);
        const dest = dests[i];
        if (!prev || !dest) continue;
        const dx = prev.left - dest.left;
        const dy = prev.top - dest.top;
        if ((Math.abs(dx) >= PO_SIDEBAR_MIN_DELTA || Math.abs(dy) >= PO_SIDEBAR_MIN_DELTA) && isFn(card.animate)) {
          try {
            const anim = card.animate(
              [
                { transform: `translate3d(${dx}px, ${dy}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: PO_SIDEBAR_FLIP_MS, easing: PO_SIDEBAR_FLIP_EASING }
            );
            if (anim) {
              activeAnims.set(card, anim);
              const clearRef = () => {
                if (activeAnims.get(card) === anim) activeAnims.delete(card);
              };
              anim.onfinish = clearRef;
              anim.oncancel = clearRef;
            }
          } catch {}
        }
        prevVisuals.set(card, { left: dest.left, top: dest.top });
        prevLayouts.set(card, { offsetLeft: dest.offsetLeft, offsetTop: dest.offsetTop });
      }
      lastCols = curCols;
    } else {
      // Batch-read visual rects & per-frame layout offsets so smooth margin-left widening never false-triggers FLIP
      for (let i = 0; i < trackedCards.length; i++) {
        const card = trackedCards[i];
        const rect = card.getBoundingClientRect();
        prevVisuals.set(card, { left: rect.left, top: rect.top });
        prevLayouts.set(card, { offsetLeft: card.offsetLeft || 0, offsetTop: card.offsetTop || 0 });
      }
    }

    if (raf) {
      rafId = raf(tick);
    }
  };

  const startOrExtendWatch = () => {
    if (!config?.enabled || poSidebarReducedMotion(win) || !raf) return;
    if (graceTimer !== null && clearTimerFn) {
      try { clearTimerFn(graceTimer); } catch {}
      graceTimer = null;
    }
    watchStartTime = nowMs();
    if (trackedCards.length === 0) {
      if (!snapshotVisibleCards()) return;
    }
    if (rafId === null) {
      rafId = raf(tick);
    }
  };

  const scheduleStopWatch = () => {
    if (rafId === null || graceTimer !== null) return;
    if (setTimer) {
      graceTimer = setTimer(() => {
        graceTimer = null;
        stopWatchLoop(false);
      }, PO_SIDEBAR_GRACE_MS);
    } else {
      stopWatchLoop(false);
    }
  };

  const ensureDrawerObserver = () => {
    if (!isFn(win.MutationObserver) || !isFn(doc.querySelector)) return;
    const curDrawer = doc.querySelector('tp-yt-app-drawer.ytd-app[persistent]');
    if (!curDrawer || (drawerEl === curDrawer && drawerObserver)) return;
    if (drawerObserver) {
      try { drawerObserver.disconnect(); } catch {}
      drawerObserver = null;
    }
    drawerEl = curDrawer;
    drawerObserver = new win.MutationObserver(() => {
      if (!drawerEl) return;
      if (drawerEl.hasAttribute?.('mini-guide-transition')) {
        ctx.notifySidebarTransition?.(600);
        startOrExtendWatch();
      } else {
        scheduleStopWatch();
      }
    });
    drawerObserver.observe(drawerEl, { attributes: true, attributeFilter: ['mini-guide-transition'] });
  };

  const onGuideInteraction = (ev) => {
    const target = ev?.target;
    if (!target || !isFn(target.closest) || !target.closest('#guide-button')) return;
    ctx.notifySidebarTransition?.(600);
    ensureDrawerObserver();
    startOrExtendWatch();
  };

  const onStopAll = () => stopWatchLoop(true);
  const onVisibilityChange = () => {
    if (doc.visibilityState === 'hidden') stopWatchLoop(true);
  };

  const captureOpts = { capture: true, passive: true };
  if (isFn(win.addEventListener)) {
    win.addEventListener('pointerdown', onGuideInteraction, captureOpts);
    win.addEventListener('click', onGuideInteraction, captureOpts);
  }
  if (isFn(doc.addEventListener)) {
    doc.addEventListener('visibilitychange', onVisibilityChange, { passive: true });
  }
  onSharedEvent(win, 'yt-navigate-start', onStopAll, { passive: true });
  onSharedEvent(win, 'pagehide', onStopAll, { passive: true });

  if (doc.readyState === 'interactive' || doc.readyState === 'complete') {
    ensureDrawerObserver();
  } else if (isFn(ctx.onDomReady)) {
    ctx.onDomReady(ensureDrawerObserver);
  }

  return {
    dispose() {
      stopWatchLoop(true);
      if (drawerObserver) {
        try { drawerObserver.disconnect(); } catch {}
        drawerObserver = null;
      }
      drawerEl = null;
      if (isFn(win.removeEventListener)) {
        try { win.removeEventListener('pointerdown', onGuideInteraction, true); } catch {}
        try { win.removeEventListener('click', onGuideInteraction, true); } catch {}
      }
      if (isFn(doc.removeEventListener)) {
        try { doc.removeEventListener('visibilitychange', onVisibilityChange); } catch {}
      }
      ctx.__ythoSidebarTransitionInstalled = false;
    },
  };
}
