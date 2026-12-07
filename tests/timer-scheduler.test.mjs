import test from 'node:test';
import assert from 'node:assert/strict';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function withMockedNow(fn) {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    fn((delta) => { now += delta; });
  } finally {
    Date.now = realNow;
  }
}

function makeFastLaneHarness() {
  const docListeners = new Map();
  const win = {
    addEventListener() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 2,
    clearInterval() {},
    requestAnimationFrame: () => 3,
  };
  const doc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const natives = {
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    requestAnimationFrame: win.requestAnimationFrame,
  };
  const stats = createStats();
  return { win, doc, natives, stats, docListeners };
}

test('timer-scheduler keeps setTimeout native by default and coalesces only when opted-in after fast-lane', () => {
  const nativeTimeouts = [];
  let nextId = 1;

  const win = {
    setTimeout: (fn, delay) => {
      const id = nextId++;
      nativeTimeouts.push({ id, fn, delay });
      return id;
    },
    clearTimeout: () => {},
    setInterval: () => nextId++,
    clearInterval: () => {},
    requestAnimationFrame: () => nextId++,
    console,
  };

  const doc = {
    hidden: false,
    addEventListener: () => {},
  };

  const natives = {
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    requestAnimationFrame: win.requestAnimationFrame,
  };

  const origSetTimeout = win.setTimeout;
  const stats = createStats();
  const config = { ...DEFAULT_CONFIG };
  installTimerScheduler({ win, doc, config, stats, natives });

  // Default: coalesceVisibleTimeouts is false -> win.setTimeout is NOT wrapped at all
  assert.equal(win.setTimeout, origSetTimeout);
  win.setTimeout(() => {}, 16);
  assert.equal(nativeTimeouts.length, 1);
  assert.equal(stats.timersCoalesced, 0);
});

test('timer-scheduler keeps visible-tab intervals native and buckets them only while hidden', () => {
  const docListeners = new Map();
  const nativeIntervals = new Map();
  let nextId = 1;
  const win = {
    setTimeout: () => nextId++,
    clearTimeout: () => {},
    setInterval: (fn, delay) => { const id = nextId++; nativeIntervals.set(id, delay); return id; },
    clearInterval: (id) => { nativeIntervals.delete(id); },
    console,
  };
  const doc = {
    hidden: false,
    addEventListener: (t, fn) => docListeners.set(t, fn),
  };
  const natives = {
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    requestAnimationFrame: null,
  };
  const stats = createStats();
  installTimerScheduler({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  win.setInterval(() => {}, 250);
  assert.equal(stats.bucketedIntervalsActive, 0);
  assert.ok([...nativeIntervals.values()].includes(250));

  doc.hidden = true;
  docListeners.get('visibilitychange')();
  assert.equal(stats.bucketedIntervalsActive, 1);
  assert.equal([...nativeIntervals.values()].includes(250), false);

  doc.hidden = false;
  docListeners.get('visibilitychange')();
  assert.equal(stats.bucketedIntervalsActive, 0);
  assert.ok([...nativeIntervals.values()].includes(250));
});

test('timer-scheduler activates fast-lane on seeking, progress-bar pointerdown, and ArrowRight keydown (ignoring inputs)', () => {
  const { win, doc, natives, stats, docListeners } = makeFastLaneHarness();
  withMockedNow((advance) => {
    installTimerScheduler({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, coalesceVisibleTimeouts: true },
      stats,
      natives,
    });
    // Advance past initial 3000ms fast-lane and trigger a burst to confirm coalescing is active
    advance(4000);
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.ok(stats.timersCoalesced > 0);
    const coalescedBeforeSeek = stats.timersCoalesced;

    // seeking re-enters fast-lane: burst must NOT coalesce
    for (const fn of docListeners.get('seeking') || []) fn();
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.equal(stats.timersCoalesced, coalescedBeforeSeek);

    // Expire fast-lane, then pointerdown on progress bar
    advance(2000);
    for (const fn of docListeners.get('pointerdown') || []) {
      fn({ target: { closest: (sel) => sel.includes('.ytp-progress-bar') } });
    }
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.equal(stats.timersCoalesced, coalescedBeforeSeek);

    // Expire fast-lane, then ArrowRight inside INPUT must NOT trigger fast-lane
    advance(2000);
    for (const fn of docListeners.get('keydown') || []) {
      fn({ code: 'ArrowRight', key: 'ArrowRight', target: { tagName: 'INPUT' } });
    }
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.ok(stats.timersCoalesced > coalescedBeforeSeek);
    const coalescedAfterInput = stats.timersCoalesced;

    // ArrowRight outside INPUT triggers fast-lane
    for (const fn of docListeners.get('keydown') || []) {
      fn({ code: 'ArrowRight', key: 'ArrowRight', target: { tagName: 'BODY' } });
    }
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.equal(stats.timersCoalesced, coalescedAfterInput);
  });
});

test('timer-scheduler activates fast-lane on fullscreenchange, .ytp-fullscreen-button, KeyF, and player dblclick', () => {
  const { win, doc, natives, stats, docListeners } = makeFastLaneHarness();
  withMockedNow((advance) => {
    installTimerScheduler({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, coalesceVisibleTimeouts: true },
      stats,
      natives,
    });
    advance(4000);
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    const baseCoalesced = stats.timersCoalesced;
    assert.ok(baseCoalesced > 0);

    for (const fn of docListeners.get('fullscreenchange') || []) fn();
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.equal(stats.timersCoalesced, baseCoalesced);

    advance(1000);
    for (const fn of docListeners.get('keydown') || []) {
      fn({ code: 'KeyF', key: 'f', target: { tagName: 'BODY' } });
    }
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.equal(stats.timersCoalesced, baseCoalesced);

    advance(2000);
    for (const fn of docListeners.get('dblclick') || []) {
      fn({ target: { closest: (sel) => sel === '.html5-video-player' } });
    }
    for (let i = 0; i < 20; i++) win.setTimeout(() => {}, 0);
    assert.equal(stats.timersCoalesced, baseCoalesced);
  });
});
