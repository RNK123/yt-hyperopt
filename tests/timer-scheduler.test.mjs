import test from 'node:test';
import assert from 'node:assert/strict';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('timer-scheduler keeps setTimeout completely native', () => {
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

  assert.equal(win.setTimeout, origSetTimeout);
  win.setTimeout(() => {}, 16);
  assert.equal(nativeTimeouts.length, 1);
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
