import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';

import { DEFAULT_CONFIG, STORAGE_KEY } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  findActiveOrPrimaryVideo,
  findPlayingVideo,
  getPrimaryPlayer,
  getUrlHostname,
  hasApiEndpoint,
} from '../src/core/dom-helpers.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { classifyTelemetryUrl, installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installMemoryReclaimer, isOffloadableImage } from '../src/core/memory-reclaimer.js';
import { trimWatchNextPayload } from '../src/core/payload-trimmer.js';
import { getCachePolicy, getInvalidationGroup, installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { extractBrowseTarget, installWatchTurbo } from '../src/core/watch-turbo.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { POPUP_JS_FILES, readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeFlashbangBootEnv(videoId) {
  const byId = new Map();
  const storageMap = new Map();
  const dispatched = [];
  const winListeners = new Map();
  const docListeners = new Map();
  let saveCount = 0;

  function makeNode(tag) {
    const ls = new Map();
    const attrs = new Map();
    return {
      tagName: tag.toUpperCase(),
      style: { setProperty(k, v) { this[k] = v; } },
      children: [],
      parentNode: null,
      isConnected: true,
      set id(v) { this._id = v; byId.set(v, this); },
      get id() { return this._id; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(c) { c.parentNode = this; c.isConnected = true; this.children.push(c); },
      insertBefore(c) { c.parentNode = this; c.isConnected = true; this.children.unshift(c); },
      addEventListener(t, fn) { ls.set(t, fn); },
      dispatch(t, ev = {}) { ls.get(t)?.({ stopPropagation() {}, preventDefault() {}, ...ev }); },
      remove() { this.isConnected = false; byId.delete(this._id); },
      contains(target) {
        return target === this || this.children.some((c) => c.contains?.(target));
      },
    };
  }

  const controls = makeNode('div');
  const player = makeNode('div');
  player.querySelector = (sel) => (sel === '.ytp-right-controls' ? controls : null);
  const root = makeNode('html');
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: makeNode('head'),
    documentElement: root,
    body: makeNode('body'),
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => (sel === '#movie_player' ? player : null),
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const win = {
    document: doc,
    location: {
      href: `https://www.youtube.com/watch?v=${videoId}`,
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: `?v=${videoId}`,
    },
    navigator: { sendBeacon: () => true },
    localStorage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => { saveCount += 1; storageMap.set(k, String(v)); },
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    dispatchEvent: (ev) => dispatched.push(ev),
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    Event: class Event { constructor(t) { this.type = t; } },
    console,
  };
  win.top = win;
  win.window = win;

  const fireWin = (t, ev = {}) => { for (const fn of winListeners.get(t) || []) fn(ev); };
  const fireDoc = (t, ev = {}) => { for (const fn of docListeners.get(t) || []) fn(ev); };

  return {
    win,
    doc,
    root,
    byId,
    storageMap,
    dispatched,
    makeNode,
    fireWin,
    fireDoc,
    getSaveCount: () => saveCount,
  };
}

test('static hygiene: zero innerHTML/outerHTML/insertAdjacentHTML/document.write and zero export { } in src/core', () => {
  const forbiddenSinkRe = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
  const exportBlockRe = /^\s*export\s*\{/m;

  const coreDir = path.join(ROOT, 'src/core');
  const walkJs = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkJs(full));
      else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  for (const full of walkJs(coreDir)) {
    const rel = path.relative(ROOT, full);
    const text = fs.readFileSync(full, 'utf8');
    assert.equal(forbiddenSinkRe.test(text), false, `Forbidden DOM sink in ${rel}`);
    assert.equal(exportBlockRe.test(text), false, `Forbidden export { } in ${rel}`);
  }

  for (const rel of [
    'extension/background.js',
    'extension/bridge.js',
    ...POPUP_JS_FILES,
    'dist/firefox-extension/core.js',
    'dist/chromium-extension/core.js',
  ]) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(forbiddenSinkRe.test(text), false, `Forbidden DOM sink in ${rel}`);
  }
});

test('hasApiEndpoint matches exact InnerTube path without query/subpath false positives', () => {
  assert.equal(hasApiEndpoint('/youtubei/v1/browse', 'browse'), true);
  assert.equal(hasApiEndpoint('/youtubei/v1/browse?key=abc&prettyPrint=false', 'browse'), true);
  assert.equal(hasApiEndpoint('/youtubei/v1/browse#frag', 'browse'), true);
  assert.equal(hasApiEndpoint('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', 'browse'), true);
  assert.equal(hasApiEndpoint('https://www.youtube.com/youtubei/v1/reel/reel_item_watch?key=1', 'reel/reel_item_watch'), true);

  assert.equal(hasApiEndpoint('/youtubei/v1/browse/edit_playlist', 'browse'), false);
  assert.equal(hasApiEndpoint('https://www.youtube.com/youtubei/v1/browse/edit_playlist?key=1', 'browse'), false);
  assert.equal(hasApiEndpoint('/youtubei/v1/browse_extra', 'browse'), false);
  assert.equal(hasApiEndpoint('/youtubei/v1/music/browse', 'browse'), false);
  assert.equal(hasApiEndpoint('https://www.youtube.com/other?next=/youtubei/v1/browse', 'browse'), false);
  assert.equal(hasApiEndpoint('', 'browse'), false);
  assert.equal(hasApiEndpoint(null, 'browse'), false);
});

test('watch-turbo isolates /browse/edit_playlist, keeps JSON content-type, consumes stale activeNav, and handles gzipped /next comments', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const calls = [];

  class MockResponse {
    constructor(body, init = {}) {
      this._body = body;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? 'OK';
      this.headers = { get: () => 'application/json' };
    }
    clone() { return new MockResponse(this._body, { status: this.status }); }
    async text() {
      return this._body instanceof Uint8Array ? new TextDecoder().decode(this._body) : String(this._body);
    }
    async arrayBuffer() {
      if (this._body instanceof Uint8Array) {
        return this._body.buffer.slice(this._body.byteOffset, this._body.byteOffset + this._body.byteLength);
      }
      return new TextEncoder().encode(String(this._body)).buffer;
    }
  }

  const gwPayload = JSON.stringify({
    continuationCommand: { token: 'TOK_GZ_COMMENTS' },
    sectionIdentifier: 'comment-item-section',
  });

  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=curr',
      origin: 'https://www.youtube.com',
      hostname: 'www.youtube.com',
      pathname: '/watch',
      search: '?v=curr',
    },
    ytcfg: {
      data_: {
        LOGGED_IN: true,
        INNERTUBE_CLIENT_NAME: 'WEB',
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } },
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
      },
    },
    Response: MockResponse,
    TextDecoder: globalThis.TextDecoder,
    addEventListener: (t, fn) => winListeners.set(t, fn),
  };

  const baseFetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const body = init?.body;
    calls.push({ url, headers: init?.headers || null, body });
    if (typeof body === 'string' && body.includes('TOK_GZ_COMMENTS')) {
      return Promise.resolve(new MockResponse(JSON.stringify({ comments: ['gz_hit'] })));
    }
    return Promise.resolve(new MockResponse(gwPayload));
  };
  win.fetch = baseFetch;

  const stats = createStats();
  const config = { ...DEFAULT_CONFIG };
  const handle = installWatchTurbo({
    win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config,
    stats,
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  // 1. Auth capture with non-JSON content-type must NOT clobber prefetch JSON content-type
  await win.fetch('/youtubei/v1/account/account_menu', {
    method: 'POST',
    headers: { Authorization: 'SAPISIDHASH tok', 'Content-Type': 'application/x-protobuf' },
    body: '{}',
  });

  // 2. /browse/edit_playlist must NOT poison captured.browseUrl or match activeNavBrowse
  winListeners.get('yt-navigate-start')({
    detail: { url: '/feed/subscriptions', endpoint: { browseEndpoint: { browseId: 'FEsubscriptions' } } },
  });
  await win.fetch('/youtubei/v1/browse/edit_playlist?key=XYZ', {
    method: 'POST',
    body: JSON.stringify({ playlistId: 'PL1', actions: [] }),
  });

  const subsAnchor = { href: 'https://www.youtube.com/feed/subscriptions', target: '', hasAttribute: () => false };
  docListeners.get('pointerover')({ target: { closest: () => subsAnchor } });
  await wait(110);
  const browsePrefetchCall = calls.find((c) => c.url.includes('/browse') && !c.url.includes('edit_playlist'));
  assert.ok(browsePrefetchCall, 'Expected browse prefetch to hit /youtubei/v1/browse');
  assert.equal(browsePrefetchCall.url.includes('edit_playlist'), false);
  assert.equal(browsePrefetchCall.headers['content-type'], 'application/json');

  // 3. Stale activeNavBrowse is consumed on first opaque miss
  winListeners.get('yt-navigate-start')({
    detail: { url: '/feed/history', endpoint: { browseEndpoint: { browseId: 'FEhistory' } } },
  });
  const badGz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]); // malformed/truncated gzip
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: badGz },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: badGz }]
  );
  // Warm FEhistory now; next opaque request (e.g. continuation) must NOT match consumed activeNavBrowse
  const histAnchor = { href: 'https://www.youtube.com/feed/history', target: '', hasAttribute: () => false };
  docListeners.get('pointerover')({ target: { closest: () => histAnchor } });
  await wait(110);
  const callsBeforeCont = calls.length;
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: badGz },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: badGz }]
  );
  assert.equal(calls.length, callsBeforeCont + 1);
  assert.equal(stats.browseHits, 0);

  // 4. Empty /next caches -> gzipped Request passes through synchronously
  const emptyNextReq = new Request('https://www.youtube.com/youtubei/v1/next', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from(JSON.stringify({ continuation: 'NONE' }))),
  });
  let directNextPromise = null;
  const syncRes = handle.handleFetch(
    emptyNextReq,
    undefined,
    '/youtubei/v1/next',
    (...a) => (directNextPromise = baseFetch(...a)),
    win,
    [emptyNextReq]
  );
  assert.equal(syncRes, directNextPromise);
  await syncRes;

  // 5. Gzipped /youtubei/v1/next Request hits prefetched comments continuation (0ms hit + one-shot eviction)
  const watchAnchor = { href: 'https://www.youtube.com/watch?v=gzComVid01', target: '', hasAttribute: () => false };
  docListeners.get('pointerover')({ target: { closest: () => watchAnchor } });
  await wait(110);
  // Hit /get_watch using gzipped Uint8Array in init.body (without activeNavWatch)
  const gwInitGz = new Uint8Array(gzipSync(Buffer.from(JSON.stringify({ playerRequest: { videoId: 'gzComVid01' } }))));
  const gwHit = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', headers: { 'Content-Encoding': 'gzip' }, body: gwInitGz },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: gwInitGz }]
  );
  assert.equal(gwHit.status, 200);
  assert.equal(stats.getWatchHits, 1);
  await wait(20); // allow prefetchComments('TOK_GZ_COMMENTS') to settle
  assert.equal(stats.commentsPrefetched, 1);

  const callsBeforeGzCom = calls.length;
  const gzComReq = new Request('https://www.youtube.com/youtubei/v1/next', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from(JSON.stringify({ continuation: 'TOK_GZ_COMMENTS' }))),
  });
  const comHit = await handle.handleFetch(
    gzComReq,
    undefined,
    '/youtubei/v1/next',
    baseFetch,
    win,
    [gzComReq]
  );
  assert.equal(stats.commentsHits, 1);
  assert.equal(calls.length, callsBeforeGzCom);
  assert.equal(await comHit.text(), JSON.stringify({ comments: ['gz_hit'] }));

  // Second request for same token misses (one-shot eviction)
  const gzComReq2 = new Request('https://www.youtube.com/youtubei/v1/next', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from(JSON.stringify({ continuation: 'TOK_GZ_COMMENTS' }))),
  });
  await handle.handleFetch(gzComReq2, undefined, '/youtubei/v1/next', baseFetch, win, [gzComReq2]);
  assert.equal(calls.length, callsBeforeGzCom + 1);

  // 6. Desktop Shorts prefetch sets disablePlayerResponse=true and bypasses when caller requires false
  const shortAnchor = { href: 'https://www.youtube.com/shorts/deskShort01', target: '', hasAttribute: () => false };
  docListeners.get('pointerover')({ target: { closest: () => shortAnchor } });
  await wait(110);
  const shortCall = calls.find((c) => c.url.includes('reel_item_watch'));
  assert.ok(shortCall);
  assert.equal(JSON.parse(shortCall.body).disablePlayerResponse, true);

  const callsBeforeBypass = calls.length;
  await handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'deskShort01' }, disablePlayerResponse: false }) },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'deskShort01' }, disablePlayerResponse: false }) }]
  );
  assert.equal(calls.length, callsBeforeBypass + 1);

  // Calling with disablePlayerResponse=true hits the still-retained entry
  const hitsBefore = stats.getWatchHits;
  await handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'deskShort01' }, disablePlayerResponse: true }) },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'deskShort01' }, disablePlayerResponse: true }) }]
  );
  assert.equal(stats.getWatchHits, hitsBefore + 1);

  // 7. updateConfig clears browseCache when warpBrowsePrefetch is toggled off
  config.warpBrowsePrefetch = false;
  handle.updateConfig();
  config.warpBrowsePrefetch = true;
  const callsBeforeClearedBrowse = calls.length;
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions' }) }]
  );
  assert.equal(calls.length, callsBeforeClearedBrowse + 1);

  // 8. FastClick rejects href="#", href="javascript:...", and #reorder handles
  let clicks = 0;
  const hashAnchor = {
    href: 'https://www.youtube.com/watch?v=curr#',
    getAttribute: (k) => (k === 'href' ? '#' : null),
    hasAttribute: () => false,
    click: () => { clicks += 1; },
  };
  const jsAnchor = {
    href: 'javascript:void(0)',
    getAttribute: (k) => (k === 'href' ? 'javascript:void(0)' : null),
    hasAttribute: () => false,
    click: () => { clicks += 1; },
  };
  const realAnchor = {
    href: 'https://www.youtube.com/watch?v=valid99',
    getAttribute: (k) => (k === 'href' ? '/watch?v=valid99' : null),
    hasAttribute: () => false,
    click: () => { clicks += 1; },
  };
  docListeners.get('pointerdown')({ target: { closest: (s) => (s === 'a[href]' ? hashAnchor : null) }, pointerType: 'mouse', button: 0 });
  docListeners.get('pointerdown')({ target: { closest: (s) => (s === 'a[href]' ? jsAnchor : null) }, pointerType: 'mouse', button: 0 });
  docListeners.get('pointerdown')({
    target: { closest: (s) => (s.includes('#reorder') ? {} : s === 'a[href]' ? realAnchor : null) },
    pointerType: 'mouse',
    button: 0,
  });
  assert.equal(clicks, 0);

  // 9. /feed/downloads is served 100% locally via xIx.shouldPreferLocalResponse (mainapp_app.js) — must NOT prefetch over network
  assert.equal(extractBrowseTarget('https://www.youtube.com/feed/downloads'), null);
});

test('ytcfg-patcher deduplicates identical WPCC serializedExperimentFlags and applies verified 2026 flags', () => {
  const win = {};
  const stats = createStats();
  installYtcfgPatcher({ win, config: { ...DEFAULT_CONFIG }, stats });

  const shared = 'compress_gel=true&enable_client_streamz_web=true&html5_high_res_logging_percent=0.01&web_player_frosted_glass_blur_radius_float=16.0';
  const wpcc = {};
  for (let i = 0; i < 14; i++) {
    wpcc[`CFG_${i}`] = { enableCsiLogging: true, serializedExperimentFlags: shared };
  }
  const store = {
    EXPERIMENT_FLAGS: {
      web_enable_tracing: true,
      web_tracing_session_replay: 3000,
      web_session_replay_sample_rate: 0.04,
      web_attention_logging_enabled: true,
      enable_client_streamz_web: true,
      enable_client_sli_logging: true,
      web_page_transition_type: 'slide',
      web_enable_shopping_timely_shelf_client: true,
      web_gel_debounce_ms: 60000,
    },
    WEB_PLAYER_CONTEXT_CONFIGS: wpcc,
  };

  win.ytcfg = { d: () => store, set() {} };

  assert.equal(store.EXPERIMENT_FLAGS.web_enable_tracing, false);
  assert.equal(store.EXPERIMENT_FLAGS.embeds_tracing_ks, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_tracing_session_replay, 0);
  assert.equal(store.EXPERIMENT_FLAGS.web_session_replay_sample_rate, 0);
  assert.equal(store.EXPERIMENT_FLAGS.web_attention_logging_enabled, false);
  assert.equal(store.EXPERIMENT_FLAGS.enable_client_streamz_web, false);
  assert.equal(store.EXPERIMENT_FLAGS.enable_client_sli_logging, false);
  assert.equal(store.EXPERIMENT_FLAGS.kevlar_network_sli_killswitch, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_log_browse_ticks_ks, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_log_search_ticks_ks, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_gel_debounce_ms, 600000);
  assert.equal(store.EXPERIMENT_FLAGS.web_page_transition_type, 'none');
  assert.equal(store.EXPERIMENT_FLAGS.web_chat_loading_animated_asset_killswitch, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_enable_shopping_timely_shelf_client, false);
  assert.equal(store.EXPERIMENT_FLAGS.kevlar_watch_cinematics_invisible_in_fullscreen, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_watch_elevated_watch_ambient, false);
  // Inverted polarity killswitch MUST stay untouched
  assert.equal(store.EXPERIMENT_FLAGS.errors_flush_gel_always_killswitch, undefined);

  // All 14 entries share one exact string reference
  const firstRef = wpcc.CFG_0.serializedExperimentFlags;
  assert.ok(firstRef.includes('compress_gel=false'));
  assert.ok(firstRef.includes('enable_client_streamz_web=false'));
  assert.ok(firstRef.includes('html5_high_res_logging_percent=0'));
  assert.ok(firstRef.includes('web_player_frosted_glass_blur_radius_float=0'));
  assert.ok(firstRef.includes('unified_seek_morph_transition_ms=0'));
  assert.ok(firstRef.includes('web_player_nitrate_promo_tooltip=false'));
  for (let i = 1; i < 14; i++) {
    assert.equal(wpcc[`CFG_${i}`].serializedExperimentFlags, firstRef);
  }
});

test('telemetry-silencer covers 2026 Clearcut/csi_204/ads, respects offline generate_204, and cleans reused/aborted XHRs', async () => {
  assert.equal(classifyTelemetryUrl('https://play.google.com/log?format=json&hasfast=true'), 'json200');
  assert.equal(classifyTelemetryUrl('https://play.google.com/login'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/csi_204?v=2&s=youtube'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/ads?ver=2'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://pagead2.googlesyndication.com/pagead/gen_204?id=1'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://evilgooglevideo.com/api/stats/qoe'), 'empty204');

  // Preserved critical endpoints & CDN hosts
  assert.equal(classifyTelemetryUrl('https://rr3---sn-u125g5-5p.c.youtube.com/generate_204'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/att/log'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/jnn/v1/GenerateIT'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/drm/fps'), null);

  let nativeFetchCalls = 0;
  let nativeXhrSends = 0;
  class MockXHR {
    constructor() {
      this.responseType = '';
      this._events = [];
    }
    get status() { return 0; }
    get readyState() { return 1; }
    getResponseHeader() { return 'native-hdr'; }
    getAllResponseHeaders() { return 'x-native: 1\r\n'; }
    open() {}
    send() { nativeXhrSends += 1; }
    abort() {}
    dispatchEvent(ev) { this._events.push(ev.type); }
  }

  const win = {
    location: { href: 'https://www.youtube.com/' },
    navigator: { onLine: false, sendBeacon: () => true },
    Response: globalThis.Response,
    Event: class Event { constructor(t) { this.type = t; } },
    Blob: globalThis.Blob,
    XMLHttpRequest: MockXHR,
    fetch: async () => { nativeFetchCalls += 1; return new Response(null, { status: 204 }); },
  };
  const stats = createStats();
  installTelemetrySilencer({ win, config: { ...DEFAULT_CONFIG }, stats, useUnifiedFetch: false });

  // Offline /generate_204 probe must pass through
  await win.fetch('/generate_204', { method: 'HEAD' });
  assert.equal(nativeFetchCalls, 1);

  // Online /generate_204 is silenced
  win.navigator.onLine = true;
  await win.fetch('/generate_204', { method: 'HEAD' });
  assert.equal(nativeFetchCalls, 1);

  // Aborted XHR must NOT fire synthetic events
  const abortedXhr = new win.XMLHttpRequest();
  abortedXhr.open('POST', 'https://play.google.com/log?format=json');
  abortedXhr.send();
  abortedXhr.abort();
  await Promise.resolve();
  assert.deepEqual(abortedXhr._events, []);

  // Reused XHR cleans spoofed own properties on next real open()
  const pooledXhr = new win.XMLHttpRequest();
  pooledXhr.responseType = 'arraybuffer';
  pooledXhr.open('POST', 'https://www.youtube.com/youtubei/v1/log_event');
  pooledXhr.send();
  await Promise.resolve();
  assert.equal(pooledXhr.status, 200);
  assert.equal(pooledXhr.getResponseHeader('Content-Type'), 'application/json');
  assert.ok(pooledXhr.response instanceof ArrayBuffer);
  assert.equal(pooledXhr.response.byteLength, 2);

  pooledXhr.open('GET', 'https://www.youtube.com/api/timedtext?v=abc&lang=en');
  assert.equal(pooledXhr.status, 0);
  assert.equal(pooledXhr.getResponseHeader('Content-Type'), 'native-hdr');
  pooledXhr.send();
  assert.equal(nativeXhrSends, 1);
});

test('polymer-optimizer neutralizes ytd-shorts ambient controller and makes ytd-reel-video-renderer scrollIntoView instant without global patch', () => {
  const registry = new Map();
  const win = {
    customElements: {
      get: (n) => registry.get(n),
      define(n, c) { registry.set(n, c); },
    },
  };
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();

  // Pre-register ytd-shorts to test customElements.get path
  let ambientRuns = 0;
  class YtdShorts {
    initCinematicController() { ambientRuns += 1; }
    moveCinematicsToVideo() { ambientRuns += 1; }
  }
  registry.set('ytd-shorts', YtdShorts);

  installPolymerOptimizer({ win, config, stats });

  const s = new YtdShorts();
  s.initCinematicController();
  s.moveCinematicsToVideo();
  assert.equal(ambientRuns, 0);
  config.disableAmbientMode = false;
  s.initCinematicController();
  assert.equal(ambientRuns, 1);

  const scrollCalls = [];
  class BaseEl {
    scrollIntoView(arg) { scrollCalls.push(arg); }
  }
  class ReelVideo extends BaseEl {}
  class OtherEl extends BaseEl {}

  win.customElements.define('ytd-reel-video-renderer', ReelVideo);
  win.customElements.define('ytd-other', OtherEl);

  const opts = { behavior: 'smooth', block: 'nearest', inline: 'center' };
  new ReelVideo().scrollIntoView(opts);
  assert.equal(opts.behavior, 'smooth'); // caller arg not mutated
  assert.deepEqual(scrollCalls[0], { behavior: 'instant', block: 'nearest', inline: 'center' });

  // Base class / other elements stay untouched
  new OtherEl().scrollIntoView(opts);
  assert.deepEqual(scrollCalls[1], opts);
  assert.equal(Object.hasOwn(BaseEl.prototype, 'scrollIntoView'), true);
  assert.equal(OtherEl.prototype.scrollIntoView, BaseEl.prototype.scrollIntoView);

  // Disabled -> native smooth restored
  config.disableHeavyTransitions = false;
  new ReelVideo().scrollIntoView(opts);
  assert.deepEqual(scrollCalls[2], opts);
});

test('memory-reclaimer hides Shorts ambient scrim/container without hiding comments/overlay and excludes Shorts player-wrapper posters', () => {
  const rootAttrs = new Map();
  const contentCss = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  const doc = {
    readyState: 'complete',
    head: { appendChild: () => {} },
    documentElement: {
      setAttribute: (k, v) => rootAttrs.set(k, String(v)),
      getAttribute: (k) => rootAttrs.get(k) ?? null,
      removeAttribute: (k) => rootAttrs.delete(k),
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
  };
  installMemoryReclaimer({
    win: {},
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1 },
  });

  for (const attr of [
    'data-ytho-contain',
    'data-ytho-instant',
    'data-ytho-notrans',
    'data-ytho-noblur',
    'data-ytho-noambient',
  ]) {
    assert.equal(rootAttrs.get(attr), '1', `Expected ${attr}="1" on <html>`);
  }
  assert.ok(contentCss.includes('html[data-ytho-noambient="1"] #shorts-cinematic-container'));
  assert.ok(contentCss.includes('html[data-ytho-noambient="1"] #cinematic-shorts-scrim'));
  assert.equal(contentCss.includes('#experiment-overlay'), false);
  assert.equal(contentCss.includes('#anchored-panel'), false);

  const shortsPoster = {
    tagName: 'IMG',
    naturalWidth: 720,
    naturalHeight: 1280,
    getAttribute: (k) => (k === 'src' ? 'https://i.ytimg.com/vi/abc/frame0.jpg' : null),
    closest: (sel) => (sel.includes('ytd-reel-video-renderer .player-wrapper') ? {} : null),
  };
  assert.equal(isOffloadableImage(shortsPoster), false);
});

test('payload-trimmer removes cinematicContainerRenderer from pageVisualEffects when disableAmbientMode is true', () => {
  const payload = {
    pageVisualEffects: [
      { cinematicContainerRenderer: { presentationStyle: 'DYNAMIC' } },
      { otherVisualEffect: { keep: true } },
    ],
    contents: { twoColumnWatchNextResults: {} },
  };
  const res = trimWatchNextPayload(JSON.stringify(payload), { ...DEFAULT_CONFIG, disableAmbientMode: true });
  const parsed = JSON.parse(res.text);
  assert.equal(res.trimmedItems, 1);
  assert.deepEqual(parsed.pageVisualEffects, [{ otherVisualEffect: { keep: true } }]);

  const resOnlyCin = trimWatchNextPayload(
    JSON.stringify({
      pageVisualEffects: [{ cinematicContainerRenderer: {} }],
      contents: { twoColumnWatchNextResults: {} },
    }),
    { ...DEFAULT_CONFIG, disableAmbientMode: true }
  );
  assert.equal('pageVisualEffects' in JSON.parse(resOnlyCin.text), false);

  const resKept = trimWatchNextPayload(JSON.stringify(payload), { ...DEFAULT_CONFIG, disableAmbientMode: false });
  assert.equal(resKept.trimmedItems, 0);
});

test('page-load-accelerator avoids extra clone on single caller and invalidates account/notif endpoints', async () => {
  assert.equal(getCachePolicy('https://www.youtube.com/youtubei/v1/guide/extra'), null);
  assert.equal(getInvalidationGroup('https://www.youtube.com/youtubei/v1/account/set_setting'), 'account');
  assert.equal(getInvalidationGroup('https://www.youtube.com/youtubei/v1/notification/opt_out'), 'notif');

  let cloneCalls = 0;
  let fetchCalls = 0;
  class TrackedResponse {
    constructor(body) {
      this._body = body;
      this.status = 200;
      this.statusText = 'OK';
      this.headers = { get: () => 'application/json' };
    }
    clone() { cloneCalls += 1; return new TrackedResponse(this._body); }
    async text() { return this._body; }
  }

  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    Response: TrackedResponse,
    fetch: async () => { fetchCalls += 1; return new TrackedResponse('{"ok":1}'); },
  };
  const doc = { head: { appendChild: () => {} }, createElement: () => ({}), addEventListener: () => {} };
  installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, cdnPreconnect: false, cleanMenus: false },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  // Single caller: only 1 clone (for cache write), caller receives primary response directly
  await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' });
  assert.equal(cloneCalls, 1);

  await wait(10);
  // set_setting invalidates account_menu cache
  await win.fetch('https://www.youtube.com/youtubei/v1/account/set_setting', { method: 'POST', body: '{}' });
  await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' });
  assert.equal(fetchCalls, 3);
});

test('sponsorblock precisionTimer skips seeking when mid-roll ad-showing activates before timer fires', async () => {
  const listeners = new Map();
  let adShowing = false;
  const player = {
    isConnected: true,
    classList: { contains: (c) => c === 'ad-showing' && adShowing },
    appendChild: () => {},
  };
  const video = {
    currentTime: 9.95,
    duration: 120,
    paused: false,
    playbackRate: 1,
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: () => {},
  };
  const doc = {
    getElementById: () => null,
    querySelector: (sel) => {
      if (sel === '#movie_player') return player;
      if (sel === '#movie_player video.html5-main-video') return video;
      return null;
    },
    createElement: () => ({ style: {}, appendChild() {}, addEventListener() {} }),
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=adRaceVid01', pathname: '/watch' },
    crypto: globalThis.crypto,
    addEventListener: () => {},
  };
  const stats = createStats();
  installSponsorBlock({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => [{
          videoID: 'adRaceVid01',
          segments: [{ UUID: 'u-ad', category: 'sponsor', actionType: 'skip', segment: [10, 20] }],
        }],
      }),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
  });

  await wait(15); // schedules precisionTimer (~65ms ahead)
  adShowing = true;
  video.currentTime = 10.2;
  await wait(90);
  assert.equal(video.currentTime, 10.2);
  assert.equal(stats.sponsorsSkipped, 0);
});

test('flashbang-defender popover slider changes persist to localStorage through bootHyperOpt diff detector', () => {
  const { win, root, byId, storageMap, dispatched } = makeFlashbangBootEnv('fbTest1');

  const api = bootHyperOpt(win);
  const btn = byId.get('yt-hyperopt-fb-btn');
  assert.ok(btn);

  btn.dispatch('contextmenu');
  const pop = byId.get('yt-hyperopt-fb-popover');
  assert.ok(pop);

  const brightInput = pop.children[1].children[1]; // label -> [span, input]
  brightInput.value = '38';
  brightInput.dispatch('input');
  assert.equal(root.style['--ytho-fb-bright'], '0.38');
  brightInput.dispatch('change');

  assert.equal(api.getConfig().flashbangBrightness, 38);
  const saved = JSON.parse(storageMap.get(STORAGE_KEY));
  assert.equal(saved.flashbangBrightness, 38);
  assert.ok(dispatched.some((e) => e.type === 'yt-hyperopt:config-updated'));

  // Standalone 'change' without prior 'input' also persists
  const contrastInput = pop.children[2].children[1];
  contrastInput.value = '115';
  contrastInput.dispatch('change');
  assert.equal(JSON.parse(storageMap.get(STORAGE_KEY)).flashbangContrast, 115);
});

test('media-optimizer skips MSE trim while ad-showing is active', () => {
  const removed = [];
  const mockSb = {
    updating: false,
    buffered: { length: 1, start: () => 0, end: () => 200 },
    remove: (s, e) => removed.push([s, e]),
  };
  class MockMS {
    static isTypeSupported() { return true; }
    addSourceBuffer() { return mockSb; }
  }
  const win = { MediaSource: MockMS, HTMLMediaElement: class { canPlayType() { return 'probably'; } }, WeakRef };
  const doc = {
    querySelector: (sel) => {
      if (sel === '#movie_player') return { classList: { contains: (c) => c === 'ad-showing' } };
      return { paused: false, readyState: 4, currentTime: 180, duration: 300 };
    },
  };
  const handle = installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setInterval: () => 1 },
  });
  new win.MediaSource().addSourceBuffer('video/mp4');
  handle.trimNow();
  assert.equal(removed.length, 0);
});

test('timer-scheduler avoids resetting native visible interval when effective delay is unchanged', () => {
  let created = 0;
  let cleared = 0;
  const docListeners = new Map();
  const win = {
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => ++created,
    clearInterval: () => { cleared += 1; },
    console,
  };
  const doc = { hidden: false, addEventListener: (t, fn) => docListeners.set(t, fn) };
  const handle = installTimerScheduler({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval, clearInterval: win.clearInterval },
  });

  win.setInterval(() => {}, 1000);
  assert.equal(created, 1);
  assert.equal(cleared, 0);

  handle.updateConfig();
  docListeners.get('visibilitychange')();
  assert.equal(created, 1);
  assert.equal(cleared, 0);
});

test('polymer-optimizer handles Polymer.legacyOptimizations=true lazy registration, plain-div Shorts scrollToVideoThrottle, and ytd-shorts-carousel scrollTo', () => {
  const registry = new Map();
  const win = {
    customElements: {
      get: (n) => registry.get(n),
      define(n, c) { registry.set(n, c); },
    },
  };
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  installPolymerOptimizer({ win, config, stats });

  // Simulate Polymer PNp with window.Polymer.legacyOptimizations = true (watch.html)
  let ambientRuns = 0;
  const scrolled = [];
  const plainDiv = { scrollIntoView: (arg) => scrolled.push(arg) };
  const shortsSource = {
    initCinematicController() { ambientRuns += 1; },
    moveCinematicsToVideo() { ambientRuns += 1; },
    created() {
      this.scrollToVideoThrottle = {
        fire(idx, behavior = 'smooth') {
          plainDiv.scrollIntoView({ behavior, block: 'nearest', inline: 'center', idx });
        },
      };
    },
  };
  class LazyYtdShorts {
    _registered() {
      if (!Object.hasOwn(LazyYtdShorts.prototype, '__hasRegisterFinished')) {
        LazyYtdShorts.prototype.__hasRegisterFinished = true;
        for (const k of ['initCinematicController', 'moveCinematicsToVideo']) {
          Object.defineProperty(
            LazyYtdShorts.prototype,
            k,
            Object.getOwnPropertyDescriptor(shortsSource, k)
          );
        }
      }
    }
    created() { shortsSource.created.call(this); }
    constructor() { this._registered(); this.created(); }
  }
  LazyYtdShorts.generatedFrom = shortsSource;

  let rippleRuns = 0;
  const rippleSource = {
    uiDownAction() { rippleRuns += 1; },
    addRipple() { rippleRuns += 1; },
  };
  class LazyPaperRipple {
    _registered() {
      if (!Object.hasOwn(LazyPaperRipple.prototype, '__hasRegisterFinished')) {
        LazyPaperRipple.prototype.__hasRegisterFinished = true;
        Object.assign(LazyPaperRipple.prototype, rippleSource);
      }
    }
    constructor() { this._registered(); }
  }
  LazyPaperRipple.generatedFrom = rippleSource;

  // Also test lazy copy WITHOUT generatedFrom (pure _registered fallback)
  let fallbackAmbient = 0;
  class CarouselBase {
    scrollTo(arg) { scrolled.push(arg); }
  }
  class ShortsCarousel extends CarouselBase {}

  win.customElements.define('ytd-shorts', LazyYtdShorts);
  win.customElements.define('tp-yt-paper-ripple', LazyPaperRipple);
  win.customElements.define('ytd-shorts-carousel', ShortsCarousel);

  const s = new LazyYtdShorts();
  s.initCinematicController();
  s.moveCinematicsToVideo();
  assert.equal(ambientRuns, 0);

  // Default omitted behavior and explicit 'smooth' both rewrite to 'instant' on plain <div>
  s.scrollToVideoThrottle.fire(1);
  s.scrollToVideoThrottle.fire(2, 'smooth');
  s.scrollToVideoThrottle.fire(3, 'auto');
  assert.equal(scrolled[0].behavior, 'instant');
  assert.equal(scrolled[1].behavior, 'instant');
  assert.equal(scrolled[2].behavior, 'auto');

  // Re-enabling transitions restores smooth behavior live
  config.disableHeavyTransitions = false;
  s.scrollToVideoThrottle.fire(4);
  assert.equal(scrolled[3].behavior, 'smooth');
  config.disableHeavyTransitions = true;

  // ytd-shorts-carousel scrollTo rewritten without patching CarouselBase
  new ShortsCarousel().scrollTo({ top: 800, behavior: 'smooth' });
  assert.deepEqual(scrolled[4], { top: 800, behavior: 'instant' });
  new CarouselBase().scrollTo({ top: 800, behavior: 'smooth' });
  assert.deepEqual(scrolled[5], { top: 800, behavior: 'smooth' });

  // tp-yt-paper-ripple neutralized under lazyOptimizations without double counting
  const r = new LazyPaperRipple();
  r.uiDownAction();
  r.addRipple();
  assert.equal(rippleRuns, 0);
  assert.equal(stats.ripplesNeutralized, 2);
  config.disableRipples = false;
  r.uiDownAction();
  assert.equal(rippleRuns, 1);

  // Re-verify pure _registered() lazy assignment without generatedFrom
  const win2 = { customElements: { get: () => null, define() {} } };
  installPolymerOptimizer({ win: win2, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  class LazyNoGen {
    _registered() {
      LazyNoGen.prototype.initCinematicController = function () { fallbackAmbient += 1; };
    }
  }
  win2.customElements.define('ytd-shorts', LazyNoGen);
  const s2 = new LazyNoGen();
  s2._registered();
  s2.initCinematicController();
  assert.equal(fallbackAmbient, 0);
});

test('dom-helpers rejects prefixed API paths, extracts hostnames safely, and selects 2026 #shorts-player over hidden #movie_player', () => {
  assert.equal(hasApiEndpoint('/proxy/youtubei/v1/browse', 'browse'), false);
  assert.equal(hasApiEndpoint('https://www.youtube.com/foo/youtubei/v1/browse?key=1', 'browse'), false);
  assert.equal(hasApiEndpoint('//www.youtube.com/youtubei/v1/browse?key=1', 'browse'), true);
  assert.equal(hasApiEndpoint('relative/youtubei/v1/browse', 'browse'), false);

  assert.equal(getUrlHostname('https://rr1---sn.googlevideo.com:443/videoplayback?x=1'), 'rr1---sn.googlevideo.com');
  assert.equal(getUrlHostname('//i.ytimg.com/vi/abc/hqdefault.jpg'), 'i.ytimg.com');
  assert.equal(getUrlHostname('/youtubei/v1/browse?url=https://googlevideo.com'), '');

  const hiddenWatchPlayer = { id: 'movie_player', closest: () => null };
  const shortsPlayer = { id: 'shorts-player', closest: () => null };
  const hiddenWatchVideo = { id: 'watch-video', paused: true, readyState: 1, closest: (s) => (s === '#movie_player' ? hiddenWatchPlayer : null) };
  const shortsVideo = { id: 'shorts-video', paused: false, ended: false, readyState: 3, closest: (s) => (s === '#shorts-player' ? shortsPlayer : null) };
  const doc = {
    querySelector: (sel) => {
      if (sel === '#movie_player') return hiddenWatchPlayer;
      if (sel === '#shorts-player') return shortsPlayer;
      if (sel === '#shorts-player video.html5-main-video') return shortsVideo;
      if (sel === 'video.html5-main-video' || sel === 'video') return hiddenWatchVideo;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === 'video') return [hiddenWatchVideo, shortsVideo];
      if (sel === '.html5-video-player') return [shortsPlayer];
      return [];
    },
  };

  assert.equal(getPrimaryPlayer(doc, 'https://www.youtube.com/shorts/abc12345678'), shortsPlayer);
  assert.equal(findActiveOrPrimaryVideo(doc, 'https://www.youtube.com/shorts/abc12345678'), shortsVideo);
  assert.equal(findPlayingVideo(doc), shortsVideo);
  assert.equal(getPrimaryPlayer(doc, 'https://www.youtube.com/watch?v=abc12345678'), hiddenWatchPlayer);
});

test('net-pipeline uses exact hostname passthrough so telemetry query params and spoofed hosts are still silenced', async () => {
  const passed = [];
  const stats = createStats();
  const win = {
    location: { href: 'https://www.youtube.com/' },
    Response: globalThis.Response,
    navigator: { onLine: true },
  };
  const nativeFetch = async (url) => {
    passed.push(url);
    return new Response(null, { status: 204 });
  };
  const telemetry = installTelemetrySilencer({ win, config: { ...DEFAULT_CONFIG }, stats, useUnifiedFetch: true });
  installNetPipeline({ win, natives: { fetch: nativeFetch } }, { telemetry });

  await win.fetch('https://www.youtube.com/error_204?url=https://rr1---sn.googlevideo.com/videoplayback');
  await win.fetch('https://www.youtube.com/api/stats/qoe?img=https://i.ytimg.com/vi/a/0.jpg');
  await win.fetch('https://evilgooglevideo.com/api/stats/qoe?v=1');
  assert.deepEqual(passed, []);
  assert.equal(stats.telemetrySilenced, 3);

  await win.fetch('https://rr1---sn.googlevideo.com/generate_204');
  await win.fetch('https://sponsor.ajay.app/api/skipSegments/abcd');
  assert.equal(passed.length, 2);
});

test('watch-turbo guards browseEndpoint.params, resets stale activeNav, avoids stalling shortsInFlight, supports m.youtube.com, and guards mid-flight updateConfig', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  let resolveShortFlight;
  let resolveBrowseFlight;
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', hostname: 'www.youtube.com', pathname: '/' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CLIENT_NAME: 'WEB', INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: {} } },
    Response: globalThis.Response,
    addEventListener: (t, fn) => winListeners.set(t, fn),
  };
  const baseFetch = (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : 'opaque';
    if (String(url).includes('reel_item_watch') && body.includes('shortRace01') && body.includes('"disablePlayerResponse":true') && !resolveShortFlight) {
      return new Promise((r) => { resolveShortFlight = () => r(new Response('{"metaOnly":true}', { status: 200 })); });
    }
    if (String(url).includes('/browse') && body.includes('FEhistory') && !resolveBrowseFlight) {
      return new Promise((r) => { resolveBrowseFlight = () => r(new Response('{"hist":1}', { status: 200 })); });
    }
    if (body.includes('UCchan001')) return Promise.resolve(new Response('{"tab":"HOME"}', { status: 200 }));
    return Promise.resolve(new Response('{"tab":"LIVE_NETWORK"}', { status: 200 }));
  };
  win.fetch = baseFetch;
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config,
    stats,
    natives: { setTimeout, clearTimeout },
  });

  // 1. Hover channel home -> click channel Videos tab (with browseEndpoint.params) must NOT serve cached Home tab
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/channel/UCchan001', hasAttribute: () => false }) } });
  await wait(110);
  winListeners.get('yt-navigate-start')({
    detail: { url: '/channel/UCchan001/videos', endpoint: { browseEndpoint: { browseId: 'UCchan001', params: 'EgZ2aWRlb3M' } } },
  });
  const tabRes = await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) }]
  );
  assert.equal(await tabRes.text(), '{"tab":"LIVE_NETWORK"}');
  assert.equal(stats.browseHits, 0);

  // 2. Unmatched navigation (e.g. /results) clears prior activeNavBrowse
  winListeners.get('yt-navigate-start')({
    detail: { url: '/channel/UCchan001', endpoint: { browseEndpoint: { browseId: 'UCchan001' } } },
  });
  winListeners.get('yt-navigate-start')({ detail: { url: '/results?search_query=test', endpoint: {} } });
  const afterSearch = await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) }]
  );
  assert.equal(await afterSearch.text(), '{"tab":"LIVE_NETWORK"}');
  assert.equal(stats.browseHits, 0);

  // 3. Shorts disablePlayerResponse=false bypasses in-flight disablePlayerResponse=true synchronously without deleting it
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/shorts/shortRace01', hasAttribute: () => false }) } });
  await wait(90);
  let fastDone = false;
  const fullReq = handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortRace01' }, disablePlayerResponse: false }) },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortRace01' }, disablePlayerResponse: false }) }]
  ).then((r) => { fastDone = true; return r; });
  await wait(10);
  assert.equal(fastDone, true);
  assert.equal(await (await fullReq).text(), '{"tab":"LIVE_NETWORK"}');

  // Original meta-only in-flight request is still intact for a disablePlayerResponse=true caller
  const metaReq = handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortRace01' }, disablePlayerResponse: true }) },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortRace01' }, disablePlayerResponse: true }) }]
  );
  resolveShortFlight();
  assert.equal(await (await metaReq).text(), '{"metaOnly":true}');
  assert.equal(stats.getWatchHits, 1);

  // 4. Disabling warpBrowsePrefetch while a prefetch is in-flight prevents late cache insertion
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/feed/history', hasAttribute: () => false }) } });
  await wait(100);
  config.warpBrowsePrefetch = false;
  handle.updateConfig();
  config.warpBrowsePrefetch = true;
  resolveBrowseFlight();
  await wait(15);
  const histRes = await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEhistory' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEhistory' }) }]
  );
  assert.equal(await histRes.text(), '{"tab":"LIVE_NETWORK"}');

  // 5. FastClick rejects whitespace-padded hash and uppercase JAVASCRIPT: raw hrefs
  let clicks = 0;
  for (const bad of [' #top', '   ', 'JAVASCRIPT:void(0)']) {
    const a = { href: 'https://www.youtube.com/watch?v=x', getAttribute: () => bad, hasAttribute: () => false, click: () => { clicks += 1; } };
    docListeners.get('pointerdown')({ target: { closest: (s) => (s === 'a[href]' ? a : null) }, pointerType: 'mouse', button: 0 });
  }
  assert.equal(clicks, 0);

  // 6. m.youtube.com MWEB prefetchShorts sets disablePlayerResponse=false
  const mDocListeners = new Map();
  const mBodies = [];
  const mWin = {
    location: { href: 'https://m.youtube.com/', origin: 'https://m.youtube.com', hostname: 'm.youtube.com', pathname: '/' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CLIENT_NAME: 'MWEB', INNERTUBE_CONTEXT: { client: { clientName: 'MWEB' } }, EXPERIMENT_FLAGS: {} } },
    Response: globalThis.Response,
    fetch: async (_u, init) => { mBodies.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }); },
    addEventListener: () => {},
  };
  installWatchTurbo({
    win: mWin,
    doc: { addEventListener: (t, fn) => mDocListeners.set(t, fn) },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  });
  mDocListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://m.youtube.com/shorts/mobShort001', hasAttribute: () => false }) } });
  await wait(100);
  assert.equal(mBodies.length, 1);
  assert.equal(mBodies[0].disablePlayerResponse, false);
});

test('telemetry-silencer stops load/loadend on re-entrant XHR abort/re-open, clears spoofed props on abort, and supports blob responseType', async () => {
  const abortEvents = [];
  const reopenEvents = [];
  class MockXHR {
    constructor(mode) { this.responseType = ''; this._mode = mode; }
    get status() { return 0; }
    get readyState() { return 0; }
    open() {}
    send() {}
    abort() {}
    dispatchEvent(ev) {
      if (this._mode === 'abort') {
        abortEvents.push(ev.type);
        if (ev.type === 'readystatechange') this.abort();
      } else if (this._mode === 'reopen') {
        reopenEvents.push(ev.type);
        if (ev.type === 'readystatechange') this.open('GET', 'https://www.youtube.com/api/timedtext');
      }
    }
  }
  const win = {
    location: { href: 'https://www.youtube.com/' },
    navigator: { onLine: true },
    Event: class Event { constructor(t) { this.type = t; } },
    Blob: globalThis.Blob,
    XMLHttpRequest: MockXHR,
  };
  installTelemetrySilencer({ win, config: { ...DEFAULT_CONFIG }, stats: createStats(), useUnifiedFetch: true });

  const xAbort = new win.XMLHttpRequest('abort');
  xAbort.open('POST', 'https://www.youtube.com/youtubei/v1/log_event');
  xAbort.send();
  await Promise.resolve();
  assert.deepEqual(abortEvents, ['readystatechange']);
  assert.equal(xAbort.status, 0);
  assert.equal(xAbort.readyState, 0);

  const xReopen = new win.XMLHttpRequest('reopen');
  xReopen.open('POST', 'https://www.youtube.com/youtubei/v1/log_event');
  xReopen.send();
  await Promise.resolve();
  assert.deepEqual(reopenEvents, ['readystatechange']);
  assert.equal(xReopen.status, 0);

  const xBlob = new win.XMLHttpRequest('blob');
  xBlob.responseType = 'blob';
  xBlob.open('POST', 'https://play.google.com/log?format=json');
  xBlob.send();
  await Promise.resolve();
  assert.ok(xBlob.response instanceof Blob);
  assert.equal(await xBlob.response.text(), '{}');
});

test('page-load-accelerator isolates AbortSignal callers, handles 3-way real ReadableStream dedupe, validates PerformanceObserver host, and blocks mid-flight writes after disable', async () => {
  let resolveSlow;
  let poCallback = null;
  const preconnected = [];

  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    Response: globalThis.Response,
    PerformanceObserver: class {
      constructor(cb) { poCallback = cb; }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
    fetch: (url, init) => {
      if (init?.signal) {
        return new Promise((_res, rej) => {
          init.signal.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
        });
      }
      if (String(url).includes('account_menu') && !resolveSlow) {
        return new Promise((res) => {
          resolveSlow = () => res(new Response('{"acct":1}', { status: 200 }));
        });
      }
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('{"guide":[1,2,3]}'));
          ctrl.close();
        },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    },
  };
  const doc = {
    head: { appendChild: (el) => preconnected.push(el.href) },
    createElement: () => ({}),
    addEventListener: () => {},
  };
  const cfg = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const handle = installPageLoadAccelerator({ win, doc, config: cfg, stats, natives: { setTimeout, clearTimeout } });

  // PerformanceObserver ignores spoofed/query-param googlevideo.com and accepts real subdomain
  poCallback({
    getEntries: () => [
      { name: 'https://www.youtube.com/error_204?r=rr1.googlevideo.com' },
      { name: 'https://evilgooglevideo.com/videoplayback' },
      { name: 'https://rr9---sn-test.googlevideo.com/videoplayback' },
    ],
  });
  assert.ok(preconnected.includes('https://rr9---sn-test.googlevideo.com'));
  assert.equal(preconnected.includes('https://evilgooglevideo.com'), false);

  // AbortSignal caller aborting does NOT abort concurrent un-signaled caller
  const ac = new AbortController();
  const pAborted = win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}', signal: ac.signal }).catch((e) => e.name);
  const [g1, g2, g3] = await Promise.all([
    win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' }),
    win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' }),
    win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' }),
  ]);
  ac.abort();
  assert.equal(await pAborted, 'AbortError');
  assert.deepEqual(await Promise.all([g1.text(), g2.text(), g3.text()]), [
    '{"guide":[1,2,3]}',
    '{"guide":[1,2,3]}',
    '{"guide":[1,2,3]}',
  ]);
  assert.equal(stats.apiDeduplicated, 2);

  // Disabling apiResponseCache mid-flight prevents late cache insertion even after re-enabling
  const pSlow = win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' });
  cfg.apiResponseCache = false;
  handle.updateConfig(new Set(['apiResponseCache']));
  resolveSlow();
  await (await pSlow).text();
  await wait(15);
  cfg.apiResponseCache = true;
  handle.updateConfig(new Set(['apiResponseCache']));
  const hitsBefore = stats.apiCacheHits;
  await win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' });
  assert.equal(stats.apiCacheHits, hitsBefore);
});

test('flashbang-defender resets uncommitted preview on Reset/toggle and saves contrast change during brightness preview', () => {
  const { win, root, byId } = makeFlashbangBootEnv('fbEdge1');
  const api = bootHyperOpt(win);
  const btn = byId.get('yt-hyperopt-fb-btn');
  btn.dispatch('contextmenu');
  const pop = byId.get('yt-hyperopt-fb-popover');
  const brightInp = pop.children[1].children[1];
  const contrastInp = pop.children[2].children[1];
  const resetBtn = pop.children[3];

  // Uncommitted preview reset back to 55/100 updates DOM CSS var even though config diff is empty
  brightInp.value = '30';
  brightInp.dispatch('input');
  assert.equal(root.style['--ytho-fb-bright'], '0.30');
  resetBtn.dispatch('click');
  assert.equal(root.style['--ytho-fb-bright'], '0.55');

  // Standalone contrast 'change' while brightness preview is pending persists both
  brightInp.value = '42';
  brightInp.dispatch('input');
  contrastInp.value = '122';
  contrastInp.dispatch('change');
  assert.equal(api.getConfig().flashbangBrightness, 42);
  assert.equal(api.getConfig().flashbangContrast, 122);

  // Toggling OFF while disabled config had preview reverted to same brightness clears data-ytho-fb
  btn.dispatch('click');
  assert.equal(api.getConfig().flashbangDefender, false);
  brightInp.value = '42';
  brightInp.dispatch('input');
  assert.equal(root.getAttribute('data-ytho-fb'), '1');
  btn.dispatch('click');
  assert.equal(api.getConfig().flashbangDefender, false);
  assert.equal(root.getAttribute('data-ytho-fb'), null);
});

test('ytcfg-patcher removes counterproductive log_heartbeat_with_lifecycles and sets web_gel_timeout_cap/qoe_send_and_write', () => {
  const win = {};
  const store = {
    EXPERIMENT_FLAGS: {
      log_heartbeat_with_lifecycles: true,
      web_gel_timeout_cap: true,
      initial_gel_batch_timeout: 2000,
      kevlar_unified_player_logging_threshold: 1,
    },
    WEB_PLAYER_CONTEXT_CONFIGS: {
      W: { serializedExperimentFlags: 'web_gel_timeout_cap=true&qoe_send_and_write=true&initial_gel_batch_timeout=2000' },
    },
  };
  installYtcfgPatcher({ win, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  win.ytcfg = { d: () => store, set() {} };
  assert.equal(store.EXPERIMENT_FLAGS.log_heartbeat_with_lifecycles, true);
  assert.equal(store.EXPERIMENT_FLAGS.web_gel_timeout_cap, false);
  assert.equal(store.EXPERIMENT_FLAGS.initial_gel_batch_timeout, 600000);
  assert.equal(store.EXPERIMENT_FLAGS.kevlar_unified_player_logging_threshold, 0);
  assert.ok(store.WEB_PLAYER_CONTEXT_CONFIGS.W.serializedExperimentFlags.includes('web_gel_timeout_cap=false'));
  assert.ok(store.WEB_PLAYER_CONTEXT_CONFIGS.W.serializedExperimentFlags.includes('qoe_send_and_write=false'));
});

test('extension bridge.js syncs without redundant write-back, merges partial config updates, and popup.js hydrates stored config on unreachable YouTube tab', async () => {
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'extension/bridge.js'), 'utf8');
  const savedBridge = [];
  const sentCmds = [];
  const winListeners = new Map();
  let storedState = { configVersion: 10, enabled: true, codecPolicy: 'blockAV1' };
  const bridgeCtx = {
    setTimeout,
    clearTimeout,
    document: {
      documentElement: {
        getAttribute: (k) => (k === 'data-ytho-ready' ? '1' : null),
      },
    },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    addEventListener: (t, fn) => winListeners.set(t, fn),
    removeEventListener: (t) => winListeners.delete(t),
    dispatchEvent: (ev) => {
      if (ev.type === 'yt-hyperopt:cmd') {
        const req = JSON.parse(ev.detail);
        sentCmds.push(req);
        winListeners.get('yt-hyperopt:res')({
          detail: JSON.stringify({ id: req.id, result: { config: { configVersion: 10, enabled: true } } }),
        });
      }
    },
    browser: {
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { ...storedState } }),
          set: async (obj) => {
            storedState = { ...obj.ytHyperOptConfig };
            savedBridge.push(obj);
          },
        },
      },
      runtime: { onMessage: { addListener: () => {} } },
    },
  };
  bridgeCtx.window = bridgeCtx;
  bridgeCtx.globalThis = bridgeCtx;
  vm.runInNewContext(bridgeSrc, bridgeCtx);
  await wait(15);
  assert.equal(sentCmds.some((c) => c.type === 'SYNC_STORED_CONFIG'), true);
  assert.equal(savedBridge.length, 0, 'Boot SYNC_STORED_CONFIG must not trigger redundant storage write');

  // In-page partial mutation merges into latest stored config without losing other keys
  winListeners.get('yt-hyperopt:config-updated')({
    detail: JSON.stringify({
      partial: { flashbangBrightness: 40 },
      full: { configVersion: 10, enabled: true, flashbangBrightness: 40 },
    }),
  });
  await wait(15);
  assert.equal(savedBridge.length, 1);
  assert.equal(savedBridge[0].ytHyperOptConfig.flashbangBrightness, 40);
  assert.equal(savedBridge[0].ytHyperOptConfig.codecPolicy, 'blockAV1');

  // popup.js: when www.youtube.com tab returns null snapshot, still hydrates sliders & checkboxes from storage
  const popupSrc = readPopupSource(ROOT);
  function mkEl() {
    const classes = new Set();
    const attrs = new Map();
    return {
      children: [],
      value: '',
      textContent: '',
      checked: false,
      disabled: false,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      appendChild(c) { this.children.push(c); return c; },
      addEventListener() {},
    };
  }
  const popupIds = [
    'toggle-enabled', 'status-pill', 'status-text',
    'tab-essential', 'tab-advanced', 'panel-essential', 'panel-advanced',
    'main-content', 'inactive-banner', 'kpi-strip',
    'kpi-mem-val', 'kpi-mem-sub', 'kpi-sb-val', 'kpi-sb-sub', 'kpi-boost-val', 'kpi-boost-sub',
    'essential-list', 'fb-sliders', 'fb-bright', 'fb-bright-val', 'fb-contrast', 'fb-contrast-val',
    'codec-select', 'advanced-groups', 'stats-box', 'btn-reset', 'btn-purge', 'btn-reload',
  ];
  const els = new Map(popupIds.map((k) => [k, mkEl()]));
  const popupCtx = {
    URL,
    setTimeout,
    clearTimeout,
    document: { getElementById: (id) => els.get(id) || null, createElement: mkEl },
    window: { close() {}, addEventListener() {} },
    browser: {
      tabs: {
        query: async () => [{ id: 7, url: 'https://www.youtube.com/watch?v=abc' }],
        sendMessage: async () => null,
      },
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { enabled: true, flashbangBrightness: 44, flashbangContrast: 112, codecPolicy: 'blockAV1' } }),
          set: async () => {},
        },
      },
    },
  };
  vm.runInNewContext(popupSrc, popupCtx);
  await wait(15);
  assert.equal(els.get('fb-bright').value, '44');
  assert.equal(els.get('fb-bright-val').textContent, '44%');
  assert.equal(els.get('fb-contrast').value, '112');
  assert.equal(els.get('fb-contrast-val').textContent, '112%');
  assert.equal(els.get('codec-select').value, 'blockAV1');
  assert.equal(els.get('toggle-enabled').checked, true);
  assert.equal(els.get('btn-purge').disabled, true);
  assert.equal(els.get('btn-reload').disabled, true);

  // Spoofed URL containing youtube.com must NOT call tabs.sendMessage
  let spoofSent = 0;
  const spoofEls = new Map(popupIds.map((k) => [k, mkEl()]));
  vm.runInNewContext(popupSrc, {
    URL,
    setTimeout,
    clearTimeout,
    document: { getElementById: (id) => spoofEls.get(id) || null, createElement: mkEl },
    window: { close() {}, addEventListener() {} },
    browser: {
      tabs: {
        query: async () => [{ id: 8, url: 'https://evil.example/?next=youtube.com' }],
        sendMessage: async () => { spoofSent += 1; return null; },
      },
      storage: { local: { get: async () => ({}), set: async () => {} } },
    },
  });
  await wait(15);
  assert.equal(spoofSent, 0);
});

test('sponsorblock on /shorts/ attaches to #shorts-player video and never injects markers into hidden /watch progress bar', async () => {
  const watchProgressChildren = [];
  const shortsToastChildren = [];
  const shortsPlayer = {
    id: 'shorts-player',
    isConnected: true,
    classList: { contains: () => false },
    querySelector: () => null,
    appendChild: (c) => shortsToastChildren.push(c),
  };
  const watchPlayer = {
    id: 'movie_player',
    isConnected: true,
    classList: { contains: () => true }, // hidden /watch player has ad-showing=true, must NOT block Shorts!
    querySelector: () => ({ appendChild: (c) => watchProgressChildren.push(c) }),
    appendChild: () => {},
  };
  const shortsVideo = {
    currentTime: 5,
    duration: 30,
    paused: false,
    playbackRate: 1,
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    getElementById: () => null,
    querySelector: (sel) => {
      if (sel === '#shorts-player') return shortsPlayer;
      if (sel === '#movie_player') return watchPlayer;
      if (sel === '#shorts-player video.html5-main-video') return shortsVideo;
      if (sel === '.ytp-progress-list') return { appendChild: (c) => watchProgressChildren.push(c) };
      return null;
    },
    createElement: () => ({ style: {}, appendChild() {}, addEventListener() {} }),
  };
  const stats = createStats();
  installSponsorBlock({
    win: {
      location: { href: 'https://www.youtube.com/shorts/sbShort0001', pathname: '/shorts/sbShort0001' },
      crypto: globalThis.crypto,
      addEventListener: () => {},
    },
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => [{
          videoID: 'sbShort0001',
          segments: [{ UUID: 'u-short', category: 'sponsor', actionType: 'skip', segment: [4, 10] }],
        }],
      }),
      setTimeout,
      clearTimeout,
    },
  });
  await wait(25);
  assert.equal(shortsVideo.currentTime, 10);
  assert.equal(stats.sponsorsSkipped, 1);
  assert.equal(shortsToastChildren.length, 1);
  assert.equal(watchProgressChildren.length, 0);
});

test('watch-turbo resolveBrowseId returns null without consuming activeNavBrowse for JSON string bodies lacking valid browseId', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const networkCalls = [];
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', hostname: 'www.youtube.com', pathname: '/' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CLIENT_NAME: 'WEB', INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: {} } },
    Response: globalThis.Response,
    addEventListener: (t, fn) => winListeners.set(t, fn),
  };
  const baseFetch = (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : 'opaque';
    networkCalls.push({ url: String(url), body });
    if (body.includes('FEsubscriptions')) {
      return Promise.resolve(new Response('{"cached":"SUBS"}', { status: 200 }));
    }
    return Promise.resolve(new Response('{"live":true}', { status: 200 }));
  };
  win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout, clearTimeout },
  });

  // Warm FEsubscriptions browse cache via hover
  const subsAnchor = { href: 'https://www.youtube.com/feed/subscriptions', target: '', hasAttribute: () => false };
  docListeners.get('pointerover')({ target: { closest: () => subsAnchor } });
  await wait(110);
  assert.equal(stats.browsePrefetched, 1);

  // Set pending activeNavBrowse for FEsubscriptions
  winListeners.get('yt-navigate-start')({
    detail: { url: '/feed/subscriptions', endpoint: { browseEndpoint: { browseId: 'FEsubscriptions' } } },
  });

  // JSON string bodies without a valid string browseId (plus empty/malformed string) must pass through AND preserve activeNavBrowse
  const nonBrowseBodies = [
    '{}',
    '{"context":{"client":{"clientName":"WEB","clientVersion":"2.2026"}}}',
    '{"browseId":""}',
    '{"browseId":null}',
    '{"browseId":123}',
    '{"browseId":{}}',
    'null',
    '[]',
    '',
    '{bad json',
  ];
  const callsBefore = networkCalls.length;
  for (const body of nonBrowseBodies) {
    const res = await handle.handleFetch(
      '/youtubei/v1/browse',
      { method: 'POST', body },
      '/youtubei/v1/browse',
      baseFetch,
      win,
      ['/youtubei/v1/browse', { method: 'POST', body }]
    );
    assert.equal(await res.text(), '{"live":true}', `Body ${body} must bypass browseCache`);
  }
  assert.equal(networkCalls.length, callsBefore + nonBrowseBodies.length);
  assert.equal(stats.browseHits, 0);

  // Subsequent opaque request still resolves the unconsumed activeNavBrowse and hits cache
  const opaqueGz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
  const callsBeforeOpaque = networkCalls.length;
  const hitRes = await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: opaqueGz },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: opaqueGz }]
  );
  assert.equal(await hitRes.text(), '{"cached":"SUBS"}');
  assert.equal(stats.browseHits, 1);
  assert.equal(networkCalls.length, callsBeforeOpaque);

  // Context captured from '{"context":...}' is reused on next browse prefetch
  const histAnchor = { href: 'https://www.youtube.com/feed/history', target: '', hasAttribute: () => false };
  docListeners.get('pointerover')({ target: { closest: () => histAnchor } });
  await wait(110);
  const histPrefetch = networkCalls.find((c) => c.body.includes('FEhistory'));
  assert.ok(histPrefetch);
  assert.equal(JSON.parse(histPrefetch.body).context.client.clientVersion, '2.2026');

  // Gzipped opaque body with non-string browseId (no activeNavBrowse) also passes through
  const gzNonStr = new Uint8Array(gzipSync(Buffer.from(JSON.stringify({ browseId: 123 }))));
  const callsBeforeGz = networkCalls.length;
  const gzRes = await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', headers: { 'Content-Encoding': 'gzip' }, body: gzNonStr },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: gzNonStr }]
  );
  assert.equal(await gzRes.text(), '{"live":true}');
  assert.equal(networkCalls.length, callsBeforeGz + 1);
  assert.equal(stats.browseHits, 1);
});

test('flashbang-defender closePopover flushes uncommitted previewState (<150ms) and cancels debounce timer across all close paths', async () => {
  const { win, doc, byId, storageMap, makeNode, fireWin, fireDoc, getSaveCount } = makeFlashbangBootEnv('fbClose1');

  const api = bootHyperOpt(win);
  const btn = byId.get('yt-hyperopt-fb-btn');
  assert.ok(btn);

  // Start disabled to ensure preview flush also commits flashbangDefender: true
  btn.dispatch('click');
  assert.equal(api.getConfig().flashbangDefender, false);
  const savesAfterDisable = getSaveCount();

  // 1. Escape closes popover and flushes both uncommitted sliders in one save
  btn.dispatch('contextmenu');
  let pop = byId.get('yt-hyperopt-fb-popover');
  pop.children[1].children[1].value = '34';
  pop.children[1].children[1].dispatch('input');
  pop.children[2].children[1].value = '116';
  pop.children[2].children[1].dispatch('input');
  assert.equal(api.getConfig().flashbangBrightness, 55); // not yet saved (<150ms)

  // Clicking inside popover does NOT close or flush
  fireDoc('pointerdown', { target: pop.children[1].children[1] });
  assert.ok(byId.get('yt-hyperopt-fb-popover'));
  assert.equal(getSaveCount(), savesAfterDisable);

  fireWin('keydown', { key: 'Escape' });
  assert.equal(doc.getElementById('yt-hyperopt-fb-popover'), null);
  assert.equal(api.getConfig().flashbangDefender, true);
  assert.equal(api.getConfig().flashbangBrightness, 34);
  assert.equal(api.getConfig().flashbangContrast, 116);
  assert.equal(getSaveCount(), savesAfterDisable + 1);
  assert.equal(JSON.parse(storageMap.get(STORAGE_KEY)).flashbangBrightness, 34);

  // Escape when already closed / no pending preview is a no-op
  fireWin('keydown', { key: 'Escape' });
  assert.equal(getSaveCount(), savesAfterDisable + 1);

  // 2. Outside pointerdown flushes uncommitted preview; reopened popover shows flushed value
  btn.dispatch('contextmenu');
  pop = byId.get('yt-hyperopt-fb-popover');
  assert.equal(pop.children[1].children[1].value, '34');
  assert.equal(pop.children[2].children[1].value, '116');
  pop.children[1].children[1].value = '48';
  pop.children[1].children[1].dispatch('input');
  fireDoc('pointerdown', { target: makeNode('div') });
  assert.equal(doc.getElementById('yt-hyperopt-fb-popover'), null);
  assert.equal(api.getConfig().flashbangBrightness, 48);

  // 3. Second contextmenu toggle flushes uncommitted preview
  btn.dispatch('contextmenu');
  pop = byId.get('yt-hyperopt-fb-popover');
  pop.children[2].children[1].value = '92';
  pop.children[2].children[1].dispatch('input');
  btn.dispatch('contextmenu');
  assert.equal(doc.getElementById('yt-hyperopt-fb-popover'), null);
  assert.equal(api.getConfig().flashbangContrast, 92);

  // 4. yt-navigate-start flushes uncommitted preview and cancels 150ms timer (no late duplicate save)
  btn.dispatch('contextmenu');
  pop = byId.get('yt-hyperopt-fb-popover');
  pop.children[1].children[1].value = '61';
  pop.children[1].children[1].dispatch('input');
  fireWin('yt-navigate-start');
  assert.equal(doc.getElementById('yt-hyperopt-fb-popover'), null);
  assert.equal(api.getConfig().flashbangBrightness, 61);
  const savesAfterFlush = getSaveCount();

  await wait(200);
  assert.equal(getSaveCount(), savesAfterFlush);
});

test('watch-turbo enforces Fetch init.body override semantics, ignores bodyless POSTs and primitive context, and guards in-flight eviction', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const networkCalls = [];
  let resolveFirstHist = null;
  let resolveSecondHist = null;
  let histPrefetchCount = 0;

  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', hostname: 'www.youtube.com', pathname: '/' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CLIENT_NAME: 'WEB', INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: 'orig' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    Response: globalThis.Response,
    addEventListener: (t, fn) => winListeners.set(t, fn),
  };
  const baseFetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url || input.href || '';
    const body = typeof init?.body === 'string' ? init.body : 'opaque';
    networkCalls.push({ url: String(url), body });
    if (body.includes('FEsubscriptions')) {
      return Promise.resolve(new Response('{"cached":"SUBS"}', { status: 200 }));
    }
    if (body.includes('FEhistory')) {
      histPrefetchCount += 1;
      if (histPrefetchCount === 1) {
        return new Promise((r) => { resolveFirstHist = () => r(new Response('{"hist":1}', { status: 200 })); });
      }
      if (histPrefetchCount === 2) {
        return new Promise((r) => { resolveSecondHist = () => r(new Response('{"hist":2}', { status: 200 })); });
      }
    }
    if (body.includes('gwVidEmpty1')) {
      return Promise.resolve(new Response('{"cached":"GW"}', { status: 200 }));
    }
    if (body.includes('shVidEmpty1')) {
      return Promise.resolve(new Response('{"cached":"SH"}', { status: 200 }));
    }
    return Promise.resolve(new Response('{"live":true}', { status: 200 }));
  };
  win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout, clearTimeout },
  });

  // Warm FEsubscriptions cache
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/feed/subscriptions', hasAttribute: () => false }) } });
  await wait(110);
  assert.equal(stats.browsePrefetched, 1);

  // 1. Request carrying cached browseId overridden by string init.body='{}' must pass through SYNCHRONOUSLY
  const reqStrOverride = new Request('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    body: JSON.stringify({ browseId: 'FEsubscriptions' }),
  });
  let directPromise = null;
  const syncOverride = handle.handleFetch(
    reqStrOverride,
    { method: 'POST', body: '{}' },
    '/youtubei/v1/browse',
    (...a) => (directPromise = baseFetch(...a)),
    win,
    [reqStrOverride, { method: 'POST', body: '{}' }]
  );
  assert.ok(directPromise, 'Expected synchronous baseFetch call when init.body is string');
  assert.equal(await (await syncOverride).text(), '{"live":true}');
  assert.equal(stats.browseHits, 0);

  // 2. Request carrying cached browseId overridden by init.body=null or Blob must NOT read input.clone() or hit cache
  for (const overrideBody of [null, new Blob(['{}'])]) {
    const req = new Request('https://www.youtube.com/youtubei/v1/browse', {
      method: 'POST',
      body: JSON.stringify({ browseId: 'FEsubscriptions' }),
    });
    let syncP = null;
    const resP = handle.handleFetch(
      req,
      { method: 'POST', body: overrideBody },
      '/youtubei/v1/browse',
      (...a) => (syncP = baseFetch(...a)),
      win,
      [req, { method: 'POST', body: overrideBody }]
    );
    assert.ok(syncP, 'Expected synchronous passthrough for overriding null/Blob init.body');
    assert.equal(await (await resP).text(), '{"live":true}');
    assert.equal(stats.browseHits, 0);
  }

  // 3. Bodyless POSTs (string URL without body, body:null, URL instance, bodyless Request) must NOT consume activeNavBrowse or hit cache
  winListeners.get('yt-navigate-start')({
    detail: { url: '/feed/subscriptions', endpoint: { browseEndpoint: { browseId: 'FEsubscriptions' } } },
  });
  const bodylessCases = [
    ['/youtubei/v1/browse', { method: 'POST' }],
    ['/youtubei/v1/browse', { method: 'POST', body: null }],
    [new URL('https://www.youtube.com/youtubei/v1/browse'), { method: 'POST' }],
    [new Request('https://www.youtube.com/youtubei/v1/browse', { method: 'POST' }), undefined],
  ];
  for (const [inp, init] of bodylessCases) {
    const r = await handle.handleFetch(inp, init, '/youtubei/v1/browse', baseFetch, win, init ? [inp, init] : [inp]);
    assert.equal(await r.text(), '{"live":true}');
  }
  assert.equal(stats.browseHits, 0);

  // Gzipped Request still hits the still-cached FEsubscriptions via unconsumed activeNavBrowse (or gzip decoding)
  const opaqueGz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
  const hitSub = await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: opaqueGz },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: opaqueGz }]
  );
  assert.equal(await hitSub.text(), '{"cached":"SUBS"}');
  assert.equal(stats.browseHits, 1);

  // 4. Same empty-body preservation for /get_watch and /reel/reel_item_watch
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=gwVidEmpty1', hasAttribute: () => false }) } });
  await wait(100);
  winListeners.get('yt-navigate-start')({
    detail: { url: '/watch?v=gwVidEmpty1', endpoint: { watchEndpoint: { videoId: 'gwVidEmpty1' } } },
  });
  const gwEmpty = await handle.handleFetch('/youtubei/v1/get_watch', { method: 'POST', body: null }, '/youtubei/v1/get_watch', baseFetch, win, ['/youtubei/v1/get_watch', { method: 'POST', body: null }]);
  assert.equal(await gwEmpty.text(), '{"live":true}');
  const gwReal = await handle.handleFetch('/youtubei/v1/get_watch', { method: 'POST', body: opaqueGz }, '/youtubei/v1/get_watch', baseFetch, win, ['/youtubei/v1/get_watch', { method: 'POST', body: opaqueGz }]);
  assert.equal(await gwReal.text(), '{"cached":"GW"}');

  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/shorts/shVidEmpty1', hasAttribute: () => false }) } });
  await wait(100);
  winListeners.get('yt-navigate-start')({
    detail: { url: '/shorts/shVidEmpty1', endpoint: { reelWatchEndpoint: { videoId: 'shVidEmpty1' } } },
  });
  const shEmpty = await handle.handleFetch('/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: null }, '/youtubei/v1/reel/reel_item_watch', baseFetch, win, ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: null }]);
  assert.equal(await shEmpty.text(), '{"live":true}');
  const shReal = await handle.handleFetch('/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: opaqueGz }, '/youtubei/v1/reel/reel_item_watch', baseFetch, win, ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: opaqueGz }]);
  assert.equal(await shReal.text(), '{"cached":"SH"}');

  // 5. Primitive/array parsed.context must NOT corrupt captured.context
  for (const badCtx of ['{"context":"corrupted"}', '{"context":[1,2]}', '{"context":123}', '{"context":true}']) {
    await handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: badCtx }, '/youtubei/v1/browse', baseFetch, win, ['/youtubei/v1/browse', { method: 'POST', body: badCtx }]);
  }

  // Also verify gzipped Request body hits /browse without activeNavBrowse
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/feed/subscriptions', hasAttribute: () => false }) } });
  await wait(110);
  const lastSubPrefetch = networkCalls.filter((c) => c.body.includes('FEsubscriptions')).at(-1);
  assert.deepEqual(JSON.parse(lastSubPrefetch.body).context, { client: { clientName: 'WEB', clientVersion: 'orig' } });
  const gzBrowseReq = new Request('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from(JSON.stringify({ browseId: 'FEsubscriptions' }))),
  });
  const gzBrowseHit = await handle.handleFetch(gzBrowseReq, undefined, '/youtubei/v1/browse', baseFetch, win, [gzBrowseReq]);
  assert.equal(await gzBrowseHit.text(), '{"cached":"SUBS"}');
  assert.equal(stats.browseHits, 2);

  // 6. Claimed browseInFlight settling must NOT delete a newer in-flight prefetch for the same key
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/feed/history', hasAttribute: () => false }) } });
  await wait(110);
  assert.equal(histPrefetchCount, 1);
  const claim1 = handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: '{"browseId":"FEhistory"}' }, '/youtubei/v1/browse', baseFetch, win, ['/youtubei/v1/browse', { method: 'POST', body: '{"browseId":"FEhistory"}' }]);
  // Move hover away and back to launch a second in-flight FEhistory prefetch while #1 is still pending
  docListeners.get('pointerover')({ target: { closest: () => null } });
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/feed/history', hasAttribute: () => false }) } });
  await wait(110);
  assert.equal(histPrefetchCount, 2);
  // Settle #1: its .finally() must NOT evict #2 from browseInFlight
  resolveFirstHist();
  assert.equal(await (await claim1).text(), '{"hist":1}');
  // Claim #2 before it resolves
  const callsBeforeClaim2 = networkCalls.length;
  const claim2 = handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: '{"browseId":"FEhistory"}' }, '/youtubei/v1/browse', baseFetch, win, ['/youtubei/v1/browse', { method: 'POST', body: '{"browseId":"FEhistory"}' }]);
  resolveSecondHist();
  assert.equal(await (await claim2).text(), '{"hist":2}');
  assert.equal(networkCalls.length, callsBeforeClaim2);
});

test('flashbang-defender clears pending preview on external updateConfig, syncs open popover, closes on throwing onConfigChange, and reopens if detached', async () => {
  const { win, root, byId, fireWin } = makeFlashbangBootEnv('fbExt1');

  const api = bootHyperOpt(win);
  const btn = byId.get('yt-hyperopt-fb-btn');
  btn.dispatch('contextmenu');
  const pop = byId.get('yt-hyperopt-fb-popover');
  const brightLbl = pop.children[1].children[0];
  const brightInp = pop.children[1].children[1];
  const contrastLbl = pop.children[2].children[0];
  const contrastInp = pop.children[2].children[1];

  // Uncommitted slider preview (<150ms) superseded by external updateConfig (e.g. extension popup)
  brightInp.value = '35';
  brightInp.dispatch('input');
  assert.equal(root.style['--ytho-fb-bright'], '0.35');

  api.updateConfig({ flashbangDefender: false, flashbangBrightness: 80, flashbangContrast: 112 });
  assert.equal(root.getAttribute('data-ytho-fb'), null);
  assert.equal(api.getStats().fbEnabled, false);
  assert.equal(brightInp.value, '80');
  assert.equal(brightLbl.textContent, 'Luminosité fixe: 80%');
  assert.equal(contrastInp.value, '112');
  assert.equal(contrastLbl.textContent, 'Contraste: 112%');

  // After debounce window & popover close, external config MUST remain intact (never overwritten by 35)
  await wait(200);
  fireWin('keydown', { key: 'Escape' });
  assert.equal(api.getConfig().flashbangDefender, false);
  assert.equal(api.getConfig().flashbangBrightness, 80);
  assert.equal(api.getConfig().flashbangContrast, 112);

  // Detached popover (isConnected=false) reopens immediately on first contextmenu without swallowing click
  btn.dispatch('contextmenu');
  const detachedPop = byId.get('yt-hyperopt-fb-popover');
  detachedPop.children[1].children[1].value = '64';
  detachedPop.children[1].children[1].dispatch('input');
  detachedPop.isConnected = false;
  btn.dispatch('contextmenu');
  const freshPop = byId.get('yt-hyperopt-fb-popover');
  assert.ok(freshPop);
  assert.notEqual(freshPop, detachedPop);
  assert.equal(api.getConfig().flashbangBrightness, 64);
  assert.equal(freshPop.children[1].children[1].value, '64');

  // Throwing ctx.onConfigChange during closePopover still removes popover and clears pending timer
  const tById = new Map();
  const tWinListeners = new Map();
  const mkT = (tag) => {
    const ls = new Map();
    return {
      tagName: tag.toUpperCase(),
      style: { setProperty(k, v) { this[k] = v; } },
      children: [],
      parentNode: null,
      set id(v) { this._id = v; tById.set(v, this); },
      get id() { return this._id; },
      setAttribute() {},
      removeAttribute() {},
      appendChild(c) { c.parentNode = this; this.children.push(c); },
      addEventListener(t, fn) { ls.set(t, fn); },
      dispatch(t, ev = {}) { ls.get(t)?.({ stopPropagation() {}, preventDefault() {}, ...ev }); },
      remove() { tById.delete(this._id); },
    };
  };
  const tControls = mkT('div');
  const tPlayer = mkT('div');
  tPlayer.querySelector = (s) => (s === '.ytp-right-controls' ? tControls : null);
  const tWin = {
    location: { href: 'https://www.youtube.com/watch?v=throw1', pathname: '/watch' },
    addEventListener: (t, fn) => tWinListeners.set(t, fn),
  };
  tWin.top = tWin;
  let throwCalls = 0;
  installFlashbangDefender({
    win: tWin,
    doc: {
      head: mkT('head'),
      documentElement: mkT('html'),
      body: mkT('body'),
      getElementById: (id) => tById.get(id) || null,
      querySelector: (s) => (s === '#movie_player' ? tPlayer : null),
      createElement: mkT,
      createElementNS: (_ns, t) => mkT(t),
      addEventListener: () => {},
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    onConfigChange() {
      throwCalls += 1;
      throw new Error('storage failure');
    },
  });
  tById.get('yt-hyperopt-fb-btn').dispatch('contextmenu');
  const tPop = tById.get('yt-hyperopt-fb-popover');
  tPop.children[1].children[1].value = '30';
  tPop.children[1].children[1].dispatch('input');
  assert.throws(() => tWinListeners.get('keydown')({ key: 'Escape' }), /storage failure/);
  assert.equal(tById.get('yt-hyperopt-fb-popover'), undefined);
  await wait(200);
  assert.equal(throwCalls, 1);
});

test('extension bridge.js, popup.js, and background.js work under Chromium chrome.* namespace with sendResponse', async () => {
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'extension/bridge.js'), 'utf8');
  const bgSrc = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');

  let onMessageCb = null;
  const saved = [];
  const winListeners = new Map();
  let bridgeStored = { configVersion: 10, enabled: true, sponsorBlock: false };
  const bridgeCtx = {
    setTimeout,
    clearTimeout,
    document: {
      documentElement: {
        getAttribute: (k) => (k === 'data-ytho-ready' ? '1' : null),
      },
    },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    addEventListener: (t, fn) => winListeners.set(t, fn),
    removeEventListener: (t) => winListeners.delete(t),
    dispatchEvent: (ev) => {
      if (ev.type === 'yt-hyperopt:cmd') {
        const req = JSON.parse(ev.detail);
        winListeners.get('yt-hyperopt:res')({
          detail: JSON.stringify({ id: req.id, result: { stats: { domNodes: 42 }, config: { configVersion: 10, enabled: true } } }),
        });
      }
    },
    chrome: {
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { ...bridgeStored } }),
          set: async (obj) => {
            bridgeStored = { ...obj.ytHyperOptConfig };
            saved.push(obj);
          },
        },
      },
      runtime: {
        onMessage: { addListener: (cb) => { onMessageCb = cb; } },
      },
    },
  };
  bridgeCtx.window = bridgeCtx;
  bridgeCtx.globalThis = bridgeCtx;
  vm.runInNewContext(bridgeSrc, bridgeCtx);

  let responded = null;
  const keepOpen = onMessageCb({ type: 'UPDATE_CONFIG', payload: { enabled: true } }, {}, (res) => {
    responded = res;
  });
  assert.equal(keepOpen, true);
  await wait(15);
  assert.equal(responded.stats.domNodes, 42);
  // MV3 bridge relays UPDATE_CONFIG without redundant storage double-write
  assert.equal(saved.length, 0);

  // In-page yt-hyperopt:config-updated merges partial into chrome.storage.local
  winListeners.get('yt-hyperopt:config-updated')({
    detail: JSON.stringify({
      partial: { flashbangBrightness: 42 },
      full: { configVersion: 10, enabled: true, flashbangBrightness: 42 },
    }),
  });
  await wait(15);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].ytHyperOptConfig.flashbangBrightness, 42);
  assert.equal(saved[0].ytHyperOptConfig.sponsorBlock, false);

  // background.js service worker under chrome.* creates alarm ONLY when enabled && autoDiscardBackgroundTabs
  let alarmsCreated = 0;
  let alarmsCleared = 0;
  let alarmCb = null;
  const discarded = [];
  const bgCtxOff = {
    chrome: {
      alarms: {
        get: async () => null,
        create: () => { alarmsCreated += 1; },
        clear: async () => { alarmsCleared += 1; return true; },
        onAlarm: { addListener: () => {} },
      },
      runtime: {
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { configVersion: 10, enabled: true, autoDiscardBackgroundTabs: false } }),
        },
      },
    },
  };
  bgCtxOff.globalThis = bgCtxOff;
  vm.runInNewContext(bgSrc, bgCtxOff);
  await wait(15);
  assert.equal(alarmsCreated, 0);
  assert.equal(alarmsCleared, 1);

  alarmsCreated = 0;
  alarmsCleared = 0;
  const bgCtx = {
    chrome: {
      alarms: {
        get: async () => null,
        create: () => { alarmsCreated += 1; },
        clear: async () => { alarmsCleared += 1; return true; },
        onAlarm: { addListener: (cb) => { alarmCb = cb; } },
      },
      runtime: {
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { configVersion: 10, enabled: true, autoDiscardBackgroundTabs: true, autoDiscardMinutes: 10 } }),
        },
      },
      tabs: {
        query: async () => [
          { id: 9, active: false, audible: false, pinned: false, discarded: false, lastAccessed: Date.now() - 20 * 60_000 },
        ],
        discard: async (id) => { discarded.push(id); },
      },
    },
  };
  bgCtx.globalThis = bgCtx;
  vm.runInNewContext(bgSrc, bgCtx);
  await wait(15);
  assert.equal(alarmsCreated, 1);
  await alarmCb({ name: 'yt-hyperopt-discard-check' });
  assert.deepEqual(discarded, [9]);
});
