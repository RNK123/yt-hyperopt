import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import {
  extractCurrentVideoId,
  getApiEndpoint,
  hasApiEndpoint,
  onSharedEvent,
  parseTimeParamSeconds,
} from '../src/core/dom-helpers.js';
import {
  extractBrowseTarget,
  extractGooglevideoOrigin,
  extractGooglevideoOrigins,
  extractWatchTarget,
} from '../src/core/watch-turbo.js';
import { getCachePolicy, getInvalidationGroup } from '../src/core/page-load-accelerator.js';
import { sanitizeConfig } from '../src/core/config.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('ytcfg-patcher single-pass bitmask patchSerializedPlayerFlags handles bare, duplicate, trailing, and unchanged flags', () => {
  const overrides = {
    web_fast_seek: true,
    html5_live_ultra: false,
    UPPER_FLAG: 42,
    bare_empty: '',
  };

  // Unchanged fast-path returns identical string reference
  const already = 'a=1&web_fast_seek=true&html5_live_ultra=false&UPPER_FLAG=42&bare_empty';
  const r0 = patchSerializedPlayerFlags(already, overrides);
  assert.equal(r0.changed, 0);
  assert.equal(r0.text, already);

  // Bare flag replaced, valued flag updated, duplicate bare/valued handled cleanly, trailing & respected
  const raw = 'foo=1&web_fast_seek&html5_live_ultra=true&web_fast_seek=false&bare_empty&';
  const r1 = patchSerializedPlayerFlags(raw, overrides);
  assert.equal(r1.changed, 3);
  assert.ok(r1.text.includes('html5_live_ultra=false'));
  assert.ok(r1.text.includes('web_fast_seek=true'));
  assert.ok(r1.text.includes('UPPER_FLAG=42'));
  assert.equal(r1.text.includes('&&'), false);

  // Bare-only flag upgraded when no later valued occurrence exists
  const r2 = patchSerializedPlayerFlags('other=1&web_fast_seek', { web_fast_seek: true });
  assert.equal(r2.changed, 1);
  assert.equal(r2.text, 'other=1&web_fast_seek=true');

  // Map and Array override sources work identically
  const rMap = patchSerializedPlayerFlags('a=1', new Map([['a', 2], ['b', true]]));
  assert.equal(rMap.changed, 2);
  assert.equal(rMap.text, 'a=2&b=true');
  const rArr = patchSerializedPlayerFlags('a=1', [['a', 2], ['b', true]]);
  assert.equal(rArr.changed, 2);
  assert.equal(rArr.text, 'a=2&b=true');
});

test('dom-helpers fast URL/time parsers and onSharedEvent multiplexing work accurately', () => {
  assert.equal(getApiEndpoint('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false'), 'get_watch');
  assert.equal(getApiEndpoint('/youtubei/v1/reel/reel_item_watch#frag'), 'reel/reel_item_watch');
  assert.equal(getApiEndpoint('//www.youtube.com/youtubei/v1/browse?key=1'), 'browse');
  assert.equal(getApiEndpoint('https://www.youtube.com/prefix/youtubei/v1/browse'), null);
  assert.equal(getApiEndpoint('https://www.youtube.com/watch?next=/youtubei/v1/browse'), null);

  assert.equal(hasApiEndpoint('/youtubei/v1/browse?k=1', 'browse'), true);
  assert.equal(hasApiEndpoint('/youtubei/v1/browse/edit_playlist', 'browse'), false);

  assert.equal(extractCurrentVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s'), 'dQw4w9WgXcQ');
  assert.equal(extractCurrentVideoId('/watch?list=PL123&v=abcDEF12345#top', 'https://www.youtube.com'), 'abcDEF12345');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/shorts/sH0rTs12345?feature=share'), 'sH0rTs12345');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/live/LiVeId12345'), 'LiVeId12345');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/watch?v=abc%3123'), 'abc123');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/feed/subscriptions'), null);

  assert.equal(parseTimeParamSeconds('90'), 90);
  assert.equal(parseTimeParamSeconds('90s'), 90);
  assert.equal(parseTimeParamSeconds('2m30s'), 150);
  assert.equal(parseTimeParamSeconds('1h2m3s'), 3723);
  assert.equal(parseTimeParamSeconds('0'), null);
  assert.equal(parseTimeParamSeconds('10s5m'), null);
  assert.equal(parseTimeParamSeconds('abc'), null);

  // onSharedEvent multiplexes onto 1 native addEventListener, isolates throws, removes on last dispose
  let nativeAdds = 0;
  let nativeRemoves = 0;
  const listeners = new Map();
  const target = {
    addEventListener(type, fn) {
      nativeAdds += 1;
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) {
        nativeRemoves += 1;
        listeners.delete(type);
      }
    },
  };
  const calls = [];
  const d1 = onSharedEvent(target, 'keydown', () => {
    calls.push('a');
    throw new Error('boom');
  }, { capture: true, passive: true });
  const d2 = onSharedEvent(target, 'keydown', () => {
    calls.push('b');
  }, { capture: true, passive: true });
  assert.equal(nativeAdds, 1);
  listeners.get('keydown')({ key: 'ArrowRight' });
  assert.deepEqual(calls, ['a', 'b']);

  d1();
  d1(); // idempotent
  assert.equal(nativeRemoves, 0);
  d2();
  assert.equal(nativeRemoves, 1);
});

test('watch-turbo fast googlevideo origin scanner and zero-URL target extractors handle all formats', () => {
  const mixed =
    'prefix "https://rr3---sn-4g5e6nze.googlevideo.com/videoplayback?a=1" ' +
    '"https:\\/\\/RR5---sn-4g5ednsd.googlevideo.com\\/videoplayback?b=2" ' +
    '"https:\\u002F\\u002Frr3---sn-4g5e6nze.googlevideo.com\\u002Fdup" ' +
    '"https://rr9---sn-abc.googlevideo.com/third"';
  assert.equal(extractGooglevideoOrigin(mixed), 'https://rr3---sn-4g5e6nze.googlevideo.com');
  assert.deepEqual(extractGooglevideoOrigins(mixed, 2), [
    'https://rr3---sn-4g5e6nze.googlevideo.com',
    'https://rr5---sn-4g5ednsd.googlevideo.com',
  ]);
  assert.deepEqual(
    extractGooglevideoOrigins('"https://RR5---sn-4g5ednsd.GOOGLEVIDEO.COM/videoplayback"', 2),
    ['https://rr5---sn-4g5ednsd.googlevideo.com']
  );
  assert.equal(extractGooglevideoOrigin('no media urls here'), null);

  assert.deepEqual(extractWatchTarget('/watch?list=PL99&index=4&t=1h2m3s&v=dQw4w9WgXcQ'), {
    videoId: 'dQw4w9WgXcQ',
    playlistId: 'PL99',
    playlistIndex: 4,
    startTimeSecs: 3723,
  });
  assert.equal(extractWatchTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&lc=Ugz123'), null);
  assert.equal(extractWatchTarget('https://evil.example/watch?v=dQw4w9WgXcQ'), null);

  assert.deepEqual(extractBrowseTarget('/feed/subscriptions'), { browseId: 'FEsubscriptions' });
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/channel/UC12345_abc/'), { browseId: 'UC12345_abc' });
  assert.equal(extractBrowseTarget('https://evil.example/feed/subscriptions'), null);
});

test('page-load-accelerator zero-alloc getCachePolicy and getInvalidationGroup reject query/subpath spoofs', () => {
  assert.equal(getCachePolicy('https://www.youtube.com/youtubei/v1/guide?prettyPrint=false')?.key, 'guide');
  assert.equal(getCachePolicy('/youtubei/v1/account/account_menu#x')?.key, 'account_menu');
  assert.equal(getCachePolicy('/youtubei/v1/notification/get_unseen_count')?.key, 'unseen_count');
  assert.equal(getCachePolicy('/youtubei/v1/guide/extra'), null);
  assert.equal(getCachePolicy('/watch?x=/youtubei/v1/guide'), null);

  assert.equal(getInvalidationGroup('/youtubei/v1/subscription/subscribe?k=1'), 'guide');
  assert.equal(getInvalidationGroup('/youtubei/v1/playlist/create'), 'guide');
  assert.equal(getInvalidationGroup('/youtubei/v1/browse/edit_playlist'), 'guide');
  assert.equal(getInvalidationGroup('/youtubei/v1/account/set_setting'), 'account');
  assert.equal(getInvalidationGroup('/youtubei/v1/notification/modify_channel_preference'), 'notif');
  assert.equal(getInvalidationGroup('/youtubei/v1/notification/opt_out'), 'notif');
  assert.equal(getInvalidationGroup('/watch?ref=/youtubei/v1/subscription/subscribe'), null);
});

test('config sanitizeConfig fast-path matches full validation for sparse and malformed inputs', () => {
  const s1 = sanitizeConfig({ flashbangBrightness: 999, sponsorBlockCategories: ['sponsor', 'invalid', 'sponsor'] });
  assert.equal(s1.flashbangBrightness, 95);
  assert.deepEqual(s1.sponsorBlockCategories, ['sponsor']);
  assert.equal(s1.enabled, true);

  const s2 = sanitizeConfig({ codecPolicy: 'unknown', backgroundIntervalFloorMs: 100 });
  assert.equal(s2.codecPolicy, 'auto');
  assert.equal(s2.backgroundIntervalFloorMs, 250);
});

test('built dist Firefox and Chromium scripts execute cleanly in VM with stripped fallbacks and lean listeners', async () => {
  for (const target of ['dist/firefox-extension', 'dist/chromium-extension']) {
    const dir = path.join(ROOT, target);
    const configShared = fs.readFileSync(path.join(dir, 'config-shared.js'), 'utf8');
    const bgJs = fs.readFileSync(path.join(dir, 'background.js'), 'utf8');
    const popupJs = fs.readFileSync(path.join(dir, 'popup.js'), 'utf8');
    const bridgeJs = fs.readFileSync(path.join(dir, 'bridge.js'), 'utf8');
    const liveChatJs = fs.readFileSync(path.join(dir, 'live-chat.js'), 'utf8');
    const coreJs = fs.readFileSync(path.join(dir, 'core.js'), 'utf8');

    // Stripped fallbacks verified
    assert.equal(bgJs.includes('function createFallbackConfigApi'), false);
    assert.equal(popupJs.includes('const FALLBACK_DEFAULT_CONFIG'), false);

    // 1. background.js + config-shared.js
    const msgListeners = [];
    const bgSb = {
      console, Promise, Set, Map, URL, URLSearchParams, Object, Array, Number, String, Boolean, Math, Date, JSON, RegExp, Error, TextEncoder, Uint8Array,
      crypto: globalThis.crypto,
      fetch: async () => ({ ok: true, status: 200, json: async () => [] }),
      setTimeout, clearTimeout,
      browser: {
        storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
        runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: (fn) => msgListeners.push(fn) } },
        declarativeNetRequest: { updateEnabledRulesets: async () => {} },
        tabs: { query: async () => [], sendMessage: async () => null },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      },
    };
    bgSb.globalThis = bgSb;
    bgSb.self = bgSb;
    const bgCtx = vm.createContext(bgSb);
    vm.runInContext(configShared, bgCtx);
    vm.runInContext(bgJs, bgCtx);
    assert.equal(msgListeners.length, 1);

    // 2. popup.js + config-shared.js (verify bindSlider does NOT duplicate visibilitychange!)
    let popupVisCount = 0;
    const mkEl = () => ({
      checked: false, value: '', textContent: '', disabled: false, hidden: false, style: {}, dataset: {},
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
      addEventListener() {}, appendChild(c) { return c; }, replaceChildren() {}, querySelectorAll: () => [], querySelector: () => null,
    });
    const byId = new Map();
    const popSb = {
      console, Promise, Map, Set, Math, Date, Number, String, Boolean, Object, Array, JSON, URL,
      setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
      addEventListener() {}, removeEventListener() {},
      document: {
        hidden: false, body: mkEl(), documentElement: mkEl(),
        getElementById: (id) => { if (!byId.has(id)) byId.set(id, mkEl()); return byId.get(id); },
        querySelectorAll: () => [], querySelector: () => mkEl(), createElement: () => mkEl(),
        createDocumentFragment: () => ({ appendChild() {} }),
        addEventListener: (t) => { if (t === 'visibilitychange') popupVisCount += 1; },
      },
      browser: {
        storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
        runtime: { sendMessage: async () => ({}), getManifest: () => ({ version: '9.9.1' }) },
        tabs: { query: async () => [{ id: 1, url: 'https://www.youtube.com/' }], sendMessage: async () => null },
      },
    };
    popSb.window = popSb;
    popSb.globalThis = popSb;
    const popCtx = vm.createContext(popSb);
    vm.runInContext(configShared, popCtx);
    vm.runInContext(popupJs, popCtx);
    assert.equal(popupVisCount, 1, `${target}/popup.js must register exactly 1 visibilitychange listener`);

    // 3. bridge.js
    const bridgeEv = new Set();
    const brSb = {
      console, Promise, Map, JSON, setTimeout, clearTimeout,
      CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
      document: { documentElement: { getAttribute: () => '1' } },
      addEventListener: (t) => bridgeEv.add(t), removeEventListener() {}, dispatchEvent() {},
      browser: {
        storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
        runtime: { onMessage: { addListener: () => {} }, sendMessage: async () => ({ ok: true, segments: [] }) },
      },
    };
    brSb.window = brSb;
    brSb.globalThis = brSb;
    vm.runInContext(bridgeJs, vm.createContext(brSb));
    assert.ok(bridgeEv.has('yt-hyperopt:res') && bridgeEv.has('yt-hyperopt:sb-req'));

    // 4. live-chat.js
    const chatAttrs = new Map();
    const lcSb = {
      console, Promise, Map, Set, Math, Date, Number, Object, Array,
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
      MutationObserver: class { observe() {} disconnect() {} },
      document: {
        readyState: 'complete',
        documentElement: { setAttribute: (k, v) => chatAttrs.set(k, v), removeAttribute: (k) => chatAttrs.delete(k) },
        querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      },
      location: { href: 'https://www.youtube.com/live_chat?v=abc' },
      localStorage: { getItem: () => null },
      addEventListener() {}, removeEventListener() {},
      browser: { storage: { local: { get: async () => ({}) }, onChanged: { addListener: () => {} } } },
    };
    lcSb.window = lcSb;
    lcSb.globalThis = lcSb;
    vm.runInContext(liveChatJs, vm.createContext(lcSb));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(chatAttrs.get('data-ytho-contain'), '1');

    // 5. core.js boot listener budget + live fetch/JSON check
    let docL = 0;
    let winL = 0;
    let nativeFetchHits = 0;
    const coreSb = {
      document: {
        readyState: 'loading', hidden: false,
        head: { appendChild() {}, children: [] },
        documentElement: { appendChild() {}, setAttribute() {}, removeAttribute() {}, style: { setProperty() {}, removeProperty() {} } },
        body: { appendChild() {} },
        createElement: () => ({ id: '', textContent: '', style: {}, parentNode: null, setAttribute() {}, addEventListener() {} }),
        querySelectorAll: () => [], querySelector: () => null, getElementById: () => null, getElementsByTagName: () => [],
        addEventListener: () => { docL += 1; }, removeEventListener() {},
      },
      location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '', hostname: 'www.youtube.com' },
      navigator: { onLine: true, connection: {} },
      history: { pushState() {}, replaceState() {} },
      setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
      requestAnimationFrame: () => 1, cancelAnimationFrame() {},
      fetch: async () => { nativeFetchHits += 1; return new Response('{}', { status: 200 }); },
      Response: globalThis.Response, Request: globalThis.Request, Headers: globalThis.Headers,
      URL, URLSearchParams, TextEncoder, TextDecoder,
      MutationObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      PerformanceObserver: class { observe() {} disconnect() {} },
      Event: class { constructor(t) { this.type = t; } },
      CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => { winL += 1; }, removeEventListener() {}, dispatchEvent() {},
      JSON: { parse: JSON.parse, stringify: JSON.stringify },
      console: { log() {}, warn() {}, error() {} },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, length: 0, key: () => null },
    };
    coreSb.window = coreSb;
    coreSb.self = coreSb;
    coreSb.globalThis = coreSb;
    const coreCtx = vm.createContext(coreSb);
    vm.runInContext(coreJs, coreCtx);
    assert.ok(docL <= 18, `Expected <= 18 document_start doc listeners, got ${docL}`);
    assert.ok(winL <= 12, `Expected <= 12 document_start win listeners, got ${winL}`);

    // Verify silenced telemetry vs passthrough fetch on minified core.js
    const silRes = await coreSb.fetch('https://www.youtube.com/youtubei/v1/log_event', { method: 'POST', body: '{}' });
    assert.equal(silRes.status, 200);
    assert.equal(nativeFetchHits, 0);
    const passRes = await coreSb.fetch('https://rr3---sn-abc.googlevideo.com/videoplayback?id=1');
    assert.equal(passRes.status, 200);
    assert.equal(nativeFetchHits, 1);
  }
});
