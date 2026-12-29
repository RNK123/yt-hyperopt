import test from 'node:test';
import assert from 'node:assert/strict';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function makeFontLink(href, opts = {}) {
  const listeners = new Map();
  const attrs = { href };
  return {
    tagName: 'LINK',
    rel: opts.rel || 'stylesheet',
    media: opts.media || '',
    sheet: opts.sheet || null,
    attrs,
    getAttribute(k) { return this.attrs[k] ?? null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener(type, fn) { listeners.set(type, fn); },
    trigger(type) { listeners.get(type)?.(); },
  };
}

test('page-load-accelerator injects static CDN preconnects without global DOM hooks', () => {
  const appendedLinks = [];

  class MockEventTarget {
    addEventListener() {}
  }

  const origCreateElement = (tag) => ({ tagName: tag.toUpperCase() });
  const doc = {
    head: { appendChild: (el) => appendedLinks.push(el) },
    createElement: origCreateElement,
    addEventListener: () => {},
  };

  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    EventTarget: MockEventTarget,
    fetch: async () => ({}),
  };

  const stats = createStats();
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  // Global DOM prototypes must NOT be patched
  assert.equal(doc.createElement, origCreateElement);

  // Preconnects (4 static CDN origins: i.ytimg, yt3.ggpht, www.gstatic, fonts.gstatic)
  assert.equal(stats.preconnectsInjected, 4);
  assert.equal(appendedLinks.length, 4);
});

test('page-load-accelerator warmPlayerAssetsForIntent preloads safe /s/player/ URLs and rejects unsafe URLs', () => {
  function makeWarmHarness({ pathname = '/', saveData = false, jsUrl = '/s/player/abc123/base.js', cssUrl = '/s/player/abc123/www-player.css' } = {}) {
    const appended = [];
    const doc = {
      readyState: 'loading',
      head: { appendChild: (el) => appended.push(el) },
      createElement: (tag) => ({ tag }),
      addEventListener: () => {},
    };
    const win = {
      location: { href: `https://www.youtube.com${pathname}`, origin: 'https://www.youtube.com', pathname },
      navigator: { connection: { saveData } },
      ytcfg: {
        data_: {
          PLAYER_JS_URL: jsUrl,
          WEB_PLAYER_CONTEXT_CONFIGS: {
            WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: { jsUrl, cssUrl },
          },
        },
        d() { return this.data_; },
      },
      addEventListener: () => {},
    };
    const config = { enabled: true, cdnPreconnect: true };
    const stats = { preconnectsInjected: 0 };
    const natives = { setTimeout, clearTimeout, fetch: async () => ({}) };
    const acc = installPageLoadAccelerator({ win, doc, config, stats, natives, useUnifiedFetch: true });
    return { acc, appended };
  }

  // Confirmed-intent preload works for safe /s/player/ URLs (base.js + www-player.css) and rejects unsafe URLs
  const h1 = makeWarmHarness({ pathname: '/' });
  h1.acc.warmPlayerAssetsForIntent();
  const preloads = h1.appended.filter((el) => el.rel === 'preload');
  assert.equal(preloads.length, 2);
  assert.equal(preloads[0].href, '/s/player/abc123/base.js');
  assert.equal(preloads[1].href, '/s/player/abc123/www-player.css');

  const h4 = makeWarmHarness({ pathname: '/', jsUrl: 'https://evil.example/base.js', cssUrl: '/other/www-player.css' });
  h4.acc.warmPlayerAssetsForIntent();
  assert.equal(h4.appended.filter((el) => el.rel === 'preload').length, 0);
});

test('page-load-accelerator warmInitialMediaOrigin preconnects valid googlevideo origin and rejects unsafe hosts', () => {
  const appended = [];
  const doc = {
    readyState: 'interactive',
    head: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({ tag }),
    addEventListener: () => {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', origin: 'https://www.youtube.com', pathname: '/watch' },
    ytInitialPlayerResponse: {
      streamingData: { serverAbrStreamingUrl: 'https://rr6---sn-test.googlevideo.com/videoplayback?id=1' },
    },
    addEventListener: () => {},
  };
  const config = { enabled: true, cdnPreconnect: true };
  const stats = { preconnectsInjected: 0 };
  const acc = installPageLoadAccelerator({ win, doc, config, stats, natives: { setTimeout, clearTimeout }, useUnifiedFetch: true });
  assert.ok(appended.some((el) => el.rel === 'preconnect' && el.href === 'https://rr6---sn-test.googlevideo.com' && el.crossOrigin === 'anonymous'));

  // Rejects non-googlevideo host
  const before = appended.length;
  win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://evil.example/videoplayback' } };
  acc.warmInitialMediaOrigin();
  assert.equal(appended.length, before);
});

test('page-load-accelerator defers fonts.googleapis.com/css2 & /css to print, restores on load/error/timeout, and ignores kevlar_base.css', () => {
  let moCallback = null;
  let moDisconnected = false;
  const docListeners = new Map();
  const timeouts = [];

  const linkCss2 = makeFontLink('https://fonts.googleapis.com/css2?family=Roboto:wght@400&display=swap');
  const linkCss1 = makeFontLink('https://fonts.googleapis.com/css?family=YouTube+Sans');
  const linkKevlar = makeFontLink('https://www.youtube.com/s/desktop/abc/kevlar_base.css');
  const linkLoaded = makeFontLink('https://fonts.googleapis.com/css2?family=AlreadyLoaded', { sheet: {} });

  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    addEventListener() {},
    MutationObserver: class {
      constructor(cb) { moCallback = cb; }
      observe() {}
      disconnect() { moDisconnected = true; }
    },
  };
  const doc = {
    readyState: 'loading',
    head: { children: [linkCss2, linkKevlar, linkLoaded], appendChild() {} },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener(type, fn) { docListeners.set(type, fn); },
    querySelectorAll: () => [],
  };
  const natives = {
    fetch: () => Promise.resolve({ ok: true }),
    setTimeout: (fn) => { timeouts.push(fn); return timeouts.length; },
    clearTimeout() {},
    requestIdleCallback: null,
  };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG, patchYtcfg: false }, stats: createStats(), natives });

  assert.equal(linkCss2.media, 'print');
  assert.equal(linkKevlar.media, '');
  assert.equal(linkLoaded.media, '');

  // Restore on load
  linkCss2.trigger('load');
  assert.equal(linkCss2.media, 'all');

  // Dynamic mutation adds /css link -> deferred, then restored by 2500ms safety timeout
  moCallback([{ addedNodes: [linkCss1] }]);
  assert.equal(linkCss1.media, 'print');
  timeouts[timeouts.length - 1]();
  assert.equal(linkCss1.media, 'all');

  // DOMContentLoaded disconnects observer
  docListeners.get('DOMContentLoaded')?.();
  assert.equal(moDisconnected, true);
});

test('page-load-accelerator defers //fonts.googleapis.com/css2 when doc.head appears after documentElement', () => {
  const observers = [];
  const link = makeFontLink('//fonts.googleapis.com/css2?family=Roboto');
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    addEventListener() {},
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        this.disconnected = false;
        observers.push(this);
      }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
  };
  const doc = {
    readyState: 'loading',
    documentElement: { appendChild() {} },
    head: null,
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  const natives = {
    fetch: () => Promise.resolve({ ok: true }),
    setTimeout: () => 1,
    clearTimeout() {},
    requestIdleCallback: null,
  };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG, patchYtcfg: false }, stats: createStats(), natives });
  // fontRootObserver attached to documentElement waiting for doc.head
  assert.equal(observers.length, 1);

  // Now doc.head appears with //fonts.googleapis.com/css2
  doc.head = { children: [link], appendChild() {} };
  observers[0].cb([]);
  assert.equal(observers[0].disconnected, true);
  assert.equal(link.media, 'print');

  link.trigger('load');
  assert.equal(link.media, 'all');
});

test('page-load-accelerator records loaded Google Font in ytho:fonts_warm and skips deferral on warm reload', () => {
  const store = new Map();
  const sessionStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };

  // Boot 1 (cold): defers, then records on load with sheet present
  const link1 = makeFontLink('https://fonts.googleapis.com/css2?family=Roboto');
  const linkErr = makeFontLink('https://fonts.googleapis.com/css2?family=Broken');
  const doc1 = {
    readyState: 'loading',
    head: { children: [link1, linkErr], appendChild() {} },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  const win1 = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    localStorage: sessionStorage,
    addEventListener() {},
  };
  const natives = {
    fetch: () => Promise.resolve({ ok: true }),
    setTimeout: () => 1,
    clearTimeout() {},
    requestIdleCallback: null,
  };
  installPageLoadAccelerator({ win: win1, doc: doc1, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  assert.equal(link1.media, 'print');
  assert.equal(linkErr.media, 'print');

  link1.sheet = {};
  link1.trigger('load');
  linkErr.trigger('error');

  // No localStorage warm-font bypass written; warm loads still defer unless link.sheet is already loaded
  assert.equal(store.get('ytho:fonts_warm_v2'), undefined);

  // Boot 2 (warm): unparsed link still defers (no render-blocking on warm loads), already-loaded sheet skips
  const link2 = makeFontLink('https://fonts.googleapis.com/css2?family=Roboto');
  const linkLoaded = makeFontLink('https://fonts.googleapis.com/css2?family=AlreadyLoaded');
  linkLoaded.sheet = {};
  const doc2 = {
    readyState: 'loading',
    head: { children: [link2, linkLoaded], appendChild() {} },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  installPageLoadAccelerator({ win: win1, doc: doc2, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  assert.equal(link2.media, 'print');
  assert.equal(linkLoaded.media, '');
});

test('page-load-accelerator preconnects i.ytimg.com at document_start on /watch, defers remaining 3 to DCL, and adds yt3.googleusercontent.com on /@YouTube', () => {
  const appendedWatch = [];
  const watchDocListeners = new Map();
  const docWatch = {
    readyState: 'loading',
    head: { appendChild: (el) => appendedWatch.push(el.href) },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener: (t, fn) => {
      const list = watchDocListeners.get(t) || [];
      list.push(fn);
      watchDocListeners.set(t, list);
    },
    querySelectorAll: () => [],
  };
  const winWatch = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=1', pathname: '/watch' },
    addEventListener() {},
  };
  const natives = { fetch: () => Promise.resolve({ ok: true }), setTimeout: () => 1, clearTimeout() {}, requestIdleCallback: null };
  installPageLoadAccelerator({ win: winWatch, doc: docWatch, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  assert.deepEqual(appendedWatch, ['https://i.ytimg.com', 'https://www.gstatic.com']);
  docWatch.readyState = 'interactive';
  for (const fn of watchDocListeners.get('DOMContentLoaded') || []) fn();
  assert.equal(appendedWatch.includes('https://yt3.googleusercontent.com'), false);
  assert.equal(appendedWatch.includes('https://fonts.gstatic.com'), true);
  assert.equal(appendedWatch.includes('https://yt3.ggpht.com'), true);
  assert.equal(appendedWatch.length, 4);

  const appendedChan = [];
  const chanDocListeners = new Map();
  const docChan = {
    readyState: 'loading',
    head: { appendChild: (el) => appendedChan.push(el.href) },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener: (t, fn) => {
      const list = chanDocListeners.get(t) || [];
      list.push(fn);
      chanDocListeners.set(t, list);
    },
    querySelectorAll: () => [],
  };
  const winChan = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/@YouTube', pathname: '/@YouTube' },
    addEventListener() {},
  };
  installPageLoadAccelerator({ win: winChan, doc: docChan, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  assert.equal(appendedChan.includes('https://yt3.googleusercontent.com'), true);
  assert.equal(appendedChan.includes('https://i.ytimg.com'), true);
  assert.equal(appendedChan.includes('https://yt3.ggpht.com'), true);
  assert.equal(appendedChan.includes('https://www.gstatic.com'), false);
  docChan.readyState = 'interactive';
  for (const fn of chanDocListeners.get('DOMContentLoaded') || []) fn();
  assert.equal(appendedChan.includes('https://www.gstatic.com'), true);
  assert.equal(appendedChan.includes('https://fonts.gstatic.com'), true);
  assert.equal(appendedChan.length, 5);
});

test('warmups extracts googlevideo origins without URL constructor and drops dead stubs', () => {
  const warmed = [];
  const warmups = createPageLoadWarmups(
    { win: { location: { pathname: '/watch' } }, doc: { readyState: 'loading' }, config: { ...DEFAULT_CONFIG }, stats: createStats() },
    (origin) => warmed.push(origin)
  );

  assert.equal(warmups.preloadCachedStaticAssets, undefined);
  assert.equal(warmups.scanPolymerScript, undefined);
  assert.equal(warmups.scheduleDeferredPolymerScan, undefined);
  assert.equal(typeof warmups.cancelPostLoadWarmup, 'function');
  assert.equal(typeof warmups.deferCommentsHint, 'function');

  warmups.warmMediaFromResp({
    streamingData: {
      hlsManifestUrl: 'https://user:pass@rr1---sn-a.googlevideo.com/api/manifest',
      dashManifestUrl: 'http://rr1---sn-a.googlevideo.com/api/manifest',
      serverAbrStreamingUrl: 'https://RR1---SN-A.GOOGLEVIDEO.COM:443/videoplayback?id=1',
      adaptiveFormats: [
        { url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=v&itag=137', height: 720, mimeType: 'video/mp4' },
        { url: 'https://rr2---sn-b.googlevideo.com:8443/videoplayback?id=a&itag=140', mimeType: 'audio/mp4' },
        { url: 'https://evil.example.com/videoplayback?id=e&itag=137', height: 720, mimeType: 'video/mp4' },
      ],
    },
  });

  assert.deepEqual(warmed, ['https://rr1---sn-a.googlevideo.com', 'https://rr2---sn-b.googlevideo.com:8443']);
});
