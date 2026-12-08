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

test('bimodal load fixes: yt-navigate-finish clears navW, sidebar skips hidden #below cards & resumes after hover pause, and streaming cache trims watchNext', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const fetchCalls = [];
  const timers = new Set();

  const makeCard = (vid, hidden = false) => {
    const anchor = {
      href: `https://www.youtube.com/watch?v=${vid}`,
      getAttribute: (n) => (n === 'href' ? `/watch?v=${vid}` : null),
      closest: () => null,
    };
    return {
      hidden,
      closest: (sel) => (hidden && sel === '[hidden]' ? {} : null),
      querySelector: () => anchor,
      _anchor: anchor,
    };
  };

  // 12 hidden cards in #below #related before #secondary cards
  const hiddenRelated = Array.from({ length: 12 }, (_, i) => makeCard(`hidVid000${i}`, true));
  const secCards = [makeCard('secTop00001'), makeCard('secTop00002'), makeCard('secTop00003')];
  const videoEl = { tagName: 'VIDEO', readyState: 4, paused: false, seeking: false, closest: () => null };

  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    getElementById: (id) => (id === 'movie_player' ? { classList: { contains: () => false } } : null),
    querySelector: (sel) => (sel === '#movie_player video' ? videoEl : null),
    querySelectorAll(sel) {
      if (sel.includes('#secondary')) return secCards;
      return [...hiddenRelated, ...secCards];
    },
  };

  const makeLargeWatchBody = (vid) =>
    JSON.stringify([
      { playerResponse: { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: vid } } },
      {
        watchNextResponse: {
          contents: {
            twoColumnWatchNextResults: {
              secondaryResults: {
                secondaryResults: {
                  results: Array.from({ length: 20 }, (_, i) => ({ compactVideoRenderer: { videoId: `s${i}` } })),
                },
              },
            },
          },
        },
      },
    ]);

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curVid00001', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=curVid00001' },
    ytcfg: {
      get: (k) =>
        k === 'EXPERIMENT_FLAGS'
          ? { web_streaming_watch: true }
          : k === 'INNERTUBE_CONTEXT'
            ? { client: { clientName: 'WEB', clientScreen: 'BROWSE', mainAppWebInfo: { graftUrl: '/results?search_query=foo' } }, clickTracking: { clickTrackingParams: 'stale' } }
            : k === 'LOGGED_IN'
              ? false
              : undefined,
    },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    AbortController: globalThis.AbortController,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  const natives = {
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(fn, Math.min(ms, 20));
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const vid = body.playerRequest.videoId;
      fetchCalls.push({ vid, body, priority: init?.priority });
      return new Response(makeLargeWatchBody(vid), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      });
    },
  };

  const stats = createStats();
  const handle = installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  // Simulate a watch navigation whose get_watch missed cache -> yt-navigate-finish must clear navW!
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=curVid00001', endpoint: { watchEndpoint: { videoId: 'curVid00001' } } } });
  }
  assert.equal(handle.isWatchNavActive(), true);
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn({ detail: {} });
  assert.equal(handle.isWatchNavActive(), false, 'yt-navigate-finish must clear navW so sidebar prefetch is not blocked for 15s');

  // Playing starts sidebar prefetch; brushing over a card pauses and then RESUMES remaining queue!
  for (const fn of docListeners.get('playing') || []) fn({ target: videoEl });
  await wait(35);
  // Brief hover over secCards[2] pauses sidebar timer mid-queue
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ target: { closest: (s) => (s === 'a[href]' ? secCards[2]._anchor : null) } });
  }
  await wait(120);

  const fetchedIds = [...new Set(fetchCalls.map((c) => c.vid))];
  assert.ok(fetchedIds.includes('secTop00001'), 'Skips hidden #below cards and prefetches #secondary #1');
  assert.ok(fetchedIds.includes('secTop00002'), 'Resumes sidebar queue after hover pause instead of permanently aborting');
  assert.ok(fetchedIds.includes('secTop00003'));
  assert.ok(stats.payloadItemsTrimmed >= 8, 'Streaming get_watch trims watchNextResponse before caching in gwC');
  // Context cleanup: stale /results graftUrl and clickTracking stripped
  assert.equal(fetchCalls[0].body.context.client.clientScreen, 'WATCH');
  assert.equal(fetchCalls[0].body.context.client.mainAppWebInfo.graftUrl, '/watch?v=secTop00001');
  assert.equal(fetchCalls[0].body.context.clickTracking, undefined);

  for (const id of timers) globalThis.clearTimeout(id);
});

test('bimodal load fixes: Home speculative PrefetchCoordinator never steals gwC, resume t-drift & idx 0/null match, Home scroll-settle prefetches, and logged-in x-origin + params preserved', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const fetchCalls = [];
  const timers = new Set();

  const homeAnchor = {
    href: 'https://www.youtube.com/watch?v=homeVid0001&t=120s',
    getAttribute: (n) => (n === 'href' ? '/watch?v=homeVid0001&t=120s' : null),
    closest: (sel) =>
      sel.includes('ytd-rich-item-renderer')
        ? {
            data: {
              content: {
                videoRenderer: {
                  navigationEndpoint: {
                    watchEndpoint: {
                      videoId: 'homeVid0001',
                      params: 'YAHI_TEST_PARAM',
                      startTimeSeconds: 120.7,
                    },
                  },
                },
              },
            },
          }
        : null,
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    cookie: 'SAPISID=abc123; __Secure-1PAPISID=def456',
    elementFromPoint: () => ({ closest: (s) => (s === 'a[href]' ? homeAnchor : null) }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelector: () => null,
  };

  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      get: (k) =>
        k === 'EXPERIMENT_FLAGS'
          ? { web_streaming_watch: true }
          : k === 'INNERTUBE_CONTEXT'
            ? { client: { clientName: 'WEB', clientScreen: 'BROWSE' } }
            : k === 'LOGGED_IN'
              ? true
              : k === 'SESSION_INDEX'
                ? '0'
                : undefined,
    },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    AbortController: globalThis.AbortController,
    crypto: globalThis.crypto,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  const natives = {
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(fn, Math.min(ms, 20));
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
    fetch: async (_url, init) => {
      fetchCalls.push({ body: JSON.parse(init.body), headers: init.headers });
      return new Response(JSON.stringify([{ playerResponse: { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'homeVid0001' } } }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };

  const stats = createStats();
  const handle = installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
  // Simulate captured XHR auth header without x-origin -> buildAuthHeaders must still supply x-origin!
  handle.captureHeaders([['authorization', 'SAPISIDHASH 123_abc_u'], ['x-goog-authuser', '0']]);

  // 1. Move mouse on Home page, scroll, and wait for scroll-settle re-probe -> triggers Home prefetch!
  for (const fn of docListeners.get('pointermove') || []) {
    fn({ isTrusted: true, pointerType: 'mouse', clientX: 200, clientY: 200 });
  }
  for (const fn of docListeners.get('scroll') || []) fn({});
  await wait(80);
  assert.equal(fetchCalls.length, 1, 'Scroll-settle re-probes and prefetches on Home (/) route too');
  assert.equal(fetchCalls[0].headers['x-origin'], 'https://www.youtube.com', 'buildAuthHeaders always includes x-origin when logged in');
  assert.equal(fetchCalls[0].body.playerRequest.params, 'YAHI_TEST_PARAM', 'Extracts and forwards nested card watchEndpoint.params');

  // 2. Repeated speculative PrefetchCoordinator requests on Home (/) must NOT evict gwC!
  for (let i = 0; i < 2; i++) {
    const specReq = new Request('https://www.youtube.com/youtubei/v1/get_watch', {
      method: 'POST',
      body: JSON.stringify({ playerRequest: { videoId: 'homeVid0001' } }),
    });
    const specRes = await win.fetch(specReq);
    assert.equal(specRes.status, 200);
  }
  assert.equal(fetchCalls.length, 1, 'Repeated speculative Home PrefetchCoordinator calls do not evict gwC');

  // 3. Real click with drifted inline-preview startTimeSecs (124s vs cached 120s) STILL hits 0ms!
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=homeVid0001&t=124s', endpoint: { watchEndpoint: { videoId: 'homeVid0001', startTimeSeconds: 124.9 } } } });
  }
  const clickRes = await win.fetch('/youtubei/v1/get_watch', {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'homeVid0001', startTimeSecs: 124 } }),
  });
  assert.equal(clickRes.status, 200);
  assert.equal(fetchCalls.length, 1, 'Real click with drifted t=124s still hits gwC cached at t=120s');

  for (const id of timers) globalThis.clearTimeout(id);
});

test('split-watch (Firefox UA): parallel /player + /next prefetch, early preloadVideoByPlayerVars before /next, 0ms mid-flight Chunk 1 claim, and gwC caching', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const preloadCalls = [];
  const preconnects = [];
  const timers = new Set();

  let resolveNext1 = null;
  let playerCalls = 0;
  let nextCalls = 0;

  const anchor1 = { href: 'https://www.youtube.com/watch?v=splitVid001', target: '', hasAttribute: () => false };
  const anchor2 = { href: 'https://www.youtube.com/watch?v=splitVid002', target: '', hasAttribute: () => false };
  const moviePlayer = {
    classList: { contains: () => false },
    preloadVideoByPlayerVars: (v) => preloadCalls.push(v),
  };
  const videoEl = { tagName: 'VIDEO', readyState: 4, paused: true, seeking: false, closest: () => null };

  const win = {
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/watch?v=curSplit000', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    ytcfg: {
      get: (k) =>
        k === 'EXPERIMENT_FLAGS'
          ? { web_streaming_watch: true }
          : k === 'INNERTUBE_CONTEXT'
            ? { client: { clientName: 'WEB', clientScreen: 'WATCH' } }
            : k === 'LOGGED_IN'
              ? false
              : undefined,
    },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    AbortController: globalThis.AbortController,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    getElementById: (id) => (id === 'movie_player' ? moviePlayer : null),
    querySelector: (s) => (s.includes('video') ? videoEl : null),
    querySelectorAll: () => [],
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };

  const natives = {
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(fn, Math.min(ms, 15));
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
    fetch: (url, init) => {
      const u = String(url);
      if (u.includes('/youtubei/v1/player')) {
        playerCalls += 1;
        const vid = JSON.parse(init.body).videoId;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              playabilityStatus: { status: 'OK' },
              videoDetails: { videoId: vid },
              streamingData: { serverAbrStreamingUrl: `https://rr1---sn-test.googlevideo.com/videoplayback?v=${vid}` },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      if (u.includes('/youtubei/v1/next')) {
        nextCalls += 1;
        const vid = JSON.parse(init.body).videoId;
        const nextJson = JSON.stringify({
          contents: {
            twoColumnWatchNextResults: {
              secondaryResults: {
                secondaryResults: {
                  results: Array.from({ length: 16 }, (_, i) => ({ compactVideoRenderer: { videoId: `s${i}` } })),
                },
              },
            },
          },
          videoId: vid,
        });
        if (vid === 'splitVid001') {
          return new Promise((resolve) => {
            resolveNext1 = () => resolve(new Response(nextJson, { status: 200, headers: { 'Content-Type': 'application/json' } }));
          });
        }
        return Promise.resolve(new Response(nextJson, { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    },
  };

  const stats = createStats();
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives,
    onPreconnectOrigin: (o) => preconnects.push(o),
  });

  // 1. Hover splitVid001 -> /player resolves immediately, /next still pending -> preconnect + preloadVideoByPlayerVars fire BEFORE /next!
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ target: { closest: (s) => (s === 'a[href]' ? anchor1 : null) } });
  }
  await wait(80);
  assert.equal(playerCalls, 1);
  assert.equal(nextCalls, 1);
  assert.ok(preconnects.includes('https://rr1---sn-test.googlevideo.com'), 'Preconnects googlevideo from /player before /next finishes');
  assert.equal(preloadCalls.length, 1, 'Preloads player buffer even when current video is paused');
  assert.equal(preloadCalls[0].video_id, 'splitVid001');

  // 2. Click splitVid001 mid-flight while /next is STILL pending -> Chunk 1 (playerResponse) arrives immediately!
  const claimRes = await win.fetch('/youtubei/v1/get_watch', {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'splitVid001' } }),
  });
  assert.equal(claimRes.status, 200);
  const reader = claimRes.body.getReader();
  const chunk1 = new TextDecoder().decode((await reader.read()).value);
  assert.ok(chunk1.includes('"playerResponse"') && chunk1.includes('STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE'));
  assert.equal(stats.getWatchSplitFastPaths, 1);

  // Resolve /next -> Chunk 2 (trimmed watchNextResponse) arrives and closes stream cleanly
  resolveNext1();
  const restChunks = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    restChunks.push(new TextDecoder().decode(value));
  }
  const fullArr = JSON.parse(chunk1 + restChunks.join(''));
  assert.equal(fullArr.length, 2);
  assert.equal(fullArr[0].playerResponse.videoDetails.videoId, 'splitVid001');
  assert.equal(fullArr[1].responseType, 'STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE');

  // 3. Hover splitVid002 and let both /player + /next finish -> cached in gwC for 0ms hit!
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ target: { closest: (s) => (s === 'a[href]' ? anchor2 : null) } });
  }
  await wait(80);
  const cachedRes = await win.fetch('/youtubei/v1/get_watch', {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'splitVid002' } }),
  });
  assert.equal(cachedRes.status, 200);
  assert.equal(stats.getWatchCacheHits, 1);
  const cachedArr = await cachedRes.json();
  assert.equal(cachedArr.length, 2);
  assert.equal(cachedArr[0].playerResponse.videoDetails.videoId, 'splitVid002');

  for (const id of timers) globalThis.clearTimeout(id);
});

test('split-watch cold miss synthesis (Firefox UA, gzipped Request, poToken forwarded) + /player error fallback', async () => {
  const timers = new Set();
  const playerBodies = [];
  let baseFallbackCount = 0;

  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Firefox/140.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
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
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    AbortController: globalThis.AbortController,
    addEventListener: (t, fn) => {
      if (t === 'yt-navigate-start') win._onNavStart = fn;
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const natives = {
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(fn, Math.min(ms, 15));
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes('/youtubei/v1/player')) {
        const b = JSON.parse(init.body);
        playerBodies.push(b);
        if (b.videoId === 'failCold001') {
          return new Response('err', { status: 500 });
        }
        return new Response(JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: b.videoId } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/youtubei/v1/next')) {
        return new Response(JSON.stringify({ contents: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      baseFallbackCount += 1;
      return new Response('[{"playerResponse":{"videoDetails":{"videoId":"fallback"}}}]', { status: 200 });
    },
  };

  const stats = createStats();
  installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  const coldPayload = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'coldVid0001', serviceIntegrityDimensions: { poToken: 'PO_TOKEN_123' } },
    watchNextRequest: { videoId: 'coldVid0001' },
  };
  const gzReq = new Request('https://www.youtube.com/youtubei/v1/get_watch', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' },
    body: gzipSync(Buffer.from(JSON.stringify(coldPayload))),
  });
  win._onNavStart?.({ detail: { url: '/watch?v=coldVid0001', endpoint: { watchEndpoint: { videoId: 'coldVid0001' } } } });
  const res = await win.fetch(gzReq);
  assert.equal(res.status, 200);
  const arr = await res.json();
  assert.equal(arr.length, 2);
  assert.equal(arr[0].playerResponse.videoDetails.videoId, 'coldVid0001');
  assert.equal(playerBodies[0].serviceIntegrityDimensions.poToken, 'PO_TOKEN_123', 'Forwards poToken verbatim');
  assert.equal(stats.getWatchSplitFastPaths, 1);

  // /player 500 falls back cleanly to baseFetch without fake 200
  const failRes = await win.fetch('/youtubei/v1/get_watch', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'failCold001' },
      watchNextRequest: { videoId: 'failCold001' },
    }),
  });
  assert.equal(failRes.status, 200);
  assert.equal(baseFallbackCount, 1);

  for (const id of timers) globalThis.clearTimeout(id);
});

test('multi-route viewport prefetch (Home), scroll-settle re-scan, HTTP 429 backoff, and pointerup sibling anchor fix', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const fetchCalls = [];
  const timers = new Set();

  const makeHomeCard = (vid, top, left) => {
    const a = { href: `https://www.youtube.com/watch?v=${vid}`, target: '', hasAttribute: () => false };
    return {
      hidden: false,
      closest: () => null,
      getBoundingClientRect: () => ({ top, bottom: top + 180, left, width: 300, height: 180 }),
      querySelector: () => a,
      _anchor: a,
    };
  };
  let cards = [
    makeHomeCard('belowFold01', 1600, 0),
    makeHomeCard('row1Right01', 100, 400),
    makeHomeCard('row1Left001', 100, 0),
  ];

  const win = {
    innerHeight: 900,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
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
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    AbortController: globalThis.AbortController,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: () => null,
    querySelectorAll: (s) => (s.includes('ytd-rich-item-renderer') ? cards : []),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  let return429 = false;
  const natives = {
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(fn, Math.min(ms, 15));
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
    fetch: async (_url, init) => {
      const vid = JSON.parse(init.body).playerRequest.videoId;
      fetchCalls.push(vid);
      if (return429) return new Response('', { status: 429 });
      return new Response(JSON.stringify([{ playerResponse: { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: vid } } }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };

  const stats = createStats();
  const handle = installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
  await wait(120);

  // Viewport reading order: row1Left001 -> row1Right01 -> belowFold01
  assert.equal(fetchCalls[0], 'row1Left001');
  assert.equal(fetchCalls[1], 'row1Right01');
  assert.ok(fetchCalls.includes('belowFold01'));

  // Scroll-settle re-scan discovers newly visible card
  cards = [makeHomeCard('scrollNew01', 120, 0), ...cards];
  for (const fn of docListeners.get('scroll') || []) fn({});
  await wait(80);
  assert.ok(fetchCalls.includes('scrollNew01'), 'Scroll-settle re-scan prefetches newly visible Home card');

  // Sibling anchor pointerdown -> pointerup on same videoId must NOT clear navW!
  const siblingThumb = { href: 'https://www.youtube.com/watch?v=sibVid00001', target: '', hasAttribute: () => false };
  const siblingTitle = { href: 'https://www.youtube.com/watch?v=sibVid00001', target: '', hasAttribute: () => false };
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ button: 0, pointerType: 'mouse', target: { closest: (s) => (s === 'a[href]' ? siblingThumb : null) } });
  }
  for (const fn of docListeners.get('pointerup') || []) {
    fn({ target: { closest: (s) => (s === 'a[href]' ? siblingTitle : null) } });
  }
  assert.equal(handle.isWatchNavActive(), true, 'pointerup on sibling <a> of same video preserves navW');

  // HTTP 429 triggers backoff cooldown
  return429 = true;
  cards = [makeHomeCard('rateLimit01', 120, 0)];
  for (const fn of docListeners.get('scroll') || []) fn({});
  await wait(60);
  const countAt429 = fetchCalls.length;
  cards = [makeHomeCard('rateLimit02', 120, 0)];
  for (const fn of docListeners.get('scroll') || []) fn({});
  await wait(60);
  assert.equal(fetchCalls.length, countAt429, 'HTTP 429 pauses viewport prefetch during backoff cooldown');

  for (const id of timers) globalThis.clearTimeout(id);
});
