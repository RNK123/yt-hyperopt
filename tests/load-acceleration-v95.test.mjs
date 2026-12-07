import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { whenDocRootReady } from '../src/core/dom-helpers.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import {
  extractBrowseTarget,
  extractBrowseTargetFromAnchor,
  extractGooglevideoOrigins,
  installWatchTurbo,
} from '../src/core/watch-turbo.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { classifyTelemetryUrl, installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';

const CONTENT_CSS = fs.readFileSync(
  path.resolve(import.meta.dirname, '../extension/content.css'),
  'utf8'
);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();

test('whenDocRootReady shares one non-subtree observer at document-start, flushes on <html>, and falls back to DOMContentLoaded', () => {
  let obsCount = 0;
  let obsOpts = null;
  let obsCb = null;
  let disconnected = 0;

  const docListeners = new Map();
  const doc = {
    head: null,
    documentElement: null,
    addEventListener(t, fn) { docListeners.set(t, fn); },
    removeEventListener(t, fn) { if (docListeners.get(t) === fn) docListeners.delete(t); },
  };
  const win = {
    MutationObserver: class {
      constructor(cb) { obsCount += 1; obsCb = cb; }
      observe(_target, opts) { obsOpts = opts; }
      disconnect() { disconnected += 1; }
    },
  };

  const calls = [];
  const cbA = () => calls.push('A');
  whenDocRootReady(doc, win, cbA);
  whenDocRootReady(doc, win, cbA); // deduped
  whenDocRootReady(doc, win, () => { throw new Error('boom'); }); // isolated
  whenDocRootReady(doc, win, () => calls.push('B'));

  assert.equal(obsCount, 1);
  assert.deepEqual(obsOpts, { childList: true });
  assert.deepEqual(calls, []);

  // Mutation before <html> exists (e.g. <!DOCTYPE>) must not flush or disconnect
  obsCb();
  assert.deepEqual(calls, []);
  assert.equal(disconnected, 0);

  // <html> appears -> flushes all callbacks and disconnects immediately
  doc.documentElement = {};
  obsCb();
  assert.deepEqual(calls, ['A', 'B']);
  assert.equal(disconnected, 1);
  assert.equal(docListeners.size, 0);

  // Already-ready doc runs synchronously
  whenDocRootReady(doc, win, () => calls.push('C'));
  assert.deepEqual(calls, ['A', 'B', 'C']);

  // Fallback without MutationObserver uses DOMContentLoaded
  const dclListeners = new Map();
  const doc2 = {
    head: null,
    documentElement: null,
    addEventListener(t, fn) { dclListeners.set(t, fn); },
    removeEventListener(t) { dclListeners.delete(t); },
  };
  let fired = 0;
  whenDocRootReady(doc2, {}, () => { fired += 1; });
  doc2.head = {};
  dclListeners.get('DOMContentLoaded')();
  assert.equal(fired, 1);
});

test('page-load-accelerator defers preconnects at document-start, matches CORS socket pools, skips self-origin, and refreshes stale dynamic origins', () => {
  let obsCb = null;
  const appended = [];
  const removed = [];
  const makeLink = () => {
    const el = {
      rel: '',
      href: '',
      remove() { removed.push(el); },
    };
    return el;
  };
  const doc = {
    head: null,
    documentElement: null,
    createElement: makeLink,
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    MutationObserver: class {
      constructor(cb) { obsCb = cb; }
      observe() {}
      disconnect() {}
    },
  };
  const stats = createStats();
  const config = { ...DEFAULT_CONFIG };
  const handle = installPageLoadAccelerator({
    win,
    doc,
    config,
    stats,
    natives: { setTimeout, clearTimeout },
  });

  // Before <html> exists: queued, not lost
  assert.equal(stats.preconnectsInjected, 0);
  doc.documentElement = { appendChild: (el) => appended.push(el) };
  obsCb();

  assert.equal(stats.preconnectsInjected, 6);
  assert.deepEqual(
    appended.map((l) => ({ href: l.href, co: l.crossOrigin ?? null })),
    [
      { href: 'https://i.ytimg.com', co: null },
      { href: 'https://yt3.ggpht.com', co: null },
      { href: 'https://yt3.googleusercontent.com', co: null },
      { href: 'https://www.gstatic.com', co: null },
      { href: 'https://fonts.gstatic.com', co: 'anonymous' },
      { href: 'https://fonts.googleapis.com', co: null },
    ]
  );

  // Self-origin is ignored
  handle.injectPreconnect('https://www.youtube.com');
  assert.equal(stats.preconnectsInjected, 6);

  // Dynamic googlevideo preconnect deduplicates within 45s, refreshes after 45s removing previous element
  const origNow = Date.now;
  let fakeNow = 100_000;
  Date.now = () => fakeNow;
  try {
    handle.injectPreconnect('https://rr1---sn-test.googlevideo.com');
    handle.injectPreconnect('https://rr1---sn-test.googlevideo.com');
    assert.equal(stats.preconnectsInjected, 7);
    assert.equal(appended[4].crossOrigin, 'anonymous');

    fakeNow += 46_000;
    handle.injectPreconnect('https://rr1---sn-test.googlevideo.com');
    assert.equal(stats.preconnectsInjected, 8);
    assert.equal(removed.length, 1);
    assert.equal(removed[0].href, 'https://rr1---sn-test.googlevideo.com');

    // Bounded dynamic cap evicts oldest dynamic entry beyond 16 dynamic entries (19 total)
    for (let i = 2; i <= 20; i++) {
      handle.injectPreconnect(`https://rr${i}---sn-test.googlevideo.com`);
    }
    assert.ok(removed.length >= 4);
  } finally {
    Date.now = origNow;
  }
});

test('memory-reclaimer and flashbang-defender set data-ytho-* & dim attributes immediately when <html> appears at document-start', () => {
  let obsCb = null;
  const attached = [];
  const rootAttrs = new Map();
  const rootStyle = {};
  const doc = {
    readyState: 'loading',
    hidden: false,
    head: null,
    documentElement: null,
    createElement: (tag) => ({ tagName: tag.toUpperCase(), id: '', textContent: '', parentNode: null }),
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch' },
    MutationObserver: class {
      constructor(cb) { obsCb = cb; }
      observe() {}
      disconnect() {}
    },
    addEventListener() {},
  };
  win.top = win;
  const natives = { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1 };
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();

  installMemoryReclaimer({ win, doc, config, stats, natives });
  installFlashbangDefender({ win, doc, config, stats, natives });
  assert.equal(attached.length, 0);
  assert.equal(rootAttrs.size, 0);

  // Simulate <html> insertion before DOMContentLoaded
  const htmlEl = {
    style: { setProperty: (k, v) => { rootStyle[k] = v; } },
    setAttribute: (k, v) => rootAttrs.set(k, v),
    removeAttribute: (k) => rootAttrs.delete(k),
    appendChild: (el) => { el.parentNode = htmlEl; attached.push(el); },
  };
  doc.documentElement = htmlEl;
  obsCb();

  // MV3 content.css provides all CSS natively — zero runtime <style> elements injected
  assert.equal(attached.length, 0, 'Expected zero runtime <style> elements injected on <html>');
  for (const attr of [
    'data-ytho-contain',
    'data-ytho-instant',
    'data-ytho-notrans',
    'data-ytho-noblur',
    'data-ytho-noambient',
    'data-ytho-fb',
  ]) {
    assert.equal(rootAttrs.get(attr), '1', `Expected ${attr}="1" immediately on <html>`);
  }
  assert.equal(rootStyle['--ytho-fb-bright'], '0.55');
  assert.equal(rootStyle['--ytho-fb-contrast'], '1.00');

  // Verify extension/content.css carries all corresponding document_start rules
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] #secondary yt-lockup-view-model:nth-child(n+7)'));
  assert.ok(CONTENT_CSS.includes('contain-intrinsic-block-size: auto 120px'));
  assert.equal(CONTENT_CSS.includes('contain-intrinsic-size:'), false);
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-rich-section-renderer:nth-of-type(n+2)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-comment-thread-renderer:nth-child(n+3)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytm-rich-item-renderer:nth-child(n+6)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noambient="1"] ytm-cinematic-container-renderer'));
});

test('memory-reclaimer sets decoding=async on incomplete newly-observed thumbnails only', () => {
  const imgPending = { tagName: 'IMG', complete: false, decoding: 'auto' };
  const imgDone = { tagName: 'IMG', complete: true, decoding: 'auto' };
  const imgSync = { tagName: 'IMG', complete: false, decoding: 'sync' };
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: { appendChild(el) { el.parentNode = this; } },
    createElement: () => ({ id: '', textContent: '', parentNode: null }),
    querySelectorAll: (sel) => (sel.includes('ytd-thumbnail') ? [imgPending, imgDone, imgSync] : []),
    querySelector: () => null,
    addEventListener() {},
  };
  const win = {
    IntersectionObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
  };
  const handle = installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1 },
  });
  handle.purgeNow();
  assert.equal(imgPending.decoding, 'async');
  assert.equal(imgDone.decoding, 'auto');
  assert.equal(imgSync.decoding, 'sync');
});

test('watch-turbo streams /get_watch incrementally: preconnects on Chunk 0, delivers Chunk 0 immediately on mid-stream claim, splits tokens across chunks, and prefetches comments', async () => {
  const preconnects = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];
  let streamCtrl;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=curr' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    addEventListener: (t, fn) => winListeners.set(t, fn),
  };

  const baseFetch = (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    networkCalls.push({ url: String(url), body });
    if (String(url).includes('/get_watch')) {
      const rs = new ReadableStream({
        start(c) { streamCtrl = c; },
      });
      return Promise.resolve(new Response(rs, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response('{"comments":["ok"]}', { status: 200 }));
  };
  win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config: { ...DEFAULT_CONFIG, disableAmbientMode: true },
    stats,
    natives: { setTimeout, clearTimeout },
    onPreconnectOrigin: (o) => preconnects.push(o),
  });

  // Pure multi-origin extractor
  assert.deepEqual(
    extractGooglevideoOrigins('https:\\/\\/RR1---sn-a.googlevideo.com/a https://rr1---sn-a.googlevideo.com/b https://rr2---sn-a.googlevideo.com/c https://rr3---sn-a.googlevideo.com/d', 2),
    ['https://rr1---sn-a.googlevideo.com', 'https://rr2---sn-a.googlevideo.com']
  );

  // Hover starts streaming /get_watch
  const anchor = { href: 'https://www.youtube.com/watch?v=streamVid01', target: '', hasAttribute: () => false };
  docListeners.get('pointerover')({ target: { closest: () => anchor } });
  await wait(85);
  assert.equal(networkCalls.length, 1);

  // Verify watchAmbientModeContext: false was forwarded
  const reqPayload = JSON.parse(networkCalls[0].body);
  assert.deepEqual(reqPayload.playerRequest.playbackContext.contentPlaybackContext.watchAmbientModeContext, {
    watchAmbientModeEnabled: false,
  });

  // Push Chunk 0 (playerResponse with 2 googlevideo origins, one split across chunk 0a/0b) while Chunk 1 is NOT sent yet!
  streamCtrl.enqueue(enc.encode('[{"playerResponse":{"url":"https:\\/\\/rr7---sn-edge.googlevideo.com\\/vp","alt":"https://rr6---sn-edge.googlevideo'));
  await wait(15);
  assert.deepEqual(preconnects, ['https://rr7---sn-edge.googlevideo.com']);

  // Claim MID-STREAM before Chunk 1 arrives!
  const claimedRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'streamVid01' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'streamVid01' } }) }]
  );
  assert.equal(stats.getWatchHits, 1);
  assert.equal(networkCalls.length, 1); // zero duplicate fetch

  // Reader receives Chunk 0 IMMEDIATELY even though stream is still open!
  const reader = claimedRes.body.getReader();
  const firstRead = await reader.read();
  assert.equal(firstRead.done, false);
  assert.ok(new TextDecoder().decode(firstRead.value).includes('rr7---sn-edge.googlevideo.com'));

  // Push Chunk 0b (completes 2nd origin) + Chunk 1a/1b (splits comments token across boundary + multi-byte UTF-8 "é")
  const splitUtf8 = enc.encode('.com/vp","t":"café","continuationCommand":{"token":"SPLIT_TOK_');
  streamCtrl.enqueue(splitUtf8.slice(0, 18)); // cuts inside UTF-8 "é"
  streamCtrl.enqueue(splitUtf8.slice(18));
  streamCtrl.enqueue(enc.encode('98765"},"sectionIdentifier":"comment-item-section"}]'));
  streamCtrl.close();

  const parts = [new TextDecoder().decode(firstRead.value)];
  const dec = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(dec.decode(value, { stream: true }));
  }
  parts.push(dec.decode());
  const full = parts.join('');
  assert.ok(full.includes('café'));
  assert.ok(full.includes('SPLIT_TOK_98765'));

  await wait(20);
  assert.deepEqual(preconnects, [
    'https://rr7---sn-edge.googlevideo.com',
    'https://rr6---sn-edge.googlevideo.com',
  ]);
  assert.equal(stats.commentsPrefetched, 1);
  assert.ok(networkCalls.some((c) => c.url.includes('/next') && c.body.includes('SPLIT_TOK_98765')));
});

test('watch-turbo cancels unclaimed streaming /get_watch on pruneExpiredCaches(true) and falls back cleanly on stale startGen', async () => {
  let cancelled = false;
  const docListeners = new Map();
  let gwCalls = 0;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    addEventListener() {},
  };
  const baseFetch = () => {
    gwCalls += 1;
    if (gwCalls === 1) {
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(c) { c.enqueue(enc.encode('{"part":1}')); },
            cancel() { cancelled = true; },
          }),
          { status: 200 }
        )
      );
    }
    return Promise.resolve(new Response('{"fresh":true}', { status: 200 }));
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

  docListeners.get('pointerover')({
    target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=cancelVid1', target: '', hasAttribute: () => false }) },
  });
  await wait(85);
  assert.equal(gwCalls, 1);

  handle.pruneExpiredCaches(true);
  await wait(15);
  assert.equal(cancelled, true);

  const res = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'cancelVid1' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'cancelVid1' } }) }]
  );
  assert.equal(await res.text(), '{"fresh":true}');
  assert.equal(stats.getWatchHits, 0);
  assert.equal(gwCalls, 2);
});

test('watch-turbo resolves /@handle and guide browseEndpoints with exact browseId::params isolation', async () => {
  // Pure anchor extractor checks
  const handleAnchor = {
    href: 'https://www.youtube.com/@RickAstleyYT',
    data: { navigationEndpoint: { browseEndpoint: { browseId: 'UCuAXFkgsw1L7xaCfnd5JJOw', canonicalBaseUrl: '/@RickAstleyYT' } } },
  };
  assert.deepEqual(extractBrowseTargetFromAnchor(handleAnchor), { browseId: 'UCuAXFkgsw1L7xaCfnd5JJOw' });

  // Tab mismatch rejected (canonicalBaseUrl /@RickAstleyYT vs href /@RickAstleyYT/videos)
  const tabMismatch = {
    href: 'https://www.youtube.com/@RickAstleyYT/videos',
    closest: (sel) =>
      sel.includes('ytd-video-owner-renderer')
        ? { data: { navigationEndpoint: { browseEndpoint: { browseId: 'UCuAXFkgsw1L7xaCfnd5JJOw', canonicalBaseUrl: '/@RickAstleyYT' } } } }
        : null,
  };
  assert.equal(extractBrowseTargetFromAnchor(tabMismatch), null);

  // Query-string mismatch rejected
  const queryMismatch = {
    href: 'https://www.youtube.com/playlist?list=PL2',
    data: { navigationEndpoint: { browseEndpoint: { browseId: 'VLPL1', canonicalBaseUrl: '/playlist?list=PL1' } } },
  };
  // Rejects direct mismatched endpoint and falls back to URL extractor VLPL2
  assert.deepEqual(extractBrowseTargetFromAnchor(queryMismatch), { browseId: 'VLPL2' });

  // Guide entry with params (/feed/you -> FElibrary + params)
  const guideYouAnchor = {
    href: 'https://www.youtube.com/feed/you',
    closest: (sel) =>
      sel.includes('ytd-guide-entry-renderer')
        ? { data: { navigationEndpoint: { browseEndpoint: { browseId: 'FElibrary', params: 'KgN5b3U%3D' } } } }
        : null,
  };
  assert.deepEqual(extractBrowseTargetFromAnchor(guideYouAnchor), { browseId: 'FElibrary', params: 'KgN5b3U%3D' });

  // Local-only FEdownloads & external origins rejected
  assert.equal(
    extractBrowseTargetFromAnchor({
      href: 'https://www.youtube.com/feed/downloads',
      data: { navigationEndpoint: { browseEndpoint: { browseId: 'FEdownloads' } } },
    }),
    null
  );
  assert.equal(
    extractBrowseTargetFromAnchor({
      href: 'https://tv.youtube.com/',
      data: { navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } },
    }),
    null
  );

  // End-to-end exact params cache hit vs non-params miss
  const docListeners = new Map();
  const calls = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=curr' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: {} } },
    Response: globalThis.Response,
    addEventListener() {},
  };
  const baseFetch = (url, init) => {
    calls.push(init?.body || '');
    return Promise.resolve(new Response(`{"echo":${init?.body || 'null'}}`, { status: 200 }));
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

  docListeners.get('pointerover')({ target: { closest: () => guideYouAnchor } });
  await wait(100);
  assert.equal(stats.browsePrefetched, 1);
  assert.equal(JSON.parse(calls[0]).params, 'KgN5b3U%3D');

  // Plain FElibrary (no params) must MISS
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FElibrary' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FElibrary' }) }]
  );
  assert.equal(stats.browseHits, 0);

  // Non-string params must MISS
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FElibrary', params: 123 }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FElibrary', params: 123 }) }]
  );
  assert.equal(stats.browseHits, 0);

  // Exact matching FElibrary + params HITS
  const before = calls.length;
  await handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FElibrary', params: 'KgN5b3U%3D' }) },
    '/youtubei/v1/browse',
    baseFetch,
    win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FElibrary', params: 'KgN5b3U%3D' }) }]
  );
  assert.equal(stats.browseHits, 1);
  assert.equal(calls.length, before);
});

test('watch-turbo prefetches cold /watch comments only after playing, waits for auth if logged in, and ignores stale ytInitialData after SPA nav', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const calls = [];
  const makeInitialData = (token) => ({
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                itemSectionRenderer: {
                  sectionIdentifier: 'comment-item-section',
                  contents: [
                    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=coldVid1', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=coldVid1' },
    ytcfg: { data_: { LOGGED_IN: true, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    ytInitialData: makeInitialData('COLD_TOK_1'),
    Response: globalThis.Response,
    addEventListener: (t, fn) => winListeners.set(t, fn),
  };
  const baseFetch = (url, init) => {
    calls.push({ url: String(url), body: init?.body || '' });
    return Promise.resolve(new Response('{"comments":["cold"]}', { status: 200 }));
  };
  win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc: {
      addEventListener: (t, fn) => docListeners.set(t, fn),
      querySelector: () => ({ readyState: 4 }),
    },
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout, clearTimeout, requestIdleCallback: (fn) => setTimeout(fn, 5) },
  });

  // Not fired at boot
  assert.equal(calls.length, 0);

  // Inline preview player playing is ignored
  docListeners.get('playing')({ target: { tagName: 'VIDEO', closest: (s) => (s === '#inline-preview-player' ? {} : null) } });
  await wait(20);
  assert.equal(calls.length, 0);

  // Primary video playing while logged-in without auth queues pending token
  docListeners.get('playing')({ target: { tagName: 'VIDEO', closest: () => null } });
  await wait(20);
  assert.equal(calls.length, 0);

  // Auth capture flushes queued cold comments prefetch
  handle.captureFromFetch('/youtubei/v1/guide', { headers: { Authorization: 'SAPISIDHASH ok' } });
  await wait(30);
  assert.equal(stats.commentsPrefetched, 1);
  assert.ok(calls[0].body.includes('COLD_TOK_1'));

  // SPA nav clears coldWatchVid so stale ytInitialData is NOT prefetched on next video's playing event
  winListeners.get('yt-navigate-start')({ detail: { url: '/watch?v=spaVid2', endpoint: { watchEndpoint: { videoId: 'spaVid2' } } } });
  win.location.href = 'https://www.youtube.com/watch?v=spaVid2';
  win.location.search = '?v=spaVid2';
  docListeners.get('playing')({ target: { tagName: 'VIDEO', closest: () => null } });
  await wait(25);
  assert.equal(stats.commentsPrefetched, 1);

  // yt-page-data-updated with video 2's fresh response prefetches video 2's token
  winListeners.get('yt-page-data-updated')({ detail: { pageData: { response: makeInitialData('SPA_TOK_2') } } });
  await wait(25);
  assert.equal(stats.commentsPrefetched, 2);
  assert.ok(calls[1].body.includes('SPA_TOK_2'));
});

test('ytcfg-patcher clears ZWIEBACK_PING_URLS, applies verified 2026 flags, and bootstrap toggles fastFullscreen cleanly', () => {
  const store = {
    ZWIEBACK_PING_URLS: ['https://www.google.com/pagead/lvz?evtid=1'],
    EXPERIMENT_FLAGS: {
      web_scroll_event_dropped_frames_logging: true,
      web_flexible_menu_logging_rate_limit: 1,
      mweb_delay_response_received_actions: 100,
      web_shorts_early_continuation_number_prior_to_last_short: 2,
      qoe_send_and_write: true,
    },
    WEB_PLAYER_CONTEXT_CONFIGS: {
      WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
        externalFullscreen: true,
        serializedExperimentFlags: '',
      },
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: { appendChild(el) { el.parentNode = this; } },
    documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
    createElement: () => ({ id: '', textContent: '', parentNode: null, style: {} }),
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    getElementsByTagName: () => [],
    addEventListener() {},
  };
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    navigator: { sendBeacon: () => true },
    ytcfg: {
      d: () => store,
      set(k, v) {
        if (typeof k === 'object') Object.assign(store, k);
        else store[k] = v;
      },
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    addEventListener() {},
    dispatchEvent() {},
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
  };
  win.top = win;
  win.window = win;

  const api = bootHyperOpt(win);
  assert.deepEqual(store.ZWIEBACK_PING_URLS, []);
  assert.equal(store.EXPERIMENT_FLAGS.web_scroll_event_dropped_frames_logging, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_flexible_menu_logging_rate_limit, 0);
  assert.equal(store.EXPERIMENT_FLAGS.web_tracing_max_spans_per_trace, 0);
  assert.equal(store.EXPERIMENT_FLAGS.ytcsi_debug_max_size, 0);
  assert.equal(store.EXPERIMENT_FLAGS.enable_network_request_logging_on_game_events, false);
  assert.equal(store.EXPERIMENT_FLAGS.enable_attention_logging_measure_on_shown, false);
  assert.equal(store.EXPERIMENT_FLAGS.qoe_send_and_write, false);
  assert.equal(store.EXPERIMENT_FLAGS.mweb_delay_response_received_actions, 0);
  assert.equal(store.EXPERIMENT_FLAGS.web_shorts_early_continuation_number_prior_to_last_short, 4);

  // Subsequent ytcfg.set('ZWIEBACK_PING_URLS', [...]) also cleared
  win.ytcfg.set('ZWIEBACK_PING_URLS', ['https://www.google.com/pagead/lvz?evtid=2']);
  assert.deepEqual(store.ZWIEBACK_PING_URLS, []);

  // Object ytcfg.set({ ZWIEBACK_PING_URLS: [...] }) also cleared
  win.ytcfg.set({ ZWIEBACK_PING_URLS: ['https://www.google.com/pagead/lvz?evtid=3'] });
  assert.deepEqual(store.ZWIEBACK_PING_URLS, []);

  // Dynamic fastFullscreen toggle updates & restores externalFullscreen
  const wp = store.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH;
  assert.equal(wp.externalFullscreen, false);
  api.updateConfig({ fastFullscreen: false });
  assert.equal(wp.externalFullscreen, true);
  api.updateConfig({ fastFullscreen: true });
  assert.equal(wp.externalFullscreen, false);

  // Absent ZWIEBACK_PING_URLS is not created on store
  const store2 = { EXPERIMENT_FLAGS: {} };
  installYtcfgPatcher({
    win: { ytcfg: { d: () => store2, set() {} } },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
  });
  assert.equal('ZWIEBACK_PING_URLS' in store2, false);
});

test('net-pipeline passes through static gstatic icon CDNs, and telemetry-silencer silences 1p-user-list/lvz without breaking pagead/id', async () => {
  assert.equal(classifyTelemetryUrl('https://www.google.com/pagead/1p-user-list/962985656/?backend=innertube'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.google.com/pagead/lvz?evtid=abc'), 'empty204');
  // pagead/id is parsed for ")]}'" JSON by player/base.js — must NOT be silenced with empty 204
  assert.equal(classifyTelemetryUrl('https://googleads.g.doubleclick.net/pagead/id?slf_rd=1'), null);

  let telemetryChecks = 0;
  const passed = [];
  const win = { location: { href: 'https://www.youtube.com/' }, Response: globalThis.Response, navigator: { onLine: true } };
  const realTel = installTelemetrySilencer({ win, config: { ...DEFAULT_CONFIG }, stats: createStats(), useUnifiedFetch: true });
  installNetPipeline(
    { win, natives: { fetch: async (u) => { passed.push(u); return new Response('', { status: 200 }); } } },
    { telemetry: { handleFetch: (u) => { telemetryChecks += 1; return realTel.handleFetch(u); } } }
  );

  await win.fetch('https://fonts.gstatic.com/s/i/youtube_outline_experimental/search/v17/24px.svg');
  await win.fetch('https://www.gstatic.com/youtube/img/icons/web/youtube_fill/yt-logo/v3/24px.svg');
  assert.equal(passed.length, 2);
  assert.equal(telemetryChecks, 0);

  // Spoofed suffix does NOT bypass telemetry
  await win.fetch('https://evilfonts.gstatic.com/pagead/lvz?evtid=1');
  assert.equal(telemetryChecks, 1);
  assert.equal(passed.length, 2);
});

test('media-optimizer wraps codec APIs lazily and fast-filters pointerover, while polymer-optimizer unwraps define after all 4 targets', () => {
  const origIsType = () => true;
  const origCanPlay = () => 'probably';
  class MockMS {}
  MockMS.isTypeSupported = origIsType;
  class MockMedia {}
  MockMedia.prototype.canPlayType = origCanPlay;

  const docListeners = new Map();
  const doc = {
    addEventListener(t, fn) { docListeners.set(t, fn); },
    querySelectorAll: () => [],
  };
  const config = { ...DEFAULT_CONFIG, codecPolicy: 'auto' };
  const win = { MediaSource: MockMS, HTMLMediaElement: MockMedia, WeakRef };
  const handle = installMediaOptimizer({ win, doc, config, stats: createStats(), natives: { setInterval: () => 1 } });

  // Stays strictly native in default auto mode
  assert.equal(win.MediaSource.isTypeSupported, origIsType);
  assert.equal(win.HTMLMediaElement.prototype.canPlayType, origCanPlay);
  assert.equal(docListeners.has('pointerenter'), false);
  assert.equal(docListeners.has('pointerover'), true);

  // Non-ytp pointerover skips closest() completely
  let closestCalls = 0;
  docListeners.get('pointerover')({
    target: { className: 'style-scope ytd-rich-item-renderer', closest: () => { closestCalls += 1; return null; } },
  });
  assert.equal(closestCalls, 0);

  // ytp-* pointerover calls closest()
  docListeners.get('pointerover')({
    target: { className: 'ytp-scrubber-button', closest: () => { closestCalls += 1; return null; } },
  });
  assert.equal(closestCalls, 1);

  // Lazy wrap on switching codecPolicy away from auto
  config.codecPolicy = 'blockAV1';
  handle.updateConfig(new Set(['codecPolicy']));
  assert.notEqual(win.MediaSource.isTypeSupported, origIsType);
  assert.equal(win.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08"'), false);
  assert.equal(win.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="av01"'), '');
  assert.equal(win.MediaSource.isTypeSupported('video/webm; codecs="vp9"'), true);

  // polymer-optimizer unwraps customElements.define after all 6 targets are defined
  const origDefine = function define() {};
  const ce = { get: () => null, define: origDefine };
  installPolymerOptimizer({ win: { customElements: ce }, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  assert.notEqual(ce.define, origDefine);
  ce.define('ytd-unrelated', class {});
  assert.notEqual(ce.define, origDefine);
  ce.define('tp-yt-paper-ripple', class {});
  ce.define('ytd-shorts', class {});
  ce.define('ytd-reel-video-renderer', class {});
  ce.define('ytd-shorts-carousel', class {});
  ce.define('yt-image', class {});
  assert.notEqual(ce.define, origDefine);
  ce.define('yt-thumbnail-view-model', class {});
  assert.equal(ce.define, origDefine);
});

test('watch-turbo pre-headers claim taps clone incrementally and cancels early; consumer cancel & unclaimed single-chunk cache hit work cleanly', async () => {
  const preconnects = [];
  const docListeners = new Map();
  let resolveFetch;
  let ctrl1;
  let ctrl2;
  let src2Cancelled = false;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    addEventListener() {},
  };
  let gwSeq = 0;
  const baseFetch = (url) => {
    if (String(url).includes('/get_watch')) {
      gwSeq += 1;
      if (gwSeq === 1) {
        return new Promise((r) => { resolveFetch = r; });
      }
      if (gwSeq === 2) {
        return Promise.resolve(new Response(new ReadableStream({
          start(c) { ctrl2 = c; c.enqueue(enc.encode('{"partial":true}')); },
          cancel() { src2Cancelled = true; },
        }), { status: 200 }));
      }
      return Promise.resolve(new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('{"url":"https://rr5---sn-z.googlevideo.com/vp","ok":1}'));
          c.close();
        },
      }), { status: 200 }));
    }
    return Promise.resolve(new Response('{"comments":[]}', { status: 200 }));
  };
  win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout, clearTimeout },
    onPreconnectOrigin: (o) => preconnects.push(o),
  });

  // 1. Pre-headers claim: taps clone incrementally without blocking primary stream
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=preHdr01', target: '', hasAttribute: () => false }) } });
  await wait(80);
  const claimP = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'preHdr01' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'preHdr01' } }) }]
  );
  const rs1 = new ReadableStream({ start(c) { ctrl1 = c; } });
  resolveFetch(new Response(rs1, { status: 200 }));
  const res1 = await claimP;
  ctrl1.enqueue(enc.encode('{"a":"https://rr1---sn-x.googlevideo.com/v","b":"https://rr2---sn-x.googlevideo.com/v","continuationCommand":{"token":"EARLY_TOK"},"sectionIdentifier":"comment-item-section"}'));
  await wait(20);
  assert.deepEqual(preconnects, ['https://rr1---sn-x.googlevideo.com', 'https://rr2---sn-x.googlevideo.com']);
  assert.equal(stats.commentsPrefetched, 1);
  // Primary response still receives trailing chunk after clone reader cancels early
  ctrl1.enqueue(enc.encode('TAIL_OK'));
  ctrl1.close();
  assert.ok((await res1.text()).endsWith('TAIL_OK'));

  // 2. Mid-stream consumer cancel cancels underlying prefetch reader
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=consCancel2', target: '', hasAttribute: () => false }) } });
  await wait(80);
  const res2 = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'consCancel2' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'consCancel2' } }) }]
  );
  await res2.body.cancel();
  await wait(15);
  assert.equal(src2Cancelled, true);
  assert.ok(ctrl2);

  // 3. Unclaimed single-chunk stream caches zero-copy and serves 0ms hit
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=singleCh3', target: '', hasAttribute: () => false }) } });
  await wait(95);
  assert.equal(stats.getWatchPrefetched, 1);
  const gwBefore = gwSeq;
  const res3 = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'singleCh3' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'singleCh3' } }) }]
  );
  assert.equal(gwSeq, gwBefore);
  assert.ok((await res3.text()).includes('rr5---sn-z.googlevideo.com'));
});

test('regression: SPA cache-miss comments prefetch fires on live yt-page-data-fetched & yt-navigate-finish, defers when video missing/paused, and never duplicates consumed tokens', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const calls = [];
  const makeResp = (token) => ({
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                itemSectionRenderer: {
                  sectionIdentifier: 'comment-item-section',
                  contents: [
                    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });

  let mockVideo = null;
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=vidA', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=vidA' },
    ytcfg: { data_: { LOGGED_IN: true, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    Response: globalThis.Response,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const emitWin = (t, ev) => { for (const fn of winListeners.get(t) || []) fn(ev); };
  const baseFetch = (url, init) => {
    calls.push({ url: String(url), headers: init?.headers || {}, body: init?.body || '' });
    return Promise.resolve(new Response('{"comments":[]}', { status: 200 }));
  };
  win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win,
    doc: {
      addEventListener: (t, fn) => docListeners.set(t, fn),
      querySelector: () => mockVideo,
    },
    config: { ...DEFAULT_CONFIG },
    stats,
    // Synchronous idle callback exposes captureHeaders ordering bugs
    natives: { setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {}, requestIdleCallback: (fn) => { fn(); return 1; } },
  });

  // 1. yt-page-data-fetched before <video> exists must NOT fire early (even after auth arrives)
  emitWin('yt-page-data-fetched', {
    detail: { pageData: { url: '/watch?v=vidA', endpoint: { watchEndpoint: { videoId: 'vidA' } }, response: makeResp('TOK_A') } },
  });
  assert.equal(calls.length, 0);

  // Auth arrives while video still hasn't started playing -> must NOT fire prematurely
  handle.captureFromFetch('/youtubei/v1/guide', {
    headers: { Authorization: 'SAPISIDHASH s1', 'X-Goog-AuthUser': '1', 'X-Origin': 'https://www.youtube.com' },
  });
  assert.equal(calls.length, 0);

  // Video starts playing -> flushes pending token with ALL captured headers intact
  mockVideo = { readyState: 4, paused: false };
  docListeners.get('playing')({ target: { tagName: 'VIDEO', closest: () => null } });
  await wait(10);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, 'SAPISIDHASH s1');
  assert.equal(calls[0].headers['x-goog-authuser'], '1');
  assert.equal(calls[0].headers['x-origin'], 'https://www.youtube.com');
  assert.ok(calls[0].body.includes('TOK_A'));

  // 2. Consume TOK_A from contCache, then replay yt-navigate-finish -> must NOT duplicate /next POST
  await handle.handleFetch(
    '/youtubei/v1/next',
    { method: 'POST', body: JSON.stringify({ continuation: 'TOK_A' }) },
    '/youtubei/v1/next',
    baseFetch,
    win,
    ['/youtubei/v1/next', { method: 'POST', body: JSON.stringify({ continuation: 'TOK_A' }) }]
  );
  assert.equal(stats.commentsHits, 1);
  emitWin('yt-navigate-finish', {
    detail: { endpoint: { watchEndpoint: { videoId: 'vidA' } }, response: { url: '/watch?v=vidA', response: makeResp('TOK_A') } },
  });
  assert.equal(calls.length, 1);

  // 3. SPA cache-miss to vidB via real yt-navigate-finish (yt-page-data-updated has only { pageType })
  emitWin('yt-navigate-start', { detail: { url: '/watch?v=vidB', endpoint: { watchEndpoint: { videoId: 'vidB' } } } });
  win.location.href = 'https://www.youtube.com/watch?v=vidB';
  win.location.search = '?v=vidB';
  mockVideo = { readyState: 1, paused: false };
  emitWin('yt-page-data-updated', { detail: { pageType: 'watch' } });
  emitWin('yt-navigate-finish', {
    detail: { endpoint: { watchEndpoint: { videoId: 'vidB' } }, response: { url: '/watch?v=vidB', response: makeResp('TOK_B') } },
  });
  assert.equal(calls.length, 1); // still waiting for playing

  // While seeking, playing defers; seeked flushes it
  docListeners.get('seeking')({});
  mockVideo = { readyState: 4, paused: false };
  docListeners.get('playing')({ target: { tagName: 'VIDEO', closest: () => null } });
  assert.equal(calls.length, 1);
  docListeners.get('seeked')({});
  await wait(10);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].body.includes('TOK_B'));

  // 4. Linked comment (?lc=) is skipped cleanly
  emitWin('yt-navigate-start', { detail: { url: '/watch?v=vidC&lc=Ugx123' } });
  win.location.href = 'https://www.youtube.com/watch?v=vidC&lc=Ugx123';
  win.location.search = '?v=vidC&lc=Ugx123';
  emitWin('yt-page-data-fetched', {
    detail: { pageData: { url: '/watch?v=vidC&lc=Ugx123', response: makeResp('TOK_C') } },
  });
  assert.equal(calls.length, 2);

  // 5. Synchronous auth flush after playing already fired includes all headers after Authorization
  const calls2 = [];
  const docL2 = new Map();
  const win2 = {
    location: { href: 'https://www.youtube.com/watch?v=vidD', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=vidD' },
    ytcfg: { data_: { LOGGED_IN: true, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } } } },
    ytInitialData: makeResp('TOK_D'),
    Response: globalThis.Response,
    addEventListener() {},
  };
  const h2 = installWatchTurbo({
    win: win2,
    doc: { addEventListener: (t, fn) => docL2.set(t, fn) },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: (u, init) => { calls2.push(init?.headers || {}); return Promise.resolve(new Response('{}', { status: 200 })); },
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout() {},
      requestIdleCallback: (fn) => { fn(); return 1; },
    },
  });
  docL2.get('playing')({ target: { tagName: 'VIDEO', closest: () => null } });
  assert.equal(calls2.length, 0);
  h2.captureFromFetch('/youtubei/v1/guide', {
    headers: { Authorization: 'SAPISIDHASH sync', 'X-Goog-AuthUser': '2', 'X-Origin': 'https://www.youtube.com' },
  });
  assert.equal(calls2.length, 1);
  assert.equal(calls2[0].authorization, 'SAPISIDHASH sync');
  assert.equal(calls2[0]['x-goog-authuser'], '2');
  assert.equal(calls2[0]['x-origin'], 'https://www.youtube.com');
});

test('regression: browse extractors block query-param collisions, verify commandMetadata url, and support Wiz a._data /@handle links', () => {
  // Static routes with query strings (e.g. ?bp= tabs) must return null instead of colliding with unparameterized browseId
  assert.equal(extractBrowseTarget('https://www.youtube.com/feed/trending?bp=4gINGgt5dG1hX2NoYXJ0cw%3D%3D'), null);
  assert.equal(extractBrowseTarget('https://www.youtube.com/feed/storefront?bp=ogUCKAI%3D'), null);
  assert.equal(extractBrowseTarget('https://www.youtube.com/?bp=abc'), null);
  assert.equal(extractBrowseTarget('https://www.youtube.com/channel/UCabc123_-?sub_confirmation=1'), null);
  assert.equal(extractBrowseTarget('https://www.youtube.com/playlist?list=PL42&playnext=1'), null);
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/feed/storefront'), { browseId: 'FEstorefront' });

  // canonicalBaseUrl without query string must NOT match anchor that HAS a query string
  const noQueryCanon = {
    href: 'https://www.youtube.com/playlist?list=PL2',
    data: { navigationEndpoint: { browseEndpoint: { browseId: 'VLPL1', canonicalBaseUrl: '/playlist' } } },
  };
  assert.deepEqual(extractBrowseTargetFromAnchor(noQueryCanon), { browseId: 'VLPL2' });

  // Recycled ytd-guide-entry-renderer whose commandMetadata URL mismatches anchor.href must be rejected
  const recycledGuide = {
    href: 'https://www.youtube.com/feed/subscriptions',
    closest: (sel) =>
      sel.includes('ytd-guide-entry-renderer')
        ? {
            data: {
              navigationEndpoint: {
                browseEndpoint: { browseId: 'FEhistory' },
                commandMetadata: { webCommandMetadata: { url: '/feed/history' } },
              },
            },
          }
        : null,
  };
  assert.deepEqual(extractBrowseTargetFromAnchor(recycledGuide), { browseId: 'FEsubscriptions' });

  // Wiz/CoW Home yt-lockup-view-model channel link using anchor._data.browseEndpoint
  const wizChannel = {
    href: 'https://www.youtube.com/@FlavorNostalgia',
    _data: { browseEndpoint: { browseId: 'UC9VbclDBCTPprd223zbDKeg', canonicalBaseUrl: '/@FlavorNostalgia' } },
  };
  assert.deepEqual(extractBrowseTargetFromAnchor(wizChannel), { browseId: 'UC9VbclDBCTPprd223zbDKeg' });

  // Wiz anchor._data without canonicalBaseUrl is rejected (requireCanonicalMatch = true)
  assert.equal(
    extractBrowseTargetFromAnchor({
      href: 'https://www.youtube.com/@FlavorNostalgia',
      _data: { browseEndpoint: { browseId: 'UC9VbclDBCTPprd223zbDKeg' } },
    }),
    null
  );
});

test('regression: streaming /get_watch cancels oversized streams (>8 MiB), respects AbortSignal, propagates mid-stream errors, cancels on updateConfig, and skips comment scan when disabled', async () => {
  const docListeners = new Map();
  let mode = 'oversized';
  let oversizedCancelled = false;
  let abortSrcCancelled = false;
  let cfgSrcCancelled = false;
  let errCtrl = null;
  let abortCtrlSrc = null;
  let staleBodyCancelled = false;
  let resolveStale = null;
  let resolveNoCom = null;
  let noComCtrl = null;
  let gwCalls = 0;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    DOMException: globalThis.DOMException,
    addEventListener() {},
  };

  const baseFetch = (url, init) => {
    if (init?.signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    if (String(url).includes('/get_watch')) {
      gwCalls += 1;
      if (mode === 'oversized') {
        return Promise.resolve(new Response(new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(5 * 1024 * 1024));
            c.enqueue(new Uint8Array(4 * 1024 * 1024)); // > 8 MiB
          },
          cancel() { oversizedCancelled = true; },
        }), { status: 200 }));
      }
      if (mode === 'abort') {
        return Promise.resolve(new Response(new ReadableStream({
          start(c) { abortCtrlSrc = c; c.enqueue(enc.encode('{"part":1}')); },
          cancel() { abortSrcCancelled = true; },
        }), { status: 200 }));
      }
      if (mode === 'miderr') {
        return Promise.resolve(new Response(new ReadableStream({
          start(c) { errCtrl = c; c.enqueue(enc.encode('{"part":1}')); },
        }), { status: 200 }));
      }
      if (mode === 'cfg') {
        return Promise.resolve(new Response(new ReadableStream({
          start(c) { c.enqueue(enc.encode('{"part":1}')); },
          cancel() { cfgSrcCancelled = true; },
        }), { status: 200 }));
      }
      if (mode === 'stale') {
        return new Promise((r) => { resolveStale = r; });
      }
      if (mode === 'nocom') {
        return new Promise((r) => { resolveNoCom = r; });
      }
      if (mode === 'fresh') {
        return Promise.resolve(new Response('{"fresh":1}', { status: 200 }));
      }
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  };
  win.fetch = baseFetch;

  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const preconnects = [];
  const handle = installWatchTurbo({
    win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config,
    stats,
    natives: { setTimeout, clearTimeout },
    onPreconnectOrigin: (o) => preconnects.push(o),
  });

  // 1. Oversized (>8 MiB) immediately cancels reader and falls back cleanly
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=bigVid01', target: '', hasAttribute: () => false }) } });
  await wait(95);
  assert.equal(oversizedCancelled, true);
  mode = 'fresh';
  const bigRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bigVid01' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bigVid01' } }) }]
  );
  assert.equal(await bigRes.text(), '{"fresh":1}');

  // 2. Pre-aborted signal does NOT consume cached/in-flight response; mid-stream abort errors stream & cancels upstream
  mode = 'abort';
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=abVid02', target: '', hasAttribute: () => false }) } });
  await wait(85);
  const preAc = new AbortController();
  preAc.abort();
  await assert.rejects(
    handle.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', signal: preAc.signal, body: JSON.stringify({ playerRequest: { videoId: 'abVid02' } }) },
      '/youtubei/v1/get_watch',
      baseFetch,
      win,
      ['/youtubei/v1/get_watch', { method: 'POST', signal: preAc.signal, body: JSON.stringify({ playerRequest: { videoId: 'abVid02' } }) }]
    ),
    { name: 'AbortError' }
  );

  // Now claim with live AbortController and abort mid-stream
  const liveAc = new AbortController();
  const abRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', signal: liveAc.signal, body: JSON.stringify({ playerRequest: { videoId: 'abVid02' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', signal: liveAc.signal, body: JSON.stringify({ playerRequest: { videoId: 'abVid02' } }) }]
  );
  const abReader = abRes.body.getReader();
  const firstAb = await abReader.read();
  assert.equal(firstAb.done, false);
  liveAc.abort(new DOMException('Navigated away', 'AbortError'));
  await assert.rejects(abReader.read(), { name: 'AbortError' });
  await wait(15);
  assert.equal(abortSrcCancelled, true);
  assert.ok(abortCtrlSrc);

  // 3. Mid-stream upstream error propagates to claimed consumer stream
  mode = 'miderr';
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=errVid03', target: '', hasAttribute: () => false }) } });
  await wait(85);
  const errRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'errVid03' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'errVid03' } }) }]
  );
  const errReader = errRes.body.getReader();
  await errReader.read();
  errCtrl.error(new TypeError('network drop'));
  await assert.rejects(errReader.read(), { message: 'network drop' });

  // 4. updateConfig({ warpWatchPrefetch: false }) cancels unclaimed streaming reader
  mode = 'cfg';
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=cfgVid04', target: '', hasAttribute: () => false }) } });
  await wait(85);
  config.warpWatchPrefetch = false;
  handle.updateConfig();
  await wait(15);
  assert.equal(cfgSrcCancelled, true);
  config.warpWatchPrefetch = true;
  handle.updateConfig();

  // 5. Pre-headers stale generation cancels response body immediately on arrival
  mode = 'stale';
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=staleVid05', target: '', hasAttribute: () => false }) } });
  await wait(80);
  handle.pruneExpiredCaches(true);
  resolveStale(new Response(new ReadableStream({ cancel() { staleBodyCancelled = true; } }), { status: 200 }));
  await wait(15);
  assert.equal(staleBodyCancelled, true);

  // 6. When warpCommentsPrefetch is false, tapGetWatchClone skips comment scanning and stops after 2 origins
  config.warpCommentsPrefetch = false;
  handle.updateConfig();
  mode = 'nocom';
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=noCom06', target: '', hasAttribute: () => false }) } });
  await wait(80);
  const noComP = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'noCom06' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'noCom06' } }) }]
  );
  resolveNoCom(new Response(new ReadableStream({ start(c) { noComCtrl = c; } }), { status: 200 }));
  const noComRes = await noComP;
  noComCtrl.enqueue(enc.encode('{"a":"https://rr8---sn-a.googlevideo.com/v","b":"https://rr9---sn-a.googlevideo.com/v"}'));
  await wait(15);
  assert.deepEqual(preconnects, ['https://rr8---sn-a.googlevideo.com', 'https://rr9---sn-a.googlevideo.com']);
  noComCtrl.enqueue(enc.encode('{"continuationCommand":{"token":"SHOULD_NOT_FETCH"},"sectionIdentifier":"comment-item-section"}'));
  noComCtrl.close();
  assert.ok((await noComRes.text()).includes('SHOULD_NOT_FETCH'));
  assert.equal(stats.commentsPrefetched, 0);
  assert.ok(gwCalls >= 6);
});

test('regression: mid-stream /get_watch claim releases activePrefetches slot so Chunk 2 comments prefetch is not starved', async () => {
  const docListeners = new Map();
  let vid1Ctrl = null;
  let resolveOtherBrowse = null;
  const nextCalls = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: { web_streaming_watch: true } } },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextDecoder: globalThis.TextDecoder,
    addEventListener() {},
  };
  const baseFetch = (url, init) => {
    const u = String(url);
    if (u.includes('/browse')) {
      return new Promise((r) => { resolveOtherBrowse = r; });
    }
    if (u.includes('/get_watch')) {
      return Promise.resolve(new Response(new ReadableStream({
        start(c) {
          vid1Ctrl = c;
          c.enqueue(enc.encode('[{"playerResponse":{"url":"https://rr1---sn-slot.googlevideo.com/v"}}'));
        },
      }), { status: 200 }));
    }
    if (u.includes('/next')) {
      nextCalls.push(init?.body || '');
      return Promise.resolve(new Response('{"comments":["ok"]}', { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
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

  // Occupy slot 1 with an in-flight /browse prefetch
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/feed/subscriptions', target: '', hasAttribute: () => false }) } });
  await wait(90);
  // Occupy slot 2 with a streaming /get_watch prefetch (activePrefetches === 2)
  docListeners.get('pointerover')({ target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=slotVid1', target: '', hasAttribute: () => false }) } });
  await wait(85);

  // Claim /get_watch mid-stream -> must release its speculative slot so activePrefetches drops to 1 (< maxActive=2)
  const claimed = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'slotVid1' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'slotVid1' } }) }]
  );
  // Emit Chunk 2 with comments token while /browse prefetch is STILL in flight
  vid1Ctrl.enqueue(enc.encode(',{"continuationCommand":{"token":"SLOT_COM_TOK"},"sectionIdentifier":"comment-item-section"}]'));
  vid1Ctrl.close();
  assert.ok((await claimed.text()).includes('SLOT_COM_TOK'));
  await wait(20);
  assert.equal(nextCalls.length, 1);
  assert.ok(nextCalls[0].includes('SLOT_COM_TOK'));
  assert.equal(stats.commentsPrefetched, 1);
  resolveOtherBrowse(new Response('{}', { status: 200 }));
});

test('regression: rootless DCL cleanup, cdnPreconnect re-enable, SVG pointerover filter, enabled=false externalFullscreen restore, and prototype customElements.define restore', () => {
  // 1. whenDocRootReady disconnects observer on rootless DOMContentLoaded
  let dclDisconnected = 0;
  let dclHandler = null;
  const rootlessListeners = new Map();
  whenDocRootReady(
    {
      head: null,
      documentElement: null,
      addEventListener(t, fn) { rootlessListeners.set(t, fn); if (t === 'DOMContentLoaded') dclHandler = fn; },
      removeEventListener(t, fn) { if (rootlessListeners.get(t) === fn) rootlessListeners.delete(t); },
    },
    { MutationObserver: class { observe() {} disconnect() { dclDisconnected += 1; } } },
    () => { throw new Error('must not run on null root'); }
  );
  dclHandler();
  assert.equal(dclDisconnected, 1);
  assert.equal(rootlessListeners.size, 0);

  // 2. page-load-accelerator injects static CDN preconnects when cdnPreconnect toggled true at runtime
  const links = [];
  const plaCfg = { ...DEFAULT_CONFIG, cdnPreconnect: false };
  const plaStats = createStats();
  const pla = installPageLoadAccelerator({
    win: { location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com' } },
    doc: { head: { appendChild: (el) => links.push(el) }, createElement: () => ({}), addEventListener() {} },
    config: plaCfg,
    stats: plaStats,
    natives: { setTimeout, clearTimeout },
  });
  assert.equal(links.length, 0);
  plaCfg.cdnPreconnect = true;
  pla.updateConfig(new Set(['cdnPreconnect']));
  assert.equal(links.length, 6);

  // 3. media-optimizer skips closest() for SVGAnimatedString non-ytp targets
  const docL = new Map();
  installMediaOptimizer({
    win: {},
    doc: { addEventListener: (t, fn) => docL.set(t, fn) },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setInterval: () => 1 },
  });
  let svgClosest = 0;
  docL.get('pointerover')({
    target: { className: { baseVal: 'yt-icon-shape' }, closest: () => { svgClosest += 1; return null; } },
  });
  assert.equal(svgClosest, 0);
  docL.get('pointerover')({
    target: { className: { baseVal: 'ytp-heat-map-path' }, closest: () => { svgClosest += 1; return null; } },
  });
  assert.equal(svgClosest, 1);

  // 4. ytcfg-patcher restores externalFullscreen when enabled=false or patchYtcfg=false, and sets web_tracing_max_spans_per_page=0
  const wp = { externalFullscreen: true, serializedExperimentFlags: '' };
  const store = { EXPERIMENT_FLAGS: {}, WEB_PLAYER_CONTEXT_CONFIGS: { watch: wp } };
  const yCfg = { ...DEFAULT_CONFIG };
  const ytH = installYtcfgPatcher({ win: { ytcfg: { d: () => store, set() {} } }, config: yCfg, stats: createStats() });
  assert.equal(wp.externalFullscreen, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_tracing_max_spans_per_page, 0);
  yCfg.enabled = false;
  ytH.updateConfig();
  assert.equal(wp.externalFullscreen, true);
  yCfg.enabled = true;
  ytH.updateConfig();
  assert.equal(wp.externalFullscreen, false);
  yCfg.patchYtcfg = false;
  ytH.updateConfig();
  assert.equal(wp.externalFullscreen, true);

  // 5. polymer-optimizer deletes own define property when inherited from prototype and preserves arg count
  const argCounts = [];
  class ProtoCE {
    get() { return null; }
    define() { argCounts.push(arguments.length); }
  }
  const protoCe = new ProtoCE();
  installPolymerOptimizer({ win: { customElements: protoCe }, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  assert.equal(Object.prototype.hasOwnProperty.call(protoCe, 'define'), true);
  protoCe.define('tp-yt-paper-ripple', class {});
  protoCe.define('ytd-shorts', class {}, { extends: 'div' });
  protoCe.define('ytd-reel-video-renderer', class {});
  protoCe.define('ytd-shorts-carousel', class {});
  protoCe.define('yt-image', class {});
  protoCe.define('yt-thumbnail-view-model', class {});
  assert.equal(Object.prototype.hasOwnProperty.call(protoCe, 'define'), false);
  assert.equal(protoCe.define, ProtoCE.prototype.define);
  assert.deepEqual(argCounts, [2, 3, 2, 2, 2, 2]);
});
