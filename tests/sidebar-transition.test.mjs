import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installDeferredSidebarTransition } from '../src/core/polymer-optimizer/sidebar-transition.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';

function makeSidebarEnv({ reducedMotion = false, enabled = true, cols = '3' } = {}) {
  const winListeners = new Map();
  const docListeners = new Map();
  const sharedListeners = new Map();
  let now = 1000;
  let rafSeq = 0;
  const rafQueue = new Map();
  let timerSeq = 0;
  const timerQueue = new Map();
  let mutationCb = null;
  let observerDisconnected = false;
  let resizeObserverCb = null;
  let resizeObserverDisconnected = false;
  let resizeObserverDisconnects = 0;

  class MockMutationObserver {
    constructor(cb) { mutationCb = cb; }
    observe() {}
    disconnect() { observerDisconnected = true; }
  }

  class MockResizeObserver {
    constructor(cb) { resizeObserverCb = cb; }
    observe() {}
    disconnect() {
      resizeObserverDisconnected = true;
      resizeObserverDisconnects++;
    }
  }

  let currentCols = cols;
  const makeCard = (left, top, width = 300, height = 200) => {
    const state = { left, top, width, height };
    const anims = [];
    let elStyle = { transformOrigin: 'center center' };
    return {
      _state: state,
      _anims: anims,
      style: elStyle,
      getBoundingClientRect() {
        return {
          left: state.left,
          top: state.top,
          right: state.left + state.width,
          bottom: state.top + state.height,
          width: state.width,
          height: state.height,
        };
      },
      animate(keyframes, options) {
        const anim = {
          keyframes,
          options,
          cancelled: false,
          finished: false,
          onfinish: null,
          oncancel: null,
          cancel() {
            if (this.cancelled || this.finished) return;
            this.cancelled = true;
            this.oncancel?.();
          },
          finish() {
            if (this.cancelled || this.finished) return;
            this.finished = true;
            this.onfinish?.();
          },
        };
        anims.push(anim);
        return anim;
      },
    };
  };

  const cards = [
    makeCard(240, 100),
    makeCard(560, 100),
    makeCard(880, 100),
    makeCard(240, 320),
  ];

  const chips = makeCard(240, 60, 1000, 36);
  chips.style = { transformOrigin: '50% 50%' };

  const grid = {
    style: { getPropertyValue: (p) => (p === '--ytd-rich-grid-items-per-row' ? currentCols : '') },
    querySelectorAll: (sel) => (
      sel.startsWith('#contents > ytd-rich-item-renderer') ? cards : []
    ),
  };
  const activePage = {
    querySelector: (sel) => {
      if (sel === 'ytd-feed-filter-chip-bar-renderer #chips-wrapper') return chips;
      if (sel === '#chips-wrapper') return chips;
      if (sel === 'ytd-feed-filter-chip-bar-renderer') return chips;
      if (sel === 'ytd-rich-grid-renderer') return grid;
      return null;
    },
  };
  const browse = {
    querySelector: (sel) => (sel === 'ytd-rich-grid-renderer' ? grid : null),
  };
  const drawerAttrs = new Map();
  const drawer = {
    getAttribute: (name) => (drawerAttrs.has(name) ? drawerAttrs.get(name) : null),
    hasAttribute: (name) => drawerAttrs.has(name),
    setTransition(val) {
      if (val) drawerAttrs.set('mini-guide-transition', val);
      else drawerAttrs.delete('mini-guide-transition');
      mutationCb?.([{ type: 'attributes', attributeName: 'mini-guide-transition' }]);
    },
  };

  let pmLeft = 240;
  const pageManager = {
    getBoundingClientRect: () => ({ left: pmLeft, top: 0, width: 1200, height: 900 }),
  };

  const win = {
    innerHeight: 1080,
    innerWidth: 1440,
    performance: { now: () => now },
    MutationObserver: MockMutationObserver,
    ResizeObserver: MockResizeObserver,
    matchMedia: () => ({ matches: reducedMotion }),
    getComputedStyle: () => ({ getPropertyValue: (p) => (p === '--ytd-rich-grid-items-per-row' ? currentCols : '') }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    emit(type, ev = { type }) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
  };

  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    querySelector(sel) {
      if (sel === 'ytd-page-manager') return pageManager;
      if (sel === 'ytd-page-manager > ytd-browse:not([hidden])') return activePage;
      if (sel === 'ytd-page-manager > ytd-search:not([hidden])') return null;
      if (sel === 'ytd-page-manager > :not([hidden])') return activePage;
      if (sel === 'ytd-browse:not([hidden])') return activePage;
      if (sel === 'ytd-rich-grid-renderer') return grid;
      if (sel === 'tp-yt-app-drawer.ytd-app[persistent]') return drawer;
      return null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    emit(type, ev = { type }) {
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    },
  };

  const natives = {
    requestAnimationFrame(fn) { const id = ++rafSeq; rafQueue.set(id, fn); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    setTimeout(fn, ms) { const id = ++timerSeq; timerQueue.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timerQueue.delete(id); },
  };

  const notified = [];
  const ctx = {
    win, doc, natives,
    config: { ...DEFAULT_CONFIG, enabled },
    notifySidebarTransition: (ms) => notified.push(ms),
    emitShared(type, ev = { type }) {
      for (const fn of [...(sharedListeners.get(type) || [])]) fn(ev);
    },
  };

  const stepRaf = (dt = 16) => {
    now += dt;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of entries) fn(now);
  };
  const flushTimers = () => {
    const entries = [...timerQueue.entries()];
    timerQueue.clear();
    for (const [, { fn }] of entries) fn();
  };
  const clickGuide = () => {
    win.emit('click', { type: 'click', target: { closest: (s) => (s === '#guide-button' ? {} : null) } });
  };

  return {
    ctx, win, doc, drawer, cards, chips, grid, notified, rafQueue, timerQueue,
    activePage, pageManager,
    setCols: (v) => { currentCols = v; },
    setPmLeft: (v) => { pmLeft = v; },
    getResizeObserverCb: () => resizeObserverCb,
    emitResizeObserver: () => resizeObserverCb?.([]),
    resizeObserverDisconnects: () => resizeObserverDisconnects,
    isResizeObserverDisconnected: () => resizeObserverDisconnected,
    stepRaf, flushTimers, clickGuide,
    isObserverDisconnected: () => observerDisconnected,
    onShared(type, fn) {
      if (!sharedListeners.has(type)) sharedListeners.set(type, new Set());
      sharedListeners.get(type).add(fn);
    },
  };
}

test('sidebar-transition: same-column capture click FLIPs before first paint with one-shot GPU transforms', async () => {
  const env = makeSidebarEnv({ cols: '3' });
  const handle = installDeferredSidebarTransition(env.ctx);

  env.clickGuide();
  env.drawer.setTransition('collapse');

  assert.deepEqual(env.notified, [600, 600]);
  assert.equal(env.rafQueue.size, 0, 'Microtask FLIP must run before any rAF is queued');

  // Layout settles in the same discrete sidebar transition before the first paint.
  env.setPmLeft(120);
  env.chips._state.left = 120;
  env.cards[0]._state.left = 120;
  env.cards[0]._state.width = 360;
  env.cards[0]._state.height = 240;
  env.cards[1]._state.left = 440;
  env.cards[2]._state.left = 760;
  env.cards[3]._state.left = 120;

  await Promise.resolve();

  assert.equal(env.rafQueue.size, 0, 'One-shot capture must not queue rAFs');

  const chipAnim = env.chips._anims[0];
  assert.ok(chipAnim, '#chips-wrapper should animate');
  assert.deepEqual(chipAnim.keyframes, [
    { transform: 'translate3d(120px, 0, 0)' },
    { transform: 'translate3d(0, 0, 0)' },
  ]);
  assert.equal(chipAnim.options.duration, 240);
  assert.equal(chipAnim.options.easing, 'cubic-bezier(0.4, 0, 0.2, 1)');
  assert.equal(env.chips.style.transformOrigin, '50% 50%', 'Pure slide must not touch transformOrigin');

  const card = env.cards[0];
  const cardAnim = card._anims[0];
  assert.ok(cardAnim, 'Card should animate');
  assert.deepEqual(cardAnim.keyframes, [
    { transform: `translate3d(120px, 0px, 0) scale(${300 / 360}, ${200 / 240})` },
    { transform: 'translate3d(0, 0, 0) scale(1, 1)' },
  ]);
  assert.match(cardAnim.keyframes[0].transform, /translate3d\(/);
  assert.match(cardAnim.keyframes[0].transform, /scale\(/);
  assert.equal(cardAnim.options.duration, 240);
  assert.equal(cardAnim.options.easing, 'cubic-bezier(0.4, 0, 0.2, 1)');
  assert.equal(card.style.transformOrigin, 'top left');

  cardAnim.finish();
  assert.equal(card.style.transformOrigin, 'center center', 'transformOrigin restored on finish');

  handle.dispose();
  assert.equal(env.isObserverDisconnected(), true, 'dispose must disconnect MutationObserver');
});

test('sidebar-transition: discrete 3->4 column jump cancels initial FLIP, re-inverts from live rect, and disconnects ResizeObserver after 240ms', async () => {
  const env = makeSidebarEnv({ cols: '3' });
  const handle = installDeferredSidebarTransition(env.ctx);

  env.clickGuide();
  env.drawer.setTransition('collapse');

  env.setPmLeft(120);
  env.cards[3]._state.left = 120;
  await Promise.resolve();

  const initialAnim = env.cards[3]._anims[0];
  assert.ok(initialAnim);
  assert.equal(initialAnim.cancelled, false);

  env.setCols('4');
  env.setPmLeft(0);
  // While initialAnim is still active, getBoundingClientRect() returns the visual mid-flight rect;
  // once cancel() runs, getBoundingClientRect() returns the new 4-column layout rect.
  const origCancel = initialAnim.cancel;
  initialAnim.cancel = () => {
    origCancel.call(initialAnim);
    env.cards[3]._state.left = 960;
    env.cards[3]._state.top = 100;
  };

  env.emitResizeObserver();

  assert.equal(initialAnim.cancelled, true, 'Initial card animation must be cancelled');
  assert.ok(env.getResizeObserverCb(), 'Temporary ResizeObserver follow-up should be attached');
  assert.equal(env.isResizeObserverDisconnected(), false);

  // The re-inversion snapshots the live visual rect of the previously animating card BEFORE cancelling.
  // At cancel time its rect is (120, 320, 300x200), while the settled 4-column rect is (960, 100, 300x200).
  const reinverted = env.cards[3]._anims[1];
  assert.ok(reinverted, 'Card should be re-inverted from live visual rect');
  assert.deepEqual(reinverted.keyframes, [
    { transform: 'translate3d(-840px, 220px, 0)' },
    { transform: 'translate3d(0, 0, 0)' },
  ]);
  assert.equal(reinverted.options.easing, 'cubic-bezier(0.4, 0, 0.2, 1)');

  const timer = [...env.timerQueue.values()][0];
  assert.equal(timer.ms, 240);
  env.flushTimers();

  assert.equal(env.isResizeObserverDisconnected(), true, 'ResizeObserver must disconnect after 240ms timer');
  assert.equal(env.resizeObserverDisconnects(), 1);

  handle.dispose();
});

test('sidebar-transition: mid-flight reversal snapshots live visual rect before cancelling active anim', async () => {
  const env = makeSidebarEnv({ cols: '3' });
  const handle = installDeferredSidebarTransition(env.ctx);

  env.clickGuide();
  env.drawer.setTransition('collapse');
  env.setPmLeft(0);
  env.cards[3]._state.left = 0;
  await Promise.resolve();

  // Trigger a first FLIP to a 4-column layout.
  const initAnim = env.cards[3]._anims[0];
  const origInitCancel = initAnim.cancel;
  initAnim.cancel = () => {
    origInitCancel.call(initAnim);
    env.cards[3]._state.left = 960;
    env.cards[3]._state.top = 100;
  };
  env.setCols('4');
  env.emitResizeObserver();

  const firstAnim = env.cards[3]._anims[1];
  assert.ok(firstAnim);

  // Mid-flight visual position while the first FLIP is still active.
  env.cards[3]._state.left = 600;
  env.cards[3]._state.top = 210;
  env.cards[3].style.transformOrigin = 'top left';

  // Second capture-phase click + drawer transition while the first FLIP is running.
  env.clickGuide();
  env.drawer.setTransition('expand');
  assert.equal(firstAnim.cancelled, true, 'Second capture click must cancel prior FLIP');

  env.setPmLeft(240);
  env.setCols('3');
  env.cards[3]._state.left = 240;
  env.cards[3]._state.top = 320;

  await Promise.resolve();

  const reversalAnim = env.cards[3]._anims[2];
  assert.ok(reversalAnim, 'Reversal animation should start');
  assert.deepEqual(reversalAnim.keyframes[0], { transform: 'translate3d(360px, -110px, 0)' });
  assert.equal(reversalAnim.options.duration, 240);
  assert.equal(reversalAnim.options.easing, 'cubic-bezier(0.4, 0, 0.2, 1)');
  handle.dispose();
});

test('sidebar-transition: reads grid.clientWidth before applyFlip writes transformOrigin/animate', async () => {
  const env = makeSidebarEnv({ cols: '3' });
  const order = [];
  Object.defineProperty(env.grid, 'clientWidth', { get() { order.push('r:w'); return 1200; }, configurable: true });
  let orig = '';
  Object.defineProperty(env.cards[0].style, 'transformOrigin', { get() { return orig; }, set(v) { order.push('w:o'); orig = v; }, configurable: true });
  const origAnim = env.cards[0].animate;
  env.cards[0].animate = function (...a) { order.push('w:a'); return origAnim.apply(this, a); };
  const handle = installDeferredSidebarTransition(env.ctx);
  env.clickGuide();
  env.drawer.setTransition('collapse');
  env.setPmLeft(120);
  Object.assign(env.cards[0]._state, { left: 120, width: 360, height: 240 });
  await Promise.resolve();
  assert.ok(order.indexOf('r:w') !== -1 && order.indexOf('r:w') < order.findIndex((x) => x.startsWith('w:')), order.join(','));
  handle.dispose();
});

test('sidebar-transition: respects reduced motion and disabled config, and cleans up on yt-navigate-start', async () => {
  const reduced = makeSidebarEnv({ reducedMotion: true });
  const h1 = installDeferredSidebarTransition(reduced.ctx);
  reduced.clickGuide();
  reduced.drawer.setTransition('collapse');
  reduced.setPmLeft(120);
  await Promise.resolve();
  assert.equal(reduced.cards[0]._anims.length, 0);
  h1.dispose();

  const disabled = makeSidebarEnv({ enabled: false });
  const h2 = installDeferredSidebarTransition(disabled.ctx);
  disabled.clickGuide();
  disabled.drawer.setTransition('collapse');
  disabled.setPmLeft(120);
  await Promise.resolve();
  assert.equal(disabled.cards[0]._anims.length, 0);
  h2.dispose();

  const nav = makeSidebarEnv({ cols: '3' });
  const h3 = installDeferredSidebarTransition(nav.ctx);
  nav.clickGuide();
  nav.drawer.setTransition('collapse');
  nav.setPmLeft(120);
  nav.cards[0]._state.left = 120;
  nav.cards[0]._state.width = 360;
  await Promise.resolve();
  assert.equal(nav.cards[0]._anims.length, 1);
  assert.equal(nav.cards[0].style.transformOrigin, 'top left');

  nav.win.emit('yt-navigate-start');
  assert.equal(nav.cards[0]._anims[0].cancelled, true, 'SPA navigation must cancel active FLIP animations');
  assert.equal(nav.cards[0].style.transformOrigin, 'center center', 'SPA navigation must restore transformOrigin');
  assert.equal(nav.rafQueue.size, 0);
  assert.equal(nav.timerQueue.size, 0);
  assert.equal(nav.isResizeObserverDisconnected(), true);

  h3.dispose();
});

test('dom-write-dedup: sidebar transition bypasses RO dampening, accumulates targetless fallback, and guards clock skew', () => {
  let activeDrawer = null;
  const docListeners = new Map();
  const winListeners = new Map();
  let roCb = null;
  let timerCb = null;
  let fsEl = null;

  const origNow = Date.now;
  let fakeNow = 10_000;
  Date.now = () => fakeNow;

  try {
    const win = {
      addEventListener(t, fn) {
        if (!winListeners.has(t)) winListeners.set(t, []);
        winListeners.get(t).push(fn);
      },
      ResizeObserver: class MockRO {
        constructor(cb) { roCb = cb; }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    };
    const doc = {
      get fullscreenElement() { return fsEl; },
      querySelector: (sel) => (sel === 'tp-yt-app-drawer[mini-guide-transition]' ? activeDrawer : null),
      addEventListener(t, fn) {
        if (!docListeners.has(t)) docListeners.set(t, []);
        docListeners.get(t).push(fn);
      },
    };
    const natives = {
      setTimeout(fn) { timerCb = fn; return 1; },
      clearTimeout() { timerCb = null; },
    };
    const stats = createStats();
    const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats, natives };
    installDomWriteDedup(ctx);

    const delivered = [];
    const ro = new win.ResizeObserver((entries) => delivered.push(entries));
    ro.observe({});

    // Past initial 3000ms boot bypass
    fakeNow += 4000;

    // 1. Active ctx.notifySidebarTransition bypasses dampening even across 20 rapid RO callbacks
    ctx.notifySidebarTransition(600);
    for (let i = 0; i < 20; i++) roCb([{ target: { tagName: 'YTD-RICH-GRID-RENDERER' } }]);
    assert.equal(stats.dampenedResizeLoops, 0);
    assert.equal(delivered.length, 20);

    // 2. Active DOM tp-yt-app-drawer[mini-guide-transition] also bypasses dampening after timer expires
    fakeNow += 1000;
    activeDrawer = { tagName: 'TP-YT-APP-DRAWER' };
    for (let i = 0; i < 20; i++) roCb([{ target: { tagName: 'YTD-RICH-GRID-RENDERER' } }]);
    assert.equal(stats.dampenedResizeLoops, 0);
    assert.equal(delivered.length, 40);

    // 3. Targetless fallback entries accumulate across dampened batches without overwriting or mutating caller arrays
    activeDrawer = null;
    fakeNow += 1000;
    delivered.length = 0;
    for (let i = 0; i < 11; i++) roCb([{ id: `ok-${i}` }]);
    const b1 = [{ id: 'fb-1' }];
    const b2 = [{ id: 'fb-2' }];
    roCb(b1); // triggers dampening
    roCb(b2); // queues second fallback batch
    assert.ok(stats.dampenedResizeLoops >= 2);
    assert.ok(timerCb, 'Debounce timer should be scheduled');
    timerCb();
    const lastBatch = delivered[delivered.length - 1];
    assert.deepEqual(lastBatch.map((e) => e.id), ['fb-1', 'fb-2']);
    assert.equal(b1.length, 1, 'Caller array must not be mutated');

    // 4. Backward clock jump resets fsPolishUntil instead of stalling non-player callbacks
    fakeNow += 2000;
    fsEl = { id: 'movie_player' };
    for (const fn of docListeners.get('fullscreenchange') || []) fn();
    // Sync the RO instance with the fullscreen state that changed above.
    const ro2 = new win.ResizeObserver((entries) => delivered.push(entries));
    ro2.observe({});
    fakeNow -= 5000; // simulate NTP/suspend backward clock skew
    delivered.length = 0;
    roCb([{ target: { tagName: 'YTD-RICH-GRID-RENDERER' } }]);
    assert.equal(delivered.length, 1, 'Backward clock skew must reset fsPolishUntil and deliver immediately');
  } finally {
    Date.now = origNow;
  }
});
