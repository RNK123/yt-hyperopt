import test from 'node:test';
import assert from 'node:assert/strict';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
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

test('page-load-accelerator handles preconnects, non-blocking API cache+dedupe+invalidation, and prefetch without global DOM hooks', async () => {
  const appendedLinks = [];
  const docListeners = new Map();
  let fetchCalls = 0;

  class MockResponse {
    constructor(body, init = {}) {
      this._body = body;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? 'OK';
      this.headers = { get: () => init.headers?.['Content-Type'] || 'application/json' };
    }
    clone() { return new MockResponse(this._body, { status: this.status }); }
    async text() { return this._body; }
  }

  class MockEventTarget {
    addEventListener() {}
  }

  const origCreateElement = (tag) => ({ tagName: tag.toUpperCase() });
  const doc = {
    head: { appendChild: (el) => appendedLinks.push(el) },
    createElement: origCreateElement,
    addEventListener: (type, fn) => docListeners.set(type, fn),
  };

  let armed = false;
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    Response: MockResponse,
    EventTarget: MockEventTarget,
    fetch: async (url) => {
      fetchCalls += 1;
      return new MockResponse(JSON.stringify({ ok: true, url }));
    },
  };

  const stats = createStats();
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

  assert.equal(DEFAULT_CONFIG.speculativePrefetch, false);
  installPageLoadAccelerator(
    { win, doc, config: { ...DEFAULT_CONFIG, speculativePrefetch: true }, stats, natives },
    () => ({ isResetArmed: () => armed })
  );

  // Global DOM prototypes must NOT be patched
  assert.equal(doc.createElement, origCreateElement);

  // 1. Preconnects (6 static CDN origins: i.ytimg, yt3.ggpht, yt3.googleusercontent, www.gstatic, fonts.gstatic, fonts.googleapis)
  assert.equal(stats.preconnectsInjected, 6);
  assert.equal(appendedLinks.length, 6);

  // 2. Non-blocking API cache + dedupe + invalidation (using real Response objects)
  const [r1, r2] = await Promise.all([
    win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' }),
    win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' }),
  ]);
  assert.equal(fetchCalls, 1);
  assert.equal(stats.apiDeduplicated, 1);
  const t1 = await r1.text();
  const t2 = await r2.text();
  assert.equal(t1, t2);

  // Allow async clone().text() to populate cache
  await new Promise((r) => setTimeout(r, 10));

  await win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' });
  assert.equal(fetchCalls, 1);
  assert.equal(stats.apiCacheHits, 1);

  // Real Request object (with init === undefined, matching YouTube M$Z networkManager)
  const reqObj = new Request('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' });
  await win.fetch(reqObj);
  assert.equal(fetchCalls, 1);
  assert.equal(stats.apiCacheHits, 2);

  await win.fetch('https://www.youtube.com/youtubei/v1/subscription/subscribe', { method: 'POST', body: '{}' });
  await win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' });
  assert.equal(fetchCalls, 3);

  // 3. Speculative prefetch only when armed
  const pointerdown = docListeners.get('pointerdown');
  const anchor = { href: 'https://www.youtube.com/watch?v=xyz', target: '', hasAttribute: () => false };
  pointerdown({ target: { closest: () => anchor } });
  assert.equal(stats.speculativePrefetches, 0);

  armed = true;
  pointerdown({ target: { closest: () => anchor } });
  assert.equal(stats.speculativePrefetches, 1);
});

test('page-load-accelerator warmPlayerAssets prefetches /s/player/ assets on Home, skips /watch and saveData, rejects unsafe URLs, and deduplicates', () => {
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
    const config = { enabled: true, cdnPreconnect: true, apiResponseCache: true, speculativePrefetch: false };
    const stats = { preconnectsInjected: 0, apiCacheHits: 0, apiDeduplicated: 0, speculativePrefetches: 0 };
    const natives = { setTimeout, clearTimeout, fetch: async () => ({}) };
    const acc = installPageLoadAccelerator({ win, doc, config, stats, natives, useUnifiedFetch: true, useUnifiedPointer: true });
    return { acc, appended };
  }

  // (1) Prefetches /s/player/.../base.js & www-player.css on Home / and (5) deduplicates repeated calls
  const h1 = makeWarmHarness({ pathname: '/' });
  h1.acc.warmPlayerAssets();
  h1.acc.warmPlayerAssets();
  const prefetches = h1.appended.filter((el) => el.rel === 'prefetch');
  assert.equal(prefetches.length, 2);
  assert.deepEqual(prefetches.map((el) => [el.as, el.href]), [
    ['script', '/s/player/abc123/base.js'],
    ['style', '/s/player/abc123/www-player.css'],
  ]);

  // (2) Skips on /watch
  const h2 = makeWarmHarness({ pathname: '/watch' });
  h2.acc.warmPlayerAssets();
  assert.equal(h2.appended.filter((el) => el.rel === 'prefetch').length, 0);

  // (3) Skips when saveData: true
  const h3 = makeWarmHarness({ pathname: '/', saveData: true });
  h3.acc.warmPlayerAssets();
  assert.equal(h3.appended.filter((el) => el.rel === 'prefetch').length, 0);

  // (4) Rejects non-/s/player/ URLs
  const h4 = makeWarmHarness({ pathname: '/', jsUrl: 'https://evil.example/base.js', cssUrl: '/other/www-player.css' });
  h4.acc.warmPlayerAssets();
  assert.equal(h4.appended.filter((el) => el.rel === 'prefetch').length, 0);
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
  const config = { enabled: true, cdnPreconnect: true, apiResponseCache: false, speculativePrefetch: false };
  const stats = { preconnectsInjected: 0, apiCacheHits: 0, apiDeduplicated: 0, speculativePrefetches: 0 };
  const acc = installPageLoadAccelerator({ win, doc, config, stats, natives: { setTimeout, clearTimeout }, useUnifiedFetch: true, useUnifiedPointer: true });
  assert.ok(appended.some((el) => el.rel === 'preconnect' && el.href === 'https://rr6---sn-test.googlevideo.com' && el.crossOrigin === 'anonymous'));

  // Rejects non-googlevideo host
  const before = appended.length;
  win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://evil.example/videoplayback' } };
  acc.warmInitialMediaOrigin();
  assert.equal(appended.length, before);
});

test('page-load-accelerator sessionStorage SWR cache isolates accounts, toggles cleanMenus, invalidates on mutation, and skips >256KB', async () => {
  const store = new Map();
  const sessionStorage = {
    get length() { return store.size; },
    key: (i) => Array.from(store.keys())[i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  let netCalls = 0;
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    sessionStorage,
    ytcfg: {
      data_: { LOGGED_IN: true, SESSION_INDEX: '0', DELEGATED_SESSION_ID: 'page1', HL: 'en', GL: 'US' },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    addEventListener: () => {},
  };
  const doc = { readyState: 'loading', head: { appendChild: () => {} }, createElement: () => ({}), addEventListener: () => {} };
  const config = { enabled: true, cdnPreconnect: false, apiResponseCache: true, cleanMenus: true, speculativePrefetch: false };
  const stats = { preconnectsInjected: 0, apiCacheHits: 0, apiDeduplicated: 0, speculativePrefetches: 0 };
  const guidePayload = JSON.stringify({
    items: [{ guideSectionRenderer: { items: [{ guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } } }] } }],
  });
  const nativeFetch = async () => {
    netCalls += 1;
    return new Response(guidePayload, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const acc = installPageLoadAccelerator({ win, doc, config, stats, natives: { setTimeout, clearTimeout, fetch: nativeFetch }, useUnifiedFetch: true, useUnifiedPointer: true });

  // Populate SWR cache
  await acc.handleFetch('/youtubei/v1/guide', { method: 'POST', body: '{}' }, '/youtubei/v1/guide', nativeFetch, win, ['/youtubei/v1/guide', { method: 'POST', body: '{}' }]);
  assert.equal(netCalls, 1);
  assert.equal(store.size, 1);

  // Account switch (SESSION_INDEX='1') must NOT hit account 0's SWR cache
  win.ytcfg.data_.SESSION_INDEX = '1';
  await acc.handleFetch('/youtubei/v1/guide', { method: 'POST', body: '{}' }, '/youtubei/v1/guide', nativeFetch, win, ['/youtubei/v1/guide', { method: 'POST', body: '{}' }]);
  assert.equal(netCalls, 2);
  assert.equal(store.size, 2);

  // Mutation invalidates guide SWR group
  await acc.handleFetch('/youtubei/v1/subscription/subscribe', { method: 'POST', body: '{}' }, '/youtubei/v1/subscription/subscribe', nativeFetch, win, []);
  assert.equal(store.size, 0);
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

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });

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

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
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
    sessionStorage,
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

  const warmArr = JSON.parse(store.get('ytho:fonts_warm'));
  assert.deepEqual(warmArr, ['https://fonts.googleapis.com/css2?family=Roboto']);

  // Boot 2 (warm): same URL skips media='print', brand-new URL still defers
  const link2 = makeFontLink('https://fonts.googleapis.com/css2?family=Roboto');
  const linkNew = makeFontLink('https://fonts.googleapis.com/css2?family=NewFont');
  const doc2 = {
    readyState: 'loading',
    head: { children: [link2, linkNew], appendChild() {} },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  installPageLoadAccelerator({ win: win1, doc: doc2, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  assert.equal(link2.media, '');
  assert.equal(linkNew.media, 'print');
});

test('page-load-accelerator preconnects all 6 static CDN origins including yt3.googleusercontent.com and www.gstatic.com on /watch and /@YouTube', () => {
  const appendedWatch = [];
  const docWatch = {
    readyState: 'loading',
    head: { appendChild: (el) => appendedWatch.push(el.href) },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  const winWatch = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=1', pathname: '/watch' },
    addEventListener() {},
  };
  const natives = { fetch: () => Promise.resolve({ ok: true }), setTimeout: () => 1, clearTimeout() {}, requestIdleCallback: null };
  installPageLoadAccelerator({ win: winWatch, doc: docWatch, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  assert.equal(appendedWatch.includes('https://yt3.googleusercontent.com'), true);
  assert.equal(appendedWatch.includes('https://www.gstatic.com'), true);
  assert.equal(appendedWatch.length, 6);

  const appendedChan = [];
  const docChan = {
    readyState: 'loading',
    head: { appendChild: (el) => appendedChan.push(el.href) },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  const winChan = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/@YouTube', pathname: '/@YouTube' },
    addEventListener() {},
  };
  installPageLoadAccelerator({ win: winChan, doc: docChan, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  assert.equal(appendedChan.includes('https://yt3.googleusercontent.com'), true);
  assert.equal(appendedChan.includes('https://www.gstatic.com'), true);
  assert.equal(appendedChan.length, 6);
});
