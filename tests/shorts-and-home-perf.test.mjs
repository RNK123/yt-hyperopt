import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { extractShortsTargetFromAnchor } from '../src/core/watch-turbo/extractors.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('modern Shorts cards extract params+playerParams, prefetch reel_item_watch + /player, preconnect googlevideo, and serve 0ms hits', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];
  const preconnected = [];
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();

  const doc = {
    hidden: false,
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: () => {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        LOGGED_IN: true,
        SESSION_INDEX: '0',
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261208' } },
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
      },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    addEventListener: (t, fn) => winListeners.set(t, fn),
    removeEventListener: () => {},
  };
  const baseFetch = async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.url;
    const body = typeof init?.body === 'string' ? init.body : '';
    networkCalls.push({ url: urlStr, body, priority: init?.priority });
    if (urlStr.includes('/youtubei/v1/player')) {
      return new Response(
        JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { formats: [{ url: 'https://rr1---sn-test.googlevideo.com/videoplayback?id=1' }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ ok: true, id: networkCalls.length }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  win.fetch = baseFetch;

  const handle = installWatchTurbo({
    win,
    doc,
    config,
    stats,
    natives: { setTimeout, clearTimeout, fetch: baseFetch },
    onPreconnectOrigin: (o) => preconnected.push(o),
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  // Prime auth
  await handle.handleFetch(
    '/youtubei/v1/next',
    { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' },
    '/youtubei/v1/next',
    baseFetch,
    win,
    ['/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' }]
  );
  handle.captureFromFetch('/youtubei/v1/next', { headers: { Authorization: 'SAPISIDHASH xyz' } });
  const callsAfterAuth = networkCalls.length;

  // Modern ytm-shorts-lockup-view-model-v2 card with params + playerParams on host
  const hostV2 = {
    data: {
      onTap: {
        innertubeCommand: {
          reelWatchEndpoint: { videoId: 'shortMod001', params: 'CA8wAToC', playerParams: '8AEB' },
        },
      },
    },
  };
  const anchorV2 = {
    href: 'https://www.youtube.com/shorts/shortMod001',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('ytm-shorts-lockup-view-model-v2') ? hostV2 : null),
  };
  assert.deepEqual(extractShortsTargetFromAnchor(anchorV2, 'https://www.youtube.com'), {
    videoId: 'shortMod001',
    params: 'CA8wAToC',
    playerParams: '8AEB',
  });

  // Hovering triggers dual reel_item_watch + /player prefetch
  docListeners.get('pointerover')({
    target: { closest: (sel) => (sel === 'a[href]' ? anchorV2 : null) },
  });
  await wait(45);

  const reelCall = networkCalls.slice(callsAfterAuth).find((c) => c.url.includes('reel_item_watch'));
  const playerCall = networkCalls.slice(callsAfterAuth).find((c) => c.url.includes('/youtubei/v1/player'));
  assert.ok(reelCall, 'reel_item_watch should be prefetched');
  assert.ok(playerCall, '/youtubei/v1/player should be prefetched in parallel on Desktop');
  assert.equal(JSON.parse(reelCall.body).playerRequest.params, '8AEB');
  assert.equal(JSON.parse(playerCall.body).params, '8AEB');
  assert.ok(preconnected.includes('https://rr1---sn-test.googlevideo.com'));

  // Opaque gzipped Request for BOTH reel_item_watch and /player hit 0ms cache
  const countBeforeHits = networkCalls.length;
  const gzReel = new Request('https://www.youtube.com/youtubei/v1/reel/reel_item_watch', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(
      Buffer.from(
        JSON.stringify({
          playerRequest: { videoId: 'shortMod001', params: '8AEB' },
          params: 'CA8wAToC',
          disablePlayerResponse: true,
        })
      )
    ),
  });
  const reelHit = await handle.handleFetch(gzReel, undefined, '/youtubei/v1/reel/reel_item_watch', baseFetch, win, [gzReel]);
  assert.equal(reelHit.status, 200);

  const gzPlayer = new Request('https://www.youtube.com/youtubei/v1/player', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from(JSON.stringify({ videoId: 'shortMod001', params: '8AEB' }))),
  });
  const playerHit = await handle.handleFetch(gzPlayer, undefined, '/youtubei/v1/player', baseFetch, win, [gzPlayer]);
  assert.equal(playerHit.status, 200);
  assert.equal(networkCalls.length, countBeforeHits, 'Both Shorts requests served from 0ms cache');
  assert.equal(stats.getWatchHits, 2);
});

test('player-shield skips Shorts /player during Home/Watch -> Shorts transition while patching speculative /watch from /shorts/', () => {
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=watchVid01', pathname: '/watch' },
    JSON,
  };
  const doc = { querySelector: () => null, getElementById: () => null };
  const stats = createStats();
  let shortsActive = true;
  const shield = installPlayerShield({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    isShortsNavActive: (vid) => shortsActive && vid === 'shortTrans1',
    isWatchNavActive: () => false,
  });

  // Transitioning from /watch -> /shorts/shortTrans1: graftUrl is still /watch, must NOT patch!
  const shortsPayload = {
    context: { client: { clientName: 'WEB', mainAppWebInfo: { graftUrl: '/watch?v=watchVid01' } } },
    videoId: 'shortTrans1',
    playbackContext: { contentPlaybackContext: {} },
  };
  const outShorts = shield.patchPayload(shortsPayload, { speculative: false });
  assert.equal(outShorts, shortsPayload, 'Shorts /player must not be patched with eAFgAQ');

  // Speculative /watch prefetch while standing on /shorts/ MUST still be patched!
  win.location.href = 'https://www.youtube.com/shorts/shortTrans1';
  win.location.pathname = '/shorts/shortTrans1';
  shortsActive = false;
  const specWatchPayload = {
    context: { client: { clientName: 'WEB', clientScreen: 'WATCH', mainAppWebInfo: { graftUrl: '/watch?v=nextVid01' } } },
    playerRequest: {
      videoId: 'nextVid01',
      playbackContext: { contentPlaybackContext: { referer: 'https://www.youtube.com/shorts/shortTrans1' } },
    },
  };
  const outWatch = shield.patchPayload(specWatchPayload, { speculative: true });
  assert.equal(outWatch.playerRequest.params, 'eAFgAQ');
});

test('proactive Home pre-warm on /watch, pinned against brC eviction, 0ms logo click, self-refresh bypass, and sidebar yield', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const logoAnchor = { href: 'https://www.youtube.com/', target: '', hasAttribute: () => false };

  const doc = {
    hidden: false,
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: () => {},
    querySelector: (sel) => (sel.includes('a#logo') ? logoAnchor : null),
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=vidHome01', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=vidHome01' },
    ytcfg: {
      data_: {
        LOGGED_IN: true,
        SESSION_INDEX: '0',
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientScreen: 'WATCH', mainAppWebInfo: { graftUrl: '/watch?v=vidHome01' } } },
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
      },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    addEventListener: (t, fn) => winListeners.set(t, fn),
    removeEventListener: () => {},
  };
  const baseFetch = async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.url;
    const body = typeof init?.body === 'string' ? init.body : '';
    networkCalls.push({ url: urlStr, body, priority: init?.priority });
    return new Response(JSON.stringify({ contents: { home: true, n: networkCalls.length } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  win.fetch = baseFetch;

  let warmedAssets = 0;
  let warmedMedia = 0;
  const fastTimeout = (fn, ms) => globalThis.setTimeout(fn, Math.min(ms, 20));
  const handle = installWatchTurbo({
    win,
    doc,
    config,
    stats,
    natives: { setTimeout: fastTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    onWarmPlayerAssets: () => { warmedAssets += 1; },
    onWarmMediaOrigin: () => { warmedMedia += 1; },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  await handle.handleFetch(
    '/youtubei/v1/next',
    { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' },
    '/youtubei/v1/next',
    baseFetch,
    win,
    ['/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' }]
  );
  handle.captureFromFetch('/youtubei/v1/next', { headers: { Authorization: 'SAPISIDHASH xyz' } });

  // Trigger playing on /watch -> proactively pre-warms FEwhat_to_watch at low priority
  docListeners.get('playing')({ target: { tagName: 'VIDEO', closest: () => null } });
  await wait(45);
  const homeWarm = networkCalls.find((c) => c.url.includes('/browse') && c.body.includes('FEwhat_to_watch'));
  assert.ok(homeWarm, 'Home FEwhat_to_watch should be proactively pre-warmed');
  assert.equal(homeWarm.priority, 'low');

  // Hovering 5 channels must NOT evict pinned Home record
  for (let i = 1; i <= 5; i++) {
    const ch = { href: `https://www.youtube.com/channel/UCchan000000000000000${i}`, target: '', hasAttribute: () => false };
    docListeners.get('pointerover')({ target: { closest: (s) => (s === 'a[href]' ? ch : null) } });
    await wait(70);
  }

  // like/video must NOT wipe FEwhat_to_watch
  await handle.handleFetch('/youtubei/v1/like/like', { method: 'POST', body: '{}' }, '/youtubei/v1/like/like', baseFetch, win, ['/youtubei/v1/like/like', { method: 'POST', body: '{}' }]);

  // Clicking logo (/) from /watch must NOT warm player assets/media origin!
  const warmBeforeLogo = warmedAssets + warmedMedia;
  winListeners.get('yt-navigate-start')({
    detail: { url: '/', endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } },
  });
  assert.equal(warmedAssets + warmedMedia, warmBeforeLogo, 'Leaving /watch for Home must not warm player/media');

  const callsBeforeLogoHit = networkCalls.length;
  const homeRes = await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]
  );
  assert.equal(homeRes.status, 200);
  assert.equal(networkCalls.length, callsBeforeLogoHit, 'Logo click served from pinned Home cache in 0ms');

  // Self-refresh on Home (already on '/') bypasses cache
  win.location.pathname = '/';
  win.location.href = 'https://www.youtube.com/';
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]
  );
  assert.equal(networkCalls.length, callsBeforeLogoHit + 1, 'Clicking logo while already on / refreshes Home');
});

test('SPA Home yt-page-data-fetched stages grid to 8 cards, memory-reclaimer restores visible images on nav-finish, and spa-heap-guard excludes Shorts swipes', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=v1', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=v1', assign: () => {} },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
  };
  const offloadedImg = {
    tagName: 'IMG',
    getAttribute: (n) => (n === 'src' ? 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' : n === 'data-ytho-offloaded' ? '1' : null),
    setAttribute() {},
    removeAttribute() {},
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: { appendChild() {} },
    documentElement: { setAttribute() {}, removeAttribute() {}, appendChild() {} },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), remove() {} }),
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('img[data-ytho-offloaded="1"]') ? [offloadedImg] : []),
    getElementsByTagName: () => ({ length: 1000 }),
  };
  const stats = createStats();
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    requestAnimationFrame: (fn) => fn(),
    requestIdleCallback: (fn) => globalThis.setTimeout(fn, 0),
    cancelIdleCallback: globalThis.clearTimeout,
  };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives }, null);
  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  const items = Array.from({ length: 14 }, (_, i) => ({ richItemRenderer: { content: { videoRenderer: { videoId: `v${i}` } } } }));
  const pageData = {
    url: '/',
    endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } },
    response: {
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: items } } } }],
        },
      },
    },
  };
  for (const fn of winListeners.get('yt-page-data-fetched') || []) fn({ detail: { pageData } });
  assert.equal(pageData.response.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 8);

  // yt-navigate-finish restores staged grid + visible offloaded images
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn({ detail: {} });
  await wait(20);
  assert.equal(pageData.response.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 14);

  // spa-heap-guard excludes consecutive Shorts swipes
  const guardWin = {
    location: { href: 'https://www.youtube.com/shorts/s1', origin: 'https://www.youtube.com', pathname: '/shorts/s1', search: '', assign: () => {} },
    addEventListener: (t, fn) => {
      if (!winListeners.has(`g:${t}`)) winListeners.set(`g:${t}`, []);
      winListeners.get(`g:${t}`).push(fn);
    },
  };
  const guardStats = createStats();
  const guard = installSpaHeapGuard(
    { win: guardWin, doc, config: { ...DEFAULT_CONFIG, spaNavResetThreshold: 3 }, stats: guardStats, natives },
    null
  );
  for (let i = 2; i <= 5; i++) {
    await wait(55);
    guardWin.location.pathname = `/shorts/s${i}`;
    guardWin.location.href = `https://www.youtube.com/shorts/s${i}`;
    for (const fn of winListeners.get('g:yt-navigate-finish') || []) fn();
  }
  assert.equal(guardStats.spaNavCount, 4);
  assert.equal(guard.isResetArmed(), false, 'Consecutive Shorts swipes must not arm hard reset');
});

test('shorts-turbo: reel_item_watch metadata-only hits cache when playerRequest.params is omitted, and sequence prefetches 2 upcoming Shorts', async () => {
  const networkCalls = [];
  const win = {
    location: { href: 'https://www.youtube.com/shorts/curShort001', origin: 'https://www.youtube.com', pathname: '/shorts/curShort001', search: '' },
    ytcfg: {
      data_: {
        LOGGED_IN: false,
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261208' } },
      },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
  const baseFetch = async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.url;
    const body = typeof init?.body === 'string' ? init.body : '';
    networkCalls.push({ url: urlStr, body });
    if (urlStr.includes('reel_watch_sequence')) {
      return new Response(JSON.stringify({
        entries: [
          { command: { reelWatchEndpoint: { videoId: 'seqShort001', params: 'P1', playerParams: '8AEB' } } },
          { command: { reelWatchEndpoint: { videoId: 'seqShort002', params: 'P2', playerParams: '8AEB' } } },
          { command: { reelWatchEndpoint: { videoId: 'seqShort003', params: 'P3', playerParams: '8AEB' } } },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.includes('/youtubei/v1/player')) {
      return new Response(JSON.stringify({ playabilityStatus: { status: 'OK' }, streamingData: { formats: [] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const fastTimeout = (fn, ms) => globalThis.setTimeout(fn, Math.min(ms, 20));
  const handle = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: fastTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  // Capture shortsDefaultPlayerParams='8AEB' from /player
  await handle.handleFetch('/youtubei/v1/player', {
    method: 'POST',
    body: JSON.stringify({ videoId: 'curShort001', params: '8AEB' }),
  }, '/youtubei/v1/player', baseFetch, win, ['/youtubei/v1/player', { method: 'POST', body: JSON.stringify({ videoId: 'curShort001', params: '8AEB' }) }]);

  // Trigger reel_watch_sequence -> should prefetch seqShort001 AND seqShort002 (not seqShort003)
  await handle.handleFetch('/youtubei/v1/reel/reel_watch_sequence', {
    method: 'POST',
    body: '{}',
  }, '/youtubei/v1/reel/reel_watch_sequence', baseFetch, win, ['/youtubei/v1/reel/reel_watch_sequence', { method: 'POST', body: '{}' }]);
  await wait(80);

  const prefetchedReels = networkCalls.filter((c) => c.url.includes('reel_item_watch')).map((c) => JSON.parse(c.body).playerRequest.videoId);
  assert.ok(prefetchedReels.includes('seqShort001'), 'Should prefetch Short #1');
  assert.ok(prefetchedReels.includes('seqShort002'), 'Should prefetch Short #2 concurrently');
  assert.equal(prefetchedReels.includes('seqShort003'), false, 'Should stop at 2-Short lookahead window');

  // Real reel_item_watch with disablePlayerResponse:true and OMITTED playerRequest.params must still hit 0ms cache
  const callsBeforeHit = networkCalls.length;
  const hitRes = await handle.handleFetch('/youtubei/v1/reel/reel_item_watch', {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'seqShort001' }, params: 'P1', disablePlayerResponse: true }),
  }, '/youtubei/v1/reel/reel_item_watch', baseFetch, win, ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'seqShort001' }, params: 'P1', disablePlayerResponse: true }) }]);
  assert.equal(hitRes.status, 200);
  assert.equal(networkCalls.length, callsBeforeHit, 'reel_item_watch metadata-only must hit 0ms cache even without playerRequest.params');
});

test('spa-heap-guard: skips reclaimer.onNavigate() on consecutive Shorts swipes and prefers querySelectorAll(*)', async () => {
  const winListeners = new Map();
  let qsaCalls = 0;
  let gtnCalls = 0;
  let reclaimCalls = 0;
  const win = {
    location: { href: 'https://www.youtube.com/shorts/s1', origin: 'https://www.youtube.com', pathname: '/shorts/s1', search: '', assign: () => {} },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: (sel) => { if (sel === '*') qsaCalls += 1; return { length: 100 }; },
    getElementsByTagName: () => { gtnCalls += 1; return { length: 100 }; },
  };
  const natives = {
    setTimeout: (fn) => globalThis.setTimeout(fn, 5),
    clearTimeout: globalThis.clearTimeout,
    requestIdleCallback: (fn) => globalThis.setTimeout(fn, 0),
  };
  const guard = installSpaHeapGuard(
    { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives },
    { onNavigate: () => { reclaimCalls += 1; } }
  );
  await wait(10);
  assert.equal(qsaCalls, 1);
  assert.equal(gtnCalls, 0);

  win.location.pathname = '/shorts/s2';
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  await wait(20);
  assert.equal(reclaimCalls, 0, 'Consecutive Shorts swipe must skip reclaimer.onNavigate()');
  assert.equal(guard.isResetArmed(), false);
});

test('shorts-turbo: decouples seeded reel_watch_sequence with warpWatchPrefetch=false and hydrates ytd-shorts asynchronously', async () => {
  const winListeners = new Map();
  const shortsEl = { firstShortsData: { videoId: 'seedVid001' }, reelWatchSequenceResponse: null, cachedReelWatchSequenceResponse: null };
  const win = {
    location: { href: 'https://www.youtube.com/shorts/seedVid001', origin: 'https://www.youtube.com', pathname: '/shorts/seedVid001', search: '' },
    ytcfg: { get: () => ({}), d: () => ({}) },
    Response: globalThis.Response,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
  };
  const doc = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null),
  };

  let resolveSeq;
  let seqCalls = 0;
  const baseFetch = () => {
    seqCalls += 1;
    return new Promise((r) => { resolveSeq = r; });
  };
  const handle = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: false },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  // 1. Seeded string-body request returns 200 {} immediately before baseFetch resolves
  const seqUrl = '/youtubei/v1/reel/reel_watch_sequence';
  const seqInit = { method: 'POST', body: JSON.stringify({ sequenceParams: 'SEQ_SEED' }) };
  const immediateRes = await handle.handleFetch(seqUrl, seqInit, seqUrl, baseFetch, win, [seqUrl, seqInit]);
  assert.equal(immediateRes.status, 200);
  assert.equal(await immediateRes.text(), '{}');
  assert.equal(seqCalls, 1);
  assert.equal(shortsEl.reelWatchSequenceResponse, null);

  // When real fetch resolves, ytd-shorts is hydrated asynchronously
  const seqPayload = { entries: [{ command: { reelWatchEndpoint: { videoId: 'nextShort01' } } }] };
  resolveSeq(new Response(JSON.stringify(seqPayload), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  await wait(20);
  assert.deepEqual(shortsEl.reelWatchSequenceResponse, seqPayload);
  assert.deepEqual(shortsEl.cachedReelWatchSequenceResponse, seqPayload);

  // 2. Opaque Request body with firstShortsData arriving on yt-navigate-finish
  shortsEl.firstShortsData = null;
  shortsEl.reelWatchSequenceResponse = null;
  shortsEl.cachedReelWatchSequenceResponse = null;
  const reqObj = new Request('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', {
    method: 'POST',
    body: JSON.stringify({ sequenceParams: 'SEQ_OPAQUE' }),
  });
  const opaqueRes = await handle.handleFetch(reqObj, undefined, seqUrl, baseFetch, win, [reqObj]);
  assert.equal(await opaqueRes.text(), '{}');
  assert.equal(seqCalls, 2);

  resolveSeq(new Response(JSON.stringify(seqPayload), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  await wait(10);
  assert.equal(shortsEl.reelWatchSequenceResponse, null, 'Must wait until firstShortsData is set');
  shortsEl.firstShortsData = { videoId: 'seedVid001' };
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  assert.deepEqual(shortsEl.reelWatchSequenceResponse, seqPayload);

  // 3. Continuation and seedless requests must NOT decouple
  const contInit = { method: 'POST', body: JSON.stringify({ sequenceParams: 'SEQ', continuation: 'CONT_TOK' }) };
  const contPromise = handle.handleFetch(seqUrl, contInit, seqUrl, baseFetch, win, [seqUrl, contInit]);
  resolveSeq(new Response(JSON.stringify({ entries: ['cont'] }), { status: 200 }));
  assert.deepEqual(await (await contPromise).json(), { entries: ['cont'] });

  const seedlessInit = { method: 'POST', body: JSON.stringify({ sequenceParams: 'SEQ', inputType: 'REEL_WATCH_INPUT_TYPE_SEEDLESS_SEQUENCE' }) };
  const seedlessPromise = handle.handleFetch(seqUrl, seedlessInit, seqUrl, baseFetch, win, [seqUrl, seedlessInit]);
  resolveSeq(new Response(JSON.stringify({ entries: ['seedless'] }), { status: 200 }));
  assert.deepEqual(await (await seedlessPromise).json(), { entries: ['seedless'] });

  // 4. Navigating away from /shorts/ cancels pending delivery
  shortsEl.reelWatchSequenceResponse = null;
  const abortInit = { method: 'POST', body: JSON.stringify({ sequenceParams: 'SEQ_ABORT' }) };
  await handle.handleFetch(seqUrl, abortInit, seqUrl, baseFetch, win, [seqUrl, abortInit]);
  win.location.pathname = '/';
  for (const fn of winListeners.get('yt-navigate-start') || []) fn({ detail: { url: '/' } });
  resolveSeq(new Response(JSON.stringify(seqPayload), { status: 200 }));
  await wait(20);
  assert.equal(shortsEl.reelWatchSequenceResponse, null, 'Navigating away must cancel stale sequence delivery');
});

test('content.css includes COW Shorts UI selectors for instant paint and containment', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');
  assert.ok(css.includes('ytd-reel-player-overlay-renderer-cow'));
  assert.ok(css.includes('desktop-shorts-player-controls'));
});
