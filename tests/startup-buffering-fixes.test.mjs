import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  SHIELD_POST_PATCH_EARLY_STALL_MS,
  SHIELD_STALL_UNPATCHED_MS,
  installPlayerShield,
} from '../src/core/player-shield.js';
import { createShieldDomRecovery, psCreateStallWatchdog } from '../src/core/player-shield/dom-recovery.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_BOOT_BUNDLE = path.resolve(__dirname, '../dist/firefox-extension/core.js');
const CORE_DEFERRED_BUNDLE = path.resolve(__dirname, '../dist/firefox-extension/core-deferred.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeShieldEnv(opts = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = [];
  const reloads = [];
  const invalidatedVids = [];

  const player = opts.player || {
    getCurrentTime: () => opts.currentTime ?? 0,
    getPlayerStateObject: () => ({ isBuffering: opts.isBuffering ?? true }),
    getStatsForNerds: () => ({
      buffer_health_seconds: opts.bufHealth ?? '0.00 s',
      resolution: opts.resolution ?? '1920x1080@30 / 1920x1080@30',
    }),
    getPlayerResponse: () => ({ videoDetails: { videoId: opts.videoId || 'vidBuf00001' }, playabilityStatus: { status: 'OK' } }),
    querySelector: (sel) => (sel === 'video' ? opts.video || null : null),
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };

  const doc = {
    readyState: opts.readyState ?? 'complete',
    hidden: opts.hidden ?? false,
    getElementById: (id) => (id === 'movie_player' ? player : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };

  const win = {
    document: doc,
    location: {
      href: opts.href || `https://www.youtube.com/watch?v=${opts.videoId || 'vidBuf00001'}`,
      origin: 'https://www.youtube.com',
      pathname: '/watch',
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };

  const natives = {
    setTimeout: (fn, ms) => {
      const entry = { id: timers.length + 1, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };

  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, proactiveAdShield: true },
    stats: createStats(),
    natives,
    onShieldReloadVideo: (vid) => invalidatedVids.push(vid),
    ...(opts.ctxExtra || {}),
  };

  return {
    ctx,
    win,
    doc,
    player,
    timers,
    reloads,
    invalidatedVids,
    emitDoc: (type, ev = {}) => {
      for (const fn of docListeners.get(type) || []) fn({ type, ...ev });
    },
    emitWin: (type, ev = {}) => {
      for (const fn of winListeners.get(type) || []) fn({ type, ...ev });
    },
  };
}

test('player-shield recovers post-patch early-startup buffering stall with metadata/locale buffer health and notifies cache invalidation', () => {
  const video = {
    tagName: 'VIDEO',
    seeking: false,
    paused: false,
    readyState: 2,
    currentTime: 0.1,
    buffered: { length: 1, start: () => 0, end: () => 0.15 }, // < 0.25s forward buffer
    closest: () => null,
  };
  const env = makeShieldEnv({
    video,
    currentTime: 0.1,
    bufHealth: '0,00 s', // French locale comma
    resolution: '1920x1080@30',
  });
  const shield = installPlayerShield(env.ctx);
  shield.markPrefetchClaimed('vidBuf00001');
  assert.equal(shield.getMode('vidBuf00001'), 'param_first');

  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1, 'Expected early-startup watchdog timer on patched video');
  assert.equal(env.timers[0].ms, SHIELD_POST_PATCH_EARLY_STALL_MS);

  env.timers[0].fn();
  assert.equal(env.reloads.length, 1, 'Expected stall recovery reload');
  assert.equal(env.reloads[0].id, 'vidBuf00001');
  assert.equal(shield.getMode('vidBuf00001'), 'param_second', 'Must advance shield mode on early-startup stall');
  assert.deepEqual(env.invalidatedVids, ['vidBuf00001'], 'Must invalidate cached watch-turbo entry on reload');
});

test('player-shield early-startup watchdog aborts reload if playback progresses or has healthy forward buffer', () => {
  let curT = 0.0;
  let bufEnd = 0.1;
  const video = {
    tagName: 'VIDEO',
    seeking: false,
    paused: false,
    readyState: 2,
    get currentTime() { return curT; },
    buffered: { length: 1, start: () => 0, end: () => bufEnd },
    closest: () => null,
  };
  const env = makeShieldEnv({
    video,
    player: {
      getCurrentTime: () => curT,
      getPlayerStateObject: () => ({ isBuffering: true }),
      getStatsForNerds: () => ({ buffer_health_seconds: '0.04 s', resolution: '1280x720' }),
      getPlayerResponse: () => ({ videoDetails: { videoId: 'vidBuf00002' }, playabilityStatus: { status: 'OK' } }),
      querySelector: (sel) => (sel === 'video' ? video : null),
      loadVideoById: (id, t) => env.reloads.push({ id, t }),
    },
    videoId: 'vidBuf00002',
  });
  const shield = installPlayerShield(env.ctx);
  shield.markPrefetchClaimed('vidBuf00002');

  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1);

  // Playback progresses before the 2.5s timer fires -> must NOT reload
  curT = 0.8;
  env.timers[0].fn();
  assert.equal(env.reloads.length, 0);

  // Healthy forward buffer (>= 0.25s) -> must NOT even arm
  curT = 0.0;
  bufEnd = 2.0;
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1);
});

test('player-shield cold-watch deferred attachDomRecovery wakes up and recovers pre-attach waiting video', () => {
  const video = {
    tagName: 'VIDEO',
    seeking: false,
    paused: false,
    readyState: 0,
    isConnected: true,
    closest: () => null,
  };
  const env = makeShieldEnv({
    video,
    readyState: 'interactive',
    bufHealth: '0.00 s',
    resolution: '0x0',
    videoId: 'vidColdW001',
  });
  // Simulate split-bundle state by verifying attachDomRecovery re-arms live buffering video if waiting already happened
  const shield = installPlayerShield(env.ctx);
  assert.equal(typeof shield.hasPendingWaiting, 'function');

  // Waiting while readyState === 'interactive' defers to load, then arms SHIELD_STALL_UNPATCHED_MS
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.filter((t) => !t.cleared).length, 0);
  env.doc.readyState = 'complete';
  env.emitWin('load');
  const stallTimer = env.timers.find((t) => !t.cleared && t.ms === SHIELD_STALL_UNPATCHED_MS);
  assert.ok(stallTimer, 'Expected cold-watch stall timer after load');
  stallTimer.fn();
  assert.equal(env.reloads.length, 1);
  assert.equal(env.reloads[0].id, 'vidColdW001');
  // Smoke-check exported deferred factories remain callable
  assert.equal(typeof createShieldDomRecovery, 'function');
  assert.equal(typeof psCreateStallWatchdog, 'function');
});

function makeWatchEnv({ fetchImpl, sts = undefined, ytcfgExtra = null, storage = null } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const add = (m, t, fn) => {
    if (!m.has(t)) m.set(t, []);
    m.get(t).push(fn);
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    cookie: '',
    addEventListener: (t, fn) => add(docListeners, t, fn),
    removeEventListener: () => {},
    querySelector: () => null,
  };
  const ytData = {
    LOGGED_IN: false,
    INNERTUBE_API_KEY: 'k1',
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
    EXPERIMENT_FLAGS: { web_streaming_watch: true },
    ...(ytcfgExtra || {}),
  };
  if (sts !== undefined) ytData.STS = sts;
  const storeMap = storage instanceof Map ? storage : new Map();
  const localStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => { storeMap.set(k, String(v)); },
    removeItem: (k) => { storeMap.delete(k); },
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', search: '' },
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/140.0', connection: { saveData: false } },
    ytcfg: { data_: ytData, d: () => ytData, get: (k) => ytData[k] },
    localStorage,
    addEventListener: (t, fn) => add(winListeners, t, fn),
    removeEventListener: () => {},
    fetch: fetchImpl,
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
  };
  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true, warpBrowsePrefetch: true },
    stats,
    natives: { fetch: fetchImpl, setTimeout, clearTimeout, setInterval, clearInterval },
    useUnifiedFetch: false,
    hasJsonParseHook: true,
  };
  const wt = installWatchTurbo(ctx);
  return {
    win,
    doc,
    ctx,
    stats,
    wt,
    emitDoc: (t, ev) => { for (const fn of docListeners.get(t) || []) fn(ev); },
    emitWin: (t, ev) => { for (const fn of winListeners.get(t) || []) fn(ev); },
  };
}

test('watch-turbo skips PO-token-less /player prefetch after PO token expiry (>10m), prefetches /next only, and refreshes PO token + STS from real /get_watch', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/player')) {
      return new Response(JSON.stringify({ videoDetails: { videoId: 'vidPoExp002' }, playabilityStatus: { status: 'OK' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: { ok: true } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const env = makeWatchEnv({ fetchImpl, sts: undefined });

  const origNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    // Capture initial PO token
    env.wt.capturePoToken({ poToken: 'tok_v1_valid' });

    // Advance 11 minutes -> PO token expired (> 600_000 ms), hasSeenPoToken === true
    fakeNow += 660_000;

    const a = { href: 'https://www.youtube.com/watch?v=vidPoExp002' };
    a.closest = (sel) => (sel === 'a[href]' ? a : null);
    env.emitDoc('pointerdown', { button: 0, target: a });
    await wait(25);

    // Must NOT have sent a PO-token-less /player prefetch or wasted streaming /next prefetch!
    assert.equal(calls.filter((c) => c.url.includes('/player')).length, 0, 'Must not prefetch /player with expired null poToken');
    assert.equal(calls.filter((c) => c.url.includes('/next')).length, 0, 'Must skip wasted /next prefetch in streaming mode while awaiting PO token refresh');

    // Now YouTube sends real /get_watch with fresh PO token + STS
    env.emitWin('yt-navigate-start', {
      detail: { url: '/watch?v=vidPoExp002', endpoint: { watchEndpoint: { videoId: 'vidPoExp002' } } },
    });
    const req = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      body: JSON.stringify({
        context: { client: { clientName: 'WEB' } },
        playerRequest: {
          videoId: 'vidPoExp002',
          playbackContext: { contentPlaybackContext: { signatureTimestamp: 20796001 } },
          serviceIntegrityDimensions: { poToken: 'tok_v2_refreshed' },
        },
        watchNextRequest: { videoId: 'vidPoExp002' },
      }),
    });
    const res = await env.win.fetch(req);
    const text = await res.text();
    assert.ok(text.includes('"vidPoExp002"'));

    const playerCalls = calls.filter((c) => c.url.includes('/player'));
    assert.equal(playerCalls.length, 1, 'Real /get_watch must synthesize split /player with fresh PO token');
    const pBody = JSON.parse(playerCalls[0].init.body);
    assert.deepEqual(pBody.serviceIntegrityDimensions, { poToken: 'tok_v2_refreshed' });
    // Reused prefetched /next (still only 1 /next network call!)
    assert.equal(calls.filter((c) => c.url.includes('/next')).length, 1);

    // Next video prefetch now carries BOTH refreshed PO token AND captured STS (even when ytcfg.STS is missing)
    const a3 = { href: 'https://www.youtube.com/watch?v=vidPoExp003' };
    a3.closest = (sel) => (sel === 'a[href]' ? a3 : null);
    env.emitDoc('pointerdown', { button: 0, target: a3 });
    await wait(25);
    const pCalls2 = calls.filter((c) => c.url.includes('/player'));
    assert.equal(pCalls2.length, 2);
    const pBody2 = JSON.parse(pCalls2[1].init.body);
    assert.deepEqual(pBody2.serviceIntegrityDimensions, { poToken: 'tok_v2_refreshed' });
    assert.equal(pBody2.playbackContext.contentPlaybackContext.signatureTimestamp, 20796001);
  } finally {
    Date.now = origNow;
  }
});

test('split-watch rejects UNPLAYABLE speculative /player prefetch and invalidateVideo evicts cached watch entry', async () => {
  let playerMode = 'unplayable';
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/player')) {
      const payload =
        playerMode === 'unplayable'
          ? { videoDetails: { videoId: 'vidUnplay01' }, playabilityStatus: { status: 'UNPLAYABLE' } }
          : { videoDetails: { videoId: 'vidUnplay01' }, playabilityStatus: { status: 'OK' } };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const env = makeWatchEnv({ fetchImpl });

  // 1. Speculative prefetch returns UNPLAYABLE -> must NOT be cached!
  const a1 = { href: 'https://www.youtube.com/watch?v=vidUnplay01' };
  a1.closest = (sel) => (sel === 'a[href]' ? a1 : null);
  env.emitDoc('pointerdown', { button: 0, target: a1 });
  await wait(30);
  assert.equal(env.stats.getWatchPrefetched, 0, 'UNPLAYABLE speculative /player must not be cached');

  // 2. Playable prefetch gets cached, then invalidateVideo evicts it so subsequent /player hits network
  playerMode = 'ok';
  env.emitDoc('pointerdown', { button: 0, target: a1 });
  await wait(30);
  assert.equal(env.stats.getWatchPrefetched, 1);

  env.wt.invalidateVideo('vidUnplay01');
  const callsBefore = calls.length;
  const retryRes = await env.win.fetch('/youtubei/v1/player', {
    method: 'POST',
    body: JSON.stringify({ videoId: 'vidUnplay01' }),
  });
  assert.equal(retryRes.status, 200);
  assert.equal(calls.length, callsBefore + 1, 'After invalidateVideo, retry /player must bypass cache and hit network');
});

test('split-bundle cold-watch: waiting event before Phase B wakes up domRecovery and recovers startup stall', () => {
  if (!fs.existsSync(CORE_BOOT_BUNDLE) || !fs.existsSync(CORE_DEFERRED_BUNDLE)) return;
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = [];
  const reloads = [];
  const add = (m, t, fn) => {
    if (!m.has(t)) m.set(t, []);
    m.get(t).push(fn);
  };
  const video = {
    tagName: 'VIDEO',
    seeking: false,
    paused: false,
    ended: false,
    readyState: 0,
    isConnected: true,
    closest: () => null,
  };
  const player = {
    getCurrentTime: () => 0,
    getPlayerStateObject: () => ({ isBuffering: true }),
    getStatsForNerds: () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' }),
    getPlayerResponse: () => ({ videoDetails: { videoId: 'coldSplit01' }, playabilityStatus: { status: 'OK' } }),
    querySelector: (sel) => (sel === 'video' ? video : null),
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    documentElement: {
      style: { setProperty() {}, removeProperty() {} },
      setAttribute() {},
      removeAttribute() {},
      classList: { add() {}, remove() {}, contains: () => false },
    },
    head: { children: [], appendChild() {} },
    body: {},
    getElementById: (id) => (id === 'movie_player' ? player : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, setAttribute() {}, remove() {} }),
    addEventListener: (t, fn) => add(docListeners, t, fn),
    removeEventListener: () => {},
  };
  const sandbox = {
    document: doc,
    location: {
      href: 'https://www.youtube.com/watch?v=coldSplit01',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=coldSplit01',
    },
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/140.0', connection: { saveData: false } },
    performance: { now: () => 100 },
    console,
    URL,
    Headers,
    Request,
    Response,
    ReadableStream,
    AbortController,
    TextEncoder,
    TextDecoder,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    setTimeout: (fn, ms) => {
      const entry = { id: timers.length + 1, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => new Response('{}', { status: 200 }),
    addEventListener: (t, fn) => add(winListeners, t, fn),
    removeEventListener: () => {},
    dispatchEvent: () => true,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE_BOOT_BUNDLE, 'utf8'), ctx);
  // Video fires 'waiting' BEFORE core-deferred.js runs and BEFORE Phase B / 'playing'
  for (const fn of docListeners.get('waiting') || []) fn({ type: 'waiting', target: video });
  // Now core-deferred.js runs at document_end (without any click/scroll or 'playing' event!)
  vm.runInContext(fs.readFileSync(CORE_DEFERRED_BUNDLE, 'utf8'), ctx);

  // Window load completes -> deferred stall watchdog MUST arm 5000ms timer and recover!
  doc.readyState = 'complete';
  for (const fn of winListeners.get('load') || []) fn({ type: 'load' });
  const stallTimer = timers.find((t) => !t.cleared && t.ms === SHIELD_STALL_UNPATCHED_MS);
  assert.ok(stallTimer, 'Split-bundle cold-watch must wake up domRecovery on waiting and arm stall timer on load');
  stallTimer.fn();
  assert.equal(reloads.length, 1);
  assert.equal(reloads[0].id, 'coldSplit01');
});

test('fresh tab with ytcfg WebPO flags skips PO-token-less /player prefetch, prefetches /next, captures PO token + persists storage hint', async () => {
  const calls = [];
  const storage = new Map();
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/player')) {
      return new Response(JSON.stringify({ videoDetails: { videoId: 'v7wxVyzb2k0' }, playabilityStatus: { status: 'OK' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: { ok: true } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const env = makeWatchEnv({
    fetchImpl,
    storage,
    ytcfgExtra: {
      WEB_PLAYER_CONTEXT_CONFIGS: {
        WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
          serializedExperimentFlags: 'html5_generate_content_po_token=true&web_player_gulfstream=true',
        },
      },
    },
  });

  // First SPA click on a fresh tab: must NOT fire a PO-token-less /player prefetch or wasted streaming /next
  const a1 = { href: 'https://www.youtube.com/watch?v=v7wxVyzb2k0' };
  a1.closest = (sel) => (sel === 'a[href]' ? a1 : null);
  env.emitDoc('pointerdown', { button: 0, target: a1 });
  await wait(25);
  assert.equal(calls.filter((c) => c.url.includes('/player')).length, 0, 'Must not fire PO-token-less /player on fresh WebPO tab');
  assert.equal(calls.filter((c) => c.url.includes('/next')).length, 0, 'Must skip wasted /next prefetch in streaming mode on urgent pointerdown');

  // YouTube's real /get_watch supplies the PO token -> split-watch synthesizes /player WITH PO token and reuses /next
  env.emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=v7wxVyzb2k0', endpoint: { watchEndpoint: { videoId: 'v7wxVyzb2k0' } } },
  });
  const req = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: {
        videoId: 'v7wxVyzb2k0',
        serviceIntegrityDimensions: { poToken: 'tok_first_nav_real' },
      },
      watchNextRequest: { videoId: 'v7wxVyzb2k0' },
    }),
  });
  const res = await env.win.fetch(req);
  assert.ok((await res.text()).includes('"v7wxVyzb2k0"'));

  const playerCalls = calls.filter((c) => c.url.includes('/player'));
  assert.equal(playerCalls.length, 1);
  assert.deepEqual(JSON.parse(playerCalls[0].init.body).serviceIntegrityDimensions, { poToken: 'tok_first_nav_real' });
  assert.equal(calls.filter((c) => c.url.includes('/next')).length, 1, 'Must reuse preloaded /next');
  assert.equal(storage.get('__yt_hyperopt_po_seen_v1'), '1', 'Must persist cross-tab PO-seen hint');

  // Second video in same tab now prefetches /player + /next immediately with the captured PO token
  const a2 = { href: 'https://www.youtube.com/watch?v=vidSecond02' };
  a2.closest = (sel) => (sel === 'a[href]' ? a2 : null);
  env.emitDoc('pointerdown', { button: 0, target: a2 });
  await wait(25);
  const playerCalls2 = calls.filter((c) => c.url.includes('/player'));
  assert.equal(playerCalls2.length, 2);
  assert.deepEqual(JSON.parse(playerCalls2[1].init.body).serviceIntegrityDimensions, { poToken: 'tok_first_nav_real' });
});

test('fresh Home tab with persisted PO-seen storage hint skips PO-token-less /player and self-heals after 3 PO-less misses', async () => {
  const calls = [];
  const storage = new Map([['__yt_hyperopt_po_seen_v1', '1']]);
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/player')) {
      return new Response(JSON.stringify({ videoDetails: { videoId: 'vidNoPo0004' }, playabilityStatus: { status: 'OK' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: { ok: true } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const env = makeWatchEnv({ fetchImpl, storage });

  // Fresh Home tab (no WEB_PLAYER_CONTEXT_CONFIGS) still skips PO-token-less /player via storage hint
  const a1 = { href: 'https://www.youtube.com/watch?v=vidHomePo01' };
  a1.closest = (sel) => (sel === 'a[href]' ? a1 : null);
  env.emitDoc('pointerdown', { button: 0, target: a1 });
  await wait(25);
  assert.equal(calls.filter((c) => c.url.includes('/player')).length, 0);
  assert.equal(calls.filter((c) => c.url.includes('/next')).length, 0);

  // 3 real /get_watch requests without any PO token -> self-heals and clears persisted hint
  for (let i = 1; i <= 3; i++) {
    const vid = `vidNoPo000${i}`;
    env.emitWin('yt-navigate-start', {
      detail: { url: `/watch?v=${vid}`, endpoint: { watchEndpoint: { videoId: vid } } },
    });
    const req = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      body: JSON.stringify({
        context: { client: { clientName: 'WEB' } },
        playerRequest: { videoId: vid },
        watchNextRequest: { videoId: vid },
      }),
    });
    await (await env.win.fetch(req)).text();
  }
  assert.equal(storage.has('__yt_hyperopt_po_seen_v1'), false, 'Must clear persisted PO hint after 3 misses');

  const prevPlayers = calls.filter((c) => c.url.includes('/player')).length;
  const a4 = { href: 'https://www.youtube.com/watch?v=vidNoPo0004' };
  a4.closest = (sel) => (sel === 'a[href]' ? a4 : null);
  env.emitDoc('pointerdown', { button: 0, target: a4 });
  await wait(25);
  assert.equal(calls.filter((c) => c.url.includes('/player')).length, prevPlayers + 1, 'Must resume /player prefetch after self-heal');
});
