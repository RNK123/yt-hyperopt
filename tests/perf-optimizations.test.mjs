import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { attachFullscreenListeners, hookWindowObjectProp } from '../src/core/dom-helpers.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { classifyTelemetryUrl, installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installMemoryReclaimer, isOffloadableImage } from '../src/core/memory-reclaimer.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { trimInitialDataObject, restoreStagedGrid, trimGetWatchTail } from '../src/core/payload-trimmer.js';
import { readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BG_SRC = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
const LIVE_CHAT_SRC = fs.readFileSync(path.join(ROOT, 'extension/live-chat.js'), 'utf8');
const POPUP_SRC = readPopupSource(ROOT);
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
const TELEMETRY_SRC = fs.readFileSync(path.join(ROOT, 'src/core/telemetry-silencer.js'), 'utf8');
const CONFIG_SHARED_PATH = path.join(ROOT, 'dist/firefox-extension/config-shared.js');

const flushMicrotasks = async (turns = 5) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

function makeFakeResponse(bodyText, { status = 200, statusText = 'OK', contentType = 'application/json', onClone } = {}) {
  const bytes = new TextEncoder().encode(bodyText);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: {
      get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null),
    },
    text: async () => bodyText,
    json: async () => JSON.parse(bodyText),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    clone() {
      if (typeof onClone === 'function') onClone();
      return makeFakeResponse(bodyText, { status, statusText, contentType, onClone });
    },
  };
}

// 1. watch-turbo.js: historyCache bytes + bodyText round-trip & /next cache-miss avoids res.clone()
test('watch-turbo: historyCache bytes & bodyText round-trip return non-empty cached JSON', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    location: {
      href: 'https://www.youtube.com/feed/subscriptions',
      origin: 'https://www.youtube.com',
      pathname: '/feed/subscriptions',
      search: '',
    },
    Response: globalThis.Response,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    ytcfg: {
      get: (k) =>
        ({
          INNERTUBE_API_KEY: 'test_key',
          INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261207' } },
          LOGGED_IN: false,
        })[k],
    },
  };
  const doc = {
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild: () => {} },
    documentElement: { appendChild: () => {} },
    createElement: () => ({}),
  };

  let fetchCalls = 0;
  const bytesBody = JSON.stringify({ contents: { page: 'bytes-roundtrip' } });
  const textBody = JSON.stringify({ contents: { page: 'bodytext-roundtrip' } });

  const nativeFetch = async (_input, init) => {
    fetchCalls += 1;
    const req = JSON.parse(init.body);
    if (req.browseId === 'FEsubscriptions') {
      return makeFakeResponse(bytesBody);
    }
    return makeFakeResponse(textBody);
  };

  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    warpBrowsePrefetch: true,
    warpImagePrewarm: false,
    warpCommentsPrefetch: false,
  };
  const stats = createStats();
  const natives = {
    fetch: nativeFetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  const turbo = installWatchTurbo({ win, doc, config, stats, natives });

  // A) Bytes path: cache-miss /youtubei/v1/browse records Uint8Array bytes in historyCache
  const browseUrl = 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false';
  const subInit = { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions' }) };
  const res1 = await turbo.handleFetch(browseUrl, subInit, browseUrl, nativeFetch, win, [browseUrl, subInit]);
  assert.equal(await res1.text(), bytesBody);
  assert.equal(fetchCalls, 1);
  await flushMicrotasks(6);

  // Trigger popstate to open historyCache lookup window
  for (const fn of winListeners.get('popstate') || []) fn();

  const res2 = await turbo.handleFetch(browseUrl, subInit, browseUrl, nativeFetch, win, [browseUrl, subInit]);
  assert.equal(fetchCalls, 1, 'popstate hit should be served from historyCache without network fetch');
  const cachedBytesJson = await res2.text();
  assert.ok(cachedBytesJson.length > 0, 'historyCache bytes response must be non-empty');
  assert.deepEqual(JSON.parse(cachedBytesJson), { contents: { page: 'bytes-roundtrip' } });

  // B) bodyText path: browse hover prefetch populates browseCache -> hit records bodyText in historyCache
  const pointerOverHandlers = docListeners.get('pointerover') || [];
  const fakeAnchor = {
    href: 'https://www.youtube.com/feed/history',
    closest: (sel) => (sel === 'a[href]' ? fakeAnchor : null),
  };
  for (const fn of pointerOverHandlers) fn({ target: fakeAnchor });
  // Wait past hover intent delay if any, or verify if prefetch fired; if hover uses timer, trigger via pointerdown
  const pointerDownHandlers = docListeners.get('pointerdown') || [];
  for (const fn of pointerDownHandlers) fn({ button: 0, target: fakeAnchor });
  await flushMicrotasks(8);

  const histInit = { method: 'POST', body: JSON.stringify({ browseId: 'FEhistory' }) };
  const callsBeforeHit = fetchCalls;
  const hitRes = await turbo.handleFetch(browseUrl, histInit, browseUrl, nativeFetch, win, [browseUrl, histInit]);
  assert.deepEqual(JSON.parse(await hitRes.text()), { contents: { page: 'bodytext-roundtrip' } });
  assert.equal(fetchCalls, callsBeforeHit, 'FEhistory should be served from browseCache');
  await flushMicrotasks(4);

  // Now popstate again -> should hit historyCache via bodyText path (makeJsonResponse)
  for (const fn of winListeners.get('popstate') || []) fn();
  const histRes = await turbo.handleFetch(browseUrl, histInit, browseUrl, nativeFetch, win, [browseUrl, histInit]);
  assert.equal(fetchCalls, callsBeforeHit, 'popstate hit should be served from historyCache bodyText');
  const cachedTextJson = await histRes.text();
  assert.ok(cachedTextJson.length > 0);
  assert.deepEqual(JSON.parse(cachedTextJson), { contents: { page: 'bodytext-roundtrip' } });
});

test('watch-turbo: /next cache-miss avoids res.clone() when !needComments && !warpImagePrewarm', async () => {
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=dQw4w9WgXcQ',
    },
    Response: globalThis.Response,
    Image: class FakeImage {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  let cloneCount = 0;
  const nativeFetch = async () =>
    makeFakeResponse(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
      onClone: () => {
        cloneCount += 1;
      },
    });

  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    trimWatchPayload: false,
    warpCommentsPrefetch: false,
    warpImagePrewarm: false,
  };
  const stats = createStats();
  const natives = {
    fetch: nativeFetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  const turbo = installWatchTurbo({ win, doc, config, stats, natives });

  const nextUrl = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const nextInit = { method: 'POST', body: JSON.stringify({ videoId: 'dQw4w9WgXcQ' }) };
  await turbo.handleFetch(nextUrl, nextInit, nextUrl, nativeFetch, win, [nextUrl, nextInit]);
  await flushMicrotasks(4);
  assert.equal(cloneCount, 0, 'res.clone() must not be called when neither comments prefetch nor image prewarm is needed');

  // When warpImagePrewarm is enabled, res.clone() IS called
  config.warpImagePrewarm = true;
  await turbo.handleFetch(nextUrl, nextInit, nextUrl, nativeFetch, win, [nextUrl, nextInit]);
  await flushMicrotasks(4);
  assert.equal(cloneCount, 1, 'res.clone() should be called when warpImagePrewarm is enabled');
});

// 2. net-pipeline.js: silenced /youtubei/v1/log_event still calls onCapture to capture authorization
test('net-pipeline: silenced /youtubei/v1/log_event still calls onCapture for authorization', async () => {
  let nativeFetchCalls = 0;
  const captured = [];
  const win = {
    Response: globalThis.Response,
    location: { href: 'https://www.youtube.com/' },
  };
  const natives = {
    fetch: async () => {
      nativeFetchCalls += 1;
      return makeFakeResponse('{}');
    },
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, silenceTelemetry: true };
  const stats = createStats();
  const telemetry = installTelemetrySilencer({ win, config, stats, useUnifiedFetch: true });

  installNetPipeline(
    { win, natives },
    {
      telemetry,
      watchTurbo: {
        captureFromFetch: (input, init) => {
          captured.push({ input, init });
        },
      },
    }
  );

  const authInit = {
    method: 'POST',
    headers: { authorization: 'SAPISIDHASH 1700000000_deadbeef' },
    body: '{}',
  };
  const res = await win.fetch('https://www.youtube.com/youtubei/v1/log_event?alt=json', authInit);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{}');
  assert.equal(nativeFetchCalls, 0);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].init.headers.authorization, 'SAPISIDHASH 1700000000_deadbeef');

  // Non-youtubei silenced URL should NOT call onCapture
  const res2 = await win.fetch('https://www.youtube.com/api/stats/qoe?event=streamingstats');
  assert.equal(res2.status, 204);
  assert.equal(captured.length, 1);
});

// 3. telemetry-silencer.js: TELEMETRY_HINT_RE ignores bare 204 in query params while silencing *_204 & preserving /generate_204
test('telemetry-silencer: TELEMETRY_HINT_RE ignores bare 204 in query params, silences *_204, preserves /generate_204 offline', async () => {
  // Extract TELEMETRY_HINT_RE directly to verify regex does not match bare 204
  const reMatch = TELEMETRY_SRC.match(/const TELEMETRY_HINT_RE\s*=\s*(\/[^;]+\/);/);
  assert.ok(reMatch, 'TELEMETRY_HINT_RE must be defined');
  const hintRe = vm.runInNewContext(reMatch[1]);

  assert.equal(hintRe.test('https://rr1---sn-abc.googlevideo.com/videoplayback?range=120400&cver=2.20261204'), false);
  assert.equal(hintRe.test('https://www.youtube.com/watch?v=abc&range=120400&cver=2.20261204'), false);
  assert.equal(hintRe.test('https://www.youtube.com/pagead/gen_204?id=x'), true);
  assert.equal(hintRe.test('https://www.youtube.com/csi_204?s=youtube'), true);
  assert.equal(hintRe.test('https://www.youtube.com/error_204?t=jserror'), true);
  assert.equal(hintRe.test('https://www.youtube.com/generate_204'), true);

  assert.equal(classifyTelemetryUrl('https://www.youtube.com/watch?v=abc&range=120400&cver=2.20261204'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/gen_204?id=x'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/csi_204?s=youtube'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/error_204?t=jserror'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/error_204?alt=json'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/generate_204'), 'empty204');

  // Offline connectivity probe /generate_204 must be preserved when navigator.onLine === false
  const win = {
    location: { href: 'https://www.youtube.com/' },
    navigator: { onLine: false },
    Response: globalThis.Response,
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, silenceTelemetry: true };
  const stats = createStats();
  const silencer = installTelemetrySilencer({ win, config, stats, useUnifiedFetch: true });
  assert.equal(silencer.handleFetch('https://www.youtube.com/generate_204'), null);
  assert.ok(silencer.handleFetch('https://www.youtube.com/csi_204?s=youtube') !== null);
});

// 4. player-shield.js: Uint8Array memoization skips TextDecoder.decode(); DocumentFragment without iframes skips querySelectorAll('iframe')
test('player-shield: Uint8Array memoization skips TextDecoder.decode() and iframe-free DocumentFragment skips querySelectorAll', () => {
  let decodeCalls = 0;
  class MockTextEncoder {
    encode(str) {
      return new TextEncoder().encode(str);
    }
  }
  class MockTextDecoder {
    decode(bytes) {
      decodeCalls += 1;
      return new TextDecoder().decode(bytes);
    }
  }

  function FakeNode() {}
  FakeNode.prototype.appendChild = function appendChild(node) {
    return node;
  };
  FakeNode.prototype.insertBefore = function insertBefore(node) {
    return node;
  };

  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    TextEncoder: MockTextEncoder,
    TextDecoder: MockTextDecoder,
    Node: FakeNode,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, antiAdblockShield: true };
  const stats = createStats();
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

  const shield = installPlayerShield({ win, doc, config, stats, natives });

  // A) Uint8Array memoization: TextEncoder.prototype.encode patches and memoizes the emitted Uint8Array
  const payload = JSON.stringify({
    videoId: 'dQw4w9WgXcQ',
    context: { client: { clientName: 'WEB', clientVersion: '2.20261207' } },
    playbackContext: { contentPlaybackContext: {} },
  });
  const encodedU8 = new win.TextEncoder().encode(payload);
  assert.ok(encodedU8 instanceof Uint8Array);

  // Passing the memoized Uint8Array to handleOutboundFetch must skip TextDecoder.decode()
  const url = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
  shield.handleOutboundFetch(url, { method: 'POST', body: encodedU8 }, url);
  assert.equal(decodeCalls, 0, 'Exact memoized Uint8Array ref must skip TextDecoder.decode()');

  // Passing a new view over the same buffer/offset/length must also skip TextDecoder.decode()
  const sameSliceView = new Uint8Array(encodedU8.buffer, encodedU8.byteOffset, encodedU8.byteLength);
  shield.handleOutboundFetch(url, { method: 'POST', body: sameSliceView }, url);
  assert.equal(decodeCalls, 0, 'Same buffer/offset/length Uint8Array view must skip TextDecoder.decode()');

  // B) DocumentFragment without iframes skips querySelectorAll('iframe')
  const parent = new FakeNode();
  let qsaCalls = 0;

  const emptyFrag = {
    nodeType: 11,
    firstElementChild: null,
    lastElementChild: null,
    querySelectorAll: () => {
      qsaCalls += 1;
      return [];
    },
  };
  parent.appendChild(emptyFrag);
  assert.equal(qsaCalls, 0, 'Empty DocumentFragment must skip querySelectorAll("iframe")');

  const leafEl = { tagName: 'DIV', firstElementChild: null };
  const singleLeafFrag = {
    nodeType: 11,
    firstElementChild: leafEl,
    lastElementChild: leafEl,
    querySelectorAll: () => {
      qsaCalls += 1;
      return [];
    },
  };
  parent.appendChild(singleLeafFrag);
  assert.equal(qsaCalls, 0, 'Single-leaf non-iframe DocumentFragment must skip querySelectorAll("iframe")');
});

// 5. page-load-accelerator.js + player-shield.js: one-shot ytInitialPlayerResponse accessor & trimmed apiCache
test('page-load-accelerator + player-shield: one-shot ytInitialPlayerResponse triggers preconnect + ad strip and self-destructs', () => {
  const injectedLinks = [];
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=testVideo01',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=testVideo01',
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    Response: globalThis.Response,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    head: {
      appendChild: (el) => injectedLinks.push(el),
    },
    documentElement: {
      appendChild: (el) => injectedLinks.push(el),
    },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), remove: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    cdnPreconnect: true,
    antiAdblockShield: true,
    apiResponseCache: true,
  };
  const stats = createStats();
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

  installPageLoadAccelerator({ win, doc, config, stats, natives }, () => null);
  installPlayerShield({ win, doc, config, stats, natives });

  const descBefore = Object.getOwnPropertyDescriptor(win, 'ytInitialPlayerResponse');
  assert.equal(typeof descBefore?.set, 'function');
  assert.equal(descBefore.set.__ythoCallbacks.length, 2, 'Both modules must chain onto __ythoCallbacks');

  const initialResp = {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'testVideo01' },
    adPlacements: [{ adPlacementRenderer: {} }],
    playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
    streamingData: {
      adaptiveFormats: [
        { url: 'https://rr4---sn-fast.googlevideo.com/videoplayback?id=1' },
      ],
    },
  };
  win.ytInitialPlayerResponse = initialResp;

  // Early preconnect triggered for googlevideo origin
  const mediaLink = injectedLinks.find((l) => l.rel === 'preconnect' && l.href === 'https://rr4---sn-fast.googlevideo.com');
  assert.ok(mediaLink, 'ytInitialPlayerResponse setter must trigger early googlevideo preconnect');

  // SSR ad stripping triggered by player-shield
  assert.equal(Boolean(win.ytInitialPlayerResponse.adPlacements?.length), false);
  assert.equal(Boolean(win.ytInitialPlayerResponse.playerAds?.length), false);

  // Accessor self-destructed to a plain writable/configurable data property
  const descAfter = Object.getOwnPropertyDescriptor(win, 'ytInitialPlayerResponse');
  assert.equal('value' in descAfter, true);
  assert.equal(descAfter.writable, true);
  assert.equal(descAfter.configurable, true);
  assert.equal(descAfter.set, undefined);
  assert.equal(descAfter.get, undefined);
});

test('page-load-accelerator: apiCache serves trimmed guide without re-parsing on hit and invalidates when cleanMenus toggles', async () => {
  const win = {
    location: {
      href: 'https://www.youtube.com/',
      origin: 'https://www.youtube.com',
      pathname: '/',
    },
    Response: globalThis.Response,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    head: { appendChild: () => {} },
    documentElement: { appendChild: () => {}, style: { setProperty: () => {} } },
    createElement: () => ({ remove: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    cdnPreconnect: false,
    apiResponseCache: true,
    cleanMenus: true,
  };
  const stats = createStats();
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

  const rawGuideObj = {
    items: [
      {
        guideSectionRenderer: {
          items: [
            {
              guideEntryRenderer: {
                navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } },
              },
            },
            {
              guideEntryRenderer: {
                icon: { iconType: 'FLAG' },
                navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: '/reporthistory' } } },
              },
            },
          ],
        },
      },
    ],
  };
  const rawGuideText = JSON.stringify(rawGuideObj);

  let fetchCalls = 0;
  const nativeFetch = async () => {
    fetchCalls += 1;
    return makeFakeResponse(rawGuideText);
  };

  const pageLoad = installPageLoadAccelerator({ win, doc, config, stats, natives }, () => null);
  const guideUrl = 'https://www.youtube.com/youtubei/v1/guide?prettyPrint=false';
  const init = { method: 'POST', body: '{}' };

  // 1. Cache miss: trims and caches trimmed bodyText
  const r1 = await pageLoad.handleFetch(guideUrl, init, guideUrl, nativeFetch, win, [guideUrl, init]);
  const body1 = await r1.text();
  assert.equal(fetchCalls, 1);
  assert.equal(body1.includes('/reporthistory'), false, 'First response must be trimmed');

  // 2. Cache hit: serves cached trimmed bodyText WITHOUT calling JSON.parse
  const origParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return origParse(...args);
  };
  let body2;
  try {
    const r2 = await pageLoad.handleFetch(guideUrl, init, guideUrl, nativeFetch, win, [guideUrl, init]);
    body2 = await r2.text();
  } finally {
    JSON.parse = origParse;
  }
  assert.equal(fetchCalls, 1, 'Second request must hit apiCache');
  assert.equal(parseCalls, 0, 'Cache hit must serve pre-trimmed bodyText without re-parsing JSON');
  assert.equal(body2, body1);

  // 3. Toggling cleanMenus invalidates guide cache -> next fetch misses and returns untrimmed payload
  config.cleanMenus = false;
  pageLoad.updateConfig(new Set(['cleanMenus']));
  const r3 = await pageLoad.handleFetch(guideUrl, init, guideUrl, nativeFetch, win, [guideUrl, init]);
  const body3 = await r3.text();
  assert.equal(fetchCalls, 2, 'Toggling cleanMenus must invalidate cached guide');
  assert.equal(body3.includes('/reporthistory'), true, 'Untrimmed payload must be returned when cleanMenus is false');
});

// 6. memory-reclaimer.js: isOffloadableImage never reads .width/.height when naturalWidth === 0; pruneLiveChat skips scrollHeight under cap
test('memory-reclaimer: isOffloadableImage avoids layout-forcing .width/.height when naturalWidth === 0', () => {
  let widthReads = 0;
  let heightReads = 0;
  const img = {
    tagName: 'IMG',
    naturalWidth: 0,
    naturalHeight: 0,
    closest: () => null,
    getAttribute: (k) => (k === 'src' ? 'https://i.ytimg.com/vi/abc/hqdefault.jpg' : null),
    get width() {
      widthReads += 1;
      return 320;
    },
    get height() {
      heightReads += 1;
      return 180;
    },
  };

  assert.equal(isOffloadableImage(img), true);
  assert.equal(widthReads, 0, 'Must never read layout-forcing img.width');
  assert.equal(heightReads, 0, 'Must never read layout-forcing img.height');

  // Attribute fallback: small <=24x24 icon rejected via getAttribute without reading .width/.height
  const smallIcon = {
    tagName: 'IMG',
    naturalWidth: 0,
    naturalHeight: 0,
    closest: () => null,
    getAttribute: (k) => ({ src: 'https://i.ytimg.com/icon.png', width: '16', height: '16' })[k] ?? null,
    get width() {
      widthReads += 1;
      return 16;
    },
    get height() {
      heightReads += 1;
      return 16;
    },
  };
  assert.equal(isOffloadableImage(smallIcon), false);
  assert.equal(widthReads, 0);
  assert.equal(heightReads, 0);
});

test('memory-reclaimer: pruneLiveChat skips reading scroller.scrollHeight when under cap', () => {
  let scrollHeightReads = 0;
  const itemsContainer = {
    isConnected: true,
    children: new Array(40).fill({ remove: () => {} }),
  };
  const scroller = {
    isConnected: true,
    scrollTop: 0,
    clientHeight: 400,
    get scrollHeight() {
      scrollHeightReads += 1;
      return 1000;
    },
  };
  const win = {
    location: { pathname: '/live_chat', href: 'https://www.youtube.com/live_chat?v=abc' },
    addEventListener: () => {},
  };
  const doc = {
    documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
    addEventListener: () => {},
    querySelector: (sel) => {
      if (sel.includes('#items')) return itemsContainer;
      if (sel.includes('#item-scroller')) return scroller;
      return null;
    },
    querySelectorAll: () => [],
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, pruneLiveChat: true, maxLiveChatMessages: 120, offloadOffscreenImages: false };
  const stats = createStats();
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
  };

  const reclaimer = installMemoryReclaimer({ win, doc, config, stats, natives });
  reclaimer.purgeNow();

  assert.equal(scrollHeightReads, 0, 'scrollHeight must not be read when children.length <= maxLiveChatMessages');
  assert.equal(stats.liveChatPruned, 0);
});

// 7. dom-helpers.js: attachFullscreenListeners deduplicates listeners on same doc and cleans up on last dispose
test('dom-helpers: attachFullscreenListeners deduplicates listeners per doc and removes on last dispose', () => {
  const added = [];
  const removed = [];
  const handlers = new Map();
  const doc = {
    addEventListener: (type, fn, opts) => {
      added.push(type);
      handlers.set(type, fn);
    },
    removeEventListener: (type, fn, opts) => {
      removed.push(type);
      if (handlers.get(type) === fn) handlers.delete(type);
    },
  };

  const cfg = { enabled: true };
  let c1 = 0;
  let c2 = 0;
  let c3 = 0;

  const d1 = attachFullscreenListeners(doc, cfg, () => { c1 += 1; }, () => {});
  const d2 = attachFullscreenListeners(doc, cfg, () => { c2 += 1; }, () => {});
  const d3 = attachFullscreenListeners(doc, cfg, () => { c3 += 1; }, () => {});

  assert.equal(added.length, 6, 'Multiple subscribers on the same doc must share one set of 6 listeners');

  // Fire fullscreenchange -> all 3 subscribers notified
  handlers.get('fullscreenchange')();
  assert.equal(c1, 1);
  assert.equal(c2, 1);
  assert.equal(c3, 1);

  // Disposing first two leaves listeners attached
  d1();
  d2();
  assert.equal(removed.length, 0);
  handlers.get('fullscreenchange')();
  assert.equal(c1, 1);
  assert.equal(c2, 1);
  assert.equal(c3, 2);

  // Disposing last subscriber removes all 6 listeners (idempotent on repeat call)
  d3();
  d3();
  assert.equal(removed.length, 6);
});

// 8. media-optimizer.js: prewarmActiveMediaOrigin throttles performance.getEntriesByType('resource') within 5s
test('media-optimizer: prewarmActiveMediaOrigin throttles performance.getEntriesByType within 5s and resets on nav', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  let perfCalls = 0;
  const preconnectedOrigins = [];

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc' },
    performance: {
      getEntriesByType: (type) => {
        if (type === 'resource') perfCalls += 1;
        return [{ name: 'https://rr2---sn-demo.googlevideo.com/videoplayback?id=1' }];
      },
    },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const config = { ...DEFAULT_CONFIG, enabled: true };
  const stats = createStats();
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
  };

  installMediaOptimizer({
    win,
    doc,
    config,
    stats,
    natives,
    onPreconnectOrigin: (origin) => preconnectedOrigins.push(origin),
  });

  const scrubEvent = { target: { className: 'ytp-progress-bar', closest: (sel) => (sel.includes('ytp-progress-bar') ? {} : null) } };
  const pointerOverHandlers = docListeners.get('pointerover') || [];
  assert.ok(pointerOverHandlers.length > 0);

  // First hover triggers scan
  for (const fn of pointerOverHandlers) fn(scrubEvent);
  assert.equal(perfCalls, 1);
  assert.deepEqual(preconnectedOrigins, ['https://rr2---sn-demo.googlevideo.com']);

  // Second immediate hover within 5s must be throttled
  for (const fn of pointerOverHandlers) fn(scrubEvent);
  assert.equal(perfCalls, 1, 'Second scan within 5s must be throttled');

  // yt-navigate-finish resets cooldown
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  for (const fn of pointerOverHandlers) fn(scrubEvent);
  assert.equal(perfCalls, 2, 'Cooldown must reset after yt-navigate-finish');
});

// 9. extension/background.js: tab events early-return when !autoDiscardEnabled; SB fetch resolves before L2 session.set settles
test('extension/background.js: tab events early-return when !autoDiscardEnabled and SB fetch resolves before L2 set', async () => {
  let sessionGetCount = 0;
  let sessionSetCount = 0;
  let releasePendingSessionSet = null;
  let deferNextSessionSet = false;

  const listeners = {
    onMessage: [],
    onTabActivated: [],
    onTabUpdated: [],
    onTabRemoved: [],
    onStorageChanged: [],
  };

  const localStore = {
    ytHyperOptConfig: { ...DEFAULT_CONFIG, enabled: true, autoDiscardBackgroundTabs: false },
  };
  const sessionStore = {};

  const browserApi = {
    storage: {
      local: {
        get: async (k) => (k in localStore ? { [k]: structuredClone(localStore[k]) } : {}),
        set: async (obj) => Object.assign(localStore, structuredClone(obj)),
      },
      session: {
        get: async (k) => {
          sessionGetCount += 1;
          return k in sessionStore ? { [k]: structuredClone(sessionStore[k]) } : {};
        },
        set: (obj) => {
          sessionSetCount += 1;
          if (deferNextSessionSet) {
            deferNextSessionSet = false;
            return new Promise((resolve) => {
              releasePendingSessionSet = () => {
                Object.assign(sessionStore, structuredClone(obj));
                resolve();
              };
            });
          }
          Object.assign(sessionStore, structuredClone(obj));
          return Promise.resolve();
        },
      },
      onChanged: { addListener: (fn) => listeners.onStorageChanged.push(fn) },
    },
    alarms: {
      get: async () => null,
      create: () => {},
      clear: async () => {},
      onAlarm: { addListener: () => {} },
    },
    declarativeNetRequest: { updateEnabledRulesets: async () => {} },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    commands: { onCommand: { addListener: () => {} } },
    runtime: {
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
    },
    tabs: {
      query: async () => [],
      discard: async () => {},
      sendMessage: async () => ({ ok: true }),
      onActivated: { addListener: (fn) => listeners.onTabActivated.push(fn) },
      onUpdated: { addListener: (fn) => listeners.onTabUpdated.push(fn) },
      onRemoved: { addListener: (fn) => listeners.onTabRemoved.push(fn) },
    },
  };

  const ctxObj = {
    URL,
    TextEncoder,
    crypto: webcrypto,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        {
          videoID: 'dQw4w9WgXcQ',
          segments: [{ category: 'sponsor', actionType: 'skip', segment: [10, 30] }],
        },
      ],
    }),
    browser: browserApi,
    console,
    importScripts: (file) => {
      if (file === 'config-shared.js' && fs.existsSync(CONFIG_SHARED_PATH)) {
        vm.runInContext(fs.readFileSync(CONFIG_SHARED_PATH, 'utf8'), vmCtx);
      }
    },
  };
  ctxObj.globalThis = ctxObj;
  const vmCtx = vm.createContext(ctxObj);
  vm.runInContext(BG_SRC, vmCtx);
  await flushMicrotasks(6);

  // A) Tab events early-return with zero storage.session activity when !autoDiscardEnabled
  sessionGetCount = 0;
  sessionSetCount = 0;
  for (const fn of listeners.onTabActivated) fn({ tabId: 42, windowId: 1 });
  for (const fn of listeners.onTabUpdated) {
    fn(42, { status: 'complete', audible: true }, { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  }
  for (const fn of listeners.onTabRemoved) fn(42);
  await flushMicrotasks(6);

  assert.equal(sessionGetCount, 0, 'storage.session.get must not be called when !autoDiscardEnabled');
  assert.equal(sessionSetCount, 0, 'storage.session.set must not be called when !autoDiscardEnabled');

  // B) SB fetch resolves BEFORE L2 storage.session.set settles
  deferNextSessionSet = true;
  let l2SetSettled = false;
  const sbPromise = new Promise((resolve) => {
    for (const fn of listeners.onMessage) {
      fn({ type: 'SB_FETCH_SEGMENTS', videoId: 'dQw4w9WgXcQ', categories: ['sponsor'] }, {}, resolve);
    }
  });

  const sbRes = await sbPromise;
  assert.equal(sbRes.ok, true);
  assert.equal(sbRes.segments.length, 1);
  assert.equal(l2SetSettled, false, 'SB response must resolve before L2 session.set settles');

  // Let background writeSbL2 advance to the deferred storage.session.set call
  await flushMicrotasks(4);
  assert.equal(typeof releasePendingSessionSet, 'function', 'Deferred L2 session.set should be in-flight in the background');

  // Clean up pending promise
  releasePendingSessionSet();
  l2SetSettled = true;
  await flushMicrotasks(4);
});

// 10. extension/live-chat.js: syncs data-ytho-contain/notrans/noblur and skips scrollHeight under cap
test('extension/live-chat.js: syncs data-ytho-* attributes and skips scrollHeight when under cap', async () => {
  const attrs = new Map();
  let scrollHeightReads = 0;
  const storageListeners = [];
  const docListeners = new Map();

  const itemsContainer = {
    isConnected: true,
    children: new Array(30).fill({ remove: () => {} }),
  };
  const scroller = {
    isConnected: true,
    scrollTop: 0,
    clientHeight: 400,
    get scrollHeight() {
      scrollHeightReads += 1;
      return 1200;
    },
  };

  const sandbox = {
    document: {
      hidden: false,
      documentElement: {
        setAttribute: (k, v) => attrs.set(k, v),
        removeAttribute: (k) => attrs.delete(k),
      },
      querySelector: (sel) => {
        if (sel.includes('#items')) return itemsContainer;
        if (sel.includes('#item-scroller')) return scroller;
        return null;
      },
      addEventListener: (t, fn) => {
        if (!docListeners.has(t)) docListeners.set(t, []);
        docListeners.get(t).push(fn);
      },
    },
    window: {
      addEventListener: () => {},
    },
    browser: {
      storage: {
        local: {
          get: async () => ({
            ytHyperOptConfig: {
              enabled: true,
              pruneLiveChat: true,
              maxLiveChatMessages: 120,
              cssContainment: true,
              disableHeavyTransitions: true,
              reduceBlurFilters: true,
            },
          }),
        },
        onChanged: {
          addListener: (fn) => storageListeners.push(fn),
        },
      },
    },
    MutationObserver: class MockMO {
      observe() {}
      disconnect() {}
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(LIVE_CHAT_SRC, sandbox);
  await flushMicrotasks(6);

  assert.equal(attrs.get('data-ytho-contain'), '1');
  assert.equal(attrs.get('data-ytho-notrans'), '1');
  assert.equal(attrs.get('data-ytho-noblur'), '1');
  assert.equal(scrollHeightReads, 0, 'scrollHeight must not be read when children.length <= maxMessages');

  // Toggle cssContainment off via storage.onChanged
  for (const fn of storageListeners) {
    fn(
      {
        ytHyperOptConfig: {
          newValue: {
            enabled: true,
            pruneLiveChat: true,
            maxLiveChatMessages: 120,
            cssContainment: false,
            disableHeavyTransitions: true,
            reduceBlurFilters: true,
          },
        },
      },
      'local'
    );
  }
  assert.equal(attrs.has('data-ytho-contain'), false);
  assert.equal(attrs.get('data-ytho-notrans'), '1');
  assert.equal(attrs.get('data-ytho-noblur'), '1');

  // Disable extension -> all 3 attributes removed
  for (const fn of storageListeners) {
    fn({ ytHyperOptConfig: { newValue: { enabled: false } } }, 'local');
  }
  assert.equal(attrs.has('data-ytho-contain'), false);
  assert.equal(attrs.has('data-ytho-notrans'), false);
  assert.equal(attrs.has('data-ytho-noblur'), false);
});

// 11. extension/content.css: zero * universal selectors, live-chat containment, new content-visibility: auto selectors
test('extension/content.css: zero universal * selectors, live-chat containment & new content-visibility selectors present', () => {
  const withoutComments = CONTENT_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  // Extract selector portions (everything outside { ... })
  const selectorsText = withoutComments.replace(/\{[^}]*\}/g, '\n');
  assert.equal(selectorsText.includes('*'), false, 'content.css must have zero * universal selectors');

  // Live-chat message containment
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] yt-live-chat-text-message-renderer'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] yt-live-chat-paid-message-renderer'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] yt-live-chat-membership-item-renderer'));

  // New content-visibility: auto selectors
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-transcript-segment-renderer:nth-child(n+25)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-macro-markers-list-item-renderer:nth-child(n+15)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-backstage-post-thread-renderer:nth-child(n+4)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-reel-item-renderer:nth-child(n+7)'));
});

// 12. player-shield.js: same-realm Function.prototype.call SABR probe does not recurse & caches checked snapshots
test('player-shield: same-realm SABR probe does not recurse on hasOwnProperty and caches checked snapshot objects', () => {
  const origCall = Function.prototype.call;
  const timers = [];
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=dQw4w9WgXcQ',
    },
    Function: globalThis.Function,
    Reflect: globalThis.Reflect,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    readyState: 'loading',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const natives = {
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    setInterval: () => 1,
    clearInterval: () => {},
  };

  try {
    installPlayerShield({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, playerShield: true },
      stats: createStats(),
      natives,
      useUnifiedFetch: true,
    });
    win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };

    assert.notEqual(Function.prototype.call, origCall, 'SABR cold probe should arm Function.prototype.call on /watch');

    let dfsReads = 0;
    const snapshot = {
      nested: {
        get probeChild() {
          dfsReads += 1;
          return { ok: true };
        },
      },
    };
    const sabrThisArg = { requestNumber: 1, snapshot };

    // Must not recurse infinitely when Object.prototype.hasOwnProperty.call is invoked on same-realm Function.prototype.call
    assert.equal(Object.prototype.hasOwnProperty.call(sabrThisArg, 'requestNumber'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(sabrThisArg, 'backoffTimeMs'), false);

    // Repeated SABR .call() with same snapshot object must cache it in WeakSet (zero repeated DFS)
    const dummy = function () {
      return this.requestNumber;
    };
    for (let i = 0; i < 200; i += 1) {
      assert.equal(dummy.call(sabrThisArg), 1);
    }
    assert.equal(dfsReads, 1, `Expected snapshot DFS to run at most once, got ${dfsReads}`);
  } finally {
    Function.prototype.call = origCall;
  }
});

// 13. payload-trimmer.js: trimInitialDataObject strips ads/promos, preserves real videos & continuation, restoreStagedGrid restores cleanly
test('payload-trimmer: trimInitialDataObject strips ad/promo renderers, preserves videos & continuation, and restoreStagedGrid restores stashed items', () => {
  const realVideos = Array.from({ length: 20 }, (_, i) => ({
    richItemRenderer: { content: { videoRenderer: { videoId: `vid_${String(i).padStart(2, '0')}` } } },
  }));
  const continuation = { continuationItemRenderer: { trigger: 'CONTINUATION_TRIGGER_ON_ITEM_SHOWN' } };
  const initialData = {
    playerAds: [{ ad: 1 }],
    adSlots: [{ slot: 1 }],
    adPlacements: [{ placement: 1 }],
    pageVisualEffects: [{ cinematicContainerRenderer: {} }, { keepEffect: true }],
    overlay: { mealbarPromoRenderer: { title: 'promo' } },
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  masthead: { bannerPromoRenderer: { id: 'masthead-promo' } },
                  contents: [
                    { richItemRenderer: { content: { adSlotRenderer: { id: 'ad1' } } } },
                    ...realVideos.slice(0, 5),
                    { richItemRenderer: { content: { promotedSparklesWebRenderer: { id: 'ad2' } } } },
                    { richSectionRenderer: { content: { statementBannerRenderer: { id: 'banner' } } } },
                    ...realVideos.slice(5, 14),
                    { displayAdRenderer: { id: 'ad3' } },
                    ...realVideos.slice(14),
                    continuation,
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, disableAmbientMode: true };
  const res = trimInitialDataObject(initialData, config, { stageGrid: true });

  assert.ok(res.trimmedItems >= 9, `Expected >= 9 trimmed ad/promo/cinematic items, got ${res.trimmedItems}`);
  assert.equal(initialData.playerAds, undefined);
  assert.equal(initialData.adSlots, undefined);
  assert.equal(initialData.adPlacements, undefined);
  assert.equal(initialData.overlay, undefined);
  assert.equal(initialData.pageVisualEffects.length, 1);

  const grid = initialData.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer;
  assert.equal(grid.masthead, undefined);
  // Staged: 8 initial real videos + 1 trailing continuation = 9 items; 12 stashed
  assert.equal(grid.contents.length, 9);
  assert.equal(grid.contents[8], continuation);
  assert.ok(res.stashedGrid);
  assert.equal(res.stashedGrid.items.length, 12);

  // Restore via Polymer grid.splice('data.contents', ...)
  let spliceCalled = 0;
  const mockGridEl = {
    data: grid,
    splice(prop, idx, delCount, ...items) {
      spliceCalled += 1;
      assert.equal(prop, 'data.contents');
      this.data.contents.splice(idx, delCount, ...items);
    },
  };
  const mockDoc = {
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? [mockGridEl] : []),
  };

  assert.equal(restoreStagedGrid(res.stashedGrid, mockDoc), true);
  assert.equal(spliceCalled, 1);
  assert.equal(grid.contents.length, 21, 'All 20 real videos + 1 continuation must be present after restore');
  assert.equal(grid.contents[20], continuation, 'continuationItemRenderer must remain at the end');
  const restoredIds = grid.contents
    .slice(0, 20)
    .map((it) => it.richItemRenderer.content.videoRenderer.videoId);
  assert.deepEqual(
    restoredIds,
    realVideos.map((v) => v.richItemRenderer.content.videoRenderer.videoId)
  );

  // Idempotent on second call
  assert.equal(restoreStagedGrid(res.stashedGrid, mockDoc), false);
  assert.equal(spliceCalled, 1);
});

// 14. page-load-accelerator.js: warmPlayerAssets skips already-loaded base.js / www-player.css (zero duplicate fetch)
test('page-load-accelerator: warmPlayerAssets skips already-loaded base.js and www-player.css URLs', () => {
  const prefetched = [];
  const baseJsUrl = '/s/player/abcdef12/player_ias.vflset/en_US/base.js';
  const playerCssUrl = '/s/player/abcdef12/www-player.css';

  const makeEnv = ({ domNodes = [], perfResources = [] }) => {
    const links = [];
    const doc = {
      readyState: 'complete',
      head: {
        appendChild: (el) => {
          links.push(el);
          if (el.rel === 'prefetch') prefetched.push(el.href);
        },
      },
      createElement: () => ({ rel: '', as: '', href: '', setAttribute() {}, addEventListener() {} }),
      addEventListener() {},
      querySelectorAll: (sel) => (sel === 'script[src], link[href]' ? domNodes : []),
    };
    const win = {
      location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
      ytcfg: {
        get: (k) =>
          k === 'WEB_PLAYER_CONTEXT_CONFIGS'
            ? { WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH: { jsUrl: baseJsUrl, cssUrl: playerCssUrl } }
            : undefined,
      },
      performance: {
        getEntriesByType: (type) => (type === 'resource' ? perfResources : []),
      },
      addEventListener() {},
    };
    const natives = { setTimeout: () => 1, clearTimeout() {}, requestIdleCallback: null };
    const pla = installPageLoadAccelerator({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, cdnPreconnect: true },
      stats: createStats(),
      natives,
    });
    return { pla, links };
  };

  // Case A: Already present in DOM (<script src> and <link href>) -> zero prefetch links injected
  const envDom = makeEnv({
    domNodes: [
      { getAttribute: (a) => (a === 'src' ? `https://www.youtube.com${baseJsUrl}` : null) },
      { getAttribute: (a) => (a === 'href' ? `https://www.youtube.com${playerCssUrl}` : null) },
    ],
  });
  envDom.pla.warmPlayerAssets();
  assert.equal(
    envDom.links.filter((l) => l.rel === 'prefetch').length,
    0,
    'Must not inject prefetch when base.js & www-player.css are already in DOM'
  );

  // Case B: Already present in performance.getEntriesByType('resource') -> zero prefetch links injected
  const envPerf = makeEnv({
    perfResources: [
      { name: `https://www.youtube.com${baseJsUrl}?v=1` },
      { name: `https://www.youtube.com${playerCssUrl}?v=1` },
    ],
  });
  envPerf.pla.warmPlayerAssets();
  assert.equal(
    envPerf.links.filter((l) => l.rel === 'prefetch').length,
    0,
    'Must not inject prefetch when base.js & www-player.css are already in PerformanceResourceTiming'
  );

  // Case C: Neither loaded -> injects exactly 2 prefetch links once (deduplicated on repeat call)
  const envFresh = makeEnv({});
  envFresh.pla.warmPlayerAssets();
  envFresh.pla.warmPlayerAssets();
  const freshPrefetches = envFresh.links.filter((l) => l.rel === 'prefetch').map((l) => l.href);
  assert.deepEqual(freshPrefetches, [baseJsUrl, playerCssUrl]);
});

// 15. watch-turbo.js: forward SPA click hits fresh historyCache with SWR revalidation & FEhistory invalidates on /watch nav
test('watch-turbo: forward SPA click hits historyCache with low-priority SWR revalidation and FEhistory invalidates on /watch nav', async () => {
  const winListeners = new Map();
  const win = {
    location: {
      href: 'https://www.youtube.com/feed/subscriptions',
      origin: 'https://www.youtube.com',
      pathname: '/feed/subscriptions',
      search: '',
    },
    Response: globalThis.Response,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    ytcfg: {
      get: (k) =>
        ({
          INNERTUBE_API_KEY: 'test_key',
          INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261207' } },
          LOGGED_IN: false,
        })[k],
    },
  };
  const doc = {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild: () => {} },
    documentElement: { appendChild: () => {} },
    createElement: () => ({}),
  };

  let subVersion = 0;
  let histVersion = 0;
  const fetchLog = [];
  const nativeFetch = async (_input, init) => {
    const body = JSON.parse(init.body);
    fetchLog.push({ browseId: body.browseId, priority: init.priority });
    if (body.browseId === 'FEsubscriptions') {
      subVersion += 1;
      return makeFakeResponse(JSON.stringify({ contents: { page: 'subs', v: subVersion } }));
    }
    if (body.browseId === 'FEhistory') {
      histVersion += 1;
      return makeFakeResponse(JSON.stringify({ contents: { page: 'history', v: histVersion } }));
    }
    return makeFakeResponse(JSON.stringify({ ok: true }));
  };

  const turbo = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, warpBrowsePrefetch: true, warpImagePrewarm: false, warpCommentsPrefetch: false },
    stats: createStats(),
    natives: { fetch: nativeFetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  const browseUrl = 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false';
  const subInit = { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions' }) };
  const histInit = { method: 'POST', body: JSON.stringify({ browseId: 'FEhistory' }) };

  // Seed historyCache for FEsubscriptions & FEhistory
  const s1 = await turbo.handleFetch(browseUrl, subInit, browseUrl, nativeFetch, win, [browseUrl, subInit]);
  assert.deepEqual(await s1.json(), { contents: { page: 'subs', v: 1 } });
  const h1 = await turbo.handleFetch(browseUrl, histInit, browseUrl, nativeFetch, win, [browseUrl, histInit]);
  assert.deepEqual(await h1.json(), { contents: { page: 'history', v: 1 } });
  await flushMicrotasks(6);
  assert.equal(fetchLog.length, 2);

  // Forward SPA click (NO popstate): FEsubscriptions hits historyCache immediately (v:1) AND triggers priority:'low' SWR revalidation (v:2)
  const s2 = await turbo.handleFetch(browseUrl, subInit, browseUrl, nativeFetch, win, [browseUrl, subInit]);
  assert.deepEqual(await s2.json(), { contents: { page: 'subs', v: 1 } });
  await flushMicrotasks(6);
  assert.equal(fetchLog.length, 3, 'Forward SPA hit must trigger background SWR revalidation');
  assert.equal(fetchLog[2].browseId, 'FEsubscriptions');
  assert.equal(fetchLog[2].priority, 'low');

  // Next forward click receives the SWR-updated v:2 from historyCache
  const s3 = await turbo.handleFetch(browseUrl, subInit, browseUrl, nativeFetch, win, [browseUrl, subInit]);
  assert.deepEqual(await s3.json(), { contents: { page: 'subs', v: 2 } });
  await flushMicrotasks(6);

  // Navigate to /watch -> must invalidate FEhistory in historyCache while keeping FEsubscriptions
  win.location.pathname = '/watch';
  win.location.href = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  win.location.search = '?v=dQw4w9WgXcQ';
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();

  // FEhistory must miss cache and fetch fresh v:2
  const callsBeforeHist = fetchLog.length;
  const h2 = await turbo.handleFetch(browseUrl, histInit, browseUrl, nativeFetch, win, [browseUrl, histInit]);
  assert.deepEqual(await h2.json(), { contents: { page: 'history', v: 2 } });
  assert.equal(fetchLog.length, callsBeforeHist + 1, 'FEhistory must be invalidated after /watch navigation');
  assert.equal(fetchLog[fetchLog.length - 1].priority, undefined, 'Invalidated FEhistory must do a normal live fetch');
});

// 16. telemetry-silencer.js: XMLHttpRequest.prototype.setRequestHeader forwards authorization on /youtubei/v1/ XHRs to ctx.onXhrHeader
test('telemetry-silencer: XHR setRequestHeader forwards authorization on /youtubei/v1/ XHRs to ctx.onXhrHeader', () => {
  const capturedHeaders = [];
  const nativeHeaders = [];
  class FakeXHR {
    open(_method, _url) {}
    setRequestHeader(name, value) {
      nativeHeaders.push({ name, value });
    }
    send() {}
    abort() {}
  }
  const win = {
    location: { href: 'https://www.youtube.com/' },
    XMLHttpRequest: FakeXHR,
  };
  installTelemetrySilencer({
    win,
    config: { ...DEFAULT_CONFIG, enabled: true, silenceTelemetry: true },
    stats: createStats(),
    useUnifiedFetch: true,
    onXhrHeader: (name, value, urlStr) => {
      capturedHeaders.push({ name, value, urlStr });
    },
  });

  // 1. /youtubei/v1/ XHR forwards safe auth headers (lowercased & trimmed), ignores unsafe headers
  const xhr1 = new win.XMLHttpRequest();
  xhr1.open('POST', 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false');
  xhr1.setRequestHeader('Authorization', '  SAPISIDHASH 1700000000_abcdef  ');
  xhr1.setRequestHeader('X-Goog-AuthUser', '0');
  xhr1.setRequestHeader('Content-Type', 'application/json');
  xhr1.setRequestHeader('X-Custom-Header', 'secret');

  assert.equal(capturedHeaders.length, 2);
  assert.deepEqual(capturedHeaders[0], {
    name: 'authorization',
    value: 'SAPISIDHASH 1700000000_abcdef',
    urlStr: 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false',
  });
  assert.deepEqual(capturedHeaders[1], {
    name: 'x-goog-authuser',
    value: '0',
    urlStr: 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false',
  });
  assert.equal(nativeHeaders.length, 4, 'Native setRequestHeader must still receive all headers');

  // 2. Non-/youtubei/v1/ XHR must NOT forward headers to ctx.onXhrHeader
  const xhr2 = new win.XMLHttpRequest();
  xhr2.open('GET', 'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1');
  xhr2.setRequestHeader('Authorization', 'SAPISIDHASH should_not_capture');
  assert.equal(capturedHeaders.length, 2);
});

// 17. payload-trimmer.js: trimGetWatchTail trims ads/panels/sidebar on chunk 2 (watchNextResponse) while preserving continuation and leaving chunk 1 untouched
test('payload-trimmer: trimGetWatchTail trims watchNextResponse chunk 2, preserves continuation, and leaves chunk 1 untouched', () => {
  const chunk1Obj = {
    playerResponse: {
      videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Test Video' },
      adPlacements: [{ id: 'chunk1-untouched' }],
    },
  };
  const continuation = {
    continuationItemRenderer: {
      continuationEndpoint: { continuationCommand: { token: 'sidebar-next-token' } },
    },
  };
  const sidebarVideos = Array.from({ length: 16 }, (_, i) => ({
    compactVideoRenderer: { videoId: `vid_${String(i).padStart(7, '0')}` },
  }));
  const watchNextResponse = {
    playerAds: [{ id: 'wn-ad1' }],
    adSlots: [{ id: 'wn-ad2' }],
    pageVisualEffects: [{ cinematicContainerRenderer: { id: 'cin' } }],
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-shopping_panel' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-structured-description' } },
    ],
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                itemSectionRenderer: {
                  sectionIdentifier: 'comment-item-section',
                  contents: [
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: { continuationCommand: { token: 'comments-tok-123' } },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: [
              { adSlotRenderer: { id: 'sidebar-ad' } },
              ...sidebarVideos,
              continuation,
            ],
          },
        },
      },
    },
  };

  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    trimWatchPayload: true,
    disableAmbientMode: true,
    maxInitialSidebarItems: 8,
  };

  // Case A: Standard chunk-2 tail (chunk 1 passed through untouched as raw prefix)
  const chunk1Json = JSON.stringify(chunk1Obj);
  const tailText = `${JSON.stringify({ watchNextResponse })}]`;
  const res = trimGetWatchTail(tailText, config);
  assert.ok(res.trimmedItems >= 12, `Expected >= 12 trimmed items, got ${res.trimmedItems}`);
  assert.equal(res.commentsToken, 'comments-tok-123');

  const reassembled = JSON.parse(`[${chunk1Json},${res.text}`);
  assert.deepEqual(reassembled[0], chunk1Obj, 'Chunk 1 (playerResponse) must remain untouched');
  const wn = reassembled[1].watchNextResponse;
  assert.equal(wn.playerAds, undefined);
  assert.equal(wn.adSlots, undefined);
  assert.equal(wn.pageVisualEffects, undefined);
  assert.equal(wn.engagementPanels.length, 1);
  assert.equal(
    wn.engagementPanels[0].engagementPanelSectionListRenderer.panelIdentifier,
    'engagement-panel-structured-description'
  );
  const sidebar = wn.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(sidebar.length, 9, '8 sidebar videos + 1 continuationItemRenderer');
  assert.deepEqual(sidebar[8], continuation, 'continuationItemRenderer must be preserved at end');

  // Case B: Tail containing both chunk 1 and chunk 2 still leaves chunk 1 untouched
  const combinedTail = `${chunk1Json},${JSON.stringify({ watchNextResponse })}]`;
  const resBoth = trimGetWatchTail(combinedTail, config);
  const parsedBoth = JSON.parse(`[${resBoth.text}`);
  assert.deepEqual(parsedBoth[0], chunk1Obj, 'Chunk 1 entry inside array must remain untouched');
  assert.equal(
    parsedBoth[1].watchNextResponse.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results.length,
    9
  );
});

// 18. dom-helpers.js: hookWindowObjectProp chains callbacks, self-destructs to plain data prop, and attachFullscreenListeners fast-rejects via combined pointer selector
test('dom-helpers: hookWindowObjectProp chains callbacks & self-destructs; attachFullscreenListeners fast-rejects pointerdown', () => {
  const win = {};
  const seen = [];
  hookWindowObjectProp(win, 'ytInitialPlayerResponse', (v) => seen.push(['a', v.id]));
  hookWindowObjectProp(win, 'ytInitialPlayerResponse', (v) => seen.push(['b', v.id]));

  const beforeDesc = Object.getOwnPropertyDescriptor(win, 'ytInitialPlayerResponse');
  assert.equal(typeof beforeDesc.set, 'function');
  assert.equal(beforeDesc.set.__ythoCallbacks.length, 2);

  const payload = { id: 'vid123' };
  win.ytInitialPlayerResponse = payload;
  assert.deepEqual(seen, [['a', 'vid123'], ['b', 'vid123']]);

  const afterDesc = Object.getOwnPropertyDescriptor(win, 'ytInitialPlayerResponse');
  assert.equal(afterDesc.get, undefined, 'Hook must self-destruct to a plain data property');
  assert.equal(afterDesc.set, undefined, 'Hook must self-destruct to a plain data property');
  assert.equal(afterDesc.writable, true);
  assert.equal(afterDesc.configurable, true);
  assert.equal(afterDesc.value, payload);

  // Subsequent assignment does not re-trigger one-shot callbacks
  win.ytInitialPlayerResponse = { id: 'vid456' };
  assert.equal(seen.length, 2);

  // attachFullscreenListeners combined pointer selector fast-reject
  const docListeners = new Map();
  const doc = {
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: (t) => docListeners.delete(t),
  };
  const cfg = { ...DEFAULT_CONFIG, enabled: true };
  let intents = 0;
  const dispose1 = attachFullscreenListeners(doc, cfg, () => {}, () => { intents += 1; });
  const dispose2 = attachFullscreenListeners(doc, cfg, () => {}, () => { intents += 1; }, { pointerSelector: '.extra-fs-btn' });

  const closestCalls = [];
  const missTarget = {
    closest(sel) {
      closestCalls.push(sel);
      return null;
    },
  };
  docListeners.get('pointerdown')({ target: missTarget });
  assert.equal(closestCalls.length, 1, 'Non-matching pointerdown should fast-reject in 1 combined closest() call');
  assert.ok(closestCalls[0].includes('.ytp-fullscreen-button'));
  assert.ok(closestCalls[0].includes('.extra-fs-btn'));
  assert.equal(intents, 0);

  dispose1();
  dispose2();
});

// 19. memory-reclaimer.js & media-optimizer.js: zero unconditional idle/background setInterval wakeups; media-optimizer starts/stops 15s timer on-demand
test('memory-reclaimer & media-optimizer: zero unconditional setInterval wakeups; media-optimizer timer is on-demand', () => {
  const intervalLog = [];
  let nextIntervalId = 1;
  const activeIntervals = new Set();
  const docListeners = new Map();
  const winListeners = new Map();

  const makeDoc = (playingVideo = null) => ({
    hidden: false,
    readyState: 'complete',
    documentElement: { setAttribute() {}, removeAttribute() {} },
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === 'video' && playingVideo ? [playingVideo] : []),
    getElementById: () => null,
  });

  const natives = {
    setInterval(fn, ms) {
      const id = nextIntervalId++;
      intervalLog.push({ id, ms });
      activeIntervals.add(id);
      return id;
    },
    clearInterval(id) {
      activeIntervals.delete(id);
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestIdleCallback: (cb) => 1,
    cancelIdleCallback: () => {},
  };

  // Memory reclaimer: zero setInterval calls at boot or idle
  const mrDoc = makeDoc();
  const mrWin = {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener() {},
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  installMemoryReclaimer({
    win: mrWin,
    doc: mrDoc,
    config: { ...DEFAULT_CONFIG, enabled: true },
    stats: createStats(),
    natives,
  });
  assert.equal(intervalLog.length, 0, 'memory-reclaimer must not register any unconditional setInterval');

  // Media optimizer: zero setInterval until addSourceBuffer, stops on pause/ended, restarts on playing
  const fakeSb = { updating: false, buffered: { length: 0 } };
  function FakeMediaSource() {
    this.readyState = 'open';
  }
  FakeMediaSource.prototype.addSourceBuffer = function () {
    return fakeSb;
  };
  const playingVideo = { paused: false, ended: false, readyState: 4, currentTime: 60, duration: 200, seeking: false };
  const moDoc = makeDoc(playingVideo);
  const moWin = {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch' },
    MediaSource: FakeMediaSource,
    WeakRef,
    addEventListener() {},
    removeEventListener() {},
  };
  installMediaOptimizer({
    win: moWin,
    doc: moDoc,
    config: { ...DEFAULT_CONFIG, enabled: true, trimMediaBuffer: true },
    stats: createStats(),
    natives,
  });
  assert.equal(activeIntervals.size, 0, 'media-optimizer must have 0 intervals before MSE addSourceBuffer');

  const ms = new moWin.MediaSource();
  ms.addSourceBuffer('video/mp4');
  assert.equal(activeIntervals.size, 1, 'media-optimizer starts 15s timer on addSourceBuffer');
  assert.equal(intervalLog[0].ms, 15000);

  // Pausing playback stops the timer
  playingVideo.paused = true;
  for (const fn of docListeners.get('pause') || []) fn();
  assert.equal(activeIntervals.size, 0, 'media-optimizer stops 15s timer when playback pauses');

  // Resuming playback restarts the timer on-demand
  playingVideo.paused = false;
  for (const fn of docListeners.get('playing') || []) fn();
  assert.equal(activeIntervals.size, 1, 'media-optimizer restarts 15s timer on playing');
});

// 20. sponsorblock.js: timeupdate detached when 0 segments, O(1) fast-path skips scans, detachVideo() called when !vid
test('sponsorblock: detaches timeupdate with 0 segments, O(1) fast-path skips scans, and detaches on non-watch nav', async () => {
  const videoListeners = new Map();
  let currentTimeReads = 0;
  let _currentTime = 5;
  const fakeVideo = {
    paused: false,
    duration: 300,
    playbackRate: 1,
    get currentTime() {
      currentTimeReads += 1;
      return _currentTime;
    },
    set currentTime(v) {
      _currentTime = v;
    },
    addEventListener(t, fn) {
      if (!videoListeners.has(t)) videoListeners.set(t, new Set());
      videoListeners.get(t).add(fn);
    },
    removeEventListener(t, fn) {
      videoListeners.get(t)?.delete(fn);
    },
  };

  const winListeners = new Map();
  let segResponse = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', pathname: '/watch', search: '?v=aaaaaaaaaaa' },
    crypto: webcrypto,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener() {},
    dispatchEvent() {},
  };
  const fireNavFinish = () => {
    for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  };
  const doc = {
    readyState: 'complete',
    querySelector: (sel) => (sel.includes('video') ? fakeVideo : null),
    querySelectorAll: () => [fakeVideo],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const natives = {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => (segResponse.length ? [{ videoID: win.location.search.slice(3), segments: segResponse }] : []),
    }),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  installSponsorBlock({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, sponsorBlock: true, sponsorBlockCategories: ['sponsor'] },
    stats: createStats(),
    natives,
  });

  // 1. 0 segments -> timeupdate must NOT be attached
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(videoListeners.get('timeupdate')?.size || 0, 0, 'timeupdate must not attach when activeSegments is empty');

  // 2. Video with segment [50, 60] -> timeupdate attaches, O(1) fast-path avoids scanning between checks
  segResponse = [{ UUID: 'seg-1', category: 'sponsor', actionType: 'skip', segment: [50, 60] }];
  win.location.href = 'https://www.youtube.com/watch?v=bbbbbbbbbbb';
  win.location.search = '?v=bbbbbbbbbbb';
  fireNavFinish();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(videoListeners.get('timeupdate')?.size, 1, 'timeupdate must attach when segments exist');

  const onTimeUpdate = [...videoListeners.get('timeupdate')][0];
  _currentTime = 10;
  onTimeUpdate(); // establishes lastCheckedTime=10, nextTriggerTime=47
  const readsBeforeFastPath = currentTimeReads;
  _currentTime = 20;
  onTimeUpdate(); // O(1) fast-path: reads currentTime once and returns immediately without scanning/scheduling
  assert.equal(currentTimeReads - readsBeforeFastPath, 1, 'O(1) fast-path must return after single currentTime read');

  // 3. Navigate to non-video page (!vid) -> detachVideo() removes all video listeners
  win.location.href = 'https://www.youtube.com/';
  win.location.pathname = '/';
  win.location.search = '';
  fireNavFinish();
  assert.equal(videoListeners.get('timeupdate')?.size || 0, 0, 'detachVideo must remove timeupdate when !vid');
  assert.equal(videoListeners.get('playing')?.size || 0, 0, 'detachVideo must remove playing when !vid');
});

// 21. watch-turbo.js & bootstrap.js: pruneExpiredCaches(true) clears historyCache/searchPrefetchCache/prewarmRefs; SYNC_STORED_CONFIG returns { ok: true } without getElementsByTagName('*')
test('watch-turbo & bootstrap: pruneExpiredCaches(true) clears caches; SYNC_STORED_CONFIG returns { ok: true } without DOM scan', async () => {
  // Part A: watch-turbo pruneExpiredCaches(true) clears historyCache, searchPrefetchCache, and prewarmRefs
  const winListeners = new Map();
  const docListeners = new Map();
  let fetchCount = 0;
  const origImages = [];
  const win = {
    location: { href: 'https://www.youtube.com/results?search_query=cats', origin: 'https://www.youtube.com', pathname: '/results', search: '?search_query=cats' },
    history: { state: null },
    ytcfg: {
      data_: {
        INNERTUBE_API_KEY: 'test-key',
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        SESSION_INDEX: '0',
      },
      get(k) { return this.data_[k]; },
    },
    Image: class {
      constructor() {
        origImages.push(this);
      }
      set src(v) { this._src = v; }
      get src() { return this._src; }
    },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  const doc = {
    hidden: false,
    readyState: 'complete',
    head: { appendChild() {} },
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const nativeFetch = async (input) => {
    fetchCount += 1;
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url.includes('/youtubei/v1/search')) {
      return makeFakeResponse(JSON.stringify({ contents: { twoColumnSearchResultsRenderer: {} } }));
    }
    return makeFakeResponse(JSON.stringify({ ok: true }));
  };
  const natives = { fetch: nativeFetch, setTimeout, clearTimeout };
  win.fetch = nativeFetch;
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, warpSearchPrefetch: true, warpHistoryCache: true },
    stats: createStats(),
    natives,
  };
  const wt = installWatchTurbo(ctx);

  // Prime auth headers and populate historyCache via live /browse fetch
  await win.fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'SAPISIDHASH 1_abc' },
    body: JSON.stringify({ browseId: 'FEwhat_to_watch' }),
  });
  await new Promise((r) => setTimeout(r, 15));

  // Trigger a search prefetch via Enter on search input
  const searchInput = {
    tagName: 'INPUT',
    name: 'search_query',
    value: 'hyperopt',
    closest: (sel) => (sel.includes('form') ? { querySelector: () => searchInput } : null),
  };
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Enter', target: searchInput, isTrusted: true, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  }
  await new Promise((r) => setTimeout(r, 15));
  const fetchesAfterPrefetch = fetchCount;
  assert.ok(fetchesAfterPrefetch >= 2, 'Live /browse + search prefetch should have fired');

  // Clear all caches via pruneExpiredCaches(true)
  wt.pruneExpiredCaches(true);

  // Subsequent /youtubei/v1/search fetch must miss searchPrefetchCache and hit network
  await win.fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'hyperopt' }),
  });
  assert.equal(fetchCount, fetchesAfterPrefetch + 1, 'pruneExpiredCaches(true) must clear searchPrefetchCache');

  // Subsequent popstate /browse fetch must miss historyCache and hit network
  for (const fn of winListeners.get('popstate') || []) fn({});
  await win.fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ browseId: 'FEwhat_to_watch' }),
  });
  assert.equal(fetchCount, fetchesAfterPrefetch + 2, 'pruneExpiredCaches(true) must clear historyCache');

  // Part B: bootstrap SYNC_STORED_CONFIG returns { ok: true } without calling getElementsByTagName('*')
  let starScanCalls = 0;
  const bootListeners = new Map();
  const dispatched = [];
  const bootWin = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    addEventListener(t, fn) { bootListeners.set(t, fn); },
    removeEventListener() {},
    dispatchEvent(ev) { dispatched.push(ev); },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    performance: { now: () => 0 },
  };
  const bootDoc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => null },
    head: { appendChild() {} },
    getElementsByTagName(tag) {
      if (tag === '*') starScanCalls += 1;
      return [];
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  bootWin.document = bootDoc;
  bootHyperOpt(bootWin);
  starScanCalls = 0;
  dispatched.length = 0;

  bootListeners.get('yt-hyperopt:cmd')({
    detail: JSON.stringify({ id: 'sync-1', type: 'SYNC_STORED_CONFIG', payload: { sponsorBlock: false } }),
  });
  const resEv = dispatched.find((e) => e.type === 'yt-hyperopt:res');
  assert.ok(resEv);
  assert.deepEqual(JSON.parse(resEv.detail), { id: 'sync-1', result: { ok: true } });
  assert.equal(starScanCalls, 0, 'SYNC_STORED_CONFIG must not trigger getElementsByTagName("*")');
});

// 22. background.js: skips no-op DNR/badge/alarm IPC on unrelated config changes & hydrates SB L2 once per SW lifetime
test('background.js: skips no-op IPC on unrelated config changes and hydrates SB L2 once per SW lifetime', async () => {
  let dnrCalls = 0;
  let badgeCalls = 0;
  let alarmCalls = 0;
  let sessionGetCalls = 0;
  let storageOnChangedCb = null;
  let onMessageCb = null;
  const localStore = {
    ytHyperOptConfig: { ...DEFAULT_CONFIG, enabled: true, silenceTelemetry: true, autoDiscardBackgroundTabs: true },
  };
  const sessionStore = {
    ytHyperOptSbCache: {
      'cached-hash': { savedAt: Date.now(), segments: [{ videoID: 'cached-vid', segments: [] }] },
    },
  };

  const chromeMock = {
    storage: {
      local: {
        get: async (k) => (typeof k === 'string' ? { [k]: localStore[k] } : { ...localStore }),
        set: async (obj) => { Object.assign(localStore, obj); },
      },
      session: {
        get: async (k) => {
          if (k === 'ytHyperOptSbCache') sessionGetCalls += 1;
          return typeof k === 'string' ? { [k]: sessionStore[k] } : { ...sessionStore };
        },
        set: async (obj) => { Object.assign(sessionStore, obj); },
      },
      onChanged: { addListener: (fn) => { storageOnChangedCb = fn; } },
    },
    declarativeNetRequest: {
      updateEnabledRulesets: async () => { dnrCalls += 1; },
    },
    action: {
      setBadgeText: async () => { badgeCalls += 1; },
      setBadgeBackgroundColor: async () => {},
    },
    alarms: {
      get: async () => null,
      create: () => { alarmCalls += 1; },
      clear: async () => { alarmCalls += 1; },
      onAlarm: { addListener() {} },
    },
    tabs: {
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      query: async () => [],
    },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener: (fn) => { onMessageCb = fn; } },
    },
    commands: { onCommand: { addListener() {} } },
  };

  const sandbox = {
    chrome: chromeMock,
    globalThis: null,
    URL,
    TextEncoder,
    crypto: webcrypto,
    Date,
    Map,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
    fetch: async () => ({ ok: true, status: 200, json: async () => [] }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(BG_SRC, sandbox);
  await flushMicrotasks(8);

  const dnrAfterBoot = dnrCalls;
  const badgeAfterBoot = badgeCalls;
  const alarmAfterBoot = alarmCalls;

  // Unrelated config change (flashbangBrightness) must NOT trigger DNR, badge, or alarm IPC
  storageOnChangedCb(
    {
      ytHyperOptConfig: {
        newValue: { ...localStore.ytHyperOptConfig, flashbangBrightness: 60 },
      },
    },
    'local'
  );
  await flushMicrotasks(6);
  assert.equal(dnrCalls, dnrAfterBoot, 'Unrelated config change must skip DNR IPC');
  assert.equal(badgeCalls, badgeAfterBoot, 'Unrelated config change must skip badge IPC');
  assert.equal(alarmCalls, alarmAfterBoot, 'Unrelated config change must skip alarm IPC');

  // SponsorBlock L2 hydrates once per SW lifetime across multiple misses/writes
  const sendSb = (videoId) =>
    new Promise((resolve) => {
      onMessageCb({ type: 'SB_FETCH_SEGMENTS', videoId, categories: ['sponsor'] }, {}, resolve);
    });
  await sendSb('vid_alpha_01');
  await sendSb('vid_beta_002');
  await flushMicrotasks(6);
  assert.equal(sessionGetCalls, 1, 'SB L2 storage.session.get must hydrate only once per SW lifetime');
});

// 23. popup.js & live-chat.js: popup skips applyConfigToControls on unchanged poll & pauses on hidden; live-chat stops timer once observer attached & pauses on hidden
test('popup.js & live-chat.js: popup skips unchanged poll & pauses when hidden; live-chat stops timer once observed & pauses when hidden', async () => {
  // Part A: live-chat.js
  const lcIntervals = new Map();
  let nextLcId = 1;
  const lcDocListeners = new Map();
  let chatContainer = { children: [], firstElementChild: null, isConnected: true };
  const lcDoc = {
    hidden: false,
    querySelector: (sel) => (sel.includes('#items') ? chatContainer : null),
    addEventListener(t, fn) { lcDocListeners.set(t, fn); },
    removeEventListener() {},
  };
  const lcSandbox = {
    document: lcDoc,
    window: { addEventListener() {}, removeEventListener() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: {
      storage: {
        local: { get: async () => ({ ytHyperOptConfig: { ...DEFAULT_CONFIG, enabled: true, pruneLiveChat: true } }) },
        onChanged: { addListener() {} },
      },
    },
    setInterval(fn) {
      const id = nextLcId++;
      lcIntervals.set(id, fn);
      return id;
    },
    clearInterval(id) { lcIntervals.delete(id); },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  lcSandbox.globalThis = lcSandbox;
  vm.createContext(lcSandbox);
  vm.runInContext(LIVE_CHAT_SRC, lcSandbox);
  await flushMicrotasks(6);

  assert.equal(lcIntervals.size, 1, 'live-chat starts with 1 fallback interval');
  // First periodic tick sees domObserver is attached and self-cancels
  for (const fn of [...lcIntervals.values()]) fn();
  assert.equal(lcIntervals.size, 0, 'live-chat must stop periodic timer once domObserver is attached');

  // When hidden, visibilitychange must not restart timer
  lcDoc.hidden = true;
  lcDocListeners.get('visibilitychange')?.();
  assert.equal(lcIntervals.size, 0, 'live-chat must have 0 intervals when document.hidden');

  // Part B: popup.js pauses polling on document.hidden and skips redundant control updates on unchanged poll
  const popIntervals = new Map();
  let nextPopId = 1;
  const popDocListeners = new Map();
  let toggleCheckedWrites = 0;
  const makeEl = (id = '') => {
    const classes = new Set();
    let _checked = false;
    const el = {
      id,
      type: '',
      value: '',
      textContent: '',
      disabled: false,
      style: {},
      dataset: {},
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      get checked() { return _checked; },
      set checked(v) {
        if (id === 'toggle-enabled') toggleCheckedWrites += 1;
        _checked = Boolean(v);
      },
      setAttribute() {},
      getAttribute: () => null,
      appendChild: (c) => c,
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  };
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  };
  const popDoc = {
    hidden: false,
    getElementById: getEl,
    createElement: () => makeEl(),
    querySelectorAll: () => [],
    addEventListener(t, fn) { popDocListeners.set(t, fn); },
    removeEventListener() {},
  };
  const snapCfg = { ...DEFAULT_CONFIG, enabled: true };
  const popSandbox = {
    document: popDoc,
    window: { addEventListener() {}, removeEventListener() {}, close() {} },
    URL,
    chrome: {
      tabs: {
        query: async () => [{ id: 7, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
        sendMessage: async () => ({ config: { ...snapCfg }, stats: { ...createStats(), sponsorsSkipped: 1 } }),
      },
      storage: {
        local: { get: async () => ({ ytHyperOptConfig: snapCfg }), set: async () => {} },
        onChanged: { addListener() {}, removeListener() {} },
      },
    },
    setInterval(fn) {
      const id = nextPopId++;
      popIntervals.set(id, fn);
      return id;
    },
    clearInterval(id) { popIntervals.delete(id); },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  popSandbox.globalThis = popSandbox;
  vm.createContext(popSandbox);
  vm.runInContext(POPUP_SRC, popSandbox);
  await flushMicrotasks(8);

  assert.equal(popIntervals.size, 1, 'popup starts live stats polling when visible');
  const writesAfterInit = toggleCheckedWrites;

  // Trigger a poll tick with unchanged config -> must skip applyConfigToControls
  for (const fn of [...popIntervals.values()]) await fn();
  await flushMicrotasks(6);
  assert.equal(toggleCheckedWrites, writesAfterInit, 'popup must skip applyConfigToControls on unchanged poll');

  // Hide popup -> polling must stop
  popDoc.hidden = true;
  popDocListeners.get('visibilitychange')?.();
  assert.equal(popIntervals.size, 0, 'popup must pause polling when document.hidden');

  // Show popup -> polling resumes
  popDoc.hidden = false;
  popDocListeners.get('visibilitychange')?.();
  await flushMicrotasks(4);
  assert.equal(popIntervals.size, 1, 'popup must resume polling when visible again');
});
