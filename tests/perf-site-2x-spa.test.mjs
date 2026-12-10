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

  // Fire window load -> schedules cold settle timer (400ms)
  doc.readyState = 'complete';
  for (const fn of winListeners.get('load') || []) fn();
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 400);

  // Settle timer fires -> defers into requestIdleCallback
  timeouts[0].fn();
  assert.equal(netCalls.length, 0, 'Cold /watch sidebar prefetch must wait for idle callback');
  assert.equal(idleCbs.length, 1);

  // Idle callback runs -> prefetches Top-1 sidebar video immediately (further cards are spaced by gap timer)
  idleCbs[0]();
  await wait(15);
  assert.deepEqual(netCalls, ['sideVid0001'], 'First sidebar prefetch starts with Top-1 video');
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

test('media-optimizer: 60s trim interval, readyState>=4, 60s freedSec, >=25s forward guard, 20s hidden debounce, no future deletion', () => {
  const docListeners = new Map();
  const intervals = [];
  const timeouts = [];
  let timerSeq = 1;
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
  let ranges = [[0, 150]];
  class MockMediaSource {
    constructor() { this.readyState = 'open'; }
    addSourceBuffer() {
      return {
        updating: false,
        buffered: {
          get length() { return ranges.length; },
          start: (i) => ranges[i][0],
          end: (i) => ranges[i][1],
        },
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
      setTimeout: (fn, ms) => {
        const id = timerSeq++;
        timeouts.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const t = timeouts.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    },
  });
  const ms = new win.MediaSource();
  ms.addSourceBuffer('video/mp4');
  assert.equal(intervals[0], 60000, 'MSE trim interval must be 60s');

  // 1. readyState < 4 -> must NOT trim
  video.readyState = 3;
  ranges = [[0, 150]];
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must skip trim when readyState < 4');
  video.readyState = 4;

  // 2. Forward buffer < 25s -> must NOT trim
  ranges = [[0, 120]]; // only 20s ahead of currentTime=100
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must skip trim when forward buffer < 25s');

  // 3. freedSec < 60s -> must NOT trim (safeCutoff=70, start=20 -> freedSec=50)
  ranges = [[20, 150]];
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must skip trim when freedSec < 60s');

  // 4. Future buffered range (> currentTime + 120) must NEVER be deleted
  ranges = [[50, 150], [260, 320]];
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must never delete future scrub-ahead ranges');

  // 5. visibilitychange hidden debounce: 20s delay, cancelled if tab becomes visible
  ranges = [[0, 150]];
  doc.hidden = true;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.equal(removed.length, 0, 'Hidden tab must NOT trim immediately');
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 20000, 'Hidden tab trim must be debounced by 20s');
  doc.hidden = false;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.equal(timeouts[0].cleared, true, 'Returning to visible tab must cancel hidden trim timer');

  // 6. Post-seeked 5s cooldown -> must NOT trim even when buffers are ample
  for (const fn of docListeners.get('seeked') || []) fn();
  handle.trimNow();
  assert.equal(removed.length, 0, 'Must skip trim during 5s post-seeked cooldown');
});

test('spa-heap-guard: preserves querySelectorAll(*) live-list avoidance, reclaims before DOM hard reset, and uses 0.85 domKnownHealthy ratio', () => {
  const listeners = new Map();
  let querySelectorAllCalls = 0;
  let tagCalls = 0;
  let reclaimCalls = 0;
  let domCount = 44000; // 80% of 55k (< 85%)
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
    {
      onNavigate() {
        reclaimCalls += 1;
        domCount = 30000; // Reclaim brings DOM safely below threshold
      },
    }
  );

  // Run initial DOM sample -> prefers O(1) getElementsByTagName('*')
  assert.equal(idleCbs.length, 1);
  idleCbs[0]();
  assert.equal(tagCalls, 1, 'Must prefer O(1) getElementsByTagName("*")');
  assert.equal(querySelectorAllCalls, 0);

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

  // At 75 navs with 44k DOM (< 85% of 55k), must NOT hard-reset
  assert.equal(click(), false, '44k DOM (< 85% of 55k) at 75 navs must not trigger unnecessary hard reload');
  assert.equal(assignedUrl, null);

  // When DOM exceeds 55k threshold, reclaim runs first and re-samples -> avoids hard reset if reclaim succeeded
  domCount = 60000;
  idleCbs.length = 0;
  // Force a fresh sample above threshold via getCachedDomCount
  stats.spaNavCount = 10;
  // Simulate cached sample update by invoking onNavigate? Instead sample directly via 2nd click after threshold
  // Trigger a fresh DOM sample by advancing Date.now or calling another guard instance with high initial DOM
  const stats2 = createStats();
  const idleCbs2 = [];
  const listeners2 = new Map();
  let domCount2 = 60000;
  let reclaim2 = 0;
  let assigned2 = null;
  const win2 = {
    location: {
      href: 'https://www.youtube.com/watch?v=111',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=111',
      assign: (u) => { assigned2 = u; },
    },
    addEventListener: () => {},
  };
  const doc2 = {
    readyState: 'complete',
    addEventListener: (t, fn) => listeners2.set(t, fn),
    querySelector: () => null,
    getElementsByTagName: () => ({ length: domCount2 }),
  };
  installSpaHeapGuard(
    {
      win: win2,
      doc: doc2,
      config: { ...DEFAULT_CONFIG },
      stats: stats2,
      natives: {
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        requestIdleCallback: (fn) => { idleCbs2.push(fn); return idleCbs2.length; },
      },
    },
    {
      onNavigate() {
        reclaim2 += 1;
        domCount2 = 30000;
      },
    }
  );
  idleCbs2[0](); // samples 60000
  let prevented2 = false;
  listeners2.get('click')({
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: () => { prevented2 = true; },
    stopImmediatePropagation: () => {},
    target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=222', target: '', hasAttribute: () => false }) },
  });
  assert.equal(reclaim2, 1, 'Must invoke reclaimer.onNavigate() before arming DOM hard reset');
  assert.equal(prevented2, false, 'Successful reclaim below threshold must prevent hard reset');
  assert.equal(assigned2, null);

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

test('sponsorblock: renderMarkers memoizes (videoId, duration, segments.length) and skips redundant DOM rebuilds', async () => {
  const videoListeners = new Map();
  let barRemoveCalls = 0;
  let barAppendCalls = 0;
  let currentBar = null;

  const progressList = {
    appendChild(el) {
      barAppendCalls += 1;
      el.isConnected = true;
      el.remove = () => {
        barRemoveCalls += 1;
        el.isConnected = false;
        if (currentBar === el) currentBar = null;
      };
      currentBar = el;
    },
  };
  const video = {
    tagName: 'VIDEO',
    isConnected: true,
    paused: false,
    ended: false,
    readyState: 4,
    duration: 300.2,
    currentTime: 5,
    addEventListener(t, fn) {
      if (!videoListeners.has(t)) videoListeners.set(t, []);
      videoListeners.get(t).push(fn);
    },
    removeEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=sbMemo0001', pathname: '/watch', search: '?v=sbMemo0001' },
    crypto: globalThis.crypto,
    addEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    getElementById: (id) => (id === 'yt-hyperopt-sb-bar' ? currentBar : null),
    querySelector: (sel) => (sel.includes('.ytp-progress-list') ? progressList : sel.includes('video') ? video : null),
    createElement: () => ({ id: '', style: {}, appendChild() {} }),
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
          { videoID: 'sbMemo0001', segments: [{ UUID: 'm1', category: 'sponsor', segment: [50, 80] }] },
        ],
      }),
      setTimeout,
      clearTimeout,
    },
  });

  await wait(30);
  assert.equal(barAppendCalls, 1, 'Initial render creates marker bar once');
  assert.equal(barRemoveCalls, 0);

  // Repeated loadedmetadata + durationchange with same rounded duration must NOT rebuild bar
  for (const fn of videoListeners.get('loadedmetadata') || []) fn();
  for (const fn of videoListeners.get('durationchange') || []) fn();
  assert.equal(barAppendCalls, 1, 'Matching (videoId, duration, count) must skip rebuild');
  assert.equal(barRemoveCalls, 0);

  // Duration change DOES rebuild bar
  video.duration = 305;
  for (const fn of videoListeners.get('durationchange') || []) fn();
  assert.equal(barAppendCalls, 2, 'Changed duration must rebuild marker bar');
  assert.equal(barRemoveCalls, 1);
});

test('watch-turbo: desktop hover dwell pre-warms both /player + /next, aborts on pointerout, and split-watch streams via microtask', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const netCalls = [];
  const abortedUrls = [];
  let setTimeoutCallsDuringColdSplit = 0;
  let trackSplitTimers = false;

  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Chrome/135.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        INNERTUBE_API_KEY: 'KEY',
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

  let holdPending = false;
  const nativeFetch = (url, opts = {}) => {
    const u = String(url);
    netCalls.push({ u, priority: opts.priority, body: opts.body });
    opts.signal?.addEventListener?.('abort', () => abortedUrls.push(u));
    if (holdPending) {
      return new Promise(() => {});
    }
    if (u.includes('/youtubei/v1/player')) {
      const body = JSON.parse(opts.body || '{}');
      return Promise.resolve(
        new Response(JSON.stringify({ videoDetails: { videoId: body.videoId } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ contents: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  };

  const stats = createStats();
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, predictiveWatchUi: true },
    stats,
    natives: {
      fetch: nativeFetch,
      setTimeout: (fn, ms) => {
        if (trackSplitTimers) setTimeoutCallsDuringColdSplit += 1;
        return setTimeout(fn, ms);
      },
      clearTimeout,
    },
  });

  // 1. Hover dwell >= 150ms warms BOTH /next and /player into gwC (0ms RTT on click)
  const card = { contains: () => false };
  const anchor = {
    href: 'https://www.youtube.com/watch?v=hoverBoth01',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel === 'a[href]' ? anchor : sel.includes('yt-lockup-view-model') ? card : null),
  };
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ pointerType: 'mouse', target: anchor });
  }
  await wait(190);
  assert.ok(netCalls.some((c) => c.u.includes('/youtubei/v1/next')), 'Hover dwell must warm /next');
  assert.ok(netCalls.some((c) => c.u.includes('/youtubei/v1/player')), 'Hover dwell must also warm /player');
  assert.equal(stats.watchNextHits, 0, 'Speculative hover split must not inflate watchNextHits before click');

  // 2. pointerout aborts in-flight hover /player + /next immediately
  holdPending = true;
  netCalls.length = 0;
  abortedUrls.length = 0;
  const anchor2 = {
    href: 'https://www.youtube.com/watch?v=hoverAbt002',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel === 'a[href]' ? anchor2 : sel.includes('yt-lockup-view-model') ? card : null),
  };
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ pointerType: 'mouse', target: anchor2 });
  }
  await wait(175);
  assert.equal(netCalls.length, 2, 'Both /next and /player should be in flight');
  for (const fn of docListeners.get('pointerout') || []) {
    fn({ target: anchor2, relatedTarget: null });
  }
  assert.ok(abortedUrls.length >= 2, 'pointerout must abort both unclaimed hover /next and /player');

  // 3. Split-watch delivery uses microtask (0 setTimeout calls during cold split-watch response)
  holdPending = false;
  trackSplitTimers = true;
  const splitRes = await win.fetch('/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'hoverBoth01' },
      watchNextRequest: { videoId: 'hoverBoth01' },
    }),
  });
  const splitArr = await splitRes.json();
  trackSplitTimers = false;
  assert.equal(splitArr.length, 2);
  assert.equal(splitArr[0].playerResponse.videoDetails.videoId, 'hoverBoth01');
  assert.equal(setTimeoutCallsDuringColdSplit, 0, 'Split-watch delivery must use microtask, never setTimeout(0)');
});

test('watch-turbo: pointerdown preserves watchEndpoint metadata, pointerup keeps same-card navW, and popstate sets navW', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const playerBodies = [];
  let opaqueRead = false;

  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Firefox/140.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } },
        INNERTUBE_API_KEY: 'KEY',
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
  const wt = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: async (url, opts = {}) => {
        if (String(url).includes('/youtubei/v1/player')) {
          playerBodies.push(JSON.parse(opts.body || '{}'));
          return new Response(JSON.stringify({ videoDetails: { videoId: playerBodies[playerBodies.length - 1].videoId } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ contents: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });
  wt.capturePoToken({ poToken: 'PO_POP' });

  // 1. Plain /watch?v= anchor with host watchEndpoint metadata -> pointerdown must preserve playlistId, index, startTimeSeconds, params
  const card = {
    data: {
      navigationEndpoint: {
        watchEndpoint: {
          videoId: 'metaVid0001',
          playlistId: 'PL_META',
          index: 4,
          startTimeSeconds: 95,
          params: 'OAI%3D',
        },
      },
    },
    contains: (el) => el === cardWrapper,
    querySelector: () => null,
  };
  const anchor = {
    href: 'https://www.youtube.com/watch?v=metaVid0001',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel === 'a[href]' ? anchor : sel.includes('yt-lockup-view-model') ? card : null),
  };
  const cardWrapper = {
    closest: (sel) => (sel.includes('yt-lockup-view-model') ? card : null),
  };

  for (const fn of docListeners.get('pointerdown') || []) fn({ button: 0, target: anchor });
  assert.equal(playerBodies.length, 1);
  assert.equal(playerBodies[0].playlistId, 'PL_META');
  assert.equal(playerBodies[0].playlistIndex, 5); // 0-based ep.index=4 -> 1-based playerRequest.playlistIndex=5
  assert.equal(playerBodies[0].startTimeSecs, 95);
  assert.equal(playerBodies[0].params, 'OAI%3D');

  // 2. pointerup drifts onto cardWrapper inside same card -> navW stays alive (isWatchNavActive === true)
  for (const fn of docListeners.get('pointerup') || []) fn({ target: cardWrapper });
  assert.equal(wt.isWatchNavActive(), true, 'Same-card pointerup must preserve rt.navW');

  // 3. popstate to /watch?v=popVid00001 populates confirmed rt.navW -> sync freshNav fast-path without opaque body read
  win.location.href = 'https://www.youtube.com/watch?v=popVid00001';
  win.location.pathname = '/watch';
  win.location.search = '?v=popVid00001';
  for (const fn of winListeners.get('popstate') || []) fn({});
  const opaquePopReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    clone() {
      return {
        arrayBuffer: async () => {
          opaqueRead = true;
          return new ArrayBuffer(0);
        },
      };
    },
  };
  const popRes = await win.fetch(opaquePopReq);
  const popArr = await popRes.json();
  assert.equal(popArr[0].playerResponse.videoDetails.videoId, 'popVid00001');
  assert.equal(opaqueRead, false, 'popstate /watch must hit sync freshNav fast-path without reading opaque body');
});

test('watch-turbo: historyCache caches UC* channels and VL* playlists up to 6 entries on popstate while excluding VLLL', async () => {
  const winListeners = new Map();
  let netCalls = 0;
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: { data_: { INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, LOGGED_IN: false } },
    Response,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = { readyState: 'complete', hidden: false, addEventListener() {} };
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, trimWatchPayload: false },
    stats: createStats(),
    natives: {
      fetch: async () => {
        netCalls += 1;
        return new Response(JSON.stringify({ ok: netCalls }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  const browseIds = ['UCchannel0001', 'UCchannel0002', 'UCchannel0003', 'VLPLlist00001', 'VLPLlist00002', 'VLPLlist00003'];
  for (const browseId of browseIds) {
    const res = await win.fetch('/youtubei/v1/browse', {
      method: 'POST',
      body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, browseId }),
    });
    await res.json();
  }
  await wait(20);
  assert.equal(netCalls, 6);

  // All 6 UC*/VL* entries must hit hiC on popstate (cap raised 3 -> 6)
  for (const fn of winListeners.get('popstate') || []) fn({});
  for (const browseId of browseIds) {
    const res = await win.fetch('/youtubei/v1/browse', {
      method: 'POST',
      body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, browseId }),
    });
    await res.json();
  }
  assert.equal(netCalls, 6, 'All 6 UC*/VL* entries must be served from hiC on popstate');
});

test('watch-turbo: hover dwell on yt-lockup-view-model and ytd-video-renderer warms /next + /player without duplicate /next even when isStream() is false and INNERTUBE_CONTEXT is absent', async () => {
  const docListeners = new Map();
  const calls = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Chrome/135.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        // Deliberately omit web_streaming_watch and INNERTUBE_CONTEXT to test cold / and /results fallback
        INNERTUBE_CLIENT_NAME: 'WEB',
        INNERTUBE_CONTEXT_CLIENT_VERSION: '2.20260401.00.00',
        INNERTUBE_API_KEY: 'KEY_HOME',
        LOGGED_IN: false,
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    queueMicrotask,
    addEventListener() {},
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
  const stats = createStats();
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: {
      fetch: async (url, opts = {}) => {
        const u = String(url);
        const body = JSON.parse(opts.body || '{}');
        calls.push({ url: u, videoId: body.videoId, clientName: body.context?.client?.clientName });
        if (u.includes('/youtubei/v1/player')) {
          return new Response(JSON.stringify({ videoDetails: { videoId: body.videoId } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ contents: { ok: true, videoId: body.videoId } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  // 1. Hover yt-lockup-view-model on /
  const lockupAnchor = {
    href: 'https://www.youtube.com/watch?v=lockupVid01',
    target: '',
    hasAttribute: () => false,
  };
  const lockupCard = {
    tagName: 'YT-LOCKUP-VIEW-MODEL',
    contains: (el) => el === lockupAnchor || el === lockupCard,
    querySelector: (sel) => (sel.includes('/watch?v=') ? lockupAnchor : null),
  };
  lockupAnchor.closest = (sel) => (sel === 'a[href]' ? lockupAnchor : sel.includes('yt-lockup-view-model') ? lockupCard : null);
  lockupCard.closest = (sel) => (sel.includes('yt-lockup-view-model') ? lockupCard : null);

  for (const fn of docListeners.get('pointerover') || []) {
    fn({ pointerType: 'mouse', target: lockupCard });
  }
  await wait(165);

  const lockupNext = calls.filter((c) => c.videoId === 'lockupVid01' && c.url.includes('/youtubei/v1/next'));
  const lockupPlayer = calls.filter((c) => c.videoId === 'lockupVid01' && c.url.includes('/youtubei/v1/player'));
  assert.equal(lockupNext.length, 1, 'Hover on yt-lockup-view-model must send exactly 1 /next (no duplicate)');
  assert.equal(lockupPlayer.length, 1, 'Hover on yt-lockup-view-model must also warm /player even before isStream()');
  assert.equal(lockupNext[0].clientName, 'WEB', 'Fallback ytcfg context must populate client.clientName');

  // Leave card cleanly, then hover ytd-video-renderer on /results
  for (const fn of docListeners.get('pointerout') || []) {
    fn({ target: lockupCard, relatedTarget: null });
  }
  win.location.pathname = '/results';
  win.location.href = 'https://www.youtube.com/results?search_query=test';

  const searchAnchor = {
    href: 'https://www.youtube.com/watch?v=searchVid02',
    target: '',
    hasAttribute: () => false,
  };
  const searchCard = {
    tagName: 'YTD-VIDEO-RENDERER',
    contains: (el) => el === searchAnchor || el === searchCard,
    querySelector: (sel) => (sel.includes('/watch?v=') ? searchAnchor : null),
  };
  searchAnchor.closest = (sel) => (sel === 'a[href]' ? searchAnchor : sel.includes('ytd-video-renderer') ? searchCard : null);
  searchCard.closest = (sel) => (sel.includes('ytd-video-renderer') ? searchCard : null);

  for (const fn of docListeners.get('pointerover') || []) {
    fn({ pointerType: 'mouse', target: searchCard });
  }
  await wait(165);

  const searchNext = calls.filter((c) => c.videoId === 'searchVid02' && c.url.includes('/youtubei/v1/next'));
  const searchPlayer = calls.filter((c) => c.videoId === 'searchVid02' && c.url.includes('/youtubei/v1/player'));
  assert.equal(searchNext.length, 1, 'Hover on ytd-video-renderer must send exactly 1 /next');
  assert.equal(searchPlayer.length, 1, 'Hover on ytd-video-renderer must also warm /player on /results');
});

test('watch-turbo: pointer moving onto ytd-video-preview / #inline-preview-player does NOT abort hover prefetch', async () => {
  const docListeners = new Map();
  let aborted = 0;
  const calls = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Chrome/135.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        LOGGED_IN: false,
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    queueMicrotask,
    addEventListener() {},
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
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: async (url, opts = {}) => {
        opts.signal?.addEventListener('abort', () => { aborted += 1; });
        calls.push(String(url));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  const anchor = {
    href: 'https://www.youtube.com/watch?v=prevVid0001',
    target: '',
    hasAttribute: () => false,
  };
  const card = {
    tagName: 'YTD-RICH-ITEM-RENDERER',
    contains: (el) => el === anchor || el === card,
    querySelector: () => anchor,
  };
  anchor.closest = (sel) => (sel === 'a[href]' ? anchor : sel.includes('ytd-rich-item-renderer') ? card : null);
  card.closest = (sel) => (sel.includes('ytd-rich-item-renderer') ? card : null);

  // Sibling overlay outside card DOM tree
  const previewPlayer = {
    id: 'inline-preview-player',
    closest: (sel) => (sel.includes('ytd-video-preview') || sel.includes('#inline-preview-player') ? previewPlayer : null),
  };

  for (const fn of docListeners.get('pointerover') || []) {
    fn({ pointerType: 'mouse', target: anchor });
  }
  await wait(40);
  // Pointer transitions from card onto sibling #inline-preview-player overlay BEFORE dwell finishes
  for (const fn of docListeners.get('pointerout') || []) {
    fn({ target: anchor, relatedTarget: previewPlayer });
  }
  await wait(140);

  assert.equal(aborted, 0, 'Moving onto #inline-preview-player must NOT abort hover prefetch');
  assert.ok(calls.some((u) => u.includes('/youtubei/v1/next')), 'Hover /next must still fire after moving onto preview overlay');
  assert.ok(calls.some((u) => u.includes('/youtubei/v1/player')), 'Hover /player must still fire after moving onto preview overlay');
});

test('watch-turbo: a.click() without prior pointerdown sets confirmed navW and hits hover cache / split-watch fast path', async () => {
  const docListeners = new Map();
  const netCalls = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Chrome/135.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        LOGGED_IN: false,
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    queueMicrotask,
    addEventListener() {},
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
  const stats = createStats();
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: {
      fetch: async (url, opts = {}) => {
        const u = String(url);
        netCalls.push(u);
        const body = opts.body ? JSON.parse(opts.body) : {};
        if (u.includes('/youtubei/v1/player')) {
          return new Response(JSON.stringify({ videoDetails: { videoId: body.videoId } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.includes('/youtubei/v1/next')) {
          return new Response(JSON.stringify({ contents: { ok: true } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('[{"playerResponse":{"fromNetworkGetWatch":true}}]', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  const anchor = {
    href: 'https://www.youtube.com/watch?v=clickOnly01',
    target: '',
    hasAttribute: () => false,
  };
  anchor.closest = (sel) => (sel === 'a[href]' ? anchor : null);

  // Programmatic a.click() WITHOUT any prior pointerdown
  for (const fn of docListeners.get('click') || []) {
    fn({ button: 0, target: anchor });
  }

  // Immediately YouTube's bubble-phase router calls fetch('/youtubei/v1/get_watch') with opaque Request
  const opaqueReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    clone() {
      return {
        arrayBuffer: async () =>
          new TextEncoder().encode(
            JSON.stringify({
              context: { client: { clientName: 'WEB' } },
              playerRequest: { videoId: 'clickOnly01' },
              watchNextRequest: { videoId: 'clickOnly01' },
            })
          ).buffer,
      };
    },
  };
  const res = await win.fetch(opaqueReq);
  const data = await res.json();
  assert.equal(data[0].playerResponse.fromNetworkGetWatch, true);
  assert.equal(
    netCalls.filter((u) => u.includes('/youtubei/v1/get_watch')).length,
    1,
    'a.click() without pointerdown must start urgent prefetch in click-capture and serve it without a second /get_watch'
  );
  assert.ok(stats.getWatchHits >= 1, 'Expected getWatchHits >= 1 from click-capture prefetch');
});

test('watch-turbo: yt-page-data-updated does not suppress immediate sidebar hover prefetch', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const netCalls = [];
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector: (sel) => (sel.includes('video') ? { readyState: 4, paused: false, isConnected: true } : null),
    querySelectorAll: () => [],
  };
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=currVid0001',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=currVid0001',
    },
    navigator: { userAgent: 'Chrome/130.0', connection: { saveData: false } },
    ytcfg: {
      data_: {
        INNERTUBE_CLIENT_NAME: 'WEB',
        INNERTUBE_CONTEXT_CLIENT_VERSION: '2.20260401.00.00',
        INNERTUBE_API_KEY: 'KEY123',
        HL: 'en',
        GL: 'US',
      },
    },
    Response,
    ReadableStream,
    TextEncoder,
    TextDecoder,
    AbortController,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    fetch: async () => new Response('{}', { status: 200 }),
    setTimeout,
    clearTimeout,
  };
  const stats = createStats();
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, predictiveWatchUi: true },
    stats,
    natives: {
      fetch: async (url) => {
        const u = String(url);
        netCalls.push(u);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  // Fire yt-page-data-updated (as happens right after spa-home-watch finishes)
  for (const fn of winListeners.get('yt-page-data-updated') || []) fn();

  // Wait 90ms (> 80ms onPageDataUpdated cooldown, < old 250ms cooldown) then hover sidebar
  await wait(90);
  const sidebarAnchor = {
    href: 'https://www.youtube.com/watch?v=sideHover01',
    target: '',
    hasAttribute: () => false,
    contains: () => false,
  };
  sidebarAnchor.closest = (sel) => (sel.includes('a[href]') ? sidebarAnchor : null);
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ pointerType: 'mouse', target: sidebarAnchor });
  }
  await wait(190);
  assert.ok(
    netCalls.some((u) => u.includes('/youtubei/v1/next')),
    'Immediate sidebar hover after yt-page-data-updated must not be suppressed by cooldown'
  );
  assert.ok(
    netCalls.some((u) => u.includes('/youtubei/v1/player')),
    'Immediate sidebar hover after yt-page-data-updated must also trigger split-watch /player'
  );
});

test('watch-turbo: cold desktop pointerdown on normal watch anchor triggers urgent split-watch /player + /next', async () => {
  const docListeners = new Map();
  const netCalls = [];
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = {
    location: {
      href: 'https://www.youtube.com/',
      origin: 'https://www.youtube.com',
      pathname: '/',
      search: '',
    },
    navigator: { userAgent: 'Chrome/130.0', connection: { saveData: false } },
    ytcfg: {
      data_: {
        INNERTUBE_CLIENT_NAME: 'WEB',
        INNERTUBE_CONTEXT_CLIENT_VERSION: '2.20260401.00.00',
        INNERTUBE_API_KEY: 'KEY123',
        HL: 'en',
        GL: 'US',
      },
    },
    Response,
    ReadableStream,
    TextEncoder,
    TextDecoder,
    AbortController,
    addEventListener() {},
    removeEventListener() {},
    fetch: async () => new Response('{}', { status: 200 }),
    setTimeout,
    clearTimeout,
  };
  const stats = createStats();
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, predictiveWatchUi: true },
    stats,
    natives: {
      fetch: async (url) => {
        const u = String(url);
        netCalls.push(u);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  const anchor = {
    href: 'https://www.youtube.com/watch?v=coldDown001',
    target: '',
    hasAttribute: () => false,
  };
  anchor.closest = (sel) => (sel === 'a[href]' ? anchor : null);
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ button: 0, target: anchor });
  }
  await wait(30);
  assert.ok(
    netCalls.some((u) => u.includes('/youtubei/v1/get_watch') || u.includes('/youtubei/v1/player')),
    'Cold desktop pointerdown on watch anchor must trigger urgent getWatch/split-watch, not only /next'
  );
});
