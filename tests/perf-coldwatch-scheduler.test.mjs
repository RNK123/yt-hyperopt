import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { buildExperimentFlags, buildPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';
import { attachWatchTurboInteractions } from '../src/core/watch-turbo/interactions.js';
import { createColdLoadPreloader } from '../src/core/page-load-accelerator/cold-preload.js';

test('ytcfg-patcher: removes cold player/preload deferral flags and defers secondary WPCC configs on cold /watch', () => {
  const cfg = { ...DEFAULT_CONFIG, enabled: true, patchYtcfg: true };
  const exp = buildExperimentFlags(cfg);
  assert.equal(exp.web_watch_dom_mutation_optimization, true);
  assert.equal('web_prefetch_preload_video' in exp, false);

  const playerMap = buildPlayerFlagOverrideMap(cfg);
  assert.equal(playerMap.get('web_player_defer_modules'), undefined);
  assert.equal(playerMap.get('html5_defer_modules_on_ads_only'), undefined);
  assert.equal(playerMap.get('web_prefetch_preload_video'), undefined);
  assert.equal(playerMap.get('html5_preload_ads'), 'false');

  const docListeners = new Map();
  const doc = {
    readyState: 'loading',
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener(type) {
      docListeners.delete(type);
    },
  };
  const store = {
    EXPERIMENT_FLAGS: {},
    WEB_PLAYER_CONTEXT_CONFIGS: {
      WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: { serializedExperimentFlags: 'a=1' },
      WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_CHANNEL_TRAILER: { serializedExperimentFlags: 'b=2' },
    },
  };
  const win = {
    location: { pathname: '/watch', search: '?v=abc12345678', href: 'https://www.youtube.com/watch?v=abc12345678' },
    addEventListener() {},
    removeEventListener() {},
    ytcfg: { data_: store, d: () => store, get: (k) => store[k], set() {} },
  };
  installYtcfgPatcher({ win, doc, config: cfg, stats: createStats() });

  // Primary watch config patched synchronously; secondary trailer config deferred until DCL
  assert.ok(store.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH.serializedExperimentFlags.includes('html5_preload_ads=false'));
  assert.equal(store.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_CHANNEL_TRAILER.serializedExperimentFlags, 'b=2');

  docListeners.get('DOMContentLoaded')?.();
  assert.ok(store.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_CHANNEL_TRAILER.serializedExperimentFlags.includes('html5_preload_ads=false'));
});

test('idle-scheduler: flushMicroJobs enforces 4ms budget, spills remainder to uiHighFns in FIFO order, and supports cancelJob', async () => {
  let now = 0;
  const microQueue = [];
  const sliceTimers = [];
  const win = {
    location: { pathname: '/watch' },
    performance: { now: () => now },
    queueMicrotask: (fn) => microQueue.push(fn),
    setTimeout: (fn) => {
      sliceTimers.push(fn);
      return sliceTimers.length;
    },
    clearTimeout() {},
    addEventListener() {},
    yt: {
      scheduler: {
        instance: {
          addJob(fn) {
            fn();
            return 999;
          },
          cancelJob() {},
          cancelAllJobs() {},
        },
      },
    },
  };
  const doc = { readyState: 'complete', addEventListener() {} };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats: createStats(),
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
  };
  const boost = createIdleSchedulerBoost(ctx);
  ctx.wrapYtScheduler();
  boost.markNavStart();

  const order = [];
  const ids = [];
  boost.runWithWatchPageDataUpdate(() => {
    const inst = win.yt.scheduler.instance;
    for (let i = 0; i < 8; i++) {
      const idx = i;
      ids.push(inst.addJob(() => {
        order.push(idx);
        now += 2;
      }, 3, 0));
    }
  });

  // Drain the single microtask flush: with 2ms per job and 4ms budget, only 2 jobs run synchronously
  assert.equal(microQueue.length, 1);
  microQueue.shift()();
  assert.deepEqual(order, [0, 1], 'flushMicroJobs must stop at 4ms budget and spill remaining jobs');
  assert.ok(sliceTimers.length >= 1, 'spilled jobs must schedule cooperative uiHighFns slice');

  // Cancel spilled job #4 before slices run
  win.yt.scheduler.instance.cancelJob(ids[4]);

  // Drain cooperative slices
  while (sliceTimers.length > 0) {
    sliceTimers.shift()();
  }
  assert.deepEqual(order, [0, 1, 2, 3, 5, 6, 7], 'spilled jobs must preserve FIFO order and honor cancelJob');
});

test('bootstrap-deferred: cold /watch preserves early domRecovery, stages WatchTurbo >=2500ms/playing, and slices Phase A on hover', () => {
  let now = 0;
  const scheduled = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const addTo = (map, type, fn) => {
    const arr = map.get(type) || [];
    arr.push(fn);
    map.set(type, arr);
  };
  const doc = {
    readyState: 'loading',
    head: { children: [], appendChild() {} },
    body: { appendChild() {} },
    documentElement: { classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {} },
    createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, appendChild() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t, fn) => addTo(docListeners, t, fn),
    removeEventListener() {},
  };
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/watch?v=abc12345678', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=abc12345678' },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/135.0', connection: { saveData: false } },
    performance: { now: () => now },
    setTimeout: (fn, ms) => {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const entry = scheduled.find((e) => e.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval: () => 1,
    clearInterval() {},
    addEventListener: (t, fn) => addTo(winListeners, t, fn),
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, init) { this.type = t; this.detail = init?.detail; } },
    dispatchEvent() {},
  };
  win.top = win;
  win.self = win;
  win.window = win;

  bootHyperOpt(win, { skipDeferred: true });
  bootHyperOptDeferred(win, { eager: false });

  // No 900ms cold-watch fallback timer; uses >=2500ms fallback instead
  assert.equal(scheduled.some((e) => e.ms === 900), false, 'cold /watch must not use 900ms fallback');
  assert.ok(scheduled.some((e) => e.ms >= 2500), 'cold /watch must stage media/turbo with >=2500ms fallback');

  // Fire DOMContentLoaded: armWatchTurboEarly on cold /watch also stages >=2500ms (not 900ms)
  doc.readyState = 'interactive';
  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
  assert.equal(scheduled.some((e) => e.ms === 900), false, 'cold /watch armWatchTurboEarly must not use 900ms fallback');
  assert.ok(scheduled.filter((e) => e.ms >= 2500).length >= 2, 'cold /watch must stage both media optimizer and WatchTurbo with >=2500ms fallback');

  // Triggering pointerover runs WatchTurbo first and schedules remaining Phase A steps via setTimeout(0)
  const beforeSliceCount = scheduled.filter((e) => e.ms === 0).length;
  const hoverFns = winListeners.get('pointerover') || [];
  assert.ok(hoverFns.length >= 1);
  hoverFns[0]({ pointerType: 'mouse' });
  const afterSliceCount = scheduled.filter((e) => e.ms === 0).length;
  assert.ok(afterSliceCount > beforeSliceCount, 'pointerover must slice remaining Phase A steps across macrotasks');
});

test('dom-recovery: skips getStatsForNerds on benign toasts, skips leaf/non-element scans, and skips redundant attachScopedObservers scans', () => {
  let statsCalls = 0;
  let docQueryCalls = 0;
  let lazyQueryCalls = 0;
  let popupQsaCalls = 0;
  const observers = [];

  const popupHost = { isConnected: true, contains: () => false, querySelectorAll: () => [] };
  const snackHost = { isConnected: true, querySelectorAll: () => [] };
  const flexyHost = { isConnected: true, hasAttribute: () => false };

  const doc = {
    body: { isConnected: true },
    querySelector(sel) {
      docQueryCalls += 1;
      if (sel === 'ytd-popup-container') return popupHost;
      if (sel === 'snackbar-container') return snackHost;
      if (sel === 'ytd-watch-flexy') return flexyHost;
      return null;
    },
    querySelectorAll: () => [],
  };
  const win = {
    MutationObserver: class {
      constructor(cb) { this.cb = cb; observers.push(this); }
      observe(target) { this.target = target; }
      disconnect() {}
    },
  };
  const player = {
    getStatsForNerds() {
      statsCalls += 1;
      return { resolution: '0x0', buffer_health_seconds: '0.00' };
    },
    getPlayerStateObject: () => ({ isBuffering: true }),
    querySelector: () => null,
  };
  const env = {
    isActive: () => true,
    isOn: () => true,
    watch: () => ({ player, videoId: 'abc12345678' }),
    vidState: () => ({ patchedOnce: false, idx: 0, lastPatchedIdx: -1 }),
  };
  const recovery = createShieldDomRecovery({ win, doc, stats: createStats(), natives: {} }, env);

  // 1) Benign toast: zero getStatsForNerds calls
  const benignTitle = { textContent: 'Added to Watch Later', closest: () => ({ style: {}, getAttribute: () => null }) };
  recovery.scanSnack({ querySelectorAll: () => [benignTitle] });
  assert.equal(statsCalls, 0, 'benign toast must not call getStatsForNerds');

  // 2) Interruption toast (even with 2 matching titles): getStatsForNerds called at most once
  const makeContainer = () => ({
    style: { display: '', setProperty(k, v) { this[k] = v; } },
    setAttribute() {},
    getAttribute: () => null,
  });
  const bad1 = { textContent: 'Experiencing interruptions? Find out why', closest: () => makeContainer() };
  const bad2 = { textContent: 'Experiencing interruptions?', closest: () => makeContainer() };
  recovery.scanSnack({ querySelectorAll: () => [bad1, bad2] });
  assert.equal(statsCalls, 1, 'matched interruption toasts must invoke isPlayerStalledAtStart once per scan');

  // 3) attachScopedObservers fast-path when all 3 hosts are connected
  recovery.attachObs();
  const afterFirstAttach = docQueryCalls;
  recovery.attachObs();
  assert.equal(docQueryCalls, afterFirstAttach, 'attachScopedObservers must skip doc.querySelector when all hosts are connected');

  // 4) observePopupContainer skips querySelectorAll on text nodes and leaf elements
  const popupObs = observers.find((o) => o.target === popupHost);
  assert.ok(popupObs);
  const textNode = { nodeType: 3, querySelectorAll() { popupQsaCalls += 1; return []; } };
  const leafSpan = { nodeType: 1, tagName: 'SPAN', className: 'plain', childElementCount: 0, matches: () => false, querySelectorAll() { popupQsaCalls += 1; return []; } };
  popupObs.cb([{ target: popupHost, addedNodes: [textNode, leafSpan], removedNodes: [] }]);
  assert.equal(popupQsaCalls, 0, 'observePopupContainer must not run querySelectorAll on text or leaf nodes');

  // 5) watchLazyHostRoot skips querySelector on leaf nodes
  const doc2 = {
    body: { isConnected: true },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const obs2 = [];
  const win2 = {
    MutationObserver: class {
      constructor(cb) { this.cb = cb; obs2.push(this); }
      observe(target) { this.target = target; }
      disconnect() {}
    },
  };
  const rec2 = createShieldDomRecovery({ win: win2, doc: doc2, stats: createStats(), natives: {} }, env);
  rec2.attachObs();
  const lazyObs = obs2.find((o) => o.target === doc2.body);
  assert.ok(lazyObs);
  lazyObs.cb([{
    addedNodes: [
      { nodeType: 3, querySelector() { lazyQueryCalls += 1; return null; } },
      { nodeType: 1, tagName: 'DIV', className: 'leaf', childElementCount: 0, querySelector() { lazyQueryCalls += 1; return null; } },
    ],
  }]);
  assert.equal(lazyQueryCalls, 0, 'watchLazyHostRoot must skip querySelector on non-element and leaf nodes');
});

test('interactions: pointerover bails immediately on non-/shorts links with zero URL parsing', () => {
  const docListeners = new Map();
  const timers = [];
  const pfShortsCalls = [];
  const doc = {
    readyState: 'complete',
    addEventListener(type, fn) {
      const arr = docListeners.get(type) || [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
    removeEventListener() {},
  };
  const win = {
    location: { origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=cur00000001' },
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
    stats: createStats(),
    natives: {
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
    },
  };
  const rt = { navVid: () => null, pfShortsSeq: () => {} };
  const pf = { shorts: (target) => pfShortsCalls.push(target?.videoId) };
  attachWatchTurboInteractions(ctx, rt, pf, { markNavStart() {} });

  const pointerover = docListeners.get('pointerover')?.[0];
  assert.ok(pointerover);

  // Hovering a /watch sidebar link should bail before URL parsing or timer scheduling
  const watchAnchor = { tagName: 'A', href: 'https://www.youtube.com/watch?v=side0000001', closest: () => watchAnchor };
  const OrigURL = globalThis.URL;
  let urlConstructs = 0;
  globalThis.URL = class extends OrigURL {
    constructor(...args) {
      urlConstructs += 1;
      super(...args);
    }
  };
  try {
    pointerover({ pointerType: 'mouse', target: watchAnchor });
    assert.equal(urlConstructs, 0, 'non-/shorts pointerover must construct zero URLs');
    assert.equal(timers.length, 0, 'non-/shorts pointerover must not schedule hover timer');

    const shortsAnchor = { tagName: 'A', href: 'https://www.youtube.com/shorts/abcDEF12345', closest: () => shortsAnchor };
    pointerover({ pointerType: 'mouse', target: shortsAnchor });
    assert.equal(timers.length, 1);
    timers[0].fn();
    assert.deepEqual(pfShortsCalls, ['abcDEF12345']);
  } finally {
    globalThis.URL = OrigURL;
  }
});

test('cold-preload: hasDomStaticAsset scans incrementally [prevLen..curLen), resets on shrink, and deduplicates full vs relative URLs', () => {
  let attrReads = 0;
  const makeScript = (src) => ({
    getAttribute(k) {
      if (k === 'src') { attrReads += 1; return src; }
      return null;
    },
  });
  const makeLink = (href) => ({
    getAttribute(k) {
      if (k === 'href') { attrReads += 1; return href; }
      return null;
    },
  });
  const appended = [];
  const scripts = [makeScript('https://www.youtube.com/s/desktop/aaa/base.js?v=1')];
  const headChildren = [makeLink('/s/desktop/aaa/style.css?v=1')];
  const doc = {
    readyState: 'loading',
    scripts,
    head: {
      children: headChildren,
      appendChild(el) { appended.push(el); headChildren.push(el); },
    },
    createElement: () => ({
      setAttribute(k, v) { this[k] = v; },
      getAttribute(k) { return this[k] || null; },
    }),
  };
  const win = { navigator: { connection: { saveData: false } } };
  const preloader = createColdLoadPreloader({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, cdnPreconnect: true },
    stats: createStats(),
  });

  // First check scans scripts[0] (1 read) and matches root-relative path against full URL
  assert.equal(preloader.injectAssetPreload('script', '/s/desktop/aaa/base.js'), null);
  assert.equal(attrReads, 1);

  // Append a second script: only index 1 should be scanned (1 additional read, NOT 2)
  scripts.push(makeScript('/s/desktop/aaa/network.js'));
  assert.equal(preloader.injectAssetPreload('script', 'https://www.youtube.com/s/desktop/aaa/network.js'), null);
  assert.equal(attrReads, 2, 'incremental scan must only read newly appended script index');

  // Shrink scripts array: cache resets and allows preloading removed script
  scripts.length = 0;
  const link = preloader.injectAssetPreload('script', '/s/desktop/aaa/new.js');
  assert.ok(link, 'shrinking scripts length must reset cache cleanly');
  assert.equal(appended.length, 1);
});

test('idle-scheduler: cold /watch respects schedThreshold >= 4 while preserving SPA boost and post-startup promotion', () => {
  const microQueue = [];
  const sliceTimers = [];
  const nativeCalls = [];
  const win = {
    location: { pathname: '/watch' },
    performance: { now: () => 0 },
    queueMicrotask: (fn) => microQueue.push(fn),
    setTimeout: (fn) => {
      sliceTimers.push(fn);
      return sliceTimers.length;
    },
    clearTimeout() {},
    addEventListener() {},
    yt: {
      scheduler: {
        instance: {
          addJob(_fn, prio, delayMs) {
            nativeCalls.push({ prio, delayMs });
            return 999;
          },
          setPriorityThreshold() {},
          enablePriorityThreshold() {},
          clearPriorityThreshold() {},
          cancelJob() {},
          cancelAllJobs() {},
        },
      },
    },
  };
  const doc = { readyState: 'loading', addEventListener() {} };
  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats,
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
  };
  const boost = createIdleSchedulerBoost(ctx);
  ctx.wrapYtScheduler();
  const inst = win.yt.scheduler.instance;

  // Cold /watch startup with YouTube player holding setPriorityThreshold(4)
  inst.setPriorityThreshold(4);
  let id1;
  boost.runWithWatchPageDataUpdate(() => {
    id1 = inst.addJob(() => {}, 3, 0);
  });
  let id2;
  boost.runWithWatchUiUpdate(() => {
    id2 = inst.addJob(() => {}, 2, 0);
  });
  assert.equal(id1, 999, 'cold /watch must defer watchPageDataUpdate jobs while schedThreshold >= 4');
  assert.equal(id2, 999, 'cold /watch must defer watchUiUpdate jobs while schedThreshold >= 4');
  assert.equal(nativeCalls.length, 2);
  assert.equal(stats.schedulerJobsPromoted, 0);

  // Post-startup: clearing threshold restores promotion on cold /watch
  inst.clearPriorityThreshold();
  let id3;
  boost.runWithWatchPageDataUpdate(() => {
    id3 = inst.addJob(() => {}, 3, 0);
  });
  let id4;
  boost.runWithWatchUiUpdate(() => {
    id4 = inst.addJob(() => {}, 2, 0);
  });
  assert.ok(id3 < 0, 'watchPageDataUpdate must promote once schedThreshold < 4');
  assert.ok(id4 < 0, 'watchUiUpdate must promote once schedThreshold < 4');
  assert.equal(stats.schedulerJobsPromoted, 2);

  // SPA navigation boost (navStartedAt > 0) stays intact even when schedThreshold >= 4
  inst.setPriorityThreshold(4);
  boost.markNavStart();
  const nativeCallsBeforeSpa = nativeCalls.length;
  let id5;
  boost.runWithWatchPageDataUpdate(() => {
    id5 = inst.addJob(() => {}, 3, 0);
  });
  let id6;
  boost.runWithWatchUiUpdate(() => {
    id6 = inst.addJob(() => {}, 2, 0);
  });
  assert.ok(id5 < 0, 'SPA nav boost must keep promoting watchPageDataUpdate jobs');
  assert.ok(id6 < 0, 'SPA nav boost must keep promoting watchUiUpdate jobs');
  assert.equal(stats.schedulerJobsPromoted, 4);
  assert.equal(nativeCalls.length, nativeCallsBeforeSpa, 'SPA nav boost jobs must not fall back to origAddJob');
});

test('bootstrap-deferred: onHoverInteraction detects synchronous scrollY jump and Phase A/B defer slices while scrolling', () => {
  const scheduled = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const addTo = (map, type, fn) => {
    const arr = map.get(type) || [];
    arr.push(fn);
    map.set(type, arr);
  };
  const doc = {
    readyState: 'loading',
    head: { children: [], appendChild() {} },
    body: { appendChild() {} },
    documentElement: { classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {} },
    createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, appendChild() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t, fn) => addTo(docListeners, t, fn),
    removeEventListener() {},
  };
  const win = {
    scrollY: 0,
    document: doc,
    location: { href: 'https://www.youtube.com/watch?v=def98765432', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=def98765432' },
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/136.0', connection: { saveData: false } },
    performance: { now: () => 0 },
    setTimeout: (fn, ms) => {
      const entry = { id: scheduled.length + 1, fn, ms, cleared: false };
      scheduled.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const entry = scheduled.find((e) => e.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval: () => 1,
    clearInterval() {},
    addEventListener: (t, fn) => addTo(winListeners, t, fn),
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, init) { this.type = t; this.detail = init?.detail; } },
    dispatchEvent() {},
  };
  win.top = win;
  win.self = win;
  win.window = win;

  bootHyperOpt(win, { skipDeferred: true });
  bootHyperOptDeferred(win, { eager: false });

  // Simulate synchronous window.scrollBy() before async scroll event fires
  const beforeZeroTimers = scheduled.filter((e) => e.ms === 0).length;
  win.scrollY = 450;
  const hoverFns = winListeners.get('pointerover') || [];
  assert.ok(hoverFns.length >= 1);
  hoverFns[0]({ pointerType: 'mouse' });
  const afterZeroTimers = scheduled.filter((e) => e.ms === 0).length;
  assert.equal(afterZeroTimers, beforeZeroTimers, 'onHoverInteraction must not mount Phase A synchronously after win.scrollY jump');
  const quietTimer = scheduled.find((e) => e.ms >= 200 && e.ms <= 300);
  assert.ok(quietTimer, 'onHoverInteraction must schedule scroll-quiet retry after synchronous scrollY change');

  // Fire scroll events (keeping activeScrollUntil > Date.now()) and trigger Phase B wakeup
  const scrollFns = winListeners.get('scroll') || [];
  assert.ok(scrollFns.length >= 2, 'scroll listeners should register tracker and Phase B wakeup');
  const beforePhaseBWake = scheduled.length;
  for (const fn of scrollFns) fn();
  const phaseBInitialTimer = scheduled.slice(beforePhaseBWake).find((e) => e.ms === 60);
  assert.ok(phaseBInitialTimer, 'Phase B post-scroll wakeup must wait 60ms before checking scroll-quiet period');

  // When the earlier hover quiet timer fires while activeScrollUntil is still in the future, it must reschedule >0ms
  const beforeRetry = scheduled.length;
  quietTimer.fn();
  const retryTimers = scheduled.slice(beforeRetry);
  assert.ok(retryTimers.length >= 1 && retryTimers[0].ms > 0, 'hover quiet callback must defer while scrolling');
  assert.equal(scheduled.filter((e) => e.ms === 0).length, beforeZeroTimers, 'must not schedule 0ms slice while activeScrollUntil > Date.now()');
});
