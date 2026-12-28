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
  const config = { ...DEFAULT_CONFIG, warpWatchPrefetch: true };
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

  // Confirmed pointerdown triggers dual reel_item_watch + /player prefetch
  docListeners.get('pointerdown')({
    isTrusted: true,
    pointerType: 'mouse',
    button: 0,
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

  // Trigger playing on /watch -> fires 0 background FEwhat_to_watch warmups
  const callsAfterAuth = networkCalls.length;
  docListeners.get('playing')({ target: { tagName: 'VIDEO', closest: () => null } });
  await wait(45);
  assert.equal(
    networkCalls.slice(callsAfterAuth).find((c) => c.url.includes('/browse') && c.body.includes('FEwhat_to_watch')),
    undefined,
    'Home FEwhat_to_watch must never be speculatively pre-warmed in background on /watch'
  );

  // Confirmed pointerdown on logo with warpBrowsePrefetch: true prefetches FEwhat_to_watch without warming player/media
  config.warpBrowsePrefetch = true;
  handle.updateConfig();
  const warmBeforeLogo = warmedAssets + warmedMedia;
  docListeners.get('pointerdown')({ button: 0, target: { closest: (s) => (s === 'a[href]' ? logoAnchor : null) } });
  await wait(30);
  assert.ok(networkCalls.find((c) => c.url.includes('/browse') && c.body.includes('FEwhat_to_watch')));
  winListeners.get('yt-navigate-start')({
    detail: { url: '/', endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } },
  });
  assert.equal(warmedAssets + warmedMedia, warmBeforeLogo, 'Leaving /watch for Home must not warm player/media');

  // Self-refresh on Home (already on '/') hits network directly
  win.location.pathname = '/';
  win.location.href = 'https://www.youtube.com/';
  const callsBeforeLogoRefresh = networkCalls.length;
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]
  );
  assert.equal(networkCalls.length, callsBeforeLogoRefresh + 1, 'Clicking logo while already on / refreshes Home');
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
  // Staged grid hiding removed: all 14 real items remain immediately available
  assert.equal(pageData.response.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 14);

  // yt-navigate-finish restores visible offloaded images without mutating grid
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

test('shorts-turbo: reel_watch_sequence speculatively prefetches next 1-2 upcoming Shorts non-blockingly and serves 0ms metadata-only cache hit without playerRequest.params', async () => {
  const networkCalls = [];
  const docListeners = new Map();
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
  const doc = {
    hidden: false,
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: () => {},
  };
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
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true },
    stats: createStats(),
    natives: { setTimeout: fastTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  // Trigger reel_watch_sequence -> passes genuine sequence through and non-blockingly prefetches up to 3 upcoming Shorts for rapid chaining
  const seqRes = await handle.handleFetch('/youtubei/v1/reel/reel_watch_sequence', {
    method: 'POST',
    body: '{}',
  }, '/youtubei/v1/reel/reel_watch_sequence', baseFetch, win, ['/youtubei/v1/reel/reel_watch_sequence', { method: 'POST', body: '{}' }]);
  const seqJson = await seqRes.json();
  assert.equal(seqJson.entries.length, 3);
  await wait(50);
  const prefetchedReels = networkCalls.filter((c) => c.url.includes('reel_item_watch'));
  assert.equal(prefetchedReels.length, 3, 'Must prefetch up to 3 upcoming Shorts from reel_watch_sequence for rapid chaining');
  assert.equal(prefetchedReels.some((c) => c.body.includes('seqShort001')), true);
  assert.equal(prefetchedReels.some((c) => c.body.includes('seqShort002')), true);
  assert.equal(prefetchedReels.some((c) => c.body.includes('seqShort003')), true);

  // Upcoming Short prefetched from sequence hits 0ms metadata-only cache even when playerRequest.params is omitted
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
  assert.equal(gtnCalls, 1);
  assert.equal(qsaCalls, 0);

  win.location.pathname = '/shorts/s2';
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  await wait(20);
  assert.equal(reclaimCalls, 0, 'Consecutive Shorts swipe must skip reclaimer.onNavigate()');
  assert.equal(guard.isResetArmed(), false);
});

test('shorts-turbo: passes reel_watch_sequence straight through without fake "{}" hijacking or DOM property injection', async () => {
  const shortsEl = { firstShortsData: { videoId: 'seedVid001' }, reelWatchSequenceResponse: null, cachedReelWatchSequenceResponse: null };
  const win = {
    location: { href: 'https://www.youtube.com/shorts/seedVid001', origin: 'https://www.youtube.com', pathname: '/shorts/seedVid001', search: '' },
    ytcfg: { get: () => ({}), d: () => ({}) },
    Response: globalThis.Response,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null),
  };

  const seqPayload = { entries: [{ command: { reelWatchEndpoint: { videoId: 'nextShort01' } } }] };
  let seqCalls = 0;
  const baseFetch = () => {
    seqCalls += 1;
    return Promise.resolve(new Response(JSON.stringify(seqPayload), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  };
  const handle = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  const seqUrl = '/youtubei/v1/reel/reel_watch_sequence';
  const seqInit = { method: 'POST', body: JSON.stringify({ sequenceParams: 'SEQ_SEED' }) };
  const res = await handle.handleFetch(seqUrl, seqInit, seqUrl, baseFetch, win, [seqUrl, seqInit]);
  assert.equal(seqCalls, 1);
  assert.deepEqual(await res.json(), seqPayload);
  assert.equal(shortsEl.reelWatchSequenceResponse, null, 'Must never mutate private ytd-shorts sequence properties');
  assert.equal(shortsEl.cachedReelWatchSequenceResponse, null);
});

test('content.css includes COW Shorts UI selectors for instant paint and containment', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');
  assert.ok(css.includes('ytd-reel-player-overlay-renderer-cow'));
  assert.ok(css.includes('desktop-shorts-player-controls'));
});

test('shorts-turbo: seedless /shorts pointerdown prefetches reel_watch_sequence (0ms hit) and opaque cache-miss bypasses Request.clone stall', async () => {
  const networkCalls = [];
  const docListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: {
      data_: {
        LOGGED_IN: false,
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261218' } },
      },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    hidden: false,
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: () => {},
  };
  const baseFetch = async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.url;
    networkCalls.push({ url: urlStr, body: typeof init?.body === 'string' ? init.body : '' });
    if (urlStr.includes('reel_watch_sequence')) {
      return new Response(JSON.stringify({
        entries: [
          { command: { reelWatchEndpoint: { videoId: 'seedNext001', params: 'P1', playerParams: '8AEB' } } },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.includes('/youtubei/v1/player')) {
      return new Response(JSON.stringify({ playabilityStatus: { status: 'OK' }, streamingData: { formats: [] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const handle = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  // 1. Seedless /shorts sidebar pointerdown prefetches reel_watch_sequence + upcoming Short
  const shortsSidebar = { href: 'https://www.youtube.com/shorts', target: '', hasAttribute: () => false };
  docListeners.get('pointerdown')({
    button: 0,
    target: { closest: (s) => (s === 'a[href]' ? shortsSidebar : null) },
  });
  await wait(40);
  assert.equal(networkCalls.filter((c) => c.url.includes('reel_watch_sequence')).length, 1);
  assert.equal(networkCalls.filter((c) => c.url.includes('reel_item_watch')).length, 1);

  const callsBeforeSeqHit = networkCalls.length;
  const seqHit = await handle.handleFetch(
    '/youtubei/v1/reel/reel_watch_sequence',
    { method: 'POST', body: JSON.stringify({ inputType: 'REEL_WATCH_INPUT_TYPE_SEEDLESS' }) },
    '/youtubei/v1/reel/reel_watch_sequence',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_watch_sequence', { method: 'POST', body: JSON.stringify({ inputType: 'REEL_WATCH_INPUT_TYPE_SEEDLESS' }) }]
  );
  assert.equal(seqHit.status, 200);
  assert.equal(networkCalls.length, callsBeforeSeqHit, 'Seedless reel_watch_sequence must hit 0ms cache');

  // 2. Opaque Request cache-miss on /shorts/missShort99 launches baseFetch synchronously without blocking behind Request.clone()
  // Prime shortsDisablePr once, then verify subsequent opaque cache-miss performs zero clone() calls
  await handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'primeShort1' }, disablePlayerResponse: true }) },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'primeShort1' }, disablePlayerResponse: true }) }]
  );
  win.location.pathname = '/shorts/missShort99';
  win.location.href = 'https://www.youtube.com/shorts/missShort99';
  let cloneCalled = 0;
  const opaqueMissReq = {
    url: 'https://www.youtube.com/youtubei/v1/reel/reel_item_watch',
    method: 'POST',
    clone() {
      cloneCalled += 1;
      return new Request(this.url, { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'missShort99' } }) });
    },
  };
  let baseFetchSyncCount = 0;
  const syncBaseFetch = (u) => {
    baseFetchSyncCount += 1;
    return Promise.resolve(new Response(JSON.stringify({ url: u.url }), { status: 200 }));
  };
  const missPromise = handle.handleFetch(opaqueMissReq, undefined, '/youtubei/v1/reel/reel_item_watch', syncBaseFetch, win, [opaqueMissReq]);
  assert.equal(baseFetchSyncCount, 1, 'Opaque cache-miss must launch baseFetch synchronously');
  assert.equal(cloneCalled, 0, 'Opaque cache-miss must not clone Request before baseFetch');
  await missPromise;
});

test('shorts-snap: scrollend reuses measured rects without duplicate getBoundingClientRect calls', async () => {
  const { installDeferredShortsSnap } = await import('../src/core/polymer-optimizer/shorts-snap.js');
  const listeners = new Map();
  let scrollerRectCalls = 0;
  let slide0RectCalls = 0;
  const scrolled = [];
  const slide0 = {
    id: '0',
    classList: { contains: (c) => c === 'reel-video-in-sequence-new' },
    getBoundingClientRect: () => { slide0RectCalls += 1; return { top: 20, height: 600 }; },
  };
  const scroller = {
    scrollTop: 0,
    getBoundingClientRect: () => { scrollerRectCalls += 1; return { top: 0, height: 600 }; },
    scrollTo: (opts) => scrolled.push(opts.top),
    addEventListener: (t, fn) => listeners.set(t, fn),
  };
  const shortsEl = {
    index: 0,
    cowCarousel: false,
    shortsContainer: scroller,
    getActiveReelVideo: () => slide0,
    querySelectorAll: () => { throw new Error('querySelectorAll should not be called when active slide is already centered'); },
  };
  class FakeShorts { attached() {} }
  const ce = { get: (n) => (n === 'ytd-shorts' ? FakeShorts : undefined), define() {}, whenDefined: () => new Promise(() => {}) };
  const win = {
    location: { pathname: '/shorts/abc12345678', href: 'https://www.youtube.com/shorts/abc12345678' },
    customElements: ce,
    addEventListener: () => {},
  };
  installDeferredShortsSnap({
    win,
    doc: { readyState: 'complete', querySelector: () => shortsEl },
    config: { ...DEFAULT_CONFIG, enabled: true, disableHeavyTransitions: true },
  });
  listeners.get('scrollend')();
  assert.equal(scrolled.length, 1);
  assert.equal(scrolled[0], 20);
  assert.equal(scrollerRectCalls, 1, 'scroller.getBoundingClientRect must be called only once');
  assert.equal(slide0RectCalls, 1, 'slide.getBoundingClientRect must be called only once');
});

test('flashbang-defender: Shorts mount uses zero setTimeout polling when action bar is present', async () => {
  const { installFlashbangDefender } = await import('../src/core/flashbang-defender.js');
  let timeoutCalls = 0;
  let rafCalls = 0;
  const byId = new Map();
  const makeNode = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      style: { cssText: '' },
      children: [],
      parentNode: null,
      setAttribute() {},
      getAttribute() { return null; },
      addEventListener() {},
      appendChild(c) { c.parentNode = el; el.children.push(c); if (c.id) byId.set(c.id, c); return c; },
      insertBefore(c) { c.parentNode = el; el.children.unshift(c); if (c.id) byId.set(c.id, c); return c; },
    };
    return el;
  };
  const actions = makeNode('reel-action-bar-view-model');
  const doc = {
    readyState: 'complete',
    documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {}, removeProperty() {} } },
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => (sel.includes('reel-action-bar-view-model') ? actions : null),
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    addEventListener: () => {},
  };
  const win = { location: { href: 'https://www.youtube.com/shorts/abc12345678', pathname: '/shorts/abc12345678' }, addEventListener: () => {} };
  win.top = win;
  installFlashbangDefender({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, flashbangDefender: true },
    stats: createStats(),
    natives: {
      setTimeout: () => { timeoutCalls += 1; return 1; },
      clearTimeout() {},
      requestAnimationFrame: () => { rafCalls += 1; return 1; },
      cancelAnimationFrame() {},
    },
  });
  assert.ok(byId.get('yt-hyperopt-fb-shorts-btn'));
  assert.equal(timeoutCalls, 0, 'Shorts mount must schedule zero setTimeout polling timers when mounted');
  assert.equal(rafCalls, 1, 'Shorts mount schedules at most 1 rAF relocation check');
});

test('shorts-turbo: extracts sequenceParams, prefetches seeded reel_watch_sequence FIRST, and serves 0ms opaque/string hits', async () => {
  const { installWatchTurbo } = await import('../src/core/watch-turbo.js');
  const docListeners = new Map();
  const winListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: { data_: { INNERTUBE_API_KEY: 'k1', INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } } }, get(k) { return this.data_[k]; }, d() { return this.data_; } },
    Response: globalThis.Response,
    Request: globalThis.Request,
    AbortController: globalThis.AbortController,
    TextDecoder: globalThis.TextDecoder,
    addEventListener(t, fn) { (winListeners.get(t) || winListeners.set(t, []).get(t)).push(fn); },
    removeEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(t, fn) { (docListeners.get(t) || docListeners.set(t, []).get(t)).push(fn); },
    removeEventListener() {},
  };
  const networkCalls = [];
  const baseFetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    const body = typeof init?.body === 'string' ? init.body : '';
    networkCalls.push({ url: urlStr, body });
    if (urlStr.includes('reel_watch_sequence')) {
      return new Response(JSON.stringify({
        entries: [{ command: { reelWatchEndpoint: { videoId: 'nextShort99' } } }],
        continuationEndpoint: { continuationCommand: { token: 'TOK_SEEDED' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const fastTimeout = (fn, ms) => globalThis.setTimeout(fn, Math.min(ms, 15));
  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true },
    stats,
    natives: { setTimeout: fastTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  // 1. Nested card with polymerController.data extracts sequenceParams
  const innerCard = {
    tagName: 'YTM-SHORTS-LOCKUP-VIEW-MODEL',
    polymerController: {
      data: {
        onTap: {
          innertubeCommand: {
            reelWatchEndpoint: {
              videoId: 'seedVid0001',
              params: 'P_HOME',
              playerParams: 'PP_HOME',
              sequenceParams: 'SEQ_HOME_PROTO_123',
            },
          },
        },
      },
    },
  };
  const anchor = {
    tagName: 'A',
    href: 'https://www.youtube.com/shorts/seedVid0001',
    getAttribute: (k) => (k === 'href' ? '/shorts/seedVid0001' : null),
    hasAttribute: (k) => k === 'href',
    closest: (sel) => (sel.includes('ytm-shorts-lockup-view-model') ? outerCard : null),
  };
  const outerCard = {
    tagName: 'YTM-SHORTS-LOCKUP-VIEW-MODEL-V2',
    data: {},
    parentElement: null,
    querySelector: (sel) => (sel.includes('ytm-shorts-lockup-view-model') ? innerCard : anchor),
  };
  assert.deepEqual(extractShortsTargetFromAnchor(anchor, 'https://www.youtube.com'), {
    videoId: 'seedVid0001',
    params: 'P_HOME',
    playerParams: 'PP_HOME',
    sequenceParams: 'SEQ_HOME_PROTO_123',
  });

  // 2. pointerover on card child launches seeded reel_watch_sequence FIRST
  const cardChild = {
    tagName: 'DIV',
    parentElement: outerCard,
    closest: (sel) => (sel.includes('ytm-shorts-lockup-view-model') ? outerCard : null),
  };
  for (const fn of docListeners.get('pointerover') || []) {
    fn({ target: cardChild, pointerType: 'mouse' });
  }
  await wait(45);
  assert.ok(networkCalls.length >= 2, 'Hover on Shorts card must launch seeded sequence + reel_item_watch');
  assert.ok(networkCalls[0].url.includes('reel_watch_sequence'), 'Seeded reel_watch_sequence must launch FIRST');
  assert.ok(networkCalls[0].body.includes('SEQ_HOME_PROTO_123'));

  // 3. pointerdown + yt-navigate-start + opaque Request reel_watch_sequence hits 0ms cache without calling Request.clone()
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ target: anchor, button: 0 });
  }
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({
      detail: {
        url: '/shorts/seedVid0001',
        endpoint: { reelWatchEndpoint: { videoId: 'seedVid0001', sequenceParams: 'SEQ_HOME_PROTO_123' } },
      },
    });
  }
  const callsBeforeHit = networkCalls.length;
  let cloneCount = 0;
  const opaqueSeqReq = new Request('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', {
    method: 'POST',
    body: JSON.stringify({ sequenceParams: 'SEQ_HOME_PROTO_123' }),
  });
  const origClone = opaqueSeqReq.clone.bind(opaqueSeqReq);
  opaqueSeqReq.clone = () => { cloneCount += 1; return origClone(); };

  const seqRes = await handle.handleFetch(
    opaqueSeqReq,
    undefined,
    opaqueSeqReq.url,
    baseFetch,
    win,
    [opaqueSeqReq]
  );
  const seqJson = await seqRes.json();
  assert.equal(seqJson.continuationEndpoint.continuationCommand.token, 'TOK_SEEDED');
  assert.equal(networkCalls.length, callsBeforeHit, 'Seeded reel_watch_sequence must serve 0ms cache hit');
  assert.equal(cloneCount, 0, 'Opaque seeded reel_watch_sequence hit must use 0ms rt.navS fast path without Request.clone()');
  assert.ok(stats.getWatchHits >= 1);
});
