import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installDeferredSidebarTransition } from '../src/core/polymer-optimizer/sidebar-transition.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';

function makeSidebarEnv({ reducedMotion = false, enabled = true, cols = '3' } = {}) {
  const winListeners = new Map();
  const docListeners = new Map();
  let now = 1000;
  let rafSeq = 0;
  const rafQueue = new Map();
  let timerSeq = 0;
  const timerQueue = new Map();
  let mutationCb = null;
  let observerDisconnected = false;

  class MockMutationObserver {
    constructor(cb) { mutationCb = cb; }
    observe() {}
    disconnect() { observerDisconnected = true; }
  }

  let currentCols = cols;
  const makeCard = (left, top, offsetLeft = left, offsetTop = top) => {
    const state = { left, top, offsetLeft, offsetTop };
    const anims = [];
    return {
      _state: state,
      _anims: anims,
      get offsetLeft() { return state.offsetLeft; },
      get offsetTop() { return state.offsetTop; },
      getBoundingClientRect() {
        return { left: state.left, top: state.top, right: state.left + 300, bottom: state.top + 200, width: 300, height: 200 };
      },
      animate(keyframes, options) {
        const anim = { keyframes, options, cancelled: false, onfinish: null, oncancel: null, cancel() { this.cancelled = true; this.oncancel?.(); } };
        anims.push(anim);
        return anim;
      },
    };
  };

  const cards = [
    makeCard(240, 100, 0, 0),
    makeCard(560, 100, 320, 0),
    makeCard(880, 100, 640, 0),
    makeCard(240, 320, 0, 220),
  ];

  const grid = {
    style: { getPropertyValue: (p) => (p === '--ytd-rich-grid-items-per-row' ? currentCols : '') },
    querySelectorAll: (sel) => (sel === 'ytd-rich-item-renderer' ? cards : []),
  };
  const browse = { querySelector: (sel) => (sel === 'ytd-rich-grid-renderer' ? grid : null) };
  const drawerAttrs = new Set();
  const drawer = {
    hasAttribute: (name) => drawerAttrs.has(name),
    setTransition(val) {
      if (val) drawerAttrs.add('mini-guide-transition');
      else drawerAttrs.delete('mini-guide-transition');
      mutationCb?.([{ type: 'attributes', attributeName: 'mini-guide-transition' }]);
    },
  };

  const win = {
    innerHeight: 1080,
    performance: { now: () => now },
    MutationObserver: MockMutationObserver,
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
      if (sel === 'ytd-browse:not([hidden])') return browse;
      if (sel === 'ytd-rich-grid-renderer') return grid;
      if (sel === 'tp-yt-app-drawer.ytd-app[persistent]') return drawer;
      return null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };

  const natives = {
    requestAnimationFrame(fn) { const id = ++rafSeq; rafQueue.set(id, fn); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    setTimeout(fn) { const id = ++timerSeq; timerQueue.set(id, fn); return id; },
    clearTimeout(id) { timerQueue.delete(id); },
  };

  const notified = [];
  const ctx = {
    win, doc, natives,
    config: { ...DEFAULT_CONFIG, enabled },
    notifySidebarTransition: (ms) => notified.push(ms),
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
    for (const [, fn] of entries) fn();
  };

  return {
    ctx, win, doc, drawer, cards, notified, rafQueue,
    setCols: (v) => { currentCols = v; },
    stepRaf, flushTimers,
    isObserverDisconnected: () => observerDisconnected,
  };
}

test('sidebar-transition: FLIP animates moved visible cards on 3->4 column flip and notifies dom-write-dedup', () => {
  const env = makeSidebarEnv({ cols: '3' });
  const handle = installDeferredSidebarTransition(env.ctx);

  // Trigger via #guide-button pointerdown + drawer attribute
  env.win.emit('pointerdown', { target: { closest: (s) => (s === '#guide-button' ? {} : null) } });
  env.drawer.setTransition('collapse');
  assert.ok(env.notified.includes(600), 'Should notify dom-write-dedup sidebar bypass');

  // Frame 1: smooth margin-left glide, no column flip yet
  env.cards[3]._state.left = 200;
  env.stepRaf(16);
  assert.equal(env.cards[3]._anims.length, 0, 'No FLIP before discrete column change');

  // Frame 2: column count flips 3 -> 4; card 4 jumps from row 2 col 1 (200, 320) to row 1 col 4 (1000, 100)
  env.setCols('4');
  env.cards[3]._state.left = 1000;
  env.cards[3]._state.top = 100;
  env.cards[3]._state.offsetLeft = 960;
  env.cards[3]._state.offsetTop = 0;
  env.stepRaf(16);

  assert.equal(env.cards[3]._anims.length, 1, 'Moved card should receive GPU FLIP animation');
  const anim = env.cards[3]._anims[0];
  assert.deepEqual(anim.keyframes, [
    { transform: 'translate3d(-800px, 220px, 0)' },
    { transform: 'translate3d(0, 0, 0)' },
  ]);
  assert.equal(anim.options.duration, 180);
  assert.equal(anim.options.easing, 'cubic-bezier(0.2, 0, 0, 1)');

  handle.dispose();
  assert.equal(env.isObserverDisconnected(), true);
});

test('sidebar-transition: rapid mid-flight reversal cancels prior FLIP and starts from current visual rect', () => {
  const env = makeSidebarEnv({ cols: '3' });
  const handle = installDeferredSidebarTransition(env.ctx);
  env.drawer.setTransition('collapse');

  // Flip 3 -> 4
  env.setCols('4');
  env.cards[3]._state.left = 1000;
  env.cards[3]._state.top = 100;
  env.cards[3]._state.offsetLeft = 960;
  env.cards[3]._state.offsetTop = 0;
  env.stepRaf(16);
  const firstAnim = env.cards[3]._anims[0];
  assert.equal(firstAnim.cancelled, false);

  // Mid-flight visual position during first FLIP
  env.cards[3]._state.left = 600;
  env.cards[3]._state.top = 210;
  env.stepRaf(16);

  // Rapid reversal: 4 -> 3 while first FLIP is still running
  env.setCols('3');
  env.cards[3]._state.left = 240;
  env.cards[3]._state.top = 320;
  env.cards[3]._state.offsetLeft = 0;
  env.cards[3]._state.offsetTop = 220;
  env.stepRaf(16);

  assert.equal(firstAnim.cancelled, true, 'Prior FLIP animation must be cancelled immediately');
  assert.equal(env.cards[3]._anims.length, 2, 'New FLIP animation should start for reversal');
  assert.deepEqual(env.cards[3]._anims[1].keyframes[0], { transform: 'translate3d(360px, -110px, 0)' });

  handle.dispose();
});

test('sidebar-transition: respects prefers-reduced-motion and config.enabled=false, and cleans up on yt-navigate-start', () => {
  const reduced = makeSidebarEnv({ reducedMotion: true });
  const h1 = installDeferredSidebarTransition(reduced.ctx);
  reduced.drawer.setTransition('collapse');
  reduced.setCols('4');
  reduced.stepRaf(16);
  assert.equal(reduced.cards[3]._anims.length, 0);
  h1.dispose();

  const disabled = makeSidebarEnv({ enabled: false });
  const h2 = installDeferredSidebarTransition(disabled.ctx);
  disabled.drawer.setTransition('collapse');
  disabled.setCols('4');
  disabled.stepRaf(16);
  assert.equal(disabled.cards[3]._anims.length, 0);
  h2.dispose();

  const nav = makeSidebarEnv({ cols: '3' });
  const h3 = installDeferredSidebarTransition(nav.ctx);
  nav.drawer.setTransition('collapse');
  nav.setCols('4');
  nav.cards[3]._state.left = 1000;
  nav.cards[3]._state.top = 100;
  nav.stepRaf(16);
  assert.equal(nav.cards[3]._anims.length, 1);
  nav.win.emit('yt-navigate-start');
  assert.equal(nav.cards[3]._anims[0].cancelled, true, 'SPA navigation must cancel active FLIP animations');
  assert.equal(nav.rafQueue.size, 0, 'SPA navigation must stop rAF loop');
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
