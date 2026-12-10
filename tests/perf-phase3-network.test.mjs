import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { createBrowseSearchHandlers } from '../src/core/watch-turbo/browse-search-handler.js';
import { createHistoryCache } from '../src/core/watch-turbo/history-cache.js';
import { createWatchTurboAuthContext } from '../src/core/watch-turbo/auth-context.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';

function makeMinimalBrowseCtxAndRt(overrides = {}) {
  const win = {
    location: { pathname: '/', origin: 'https://www.youtube.com', href: 'https://www.youtube.com/' },
    Response,
    Request,
    TextDecoder,
    TextEncoder,
    ...(overrides.win || {}),
  };
  const ctx = {
    win,
    doc: { hidden: false },
    config: { enabled: true, warpBrowsePrefetch: true, trimWatchPayload: false },
    stats: { browseHits: 0, payloadItemsTrimmed: 0 },
    hasJsonParseHook: true,
    ...(overrides.ctx || {}),
  };
  const rt = {
    cap: { browseUrl: null, searchUrl: null },
    brC: new Map(),
    brF: new Map(),
    srC: new Map(),
    srF: new Map(),
    hiC: new Map(),
    bGen: 1,
    popUntil: 0,
    homeRec: null,
    navB: null,
    authKey: () => 'anon',
    capCtx: () => {},
    dec: () => new TextDecoder(),
    enc: () => new TextEncoder(),
    isVideoLoading: () => false,
    ...(overrides.rt || {}),
  };
  return { ctx, rt };
}

test('1. browse-search-handler: warm homeRec alone does not inspect opaque continuation Request body', async () => {
  const { ctx, rt } = makeMinimalBrowseCtxAndRt({
    rt: {
      homeWarmedAuth: 'anon',
      homeRec: {
        bytes: new Uint8Array([123, 125]),
        expiresAt: Date.now() + 60_000,
        status: 200,
        statusText: 'OK',
        contentType: 'application/json',
      },
    },
  });
  const hist = createHistoryCache(ctx, rt);
  const handlers = createBrowseSearchHandlers(ctx, rt, hist);

  let cloneCalls = 0;
  const fakeReq = {
    url: 'https://www.youtube.com/youtubei/v1/browse',
    method: 'POST',
    clone() {
      cloneCalls += 1;
      return {
        arrayBuffer: async () => new TextEncoder().encode('{"continuation":"abc"}').buffer,
      };
    },
  };
  let fetchCalls = 0;
  const baseFetch = async () => {
    fetchCalls += 1;
    return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  await handlers.handleBrowse(fakeReq, undefined, fakeReq.url, baseFetch, ctx.win, [fakeReq]);
  assert.equal(cloneCalls, 0, 'opaque continuation request must not be cloned when only homeRec is warm');
  assert.equal(fetchCalls, 1);

  // Genuine Home navigation via fresh navB still hits homeRec without cloning
  rt.navB = { key: 'FEwhat_to_watch', ts: Date.now() };
  ctx.win.location.pathname = '/watch';
  const homeRes = await handlers.handleBrowse(fakeReq, undefined, fakeReq.url, baseFetch, ctx.win, [fakeReq]);
  assert.equal(cloneCalls, 0);
  assert.equal(fetchCalls, 1, 'should serve from homeRec without calling baseFetch');
  assert.equal(await homeRes.text(), '{}');
});

test('2. history-cache: skips res.clone() when homeRec covers FEwhat_to_watch and for low-value browse routes', () => {
  const { ctx, rt } = makeMinimalBrowseCtxAndRt({
    rt: {
      homeWarmedAuth: 'anon',
      homeRec: {
        bytes: new Uint8Array([123, 125]),
        expiresAt: Date.now() + 60_000,
      },
    },
  });
  const hist = createHistoryCache(ctx, rt);

  let cloneCount = 0;
  const makeFakeRes = () => ({
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => ({}),
    clone() {
      cloneCount += 1;
      return { arrayBuffer: async () => new Uint8Array([123, 125]).buffer };
    },
  });

  // Covered by fresh homeRec -> no clone
  hist.tap(makeFakeRes(), 'browse:FEwhat_to_watch::anon');
  assert.equal(cloneCount, 0, 'must not clone FEwhat_to_watch when fresh homeRec covers it');

  // Channel browse (UC*) -> cloned for back-button history cache
  hist.tap(makeFakeRes(), 'browse:UC1234567890::anon');
  assert.equal(cloneCount, 1, 'UC* channel browse responses should be cached for popstate');

  // Non-cached arbitrary browse (e.g. FEhistory) -> no clone
  hist.tap(makeFakeRes(), 'browse:FEhistory::anon');
  assert.equal(cloneCount, 1, 'must not clone FEhistory browse responses');

  // High-value routes (subscriptions & search) -> still cloned for back-button cache
  hist.tap(makeFakeRes(), 'browse:FEsubscriptions::anon');
  assert.equal(cloneCount, 2, 'subscriptions route should still be cached');
  hist.tap(makeFakeRes(), 'search:cats::anon');
  assert.equal(cloneCount, 3, 'search route should still be cached');
});

test('3. request-hooks + auth-context: skips >128KB strings, uses nativeTextEncode for internal encoder', () => {
  class FakeTextEncoder {
    encode(str) {
      return new TextEncoder().encode(str);
    }
  }
  const win = {
    TextEncoder: FakeTextEncoder,
    TextDecoder,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
  };
  const ctx = {
    win,
    config: { enabled: true, proactiveAdShield: true },
  };

  let patchAttempts = 0;
  installShieldRequestHooks(ctx, {
    isActiveForCurrentPage: () => true,
    maybePatchObject: (obj) => {
      patchAttempts += 1;
      return { ...obj, patched: true };
    },
    handleParsedResponse: () => {},
    patchedObjects: new WeakSet(),
  });

  assert.equal(typeof ctx.nativeTextEncode, 'function', 'ctx.nativeTextEncode should be exposed');

  // >128KB JSON string should skip scanning completely
  const hugeJson = `{"contentPlaybackContext":{},"pad":"${'a'.repeat(132_000)}"}`;
  const te = new win.TextEncoder();
  const hugeOut = te.encode(hugeJson);
  assert.equal(hugeOut.byteLength, hugeJson.length);
  assert.equal(patchAttempts, 0, '>128KB payload must not trigger player patch scan');

  // Internal auth-context encoder bypasses hyperShieldTextEncode
  const auth = createWatchTurboAuthContext(ctx);
  const internalEnc = auth.getTextEncoder();
  const smallPlayerJson = '{"playbackContext":{"contentPlaybackContext":{"html5Preference":"HTML5_PREF_WANTS"}}}';
  internalEnc.encode(smallPlayerJson);
  assert.equal(patchAttempts, 0, 'internal rt.enc() must bypass patched TextEncoder.prototype.encode');
});

test('4. auth-context: logged-out captureHeaders throttles for 45s after client-name + client-version', () => {
  const ctx = {
    win: {
      ytcfg: {
        get: (k) => (k === 'LOGGED_IN' ? false : undefined),
      },
      location: { origin: 'https://www.youtube.com' },
    },
    doc: { cookie: '' },
    config: { enabled: true },
  };
  const auth = createWatchTurboAuthContext(ctx);

  let iterations = 0;
  const makeTrackedHeaders = (ver) => ({
    forEach(cb) {
      iterations += 1;
      cb('1', 'x-youtube-client-name');
      cb(ver, 'x-youtube-client-version');
    },
  });

  auth.captureHeaders(makeTrackedHeaders('2.20260101'));
  assert.equal(iterations, 1);
  assert.equal(auth.captured.headers['x-youtube-client-version'], '2.20260101');

  // Subsequent calls within 45s should be throttled and not iterate headers
  auth.captureHeaders(makeTrackedHeaders('2.20260102'));
  auth.captureHeaders(makeTrackedHeaders('2.20260103'));
  assert.equal(iterations, 1, 'logged-out header capture must be throttled after client headers are captured');
});

test('5a. prefetch: non-streaming prefetchGetWatch scans bytes directly without decoding UTF-16 text', async () => {
  let decodeCalls = 0;
  const fakeDecoder = {
    decode() {
      decodeCalls += 1;
      return '';
    },
  };
  const payload = JSON.stringify({
    streamingData: {
      formats: [{ url: 'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1' }],
    },
  });
  const payloadBytes = new TextEncoder().encode(payload);

  const emittedOrigins = [];
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com' },
    ytcfg: { get: () => undefined },
  };
  const ctx = {
    win,
    config: { enabled: true, warpWatchPrefetch: true, trimWatchPayload: true },
    stats: { getWatchPrefetched: 0, payloadItemsTrimmed: 0 },
    hasJsonParseHook: true,
    nativeFetch: async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      body: null,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      arrayBuffer: async () => payloadBytes.buffer.slice(0),
    }),
  };
  const rt = {
    wGen: 1,
    gwC: new Map(),
    gwF: new Map(),
    nxC: new Map(),
    nxF: new Map(),
    cap: { getWatchUrl: '/youtubei/v1/get_watch?prettyPrint=false' },
    canStart: () => true,
    acqSlot: () => () => {},
    ctx: () => ({ client: { clientName: 'WEB', clientVersion: '2.0' } }),
    apiUrl: () => '/youtubei/v1/get_watch?prettyPrint=false',
    authHdr: () => ({ 'content-type': 'application/json' }),
    nf: ctx.nativeFetch,
    dec: () => fakeDecoder,
    enc: () => new TextEncoder(),
  };

  const prefetcher = createWatchTurboPrefetcher(ctx, rt, {
    emitGv: (origins) => emittedOrigins.push(...origins),
    scanStream: () => {},
  });

  const started = prefetcher.getWatch({ videoId: 'dQw4w9WgXcQ' });
  assert.equal(started, true);
  const entry = [...rt.gwF.values()][0];
  await entry.promise;
  await entry.bodyPromise;

  assert.equal(decodeCalls, 0, 'must not call TextDecoder.decode when hasJsonParseHook is true');
  assert.deepEqual(emittedOrigins, ['https://rr1---sn-abc.googlevideo.com']);
});

test('5b. background.js: debounces persistTabActivity and flushes on runtime.onSuspend', async () => {
  const src = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
  let sessionSetCalls = 0;
  let lastSaved = null;
  let onActivatedCb = null;
  let onSuspendCb = null;
  const timers = [];

  const fakeExt = {
    storage: {
      local: {
        get: async () => ({ ytHyperOptConfig: { enabled: true, autoDiscardBackgroundTabs: true } }),
        set: async () => {},
      },
      session: {
        get: async () => ({}),
        set: async (obj) => {
          if (obj && Object.hasOwn(obj, 'ytHyperOptTabActivity')) {
            sessionSetCalls += 1;
            lastSaved = obj;
          }
        },
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      onActivated: { addListener: (cb) => { onActivatedCb = cb; } },
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      query: async () => [],
    },
    runtime: {
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onSuspend: { addListener: (cb) => { onSuspendCb = cb; } },
      onMessage: { addListener: () => {} },
    },
    alarms: {
      create: async () => {},
      clear: async () => {},
      onAlarm: { addListener: () => {} },
    },
  };

  const sandbox = {
    chrome: fakeExt,
    globalThis: null,
    console,
    Date,
    Promise,
    Map,
    Set,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    URL,
    TextEncoder,
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    importScripts: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);

  // Let hydrateOnWakeup settle
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(typeof onActivatedCb, 'function');
  assert.equal(typeof onSuspendCb, 'function');

  // Rapidly activate 4 tabs
  onActivatedCb({ tabId: 10, windowId: 1 });
  await new Promise((r) => setImmediate(r));
  onActivatedCb({ tabId: 11, windowId: 1 });
  onActivatedCb({ tabId: 12, windowId: 1 });
  onActivatedCb({ tabId: 13, windowId: 1 });
  await new Promise((r) => setImmediate(r));

  assert.equal(sessionSetCalls, 1, 'rapid tab switches after first write should be debounced');
  assert.ok(timers.some((t) => !t.cleared && t.ms === 1500), 'should schedule 1500ms debounce timer');

  // Trigger onSuspend -> should flush pending tab activity immediately
  onSuspendCb();
  await new Promise((r) => setImmediate(r));
  assert.equal(sessionSetCalls, 2, 'onSuspend must flush pending tab activity');
  assert.ok(lastSaved?.ytHyperOptTabActivity?.['13'], 'flushed map should include latest tab');
});
