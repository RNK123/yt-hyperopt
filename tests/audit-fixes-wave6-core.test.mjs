import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installDeferredFullscreen } from '../src/core/polymer-optimizer/fullscreen.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';

function makeEventTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) {
      let arr = listeners.get(type);
      if (!arr) {
        arr = [];
        listeners.set(type, arr);
      }
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatch(type, ev = {}) {
      const arr = listeners.get(type);
      if (!arr) return;
      for (const fn of [...arr]) fn(ev);
    },
  };
}

test('watch-turbo yt-navigate-start handles non-string ev.detail.url without throwing', () => {
  const winTarget = makeEventTarget();
  const docTarget = makeEventTarget();
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/', origin: 'https://www.youtube.com' },
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    setTimeout,
    clearTimeout,
    performance: { now: () => 100 },
    navigator: {},
    fetch: async () => new Response('{}', { status: 200 }),
  };
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  let warmCalled = 0;
  const ctx = {
    win,
    doc,
    config: { enabled: true, warpWatchPrefetch: true, warpBrowsePrefetch: false },
    stats: {
      prefetchHits: 0,
      prefetchMisses: 0,
      schedulerJobsPromoted: 0,
      browsePrefetches: 0,
      watchPrefetches: 0,
    },
    natives: { fetch: win.fetch, setTimeout, clearTimeout },
    onWarmPlayerAssets: () => {
      warmCalled += 1;
    },
  };
  installWatchTurbo(ctx);
  assert.doesNotThrow(() => {
    winTarget.dispatch('yt-navigate-start', { detail: { url: { invalid: true } } });
  });
  assert.doesNotThrow(() => {
    winTarget.dispatch('yt-navigate-start', { detail: { url: 12345 } });
  });
  // Verify on /watch with empty/non-string url, wtIsWatchOrLivePath still triggers nav handling
  win.location.pathname = '/watch';
  win.location.href = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  assert.doesNotThrow(() => {
    winTarget.dispatch('yt-navigate-start', { detail: { url: {} } });
  });
  assert.ok(warmCalled >= 1);
});

test('idle-scheduler cancelJob uses O(1) lookup, skips cancelled rehomed jobs, and evicts oldest at 256 cap', () => {
  const src = fs.readFileSync(
    new URL('../src/core/watch-turbo/idle-scheduler.js', import.meta.url),
    'utf8',
  );
  const uiSliceSrc = fs.readFileSync(
    new URL('../src/core/watch-turbo/idle-ui-slice.js', import.meta.url),
    'utf8',
  );
  assert.ok(!/microIds\.indexOf\(/.test(src), 'microIds.indexOf should be removed');
  assert.ok(!/uiHighIds\.indexOf\(/.test(src), 'uiHighIds.indexOf should be removed');
  assert.ok(!/uiSliceIds\.indexOf\(/.test(src), 'uiSliceIds.indexOf should be removed');
  assert.ok(/rehomed\.size\s*>=\s*(?:256|WT_IDLE_MAX_TRACKED_IDS)/.test(uiSliceSrc), 'rehomedJobIds should evict oldest at cap');

  const winTarget = makeEventTarget();
  const microtasks = [];
  let nowVal = 1000;
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    performance: { now: () => nowVal },
    queueMicrotask: (fn) => microtasks.push(fn),
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    setTimeout: (fn) => {
      return setTimeout(fn, 0);
    },
    clearTimeout,
  };
  const ctx = {
    win,
    doc: { readyState: 'complete', addEventListener() {}, removeEventListener() {} },
    config: { enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats: { schedulerJobsPromoted: 0 },
    natives: { setTimeout, clearTimeout },
  };
  const boost = createIdleSchedulerBoost(ctx);
  const nativeCalls = [];
  const cancelledNatIds = [];
  let natSeq = 1;
  const sched = {
    addJob(fn, prio) {
      const id = natSeq++;
      nativeCalls.push({ id, fn, prio });
      return id;
    },
    cancelJob(id) {
      cancelledNatIds.push(id);
    },
    cancelAllJobs() {},
  };
  win.yt = { scheduler: { instance: sched } };
  boost.wrapYt();

  // Trigger micro cancel (SPA watch nav + watch page-data update promotes to micro queue)
  boost.markNavStart();
  boost.boost(2500);
  let ranCancelledMicro = false;
  let ranKeptMicro = false;
  let m1 = 0;
  let m2 = 0;
  boost.runWithWatchPageDataUpdate(() => {
    m1 = sched.addJob(() => { ranCancelledMicro = true; }, 1, 0);
    m2 = sched.addJob(() => { ranKeptMicro = true; }, 1, 0);
  });
  assert.ok(m1 < 0 && m2 < 0, 'promoted jobs should get negative synthetic ids');
  sched.cancelJob(m1);
  while (microtasks.length > 0) microtasks.shift()();
  assert.equal(ranCancelledMicro, false);
  assert.equal(ranKeptMicro, true);

  // Rehome >256 uiSlice jobs and verify 256th/last rehomed job can still be cancelled
  const synIds = [];
  boost.runWithWatchUiUpdate(() => {
    for (let i = 0; i < 256; i++) {
      synIds.push(sched.addJob(() => {}, 1, 0));
    }
  });
  assert.ok(synIds.every((id) => id < 0), 'all 256 uiSlice jobs should get negative synthetic ids');
  const cancelledBeforeRehome = synIds[0];
  sched.cancelJob(cancelledBeforeRehome);
  const nativeBefore = nativeCalls.length;
  // Calling markNavStart rehomes queued uiSlice jobs onto native scheduler
  boost.markNavStart();
  assert.equal(nativeCalls.length, nativeBefore + 255, 'cancelled job must not be rehomed');
  const lastRehomedSynId = synIds[255];
  const natBeforeCancel = cancelledNatIds.length;
  sched.cancelJob(lastRehomedSynId);
  assert.equal(cancelledNatIds.length, natBeforeCancel + 1, 'last rehomed job must be cancellable');
});

test('prefetch runWatchTextPrefetch guards synchronous throw from rt.nf without leaking actPf', () => {
  let fetchCalled = 0;
  const rt = {
    wGen: 1,
    actPf: 0,
    cap: { apiUrl: 'https://www.youtube.com/youtubei/v1/next' },
    nextC: new Map(),
    nextF: new Map(),
    authHdr: () => ({}),
    ctx: () => ({ client: { clientName: 'WEB', clientVersion: '2.0' } }),
    apiUrl: () => 'https://www.youtube.com/youtubei/v1/next',
    canStart: () => true,
    curVid: () => 'CURRENT_ID',
    nf: () => {
      fetchCalled += 1;
      throw new Error('sync fetch boom');
    },
  };
  const ctx = {
    win: { location: { href: 'https://www.youtube.com/watch?v=CURRENT_ID' } },
    config: { enabled: true, warpWatchPrefetch: true },
    stats: {},
    hasJsonParseHook: false,
  };
  const pf = createWatchTurboPrefetcher(ctx, rt, {});
  assert.doesNotThrow(() => {
    pf.next({ videoId: 'NEXT_VIDEO_1' }, { urgent: true });
  });
  assert.equal(fetchCalled, 1);
  assert.equal(rt.actPf, 0);
  assert.equal(rt.nextF.size, 0);
});

test('cold-feed yt-navigate-start clears lastColdContainers and isolates throwing pump restores', () => {
  const src = fs.readFileSync(
    new URL('../src/core/polymer-optimizer/cold-feed.js', import.meta.url),
    'utf8',
  );
  const navIdx = src.indexOf("onSharedEvent(win, 'yt-navigate-start'");
  assert.ok(navIdx !== -1);
  const block = src.slice(navIdx, navIdx + 700);
  assert.ok(block.includes('lastColdContainers.clear()'), 'lastColdContainers must be cleared on yt-navigate-start');
  assert.ok(/for\s*\(\s*const pump of activePumps\s*\)\s*\{\s*try\s*\{/.test(block), 'pump restore must be wrapped in try/catch');
});

test('shorts-snap isStartAlignedSlide caches by slideEl rather than scroller', () => {
  const src = fs.readFileSync(
    new URL('../src/core/polymer-optimizer/shorts-snap-constants.js', import.meta.url),
    'utf8',
  );
  const fnIdx = src.indexOf('isStartAlignedSlide(');
  assert.ok(fnIdx !== -1);
  const fnBody = src.slice(fnIdx, fnIdx + 600);
  assert.ok(fnBody.includes('snapAlignCache.get(slideEl)'), 'cache lookup must use slideEl');
  assert.ok(fnBody.includes('snapAlignCache.set(slideEl, { gen: resizeGen, isStart'), 'cache write must use slideEl');
  assert.ok(!fnBody.includes('snapAlignCache.get(scroller)'), 'cache lookup must not use scroller');
  assert.ok(typeof installDeferredShortsSnap === 'function');
});

test('fullscreen syncShortsRoute intentionally allows missing pathname while rejecting non-Shorts paths', () => {
  const src = fs.readFileSync(
    new URL('../src/core/polymer-optimizer/fullscreen.js', import.meta.url),
    'utf8',
  );
  assert.ok(
    src.includes("cachedIsShortsRoute = !isStr(p) || p.startsWith('/shorts/');"),
    'syncShortsRoute must allow missing pathname for minimal contexts while rejecting non-Shorts string paths',
  );
  assert.ok(typeof installDeferredFullscreen === 'function');
});

test('ytcfg-patcher deferred cold-boot go() re-resolves live WEB_PLAYER_CONTEXT_CONFIGS', () => {
  const docTarget = makeEventTarget();
  const winTarget = makeEventTarget();
  const staleWpcc = {
    WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH: {
      serializedExperimentFlags: 'html5_deprecate_adservice=false',
    },
  };
  const liveWpcc = {
    WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH: {
      serializedExperimentFlags: 'html5_deprecate_adservice=false',
    },
  };
  const store = {
    WEB_PLAYER_CONTEXT_CONFIGS: staleWpcc,
  };
  const win = {
    location: { pathname: '/' },
    ytcfg: {
      d: () => store,
      set() {},
    },
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
  };
  const doc = {
    readyState: 'loading',
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
  };
  const ctx = {
    win,
    doc,
    config: { enabled: true, patchYtcfg: true, disableAmbientMode: true, silenceTelemetry: true },
    stats: { ytcfgFlagsPatched: 0 },
  };
  installYtcfgPatcher(ctx);
  // Replace WEB_PLAYER_CONTEXT_CONFIGS before DOMContentLoaded fires
  store.WEB_PLAYER_CONTEXT_CONFIGS = liveWpcc;
  docTarget.dispatch('DOMContentLoaded');
  // Live config must be patched (enableCsiLogging set to false), stale left untouched
  assert.equal(liveWpcc.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH.enableCsiLogging, false);
  assert.equal(staleWpcc.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH.enableCsiLogging, undefined);
});

test('page-load-accelerator attachPreconnect enforces MAX_PRECONNECT_ENTRIES when all entries are static', () => {
  const appended = [];
  let liveCount = 0;
  const head = {
    appendChild(el) {
      appended.push(el);
      liveCount += 1;
    },
  };
  const doc = {
    readyState: 'complete',
    head,
    documentElement: head,
    createElement: (tag) => ({
      tag,
      rel: '',
      href: '',
      crossOrigin: '',
      remove() {
        liveCount -= 1;
      },
    }),
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
  };
  const win = {
    location: { origin: 'https://www.youtube.com', pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  const ctx = {
    win,
    doc,
    config: { enabled: true, cdnPreconnect: true, deferFonts: false },
    stats: { preconnectsInjected: 0 },
    natives: { setTimeout, clearTimeout },
  };
  const api = installPageLoadAccelerator(ctx);
  // Try injecting 15 additional dynamic preconnects after static ones
  for (let i = 0; i < 15; i++) {
    api.injectPreconnect(`https://example-${i}.googlevideo.com`);
  }
  assert.ok(liveCount <= 10, `expected <= 10 live preconnect links, got ${liveCount}`);
});

test('raw-json ptRangeMatchesAdPanel intentionally preserves g flag for lastIndex search', () => {
  const src = fs.readFileSync(
    new URL('../src/core/payload-trimmer/raw-json-utils.js', import.meta.url),
    'utf8',
  );
  assert.ok(
    src.includes("export const AD_PANEL_G_RE = new RegExp(AD_PANEL_RE.source, 'g');"),
    'AD_PANEL_G_RE must keep g flag so lastIndex = start is honored by exec()',
  );
});
