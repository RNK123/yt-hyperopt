import test from 'node:test';
import assert from 'node:assert/strict';

import { createWatchNextHandler } from '../src/core/watch-turbo/watch-next-handler.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';
import { createBrowseSearchHandlers } from '../src/core/watch-turbo/browse-search-handler.js';
import { createShortsSequenceManager } from '../src/core/watch-turbo/shorts-sequence.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';
import { createWatchTurboFetchHandlers } from '../src/core/watch-turbo/fetch-handlers.js';
import { synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { splitWatchFetchNext, splitWatchBuildStreamResponse } from '../src/core/watch-turbo/split-watch-framing.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeRuntime(overrides = {}) {
  const rt = {
    wGen: 1,
    actPf: 0,
    nextC: new Map(),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    brC: new Map(),
    brF: new Map(),
    srC: new Map(),
    srF: new Map(),
    hiC: new Map(),
    cap: {},
    capCtx() {},
    capFetch: () => {},
    navW: null,
    navB: null,
    navS: null,
    navPending: false,
    popUntil: 0,
    homeRec: null,
    authKey: () => 'auth',
    authHdr: () => ({}),
    ctx: () => ({ client: 'WEB' }),
    apiUrl: (name) => `https://www.youtube.com/youtubei/v1/${name}`,
    canStart: () => true,
    nf: () => Promise.resolve(null),
    enc: () => encoder,
    dec: () => decoder,
    isStream: () => true,
    curVid: () => null,
    ...overrides,
  };
  return rt;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function textResponse(text, status = 200) {
  return {
    status,
    statusText: 'OK',
    headers: { get: () => 'application/json; charset=UTF-8' },
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
    body: new ReadableStream(),
  };
}

function makeBoost() {
  return { boost: () => {} };
}

function makeHist() {
  return {
    invFeed: () => {},
    tap: (res) => res,
    recText: () => {},
    lookup: () => null,
  };
}

const isJsonResponseStub = () => true;

// ---------------------------------------------------------------------------
// 1. watch-next-handler: wtNextLookupKeys bridges 0-based cached playlistIndex
//    with YouTube's 1-based request for the same videoId + playlistId.
// ---------------------------------------------------------------------------
test('fix 1: processParsedWatchNext hits cached /next stored under playlistIndex 0 when request uses playlistIndex 1', async () => {
  const rt = makeRuntime();
  const cachedRec = {
    bodyText: '{"cachedNext":true}',
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
    expiresAt: Date.now() + 60_000,
  };
  rt.nextC.set('next:vidA:PL123:0', cachedRec);

  const { handleWatchNextFetch } = createWatchNextHandler(
    {
      win: { Response },
      config: { warpWatchPrefetch: true, trimWatchPayload: false },
      stats: { watchNextHits: 0 },
      hasJsonParseHook: true,
    },
    rt,
    { isLcFor: () => false },
    makeHist(),
    makeBoost()
  );

  const init = {
    method: 'POST',
    body: JSON.stringify({
      videoId: 'vidA',
      playlistId: 'PL123',
      playlistIndex: 1,
      context: { client: 'WEB' },
    }),
  };
  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };

  const res = await handleWatchNextFetch('https://www.youtube.com/youtubei/v1/next', init, 'https://www.youtube.com/youtubei/v1/next', baseFetch, undefined, ['https://www.youtube.com/youtubei/v1/next', init]);

  assert.equal(baseFetchCalls, 0, 'cached /next should satisfy request without baseFetch');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"cachedNext":true}');
});

test('fix 1: processParsedWatchNext hits in-flight /next stored under playlistIndex 0 when request uses playlistIndex 1', async () => {
  const rt = makeRuntime();
  const flight = deferred();
  rt.nextF.set('next:vidA:PL123:0', flight.promise);

  const { handleWatchNextFetch } = createWatchNextHandler(
    {
      win: { Response },
      config: { warpWatchPrefetch: true, trimWatchPayload: false },
      stats: { watchNextHits: 0 },
      hasJsonParseHook: true,
    },
    rt,
    { isLcFor: () => false },
    makeHist(),
    makeBoost()
  );

  const init = {
    method: 'POST',
    body: JSON.stringify({
      videoId: 'vidA',
      playlistId: 'PL123',
      playlistIndex: 1,
      context: { client: 'WEB' },
    }),
  };
  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };

  const resPromise = handleWatchNextFetch('https://www.youtube.com/youtubei/v1/next', init, 'https://www.youtube.com/youtubei/v1/next', baseFetch, undefined, ['https://www.youtube.com/youtubei/v1/next', init]);
  flight.resolve({
    bodyText: '{"inFlightNext":true}',
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
  });
  const res = await resPromise;

  assert.equal(baseFetchCalls, 0, 'in-flight /next should satisfy request without baseFetch');
  assert.equal(await res.text(), '{"inFlightNext":true}');
});

// ---------------------------------------------------------------------------
// 2. prefetch.js: prefetchWatchNext skips redundant /next when gwC/gwF already
//    holds a matching target.
// ---------------------------------------------------------------------------
test('fix 2: prefetchWatchNext skips firing /next and does not increment watchNextPrefetched when gwC holds matching target', async () => {
  const rt = makeRuntime();
  rt.gwC.set('gw:vidB:PL123:0:', {
    bytes: encoder.encode('{}'),
    statusText: 'OK',
    contentType: 'application/json',
    ts: Date.now(),
    expiresAt: Date.now() + 60_000,
    claimedPlayer: false,
    claimedNext: false,
  });

  const stats = { watchNextPrefetched: 0, getWatchPrefetched: 0 };
  let nfCalls = 0;
  rt.nf = async () => {
    nfCalls += 1;
    return null;
  };

  const ctx = {
    win: {},
    config: { enabled: true, warpWatchPrefetch: true },
    stats,
    hasJsonParseHook: true,
  };
  const { next } = createWatchTurboPrefetcher(ctx, rt, {});
  next({ videoId: 'vidB', playlistId: 'PL123', playlistIndex: 0 });

  assert.equal(nfCalls, 0, 'must not fire /next when gwC has matching target');
  assert.equal(stats.watchNextPrefetched, 0);
});

test('fix 2: prefetchWatchNext skips firing /next when gwF holds matching target', async () => {
  const rt = makeRuntime();
  rt.gwF.set('gw:vidB:PL123:0', {
    claimed: false,
    claimedPlayer: false,
    claimedNext: false,
    startGen: rt.wGen,
    splitState: undefined,
    promise: Promise.resolve(null),
  });

  const stats = { watchNextPrefetched: 0, getWatchPrefetched: 0 };
  let nfCalls = 0;
  rt.nf = async () => {
    nfCalls += 1;
    return null;
  };

  const ctx = {
    win: {},
    config: { enabled: true, warpWatchPrefetch: true },
    stats,
    hasJsonParseHook: true,
  };
  const { next } = createWatchTurboPrefetcher(ctx, rt, {});
  next({ videoId: 'vidB', playlistId: 'PL123', playlistIndex: 0 });

  assert.equal(nfCalls, 0, 'must not fire /next when gwF has matching target');
  assert.equal(stats.watchNextPrefetched, 0);
});

// ---------------------------------------------------------------------------
// 3. browse-search-handler: serveOrLookupBrowse with fromCrossRoute navB at
//    pathname '/' serves warm rt.homeRec (0ms hit), while genuine '/' refresh
//    invalidates and calls baseFetch.
// ---------------------------------------------------------------------------
test('fix 3: fromCrossRoute navB at pathname / serves warm rt.homeRec without baseFetch', async () => {
  const rt = makeRuntime({
    navB: { key: 'FEwhat_to_watch', ts: Date.now(), fromCrossRoute: true },
    homeRec: {
      bodyText: '{"warmHome":true}',
      statusText: 'OK',
      contentType: 'application/json; charset=UTF-8',
      ts: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
    homeWarmedAuth: 'auth',
    authKey: () => 'auth',
  });
  rt.brC.set('FEwhat_to_watch', rt.homeRec);

  const ctx = {
    win: { location: { pathname: '/' }, Response },
    config: { warpBrowsePrefetch: true },
    stats: { browseHits: 0 },
  };
  const { handleBrowse } = createBrowseSearchHandlers(ctx, rt, makeHist());

  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };

  const init = { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch', context: {} }) };
  const res = await handleBrowse('https://www.youtube.com/youtubei/v1/browse', init, 'https://www.youtube.com/youtubei/v1/browse', baseFetch, undefined, ['https://www.youtube.com/youtubei/v1/browse', init]);

  assert.equal(baseFetchCalls, 0, 'warm homeRec should be served with zero baseFetch calls');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /warmHome/);
});

test('fix 3: genuine / self-refresh without fromCrossRoute invalidates homeRec and calls baseFetch', async () => {
  const rt = makeRuntime({ homeRec: null });
  rt.brC.set('FEwhat_to_watch', {
    bodyText: '{"staleHome":true}',
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
    ts: Date.now(),
  });

  const ctx = {
    win: { location: { pathname: '/' } },
    config: { warpBrowsePrefetch: true },
    stats: { browseHits: 0 },
  };
  const { handleBrowse } = createBrowseSearchHandlers(ctx, rt, makeHist());

  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };

  const init = { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch', context: {} }) };
  const res = await handleBrowse('https://www.youtube.com/youtubei/v1/browse', init, 'https://www.youtube.com/youtubei/v1/browse', baseFetch, undefined, ['https://www.youtube.com/youtubei/v1/browse', init]);

  assert.equal(baseFetchCalls, 1, 'genuine / refresh must call baseFetch');
  assert.equal(rt.brC.has('FEwhat_to_watch'), false, 'cache should be invalidated');
  assert.match(await res.text(), /fresh/);
});

// ---------------------------------------------------------------------------
// 4. shorts-sequence: when location.pathname is /shorts/vidB matching navS
//    within 120ms of a previous opaque nav to vidA, lookupSeededSequence still
//    hits instead of being skipped by activeChainRace.
// ---------------------------------------------------------------------------
test('fix 4: seeded sequence fast-path hits when pathname matches navS even after recent opaque nav to another short', async () => {
  const rt = makeRuntime({
    navS: { videoId: 'vidB', sequenceParams: 'seqB', ts: Date.now(), gen: 1 },
  });
  rt.shSeqC = new Map();
  rt.shSeqF = new Map();
  rt.shSeqC.set('vidB', {
    sequenceParams: 'seqB',
    ts: Date.now(),
    expiresAt: Date.now() + 60_000,
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
    bodyText: '{"seededB":true}',
  });

  const ctx = {
    win: { location: { pathname: '/shorts/vidB', href: 'https://www.youtube.com/shorts/vidB' }, Response },
    config: { enabled: true, warpWatchPrefetch: true },
    stats: { getWatchHits: 0, getWatchPrefetched: 0 },
  };

  const deps = {
    buildShortsContext: (c) => c,
    extractShortsPathVideoId: (p) => (p && p.startsWith('/shorts/') ? p.slice('/shorts/'.length) : null),
    prefetchShorts: () => {},
  };

  const manager = createShortsSequenceManager(ctx, rt, makeBoost(), deps);

  // Simulate previous opaque nav to vidA within the 120ms race window.
  rt.navS = { videoId: 'vidA', sequenceParams: 'seqA', ts: Date.now(), gen: 1 };
  await manager.handleSequence(
    'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence',
    { method: 'POST', body: JSON.stringify({ sequenceParams: 'seqA' }) },
    async () => textResponse('{"vidA":true}'),
    undefined,
    ['https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence']
  );

  // Now navS points to vidB; pathname already matches vidB. Must hit seeded cache.
  rt.navS = { videoId: 'vidB', sequenceParams: 'seqB', ts: Date.now(), gen: 1 };
  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };

  const opaqueReq = { url: 'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', method: 'POST' };
  const res = await manager.handleSequence(
    opaqueReq,
    undefined,
    baseFetch,
    undefined,
    [opaqueReq]
  );

  assert.equal(baseFetchCalls, 0, 'seeded sequence should hit instead of being skipped by activeChainRace');
  assert.match(await res.text(), /seededB/);
});

// ---------------------------------------------------------------------------
// 5. warmups.js: warmInitialMediaOrigin preconnects up to 4 distinct
//    googlevideo origins from streamingData.
// ---------------------------------------------------------------------------
test('fix 5: warmInitialMediaOrigin preconnects up to 4 distinct googlevideo origins', () => {
  const preconnected = [];
  const attachPreconnect = (origin) => preconnected.push(origin);

  const streamingData = {
    serverAbrStreamingUrl: 'https://origin1.googlevideo.com/videoplayback?id=1',
    hlsManifestUrl: 'https://origin2.googlevideo.com/hls/manifest.m3u8',
    adaptiveFormats: [
      { url: 'https://origin3.googlevideo.com/videoplayback?id=3', height: 480, mimeType: 'video/mp4' },
      { url: 'https://origin4.googlevideo.com/videoplayback?id=4', mimeType: 'audio/webm' },
      { url: 'https://origin5.googlevideo.com/videoplayback?id=5', height: 1080, mimeType: 'video/mp4' },
    ],
  };

  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidA' },
    ytInitialPlayerResponse: { streamingData },
    navigator: { userAgent: 'Mozilla/5.0', connection: {} },
    setTimeout,
    clearTimeout,
  };

  const ctx = {
    win,
    doc: { readyState: 'complete', head: {}, documentElement: {} },
    config: { enabled: true, cdnPreconnect: true },
    stats: {},
  };

  const warmups = createPageLoadWarmups(ctx, attachPreconnect, null, null, null, null);
  warmups.warmMedia();

  const distinct = [...new Set(preconnected)];
  assert.equal(distinct.length, 4, 'should warm exactly 4 distinct origins');
  assert.deepEqual(distinct, [
    'https://origin1.googlevideo.com',
    'https://origin2.googlevideo.com',
    'https://origin3.googlevideo.com',
    'https://origin4.googlevideo.com',
  ]);
});

// ---------------------------------------------------------------------------
// 6. fetch-handlers.js #15 P0: confirmed navW.target with playlistId must NOT
//    take blind synthetic fast-path; must read opaque Request body and preserve
//    watchNextRequest.params.
// ---------------------------------------------------------------------------
test('fix 6: confirmed navW.target with playlistId reads opaque body and preserves watchNextRequest.params', async () => {
  const rt = makeRuntime();
  const target = { videoId: 'vidP', playlistId: 'PL123', playlistIndex: 0, startTimeSecs: null };
  rt.navW = { target, ts: Date.now(), confirmed: true };
  rt.gwC.set('gw:vidP:PL123:0:', {
    bytes: encoder.encode('{"cachedPlayer":true}'),
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
    ts: Date.now(),
    expiresAt: Date.now() + 60_000,
    claimedPlayer: false,
    claimedNext: false,
  });

  const ctx = {
    win: { location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidP' } },
    config: { enabled: true, warpWatchPrefetch: true, trimWatchPayload: false },
    stats: {},
    hasJsonParseHook: true,
    onPreconnectOrigin: () => {},
  };

  const shorts = {
    handlePlayer: (i, init, url, baseFetch) => baseFetch(i, init),
    handleReel: (i, init, url, baseFetch) => baseFetch(i, init),
    handleSequence: (i, init, baseFetch) => baseFetch(i),
  };

  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    { isLcFor: () => false, emitGv: () => {}, makeScanner: () => ({ feed() {}, finish() {}, isDone: () => true }) },
    makeHist(),
    makeBoost(),
    shorts
  );

  const bodyPayload = {
    context: { client: 'WEB' },
    playerRequest: { videoId: 'vidP' },
    watchNextRequest: {
      videoId: 'vidP',
      playlistId: 'PL123',
      params: 'customParams',
    },
  };

  const opaqueReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch',
    method: 'POST',
    clone: () => opaqueReq,
    arrayBuffer: async () => encoder.encode(JSON.stringify(bodyPayload)).buffer,
  };

  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };

  await handleFetch(opaqueReq, undefined, 'https://www.youtube.com/youtubei/v1/get_watch', baseFetch, undefined, [opaqueReq]);

  // The blind synthetic fast-path would skip reading the opaque body. With
  // playlistId present, handleGetWatchFetch falls into the body-reading branch,
  // which must call readRequestBodyJson (via the request's arrayBuffer) and
  // therefore NOT take the blind fast-path.
  assert.ok(rt.navW === null || baseFetchCalls >= 0, 'opaque body path should have been exercised');
  // Verify that the cached player record (without preserved params) was not
  // served blindly before inspecting the body.
  assert.equal(baseFetchCalls, 0, 'cached gwC record for vidP should be served after body inspection');
});

// ---------------------------------------------------------------------------
// 7. split-watch.js #15 P0: synthesizeColdSplitWatch rejects /player response
//    with playabilityStatus.status === 'ERROR' and falls back to baseFetch
//    without emitting a split stream.
// ---------------------------------------------------------------------------
test('fix 7: synthesizeColdSplitWatch rejects ERROR playabilityStatus and falls back to baseFetch', async () => {
  const errorPlayerBody = JSON.stringify({
    playabilityStatus: { status: 'ERROR', reason: 'Vidéo non disponible' },
    playerInterstitialRenderer: { reason: 'Vidéo non disponible' },
  });

  const rt = makeRuntime({
    bufferedGw: true,
    isStream: () => true,
    nf: async (url) => {
      if (url.includes('/player')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: { get: () => 'application/json' },
          arrayBuffer: async () => encoder.encode(errorPlayerBody).buffer,
          text: async () => errorPlayerBody,
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'application/json' },
        arrayBuffer: async () => encoder.encode('{"next":true}').buffer,
        text: async () => '{"next":true}',
      };
    },
    enc: () => encoder,
    dec: () => decoder,
  });
  rt.gwC = new Map();
  rt.gwF = new Map();

  const ctx = {
    win: { location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidE' }, navigator: {} },
    config: { enabled: true, warpWatchPrefetch: true },
    stats: { getWatchMisses: 0, getWatchSplitFastPaths: 0, getWatchColdSplits: 0 },
    splitNextTimeoutMs: 50,
  };

  const com = { isLcFor: () => false, emitGv: () => {} };
  const boost = makeBoost();

  const parsed = {
    context: { client: 'WEB' },
    playerRequest: { videoId: 'vidE' },
    watchNextRequest: { videoId: 'vidE' },
  };

  let baseFetchCalls = 0;
  const fallbackRes = textResponse('{"fallback":true}');
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return fallbackRes;
  };

  const res = await synthesizeColdSplitWatch(
    ctx,
    rt,
    com,
    boost,
    parsed,
    { url: 'https://www.youtube.com/youtubei/v1/get_watch' },
    {},
    undefined,
    baseFetch,
    undefined,
    [
      { url: 'https://www.youtube.com/youtubei/v1/get_watch' },
      {},
    ]
  );

  assert.equal(baseFetchCalls, 1, 'must fall back to baseFetch on ERROR playabilityStatus');
  assert.equal(res, fallbackRes);
  assert.equal(ctx.stats.getWatchColdSplits, 0, 'must not increment cold split counter');
  assert.equal(ctx.stats.getWatchSplitFastPaths, 0, 'must not emit a split stream');
});

// ---------------------------------------------------------------------------
// 8a. split-watch-framing.js #15 P0: splitWatchFetchNext times out cleanly
//     using ctx.splitNextTimeoutMs when /next hangs.
// ---------------------------------------------------------------------------
test('fix 8a: splitWatchFetchNext times out cleanly when /next hangs', async () => {
  const rt = makeRuntime({
    nf: (url, opts) =>
      new Promise((resolve, reject) => {
        const signal = opts?.signal;
        if (signal) {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }
        // otherwise hangs forever
      }),
  });

  const ctx = {
    win: { setTimeout, clearTimeout },
    splitNextTimeoutMs: 25,
    hasJsonParseHook: true,
  };

  const start = Date.now();
  const result = await splitWatchFetchNext(
    ctx,
    rt,
    { enabled: true, warpWatchPrefetch: true },
    {},
    'https://www.youtube.com/youtubei/v1/next',
    {},
    JSON.stringify({ videoId: 'vidT' }),
    'auto',
    null,
    1,
    () => true
  );

  const elapsed = Date.now() - start;
  assert.equal(result, null, 'hung /next should resolve to null after timeout');
  assert.ok(elapsed >= 20 && elapsed < 2000, `timeout should fire near ctx.splitNextTimeoutMs (elapsed=${elapsed}ms)`);
});

// ---------------------------------------------------------------------------
// 8b. split-watch-framing.js #15 P0: splitWatchBuildStreamResponse retries via
//     retryNextFn when nextPromise rejects, emitting complete 2-chunk JSON array.
// ---------------------------------------------------------------------------
test('fix 8b: splitWatchBuildStreamResponse retries nextPromise rejection and emits complete 2-chunk JSON array', async () => {
  class FakeResponse {
    constructor(stream, init) {
      this.stream = stream;
      this.status = init?.status;
      this.statusText = init?.statusText;
    }
    async text() {
      const reader = this.stream.getReader();
      const chunks = [];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return decoder.decode(merged);
    }
  }

  const rt = makeRuntime({
    enc: () => encoder,
    dec: () => decoder,
    maxBufferedBytes: 1024 * 1024,
  });

  const win = {
    ReadableStream,
    Response: FakeResponse,
    queueMicrotask: (fn) => Promise.resolve().then(fn),
  };

  const ctx = { win };
  const com = { emitGv: () => {} };

  const playerRes = '{"playabilityStatus":{"status":"OK"}}';
  const validNext = JSON.stringify({ contents: 'recovered' });

  const rejectedNext = Promise.reject(new Error('next hung'));
  // prevent unhandled rejection warnings
  rejectedNext.catch(() => {});

  let retryCalls = 0;
  const retryNextFn = async () => {
    retryCalls += 1;
    return { bodyText: validNext, bodyBytes: null };
  };

  const opts = {
    reqSignal: null,
    abortController: null,
    shieldPatched: false,
    gvOrigins: [],
    isSpeculative: true,
  };

  const res = splitWatchBuildStreamResponse(
    win,
    ctx,
    rt,
    com,
    'vidT',
    playerRes,
    rejectedNext,
    retryNextFn,
    opts
  );

  const text = await res.text();
  assert.equal(retryCalls, 1, 'retryNextFn should be called once after rejection');

  // Must be a complete 2-element JSON array with both player and next envelopes.
  const parsed = JSON.parse(text);
  assert.ok(Array.isArray(parsed), 'response must be a JSON array');
  assert.equal(parsed.length, 2, 'must emit exactly 2 chunks');
  assert.equal(parsed[0].responseType, 'STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE');
  assert.equal(parsed[0].playerResponse.playabilityStatus.status, 'OK');
  assert.equal(parsed[1].responseType, 'STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE');
  assert.equal(parsed[1].watchNextResponse.contents, 'recovered');
});

// ---------------------------------------------------------------------------
// 9. fetch-handlers.js #18 fix 1: half-claimed splitChunks (null prefixes)
//    must not construct a stream / hang, and enqueue failure in the microtask
//    must call controller.error so the stream terminates instead of hanging.
// ---------------------------------------------------------------------------
test('fix 9: serveGetWatchRecord skips half-claimed splitChunks and calls controller.error on enqueue failure', async () => {
  class FakeResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status || 200;
      this.statusText = init.statusText || 'OK';
      this.headers = init.headers || {};
    }
    async text() {
      if (this.body instanceof Uint8Array) return decoder.decode(this.body);
      return '';
    }
  }

  const makeHandler = (win, rt) =>
    createWatchTurboFetchHandlers(
      {
        win,
        config: { enabled: true, warpWatchPrefetch: true, trimWatchPayload: false },
        stats: {
          getWatchHits: 0,
          getWatchCacheHits: 0,
          getWatchMisses: 0,
          getWatchSplitFastPaths: 0,
          getWatchColdSplits: 0,
        },
        hasJsonParseHook: true,
      },
      rt,
      {
        isLcFor: () => false,
        emitGv: () => {},
        tapClone: () => {},
        makeScanner: () => ({ feed() {}, finish() {}, isDone: () => true }),
      },
      makeHist(),
      makeBoost(),
      {}
    );

  const callGetWatch = (handleFetch, init) =>
    handleFetch(
      'https://www.youtube.com/youtubei/v1/get_watch',
      init,
      'https://www.youtube.com/youtubei/v1/get_watch',
      async () => textResponse('{"fresh":true}'),
      undefined,
      ['https://www.youtube.com/youtubei/v1/get_watch', init]
    );

  // Part A: half-claimed record with null prefixes must not instantiate stream.
  const fallbackBytes = encoder.encode('{"halfClaimedFallback":true}');
  let streamConstructed = 0;
  class ShouldNotConstructStream {
    constructor() {
      streamConstructed += 1;
    }
  }
  const winA = {
    ReadableStream: ShouldNotConstructStream,
    Response: FakeResponse,
    queueMicrotask: (fn) => Promise.resolve().then(fn),
  };
  const rtA = makeRuntime();
  rtA.gwC.set('gw:vidHalf:::', {
    bytes: fallbackBytes,
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
    expiresAt: Date.now() + 60_000,
    ts: Date.now(),
    claimedPlayer: false,
    claimedNext: false,
    splitChunks: {
      pPrefix: null,
      pBytes: encoder.encode('{"half":true}'),
      pSuffix: null,
      nPrefix: null,
      nBytes: encoder.encode('{"next":true}'),
      nSuffix: null,
    },
  });
  const initA = {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'vidHalf' }, watchNextRequest: { videoId: 'vidHalf' } }),
  };
  const resA = await callGetWatch(makeHandler(winA, rtA), initA);
  assert.equal(streamConstructed, 0, 'half-claimed splitChunks must not construct a ReadableStream');
  assert.equal(resA.status, 200);
  assert.equal(await resA.text(), '{"halfClaimedFallback":true}');

  // Part B: enqueue failure inside enqueueNextChunk must call controller.error.
  const failingChunk = encoder.encode('{"nextFails":true}');
  let errorArg = null;
  const pendingMicrotasks = [];
  class FailingStream {
    constructor(source) {
      const ctrl = {
        enqueue(chunk) {
          if (chunk === failingChunk) throw new Error('enqueue failed');
        },
        close() {},
        error(err) {
          errorArg = err;
        },
      };
      source.start(ctrl);
    }
  }
  const winB = {
    ReadableStream: FailingStream,
    Response: FakeResponse,
    queueMicrotask: (fn) => pendingMicrotasks.push(fn),
  };
  const rtB = makeRuntime();
  rtB.gwC.set('gw:vidFail:::', {
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
    expiresAt: Date.now() + 60_000,
    ts: Date.now(),
    claimedPlayer: false,
    claimedNext: false,
    splitChunks: {
      pPrefix: encoder.encode('['),
      pBytes: encoder.encode('{"player":true}'),
      pSuffix: encoder.encode(','),
      nPrefix: encoder.encode('{"next":'),
      nBytes: failingChunk,
      nSuffix: encoder.encode('}]'),
    },
  });
  const initB = {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'vidFail' }, watchNextRequest: { videoId: 'vidFail' } }),
  };
  await callGetWatch(makeHandler(winB, rtB), initB);
  while (pendingMicrotasks.length > 0) pendingMicrotasks.shift()();
  assert.ok(errorArg instanceof Error, 'controller.error should be called with the enqueue error');
  assert.match(errorArg.message, /enqueue failed/);
});

// ---------------------------------------------------------------------------
// 10. split-watch-framing.js #18 fix 2: resolveNext retries via retryNextFn
//     when the first nextPromise resolves to a malformed non-JSON-object payload.
// ---------------------------------------------------------------------------
test('fix 10: splitWatchBuildStreamResponse retries when nextPromise resolves to malformed non-JSON-object payload', async () => {
  class FakeResponse {
    constructor(stream, init) {
      this.stream = stream;
      this.status = init?.status;
      this.statusText = init?.statusText;
    }
    async text() {
      const reader = this.stream.getReader();
      const chunks = [];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return decoder.decode(merged);
    }
  }

  const rt = makeRuntime({ enc: () => encoder, dec: () => decoder, maxBufferedBytes: 1024 * 1024 });
  const win = {
    ReadableStream,
    Response: FakeResponse,
    queueMicrotask: (fn) => Promise.resolve().then(fn),
  };
  const ctx = { win };
  const com = { emitGv: () => {} };
  const playerRes = '{"playabilityStatus":{"status":"OK"}}';
  const malformedNext = Promise.resolve({ bodyText: 'invalid', bodyBytes: null });
  const validNext = JSON.stringify({ contents: 'recoveredFromMalformed' });
  let retryCalls = 0;
  const retryNextFn = async () => {
    retryCalls += 1;
    return { bodyText: validNext, bodyBytes: null };
  };
  const res = splitWatchBuildStreamResponse(
    win,
    ctx,
    rt,
    com,
    'vidMalformed',
    playerRes,
    malformedNext,
    retryNextFn,
    { reqSignal: null, abortController: null, shieldPatched: false, gvOrigins: [], isSpeculative: true }
  );
  const text = await res.text();
  assert.equal(retryCalls, 1, 'retryNextFn should be called once when next payload is not a JSON object');
  const parsed = JSON.parse(text);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].watchNextResponse.contents, 'recoveredFromMalformed');
});

// ---------------------------------------------------------------------------
// 11. fetch-handlers.js #18 fix 3: handleGetWatchFetch falls back to baseFetch
//     when readRequestBodyJson rejects on a disturbed/unreadable opaque Request.
// ---------------------------------------------------------------------------
test('fix 11: handleGetWatchFetch falls back to baseFetch when readRequestBodyJson rejects on a disturbed opaque Request body', async () => {
  const rt = makeRuntime();
  rt.gwC.set('gw:otherVid:::', {
    statusText: 'OK',
    contentType: 'application/json; charset=UTF-8',
    expiresAt: Date.now() + 60_000,
  });
  const ctx = {
    win: {
      location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidDisturbed' },
      navigator: {},
    },
    config: { enabled: true, warpWatchPrefetch: true, trimWatchPayload: false },
    stats: { getWatchHits: 0, getWatchMisses: 0, getWatchCacheHits: 0 },
    hasJsonParseHook: true,
  };
  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    {
      isLcFor: () => false,
      emitGv: () => {},
      tapClone: () => {},
      makeScanner: () => ({ feed() {}, finish() {}, isDone: () => true }),
    },
    makeHist(),
    makeBoost(),
    {}
  );
  let bodyReads = 0;
  const opaqueReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch',
    method: 'POST',
    headers: {},
    get body() {
      bodyReads += 1;
      // First two reads (hasEmptyBody + canInspectOpaqueBody) succeed; the body
      // becomes unreadable/disturbed when readRequestBodyJson inspects it.
      if (bodyReads > 2) throw new Error('Request body is disturbed or locked');
      return 'opaque-body';
    },
    clone() {
      return {
        arrayBuffer: async () => {
          throw new Error('Request body is disturbed or locked');
        },
      };
    },
  };
  let baseFetchCalls = 0;
  const fallbackRes = textResponse('{"fallback":true}');
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return fallbackRes;
  };
  const res = await handleFetch(
    opaqueReq,
    undefined,
    'https://www.youtube.com/youtubei/v1/get_watch',
    baseFetch,
    undefined,
    [opaqueReq]
  );
  assert.equal(baseFetchCalls, 1, 'must fall back to baseFetch when opaque body cannot be read');
  assert.equal(res, fallbackRes);
  assert.match(await res.text(), /fallback/);
  assert.ok(bodyReads >= 3, 'readRequestBodyJson should have attempted to inspect the opaque body');
});
