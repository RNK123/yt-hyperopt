import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { installDeferredFullscreen } from '../src/core/polymer-optimizer/fullscreen.js';

function createEventHub() {
  const map = new Map();
  return {
    addEventListener(type, fn) { if (!map.has(type)) map.set(type, new Set()); map.get(type).add(fn); },
    removeEventListener(type, fn) { map.get(type)?.delete(fn); },
    emit(type, ev = {}) { for (const fn of map.get(type) || []) fn(ev); },
  };
}

function makeShortsEnv() {
  const originalDateNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;

  const registry = new Map();
  const winHub = createEventHub();
  const docHub = createEventHub();
  const scrollerHub = createEventHub();
  const rafQueue = [];

  let timerSeq = 1;
  const timers = new Map();
  function setTimeoutFn(cb, ms) {
    const id = timerSeq++;
    timers.set(id, { cb, due: now + (typeof ms === 'number' ? ms : 0), cleared: false });
    return id;
  }
  function clearTimeoutFn(id) {
    const t = timers.get(id);
    if (t) t.cleared = true;
  }
  const clock = {
    now: () => now,
    advance(ms) {
      const target = now + ms;
      while (true) {
        let bestId = null;
        let bestDue = Infinity;
        for (const [id, t] of timers) {
          if (t.cleared) continue;
          if (t.due <= target && t.due < bestDue) {
            bestDue = t.due;
            bestId = id;
          }
        }
        if (bestId === null) break;
        const t = timers.get(bestId);
        timers.delete(bestId);
        now = bestDue;
        if (t && !t.cleared) t.cb();
      }
      now = target;
    },
    restore() { Date.now = originalDateNow; },
  };

  const scrollCalls = [];
  let updateItemHeightCalls = 0;
  let loadVideoArg = null;
  let movePlayerCalls = 0;
  let unhideCalls = 0;
  let playVideoCalls = 0;

  const video = { tagName: 'VIDEO', readyState: 4, paused: true, nodeType: 1 };
  const player = {
    style: { visibility: 'hidden' },
    querySelector: (sel) => (sel.includes('video') ? video : null),
    playVideo() { playVideoCalls += 1; },
  };
  const overlay = { style: { opacity: '0' } };
  const scroller = {
    scrollTop: 0,
    clientHeight: 800,
    isConnected: true,
    addEventListener: scrollerHub.addEventListener,
    getBoundingClientRect: () => ({ top: 0, height: 800 }),
    scrollTo(opts) { scrollCalls.push(opts); this.scrollTop = opts.top; },
  };
  const slides = [
    { id: '0', classList: { contains: (c) => c === '.reel-video-in-sequence-new' }, getBoundingClientRect: () => ({ top: 0 - scroller.scrollTop, height: 800 }) },
    { id: '1', classList: { contains: (c) => c === '.reel-video-in-sequence-new' }, getBoundingClientRect: () => ({ top: 800 - scroller.scrollTop, height: 800 }) },
    { id: '2', classList: { contains: (c) => c === '.reel-video-in-sequence-new' }, getBoundingClientRect: () => ({ top: 1600 - scroller.scrollTop, height: 800 }) },
  ];

  let shortsInstance = null;
  const win = {
    location: { pathname: '/shorts/freeze0000001' },
    customElements: { define(n, c) { registry.set(n, c); }, get(n) { return registry.get(n); } },
    getComputedStyle: () => ({ scrollSnapAlign: 'start', scrollPaddingTop: '0px' }),
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
  };
  const doc = {
    fullscreenElement: null,
    webkitFullscreenElement: null,
    mozFullScreenElement: null,
    documentElement: { requestFullscreen() { return Promise.resolve(); } },
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
    getElementById: (id) => (id === 'ytho-shorts-fs-btn' ? null : null),
    querySelector: (sel) => (sel === 'ytd-shorts' ? shortsInstance : null),
  };

  class YtdShorts {
    created() {
      this.index = 2;
      this.isConnected = true;
      this.playerInPosition = false;
      this.hasError = false;
      this.shortsContainer = scroller;
      this.shouldUpdateItemHeight = false;
      this.measuredContainerHeight = 800;
    }
    attached() {}
    getPlayer() { return player; }
    loadVideo(idx) { loadVideoArg = idx; this.index = idx; }
    movePlayerToVideo() { movePlayerCalls += 1; }
    unhideCurrentOverlay() { unhideCalls += 1; }
    getActiveReelVideo(idx) { return slides[idx] || null; }
    querySelector(sel) {
      if (sel.includes('experiment-overlay')) return overlay;
      if (sel.includes('shorts-player')) return player;
      if (sel === '#shorts-container') return scroller;
      return null;
    }
    querySelectorAll(sel) { return sel === '.reel-video-in-sequence-new' ? slides : []; }
    contains(node) { return node === video || node === player; }
    updateItemHeight() { updateItemHeightCalls += 1; }
  }

  const config = { ...DEFAULT_CONFIG, enabled: true, disableHeavyTransitions: true };
  const ctx = { win, doc, config, stats: createStats(), natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout, requestAnimationFrame: win.requestAnimationFrame } };

  installDeferredShortsSnap(ctx);
  installDeferredFullscreen(ctx);

  win.customElements.define('ytd-shorts', YtdShorts);
  shortsInstance = new YtdShorts();
  shortsInstance.created();
  shortsInstance.attached();

  const flushRaf = () => { while (rafQueue.length) { const cb = rafQueue.shift(); cb(); } };

  const resetCounts = () => {
    updateItemHeightCalls = 0;
    loadVideoArg = null;
    movePlayerCalls = 0;
    unhideCalls = 0;
    playVideoCalls = 0;
    scrollCalls.length = 0;
  };
  const counts = () => ({ loadVideoArg, movePlayerCalls, unhideCalls, playVideoCalls, updateItemHeightCalls, scrollCalls: scrollCalls.length });

  return { win, doc, docHub, winHub, ctx, scroller, scrollerHub, rafQueue, shortsInstance, player, overlay, video, slides, scrollCalls, clock, flushRaf, resetCounts, counts, get updateItemHeightCalls() { return updateItemHeightCalls; } };
}

test('a) real FS enter/exit does not fire heal during window and resyncs once after', async () => {
  const E = makeShortsEnv();
  try {
    // Enter FS
    E.doc.fullscreenElement = E.player;
    E.docHub.emit('fullscreenchange');
    assert.ok(E.ctx.fsTransitionUntil >= E.clock.now() + 900, 'fsTransitionUntil armed');

    // during window: wheel + scrollend ignored
    const ev = { deltaY: 120, deltaX: 0, deltaMode: 0, target: E.scroller, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    E.scrollerHub.emit('wheel', ev);
    E.scrollerHub.emit('scrollend', {});
    E.clock.advance(500);
    E.flushRaf();
    let c = E.counts();
    assert.equal(c.loadVideoArg, null);
    assert.equal(c.movePlayerCalls, 0);
    assert.equal(c.unhideCalls, 0);
    assert.equal(c.playVideoCalls, 0);
    assert.equal(c.scrollCalls, 0);
    assert.equal(c.updateItemHeightCalls, 0);
    assert.equal(E.overlay.style.opacity, '0');
    assert.ok(!ev.defaultPrevented, 'wheel defaultPrevented falsy during FS');

    // past window: deferred sync runs once
    E.clock.advance(700);
    E.flushRaf();
    c = E.counts();
    assert.equal(c.updateItemHeightCalls, 1);
    assert.equal(c.scrollCalls, 0);
    assert.equal(c.loadVideoArg, null);
    assert.equal(c.movePlayerCalls, 0);
    assert.equal(c.playVideoCalls, 0);
    assert.equal(E.shortsInstance.shouldUpdateItemHeight, true);

    // Exit FS
    E.doc.fullscreenElement = null;
    E.resetCounts();
    E.docHub.emit('fullscreenchange');
    E.clock.advance(500);
    E.flushRaf();
    c = E.counts();
    assert.equal(c.loadVideoArg, null);
    assert.equal(c.movePlayerCalls, 0);
    assert.equal(c.unhideCalls, 0);
    assert.equal(c.playVideoCalls, 0);
    assert.equal(c.scrollCalls, 0);
    assert.equal(c.updateItemHeightCalls, 0);

    E.clock.advance(700);
    E.flushRaf();
    c = E.counts();
    assert.equal(c.updateItemHeightCalls, 1);
    assert.equal(c.scrollCalls, 0);
    assert.equal(c.loadVideoArg, null);
    assert.equal(c.movePlayerCalls, 0);
    assert.equal(c.playVideoCalls, 0);

    // hidden scroller case: deferred sync runs but no updateItemHeight
    E.resetCounts();
    E.doc.fullscreenElement = E.player;
    E.scroller.clientHeight = 0;
    E.docHub.emit('fullscreenchange');
    E.clock.advance(1200);
    E.flushRaf();
    c = E.counts();
    assert.equal(c.updateItemHeightCalls, 0);
    assert.equal(E.shortsInstance.shouldUpdateItemHeight, true);
    E.scroller.clientHeight = 800;
  } finally {
    E.clock.restore();
  }
});

test('b) FS button click does not arm pause intent; genuine player click does', async () => {
  const E = makeShortsEnv();
  try {
    E.ctx.fsTransitionUntil = 0;
    const fsTarget = {
      closest(sel) {
        if (sel.includes('fullscreen-button-shape') || sel.includes('ytho-shorts-fs-btn') || sel.includes('ytp-fullscreen-button')) return {};
        return null;
      },
    };
    E.docHub.emit('click', { target: fsTarget });
    E.docHub.emit('pause', { target: E.video });
    E.scrollerHub.emit('scrollend', {});
    E.clock.advance(450);
    E.flushRaf();
    let c = E.counts();
    assert.ok(c.playVideoCalls >= 1, 'FS button click must not latch userPaused');

    E.resetCounts();
    const playerTarget = {
      closest(sel) {
        if (sel.includes('fullscreen-button-shape') || sel.includes('ytho-shorts-fs-btn') || sel.includes('ytp-fullscreen-button')) return null;
        if (sel.includes('navigation-button-down') || sel.includes('navigation-button-up')) return null;
        if (sel.includes('ytd-shorts-player-controls') || sel.includes('#shorts-player')) return {};
        return null;
      },
    };
    E.docHub.emit('click', { target: playerTarget });
    E.docHub.emit('pause', { target: E.video });
    E.scrollerHub.emit('scrollend', {});
    E.clock.advance(450);
    E.flushRaf();
    c = E.counts();
    assert.equal(c.playVideoCalls, 0, 'genuine player click pause must be respected');
  } finally {
    E.clock.restore();
  }
});

test('c) deferred sync coalescing: duplicate sync calls schedule one timer', async () => {
  const E = makeShortsEnv();
  try {
    E.doc.fullscreenElement = E.player;
    E.docHub.emit('fullscreenchange');
    E.ctx.syncShortsAfterFullscreen();
    E.ctx.syncShortsAfterFullscreen();

    E.clock.advance(500);
    E.flushRaf();
    let c = E.counts();
    assert.equal(c.updateItemHeightCalls, 0);

    E.clock.advance(700);
    E.flushRaf();
    c = E.counts();
    assert.equal(c.updateItemHeightCalls, 1);
    assert.equal(c.scrollCalls, 0);
    assert.equal(c.loadVideoArg, null);
  } finally {
    E.clock.restore();
  }
});

test('d) navigation cancels deferred sync', async () => {
  const E = makeShortsEnv();
  try {
    E.doc.fullscreenElement = E.player;
    E.docHub.emit('fullscreenchange');
    E.winHub.emit('yt-navigate-start');

    E.clock.advance(2000);
    E.flushRaf();
    const c = E.counts();
    assert.equal(c.updateItemHeightCalls, 0);
    assert.equal(c.loadVideoArg, null);
    assert.equal(c.movePlayerCalls, 0);
    assert.equal(c.playVideoCalls, 0);
    assert.equal(E.ctx.__ythoShortsFsDeferredTimer, null);
  } finally {
    E.clock.restore();
  }
});
