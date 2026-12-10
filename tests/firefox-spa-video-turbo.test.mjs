import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { createOptimisticWatchUi } from '../src/core/watch-turbo/optimistic-ui.js';
import { wtPreparseJson, wtMakeFastCachedResponse } from '../src/core/watch-turbo/constants.js';
import { findMatchingWatchKey } from '../src/core/watch-turbo/body-utils.js';
import { createPredictiveNextPrefetcher } from '../src/core/watch-turbo/predictive-next.js';
import { createPredictiveBrowsePrefetcher } from '../src/core/watch-turbo/predictive-browse.js';
import { createStreamScanner, extractOriginsFromPlayerObj } from '../src/core/watch-turbo/stream-scanner.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

test('1. idle-scheduler: nested priority-2 jobs inside flushMicroJobs are promoted and capped at 24', async () => {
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

  // Verify safety cap of 24 promoted jobs per flush cycle prevents infinite spin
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
  assert.equal(promotedRuns, 24);
  assert.equal(nativeCalls.length, 1); // 25th fell through to native addJob
});

test('2a. optimistic-ui: extracts 2026 yt-lockup-view-model title and avoids blank h1 hole until Polymer stamps real title', () => {
  const attrs = new Map();
  const nodesById = new Map();
  let moCallback = null;
  let moDisconnected = false;
  class FakeMutationObserver {
    constructor(cb) { moCallback = cb; }
    observe() {}
    disconnect() { moDisconnected = true; }
  }

  const realTitleNode = { textContent: 'Old Video Title' };
  const h1 = {
    isConnected: true,
    children: [],
    querySelector(sel) {
      return sel === 'yt-formatted-string' ? realTitleNode : null;
    },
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
    createElement: () => ({
      id: '',
      textContent: '',
      setAttribute() {},
      remove() { nodesById.delete(this.id); },
    }),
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

  // 2026 yt-lockup-view-model thumbnail anchor click
  const card = {
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel.includes('.yt-lockup-metadata-view-model__title')) {
        return [{ getAttribute: () => null, textContent: '2026 Lockup New Video' }];
      }
      return [];
    },
  };
  const thumbAnchor = {
    className: 'ytLockupViewModelContentImage',
    getAttribute: () => null,
    textContent: '',
    closest: (sel) => (sel.includes('yt-lockup-view-model') ? card : null),
  };

  optUi.captureFromCard(thumbAnchor, { videoId: 'vidNew00001' });
  assert.equal(optUi.activate('vidNew00001'), true);
  assert.equal(nodesById.get('ytho-opt-title')?.textContent, '2026 Lockup New Video');
  assert.equal(attrs.get('data-ytho-opt-pending'), '1');

  // Polymer clears old title to blank during yt-navigate-finish (42ms) -> MUST NOT clear optimistic UI!
  realTitleNode.textContent = '';
  optUi.onNavReady();
  assert.equal(optUi.isActive(), true);
  assert.equal(attrs.get('data-ytho-opt-pending'), '1');
  assert.equal(nodesById.get('ytho-opt-title')?.textContent, '2026 Lockup New Video');

  // Polymer still hasn't written new title (or temporarily shows stale prevTitle) -> stays active
  realTitleNode.textContent = 'Old Video Title';
  moCallback?.();
  assert.equal(optUi.isActive(), true);

  // Polymer stamps the real new title -> clears immediately with ZERO blank frames!
  realTitleNode.textContent = '2026 Lockup New Video';
  moCallback?.();
  assert.equal(optUi.isActive(), false);
  assert.equal(attrs.has('data-ytho-opt-pending'), false);
  assert.equal(nodesById.has('ytho-opt-title'), false);
  assert.equal(moDisconnected, true);
});

test('2b. optimistic-ui: supports Home/Search -> Watch deferred activation when h1 mounts on /watch', () => {
  const attrs = new Map();
  const nodesById = new Map();
  let moCallback = null;
  class FakeMutationObserver {
    constructor(cb) { moCallback = cb; }
    observe() {}
    disconnect() {}
  }

  let watchMounted = false;
  const realTitleNode = { textContent: '' };
  const h1 = {
    isConnected: true,
    querySelector: (sel) => (sel === 'yt-formatted-string' ? realTitleNode : null),
    appendChild(el) { nodesById.set(el.id, el); },
  };
  const win = { location: { pathname: '/' }, MutationObserver: FakeMutationObserver };
  const doc = {
    documentElement: {
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
    },
    getElementById: (id) => nodesById.get(id) || null,
    createElement: () => ({
      id: '',
      textContent: '',
      setAttribute() {},
      remove() { nodesById.delete(this.id); },
    }),
    querySelector: (sel) => (watchMounted && sel.includes('#title h1') ? h1 : null),
  };

  const optUi = createOptimisticWatchUi({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, predictiveWatchUi: true },
    natives: { setTimeout, clearTimeout },
  });

  const anchor = {
    getAttribute: (k) => (k === 'aria-label' ? 'Home Card Video' : null),
    textContent: '',
    closest: () => null,
  };
  optUi.captureFromCard(anchor, { videoId: 'vidHome0001' });
  // On Home, h1 isn't mounted yet -> returns false but keeps pendingActivationVid
  assert.equal(optUi.activate('vidHome0001'), false);

  // Navigation lands on /watch and h1 mounts (still blank) -> onNavReady activates optimistic UI!
  win.location.pathname = '/watch';
  watchMounted = true;
  optUi.onNavReady();
  assert.equal(optUi.isActive(), true);
  assert.equal(nodesById.get('ytho-opt-title')?.textContent, 'Home Card Video');

  // Polymer stamps real title -> clears
  realTitleNode.textContent = 'Home Card Video';
  moCallback?.();
  assert.equal(optUi.isActive(), false);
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
      location: { pathname: '/', href: 'https://www.youtube.com/' },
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

  bootHyperOptDeferred(ctx.win, { eager: false });
  // Scheduled a 100ms timer right after DCL (not 350ms after window.load!)
  const cardTimer = timers.find((t) => t.ms === 100);
  assert.ok(cardTimer, 'expected 100ms post-DCL timer');
  cardTimer.fn();
  assert.equal(idleCalls.length, 1);
  assert.equal(idleCalls[0].opts.timeout, 350);
  idleCalls[0].fn();
  assert.equal(wtInstalled, true);
});

test('4b. predictive-next: Top-4 feed prewarm (Top-2 split-watch) + runSidebarSequence warms /player even when specNextC hit', async () => {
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
  const feedLinks = ['vidFeed0001', 'vidFeed0002', 'vidFeed0003', 'vidFeed0004', 'vidFeed0005'].map(makeLink);
  const sidebarLinks = ['vidSide0001', 'vidSide0002', 'vidSide0003'].map(makeLink);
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
    nf: async (url, opts) => {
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
      config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true, predictiveWatchUi: true },
      stats: createStats(),
      natives: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {} },
    },
    rt,
    { isLcFor: () => false, warmKnownGv: () => {} },
    pf
  );

  // Feed settle timer should be 100ms
  assert.equal(timers[0].ms, 100);
  // Drain feed sequence (4 cards: #0, #1 -> pf.getWatch; #2, #3 -> /next)
  while (timers.length > 0) {
    const t = timers.shift();
    t.fn();
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.deepEqual(gwCalls, ['vidFeed0001', 'vidFeed0002']);
  assert.deepEqual(nfCalls, ['vidFeed0003', 'vidFeed0004']);

  // Now switch to Watch sidebar: even if vidSide0001 already has specNextC, runSidebarSequence MUST still call pf.getWatch!
  gwCalls.length = 0;
  nfCalls.length = 0;
  win.location.pathname = '/watch';
  win.location.href = 'https://www.youtube.com/watch?v=vidCur00000';
  pred.onNavStart(null);
  pred.onPageDataUpdated();
  pred.onVideoPlaying();
  // Sidebar settle timer should be 110ms (SPA watch)
  assert.equal(timers[0].ms, 110);
  while (timers.length > 0) {
    const t = timers.shift();
    t.fn();
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.deepEqual(gwCalls, ['vidSide0001', 'vidSide0002']);
  assert.deepEqual(nfCalls, ['vidSide0003']);
});

test('5. ytInitialData snapshot on Home: snapshots valid feed on leave & skips empty logged-out shell', async () => {
  const makeEnv = (ytInitialData) => {
    const winListeners = new Map();
    const fetchCalls = [];
    const win = {
      location: { pathname: '/', href: 'https://www.youtube.com/', origin: 'https://www.youtube.com' },
      ytInitialData,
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
    const wt = installWatchTurbo({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, warpBrowsePrefetch: true, predictiveWatchUi: true },
      stats,
      natives: { setTimeout, clearTimeout, fetch: win.fetch },
    });
    return { win, winListeners, fetchCalls, stats, wt };
  };

  // Case A: valid Home feed with richItemRenderer -> snapshotted on leaving / -> 0ms Watch->Home cache hit!
  const validHome = {
    responseContext: {},
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [{ richItemRenderer: { content: {} } }] } } } }],
      },
    },
  };
  const envA = makeEnv(validHome);
  for (const fn of envA.winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=vidWatch001' } });
  }
  envA.win.location.pathname = '/watch';
  envA.win.location.href = 'https://www.youtube.com/watch?v=vidWatch001';

  const resA = await envA.win.fetch('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    body: JSON.stringify({ browseId: 'FEwhat_to_watch' }),
  });
  assert.equal(envA.fetchCalls.length, 0);
  assert.equal(envA.stats.browseHits, 1);
  const jsonA = await resA.json();
  assert.ok(jsonA.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents[0].richItemRenderer);

  // Case B: empty logged-out shell (0 richItemRenderer/richSectionRenderer) -> MUST NOT snapshot!
  const emptyShell = {
    responseContext: {},
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [] } } } }],
      },
    },
  };
  const envB = makeEnv(emptyShell);
  for (const fn of envB.winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=vidWatch001' } });
  }
  envB.win.location.pathname = '/watch';
  const resB = await envB.win.fetch('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    body: JSON.stringify({ browseId: 'FEwhat_to_watch' }),
  });
  assert.equal(envB.fetchCalls.length, 1);
  assert.equal((await resB.json()).fromNetwork, true);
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

test('cross-module: snapshotInitialHome preserves all 31 items while warmups progressive Home hydration keeps 8 live', () => {
  const allItems = Array.from({ length: 31 }, (_, i) => ({
    richItemRenderer: { content: { videoRenderer: { videoId: `homeVid${String(i).padStart(4, '0')}` } } },
  }));
  const contItem = { continuationItemRenderer: { continuationEndpoint: {} } };
  const liveContents = [...allItems.slice(0, 8), contItem];
  const deferred = allItems.slice(8);
  const ytInitialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: liveContents } } } }],
      },
    },
  };
  const win = {
    location: { pathname: '/', origin: 'https://www.youtube.com', href: 'https://www.youtube.com/' },
    ytInitialData,
    navigator: { connection: { saveData: false } },
    addEventListener() {},
  };
  const doc = { hidden: false, addEventListener() {} };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    homeDeferredPlan: { data: ytInitialData, contents: liveContents, deferred },
  };
  const rt = {
    homeRec: null,
    homeWarmedAuth: null,
    hiC: new Map(),
    brC: new Map(),
    brF: new Map(),
    authKey: () => 'auth0',
    navPending: false,
    seekUntil: 0,
    actPf: 0,
    canStart: () => true,
  };
  const predBrowse = createPredictiveBrowsePrefetcher(ctx, rt, { browse() {} });
  assert.equal(predBrowse.snapshotInitialHome(), true);
  // Live array remains progressively trimmed (8 items + continuation)
  assert.equal(liveContents.length, 9);
  // Snapshot in rt.homeRec contains all 31 items + continuation (32 total) before continuationItemRenderer
  const snapContents =
    rt.homeRec.parsedObj.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
  assert.equal(snapContents.length, 32);
  assert.ok(snapContents[31].continuationItemRenderer !== undefined);
});
