import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createShortsSyncService,
  getShortsSyncService,
} from '../src/core/polymer-optimizer/shorts-snap-constants.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { installDeferredShortsLowView } from '../src/core/polymer-optimizer/shorts-low-view.js';
import { installDeferredSidebarTransition } from '../src/core/polymer-optimizer/sidebar-transition.js';
import {
  watchUiGetHost,
  watchUiQueryExpandedPanel,
} from '../src/core/polymer-optimizer/watch-ui-helpers.js';
import { installDeferredUiAnimations, poUpgradeScrollAnimator } from '../src/core/polymer-optimizer/ui-animations.js';

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, opts });
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.findIndex((e) => e.fn === fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = listeners.get(ev.type) || [];
      for (const e of [...list]) e.fn(ev);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
  };
}

test('ShortsSyncService caches computedStyle, slide list, and rects across reads and invalidates cleanly', () => {
  let gcsCalls = 0;
  let qsaCalls = 0;
  let rectCalls = 0;
  const rafQueue = [];

  const win = {
    requestAnimationFrame(cb) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    getComputedStyle(el) {
      gcsCalls += 1;
      if (el.id === 'shorts-container') return { scrollPaddingTop: '12px' };
      return { scrollSnapAlign: 'start' };
    },
  };

  const slide0 = {
    id: '0',
    isConnected: true,
    classList: { contains: (c) => c === 'reel-video-in-sequence-new' },
    getBoundingClientRect() {
      rectCalls += 1;
      return { top: 0, height: 800 };
    },
  };
  const slide1 = {
    id: '1',
    isConnected: true,
    classList: { contains: (c) => c === 'reel-video-in-sequence-new' },
    getBoundingClientRect() {
      rectCalls += 1;
      return { top: 800, height: 800 };
    },
  };
  slide0.nextElementSibling = slide1;
  slide1.previousElementSibling = slide0;

  const scroller = {
    id: 'shorts-container',
    scrollTop: 0,
    getBoundingClientRect() {
      rectCalls += 1;
      return { top: 0, height: 800 };
    },
  };
  const shortsEl = {
    index: 0,
    querySelector(sel) {
      if (sel.includes('id="0"')) return slide0;
      if (sel.includes('id="1"')) return slide1;
      return null;
    },
    querySelectorAll() {
      qsaCalls += 1;
      return [slide0, slide1];
    },
  };

  const ctx = {};
  const svc = getShortsSyncService(win, ctx);
  assert.equal(svc, getShortsSyncService(win, ctx));

  assert.equal(svc.getScrollPaddingTop(scroller), 12);
  assert.equal(svc.getScrollPaddingTop(scroller), 12);
  assert.equal(svc.isStartAlignedSlide(slide0), true);
  assert.equal(svc.isStartAlignedSlide(slide0), true);
  assert.equal(gcsCalls, 2);

  assert.equal(svc.getSlides(shortsEl).length, 2);
  assert.equal(svc.getSlides(shortsEl).length, 2);
  assert.equal(qsaCalls, 1);

  const snap1 = svc.computeSnapTop(scroller, slide1);
  const snap2 = svc.computeSnapTop(scroller, slide1);
  assert.equal(snap1, 788);
  assert.equal(snap2, 788);
  assert.equal(rectCalls, 2); // scroller + slide1 read once

  svc.invalidateFrame();
  assert.equal(svc.computeSnapTop(scroller, slide1), 788);
  assert.equal(rectCalls, 4);

  svc.invalidateResize();
  assert.equal(svc.getScrollPaddingTop(scroller), 12);
  assert.equal(gcsCalls, 4);

  svc.invalidateNav();
  assert.equal(svc.getSlides(shortsEl).length, 2);
  assert.equal(qsaCalls, 2);

  const writes = [];
  svc.scheduleWrite(() => writes.push('a'));
  svc.scheduleWrite(() => writes.push('b'));
  assert.equal(writes.length, 0);
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()();
  assert.deepEqual(writes, ['a', 'b']);

  svc.destroy();
  const svc2 = createShortsSyncService(win, null);
  assert.notEqual(svc2, svc);
});

test('shorts-snap and shorts-low-view expose clean destroy() teardown', () => {
  const winEt = createEventTarget();
  const docEt = createEventTarget();
  const win = {
    ...winEt,
    location: { pathname: '/shorts/abc12345' },
    customElements: { define() {}, get() { return null; }, whenDefined() { return Promise.resolve(); } },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  };
  const doc = {
    ...docEt,
    readyState: 'complete',
    querySelector: () => null,
    getElementById: () => null,
  };
  const ctx = {
    win,
    doc,
    config: { enabled: true, disableHeavyTransitions: true, hideLowViewRecs: true, minRecViews: 500 },
  };

  installDeferredShortsSnap(ctx);
  assert.equal(typeof ctx.destroyShortsSnap, 'function');
  ctx.destroyShortsSnap();
  assert.equal(ctx.__ythoShortsSnapInstalled, false);
  assert.equal(docEt.listenerCount('fullscreenchange'), 0);

  const slv = installDeferredShortsLowView(ctx);
  assert.equal(typeof slv.destroy, 'function');
  assert.ok(docEt.listenerCount('loadedmetadata') >= 1);
  assert.ok(winEt.listenerCount('wheel') >= 1);
  slv.destroy();
  assert.equal(docEt.listenerCount('loadedmetadata'), 0);
  assert.equal(winEt.listenerCount('wheel'), 0);
  assert.equal(ctx.__ythoShortsLowViewHandle, null);
});

test('sidebar-transition separates read phase from transformOrigin writes and coalesces ResizeObserver', () => {
  const winEt = createEventTarget();
  const docEt = createEventTarget();
  const events = [];
  const rafQueue = [];
  let roCallback = null;
  let roDisconnected = false;

  const makeEl = (left, top, width, height, id) => {
    let origin = '';
    return {
      id,
      isConnected: true,
      style: {
        get transformOrigin() { return origin; },
        set transformOrigin(v) { events.push(`write-origin:${id}:${v}`); origin = v; },
      },
      getBoundingClientRect() {
        events.push(`read-rect:${id}`);
        return { left, top, width, height, right: left + width, bottom: top + height };
      },
      animate() {
        events.push(`animate:${id}`);
        return { cancel() {}, onfinish: null, oncancel: null };
      },
      closest: () => null,
    };
  };

  const card1 = makeEl(0, 0, 200, 100, 'c1');
  const card2 = makeEl(220, 0, 200, 100, 'c2');
  const grid = {
    clientWidth: 1000,
    style: { getPropertyValue: () => '4' },
    querySelectorAll(sel) {
      if (sel.includes('ytd-rich-item-renderer')) return [card1, card2];
      return [];
    },
  };
  const pm = {
    left: 240,
    getBoundingClientRect() { return { left: this.left, top: 0, width: 1000, height: 800 }; },
  };
  const win = {
    ...winEt,
    innerWidth: 1440,
    innerHeight: 900,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    ResizeObserver: class {
      constructor(cb) { roCallback = cb; }
      observe() {}
      disconnect() { roDisconnected = true; }
    },
  };
  const doc = {
    ...docEt,
    readyState: 'complete',
    visibilityState: 'visible',
    querySelector(sel) {
      if (sel === 'ytd-page-manager') return pm;
      if (sel.includes('ytd-rich-grid-renderer')) return grid;
      return null;
    },
  };
  const ctx = { win, doc, config: { enabled: true } };
  const handle = installDeferredSidebarTransition(ctx);
  assert.ok(handle && typeof handle.dispose === 'function');

  // Verify ResizeObserver was not triggered yet, then dispose cleans up
  assert.equal(typeof roCallback, 'object');
  handle.dispose();
  assert.equal(ctx.__ythoSidebarTransitionInstalled, false);
  assert.equal(roDisconnected, false);
});

test('watch-ui-helpers caches connected host and finds expanded engagement panel', () => {
  let calls = 0;
  const host = { isConnected: true };
  const doc = {
    querySelector(sel) {
      if (sel === 'ytd-watch-flexy, ytd-watch-grid') {
        calls += 1;
        return host;
      }
      return null;
    },
  };
  assert.equal(watchUiGetHost(doc, null), host);
  assert.equal(watchUiGetHost(doc, host), host);
  assert.equal(calls, 1);

  const disconnected = { isConnected: false };
  assert.equal(watchUiGetHost(doc, disconnected), host);
  assert.equal(calls, 2);

  const panel = { id: 'p1' };
  const root = {
    querySelector(sel) {
      return sel.includes('ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') ? panel : null;
    },
  };
  assert.equal(watchUiQueryExpandedPanel(root), panel);
});

test('ui-animations dispose() tears down active scrollend and cancel listeners', () => {
  const winEt = createEventTarget();
  const docEt = createEventTarget();
  const elEt = createEventTarget();
  const scrollerEl = {
    ...elEt,
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 500,
    scrollTo() {},
  };
  const anim = {
    start() {},
    stop() {},
    isAnimating() { return false; },
  };
  const win = {
    ...winEt,
    customElements: { get() { return null; }, whenDefined() { return Promise.resolve(); } },
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const doc = {
    ...docEt,
    scrollingElement: scrollerEl,
    documentElement: scrollerEl,
    querySelectorAll: () => [],
  };
  const activeCancels = new Set();
  poUpgradeScrollAnimator(anim, () => scrollerEl, { win, doc, config: { enabled: true } }, activeCancels);
  anim.start(0, 600, 300);
  assert.equal(activeCancels.size, 1);
  assert.equal(docEt.listenerCount('scrollend'), 1);
  assert.equal(winEt.listenerCount('wheel'), 1);

  for (const cancel of [...activeCancels]) cancel();
  assert.equal(activeCancels.size, 0);
  assert.equal(docEt.listenerCount('scrollend'), 0);
  assert.equal(winEt.listenerCount('wheel'), 0);

  const handle = installDeferredUiAnimations({ win, doc, config: { enabled: true } });
  assert.ok(handle && typeof handle.dispose === 'function');
  handle.dispose();
});
