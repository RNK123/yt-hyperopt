import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createWatchTurboAuthContext } from '../src/core/watch-turbo/auth-context.js';
import { shouldUseSplitWatch, splitWatchBuildStreamResponse } from '../src/core/watch-turbo/split-watch-framing.js';
import { startSplitWatchPrefetch, claimSplitWatch, synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { createWatchTurboFetchHandlers } from '../src/core/watch-turbo/fetch-handlers.js';
import { installPlayerShield, psWrapTextEncode } from '../src/core/player-shield.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';

async function readStreamText(res) {
  const reader = res.body.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((a, c) => a + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(out);
}

function makeWin(overrides = {}) {
  return {
    ytcfg: { get: (k) => ({ LOGGED_IN: true, USER_SESSION_ID: 'uid123', INNERTUBE_API_KEY: 'k' }[k]), data_: {} },
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=LuP-4VmuZz8' },
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/161.0' },
    queueMicrotask: globalThis.queueMicrotask,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    ...overrides,
  };
}

test('auth-context: handleAuthRejected invalidates stale captured auth', async () => {
  const win = makeWin();
  const doc = { cookie: 'SAPISID=test_sapisid_cookie_val; __Secure-1PAPISID=p1_val; __Secure-3PAPISID=p3_val', readyState: 'complete' };
  const ctx = { win, doc, config: { enabled: true } };
  const auth = createWatchTurboAuthContext(ctx);
  auth.captureHeaders({ authorization: 'SAPISIDHASH 1000_stale_captured_hash' });
  assert.equal(auth.captured.hasAuth, true);
  assert.equal(auth.buildAuthHeaders().authorization, 'SAPISIDHASH 1000_stale_captured_hash');
  const refreshP = auth.handleAuthRejected(401);
  assert.notEqual(auth.captured.headers.authorization, 'SAPISIDHASH 1000_stale_captured_hash');
  await (refreshP || auth.refreshSapisidAuth({ force: true }));
  assert.equal(auth.captured.hasAuth, true);
  assert.ok(auth.captured.headers.authorization.startsWith('SAPISIDHASH '));
  assert.ok(auth.captured.headers.authorization.includes('_u'));
  assert.notEqual(auth.captured.headers.authorization, 'SAPISIDHASH 1000_stale_captured_hash');
  auth.handleAuthRejected(403);
  assert.equal(auth.captured.hasAuth, false);
  assert.equal(auth.captured.headers.authorization, undefined);
  assert.equal(auth.refreshSapisidAuth({ force: true }), null);
});

test('split-watch: 401 on /next invalidates stale auth and retries', async () => {
  const win = makeWin();
  const doc = { cookie: 'SAPISID=test_sapisid_cookie_val; __Secure-1PAPISID=p1_val; __Secure-3PAPISID=p3_val', readyState: 'complete' };
  const ctx = { win, doc, config: { enabled: true, warpWatchPrefetch: true } };
  const auth = createWatchTurboAuthContext(ctx);
  auth.captureHeaders({ authorization: 'SAPISIDHASH 1000_stale' });
  const seenAuthHeaders = [];
  const rt = {
    cap: auth.captured, authHdr: auth.buildAuthHeaders, refreshAuth: auth.refreshSapisidAuth,
    onAuthRejected: auth.handleAuthRejected, isLoggedIn: auth.isLoggedIn,
    apiUrl: (ep) => 'https://www.youtube.com/youtubei/v1/' + ep,
    enc: () => new TextEncoder(), wGen: 1, ytSpecGw: new Map(),
    splitNextBackoffUntil: 0, markSplitNextFailed() { rt.splitNextBackoffUntil = Date.now() + 30_000; },
    nf: async (url, opts) => {
      if (url.includes('/player')) return { status: 200, json: async () => ({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'LuP-4VmuZz8' } }), arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'LuP-4VmuZz8' } })).buffer };
      if (url.includes('/next')) {
        seenAuthHeaders.push(opts.headers.authorization);
        if (seenAuthHeaders.length === 1) return { status: 401 };
        return { status: 200, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ contents: { twoColumnWatchNextResults: { ok: true } } })).buffer, text: async () => JSON.stringify({ contents: { twoColumnWatchNextResults: { ok: true } } }) };
      }
      return { status: 404 };
    },
    gwC: new Map(), gwF: new Map(),
  };
  const com = { emitGv: () => {}, isLcFor: () => false };
  const boost = { boost: () => {} };
  const parsed = { context: { client: { clientName: 'WEB' } }, playerRequest: { videoId: 'LuP-4VmuZz8' }, watchNextRequest: { videoId: 'LuP-4VmuZz8' } };
  const res = await synthesizeColdSplitWatch({ win, config: ctx.config, stats: createStats() }, rt, com, boost, parsed, {}, {}, null, async () => { throw new Error('baseFetch should not be called'); }, null, []);
  const text = await readStreamText(res);
  const arr = JSON.parse(text);
  assert.equal(arr.length, 2);
  assert.equal(arr[0].playerResponse.videoDetails.videoId, 'LuP-4VmuZz8');
  assert.equal(arr[1].watchNextResponse.contents.twoColumnWatchNextResults.ok, true);
  assert.equal(seenAuthHeaders.length, 2);
  assert.equal(seenAuthHeaders[0], 'SAPISIDHASH 1000_stale');
  assert.ok(seenAuthHeaders[1] !== seenAuthHeaders[0]);
  assert.ok(seenAuthHeaders[1].startsWith('SAPISIDHASH '));
});

test('split-watch: hanging /next times out fast and falls back to /get_watch', async () => {
  const win = makeWin();
  const ctx = { win, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats(), splitNextTimeoutMs: 40 };
  let nextCalls = 0; let baseFetchCalls = 0;
  const auth = { captured: {}, buildAuthHeaders: () => ({ authorization: 'SAPISIDHASH x' }), refreshSapisidAuth: async () => null, handleAuthRejected: () => {}, isLoggedIn: () => true };
  const rt = {
    cap: auth.captured, authHdr: auth.buildAuthHeaders, refreshAuth: auth.refreshSapisidAuth,
    onAuthRejected: auth.handleAuthRejected, isLoggedIn: auth.isLoggedIn,
    apiUrl: (ep) => 'https://www.youtube.com/youtubei/v1/' + ep,
    enc: () => new TextEncoder(), wGen: 1, ytSpecGw: new Map(),
    splitNextBackoffUntil: 0, markSplitNextFailed() { rt.splitNextBackoffUntil = Date.now() + 30_000; },
    nf: async (url, opts) => {
      if (url.includes('/player')) return { status: 200, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'v' } })).buffer };
      if (url.includes('/next')) { nextCalls++; return new Promise((_, reject) => { opts.signal?.addEventListener('abort', () => reject(new Error('aborted'))); }); }
      return { status: 404 };
    },
    gwC: new Map(), gwF: new Map(),
  };
  const baseFetch = async () => { baseFetchCalls++; const body = JSON.stringify([{ responseContext: {}, playerResponse: { playabilityStatus: { status: 'OK' } } }, { responseContext: {}, watchNextResponse: { contents: { recoveredFromGetWatch: true } } }]); return new globalThis.Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  const com = { emitGv: () => {}, isLcFor: () => false };
  const boost = { boost: () => {} };
  const parsed = { context: { client: { clientName: 'WEB' } }, playerRequest: { videoId: 'v' }, watchNextRequest: { videoId: 'v' } };
  async function run() {
    nextCalls = 0; baseFetchCalls = 0; rt.splitNextBackoffUntil = 0;
    const res = await synthesizeColdSplitWatch(ctx, rt, com, boost, parsed, {}, {}, null, baseFetch, null, []);
    const text = await readStreamText(res);
    const arr = JSON.parse(text);
    assert.equal(arr.length, 2);
    assert.equal(arr[0].playerResponse.playabilityStatus.status, 'OK');
    assert.equal(arr[1].watchNextResponse.contents.recoveredFromGetWatch, true);
    assert.equal(nextCalls, 1);
    assert.equal(baseFetchCalls, 1);
    assert.ok(rt.splitNextBackoffUntil > Date.now());
    assert.equal(shouldUseSplitWatch(win, rt), false);
  }
  await run();
  // second assertion block
  nextCalls = 0; baseFetchCalls = 0; rt.splitNextBackoffUntil = 0;
  const entry = { claimed: false, claimedFull: false, claimedPlayer: false, claimedNext: false, startGen: 1, splitState: null };
  const ac = new AbortController();
  startSplitWatchPrefetch(ctx, rt, com, { videoId: 'v2' }, 'gw:v2:::', { context: parsed.context, playerRequest: { videoId: 'v2' }, watchNextRequest: { videoId: 'v2' } }, { priority: 'high', lowPriority: false, startGen: 1, abortController: ac, entry, releaseSlot: () => {} });
  await entry.splitState.playerPromise;
  const res2 = await claimSplitWatch(ctx, rt, com, entry, 'gw:v2:::', null, baseFetch, null, [], 'v2', () => null);
  const text2 = await readStreamText(res2);
  const arr2 = JSON.parse(text2);
  assert.equal(arr2.length, 2);
  assert.equal(arr2[1].watchNextResponse.contents.recoveredFromGetWatch, true);
  assert.equal(nextCalls, 1);
  assert.equal(baseFetchCalls, 1);
  assert.ok(rt.splitNextBackoffUntil > Date.now());
  assert.equal(shouldUseSplitWatch(win, rt), false);
});

test('split-watch: permanent /next 401 rescues Chunk 2 via /get_watch', async () => {
  const win = makeWin();
  const ctx = { win, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats(), splitNextTimeoutMs: 40 };
  let baseFetchCalls = 0;
  const rt = {
    cap: {}, authHdr: () => ({ authorization: 'SAPISIDHASH x' }), refreshAuth: async () => null, onAuthRejected: () => {}, isLoggedIn: () => true,
    apiUrl: (ep) => 'https://www.youtube.com/youtubei/v1/' + ep, enc: () => new TextEncoder(), wGen: 1, ytSpecGw: new Map(),
    splitNextBackoffUntil: 0, markSplitNextFailed() { rt.splitNextBackoffUntil = Date.now() + 30_000; },
    nf: async (url) => {
      if (url.includes('/player')) return { status: 200, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'v' } })).buffer };
      if (url.includes('/next')) return { status: 401 };
      return { status: 404 };
    },
    gwC: new Map(), gwF: new Map(),
  };
  const baseFetch = async () => { baseFetchCalls++; const body = JSON.stringify([{ responseContext: {}, playerResponse: { playabilityStatus: { status: 'OK' } } }, { responseContext: {}, watchNextResponse: { contents: { rescued401: true } } }]); return new globalThis.Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  const com = { emitGv: () => {}, isLcFor: () => false };
  const boost = { boost: () => {} };
  const parsed = { context: { client: { clientName: 'WEB' } }, playerRequest: { videoId: 'v' }, watchNextRequest: { videoId: 'v' } };
  const res = await synthesizeColdSplitWatch(ctx, rt, com, boost, parsed, {}, {}, null, baseFetch, null, []);
  const text = await readStreamText(res);
  const arr = JSON.parse(text);
  assert.equal(arr[1].watchNextResponse.contents.rescued401, true);
  assert.equal(baseFetchCalls, 1);
});

test('fetch-handlers: serveGetWatchRecord calls controller.error when chunk 2 enqueue throws', async () => {
  let capturedErr = null;
  let calls = 0;
  const ctrl = {
    enqueue: (b) => { if (calls++ === 1) throw new Error('chunk2 enqueue boom'); },
    close: () => {},
    error: (e) => { capturedErr = e; },
  };
  const win = makeWin();
  const origRS = globalThis.ReadableStream;
  win.ReadableStream = class { constructor(init) { init.start(ctrl); } };
  win.Response = class { constructor(body) { this.body = body; } };
  const rt = { gwC: new Map(), gwF: new Map(), wGen: 1, apiUrl: () => '', authHdr: () => ({}), cap: {}, nf: async () => ({ status: 200 }), navW: null, popUntil: 0, navPending: false, lastNavStartAt: 0, ytSpecGw: new Map(), capFetch: () => {}, capCtx: () => {}, isMob: () => false };
  const ctx = { win, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats() };
  const handleFetch = createWatchTurboFetchHandlers(ctx, rt, { isLcFor: () => false, emitGv: () => {} }, { invFeed: () => {} }, { boost: () => {} }, { handlePlayer: async () => null });
  rt.gwC.set('gw:vidChunk2Err:::', { chunk1Bytes: new TextEncoder().encode('[1'), chunk2Bytes: new TextEncoder().encode(',2]'), ts: Date.now(), expiresAt: Date.now() + 60_000, byteLength: 6, statusText: 'OK', contentType: 'application/json' });
  const init = { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidChunk2Err' }, watchNextRequest: { videoId: 'vidChunk2Err' } }) };
  const url = 'https://www.youtube.com/youtubei/v1/get_watch';
  handleFetch(url, init, url, async () => new Response('[]'), null, [url, init]);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(capturedErr instanceof Error);
  assert.equal(capturedErr.message, 'chunk2 enqueue boom');
  // direct splitWatchBuildStreamResponse when chunk 2 enqueue throws
  let capturedErr2 = null;
  const win2 = makeWin();
  class ThrowingRS2 {
    constructor(init) {
      let calls = 0;
      const ctrl2 = {
        enqueue: (b) => { if (calls++ === 1) throw new Error('chunk2 direct boom'); },
        close: () => {},
        error: (e) => { capturedErr2 = e; },
      };
      init.start(ctrl2);
    }
  }
  win2.ReadableStream = ThrowingRS2;
  const rt2 = { gwC: new Map(), gwF: new Map(), wGen: 1, apiUrl: () => '', authHdr: () => ({}), cap: {}, nf: async () => ({ status: 200 }), navW: null, popUntil: 0, navPending: false, lastNavStartAt: 0, ytSpecGw: new Map(), enc: () => new TextEncoder(), capFetch: () => {}, capCtx: () => {}, isMob: () => false };
  const stream = splitWatchBuildStreamResponse(win2, { win: win2 }, rt2, { emitGv: () => {} }, 'vidDirect', '{"playabilityStatus":{"status":"OK"}}', Promise.resolve({ bodyText: '{"contents":{}}', bodyBytes: null }), null, { reqSignal: null, abortController: null, shieldPatched: false, gvOrigins: [] });
  assert.ok(stream);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(capturedErr2 instanceof Error);
  assert.equal(capturedErr2.message, 'chunk2 direct boom');
});

test('player-shield: defers loadVideoById during SPA nav', async () => {
  const winListeners = {};
  const docListeners = {};
  const errorScreen = { style: { _m: new Map(), setProperty(k, v) { this._m.set(k, v); errorScreen._display = k === 'display' ? v : errorScreen._display; }, removeProperty(k) { this._m.delete(k); if (k === 'display') errorScreen._display = ''; }, getPropertyValue(k) { return this._m.get(k) || ''; } }, _display: '', isConnected: true, getAttribute: () => null };
  const moviePlayer = {
    getPlayerResponse: () => ({ playabilityStatus: { status: 'ERROR', errorScreen: { playerErrorMessageRenderer: { reason: { simpleText: 'Video unavailable' }, subreason: { runs: [{ text: '282054944' }] } } } }, videoDetails: { videoId: 'LuP-4VmuZz8' } }),
    loadVideoById: (...a) => loadCalls.push(a),
  };
  const loadCalls = [];
  const scheduled = [];
  const win = makeWin({ location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/results?search_query=LuP-4VmuZz8' } });
  win.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
  win.removeEventListener = (t, fn) => { if (winListeners[t]) winListeners[t] = winListeners[t].filter(f => f !== fn); };
  win.emitWin = (t) => { for (const fn of winListeners[t] || []) fn({ type: t }); };
  const doc = {
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); },
    removeEventListener: (t, fn) => { if (docListeners[t]) docListeners[t] = docListeners[t].filter(f => f !== fn); },
    documentElement: { attributes: new Map(), setAttribute(k, v) { this.attributes.set(k, v); }, getAttribute(k) { return this.attributes.get(k); }, removeAttribute(k) { this.attributes.delete(k); } },
    querySelector: (sel) => (sel === '#error-screen' || sel.endsWith(' #error-screen') || sel === 'ytd-watch-flexy #error-screen, ytd-watch-grid #error-screen') ? errorScreen : null,
    querySelectorAll: (sel) => (sel.includes('error-screen') ? [errorScreen] : []),
    getElementById: (id) => id === 'movie_player' ? moviePlayer : (id === 'error-screen' ? errorScreen : null),
    readyState: 'complete',
  };
  win.document = doc;
  const natives = { setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; scheduled.push(entry); return scheduled.length; }, clearTimeout: (id) => { if (scheduled[id - 1]) scheduled[id - 1].cleared = true; } };
  const ctx = { win, doc, config: { enabled: true, proactiveAdShield: true }, stats: createStats(), natives };
  const handle = installPlayerShield(ctx);
  // Part A
  win.location.href = 'https://www.youtube.com/watch?v=LuP-4VmuZz8';
  win.emitWin('yt-navigate-start');
  handle.checkPlayerErrorState();
  assert.equal(loadCalls.length, 0);
  assert.equal(errorScreen._display, 'none');
  win.emitWin('yt-navigate-finish');
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0][0], 'LuP-4VmuZz8');
  // Part B
  win.location.href = 'https://www.youtube.com/watch?v=vidTimeout11';
  moviePlayer.getPlayerResponse = () => ({ playabilityStatus: { status: 'ERROR', errorScreen: { playerErrorMessageRenderer: { reason: { simpleText: 'Video unavailable' }, subreason: { runs: [{ text: '282054944' }] } } } }, videoDetails: { videoId: 'vidTimeout11' } });
  win.emitWin('yt-navigate-start');
  handle.checkPlayerErrorState();
  assert.equal(loadCalls.length, 1);
  const timer = scheduled.find(e => !e.cleared && e.ms === 2500);
  timer.fn();
  assert.equal(loadCalls.length, 2);
  assert.equal(loadCalls[1][0], 'vidTimeout11');
  // Part C
  let patchedInput = null;
  class FakeTE { encode(s) { return new TextEncoder().encode(s); } }
  psWrapTextEncode(FakeTE.prototype, { enabled: true, proactiveAdShield: true }, { isActive: () => true, patchJsonStringBody: (s) => { patchedInput = s; return s.replace('"videoId"', '"params":"eAFgAQ","videoId"'); }, hasRecentJson: () => false, onEncoded: (u) => u });
  const te = new FakeTE();
  const out = te.encode(JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.2026' } }, playerRequest: { videoId: 'LuP-4VmuZz8', playbackContext: { html5Preference: 'HTML5_PREF_WANTS' } } }));
  assert.notEqual(patchedInput, null);
  assert.ok(new TextDecoder().decode(out).includes('"eAFgAQ"'));
});
