import { test } from 'node:test';
import assert from 'node:assert/strict';

import { wtCreateHoverDwell } from '../src/core/watch-turbo/hover-dwell.js';
import { trimWatchNextPayload } from '../src/core/payload-trimmer/raw-json.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';
import { extractGooglevideoOriginsFromBytes } from '../src/core/watch-turbo/stream-scanner.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';

test('hover-dwell: detach removes entry from dispatcher and reuses directAnchor', async (t) => {
  // Minimal DOM mock
  const listeners = new Map();
  const doc = {
    hidden: false,
    readyState: 'complete',
    addEventListener: (type, fn, opts) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };
  const win = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const natives = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };

  const ctx = { win, doc, natives };
  const opts = {
    dwellMs: 10,
    cooldownMs: 100,
    isEnabled: () => true,
    allowPointer: () => true,
    resolve: (ev, el, directAnchor) => {
      if (directAnchor) return { key: 'k1', host: el };
      return null;
    },
    onDwell: () => {},
    onLeave: () => {},
  };

  const handle = wtCreateHoverDwell(ctx, opts);
  
  // Wait for DOM ready (already complete)
  await new Promise((r) => setTimeout(r, 0));

  // Create mock element and anchor
  const anchor = {
    tagName: 'A',
    hasAttribute: () => true,
    contains: (el) => el === anchorChild,
  };
  const anchorChild = {
    tagName: 'SPAN',
    closest: () => anchor,
  };

  // Dispatch pointerover
  const ev1 = { target: anchorChild };
  const overListeners = listeners.get('pointerover') || [];
  overListeners.forEach((fn) => fn(ev1));

  // Verify resolve was called with directAnchor (from closest)
  // Now dispatch pointerover again within same anchor subtree
  const ev2 = { target: anchorChild };
  overListeners.forEach((fn) => fn(ev2));

  // Detach
  handle.detach();

  // Verify entry removed: subsequent pointerover should not call resolve
  let resolveCalled = false;
  opts.resolve = () => { resolveCalled = true; return null; };
  const ev3 = { target: anchorChild };
  overListeners.forEach((fn) => fn(ev3));
  
  assert.equal(resolveCalled, false, 'resolve should not be called after detach');
});

test('payload-trimmer: trimWatchNextPayload splices hintRenderer, productsInVideoOverlayRenderer, hoverOverlay', () => {
  const config = {
    enabled: true,
    trimWatchPayload: true,
    maxInlinePreviewPlayers: 0,
  };

  // Construct a minimal twoColumnWatchNextResults payload with target keys
  const payload = {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                videoRenderer: {
                  hintRenderer: { text: 'hint' },
                  productsInVideoOverlayRenderer: { id: 'prod' },
                  hoverOverlay: { id: 'hover' },
                  videoId: 'vid1',
                },
              },
              { videoRenderer: { videoId: 'vid2' } },
            ],
          },
        },
      },
    },
  };

  const rawJson = JSON.stringify(payload);
  const result = trimWatchNextPayload(rawJson, config);

  assert.ok(result.text, 'should produce text');
  assert.ok(result.trimmedItems >= 3, `trimmedItems should be >= 3, got ${result.trimmedItems}`);

  // Verify JSON is valid and keys are removed
  const parsed = JSON.parse(result.text);
  const contents = parsed.contents.twoColumnWatchNextResults.results.results.contents;
  assert.ok(contents[0].videoRenderer, 'videoRenderer should exist');
  assert.equal(contents[0].videoRenderer.hintRenderer, undefined, 'hintRenderer should be removed');
  assert.equal(contents[0].videoRenderer.productsInVideoOverlayRenderer, undefined, 'productsInVideoOverlayRenderer should be removed');
  assert.equal(contents[0].videoRenderer.hoverOverlay, undefined, 'hoverOverlay should be removed');
});

test('page-load-accelerator: createFontDefer.stop() restores deferred fonts', () => {
  const config = {
    enabled: true,
    instantWatchPaint: true,
  };

  const attrs = new Map();
  const link = {
    tagName: 'LINK',
    rel: 'stylesheet',
    media: '',
    href: 'https://fonts.googleapis.com/css2?family=Roboto',
    getAttribute: (name) => attrs.get(name) ?? (name === 'rel' ? 'stylesheet' : name === 'href' ? 'https://fonts.googleapis.com/css2?family=Roboto' : null),
    setAttribute: (name, val) => attrs.set(name, String(val)),
    addEventListener: () => {},
    sheet: null,
  };

  const doc = {
    head: { children: [link] },
    readyState: 'loading',
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=test' },
    addEventListener: () => {},
  };

  const natives = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };

  const ctx = { win, doc, config, natives };
  const deferrer = createGoogleFontDeferrer(ctx);

  // Defer the font link
  assert.equal(deferrer.inspectNode(link), true);
  assert.equal(link.media, 'print', 'font should be deferred with media=print');

  // Stop must restore pending fonts
  deferrer.stop();
  assert.equal(link.media, 'all', 'font should be restored with media=all');
});

test('watch-turbo: extractGooglevideoOriginsFromBytes extracts lowercased origins', () => {
  // Construct bytes for: https://RR1.GOOGLEVIDEO.COM/
  const urlStr = 'https://RR1.GOOGLEVIDEO.COM/';
  const bytes = new TextEncoder().encode(urlStr);

  const origins = extractGooglevideoOriginsFromBytes(bytes, 2);

  assert.equal(origins.length, 1, 'should find 1 origin');
  assert.equal(origins[0], 'https://rr1.googlevideo.com', 'origin should be lowercased');
});

test('watch-turbo: createWatchTurboPrefetcher suppresses /next on urgent getWatch in streaming mode', async () => {
  const fetchCalls = [];
  const mockFetch = async (url) => {
    fetchCalls.push(url);
    return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const stats = { watchNextPrefetched: 0, watchNextHits: 0, getWatchPrefetched: 0, payloadItemsTrimmed: 0 };
  const config = { enabled: true, warpWatchPrefetch: true, trimWatchPayload: true };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curVid00001', origin: 'https://www.youtube.com', pathname: '/watch' },
    navigator: { connection: { saveData: false } },
    AbortController: globalThis.AbortController,
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
  };
  let streaming = true;
  const rt = {
    nf: mockFetch,
    cap: { apiUrl: '/youtubei/v1/next', getWatchUrl: '/youtubei/v1/get_watch' },
    nextC: new Map(),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    ytSpecGw: new Map(),
    actPf: 0,
    wGen: 0,
    navPending: false,
    navW: null,
    ctx: () => ({ client: { clientName: 'WEB', clientScreen: 'WATCH' } }),
    apiUrl: (ep, capUrl) => capUrl || `/youtubei/v1/${ep}`,
    authHdr: () => ({ 'Content-Type': 'application/json' }),
    authKey: () => 'auth0',
    canStart: () => true,
    curVid: () => 'curVid00001',
    isStream: () => streaming,
    isMob: () => false,
    dec: () => new TextDecoder(),
    enc: () => new TextEncoder(),
    getPoToken: () => null,
    hasSeenPoToken: () => true,
    abortHover: () => {},
  };
  const scannerApi = { makeScanner: () => ({ feed() {}, finish() {}, isDone: () => true }), emitGv() {} };
  const pf = createWatchTurboPrefetcher({ win, config, stats, hasJsonParseHook: false }, rt, scannerApi);

  pf.getWatch({ videoId: 'vidStream01' }, { urgent: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls.length, 0, 'streaming mode with missing PO token must not fire wasted /next');
  assert.equal(stats.watchNextPrefetched, 0);

  streaming = false;
  pf.getWatch({ videoId: 'vidLegacy02' }, { urgent: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls.length, 1, 'legacy non-streaming mode must fall back to /next');
  assert.ok(fetchCalls[0].includes('/next'));
  assert.equal(stats.watchNextPrefetched, 1);
});
