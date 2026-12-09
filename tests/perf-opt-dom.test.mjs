import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { buildExperimentFlags, buildPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';

function makeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    emit(type, extra = {}) {
      this.dispatchEvent({ type, ...extra });
    },
  };
}

test('telemetry-collector preserves Gecko-safe querySelectorAll("*") preference over live getElementsByTagName("*")', () => {
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/watch', search: '?v=abc', href: 'https://www.youtube.com/watch?v=abc' },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  win.top = win;
  let qsaCalls = 0;
  let tagCalls = 0;
  const doc = {
    ...makeEventTarget(),
    hidden: false,
    getElementsByTagName(tag) {
      if (tag === '*') tagCalls += 1;
      return { length: 1234 };
    },
    querySelectorAll() {
      qsaCalls += 1;
      return { length: 1234 };
    },
  };
  const natives = {
    setInterval: () => 1,
    clearInterval: () => {},
    requestIdleCallback: (fn) => { fn({ timeRemaining: () => 50 }); return 1; },
    cancelIdleCallback: () => {},
  };
  const collector = installTelemetryCollector({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  collector.recordEvent('test', 'ping', 'ok');
  collector.flush();
  assert.ok(qsaCalls >= 1);
  assert.equal(tagCalls, 0);
  collector.destroy();
});

test('telemetry-collector stops 60s flush interval while hidden and restarts when visible', () => {
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/watch' },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  win.top = win;
  const doc = {
    ...makeEventTarget(),
    hidden: true,
    getElementsByTagName: () => ({ length: 100 }),
  };
  let nextId = 1;
  const activeIntervals = new Set();
  const natives = {
    setInterval: () => { const id = nextId++; activeIntervals.add(id); return id; },
    clearInterval: (id) => { activeIntervals.delete(id); },
    requestIdleCallback: () => 1,
    cancelIdleCallback: () => {},
  };

  const collector = installTelemetryCollector({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
  });

  // Booted hidden -> zero active flush intervals
  assert.equal(activeIntervals.size, 0);

  // Become visible -> starts flush interval
  doc.hidden = false;
  doc.emit('visibilitychange');
  assert.equal(activeIntervals.size, 1);

  // Become hidden again -> clears flush interval
  doc.hidden = true;
  doc.emit('visibilitychange');
  assert.equal(activeIntervals.size, 0);

  collector.destroy();
});

test('memory-reclaimer avoids forced scrollHeight layout read on initial scan and cooldown hits', () => {
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    IntersectionObserver: class {
      constructor() { this.observed = []; }
      observe(el) { this.observed.push(el); }
      unobserve() {}
      disconnect() {}
    },
  };
  let scrollHeightReads = 0;
  const img1 = { tagName: 'IMG', hasAttribute: (a) => a === 'src', getAttribute: (a) => a === 'src' ? 'https://i.ytimg.com/vi/a/hqdefault.jpg' : null, complete: false, decoding: 'auto' };
  const activePage = {
    get scrollHeight() { scrollHeightReads += 1; return 4000; },
    querySelectorAll: () => [img1],
  };
  const doc = {
    ...makeEventTarget(),
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    querySelector: (sel) => (sel.includes('ytd-page-manager') ? activePage : null),
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const timers = [];
  const natives = {
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    requestIdleCallback: (fn) => { fn(); return 1; },
    cancelIdleCallback: () => {},
  };

  const reclaimer = installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  reclaimer.onNavigate();
  assert.equal(scrollHeightReads, 0, 'initial scan must not read activePage.scrollHeight');
});

test('media-optimizer skips synchronous storage reads when codecPolicy is not auto', () => {
  let lsReads = 0;
  let ssReads = 0;
  const win = {
    ...makeEventTarget(),
    navigator: { userAgent: 'Mozilla/5.0' },
    localStorage: { getItem() { lsReads += 1; return null; } },
    sessionStorage: { getItem() { ssReads += 1; return null; } },
  };
  const doc = { ...makeEventTarget(), hidden: false };
  const natives = { setInterval: () => 1, clearInterval: () => {} };

  installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, codecPolicy: 'blockAV1' },
    stats: createStats(),
    natives,
  });
  assert.equal(lsReads, 0);
  assert.equal(ssReads, 0);
});

test('timer-scheduler maintains O(1) bucketedIntervalsActive across add/clear/visibility', () => {
  const win = { ...makeEventTarget(), performance: { now: () => 1000 } };
  const doc = { ...makeEventTarget(), hidden: true };
  let nextNativeId = 1;
  const nativeIntervals = new Map();
  const natives = {
    clearTimeout: () => {},
    setInterval: (fn, delay) => { const id = nextNativeId++; nativeIntervals.set(id, { fn, delay }); return id; },
    clearInterval: (id) => { nativeIntervals.delete(id); },
  };
  const stats = createStats();
  installTimerScheduler({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, timerScheduler: true, backgroundIntervalFloorMs: 1000 },
    stats,
    natives,
  });

  const id1 = win.setInterval(() => {}, 500);
  const id2 = win.setInterval(() => {}, 2000);
  assert.equal(stats.bucketedIntervalsActive, 2);
  assert.equal(nativeIntervals.size, 1);

  win.clearInterval(id2);
  assert.equal(stats.bucketedIntervalsActive, 1);
  assert.equal(nativeIntervals.size, 1);

  win.clearInterval(id1);
  assert.equal(stats.bucketedIntervalsActive, 0);
  assert.equal(nativeIntervals.size, 0);
});

test('ytcfg-patcher/flags prefix expansion preserves all expected experiment and player flags', () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    enabled: true,
    patchYtcfg: true,
    instantWatchPaint: true,
    disableAmbientMode: true,
    disableHeavyTransitions: true,
    silenceTelemetry: true,
  };
  const exp = buildExperimentFlags(cfg);
  assert.equal(exp.web_page_transition_exit_ms, 0);
  assert.equal(exp.web_page_transition_watch_next_wait_ms, 0);
  assert.equal(exp.kevlar_watch_cinematics_invisible_in_fullscreen, true);
  assert.equal(exp.cinematic_watch_css_filter_blur_strength, 0);
  assert.equal(exp.live_chat_web_use_emoji_manager_singleton, true);

  const player = buildPlayerFlagOverrideMap(cfg);
  assert.equal(player.get('html5_vod_stop_request_when_buffer_to_end'), 'true');
  assert.equal(player.get('html5_reset_backoff_on_user_seek'), 'true');
  assert.equal(player.get('unified_seek_morph_transition_ms'), '0');
  assert.equal(player.get('html5_log_meminfo'), 'false');
  assert.equal(player.get('html5_qoe_report_cap_interval_secs'), '1200');
});
