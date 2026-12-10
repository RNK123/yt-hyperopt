import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { createPredictiveNextPrefetcher } from '../src/core/watch-turbo/predictive-next.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('predictive-next: cold /watch gates sidebar prefetch behind playing + load + idle and caps at Top-1', async () => {
  const winListeners = new Map();
  const timeouts = [];
  const idleCbs = [];
  const netCalls = [];
  let timerSeq = 1;

  const sidebarLinks = [
    { href: 'https://www.youtube.com/watch?v=sideVid0001' },
    { href: 'https://www.youtube.com/watch?v=sideVid0002' },
    { href: 'https://www.youtube.com/watch?v=sideVid0003' },
  ];
  const videoEl = { paused: false, readyState: 3 };

  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=coldVid0001',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
    },
    navigator: { connection: { saveData: false } },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    querySelector: (sel) => (sel.includes('video') ? videoEl : sel.includes('#secondary') ? sidebarLinks[0] : null),
    querySelectorAll: () => sidebarLinks,
    addEventListener() {},
  };
  const rt = {
    wGen: 1,
    navPending: false,
    gwF: new Map(),
    actPf: 0,
    nextC: new Map(),
    nextF: new Map(),
    cap: { apiUrl: 'https://www.youtube.com/youtubei/v1/next' },
    nf: async (_url, opts) => {
      netCalls.push(JSON.parse(opts.body).videoId);
      return {
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'application/json' },
        text: async () => '{"ok":true}',
      };
    },
    ctx: () => ({ client: { clientName: 'WEB' } }),
    apiUrl: () => 'https://www.youtube.com/youtubei/v1/next',
    authHdr: () => ({}),
    canPf: () => true,
    isVideoLoading: () => false,
  };
  const pred = createPredictiveNextPrefetcher(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, predictiveWatchUi: true },
      stats: createStats(),
      natives: {
        setTimeout: (fn, ms) => {
          const id = timerSeq++;
          timeouts.push({ id, fn, ms, cleared: false });
          return id;
        },
        clearTimeout: (id) => {
          const t = timeouts.find((x) => x.id === id);
          if (t) t.cleared = true;
        },
        requestIdleCallback: (fn) => {
          idleCbs.push(fn);
          return idleCbs.length;
        },
      },
    },
    rt,
    { isLcFor: () => false }
  );

  // Before page load: playing + pageDataUpdated must NOT schedule sidebar prefetch
  pred.onPageDataUpdated();
  pred.onVideoPlaying();
  assert.equal(timeouts.length, 0, 'Cold /watch must not schedule sidebar prefetch before window load');

  // Fire window load -> schedules cold settle timer
  doc.readyState = 'complete';
  for (const fn of winListeners.get('load') || []) fn();
  assert.equal(timeouts.length, 1);
  assert.ok(timeouts[0].ms >= 1500);

  // Settle timer fires -> defers into requestIdleCallback
  timeouts[0].fn();
  assert.equal(netCalls.length, 0, 'Cold /watch sidebar prefetch must wait for idle callback');
  assert.equal(idleCbs.length, 1);

  // Idle callback runs -> prefetches ONLY Top-1 sidebar video
  idleCbs[0]();
  await wait(15);
  assert.deepEqual(netCalls, ['sideVid0001'], 'Sidebar prefetch must cap at Top-1 video');
});

test('predictive-next: playlist keepKey preserves in-flight /next on 1-based anchor index during pointerdown and navStart', async () => {
  const abortedUrls = [];
  let resolvePlaylistNext;
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=currVid0001&list=PL_TEST&index=1',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
    },
    navigator: { connection: { saveData: false } },
    AbortController,
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const rt = {
    wGen: 1,
    navPending: false,
    gwF: new Map(),
    actPf: 0,
    nextC: new Map(),
    nextF: new Map(),
    cap: { apiUrl: 'https://www.youtube.com/youtubei/v1/next' },
    nf: (_url, opts) =>
      new Promise((resolve) => {
        opts.signal?.addEventListener('abort', () => abortedUrls.push(JSON.parse(opts.body).videoId));
        resolvePlaylistNext = () =>
          resolve({
            status: 200,
            statusText: 'OK',
            headers: { get: () => 'application/json' },
            text: async () => '{"ok":true}',
          });
      }),
    ctx: () => ({ client: { clientName: 'WEB' } }),
    apiUrl: () => 'https://www.youtube.com/youtubei/v1/next',
    authHdr: () => ({}),
    canPf: () => true,
    isVideoLoading: () => false,
  };

  // Trigger a hover prefetch for playlist item index=2 (1-based URL -> 0-based index 1)
  const docListeners = new Map();
  doc.addEventListener = (t, fn) => {
    if (!docListeners.has(t)) docListeners.set(t, []);
    docListeners.get(t).push(fn);
  };
  const pred = createPredictiveNextPrefetcher(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, predictiveWatchUi: true },
      stats: createStats(),
      natives: { setTimeout, clearTimeout },
    },
    rt,
    { isLcFor: () => false }
  );

  const anchor = {
    href: 'https://www.youtube.com/watch?v=plVid000002&list=PL_TEST&index=2',
    target: '',
    hasAttribute: () => false,
  };
  anchor.closest = (sel) => (sel === 'a[href]' ? anchor : null);
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ pointerType: 'mouse', target: anchor });
  }
  await wait(165);
  assert.equal(pred.getStatsSnapshot().inFlight, 1, 'Playlist hover /next should be in flight');

  // Pointerdown + navStart with 1-based playlistIndex=2 MUST keep the 0-based in-flight key alive
  const target1Based = { videoId: 'plVid000002', playlistId: 'PL_TEST', playlistIndex: 2 };
  pred.onPointerDown(target1Based);
  assert.equal(abortedUrls.length, 0, 'onPointerDown must NOT abort clicked playlist video');
  assert.equal(pred.getStatsSnapshot().inFlight, 1);

  pred.onNavStart(target1Based);
  assert.equal(abortedUrls.length, 0, 'onNavStart must NOT abort clicked playlist video');
  assert.equal(pred.getStatsSnapshot().inFlight, 1);

  resolvePlaylistNext();
  await wait(10);
});

test('watch-turbo: confirmed freshNav cold split-watch skips opaque body read, serves cached split via microtask, warms known gv, and separates split stats', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const preconnected = [];
  const playerCalls = [];
  let opaqueArrayBufferCalled = false;
  let setTimeoutCallsDuringServe = 0;
  let trackingServeTimers = false;

  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Firefox/140.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        INNERTUBE_API_KEY: 'KEY123',
        STS: 20123,
        LOGGED_IN: false,
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    queueMicrotask,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const nativeFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/youtubei/v1/player')) {
      const body = JSON.parse(opts.body || '{}');
      playerCalls.push(body);
      return new Response(
        JSON.stringify({
          videoDetails: { videoId: body.videoId },
          streamingData: { formats: [{ url: 'https://rr2---sn-warm.googlevideo.com/videoplayback?id=1' }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/youtubei/v1/next')) {
      return new Response(JSON.stringify({ contents: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('[]', { status: 200 });
  };
  const stats = createStats();
  const wt = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: {
      fetch: nativeFetch,
      setTimeout: (fn, ms) => {
        if (trackingServeTimers) setTimeoutCallsDuringServe += 1;
        return setTimeout(fn, ms);
      },
      clearTimeout,
    },
    onPreconnectOrigin: (origin) => preconnected.push(origin),
  });

  // Seed fresh poToken so freshNav cold split-watch does not need opaque body read
  wt.capturePoToken({ poToken: 'CACHED_PO_TOKEN' });

  // 1. Confirmed freshNav cold split-watch with opaque Request whose clone().arrayBuffer() records if called
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=fastCold001', endpoint: { watchEndpoint: { videoId: 'fastCold001' } } } });
  }
  const fakeOpaqueReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    clone() {
      return {
        arrayBuffer: async () => {
          opaqueArrayBufferCalled = true;
          return new ArrayBuffer(0);
        },
      };
    },
  };
  const coldRes = await win.fetch(fakeOpaqueReq);
  const coldArr = await coldRes.json();
  assert.equal(coldArr.length, 2);
  assert.equal(coldArr[0].playerResponse.videoDetails.videoId, 'fastCold001');
  assert.equal(playerCalls[0].serviceIntegrityDimensions?.poToken, 'CACHED_PO_TOKEN');
  assert.equal(playerCalls[0].playbackContext?.contentPlaybackContext?.signatureTimestamp, 20123);
  assert.equal(playerCalls[0].playbackContext?.contentPlaybackContext?.html5Preference, 'HTML5_PREF_WANTS');
  assert.equal(playerCalls[0].playbackContext?.devicePlaybackCapabilities?.supportsVp9Encoding, true);
  assert.equal(opaqueArrayBufferCalled, false, 'Confirmed freshNav cold split-watch must not block on opaque Request body read');
  assert.equal(stats.getWatchColdSplits, 1);
  assert.equal(stats.getWatchSplitFastPaths, 1);
  assert.ok(preconnected.includes('https://rr2---sn-warm.googlevideo.com'));

  // 2. Pointerdown on next video warms known session rr*.googlevideo.com origin and caches split record
  preconnected.length = 0;
  const anchor2 = {
    href: 'https://www.youtube.com/watch?v=cachedSp002',
    target: '',
    hasAttribute: () => false,
  };
  anchor2.closest = (sel) => (sel === 'a[href]' ? anchor2 : null);
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ button: 0, target: anchor2 });
  }
  await wait(40); // Let split prefetch complete into gwC

  // Serve cached splitChunks record -> must use microtask (zero setTimeout calls)
  trackingServeTimers = true;
  const cachedRes = await win.fetch('/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'cachedSp002' },
      watchNextRequest: { videoId: 'cachedSp002' },
    }),
  });
  const cachedArr = await cachedRes.json();
  trackingServeTimers = false;
  assert.equal(cachedArr.length, 2);
  assert.equal(cachedArr[0].playerResponse.videoDetails.videoId, 'cachedSp002');
  assert.equal(setTimeoutCallsDuringServe, 0, 'Cached serveGetWatchRecord must deliver chunk 2 via microtask, not setTimeout');
});

test('idle-scheduler: cold /watch does not promote 1000ms QUZ comments job when readyState === 2 or paused', () => {
  const scheduled = [];
  let activeVideo = { readyState: 2, paused: false, isConnected: true };
  const win = {
    location: { pathname: '/watch' },
    yt: {
      scheduler: {
        instance: {
          addJob(fn, priority, delayMs) {
            scheduled.push({ priority, delayMs });
            return scheduled.length;
          },
          cancelJob() {},
          cancelAllJobs() {},
        },
      },
    },
  };
  const doc = {
    readyState: 'complete',
    querySelector: (sel) => (sel.includes('video') ? activeVideo : null),
  };
  const stats = createStats();
  const boost = createIdleSchedulerBoost({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpHydrationBoost: true },
    stats,
  });
  boost.wrapYt();

  // readyState 2 -> must NOT promote
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[0], { priority: 0, delayMs: 1000 });
  assert.equal(stats.schedulerJobsPromoted, 0);

  // readyState 3 but paused -> must NOT promote
  activeVideo.readyState = 3;
  activeVideo.paused = true;
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[1], { priority: 0, delayMs: 1000 });
  assert.equal(stats.schedulerJobsPromoted, 0);

  // readyState 3 and playing -> promotes
  activeVideo.paused = false;
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[2], { priority: 3, delayMs: 30 });
  assert.equal(stats.schedulerJobsPromoted, 1);
});

test('watch-turbo: cold /watch defers SAPISID SHA-1 auth refresh until load + idle', async () => {
  const winListeners = new Map();
  let digestCalls = 0;
  const idleCbs = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=coldAuth001', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=coldAuth001' },
    navigator: { connection: { saveData: false } },
    crypto: {
      subtle: {
        digest: async (...args) => {
          digestCalls += 1;
          return globalThis.crypto.subtle.digest(...args);
        },
      },
    },
    ytcfg: { data_: { LOGGED_IN: true, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } } } },
    TextEncoder,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    cookie: 'SAPISID=test_sapisid_val',
    addEventListener() {},
  };

  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: async () => new Response('{}', { status: 200 }),
      setTimeout,
      clearTimeout,
      requestIdleCallback: (fn) => {
        idleCbs.push(fn);
        return idleCbs.length;
      },
    },
  });

  await wait(20);
  assert.equal(digestCalls, 0, 'Cold /watch must not run SHA-1 SAPISID digests before load + idle');

  doc.readyState = 'complete';
  for (const fn of winListeners.get('load') || []) fn();
  assert.equal(idleCbs.length, 1);
  assert.equal(digestCalls, 0);

  idleCbs[0]();
  await wait(20);
  assert.ok(digestCalls >= 1, 'SAPISID SHA-1 auth refresh runs once idle after load');
});

test('media-optimizer: 30s trim interval, 30s freedSec threshold, >=15s forward buffer guard, and 5s post-seeked cooldown', () => {
  const docListeners = new Map();
  const intervals = [];
  const removed = [];
  const video = {
    tagName: 'VIDEO',
    paused: false,
    ended: false,
    seeking: false,
    readyState: 4,
    duration: 600,
    currentTime: 100,
  };
  let bufStart = 0;
  let bufEnd = 150;
  class MockMediaSource {
    constructor() { this.readyState = 'open'; }
    addSourceBuffer() {
      return {
        updating: false,
        buffered: { length: 1, start: () => bufStart, end: () => bufEnd },
        remove: (s, e) => removed.push([s, e]),
      };
    }
  }
  const win = { MediaSource: MockMediaSource, WeakRef };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: (sel) => (sel.includes('video') ? video : null),
    querySelectorAll: (sel) => (sel === 'video' ? [video] : []),
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const handle = installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, keepPastBufferSeconds: 30 },
    stats: createStats(),
    natives: {
      setInterval: (_fn, ms) => {
        intervals.push(ms);
        return intervals.length;
      },
      clearInterval: () => {},
    },
  });
  const ms = new win.MediaSource();
  ms.addSourceBuffer('video/mp4');
  assert.equal(intervals[0], 30000, 'MSE trim interval must be 30s');

  // 1. Forward buffer < 15s -> must NOT trim
  bufStart = 0;
  bufEnd = 110; // only 10s ahead of currentTime=100
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must skip trim when forward buffer < 15s');

  // 2. freedSec < 30s -> must NOT trim (safeCutoff=70, bufStart=50 -> freedSec=20)
  bufStart = 50;
  bufEnd = 150;
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must skip trim when freedSec < 30s');

  // 3. Post-seeked 5s cooldown -> must NOT trim even when buffers are ample
  bufStart = 0;
  bufEnd = 150;
  for (const fn of docListeners.get('seeked') || []) fn();
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must skip trim during 5s post-seeked cooldown');
});

test('spa-heap-guard: preserves querySelectorAll(*) live-list avoidance and avoids unnecessary hard resets when DOM is healthy', () => {
  const listeners = new Map();
  let querySelectorAllCalls = 0;
  let tagCalls = 0;
  let domCount = 20000;
  let assignedUrl = null;
  const idleCbs = [];

  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=111',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=111',
      assign: (u) => { assignedUrl = u; },
    },
    addEventListener: () => {},
  };
  const doc = {
    readyState: 'complete',
    addEventListener: (t, fn) => listeners.set(t, fn),
    querySelector: () => null,
    querySelectorAll: () => {
      querySelectorAllCalls += 1;
      return { length: domCount };
    },
    getElementsByTagName: () => {
      tagCalls += 1;
      return { length: domCount };
    },
  };
  const stats = createStats();
  stats.spaNavCount = 75;
  installSpaHeapGuard(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG },
      stats,
      natives: {
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        requestIdleCallback: (fn) => { idleCbs.push(fn); return idleCbs.length; },
      },
    },
    null
  );

  // Run initial DOM sample -> uses static querySelectorAll('*') to avoid Firefox live nsContentList overhead
  assert.equal(idleCbs.length, 1);
  idleCbs[0]();
  assert.equal(querySelectorAllCalls, 1);
  assert.equal(tagCalls, 0, 'Must prefer static querySelectorAll("*") over live getElementsByTagName("*")');

  const click = () => {
    let prevented = false;
    listeners.get('click')({
      defaultPrevented: false,
      button: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      preventDefault: () => { prevented = true; },
      stopImmediatePropagation: () => {},
      target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=222', target: '', hasAttribute: () => false }) },
    });
    return prevented;
  };

  // At 75 navs with healthy 20k DOM (< 65% of 55k), must NOT hard-reset
  assert.equal(click(), false, 'Healthy 20k DOM at 75 navs must not trigger unnecessary hard reload');
  assert.equal(assignedUrl, null);

  // At 2x threshold (150 navs), DOES hard-reset to protect long-running sessions
  stats.spaNavCount = 150;
  assert.equal(click(), true, '2x nav threshold must still trigger protective hard reset');
  assert.equal(assignedUrl, 'https://www.youtube.com/watch?v=222');
});

test('sponsorblock: deduplicates back-to-back yt-page-data-updated and yt-navigate-finish for same videoId', async () => {
  const winListeners = new Map();
  let currentTimeReads = 0;
  const video = {
    tagName: 'VIDEO',
    isConnected: true,
    paused: false,
    ended: false,
    duration: 300,
    get currentTime() {
      currentTimeReads += 1;
      return 10;
    },
    set currentTime(_v) {},
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=sbDupVid001', pathname: '/watch', search: '?v=sbDupVid001' },
    crypto: globalThis.crypto,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    getElementById: (id) => (id === 'yt-hyperopt-sb-bar' ? { id, remove() {} } : null),
    querySelector: (sel) => (sel.includes('video') ? video : null),
    addEventListener() {},
  };
  installSponsorBlock({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => [
          { videoID: 'sbDupVid001', segments: [{ UUID: 'u1', category: 'sponsor', segment: [50, 80] }] },
        ],
      }),
      setTimeout,
      clearTimeout,
    },
  });

  await wait(30);
  const readsAfterInit = currentTimeReads;

  // Back-to-back yt-page-data-updated + yt-navigate-finish within same nav must be deduplicated
  for (const fn of winListeners.get('yt-page-data-updated') || []) fn();
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  assert.equal(currentTimeReads, readsAfterInit, 'Back-to-back nav events for same videoId must not re-run onTimeCheck');
});
