import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { getWatchLookupKeys, storeBoundedGetWatch } from '../src/core/watch-turbo/body-utils.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('getWatchLookupKeys supports reverse 0-based/1-based playlistIndex and hintStartTimeSecs, and storeBoundedGetWatch enforces byte budget', () => {
  // 1-based URL index=3 matches 0-based ep.index=2 via idx-1
  const keys = getWatchLookupKeys({ videoId: 'vidA', playlistId: 'PL1', playlistIndex: 3, startTimeSecs: null }, 45);
  assert.ok(keys.includes('gw:vidA:PL1:3:'));
  assert.ok(keys.includes('gw:vidA:PL1:2:'));
  assert.ok(keys.includes('gw:vidA:PL1:4:'));
  assert.ok(keys.includes('gw:vidA:PL1::'));
  assert.ok(keys.includes('gw:vidA:PL1:3:45'));
  assert.ok(keys.includes('gw:vidA:PL1:2:45'));

  // Byte budget eviction keeps RAM strictly bounded
  const cache = new Map();
  const future = Date.now() + 180_000;
  storeBoundedGetWatch(cache, 'k1', { bytes: new Uint8Array(400), expiresAt: future }, 10, 1000);
  storeBoundedGetWatch(cache, 'k2', { bytes: new Uint8Array(400), expiresAt: future }, 10, 1000);
  storeBoundedGetWatch(cache, 'k3', { bytes: new Uint8Array(400), expiresAt: future }, 10, 1000);
  assert.equal(cache.has('k1'), false, 'Oldest entry evicted when total byte cap exceeded');
  assert.equal(cache.has('k2'), true);
  assert.equal(cache.has('k3'), true);
});

test('watch-turbo promotes hover stream to urgent on pointerdown (no self-abort on yt-navigate-start), supports card pointerdown, and guards dragged-off pointerdown', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const fetchCalls = [];
  let streamResolve = null;
  let aborted = false;

  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch(url, init) {
      fetchCalls.push({ url, body: init?.body, signal: init?.signal });
      init?.signal?.addEventListener?.('abort', () => { aborted = true; });
      return new Promise((resolve) => {
        streamResolve = resolve;
      });
    },
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=currVid0000', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    navigator: { connection: { saveData: false } },
    ytcfg: {
      get: (k) =>
        k === 'EXPERIMENT_FLAGS'
          ? { web_streaming_watch: true }
          : k === 'INNERTUBE_CONTEXT'
            ? { client: { clientName: 'WEB', clientScreen: 'BROWSE' } }
            : k === 'LOGGED_IN'
              ? false
              : undefined,
    },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    AbortController: globalThis.AbortController,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    querySelector: () => null,
  };
  const emitDoc = (t, ev) => { for (const fn of docListeners.get(t) || []) fn(ev); };
  const emitWin = (t, ev) => { for (const fn of winListeners.get(t) || []) fn(ev); };

  const stats = createStats();
  const claimedShieldVids = [];
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, fastPointerNavigation: false },
    stats,
    natives,
    patchPlaybackPayload: (p) => ({ ...p, params: 'eAFgAQ' }),
    onShieldPrefetchClaimed: (vid) => claimedShieldVids.push(vid),
  });

  // 1. Hover a yt-lockup-view-model card -> hover stream starts (clientScreen normalized from BROWSE -> WATCH)
  const cardAnchor = { href: 'https://www.youtube.com/watch?v=nextVid1111&list=PLx&index=3', target: '', hasAttribute: () => false };
  const cardEl = { querySelector: () => cardAnchor };
  const metaSpan = {
    closest: (sel) => (sel.includes('yt-lockup-view-model') ? cardEl : null),
  };
  emitDoc('pointerover', { target: metaSpan, pointerType: 'mouse', isTrusted: true, clientX: 500, clientY: 200 });
  await wait(35);
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].body.includes('"clientScreen":"WATCH"'), 'Normalizes BROWSE clientScreen to WATCH');

  // 2. Pointerdown on card metadata (non-anchor child!) promotes existing hover stream to urgent: true
  emitDoc('pointerdown', { target: metaSpan, pointerType: 'mouse', button: 0, isTrusted: true, clientX: 500, clientY: 200 });
  assert.equal(fetchCalls.length, 1, 'Reuses existing in-flight hover stream without duplicate fetch');

  // 3. yt-navigate-start with missing endpoint detail preserves navW and does NOT abort the promoted urgent stream!
  emitWin('yt-navigate-start', { detail: {} });
  assert.equal(aborted, false, 'Promoted urgent stream must NEVER be aborted on yt-navigate-start');

  // Resolve the stream and claim via /get_watch
  const payloadText = JSON.stringify([{ playerResponse: { playabilityStatus: { status: 'OK' } } }]);
  streamResolve(new Response(payloadText, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const claimRes = await win.fetch('/youtubei/v1/get_watch', {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'nextVid1111', playlistId: 'PLx' }, watchNextRequest: { videoId: 'nextVid1111', playlistId: 'PLx', playlistIndex: 2 } }),
  });
  assert.equal(claimRes.status, 200);
  assert.equal(stats.getWatchHits, 1);
  assert.deepEqual(claimedShieldVids, ['nextVid1111'], 'Notifies player-shield when pre-patched prefetch is claimed');

  // 4. Dragged-off pointerdown (pointercancel) clears unconfirmed navW so it never hijacks a different video!
  const dragAnchor = { href: 'https://www.youtube.com/watch?v=dragVid2222', target: '', hasAttribute: () => false };
  const dragTarget = { closest: (sel) => (sel === 'a[href]' ? dragAnchor : null) };
  emitDoc('pointerdown', { target: dragTarget, pointerType: 'mouse', button: 0, isTrusted: true, clientX: 500, clientY: 300 });
  emitDoc('pointercancel', {});
  // Wait for dragVid2222 fetch to finish and cache
  streamResolve(new Response(JSON.stringify([{ playerResponse: { videoDetails: { videoId: 'dragVid2222' } } }]), { status: 200 }));
  await wait(20);

  // Now an opaque gzipped Request for a DIFFERENT video otherVid3333 must NOT get dragVid2222!
  const otherGz = gzipSync(Buffer.from(JSON.stringify({ playerRequest: { videoId: 'otherVid3333' } })));
  const otherReq = new Request('https://www.youtube.com/youtubei/v1/get_watch', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: otherGz,
  });
  const countBefore = fetchCalls.length;
  const pOther = win.fetch(otherReq);
  await wait(20);
  assert.equal(fetchCalls.length, countBefore + 1, 'Dragged-off pointerdown must not hijack another video');
  streamResolve(new Response('[]', { status: 200 }));
  await pOther;
});

test('watch-turbo multi-scheme SAPISID auth computes exact SAPISIDHASH/1P/3P schemes and never mislabels __Secure-3PAPISID', async () => {
  const fetchHeaders = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=currA', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    navigator: { connection: { saveData: false } },
    crypto: globalThis.crypto,
    ytcfg: {
      get: (k) =>
        k === 'LOGGED_IN'
          ? true
          : k === 'EXPERIMENT_FLAGS'
            ? { web_streaming_watch: true }
            : k === 'INNERTUBE_CONTEXT'
              ? { client: { clientName: 'WEB' } }
              : undefined,
    },
    Response: globalThis.Response,
    TextEncoder: globalThis.TextEncoder,
    addEventListener() {},
  };
  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    hidden: false,
    cookie: '__Secure-1PAPISID=tok1p; __Secure-3PAPISID=tok3p',
    addEventListener: (t, fn) => {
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
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      fetch: async (_url, init) => {
        fetchHeaders.push(init?.headers || {});
        return new Response('[]', { status: 200 });
      },
    },
  });

  await wait(30); // Allow async SubtleCrypto SHA-1 to resolve
  const a = { href: 'https://www.youtube.com/watch?v=authVid9999', target: '', hasAttribute: () => false };
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ target: { closest: (s) => (s === 'a[href]' ? a : null) } });
  }
  await wait(40);
  assert.equal(fetchHeaders.length, 1);
  const auth = fetchHeaders[0].authorization || '';
  assert.ok(auth.includes('SAPISID1PHASH '), 'Includes SAPISID1PHASH for __Secure-1PAPISID');
  assert.ok(auth.includes('SAPISID3PHASH '), 'Includes SAPISID3PHASH for __Secure-3PAPISID');
  assert.equal(auth.includes('SAPISIDHASH '), false, 'Must NOT mislabel __Secure-3PAPISID as SAPISIDHASH');
});

test('sidebar-prefetch warms top sidebar videos sequentially after playing and preloads hovered video via preloadVideoByPlayerVars without polluting live streams', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const fetchCalls = [];
  const preloadCalls = [];
  const timers = [];

  const makeCard = (vid) => {
    const a = { href: `https://www.youtube.com/watch?v=${vid}`, target: '', hasAttribute: () => false };
    return { hidden: false, closest: () => null, querySelector: () => a, _anchor: a };
  };
  const cards = [makeCard('topVid00001'), makeCard('topVid00002'), makeCard('liveVid0003')];

  const videoEl = { tagName: 'VIDEO', readyState: 4, paused: false, seeking: false, closest: () => null };
  const moviePlayer = {
    classList: { contains: () => false },
    preloadVideoByPlayerVars(vars) {
      preloadCalls.push(vars);
    },
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=currVid0000', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    navigator: { connection: { saveData: false } },
    ytcfg: {
      get: (k) =>
        k === 'EXPERIMENT_FLAGS'
          ? { web_streaming_watch: true }
          : k === 'INNERTUBE_CONTEXT'
            ? { client: { clientName: 'WEB' } }
            : k === 'LOGGED_IN'
              ? false
              : undefined,
    },
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    getElementById: (id) => (id === 'movie_player' ? moviePlayer : null),
    querySelector: (sel) => (sel.includes('video') ? videoEl : null),
    querySelectorAll: (sel) => (sel.includes('yt-lockup-view-model') ? cards : []),
  };

  // Use accelerated timers for fast deterministic test
  const fastTimeout = (fn, ms) => {
    const id = globalThis.setTimeout(fn, Math.min(ms, 25));
    timers.push(id);
    return id;
  };
  const natives = {
    setTimeout: fastTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const vid = body.playerRequest.videoId;
      fetchCalls.push({ vid, priority: init.priority });
      const pr =
        vid === 'liveVid0003'
          ? { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: vid, isLiveContent: true } }
          : { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: vid } };
      return new Response(JSON.stringify([{ playerResponse: pr }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };

  const stats = createStats();
  installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  // Trigger playing event on main video -> starts sequential low-priority top-3 sidebar prefetch!
  for (const fn of docListeners.get('playing') || []) fn({ target: videoEl });
  await wait(160);

  assert.deepEqual(
    fetchCalls.map((c) => c.vid),
    ['topVid00001', 'topVid00002', 'liveVid0003'],
    'Prefetches top sidebar videos sequentially'
  );
  assert.ok(fetchCalls.every((c) => c.priority === 'low'), 'Idle sidebar prefetches use low network priority');
  assert.equal(preloadCalls.length, 1, 'Auto-preloads #1 top sidebar video once its get_watch finishes');
  assert.equal(preloadCalls[0].video_id, 'topVid00001');
  assert.equal(preloadCalls[0].raw_player_response.playabilityStatus.status, 'OK');

  // Hovering another cached normal video triggers #movie_player.preloadVideoByPlayerVars for that video!
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ target: { closest: (s) => (s === 'a[href]' ? cards[1]._anchor : null) } });
  }
  await wait(60);
  assert.equal(preloadCalls.length, 2);
  assert.equal(preloadCalls[1].video_id, 'topVid00002');

  // Hovering a live stream must NOT call preloadVideoByPlayerVars!
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ target: { closest: (s) => (s === 'a[href]' ? cards[2]._anchor : null) } });
  }
  await wait(60);
  assert.equal(preloadCalls.length, 2, 'Never preloads live streams');

  // Speculative PrefetchCoordinator Request hit does NOT evict rt.gwC, so real click STILL hits 0ms!
  const specGz = gzipSync(Buffer.from(JSON.stringify({ playerRequest: { videoId: 'topVid00001' } })));
  const specReq = new Request('https://www.youtube.com/youtubei/v1/get_watch', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: specGz,
  });
  const countBeforeSpec = fetchCalls.length;
  const specRes = await win.fetch(specReq);
  assert.equal(specRes.status, 200);
  assert.equal(fetchCalls.length, countBeforeSpec, 'Speculative hit served from cache');

  // Now real navigation click STILL hits 0ms from cache!
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=topVid00001', endpoint: { watchEndpoint: { videoId: 'topVid00001' } } } });
  }
  const navRes = await win.fetch('/youtubei/v1/get_watch', {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'topVid00001' } }),
  });
  assert.equal(navRes.status, 200);
  assert.equal(fetchCalls.length, countBeforeSpec, 'Real click still hits 0ms after speculative PrefetchCoordinator read');

  for (const id of timers) globalThis.clearTimeout(id);
});

test('watch-switch contention guards: idle-scheduler defers comments job during video swap, and page-load-accelerator warms SPA media origin & respects doc.hidden', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const jobCalls = [];
  const videoEl = { tagName: 'VIDEO', readyState: 4, paused: false, closest: () => null };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=vidA', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    navigator: { connection: { saveData: false } },
    yt: {
      scheduler: {
        instance: {
          addJob(fn, prio, delay) {
            jobCalls.push({ prio, delay });
          },
        },
      },
    },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    visibilityState: 'visible',
    head: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), remove() {} }),
    querySelector: (sel) => (sel.includes('video') ? videoEl : null),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const appended = [];
  const warmedFetches = [];
  const stats = createStats();
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch: async (url) => {
      warmedFetches.push(url);
      return { status: 204 };
    },
  };

  installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  // 1. On yt-navigate-start to /watch?v=vidB, videoEl still holds vidA's readyState=4 -> comments job MUST NOT promote!
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=vidB', endpoint: { watchEndpoint: { videoId: 'vidB' } } } });
  }
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.equal(jobCalls[0].prio, 0, 'Must NOT promote 1000ms comments job while new video is still loading');
  assert.equal(jobCalls[0].delay, 1000);

  // Once playing fires for vidB, comments job promotes normally!
  for (const fn of docListeners.get('playing') || []) fn({ target: videoEl });
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.equal(jobCalls[1].prio, 3);
  assert.equal(jobCalls[1].delay, 30);

  // 2. SPA yt-page-data-fetched warms googlevideo origin from ev.detail.pageData.playerResponse
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({
      detail: {
        pageData: {
          playerResponse: {
            streamingData: { serverAbrStreamingUrl: 'https://rr2---sn-spa.googlevideo.com/videoplayback?sabr=1' },
          },
        },
      },
    });
  }
  assert.ok(appended.some((el) => el.rel === 'preconnect' && el.href === 'https://rr2---sn-spa.googlevideo.com'));
  assert.ok(warmedFetches.includes('https://rr2---sn-spa.googlevideo.com/generate_204'));

  // 3. When doc.hidden === true (even if player-shield spoofed doc.visibilityState = 'visible'), skips /generate_204 warmup!
  doc.hidden = true;
  doc.visibilityState = 'visible';
  const countBeforeHidden = warmedFetches.length;
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({
      detail: {
        pageData: {
          playerResponse: {
            streamingData: { serverAbrStreamingUrl: 'https://rr9---sn-hidden.googlevideo.com/videoplayback?sabr=1' },
          },
        },
      },
    });
  }
  assert.equal(warmedFetches.length, countBeforeHidden, 'Respects doc.hidden even when visibilityState is spoofed visible');
});

test('player-shield markPrefetchClaimed marks video patchedOnce so sabr-probe does not treat claimed prefetch as unpatched', () => {
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=claimVid1', origin: 'https://www.youtube.com', pathname: '/watch' },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    addEventListener() {},
  };
  const doc = { readyState: 'complete', addEventListener() {}, querySelector: () => null };
  const shield = installPlayerShield({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  // Should execute cleanly and leave mode at param_first (not exhausted)
  shield.markPrefetchClaimed('claimVid1');
  assert.equal(shield.getMode('claimVid1'), 'param_first');
  assert.equal(shield.isExhausted('claimVid1'), false);
});
