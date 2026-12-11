import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { enqueueMicrotask, forEachHeader } from '../src/core/dom-helpers.js';
import {
  extractDeferredHomeRichGridItems,
  ptExtractThumbListFromItem,
  stripAdsFromFeedData,
  trimInitialDataObject,
} from '../src/core/payload-trimmer/feed-ads.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';
import { plaIsSafeStaticAssetUrl } from '../src/core/page-load-accelerator/cold-preload.js';
import { installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeHomeFeedData(cardCount = 31) {
  const contents = [];
  for (let i = 0; i < cardCount; i++) {
    contents.push({
      richItemRenderer: {
        content: {
          lockupViewModel: {
            contentId: `vid_${i}`,
            contentImage: {
              thumbnailViewModel: {
                image: { sources: [{ url: `https://i.ytimg.com/vi/vid_${i}/hq720.jpg`, width: 720 }] },
              },
            },
          },
        },
      },
    });
  }
  contents.push({
    continuationItemRenderer: {
      continuationEndpoint: { continuationCommand: { token: 'home_cont_tok_123' } },
    },
  });
  return {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: { richGridRenderer: { contents } },
            },
          },
        ],
      },
    },
  };
}

test('D1: manifest.json uses document_end for core-deferred.js and isolates live-chat.css to live_chat* frames', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'));
  const deferred = manifest.content_scripts.find((cs) => Array.isArray(cs.js) && cs.js.includes('core-deferred.js'));
  assert.ok(deferred);
  assert.equal(deferred.run_at, 'document_end');
  assert.equal(deferred.all_frames, false);

  const mainCss = manifest.content_scripts.find((cs) => Array.isArray(cs.css) && cs.css.includes('content.css'));
  assert.ok(mainCss);
  assert.equal(mainCss.all_frames, false);
  assert.equal(mainCss.run_at, 'document_start');

  const chatCss = manifest.content_scripts.find((cs) => Array.isArray(cs.css) && cs.css.includes('live-chat.css'));
  assert.ok(chatCss);
  assert.equal(chatCss.all_frames, true);
  assert.equal(chatCss.run_at, 'document_start');
  assert.equal(chatCss.world, undefined);
  assert.ok(chatCss.matches.some((m) => m.includes('live_chat')));

  const liveChatCssText = fs.readFileSync(path.join(ROOT, 'extension/live-chat.css'), 'utf8');
  assert.ok(liveChatCssText.includes('yt-live-chat-renderer'));
  assert.ok(liveChatCssText.includes('data-ytho-notrans'));
  assert.ok(liveChatCssText.includes('data-ytho-noblur'));
  assert.equal(liveChatCssText.includes('ytd-rich-item-renderer'), false);
});

test('D2: Home initialData & SPA trimming strip ads without slicing richGridRenderer.contents in-place (preserves immediate LCP paint)', () => {
  // 1. Pure unit contract unchanged
  const pureData = makeHomeFeedData(31);
  stripAdsFromFeedData(pureData, { ...DEFAULT_CONFIG });
  assert.equal(pureData.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 32);

  const pureTrimData = makeHomeFeedData(31);
  trimInitialDataObject(pureTrimData, { ...DEFAULT_CONFIG });
  assert.equal(pureTrimData.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 32);

  // 2. Opt-in helper still slices cleanly when invoked directly
  const helperData = makeHomeFeedData(31);
  const plan = extractDeferredHomeRichGridItems(helperData, 8);
  assert.ok(plan);
  assert.equal(plan.contents.length, 9);
  assert.ok(plan.contents[8].continuationItemRenderer);
  assert.equal(plan.deferred.length, 23);

  // 3. Live DOM processInitialData preserves all 31 cards + continuation without tearing down rows during paint
  const initialData = makeHomeFeedData(31);
  const gridContentsRef = initialData.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
  const doc = {
    readyState: 'loading',
    head: { children: [], appendChild() {} },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', protocol: 'https:' },
    customElements: {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const natives = {
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    setTimeout: () => 1,
    clearTimeout() {},
  };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  win.ytInitialData = initialData;
  assert.equal(gridContentsRef.length, 32, 'All 31 cards + 1 continuation remain intact for zero-regression LCP');
  assert.ok(gridContentsRef[31].continuationItemRenderer);
});

test('D3: static asset preloader persists ytho:static_assets_v1, preloads at document_start, immediate on /watch, idle post-load on /', () => {
  assert.equal(plaIsSafeStaticAssetUrl('/s/player/abc123/base.js', '/s/player/', '.js'), true);
  assert.equal(plaIsSafeStaticAssetUrl('/s/desktop/xyz999/jsbin/desktop_polymer.vflset/desktop_polymer.js', '/s/desktop/', '.js'), true);
  assert.equal(plaIsSafeStaticAssetUrl('https://evil.example/s/player/a/base.js', '/s/player/', '.js'), false);
  assert.equal(plaIsSafeStaticAssetUrl('/s/player/abc/base.css', '/s/player/', '.js'), false);

  const lsStore = new Map();
  const localStorage = {
    getItem: (k) => lsStore.get(k) ?? null,
    setItem: (k, v) => lsStore.set(k, String(v)),
  };

  // Seed cache for warm boot on /watch
  lsStore.set(
    'ytho:static_assets_v1',
    JSON.stringify({
      playerJs: '/s/player/aa11bb22/player_ias.vflset/en_US/base.js',
      playerCss: '/s/player/aa11bb22/www-player.css',
      polymerJs: '/s/desktop/dd33ee44/jsbin/desktop_polymer.vflset/desktop_polymer.js',
      ts: Date.now(),
    })
  );

  const appended = [];
  const docWatch = {
    readyState: 'loading',
    head: {
      children: [],
      appendChild(el) {
        appended.push(el);
      },
    },
    scripts: [],
    createElement: () => ({ rel: '', as: '', href: '', fetchPriority: '', setAttribute() {} }),
    addEventListener() {},
  };
  const winWatch = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch', protocol: 'https:' },
    localStorage,
    addEventListener() {},
  };
  const natives = { setTimeout: () => 1, clearTimeout() {}, requestIdleCallback: null };

  installPageLoadAccelerator({ win: winWatch, doc: docWatch, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });

  const preloads = appended.filter((el) => el.rel === 'preload');
  assert.equal(preloads.length, 3);
  assert.equal(preloads[0].as, 'script');
  assert.equal(preloads[0].href, '/s/desktop/dd33ee44/jsbin/desktop_polymer.vflset/desktop_polymer.js');
  assert.equal(preloads[0].fetchPriority, 'high');
  assert.equal(preloads[1].as, 'script');
  assert.equal(preloads[1].href, '/s/player/aa11bb22/player_ias.vflset/en_US/base.js');
  assert.equal(preloads[1].fetchPriority, '');
  assert.equal(preloads[2].as, 'style');
  assert.equal(preloads[2].href, '/s/player/aa11bb22/www-player.css');
  assert.equal(preloads[2].fetchPriority, 'high');

  // Non-media route (/): onPlayerAssetsDiscovered schedules post-load idle warmup (highPriority=false) + DCL scans polymer script
  lsStore.clear();
  const homeAppended = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const idleCbs = [];
  const docHome = {
    readyState: 'loading',
    head: {
      children: [],
      appendChild(el) {
        homeAppended.push(el);
      },
    },
    scripts: [
      { getAttribute: () => 'https://www.youtube.com/s/desktop/ff5566/jsbin/desktop_polymer.vflset/desktop_polymer.js' },
    ],
    createElement: () => ({ rel: '', as: '', href: '', fetchPriority: '', setAttribute() {} }),
    addEventListener(t, fn) {
      const list = docListeners.get(t) || [];
      list.push(fn);
      docListeners.set(t, list);
    },
  };
  const winHome = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', protocol: 'https:' },
    localStorage,
    addEventListener(t, fn) {
      const list = winListeners.get(t) || [];
      list.push(fn);
      winListeners.set(t, list);
    },
  };
  const delayTimers = [];
  const homeHandle = installPageLoadAccelerator({
    win: winHome,
    doc: docHome,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      requestIdleCallback: (cb) => {
        idleCbs.push(cb);
        return idleCbs.length;
      },
      cancelIdleCallback() {},
      setTimeout: (fn, ms) => {
        delayTimers.push({ fn, ms });
        return delayTimers.length;
      },
      clearTimeout() {},
    },
  });

  homeHandle.onPlayerAssetsDiscovered('/s/player/new999/base.js', '/s/player/new999/www-player.css');
  assert.equal(homeAppended.filter((el) => el.rel === 'preload').length, 0, 'Must not preload player assets before window.load on /');

  // Trigger DOMContentLoaded -> 260ms delay -> rIC (+ polymerJs scanned & persisted)
  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
  assert.equal(idleCbs.length, 0, 'Must delay 260ms after DOMContentLoaded before arming idle player warmup');
  const postDclTimer = delayTimers.find((t) => t.ms === 260);
  assert.ok(postDclTimer, 'Must schedule 260ms post-DCL delay timer');
  postDclTimer.fn();
  assert.equal(idleCbs.length, 1);
  idleCbs[0]();

  const homePreloads = homeAppended.filter((el) => el.rel === 'preload');
  assert.equal(homePreloads.length, 2);
  assert.equal(homePreloads[0].href, '/s/player/new999/base.js');
  assert.equal(homePreloads[0].fetchPriority, '');
  assert.equal(homePreloads[1].href, '/s/player/new999/www-player.css');

  const saved = JSON.parse(lsStore.get('ytho:static_assets_v1'));
  assert.equal(saved.playerJs, '/s/player/new999/base.js');
  assert.equal(saved.playerCss, '/s/player/new999/www-player.css');
  assert.equal(saved.polymerJs, '/s/desktop/ff5566/jsbin/desktop_polymer.vflset/desktop_polymer.js');
});

test('D4: warmMediaOrigin fires deduplicated no-cors /generate_204 on googlevideo.com origins (max 6, respects saveData)', () => {
  const fetchCalls = [];
  const ctx = {
    win: {
      location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch', protocol: 'https:' },
      navigator: { connection: { saveData: false } },
      addEventListener() {},
    },
    doc: {
      readyState: 'complete',
      head: { appendChild() {}, children: [] },
      createElement: () => ({ rel: '', href: '', setAttribute() {} }),
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch(url, opts) {
        fetchCalls.push({ url, opts });
        return Promise.resolve();
      },
      setTimeout: () => 1,
      clearTimeout() {},
    },
  };

  const handle = installPageLoadAccelerator(ctx);
  assert.equal(typeof ctx.onWarmMediaOrigin, 'function');

  handle.warmMediaFromResp({
    streamingData: {
      adaptiveFormats: [
        { url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=248', mimeType: 'video/webm' },
        { url: 'https://rr2---sn-test.googlevideo.com/videoplayback?itag=251', mimeType: 'audio/webm' },
      ],
    },
  });

  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].url, 'https://rr1---sn-test.googlevideo.com/generate_204');
  assert.deepEqual(fetchCalls[0].opts, { mode: 'no-cors', credentials: 'omit', cache: 'no-store' });

  // Deduplicated within 45s TTL
  ctx.onWarmMediaOrigin('https://rr1---sn-test.googlevideo.com');
  assert.equal(fetchCalls.length, 2);

  // Non-googlevideo origin does not fire /generate_204
  ctx.onWarmMediaOrigin('https://example.com');
  assert.equal(fetchCalls.length, 2);

  // saveData=true suppresses fetch
  ctx.win.navigator.connection.saveData = true;
  ctx.onWarmMediaOrigin('https://rr3---sn-test.googlevideo.com');
  assert.equal(fetchCalls.length, 2);
});

test('D5: font-defer never touches localStorage and defers warm Google Fonts unless link.sheet exists', () => {
  let lsCalled = false;
  const deferrer = createGoogleFontDeferrer({
    win: {
      location: { href: 'https://www.youtube.com/' },
      localStorage: {
        getItem() { lsCalled = true; return null; },
        setItem() { lsCalled = true; },
      },
    },
    doc: { readyState: 'loading' },
    config: { ...DEFAULT_CONFIG },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });

  const link = {
    tagName: 'LINK',
    rel: 'stylesheet',
    media: '',
    sheet: null,
    getAttribute: (k) => (k === 'href' ? 'https://fonts.googleapis.com/css2?family=Roboto' : null),
    setAttribute() {},
    addEventListener() {},
  };
  assert.equal(deferrer.inspectNode(link), true);
  assert.equal(link.media, 'print');
  assert.equal(lsCalled, false);
});

test('D6: ptExtractThumbListFromItem extracts 2026 collectionThumbnailViewModel and shortsLockupViewModel sources', () => {
  const collectionItem = {
    richItemRenderer: {
      content: {
        lockupViewModel: {
          contentImage: {
            collectionThumbnailViewModel: {
              primaryThumbnail: {
                thumbnailViewModel: {
                  image: { sources: [{ url: 'https://i.ytimg.com/vi/pl1/hqdefault.jpg', width: 480 }] },
                },
              },
            },
          },
        },
      },
    },
  };
  assert.equal(ptExtractThumbListFromItem(collectionItem)?.[0]?.url, 'https://i.ytimg.com/vi/pl1/hqdefault.jpg');

  const shortsItem = {
    richItemRenderer: {
      content: {
        shortsLockupViewModel: {
          thumbnail: { sources: [{ url: 'https://i.ytimg.com/vi/sh1/oar2.jpg', width: 405 }] },
        },
      },
    },
  };
  assert.equal(ptExtractThumbListFromItem(shortsItem)?.[0]?.url, 'https://i.ytimg.com/vi/sh1/oar2.jpg');
});

test('D7: SpiderMonkey hot-paths (enqueueMicrotask, forEachHeader, hyperShieldParse, hyperXhrOpen, dnr-telemetry.json, cfg digest parity)', async () => {
  // enqueueMicrotask
  let ran = false;
  await new Promise((resolve) => {
    enqueueMicrotask(globalThis, () => {
      ran = true;
      resolve();
    });
  });
  assert.equal(ran, true);

  // forEachHeader on plain object
  const seen = [];
  forEachHeader({ 'X-A': '1', 'X-B': '2' }, (k, v) => seen.push(`${k}:${v}`));
  assert.deepEqual(seen, ['X-A:1', 'X-B:2']);

  // hyperShieldParse handles small non-API JSON without scanning and still catches API objects
  let feedCalls = 0;
  const fakeJson = { parse: JSON.parse, stringify: JSON.stringify };
  const fakeWin = { JSON: fakeJson };
  installShieldRequestHooks(
    {
      win: fakeWin,
      config: { ...DEFAULT_CONFIG },
      onFeedParsed: () => { feedCalls += 1; },
      onWatchNextParsed: () => {},
      onMenuParsed: () => {},
    },
    {
      isActiveForCurrentPage: () => true,
      maybePatchObject: (o) => o,
      handleParsedResponse: () => {},
      patchedObjects: new WeakSet(),
    }
  );
  const plain = fakeJson.parse('{"alpha":"beta","gamma":1234567890}');
  assert.equal(plain.alpha, 'beta');
  assert.equal(feedCalls, 0);
  fakeJson.parse('{"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[]}}}');
  assert.equal(feedCalls, 1);

  // hyperXhrOpen fast-exits static CDN hosts
  const opened = [];
  function MockXhr() {}
  MockXhr.prototype.open = function open(m, u) { opened.push(u); };
  MockXhr.prototype.send = function send() {};
  installTelemetrySilencer({
    win: {
      location: { href: 'https://www.youtube.com/' },
      XMLHttpRequest: MockXhr,
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
  });
  const xhr = new MockXhr();
  xhr.open('GET', 'https://i.ytimg.com/vi/abc/hq720.jpg');
  xhr.open('GET', 'https://www.gstatic.com/youtube/img/favicon.ico');
  assert.equal(opened.length, 2);

  // dnr-telemetry.json uses urlFilter (no regexFilter) and adds ||google.com/pagead/
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/dnr-telemetry.json'), 'utf8'));
  assert.equal(rules.some((r) => Boolean(r.condition.regexFilter)), false, 'No regexFilter rules should remain');
  const googlePagead = rules.find((r) => r.condition.urlFilter === '||google.com/pagead/');
  assert.ok(googlePagead);
  assert.deepEqual(googlePagead.condition.initiatorDomains, ['youtube.com', 'www.youtube.com', 'm.youtube.com']);

  // bootstrap.js & bridge.js compute identical config digests
  const attrs = new Map();
  const bootWin = {
    top: null,
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', protocol: 'https:' },
    document: {
      readyState: 'complete',
      documentElement: {
        setAttribute: (k, v) => attrs.set(k, v),
        getAttribute: (k) => attrs.get(k) ?? null,
        removeAttribute: (k) => attrs.delete(k),
        style: { setProperty() {}, removeProperty() {} },
      },
      head: { appendChild() {}, children: [] },
      createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
  };
  bootWin.top = bootWin;
  bootHyperOpt(bootWin, { skipDeferred: true });
  const bootDigest = attrs.get('data-ytho-cfg');
  assert.ok(bootDigest && bootDigest.length > 0);

  // Run bridge.js in a sandbox and verify it skips SYNC_STORED_CONFIG when digest matches
  let syncedToMain = false;
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'extension/bridge.js'), 'utf8');
  const bridgeWin = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(ev) {
      if (ev.type === 'yt-hyperopt:cmd') syncedToMain = true;
    },
  };
  const bridgeSandbox = {
    window: bridgeWin,
    document: {
      documentElement: {
        getAttribute: (k) => (k === 'data-ytho-ready' ? '1' : k === 'data-ytho-cfg' ? bootDigest : null),
      },
    },
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    browser: {
      storage: {
        local: {
          get: () => Promise.resolve({ ytHyperOptConfig: { ...DEFAULT_CONFIG } }),
        },
        onChanged: { addListener() {} },
      },
      runtime: { onMessage: { addListener() {} } },
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    Promise,
    Object,
    Array,
    Map,
    Math,
    String,
    JSON,
  };
  bridgeSandbox.globalThis = bridgeSandbox;
  vm.runInNewContext(bridgeSrc, bridgeSandbox);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(syncedToMain, false, 'bridge.js digest must match bootstrap.js digest and skip redundant SYNC_STORED_CONFIG');
});

test('D8: cold Home isFeedHeroImgReady waits when !img until hero loads or 1400ms cap, and allows empty complete feed', () => {
  const appended = [];
  const docListeners = new Map();
  const timers = [];
  const idleCbs = [];
  let heroImg = null;
  let cards = [{ tagName: 'YTD-RICH-ITEM-RENDERER' }];
  const doc = {
    readyState: 'loading',
    head: { children: [], appendChild: (el) => appended.push(el) },
    scripts: [],
    querySelector: (sel) => (sel.includes('img') ? heroImg : null),
    querySelectorAll: () => cards,
    createElement: () => ({ rel: '', as: '', href: '', fetchPriority: '', setAttribute() {} }),
    addEventListener(t, fn) {
      const list = docListeners.get(t) || [];
      list.push(fn);
      docListeners.set(t, list);
    },
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', protocol: 'https:' },
    addEventListener() {},
  };
  const pla = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
      requestIdleCallback: (cb) => { idleCbs.push(cb); return idleCbs.length; },
      cancelIdleCallback() {},
    },
  });

  timers.length = 0; // drop cold-home guide-gate safety timers
  pla.onPlayerAssetsDiscovered('/s/player/cold1/base.js', '/s/player/cold1/www-player.css');
  doc.readyState = 'interactive';
  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
  timers.splice(0, timers.length, ...timers.filter((t) => t.ms === 260)); // ignore guide-gate timers
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 260);

  // !img while interactive must NOT fire idle warmup yet (re-polls at 80ms)
  timers[0].fn();
  assert.equal(idleCbs.length, 0, 'must not preload base.js when !img before complete/cap');
  assert.equal(timers[timers.length - 1].ms, 80);

  // Empty feed after doc.readyState === complete unlocks warmup immediately
  doc.readyState = 'complete';
  cards = [];
  timers[timers.length - 1].fn();
  assert.equal(idleCbs.length, 1, 'empty complete feed unlocks idle player warmup');
});

test('D9: preloadWatchPoster skips duplicate when SSR <head> already preloads Watch poster image', () => {
  const appended = [];
  const doc = {
    readyState: 'loading',
    head: {
      children: [
        { rel: 'preload', as: 'image', href: 'https://i.ytimg.com/vi/dupVid12345/hqdefault.jpg' },
      ],
      appendChild: (el) => appended.push(el),
    },
    createElement: () => ({ rel: '', as: '', href: '', fetchPriority: '', setAttribute() {} }),
    addEventListener() {},
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=dupVid12345', pathname: '/watch', protocol: 'https:' },
    addEventListener() {},
  };
  const pla = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });

  const injected = pla.preloadWatchPoster({
    videoDetails: {
      videoId: 'dupVid12345',
      thumbnail: {
        thumbnails: [
          { url: 'https://i.ytimg.com/vi/dupVid12345/hqdefault.jpg?sqp=abc', width: 480 },
        ],
      },
    },
  });
  assert.equal(injected, false, 'must not inject duplicate Watch poster preload');
  assert.equal(appended.filter((el) => el.rel === 'preload' && el.as === 'image').length, 0);
});

test('D10: warmMediaOriginFromResp warms up to 3 distinct googlevideo origins (fmts[0], mid-res 360-720p, audio)', () => {
  const fetchUrls = [];
  const pla = installPageLoadAccelerator({
    win: {
      location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch', protocol: 'https:' },
      navigator: { connection: { saveData: false } },
      addEventListener() {},
    },
    doc: {
      readyState: 'complete',
      head: { appendChild() {}, children: [] },
      createElement: () => ({ rel: '', href: '', setAttribute() {} }),
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: (url) => { fetchUrls.push(url); return Promise.resolve(); },
      setTimeout: () => 1,
      clearTimeout() {},
    },
  });

  pla.warmMediaFromResp({
    streamingData: {
      adaptiveFormats: [
        { url: 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=399', height: 2160, mimeType: 'video/mp4' },
        { url: 'https://rr2---sn-b.googlevideo.com/videoplayback?itag=135', height: 480, mimeType: 'video/mp4' },
        { url: 'https://rr3---sn-c.googlevideo.com/videoplayback?itag=251', mimeType: 'audio/webm' },
      ],
    },
  });

  assert.deepEqual(fetchUrls, [
    'https://rr1---sn-a.googlevideo.com/generate_204',
    'https://rr2---sn-b.googlevideo.com/generate_204',
    'https://rr3---sn-c.googlevideo.com/generate_204',
  ]);
});

test('D11: font-defer attaches MutationObserver at document_start (SSR font links) when patchYtcfg + instantWatchPaint is enabled', () => {
  let moConstructed = 0;
  const deferrer = createGoogleFontDeferrer({
    win: {
      location: { href: 'https://www.youtube.com/' },
      MutationObserver: class {
        constructor() { moConstructed += 1; }
        observe() {}
        disconnect() {}
      },
    },
    doc: { readyState: 'loading', head: { children: [] }, addEventListener() {} },
    config: { ...DEFAULT_CONFIG, patchYtcfg: true, instantWatchPaint: true },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  deferrer.init();
  assert.equal(moConstructed, 1, 'must observe head so SSR google font links are deferred');
});

test('D12: bootstrap-deferred schedules Phase B off input frame (60ms + rIC) and registers mozfullscreenchange wakeup', () => {
  const winListeners = new Map();
  const timers = [];
  const idleCbs = [];
  let menuAttached = false;
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', protocol: 'https:' },
    addEventListener(t, fn) {
      const list = winListeners.get(t) || [];
      list.push(fn);
      winListeners.set(t, list);
    },
    removeEventListener(t, fn) {
      const list = winListeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };
  const doc = {
    readyState: 'interactive',
    documentElement: { style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, removeAttribute() {} },
    head: { children: [], appendChild() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
      requestIdleCallback: (cb) => { idleCbs.push(cb); return idleCbs.length; },
      cancelIdleCallback() {},
    },
    onDomReady(fn) { fn(); },
  };
  win[Symbol.for('ytho.boot.v1')] = {
    deferredBooted: false,
    wasCompleteAtBoot: false,
    ctx,
    isSubFrame: false,
    isBlankSubFrame: false,
    domReadyFlushed: () => true,
    pageLoad: { attachMenuHeightManager: () => { menuAttached = true; } },
    registerDeferred() {},
  };

  bootHyperOptDeferred(win, { eager: false });
  assert.ok(winListeners.has('mozfullscreenchange'), 'must bind mozfullscreenchange wakeup');

  // First click must NOT run Phase B synchronously inside the input event handler
  const clickListeners = [...(winListeners.get('click') || [])];
  for (const fn of clickListeners) fn();
  assert.equal(menuAttached, false, 'Phase B must not run synchronously inside click handler');

  const phaseBTimer = timers.find((t) => t.ms === 60);
  assert.ok(phaseBTimer, 'must schedule Phase B 60ms off the input frame');
  phaseBTimer.fn();
  assert.ok(idleCbs.length >= 1, 'Phase B timer must schedule rIC');
  idleCbs[idleCbs.length - 1]();
  assert.equal(menuAttached, true, 'Phase B runs once idle callback fires');
});

test('D13: bootstrap-deferred defers Phase B during active scroll/wheel until quiet >=260ms, keeping pagehide synchronous', () => {
  const realNow = Date.now;
  let now = 50_000;
  Date.now = () => now;
  try {
    const winListeners = new Map();
    const timers = [];
    const idleCbs = [];
    let menuAttached = false;
    const removed = [];
    const win = {
      location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch', protocol: 'https:' },
      addEventListener(t, fn) {
        const list = winListeners.get(t) || [];
        list.push(fn);
        winListeners.set(t, list);
      },
      removeEventListener(t, fn) {
        const list = winListeners.get(t);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) {
          list.splice(idx, 1);
          removed.push(t);
        }
      },
    };
    const doc = {
      readyState: 'interactive',
      documentElement: { style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, removeAttribute() {} },
      head: { children: [], appendChild() {} },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    };
    const ctx = {
      win,
      doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: {
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout() {},
        requestIdleCallback: (cb) => { idleCbs.push(cb); return idleCbs.length; },
        cancelIdleCallback() {},
      },
      onDomReady(fn) { fn(); },
    };
    win[Symbol.for('ytho.boot.v1')] = {
      deferredBooted: false,
      wasCompleteAtBoot: false,
      ctx,
      isSubFrame: false,
      isBlankSubFrame: false,
      domReadyFlushed: () => true,
      pageLoad: { attachMenuHeightManager: () => { menuAttached = true; } },
      registerDeferred() {},
    };

    bootHyperOptDeferred(win, { eager: false });

    // First scroll triggers onScrollActivity (+260ms) + onPhaseBWakeup (60ms timer)
    for (const fn of [...(winListeners.get('scroll') || [])]) fn();
    assert.equal(menuAttached, false);
    const t60 = timers.find((t) => t.ms === 60);
    assert.ok(t60, 'must schedule initial 60ms waitScrollQuiet timer');

    // 60ms later, still within 260ms quiet window -> must reschedule for remaining ~200ms, NOT run rIC
    now += 60;
    const beforeIdle = idleCbs.length;
    t60.fn();
    assert.equal(idleCbs.length, beforeIdle, 'must NOT schedule Phase B rIC while scroll is active');
    const tDefer1 = timers[timers.length - 1];
    assert.equal(tDefer1.ms, 200);

    // Another wheel event arrives at +160ms -> extends quiet window by another 260ms
    now += 100;
    for (const fn of [...(winListeners.get('wheel') || [])]) fn();
    now += 100; // now = 50_260, activeScrollUntil = 50_160 + 260 = 50_420 -> rem = 160
    tDefer1.fn();
    assert.equal(idleCbs.length, beforeIdle, 'subsequent wheel event must further defer Phase B');
    const tDefer2 = timers[timers.length - 1];
    assert.equal(tDefer2.ms, 160);

    // Quiet period elapses -> Phase B rIC is scheduled and scroll tracker is detached after install
    now += 160;
    tDefer2.fn();
    assert.equal(idleCbs.length, beforeIdle + 1, 'Phase B rIC must schedule once scroll is quiet >=260ms');
    const removedBeforeInstall = removed.length;
    idleCbs[idleCbs.length - 1]();
    assert.equal(menuAttached, true);
    const removedOnInstall = removed.slice(removedBeforeInstall);
    assert.ok(removedOnInstall.includes('scroll') && removedOnInstall.includes('wheel'), 'Phase B scroll/wheel tracker must be removed once Phase B installs');
  } finally {
    Date.now = realNow;
  }
});
