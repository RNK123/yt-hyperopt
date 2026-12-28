import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { createStats } from '../src/core/stats.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function createMockEnv({ isSubFrame = false, pathname = '/watch', hidden = false } = {}) {
  let perfNow = 100;
  const winListeners = new Map();
  const docListeners = new Map();
  const dispatched = [];
  const intervals = [];

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const doc = {
    hidden,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    getElementsByTagName() {
      return { length: 1450 };
    },
  };

  const win = {
    document: doc,
    location: { pathname },
    CustomEvent: FakeCustomEvent,
    performance: {
      now: () => perfNow,
      memory: { usedJSHeapSize: 128 * 1048576 },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      dispatched.push(ev);
    },
  };
  win.top = isSubFrame ? {} : win;

  const stats = createStats();
  const natives = {
    setInterval(fn, ms) {
      const id = intervals.length + 1;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval(id) {
      const entry = intervals.find((x) => x.id === id);
      if (entry) entry.cleared = true;
    },
    requestIdleCallback: null,
    cancelIdleCallback: null,
  };

  const emitWin = (type, ev = {}) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };
  const emitDoc = (type, ev = {}) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };

  return {
    ctx: { win, doc, stats, natives, getCachedDomCount: () => 1450 },
    win,
    doc,
    stats,
    dispatched,
    intervals,
    emitWin,
    emitDoc,
    setNow(ms) {
      perfNow = ms;
    },
  };
}

function loadTelemetryStoreModule() {
  const code = fs.readFileSync(path.join(ROOT, 'extension', 'telemetry-store.js'), 'utf8');
  const sandbox = {
    globalThis: {},
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/140.0' },
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Promise,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.__YTHO_TELEMETRY_STORE__;
}

test('installTelemetryCollector skips subframes cleanly', () => {
  const env = createMockEnv({ isSubFrame: true });
  const handle = installTelemetryCollector(env.ctx);
  assert.equal(handle.flush(), false);
  assert.equal(handle.getSessionMetrics(), null);
  assert.equal(env.intervals.length, 0);
});

test('installTelemetryCollector measures cold load, SPA navs, deltas without double counting, and flushes on hide', () => {
  const env = createMockEnv({ pathname: '/watch' });
  const handle = installTelemetryCollector(env.ctx);

  // Cold load playing at t=420ms
  env.setNow(420);
  env.emitDoc('playing', { target: { tagName: 'VIDEO' } });

  // SPA navigation to another watch video
  env.setNow(1000);
  env.emitWin('yt-navigate-start');
  env.setNow(1180);
  env.emitWin('yt-navigate-finish');
  env.setNow(1340);
  env.emitDoc('playing', { target: { tagName: 'VIDEO' } });

  // Mutate stats
  env.stats.spaNavCount += 1;
  env.stats.getWatchPrefetched += 4;
  env.stats.getWatchHits += 3;
  env.stats.playerShieldRecoveries += 1;

  // Trigger visibilitychange -> hidden (auto flush)
  env.doc.hidden = true;
  env.emitDoc('visibilitychange');

  assert.equal(env.dispatched.length, 1);
  assert.equal(env.dispatched[0].type, 'yt-hyperopt:telemetry-flush');
  const batch1 = JSON.parse(env.dispatched[0].detail);
  assert.equal(batch1.newSession, true);
  assert.deepEqual(batch1.timings.coldLoadToPlayingMs, [420]);
  assert.deepEqual(batch1.timings.spaNavToFinishMs, [180]);
  assert.deepEqual(batch1.timings.spaNavToWatchPlayingMs, [340]);
  assert.equal(batch1.deltas.getWatchHits, 3);
  assert.equal(batch1.deltas.playerShieldRecoveries, 1);
  assert.equal(batch1.resources.jsHeapMB, 128);
  assert.equal(batch1.resources.domNodes, 1450);
  assert.ok(batch1.events.some((e) => e.mod === 'player-shield' && e.code === 'recovery'));

  // Second flush with no new changes should be a no-op
  assert.equal(handle.flush(), false);

  // Increment only getWatchHits by 2 -> delta must be 2, not 5
  env.stats.getWatchHits += 2;
  assert.equal(handle.flush(), true);
  const batch2 = JSON.parse(env.dispatched[1].detail);
  assert.equal(batch2.newSession, false);
  assert.equal(batch2.deltas.getWatchHits, 2);
  assert.equal(batch2.deltas.playerShieldRecoveries, undefined);

  handle.destroy();
  assert.equal(env.intervals[0].cleared, true);
});

test('telemetry-store aggregates batches, computes percentiles/hit-rates, prunes 14-day window, and resets', async () => {
  const mod = loadTelemetryStoreModule();
  const backing = {};
  const ext = {
    runtime: {
      getManifest: () => ({ version: '9.9.1' }),
    },
    storage: {
      local: {
        async get(key) {
          return { [key]: backing[key] };
        },
        async set(obj) {
          Object.assign(backing, obj);
        },
      },
    },
  };

  const store = mod.createTelemetryStore(ext);

  // Ingest 16 distinct days to verify 14-day rolling pruning
  const baseDayMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  for (let d = 0; d < 16; d += 1) {
    await store.ingest({
      ts: baseDayMs + d * 86_400_000,
      newSession: true,
      deltas: {
        spaNavCount: 2,
        getWatchPrefetched: 10,
        getWatchHits: 8,
        playerShieldRecoveries: d === 15 ? 1 : 0,
      },
      timings: {
        spaNavToWatchPlayingMs: [200 + d * 10],
      },
      resources: {
        jsHeapMB: 100 + d * 5,
        domNodes: 2000 + d * 100,
        longTasks: 1,
        maxLongTaskMs: 60 + d * 2,
      },
      events: [{ ts: baseDayMs + d * 86_400_000, mod: 'test', code: `e_${d}`, msg: 'ok' }],
    });
  }

  const report = await store.getReport();
  assert.equal(report.extensionVersion, '9.9.1');
  assert.equal(report.browser, 'firefox');
  assert.equal(report.sessions, 16);
  assert.equal(report.daysTracked, 14);
  assert.equal(Object.keys(report.daily).length, 14);
  assert.equal(report.prefetchHitRates.getWatchPct, 80);
  assert.equal(report.prefetchHitRates.overallPct, 80);
  assert.equal(report.resources.peakJsHeapMB, 175);
  assert.equal(report.resources.peakDomNodes, 3500);
  assert.equal(report.resources.maxLongTaskMs, 90);
  assert.equal(report.totals.longTasks, 16);
  assert.equal(report.timings.spaNavToWatchPlayingMs.count, 16);
  assert.equal(report.timings.spaNavToWatchPlayingMs.minMs, 200);
  assert.equal(report.timings.spaNavToWatchPlayingMs.maxMs, 350);
  assert.equal(report.recentEvents.length, 16);

  // Reset clears everything cleanly
  const cleared = await store.reset();
  assert.equal(cleared.sessions, 0);
  assert.equal(cleared.daysTracked, 0);
  assert.equal(cleared.timings.spaNavToWatchPlayingMs, null);
  assert.equal(cleared.recentEvents.length, 0);
});

test('telemetry-collector captures extension-scoped runtime errors and ignores third-party YouTube errors', () => {
  const winListeners = new Map();
  const dispatched = [];
  const win = {
    location: { pathname: '/watch' },
    performance: { now: () => 100 },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    addEventListener(type, fn) {
      winListeners.set(type, fn);
    },
    removeEventListener(type) {
      winListeners.delete(type);
    },
    dispatchEvent(ev) {
      dispatched.push(ev);
    },
  };
  win.top = win;
  const doc = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    getElementsByTagName: () => [],
  };

  const collector = installTelemetryCollector({
    win,
    doc,
    stats: {},
    natives: {},
  });

  // Third-party YouTube script error must be ignored
  winListeners.get('error')?.({
    filename: 'https://www.youtube.com/s/desktop/base.js',
    message: 'TypeError: yt internal noise',
    error: { stack: 'at base.js:1:1' },
  });
  // Extension-origin error and unhandled rejection must be captured
  winListeners.get('error')?.({
    filename: 'chrome-extension://abc123/core.js',
    message: 'TypeError: boom in core',
    error: { stack: 'at chrome-extension://abc123/core.js:10:5' },
  });
  winListeners.get('unhandledrejection')?.({
    reason: { message: 'yt-hyperopt async failure', stack: 'at moz-extension://xyz/core.js:22:3' },
  });

  collector.flush();
  assert.equal(dispatched.length, 1);
  const batch = JSON.parse(dispatched[0].detail);
  assert.equal(batch.events.length, 2);
  assert.equal(batch.events[0].mod, 'runtime');
  assert.equal(batch.events[0].code, 'error');
  assert.match(batch.events[0].msg, /boom in core/);
  assert.equal(batch.events[1].code, 'unhandledrejection');

  collector.destroy();
  assert.equal(winListeners.has('error'), false);
  assert.equal(winListeners.has('unhandledrejection'), false);
});

test('installTelemetryCollector records real-world fullscreen enter/exit paint latency and cleans up rAF on destroy', async () => {
  let perfNow = 1000;
  const rafQueue = new Map();
  let nextRafId = 1;
  const docListeners = new Map();
  const dispatched = [];

  const doc = {
    hidden: false,
    fullscreenElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    getElementsByTagName: () => ({ length: 1200 }),
  };

  const win = {
    document: doc,
    location: { pathname: '/watch' },
    performance: { now: () => perfNow },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(ev) {
      dispatched.push(ev);
    },
  };
  win.top = win;

  const natives = {
    requestAnimationFrame(fn) {
      const id = nextRafId++;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
  };

  const emitDoc = (type, ev = {}) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const flushNextRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of entries) fn(perfNow);
  };

  const collector = installTelemetryCollector({
    win,
    doc,
    stats: createStats(),
    natives,
  });

  // 1) Enter fullscreen via trusted click inside #movie_player
  perfNow = 1000;
  emitDoc('click', {
    isTrusted: true,
    target: { closest: (sel) => (sel === '#movie_player' ? {} : null) },
  });
  perfNow = 1065;
  doc.fullscreenElement = { tagName: 'HTML' };
  emitDoc('fullscreenchange');
  perfNow = 1120;
  flushNextRaf();
  perfNow = 1150;
  flushNextRaf();

  // 2) Exit fullscreen via trusted Escape key
  perfNow = 2000;
  emitDoc('keydown', { isTrusted: true, key: 'Escape' });
  perfNow = 2040;
  doc.fullscreenElement = null;
  emitDoc('fullscreenchange');
  perfNow = 2090;
  flushNextRaf();
  perfNow = 2115;
  flushNextRaf();

  // 3) Pending fullscreen rAF is cancelled cleanly on destroy()
  perfNow = 3000;
  doc.fullscreenElement = { tagName: 'HTML' };
  emitDoc('fullscreenchange');
  assert.equal(rafQueue.size, 1);

  collector.flush();
  assert.equal(dispatched.length, 1);
  const batch = JSON.parse(dispatched[0].detail);
  assert.deepEqual(batch.timings.fullscreenEnterMs, [150]);
  assert.deepEqual(batch.timings.fullscreenExitMs, [115]);

  const summary = collector.getSessionMetrics();
  assert.equal(summary.lastFullscreenEnterMs, 150);
  assert.equal(summary.lastFullscreenExitMs, 115);

  // Verify telemetry-store.js accepts & reports the new fullscreen buckets
  const storeCode = fs.readFileSync(path.join(ROOT, 'extension', 'telemetry-store.js'), 'utf8');
  const sandbox = { globalThis: {}, navigator: { userAgent: 'Firefox/135.0' } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(storeCode, sandbox);
  const store = sandbox.__YTHO_TELEMETRY_STORE__.createTelemetryStore({
    runtime: { getManifest: () => ({ version: '9.9.1' }) },
    storage: { local: { async get() { return {}; }, async set() {} } },
  });
  await store.ingest(batch);
  const report = await store.getReport();
  assert.equal(report.timings.fullscreenEnterMs.p50Ms, 150);
  assert.equal(report.timings.fullscreenExitMs.p50Ms, 115);

  collector.destroy();
  assert.equal(rafQueue.size, 0);
  assert.equal(docListeners.get('fullscreenchange')?.size || 0, 0);
  assert.equal(docListeners.get('click')?.size || 0, 0);
  assert.equal(docListeners.get('keydown')?.size || 0, 0);
});

test('telemetry-collector + store capture LCP, INP event timing, seek, rebuffer, video frame drops, and per-version/daily summaries', async () => {
  let perfNow = 200;
  const docListeners = new Map();
  const winListeners = new Map();
  const dispatched = [];
  const observers = new Map();

  class FakePerfObserver {
    static supportedEntryTypes = ['longtask', 'paint', 'largest-contentful-paint', 'event'];
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
    }
    observe(opts) {
      const key = opts.type || opts.entryTypes?.[0];
      observers.set(key, this);
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(entries) {
      if (!this.disconnected) this.cb({ getEntries: () => entries });
    }
  }

  const doc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    getElementsByTagName: () => ({ length: 1500 }),
  };

  const win = {
    document: doc,
    location: { pathname: '/watch' },
    performance: { now: () => perfNow },
    PerformanceObserver: FakePerfObserver,
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      dispatched.push(ev);
    },
  };
  win.top = win;

  const emitDoc = (type, ev = {}) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const emitWin = (type, ev = {}) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };

  let totalFrames = 0;
  let droppedFrames = 0;
  const mainVideo = {
    tagName: 'VIDEO',
    paused: false,
    ended: false,
    closest: (sel) => (sel === '#movie_player' ? {} : null),
    getVideoPlaybackQuality: () => ({ totalVideoFrames: totalFrames, droppedVideoFrames: droppedFrames }),
  };
  const previewVideo = {
    tagName: 'VIDEO',
    paused: false,
    ended: false,
    closest: (sel) => (sel === '#inline-preview-player' ? {} : null),
  };

  const collector = installTelemetryCollector({
    win,
    doc,
    stats: createStats(),
    natives: {},
  });

  // 1) LCP emits two candidates, then finalizes on first trusted keydown
  observers.get('largest-contentful-paint').emit([{ startTime: 620 }, { startTime: 890 }]);
  emitDoc('keydown', { isTrusted: true, key: 'k' });
  assert.equal(observers.get('largest-contentful-paint').disconnected, true);

  // 2) Event Timing (INP): hover (interactionId=0) ignored; duplicate interactionId=7 upgrades 64 -> 144ms once
  observers.get('event').emit([
    { interactionId: 0, duration: 120 },
    { interactionId: 7, duration: 64 },
    { interactionId: 7, duration: 144 },
    { interactionId: 8, duration: 52 },
  ]);

  // 3) Playback starts, preview seek ignored, main video seek measured, waiting during seek ignored, real rebuffer measured
  perfNow = 1000;
  emitDoc('playing', { target: mainVideo });

  emitDoc('seeking', { target: previewVideo });
  perfNow = 1200;
  emitDoc('seeked', { target: previewVideo });

  perfNow = 2000;
  emitDoc('seeking', { target: mainVideo });
  perfNow = 2050;
  emitDoc('waiting', { target: mainVideo }); // must NOT count as rebuffer while seeking
  perfNow = 2180;
  emitDoc('seeked', { target: mainVideo });

  // Sub-150ms waiting jitter must be ignored
  perfNow = 3000;
  emitDoc('waiting', { target: mainVideo });
  perfNow = 3080;
  emitDoc('playing', { target: mainVideo });

  // Real 420ms mid-playback rebuffer must be recorded
  perfNow = 4000;
  emitDoc('waiting', { target: mainVideo });
  perfNow = 4420;
  emitDoc('playing', { target: mainVideo });

  // 4) Video playback quality delta + MediaSource counter reset across SPA nav
  totalFrames = 1000;
  droppedFrames = 5;
  emitWin('yt-navigate-start');
  // Next video resets counters to smaller values; new delta should still be captured cleanly
  totalFrames = 500;
  droppedFrames = 2;

  collector.flush();
  assert.equal(dispatched.length, 1);
  const batch = JSON.parse(dispatched[0].detail);

  assert.deepEqual(batch.timings.coldLoadLcpMs, [890]);
  assert.deepEqual(batch.timings.interactionMs, [144, 52]);
  assert.deepEqual(batch.timings.seekMs, [180]);
  assert.deepEqual(batch.timings.rebufferMs, [420]);
  assert.equal(batch.resources.slowInteractions, 1);
  assert.equal(batch.resources.maxInteractionMs, 144);
  assert.equal(batch.resources.rebuffers, 1);
  assert.equal(batch.resources.totalVideoFrames, 1500);
  assert.equal(batch.resources.droppedVideoFrames, 7);

  // Verify telemetry-store aggregates videoQuality, daily averages, and byVersion split
  const storeCode = fs.readFileSync(path.join(ROOT, 'extension', 'telemetry-store.js'), 'utf8');
  const sandbox = { globalThis: {}, navigator: { userAgent: 'Firefox/135.0' } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(storeCode, sandbox);

  let currentVersion = '9.9.1';
  const store = sandbox.__YTHO_TELEMETRY_STORE__.createTelemetryStore({
    runtime: { getManifest: () => ({ version: currentVersion }) },
    storage: { local: { async get() { return {}; }, async set() {} } },
  });
  await store.ingest(batch);

  currentVersion = '9.9.2';
  await store.ingest({
    ts: Date.now(),
    newSession: true,
    deltas: { spaNavCount: 3 },
    timings: { coldLoadLcpMs: [610], seekMs: [95], interactionMs: [48] },
    resources: { slowInteractions: 0, maxInteractionMs: 48, rebuffers: 0, totalVideoFrames: 500, droppedVideoFrames: 1 },
  });

  const report = await store.getReport();
  assert.equal(report.timings.coldLoadLcpMs.count, 2);
  assert.equal(report.timings.seekMs.p50Ms, 95);
  assert.equal(report.timings.rebufferMs.p50Ms, 420);
  assert.equal(report.timings.interactionMs.maxMs, 144);
  assert.equal(report.videoQuality.totalFrames, 2000);
  assert.equal(report.videoQuality.droppedFrames, 8);
  assert.equal(report.videoQuality.droppedPct, 0.4);
  assert.equal(report.byVersion['9.9.1'].timings.coldLoadLcpMs.p50Ms, 890);
  assert.equal(report.byVersion['9.9.2'].timings.coldLoadLcpMs.p50Ms, 610);
  assert.equal(report.byVersion['9.9.2'].droppedPct, 0.2);

  collector.destroy();
  assert.equal(observers.get('event').disconnected, true);
  assert.equal(docListeners.get('seeking')?.size || 0, 0);
  assert.equal(docListeners.get('waiting')?.size || 0, 0);
});

test('telemetry-collector invalidates delayed user-initiated cold play, deduplicates rich diag events, and reports capabilities', async () => {
  const env = createMockEnv({ pathname: '/watch' });
  const collector = installTelemetryCollector(env.ctx);

  // User delays play until t=6000ms (e.g. autoplay blocked) -> coldLoadToPlayingMs must be skipped
  env.setNow(6000);
  env.emitDoc('keydown', { isTrusted: true, key: ' ' });
  env.setNow(6200);
  env.emitDoc('playing', { target: { tagName: 'VIDEO' } });

  // Detailed diag event already recorded -> must not emit duplicate generic count=1
  env.stats.hardResetsTriggered += 1;
  collector.recordEvent('spa-heap-guard', 'hard_reset', 'dom=39000/38000');

  assert.equal(collector.flush(), true);
  const batch = JSON.parse(env.dispatched[0].detail);
  assert.equal(batch.timings?.coldLoadToPlayingMs, undefined);
  assert.deepEqual(batch.capabilities, { longTask: false, memory: true });
  const hrEvents = batch.events.filter((e) => e.mod === 'spa-heap-guard' && e.code === 'hard_reset');
  assert.equal(hrEvents.length, 1);
  assert.equal(hrEvents[0].msg, 'dom=39000/38000');

  // Store tracks capabilities, rich byVersion metrics, and ignores ghost 0-session versions
  const mod = loadTelemetryStoreModule();
  let ver = '9.9.21';
  const store = mod.createTelemetryStore({
    runtime: { getManifest: () => ({ version: ver }) },
    storage: { local: { async get() { return {}; }, async set() {} } },
  });
  await store.ingest({
    ...batch,
    deltas: {
      ...batch.deltas,
      getWatchPrefetched: 10,
      getWatchHits: 7,
      playerShieldRecoveries: 1,
    },
  });
  // Late flush after version bump with no session/nav/timings must not create a ghost version
  ver = '9.9.22';
  await store.ingest({ ts: Date.now(), newSession: false, deltas: { telemetrySilenced: 3 } });

  const report = await store.getReport();
  assert.equal(report.capabilities.longTask, false);
  assert.equal(report.capabilities.memory, true);
  assert.equal(report.byVersion['9.9.22'], undefined);
  assert.equal(report.byVersion['9.9.21'].hardResets, 1);
  assert.equal(report.byVersion['9.9.21'].recoveries, 1);
  assert.equal(report.byVersion['9.9.21'].peakDomNodes, 1450);
  assert.equal(report.byVersion['9.9.21'].peakJsHeapMB, 128);
  assert.equal(report.byVersion['9.9.21'].prefetchHitRates.getWatchPct, 70);

  collector.destroy();
});

test('telemetry-store retains and reports shortsCommentOpenMs timing bucket', async () => {
  const mod = loadTelemetryStoreModule();
  const store = mod.createTelemetryStore({
    runtime: { getManifest: () => ({ version: '9.9.23' }) },
    storage: { local: { async get() { return {}; }, async set() {} } },
  });
  await store.ingest({
    ts: Date.now(),
    newSession: true,
    timings: { shortsCommentOpenMs: [120, 180, 240] },
    deltas: {},
  });
  const report = await store.getReport();
  assert.equal(report.timings?.shortsCommentOpenMs?.count, 3);
  assert.equal(report.timings?.shortsCommentOpenMs?.p50Ms, 180);
});
