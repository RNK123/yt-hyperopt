import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  bytesIncludesAscii,
  createStreamScanner,
  extractGooglevideoOriginsFromBytes,
} from '../src/core/watch-turbo/stream-scanner.js';
import {
  startSplitWatchPrefetch,
  synthesizeColdSplitWatch,
} from '../src/core/watch-turbo/split-watch.js';
import { createShortsTurbo } from '../src/core/watch-turbo/shorts-turbo.js';
import { createHistoryCache } from '../src/core/watch-turbo/history-cache.js';
import { createBrowseSearchHandlers } from '../src/core/watch-turbo/browse-search-handler.js';
import { attachWatchTurboInteractions } from '../src/core/watch-turbo/interactions.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeSplitEnv(nfImpl) {
  const preconnects = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/135.0' },
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    Response,
    ReadableStream,
    AbortController,
    TextEncoder,
    TextDecoder,
  };
  const ctx = {
    win,
    doc: { hidden: false },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    hasJsonParseHook: true,
    onPreconnectOrigin: (o) => preconnects.push(o),
  };
  const rt = {
    bufferedGw: true,
    wGen: 1,
    gwC: new Map(),
    ytSpecGw: new Map(),
    cap: { playerUrl: '/youtubei/v1/player?prettyPrint=false', apiUrl: '/youtubei/v1/next?prettyPrint=false' },
    enc: () => enc,
    authHdr: () => ({ 'content-type': 'application/json' }),
    apiUrl: (ep, captured) => captured || `/youtubei/v1/${ep}?prettyPrint=false`,
    nf: nfImpl,
  };
  const com = {
    isLcFor: () => false,
    emitGv: (origins) => {
      for (const o of origins || []) preconnects.push(o);
    },
  };
  const boost = { boost() {} };
  return { win, ctx, rt, com, boost, preconnects };
}

test('P2-1: synthesizeColdSplitWatch uses priority auto for live /next and low for speculative /next', async () => {
  const calls = [];
  const { win, ctx, rt, com, boost } = makeSplitEnv(async (url, opts) => {
    calls.push({ url: String(url), priority: opts.priority });
    if (String(url).includes('/player')) {
      return new Response(
        JSON.stringify({ videoDetails: { videoId: 'liveVid00001' }, streamingData: { url: 'https://rr1---sn-a.googlevideo.com/v' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  const parsed = {
    context: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
    playerRequest: { videoId: 'liveVid00001' },
    watchNextRequest: { videoId: 'liveVid00001' },
  };
  const baseFetch = () => { throw new Error('baseFetch should not be called'); };

  // Live navigation (isSpeculative = false): /player='high', /next='auto'
  const liveRes = await synthesizeColdSplitWatch(
    ctx, rt, com, boost, parsed, '/youtubei/v1/get_watch', {}, null, baseFetch, win, ['/youtubei/v1/get_watch', {}], false
  );
  const liveJson = await liveRes.json();
  assert.equal(Array.isArray(liveJson), true);
  assert.equal(liveJson.length, 2);
  assert.equal(liveJson[0].playerResponse.videoDetails.videoId, 'liveVid00001');
  assert.equal(calls.find((c) => c.url.includes('/player')).priority, 'high');
  assert.equal(calls.find((c) => c.url.includes('/next')).priority, 'auto');

  // Speculative prefetch (isSpeculative = true): /player='auto', /next='low'
  calls.length = 0;
  const specRes = await synthesizeColdSplitWatch(
    ctx, rt, com, boost, parsed, '/youtubei/v1/get_watch', {}, null, baseFetch, win, ['/youtubei/v1/get_watch', {}], true
  );
  const specJson = await specRes.json();
  assert.equal(specJson.length, 2);
  assert.equal(calls.find((c) => c.url.includes('/player')).priority, 'auto');
  assert.equal(calls.find((c) => c.url.includes('/next')).priority, 'low');
});

test('P2-2: startSplitWatchPrefetch frames player+next into a single backing ArrayBuffer with subarray views', async () => {
  const playerPayload = JSON.stringify({
    videoDetails: { videoId: 'bufVid000001' },
    streamingData: { formats: [{ url: 'https://rr2---sn-buf.googlevideo.com/videoplayback' }] },
  });
  const nextPayload = JSON.stringify({ contents: { results: ['ok'] } });

  const { ctx, rt, com } = makeSplitEnv(async (url) => {
    const body = String(url).includes('/player') ? playerPayload : nextPayload;
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const entry = { claimed: false };
  let released = false;
  const rec = await startSplitWatchPrefetch(
    ctx,
    rt,
    com,
    { videoId: 'bufVid000001' },
    'gw:bufVid000001:::',
    {
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'bufVid000001' },
      watchNextRequest: { videoId: 'bufVid000001' },
    },
    {
      urgent: false,
      priority: 'high',
      lowPriority: false,
      startGen: 1,
      abortController: new AbortController(),
      entry,
      releaseSlot: () => { released = true; },
    }
  );

  assert.equal(released, true);
  assert.ok(rec && rec.bytes instanceof Uint8Array);
  assert.equal(rec.chunk1Bytes.buffer, rec.bytes.buffer, 'chunk1Bytes must be a subarray view of single backing buffer');
  assert.equal(rec.chunk2Bytes.buffer, rec.bytes.buffer, 'chunk2Bytes must be a subarray view of single backing buffer');
  assert.equal(rec.chunk1Bytes.byteOffset, 0);
  assert.equal(rec.chunk2Bytes.byteOffset, rec.chunk1Bytes.byteLength);
  assert.equal(rec.chunk1Bytes.byteLength + rec.chunk2Bytes.byteLength, rec.bytes.byteLength);

  const parsed = JSON.parse(dec.decode(rec.bytes));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0].playerResponse, JSON.parse(playerPayload));
  assert.equal(parsed[0].responseType, 'STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE');
  assert.deepEqual(parsed[1].watchNextResponse, JSON.parse(nextPayload));
  assert.equal(parsed[1].responseType, 'STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE');
  assert.equal(rt.gwC.get('gw:bufVid000001:::'), rec);
});

test('P2-3: createGetWatchScanner scans raw Uint8Array chunks without TextDecoder and handles chunk boundaries', () => {
  let tdConstructed = 0;
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', search: '' },
    TextDecoder: class ThrowingTD {
      constructor() {
        tdConstructed += 1;
        throw new Error('TextDecoder must not be instantiated by createGetWatchScanner');
      }
    },
  };
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: () => {} },
    { wGen: 1, getPend: () => null }
  );

  // Origin 1 split across 2 chunks mid-hostname; Origin 2 escaped with https:\/\/ and split across 3 tiny chunks
  const full =
    '{"streamingData":{"u1":"https://RR3---sn-alpha1.googlevideo.com/v","pad":"' +
    'x'.repeat(120) +
    '","u2":"https:\\/\\/rr4---sn-beta2.googlevideo.com/v"}}';
  const allBytes = enc.encode(full);

  const found = [];
  const scanner = scannerApi.makeScanner((origin) => found.push(origin), 131_072);

  // Split right inside "RR3---sn-alpha1.googlevideo.com"
  const split1 = full.indexOf('alpha1') + 3;
  // Split right inside "rr4---sn-beta2.googlevideo.com" in two places (tiny chunks)
  const split2 = full.indexOf('beta2') + 2;
  const split3 = full.indexOf('googlevideo.com', split2) + 6;

  scanner.feed(allBytes.subarray(0, split1));
  assert.equal(found.length, 0);
  scanner.feed(allBytes.subarray(split1, split2));
  assert.deepEqual(found, ['https://rr3---sn-alpha1.googlevideo.com']);
  scanner.feed(allBytes.subarray(split2, split3));
  scanner.feed(allBytes.subarray(split3));
  scanner.finish();

  assert.equal(tdConstructed, 0, 'createGetWatchScanner must never instantiate TextDecoder');
  assert.deepEqual(found, [
    'https://rr3---sn-alpha1.googlevideo.com',
    'https://rr4---sn-beta2.googlevideo.com',
  ]);
  assert.deepEqual(extractGooglevideoOriginsFromBytes(allBytes, 2), found);

  // Verify bytesIncludesAscii helper (0-byte, 1-byte at start/middle/end/missing, 2-byte, multi-byte)
  const sample = enc.encode('{"playabilityStatus":{"status":"OK"},"streamingData":{}}');
  assert.equal(bytesIncludesAscii(sample, []), true, '0-byte needle should match non-empty bytes');
  assert.equal(bytesIncludesAscii(new Uint8Array(0), []), true, '0-byte needle should match empty bytes');
  assert.equal(bytesIncludesAscii(sample, [123]), true, '1-byte needle at start ("{")');
  assert.equal(bytesIncludesAscii(sample, [79]), true, '1-byte needle in middle ("O")');
  assert.equal(bytesIncludesAscii(sample, [125]), true, '1-byte needle at end ("}")');
  assert.equal(bytesIncludesAscii(sample, [90]), false, '1-byte needle not found ("Z")');
  assert.equal(bytesIncludesAscii(new Uint8Array(0), [97]), false, '1-byte needle in empty bytes');
  assert.equal(bytesIncludesAscii(sample, Array.from(enc.encode('OK'))), true, '2-byte needle found');
  assert.equal(bytesIncludesAscii(sample, Array.from(enc.encode('NO'))), false, '2-byte needle not found');
  assert.equal(bytesIncludesAscii(sample, Array.from(enc.encode('"streamingData"'))), true);
  assert.equal(bytesIncludesAscii(sample, Array.from(enc.encode('"UNPLAYABLE"'))), false);
  assert.equal(bytesIncludesAscii(enc.encode('ab'), [97, 98, 99]), false, 'needle longer than haystack');
});

test('P2-3b: tapGetWatchClone scans ReadableStream bytes without TextDecoder on win', async () => {
  const preconnects = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', search: '' },
    TextDecoder: undefined,
  };
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: (o) => preconnects.push(o) },
    { wGen: 1, getPend: () => null }
  );
  const payload = enc.encode('{"url":"https://rr7---sn-notd.googlevideo.com/videoplayback"}');
  const mockRes = {
    clone() {
      let readDone = false;
      return {
        body: {
          getReader() {
            return {
              async read() {
                if (readDone) return { value: undefined, done: true };
                readDone = true;
                return { value: payload, done: false };
              },
              cancel() { return Promise.resolve(); },
            };
          },
        },
      };
    },
  };
  scannerApi.tapClone(mockRes);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(preconnects, ['https://rr7---sn-notd.googlevideo.com']);
});

test('P2-4: shorts-turbo stores raw Uint8Array bytes via arrayBuffer(), rejects UNPLAYABLE/LOGIN_REQUIRED, and serves zero-re-encode hits', async () => {
  let textCalls = 0;
  let arrayBufferCalls = 0;
  const preconnects = [];
  let playerBodyToReturn = JSON.stringify({
    streamingData: { formats: [{ url: 'https://rr5---sn-sh1.googlevideo.com/v' }] },
    playabilityStatus: { status: 'OK' },
  });
  const reelBody = JSON.stringify({
    overlay: { ok: true },
    hint: 'https://rr6---sn-sh2.googlevideo.com/v',
  });

  const makeMockRes = (bodyStr) => {
    const u8 = enc.encode(bodyStr);
    return {
      status: 200,
      statusText: 'OK',
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      async arrayBuffer() {
        arrayBufferCalls += 1;
        return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      },
      async text() {
        textCalls += 1;
        throw new Error('res.text() must not be called when arrayBuffer() is available');
      },
    };
  };

  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    Response,
    AbortController,
    ytcfg: { get: () => null },
  };
  const ctx = {
    win,
    doc: { hidden: false },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    onPreconnectOrigin: (o) => preconnects.push(o),
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    gwF: new Map(),
    shC: new Map(),
    shF: new Map(),
    shPC: new Map(),
    shPF: new Map(),
    shIds: new Set(),
    shSeenMeta: new Set(),
    shSeenPlayer: new Set(),
    cap: { shortsDisablePr: true, reelItemWatchUrl: '/youtubei/v1/reel/reel_item_watch', playerUrl: '/youtubei/v1/player' },
    abortHover() {},
    canStart: () => true,
    capCtx() {},
    ctx: () => ({ client: { clientName: 'WEB' } }),
    authHdr: () => ({ 'content-type': 'application/json' }),
    isMob: () => false,
    apiUrl: (ep, cap) => cap || `/youtubei/v1/${ep}`,
    nf: async (url) => makeMockRes(String(url).includes('reel_item_watch') ? reelBody : playerBodyToReturn),
  };
  const com = {
    emitGv: (origins) => {
      for (const o of origins || []) preconnects.push(o);
    },
    tapClone: () => {},
  };
  const boost = { boost() {} };

  const shorts = createShortsTurbo(ctx, rt, com, boost);

  // 1. Valid Shorts prefetch stores Uint8Array bytes on both Channel 1 & Channel 2
  assert.equal(shorts.prefetch('shortOk00001'), true);
  await Promise.all([rt.shF.get('shortOk00001')?.promise, rt.shPF.get('shortOk00001')?.promise]);
  assert.equal(textCalls, 0);
  assert.equal(arrayBufferCalls, 2);

  const metaRec = rt.shC.get('shortOk00001');
  const playerRec = rt.shPC.get('shortOk00001');
  assert.ok(metaRec?.bytes instanceof Uint8Array);
  assert.equal(metaRec.bodyText, undefined);
  assert.ok(playerRec?.bytes instanceof Uint8Array);
  assert.equal(playerRec.bodyText, undefined);
  assert.ok(preconnects.includes('https://rr5---sn-sh1.googlevideo.com'));
  assert.ok(preconnects.includes('https://rr6---sn-sh2.googlevideo.com'));

  // Serve cached hit returns exact payload
  const baseFetch = () => { throw new Error('should hit cache'); };
  const hitReel = await shorts.handleReel(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortOk00001' }, disablePlayerResponse: true }) },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    []
  );
  assert.deepEqual(await hitReel.json(), JSON.parse(reelBody));

  const hitPlayer = await shorts.handlePlayer(
    '/youtubei/v1/player',
    { method: 'POST', body: JSON.stringify({ videoId: 'shortOk00001' }) },
    '/youtubei/v1/player',
    baseFetch,
    win,
    []
  );
  assert.deepEqual(await hitPlayer.json(), JSON.parse(playerBodyToReturn));

  // 2. Channel 2 rejects UNPLAYABLE and LOGIN_REQUIRED at byte level
  playerBodyToReturn = JSON.stringify({ streamingData: {}, playabilityStatus: { status: 'UNPLAYABLE' } });
  shorts.prefetch('shortBad0001');
  await Promise.all([rt.shF.get('shortBad0001')?.promise, rt.shPF.get('shortBad0001')?.promise]);
  assert.equal(rt.shPC.has('shortBad0001'), false, 'UNPLAYABLE must not be cached in shPC');

  playerBodyToReturn = JSON.stringify({ streamingData: {}, playabilityStatus: { status: 'LOGIN_REQUIRED' } });
  shorts.prefetch('shortBad0002');
  await Promise.all([rt.shF.get('shortBad0002')?.promise, rt.shPF.get('shortBad0002')?.promise]);
  assert.equal(rt.shPC.has('shortBad0002'), false, 'LOGIN_REQUIRED must not be cached in shPC');

  playerBodyToReturn = JSON.stringify({ playabilityStatus: { status: 'OK' } });
  shorts.prefetch('shortBad0003');
  await Promise.all([rt.shF.get('shortBad0003')?.promise, rt.shPF.get('shortBad0003')?.promise]);
  assert.equal(rt.shPC.has('shortBad0003'), false, 'Missing streamingData must not be cached in shPC');
});

test('P2-5: history-cache skips live clone teeing when hidden, video loading, or fresh (<15s), but records on isHomeSelfRefresh and serves popstate', async () => {
  let videoLoading = false;
  const doc = { hidden: false };
  const win = {
    location: { pathname: '/feed/subscriptions', href: 'https://www.youtube.com/feed/subscriptions' },
    Response,
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    hasJsonParseHook: true,
  };
  const rt = {
    bGen: 1,
    popUntil: 0,
    hiC: new Map(),
    brC: new Map(),
    brF: new Map(),
    srC: new Map(),
    srF: new Map(),
    cap: {},
    homeRec: null,
    navB: null,
    authKey: () => 'u0',
    capCtx() {},
    isVideoLoading: () => videoLoading,
  };
  const hist = createHistoryCache(ctx, rt);
  const handlers = createBrowseSearchHandlers(ctx, rt, hist);

  const makeTrackedRes = (payload) => {
    let cloned = 0;
    const u8 = enc.encode(JSON.stringify(payload));
    const res = {
      status: 200,
      statusText: 'OK',
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      clone() {
        cloned += 1;
        return { arrayBuffer: async () => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) };
      },
      getClonedCount: () => cloned,
    };
    return res;
  };

  // 1. doc.hidden === true -> skip clone
  doc.hidden = true;
  const rHidden = makeTrackedRes({ page: 'hidden' });
  hist.tap(rHidden, 'browse:FEsubscriptions::u0');
  assert.equal(rHidden.getClonedCount(), 0);
  doc.hidden = false;

  // 2. rt.isVideoLoading() === true -> skip clone
  videoLoading = true;
  const rLoading = makeTrackedRes({ page: 'loading' });
  hist.tap(rLoading, 'browse:FEsubscriptions::u0');
  assert.equal(rLoading.getClonedCount(), 0);
  videoLoading = false;

  // 3. Normal tap records entry into hiC
  const rFirst = makeTrackedRes({ page: 'first' });
  hist.tap(rFirst, 'browse:FEsubscriptions::u0');
  assert.equal(rFirst.getClonedCount(), 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(rt.hiC.has('browse:FEsubscriptions::u0'));

  // 4. Second tap within 15s skips redundant clone teeing
  const rFreshDup = makeTrackedRes({ page: 'dup' });
  hist.tap(rFreshDup, 'browse:FEsubscriptions::u0');
  assert.equal(rFreshDup.getClonedCount(), 0);

  // 5. popstate hits hiC with 0 network calls
  rt.popUntil = Date.now() + 5000;
  let netCalls = 0;
  const baseFetch = async () => {
    netCalls += 1;
    return makeTrackedRes({ page: 'net' });
  };
  const popRes = await handlers.handleBrowse(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', {}]
  );
  assert.equal(netCalls, 0);
  assert.deepEqual(await popRes.json(), { page: 'first' });

  // 6. isHomeSelfRefresh invalidates old hiC entry so refreshed Home feed IS recorded
  rt.popUntil = 0;
  win.location.pathname = '/';
  const rHomeOld = makeTrackedRes({ home: 'v1' });
  hist.tap(rHomeOld, 'browse:FEwhat_to_watch::u0');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rHomeOld.getClonedCount(), 1);

  const rHomeNew = makeTrackedRes({ home: 'v2' });
  await handlers.handleBrowse(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) },
    '/youtubei/v1/browse',
    async () => rHomeNew,
    win,
    ['/youtubei/v1/browse', {}]
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rHomeNew.getClonedCount(), 1, 'isHomeSelfRefresh must invalidate old hiC and record refreshed Home');
  const lookup = hist.lookup('browse:FEwhat_to_watch::u0');
  assert.deepEqual(await lookup.response.json(), { home: 'v2' });
});

test('P2-6: bootstrap defers memory-reclaimer (always) and media-optimizer (on non-media routes), and interactions defers secondary listeners while readyState is loading', () => {
  function makeBootWin(pathname, href) {
    const docListeners = new Map();
    const winListeners = new Map();
    const doc = {
      readyState: 'loading',
      hidden: false,
      documentElement: { setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} }, style: {} },
      head: { appendChild() {}, querySelector: () => null },
      body: null,
      scripts: [],
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
      createElement: () => ({ setAttribute() {}, style: {}, addEventListener() {}, relList: { supports: () => true } }),
    };
    const win = {
      document: doc,
      location: { origin: 'https://www.youtube.com', pathname, href, search: '' },
      navigator: { userAgent: 'Chrome/130', connection: { saveData: false } },
      performance: { now: () => 0, getEntriesByType: () => [] },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval() {},
      fetch: async () => new Response('{}', { status: 200 }),
      Response,
      Headers,
      Request,
      URL,
      WeakRef,
      Event,
      CustomEvent,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatchEvent() {},
    };
    win.top = win;
    win.self = win;
    return { win, doc, docListeners, winListeners };
  }

  // 1. Non-media route ('/') with readyState === 'loading':
  //    MediaOptimizer (visibilitychange/pagehide/MediaSource) & MemoryReclaimer (pagehide/visibilitychange/timers) deferred until DOMContentLoaded.
  const home = makeBootWin('/', 'https://www.youtube.com/');
  // Provide MediaSource spy to detect installMediaOptimizer execution
  let msHooked = false;
  home.win.MediaSource = class FakeMS {};
  home.win.MediaSource.prototype.addSourceBuffer = function origAddSB() {};
  const origAddSB = home.win.MediaSource.prototype.addSourceBuffer;

  bootHyperOpt(home.win);
  msHooked = home.win.MediaSource.prototype.addSourceBuffer !== origAddSB;
  assert.equal(msHooked, false, 'installMediaOptimizer must be deferred on non-media route while loading');

  // Fire DOMContentLoaded -> deferred modules initialize
  home.doc.readyState = 'interactive';
  for (const fn of home.docListeners.get('DOMContentLoaded') || []) fn();
  assert.notEqual(
    home.win.MediaSource.prototype.addSourceBuffer,
    origAddSB,
    'installMediaOptimizer must initialize on DOMContentLoaded'
  );

  // 2. Media route ('/watch?v=abc12345678') with readyState === 'loading':
  //    installMediaOptimizer runs immediately at document_start.
  const watch = makeBootWin('/watch', 'https://www.youtube.com/watch?v=abc12345678');
  watch.win.MediaSource = class FakeMS2 {};
  watch.win.MediaSource.prototype.addSourceBuffer = function origAddSB2() {};
  const origAddSB2 = watch.win.MediaSource.prototype.addSourceBuffer;

  bootHyperOpt(watch.win);
  assert.notEqual(
    watch.win.MediaSource.prototype.addSourceBuffer,
    origAddSB2,
    'installMediaOptimizer must run immediately on /watch route'
  );

  // 3. interactions.js: pointerdown is immediate while loading, secondary listeners (focusin, submit, keydown) defer to onDomReady
  const docListeners = new Map();
  const readyCbs = [];
  const doc = {
    readyState: 'loading',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  attachWatchTurboInteractions(
    {
      win: { location: { origin: 'https://www.youtube.com', pathname: '/' } },
      doc,
      config: { ...DEFAULT_CONFIG },
      natives: { setTimeout, clearTimeout },
      onDomReady: (fn) => readyCbs.push(fn),
    },
    { seekBoost() {}, clrNav() {}, setPend() {}, isStream: () => true, navVid: () => null },
    { getWatch() {}, next() {}, shorts() {}, browse() {}, search() {} },
    { markNavStart() {}, markNavPlaying() {}, boost() {}, wrapYt() {} }
  );

  assert.ok((docListeners.get('pointerdown') || []).length >= 1, 'pointerdown must be attached immediately');
  assert.equal((docListeners.get('focusin') || []).length, 0, 'focusin must be deferred while loading');
  assert.equal((docListeners.get('submit') || []).length, 0, 'submit must be deferred while loading');
  assert.equal((docListeners.get('touchstart') || []).length, 0, 'touchstart must be deferred while loading');

  // Flush onDomReady -> secondary listeners attach
  for (const fn of readyCbs) fn();
  assert.ok((docListeners.get('focusin') || []).length >= 1, 'focusin attaches on DOMContentLoaded');
  assert.ok((docListeners.get('submit') || []).length >= 1, 'submit attaches on DOMContentLoaded');
  assert.ok((docListeners.get('touchstart') || []).length >= 1, 'touchstart attaches on DOMContentLoaded');
});
