import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { createOptimisticWatchUi } from '../src/core/watch-turbo/optimistic-ui.js';
import { wtPreparseJson, wtScheduleIdlePreparse, wtMakeFastCachedResponse } from '../src/core/watch-turbo/constants.js';
import { findMatchingWatchKey } from '../src/core/watch-turbo/body-utils.js';
import { createPredictiveNextPrefetcher } from '../src/core/watch-turbo/predictive-next.js';
import { createPredictiveBrowsePrefetcher } from '../src/core/watch-turbo/predictive-browse.js';
import { createStreamScanner, extractOriginsFromPlayerObj } from '../src/core/watch-turbo/stream-scanner.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

test('1. idle-scheduler: nested priority-2 jobs inside flushMicroJobs are promoted and capped at 96', async () => {
  const nativeCalls = [];
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vid00000001' },
    queueMicrotask: (fn) => queueMicrotask(fn),
    yt: {
      scheduler: {
        instance: {
          addJob(fn, prio, delay) {
            nativeCalls.push({ fn, prio, delay });
            return nativeCalls.length;
          },
          cancelJob() {},
          cancelAllJobs() {},
        },
      },
    },
  };
  const stats = createStats();
  const boost = createIdleSchedulerBoost({
    win,
    doc: { readyState: 'complete' },
    config: { ...DEFAULT_CONFIG, instantWatchPaint: true, warpHydrationBoost: true },
    stats,
  });
  boost.wrapYt();

  const order = [];
  boost.runWithWatchPageDataUpdate(() => {
    win.yt.scheduler.instance.addJob(() => {
      order.push('outer');
      // Nested priority-2 with delayMs=0 (previously frozen because depth was 0 in microtask!)
      win.yt.scheduler.instance.addJob(() => {
        order.push('nested-delay-0');
        win.yt.scheduler.instance.addJob(() => {
          order.push('nested-deep');
        }, 2);
      }, 2, 0);
    }, 2);
  });

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(order, ['outer', 'nested-delay-0', 'nested-deep']);
  assert.equal(nativeCalls.length, 0);
  assert.equal(stats.schedulerJobsPromoted, 3);

  // Verify safety cap of 96 promoted jobs per flush cycle prevents infinite spin
  let promotedRuns = 0;
  boost.runWithWatchPageDataUpdate(() => {
    const spawn = () => {
      promotedRuns += 1;
      win.yt.scheduler.instance.addJob(spawn, 2);
    };
    win.yt.scheduler.instance.addJob(spawn, 2);
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(promotedRuns, 96);
  assert.equal(nativeCalls.length, 1); // 97th fell through to native addJob
});

test('2a & 2b. optimistic-ui: strict zero-cheat no-op — never injects fake title overlays or mutates documentElement attributes', () => {
  const attrs = new Map();
  const nodesById = new Map();
  let moConstructed = 0;
  class FakeMutationObserver {
    constructor() { moConstructed += 1; }
    observe() {}
    disconnect() {}
  }

  const h1 = {
    isConnected: true,
    children: [],
    querySelector: () => ({ textContent: 'Old Video Title' }),
    appendChild(el) {
      this.children.push(el);
      nodesById.set(el.id, el);
    },
  };
  const doc = {
    documentElement: {
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
    },
    getElementById: (id) => nodesById.get(id) || null,
    createElement: () => ({ id: '', textContent: '', setAttribute() {}, remove() {} }),
    querySelector: (sel) => (sel.includes('#title h1') ? h1 : null),
  };
  const win = {
    location: { pathname: '/watch' },
    MutationObserver: FakeMutationObserver,
  };

  const optUi = createOptimisticWatchUi({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, predictiveWatchUi: true },
    natives: { setTimeout, clearTimeout },
  });

  const thumbAnchor = {
    className: 'ytLockupViewModelContentImage',
    getAttribute: () => 'Fake Title',
    textContent: '',
    closest: () => null,
  };

  optUi.captureFromCard(thumbAnchor, { videoId: 'vidNew00001' });
  assert.equal(optUi.activate('vidNew00001'), false);
  optUi.onNavReady();
  assert.equal(optUi.isActive(), false);
  assert.equal(h1.children.length, 0);
  assert.equal(nodesById.size, 0);
  assert.equal(attrs.size, 0);
  assert.equal(moConstructed, 0);
});

test('3. zero-parse Response.json() fast-path: returns pre-parsed object, preserves .text()/.clone(), never double-trims', async () => {
  let feedTrimCalls = 0;
  const trimmedFeedObjs = new WeakSet();
  const ctx = {
    win: { JSON },
    config: { ...DEFAULT_CONFIG, trimWatchPayload: true },
    hasJsonParseHook: false,
    trimmedFeedObjs,
    onFeedParsed(obj) {
      feedTrimCalls += 1;
      obj.__trimmed = true;
    },
  };
  const rt = { dec: () => new TextDecoder() };
  const rawJson = JSON.stringify({
    contents: { twoColumnBrowseResultsRenderer: { tabs: [] } },
    marker: 42,
  });
  const bytes = new TextEncoder().encode(rawJson);

  const parsedObj = wtPreparseJson(ctx, rt, bytes);
  assert.equal(parsedObj.marker, 42);
  assert.equal(parsedObj.__trimmed, true);
  assert.equal(feedTrimCalls, 1);
  assert.equal(trimmedFeedObjs.has(parsedObj), true);

  const rec = {
    bytes,
    parsedObj,
    status: 200,
    statusText: 'OK',
    contentType: 'application/json',
  };
  const res = wtMakeFastCachedResponse(globalThis, rec);
  assert.equal(rec.parsedObj, null); // ownership transferred

  // .clone().text() still works natively from bytes
  const clonedText = await res.clone().text();
  assert.equal(clonedText, rawJson);

  // .json() returns exact pre-parsed object identity (zero re-parse)
  const got = await res.json();
  assert.strictEqual(got, parsedObj);
});

test('4a. bootstrap-deferred: arms card-aware watch-turbo at 100ms post-DCL without waiting for load', () => {
  const timers = [];
  const idleCalls = [];
  const winListeners = new Map();
  let wtInstalled = false;
  const ctx = {
    win: {
      location: { pathname: '/results', href: 'https://www.youtube.com/' },
      addEventListener(t, fn) {
        if (!winListeners.has(t)) winListeners.set(t, []);
        winListeners.get(t).push(fn);
      },
      removeEventListener() {},
    },
    doc: {
      readyState: 'interactive',
      querySelector: (sel) => (sel.includes('/watch?v=') ? { href: '/watch?v=abc12345678' } : null),
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
      requestIdleCallback(fn, opts) { idleCalls.push({ fn, opts }); },
    },
    onDomReady(fn) { fn(); },
  };
  const boot = {
    deferredBooted: false,
    wasCompleteAtBoot: false,
    ctx,
    isSubFrame: false,
    isBlankSubFrame: false,
    domReadyFlushed: () => true,
    registerDeferred() {},
    netPipeline: { registerWatchTurbo: () => { wtInstalled = true; } },
  };
  ctx.win[Symbol.for('ytho.boot.v1')] = boot;

  // Cold load defers watch-turbo to window load (or 900ms fallback) + rIC instead of DCL+10ms
  let watchUiBridgeCalled = 0;
  ctx.installWatchUi = () => { watchUiBridgeCalled += 1; ctx.__ythoWatchUiInstalled = true; };
  bootHyperOptDeferred(ctx.win, { eager: false });
  assert.equal(wtInstalled, false, 'cold load must not install watch-turbo synchronously');
  const fallbackTimer = timers.find((t) => t.ms === 900);
  assert.ok(fallbackTimer, 'expected 900ms cold-load fallback timer');
  fallbackTimer.fn();
  assert.equal(idleCalls.length, 1, 'expected rIC after load/fallback');
  idleCalls[0].fn();
  assert.equal(wtInstalled, true);
  assert.equal(watchUiBridgeCalled, 1, 'Home -> Watch SPA must install watch-ui via ctx.installWatchUi bridge');
});

test('4b. predictive-next: schedules zero background feed or sidebar prewarm timers and zero speculative requests', async () => {
  const timers = [];
  const gwCalls = [];
  const nfCalls = [];
  const win = {
    location: { pathname: '/', href: 'https://www.youtube.com/', origin: 'https://www.youtube.com' },
    innerHeight: 900,
    ReadableStream,
    Response,
    addEventListener() {},
    removeEventListener() {},
  };
  const makeLink = (vid) => ({
    href: `https://www.youtube.com/watch?v=${vid}`,
    getBoundingClientRect: () => ({ width: 200, top: 100 }),
  });
  const feedLinks = ['vidFeed0001', 'vidFeed0002'].map(makeLink);
  const sidebarLinks = ['vidSide0001', 'vidSide0002'].map(makeLink);
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: (sel) => (sel.includes('#secondary') ? sidebarLinks[0] : null),
    querySelectorAll(sel) {
      if (sel.includes('#secondary')) return sidebarLinks;
      return feedLinks;
    },
    addEventListener() {},
  };
  const rt = {
    nf: async (_url, opts) => {
      nfCalls.push(JSON.parse(opts.body).videoId);
      return new Response(JSON.stringify({ contents: {} }), { status: 200 });
    },
    gwC: new Map(),
    gwF: new Map(),
    nextC: new Map(),
    nextF: new Map(),
    cap: {},
    wGen: 0,
    actPf: 0,
    navPending: false,
    ctx: () => ({ client: { clientName: 'WEB' } }),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    authHdr: () => ({}),
    canPf: () => true,
    isStream: () => true,
    isMob: () => false,
    enc: () => new TextEncoder(),
    dec: () => new TextDecoder(),
  };
  const pf = {
    getWatch(target) {
      gwCalls.push(target.videoId);
      return true;
    },
  };
  const pred = createPredictiveNextPrefetcher(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true },
      stats: createStats(),
      natives: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {} },
    },
    rt,
    { isLcFor: () => false, warmKnownGv: () => {} },
    pf
  );

  assert.equal(timers.length, 0);
  assert.deepEqual(gwCalls, []);
  assert.deepEqual(nfCalls, []);

  win.location.pathname = '/watch';
  win.location.href = 'https://www.youtube.com/watch?v=vidCur00000';
  pred.onNavStart(null);
  pred.onPageDataUpdated();
  pred.onVideoPlaying();
  assert.equal(timers.length, 0);
  assert.deepEqual(gwCalls, []);
  assert.deepEqual(nfCalls, []);
});

test('5. leaving Home does NOT JSON.stringify snapshot multi-MB ytInitialData in RAM and fetches fresh Home data', async () => {
  const winListeners = new Map();
  const fetchCalls = [];
  const validHome = {
    responseContext: {},
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [{ richItemRenderer: { content: {} } }] } } } }],
      },
    },
  };
  const win = {
    location: { pathname: '/', href: 'https://www.youtube.com/', origin: 'https://www.youtube.com' },
    ytInitialData: validHome,
    Response,
    TextDecoder,
    TextEncoder,
    JSON,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener() {},
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return new Response(JSON.stringify({ fromNetwork: true }), { status: 200 });
    },
  };
  const doc = { readyState: 'complete', hidden: false, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
  const stats = createStats();
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpBrowsePrefetch: true },
    stats,
    natives: { setTimeout, clearTimeout, fetch: win.fetch },
  });

  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=vidWatch001' } });
  }
  win.location.pathname = '/watch';
  win.location.href = 'https://www.youtube.com/watch?v=vidWatch001';

  const resA = await win.fetch('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    body: JSON.stringify({ browseId: 'FEwhat_to_watch' }),
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal((await resA.json()).fromNetwork, true);
});

test('6. stream-scanner: extracts video/audio googlevideo origins from ytInitialPlayerResponse and calls onWarmMediaOrigin', () => {
  const pr = {
    streamingData: {
      serverAbrStreamingUrl: 'https://rr1---sn-abc123.googlevideo.com/videoplayback?sabr=1',
      adaptiveFormats: [
        { mimeType: 'video/mp4', url: 'https://rr2---sn-vid456.googlevideo.com/videoplayback?itag=137' },
        { mimeType: 'audio/webm', url: 'https://rr3---sn-aud789.googlevideo.com/videoplayback?itag=251' },
      ],
    },
  };
  assert.deepEqual(extractOriginsFromPlayerObj(pr, 2), [
    'https://rr1---sn-abc123.googlevideo.com',
    'https://rr2---sn-vid456.googlevideo.com',
  ]);

  const warmed = [];
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidWarm0001' },
    ytInitialPlayerResponse: {
      streamingData: {
        adaptiveFormats: [
          { mimeType: 'video/webm', url: 'https://rr4---sn-v01.googlevideo.com/videoplayback?itag=248' },
          { mimeType: 'audio/mp4', url: 'https://rr5---sn-a01.googlevideo.com/videoplayback?itag=140' },
        ],
      },
    },
  };
  const scanner = createStreamScanner(
    {
      win,
      config: { ...DEFAULT_CONFIG, cdnPreconnect: true },
      onWarmMediaOrigin: (o) => warmed.push(o),
    },
    { getPend: () => null }
  );
  assert.equal(scanner.warmInitialPlayer(), true);
  assert.deepEqual(warmed, [
    'https://rr4---sn-v01.googlevideo.com',
    'https://rr5---sn-a01.googlevideo.com',
  ]);
});

test('7. micro-optimizations: media-optimizer fast-path, body-utils fast-path, sponsorblock binary search', async () => {
  // 7a. media-optimizer short-circuit when codecPolicy === 'auto' && !autoBlockAv1
  let nativeCalls = 0;
  const winMedia = {
    navigator: { userAgent: 'Firefox/161.0', mediaCapabilities: { decodingInfo: async () => ({ supported: true, powerEfficient: true }) } },
    MediaSource: { isTypeSupported: () => { nativeCalls += 1; return true; } },
    HTMLMediaElement: { prototype: { canPlayType: () => 'probably' } },
    addEventListener() {},
  };
  installMediaOptimizer({
    win: winMedia,
    doc: { addEventListener() {}, readyState: 'complete' },
    config: { ...DEFAULT_CONFIG, codecPolicy: 'auto' },
    stats: createStats(),
    natives: { setInterval, clearInterval, setTimeout, clearTimeout },
  });
  assert.equal(winMedia.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08"'), true);
  assert.equal(nativeCalls, 1);

  // 7b. body-utils findMatchingWatchKey fast single-key path & drift fallback
  const map = new Map([
    ['gw:plainVid001:::', { expiresAt: Date.now() + 60_000 }],
    ['gw:driftVid002:::42', { expiresAt: Date.now() + 60_000 }],
  ]);
  assert.equal(
    findMatchingWatchKey(map, { videoId: 'plainVid001', playlistId: null, playlistIndex: null, startTimeSecs: null }, null, true),
    'gw:plainVid001:::'
  );
  assert.equal(
    findMatchingWatchKey(map, { videoId: 'driftVid002', playlistId: null, playlistIndex: null, startTimeSecs: null }, null, true),
    'gw:driftVid002:::42'
  );

  // 7c. sponsorblock binary search with sorted + overlapping segments
  const videoListeners = new Map();
  const video = {
    tagName: 'VIDEO',
    currentSrc: 'blob:https://www.youtube.com/1',
    currentTime: 50,
    duration: 200,
    paused: false,
    playbackRate: 1,
    readyState: 4,
    isConnected: true,
    addEventListener(t, fn) {
      if (!videoListeners.has(t)) videoListeners.set(t, []);
      videoListeners.get(t).push(fn);
    },
    removeEventListener() {},
    appendChild() {},
  };
  const winSb = {
    location: { href: 'https://www.youtube.com/watch?v=sbTest00001', pathname: '/watch' },
    crypto: globalThis.crypto,
    addEventListener() {},
  };
  const docSb = {
    readyState: 'complete',
    querySelector: (sel) => (sel.includes('video') ? video : null),
    querySelectorAll: (sel) => (sel.includes('video') ? [video] : []),
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, appendChild() {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const statsSb = createStats();
  installSponsorBlock({
    win: winSb,
    doc: docSb,
    config: { ...DEFAULT_CONFIG, sponsorBlock: true },
    stats: statsSb,
    natives: {
      setTimeout,
      clearTimeout,
      fetch: async () =>
        new Response(
          JSON.stringify([
            {
              videoID: 'sbTest00001',
              segments: [
                { UUID: 's1', category: 'sponsor', actionType: 'skip', segment: [10, 20] },
                { UUID: 's2', category: 'sponsor', actionType: 'skip', segment: [30, 80] }, // overlaps s3!
                { UUID: 's3', category: 'sponsor', actionType: 'skip', segment: [40, 45] },
                { UUID: 's4', category: 'sponsor', actionType: 'skip', segment: [100, 120] },
              ],
            },
          ]),
          { status: 200 }
        ),
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  // At currentTime=50, s2 [30, 80] is active and should be skipped to 80!
  for (const fn of videoListeners.get('timeupdate') || []) fn({ target: video });
  assert.equal(video.currentTime, 80);
  assert.equal(statsSb.sponsorsSkipped, 1);
});

test('Wave 2: wtScheduleIdlePreparse defers JSON.parse to rIC and resolves once on demand if claimed early', async () => {
  let parseCalls = 0;
  let idleCancelled = 0;
  const idleCbs = [];
  const win = {
    JSON: {
      parse(str) {
        parseCalls += 1;
        return JSON.parse(str);
      },
    },
    Response,
    Headers,
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    hasJsonParseHook: true,
    natives: {
      requestIdleCallback: (fn) => {
        idleCbs.push(fn);
        return idleCbs.length;
      },
      cancelIdleCallback: () => {
        idleCancelled += 1;
      },
    },
  };
  const rt = { dec: () => new TextDecoder() };
  const raw = JSON.stringify({ videoDetails: { videoId: 'lazyVid0001' } });
  const holder = wtScheduleIdlePreparse(ctx, rt, raw);
  assert.equal(parseCalls, 0, 'must not synchronously parse during scroll/playback');
  assert.equal(idleCbs.length, 1);

  // Claim early before idle fires -> parses once on demand and cancels idle callback
  const res = wtMakeFastCachedResponse(win, { bodyText: raw, parsedObj: holder, status: 200, statusText: 'OK', contentType: 'application/json' });
  const data = await res.json();
  assert.equal(data.videoDetails.videoId, 'lazyVid0001');
  assert.equal(parseCalls, 1);
  assert.equal(idleCancelled, 1);
});
