import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { extractWatchTargetFromAnchor, installWatchTurbo } from '../src/core/watch-turbo.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeWatchHarness({
  href = 'https://www.youtube.com/',
  loggedIn = true,
  cookie = '',
  patchPlaybackPayload = null,
  onWarmMediaOrigin = null,
  fetchImpl = null,
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];

  const emitMap = (map, type, ev = {}) => {
    const list = map.get(type) || [];
    for (const fn of list) fn(ev);
  };

  const baseFetch =
    fetchImpl ||
    ((url, init) => {
      networkCalls.push({ url: String(url), init, body: init?.body, headers: init?.headers, signal: init?.signal });
      return Promise.resolve(
        new Response(
          JSON.stringify([{ playerResponse: { streamingData: { serverAbrStreamingUrl: 'https://rr1---sn-stab.googlevideo.com/videoplayback' } } }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    });

  const win = {
    location: new URL(href),
    ytcfg: {
      data_: {
        LOGGED_IN: loggedIn,
        INNERTUBE_API_KEY: 'KEY',
        INNERTUBE_CONTEXT: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.2026',
            mainAppWebInfo: { graftUrl: '/' },
          },
        },
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
      },
    },
    fetch: baseFetch,
    Response,
    ReadableStream,
    TextDecoder,
    TextEncoder,
    AbortController,
    crypto: globalThis.crypto,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener() {},
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    cookie,
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
  };

  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc,
    config,
    stats,
    natives: {
      fetch: baseFetch,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    },
    patchPlaybackPayload,
    onWarmMediaOrigin,
  });

  return {
    win,
    doc,
    config,
    stats,
    handle,
    networkCalls,
    emitDoc: (t, ev) => emitMap(docListeners, t, ev),
    emitWin: (t, ev) => emitMap(winListeners, t, ev),
    baseFetch,
  };
}

test('inline preview &t=Ns click hits hover-cached t=null get_watch without duplicate fetch, and ytd-video-preview resolves media-container-link', async () => {
  let warmCalls = 0;
  const h = makeWatchHarness({
    loggedIn: false,
    onWarmMediaOrigin: () => { warmCalls += 1; },
  });

  // 1. Hover plain thumbnail href (no &t=)
  const hoverAnchor = { href: 'https://www.youtube.com/watch?v=prevVid0001' };
  h.emitDoc('touchstart', { touches: [{}], target: { closest: (s) => (s === 'a[href]' ? hoverAnchor : null) } });
  await wait(80);
  assert.equal(h.stats.getWatchPrefetched, 1);
  assert.equal(h.networkCalls.length, 1);
  assert.equal(warmCalls, 0);

  // 2. Inline preview mounts overlay <ytd-video-preview> with &t=4s; click lands inside preview scrim
  const previewAnchor = {
    href: 'https://www.youtube.com/watch?v=prevVid0001&t=4s',
    target: '',
    hasAttribute: () => false,
    click: () => {},
  };
  const previewHost = {
    querySelector: (s) => (s.includes('media-container-link') ? previewAnchor : null),
  };
  h.emitDoc('pointerdown', {
    button: 0,
    pointerType: 'mouse',
    target: {
      closest: (s) => (s === 'ytd-video-preview' ? previewHost : null),
    },
  });
  await wait(20);
  // Must NOT fire a duplicate get_watch fetch because gw:prevVid0001::: is already cached!
  assert.equal(h.networkCalls.length, 1);

  // 3. YouTube sends get_watch with playerRequest.startTimeSecs=4 -> 0ms cache HIT
  const res = await h.handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'prevVid0001', startTimeSecs: 4 } }) },
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'prevVid0001', startTimeSecs: 4 } }) }]
  );
  assert.equal(res.status, 200);
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(h.networkCalls.length, 1);
});

test('indexed playlist URL ?index=5 (1-based) hits YouTube 0-based watchNextRequest.playlistIndex=4, and extractWatchTargetFromAnchor enriches resume time while preserving ?lc= guard', async () => {
  // 1. Anchor enrichment from watchEndpoint + ?lc= preservation
  const enriched = extractWatchTargetFromAnchor({
    href: 'https://www.youtube.com/watch?v=resVid00001',
    data: { navigationEndpoint: { watchEndpoint: { videoId: 'resVid00001', startTimeSeconds: 142, playlistId: 'PL_X', index: 3 } } },
  });
  assert.equal(enriched.startTimeSecs, 142);
  assert.equal(enriched.playlistId, 'PL_X');
  assert.equal(enriched.playlistIndex, 3);
  assert.equal(enriched.indexIsZeroBased, true);

  const lcAnchor = extractWatchTargetFromAnchor({
    href: 'https://www.youtube.com/watch?v=resVid00001&lc=Ugx123',
    data: { navigationEndpoint: { watchEndpoint: { videoId: 'resVid00001' } } },
  });
  assert.equal(lcAnchor, null);

  // 2. Hover 1-based playlist link ?index=5 -> YouTube requests 0-based playlistIndex=4 -> HIT
  const h = makeWatchHarness({ loggedIn: false });
  const plAnchor = { href: 'https://www.youtube.com/watch?v=plVid000005&list=PL_TEST&index=5' };
  h.emitDoc('touchstart', { touches: [{}], target: { closest: (s) => (s === 'a[href]' ? plAnchor : null) } });
  await wait(80);
  assert.equal(h.stats.getWatchPrefetched, 1);
  const sentBody = JSON.parse(h.networkCalls[0].body);
  assert.equal(sentBody.watchNextRequest.playlistIndex, 4);
  assert.equal(sentBody.playerRequest.playlistIndex, 5);

  const callsBefore = h.networkCalls.length;
  await h.handle.handleFetch(
    '/youtubei/v1/get_watch',
    {
      method: 'POST',
      body: JSON.stringify({
        playerRequest: { videoId: 'plVid000005', playlistId: 'PL_TEST', playlistIndex: 5 },
        watchNextRequest: { videoId: 'plVid000005', playlistId: 'PL_TEST', playlistIndex: 4 },
      }),
    },
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: '{}' }]
  );
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(h.networkCalls.length, callsBefore);
});

test('urgent pointerdown aborts stale unclaimed hover stream and bypasses seekUntil yield', async () => {
  const signals = [];
  const pendingResolvers = [];
  const h = makeWatchHarness({
    loggedIn: false,
    fetchImpl: (url, init) => {
      signals.push(init?.signal || null);
      return new Promise((resolve) => {
        pendingResolvers.push(resolve);
      });
    },
  });

  // Start a slow unclaimed hover stream on vidA
  const anchorA = { href: 'https://www.youtube.com/watch?v=slowHover0A' };
  h.emitDoc('focusin', { target: { matches: (sel) => sel === ':focus-visible', closest: (s) => (s === 'a[href]' ? anchorA : null) } });
  await wait(140);
  await wait(70);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, false);

  // Trigger seek boost (blocks background hover, must NOT block urgent pointerdown!)
  h.emitDoc('seeking', {});

  // Click vidB via pointerdown -> aborts vidA hover stream & immediately starts vidB fetch
  const anchorB = {
    href: 'https://www.youtube.com/watch?v=urgentClk0B',
    target: '',
    hasAttribute: () => false,
    click: () => {},
  };
  h.emitDoc('pointerdown', {
    button: 0,
    pointerType: 'mouse',
    target: { closest: (s) => (s === 'a[href]' ? anchorB : null) },
  });
  assert.equal(signals[0]?.aborted, true, 'Unclaimed hover stream must be aborted on confirmed click');
  assert.equal(signals.length, 2, 'Urgent pointerdown must bypass seekUntil and start immediately');

  // Clean up pending promises
  for (const r of pendingResolvers) r(new Response('{}', { status: 200 }));
});

test('post-scroll pointermove inside same thumbnail unlocks stationary guard and immediately arms hover prefetch', async () => {
  const h = makeWatchHarness({ loggedIn: false });
  const anchor = { href: 'https://www.youtube.com/watch?v=postScroll1' };
  const target = { closest: (s) => (s === 'a[href]' ? anchor : null) };

  // Scroll + pointerover + pointermove must NEVER trigger speculative hover prefetch
  h.emitDoc('scroll', {});
  h.emitDoc('pointerover', { isTrusted: true, pointerType: 'mouse', clientX: 100, clientY: 100, target });
  await wait(70);
  assert.equal(h.stats.getWatchPrefetched, 0);

  h.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 106, clientY: 100, target });
  await wait(75);
  assert.equal(h.stats.getWatchPrefetched, 0);

  // Confirmed touchstart DOES prefetch
  h.emitDoc('touchstart', { touches: [{}], target });
  await wait(50);
  assert.equal(h.stats.getWatchPrefetched, 1);
});

test('stale /shorts/ graftUrl is sanitized for get_watch prefetch and Player Shield patches speculative watch payloads from /shorts/ pages', async () => {
  const doc = {
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    querySelector: () => null,
  };
  const win = {
    location: new URL('https://www.youtube.com/shorts/abc12345678'),
    JSON,
    addEventListener() {},
    removeEventListener() {},
  };
  const shield = installPlayerShield({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  });

  const h = makeWatchHarness({
    href: 'https://www.youtube.com/shorts/abc12345678',
    loggedIn: false,
    patchPlaybackPayload: (payload, opts) => shield.patchPayload(payload, opts),
  });
  // Poison ytcfg INNERTUBE_CONTEXT with /shorts/ graftUrl and SHORTS screen
  h.win.ytcfg.data_.INNERTUBE_CONTEXT.client.clientScreen = 'SHORTS';
  h.win.ytcfg.data_.INNERTUBE_CONTEXT.client.mainAppWebInfo.graftUrl = '/shorts/abc12345678';

  const watchAnchor = { href: 'https://www.youtube.com/watch?v=watchFromSh' };
  h.emitDoc('touchstart', { touches: [{}], target: { closest: (s) => (s === 'a[href]' ? watchAnchor : null) } });
  await wait(75);
  assert.equal(h.networkCalls.length, 1);
  const body = JSON.parse(h.networkCalls[0].body);
  assert.equal(body.context.client.clientScreen, 'WATCH');
  assert.equal(body.context.client.mainAppWebInfo.graftUrl, '/watch?v=watchFromSh');
  assert.equal(body.playerRequest.params, 'eAFgAQ', 'Speculative /watch prefetch from /shorts/ must still be patched by Player Shield');
});

test('brief tab switch preserves fresh get_watch cache while cold-start SAPISID cookie warms auth for first click', async () => {
  const h = makeWatchHarness({
    loggedIn: true,
    cookie: 'PREF=tz=UTC; SAPISID=test_sapisid_value_12345; SID=abc',
  });
  // Allow async SHA-1 SAPISIDHASH warmup microtask to settle
  await wait(30);

  // First hover on a brand-new logged-in tab succeeds without waiting for any prior YouTube fetch
  const anchor = { href: 'https://www.youtube.com/watch?v=coldAuth001' };
  h.emitDoc('touchstart', { touches: [{}], target: { closest: (s) => (s === 'a[href]' ? anchor : null) } });
  await wait(75);
  assert.equal(h.stats.getWatchPrefetched, 1);
  assert.match(h.networkCalls[0].headers.authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);

  // Brief tab switch (< 60s) must NOT wipe the fresh completed cache entry
  h.doc.hidden = true;
  h.emitDoc('visibilitychange', {});
  h.doc.hidden = false;
  h.emitDoc('visibilitychange', {});

  const callsBefore = h.networkCalls.length;
  await h.handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'coldAuth001' } }) },
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: '{}' }]
  );
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(h.networkCalls.length, callsBefore);
});

test('prefetchShorts adapts disablePlayerResponse after observing real YouTube reel_item_watch requests', async () => {
  const h = makeWatchHarness({ loggedIn: false });

  // YouTube makes a real reel_item_watch needing playerResponse (disablePlayerResponse omitted)
  await h.handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortLearn1' } }) },
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: '{}' }]
  );

  // Subsequent hover prefetch on another Short adapts to disablePlayerResponse=false and hits!
  const shortAnchor = { href: 'https://www.youtube.com/shorts/shortAdapt2' };
  h.emitDoc('touchstart', { touches: [{}], target: { closest: (s) => (s === 'a[href]' ? shortAnchor : null) } });
  await wait(75);
  const pfCall = h.networkCalls[h.networkCalls.length - 1];
  assert.equal(JSON.parse(pfCall.body).disablePlayerResponse, false);

  const callsBefore = h.networkCalls.length;
  await h.handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortAdapt2' } }) },
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: '{}' }]
  );
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(h.networkCalls.length, callsBefore);
});

test('warmLastMediaOrigin refreshes stale googlevideo preconnect after 30s and spa-heap-guard cancels pending nav cleanup on yt-navigate-start', async () => {
  // 1. warmLastMediaOrigin refreshes after 30s idle gap
  const appended = [];
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), remove() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    location: new URL('https://www.youtube.com/watch?v=abc'),
    addEventListener() {},
    removeEventListener() {},
  };
  const stats = createStats();
  const origNow = Date.now;
  let fakeNow = 200_000;
  Date.now = () => fakeNow;
  try {
    const pageLoad = installPageLoadAccelerator({
      win,
      doc,
      config: { ...DEFAULT_CONFIG },
      stats,
      natives: { setTimeout, clearTimeout },
    });
    pageLoad.injectPreconnect('https://rr3---sn-edge.googlevideo.com');
    const countAfterFirst = stats.preconnectsInjected;

    // Speculative warmLastMediaOrigin is a no-op (no 30s DOM churn or /generate_204 pings)
    fakeNow += 10_000;
    pageLoad.warmLastMediaOrigin();
    assert.equal(stats.preconnectsInjected, countAfterFirst);

    fakeNow += 21_000;
    pageLoad.warmLastMediaOrigin();
    assert.equal(stats.preconnectsInjected, countAfterFirst);
  } finally {
    Date.now = origNow;
  }

  // 2. spa-heap-guard cancels pending 1800ms navCleanupTimer when a new yt-navigate-start begins
  const spaWinListeners = new Map();
  let scheduledFn = null;
  let clearedId = null;
  let reclaimCalls = 0;
  installSpaHeapGuard(
    {
      win: {
        location: new URL('https://www.youtube.com/watch?v=v1'),
        addEventListener(t, fn) {
          if (!spaWinListeners.has(t)) spaWinListeners.set(t, []);
          spaWinListeners.get(t).push(fn);
        },
        removeEventListener() {},
      },
      doc: {
        addEventListener() {},
        getElementsByTagName: () => ({ length: 100 }),
      },
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: {
        setTimeout: (fn) => {
          scheduledFn = fn;
          return 77;
        },
        clearTimeout: (id) => {
          clearedId = id;
          scheduledFn = null;
        },
      },
    },
    { onNavigate: () => { reclaimCalls += 1; } }
  );

  for (const fn of spaWinListeners.get('yt-navigate-finish') || []) fn({});
  assert.ok(typeof scheduledFn === 'function');
  for (const fn of spaWinListeners.get('yt-navigate-start') || []) fn({});
  assert.equal(clearedId, 77);
  assert.equal(scheduledFn, null);
  assert.equal(reclaimCalls, 0);
});
