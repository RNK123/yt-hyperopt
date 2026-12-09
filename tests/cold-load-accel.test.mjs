import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createColdLoadPreloader } from '../src/core/page-load-accelerator/cold-preload.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { installShieldIframeGuard } from '../src/core/player-shield/iframe-guard.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';

test('cold-preload: derives m=late,app and spf.js/network.js on /watch, skips duplicate on Home', async () => {
  const appended = [];
  const headChildren = [];
  const headObsCbs = [];
  const doc = {
    readyState: 'loading',
    head: {
      children: headChildren,
      appendChild(el) {
        appended.push(el);
        headChildren.push(el);
        return el;
      },
    },
    createElement(tag) {
      const attrs = {};
      return {
        tagName: tag.toUpperCase(),
        attrs,
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
      };
    },
    addEventListener() {},
  };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    navigator: { connection: { saveData: false } },
    MutationObserver: class {
      constructor(cb) { headObsCbs.push(cb); }
      observe() {}
      disconnect() {}
    },
  };
  const preloader = createColdLoadPreloader({ win, doc, config: { ...DEFAULT_CONFIG } });
  preloader.initHead();

  const mBaseLink = {
    tagName: 'LINK',
    rel: 'preload',
    as: 'script',
    nonce: 'abc123',
    href: 'https://www.youtube.com/s/_/ytmainappweb/_/js/k=ytmainappweb.base_module_set.en_US.EvuxJ3GMDKA.2021.O/am=AAAAABAAAACAAEgJ/d=1/br=1/rs=AGKMywTest/m=base',
    getAttribute(k) { return k === 'href' ? this.href : k === 'nonce' ? this.nonce : null; },
  };
  const schedScript = {
    tagName: 'SCRIPT',
    nonce: 'abc123',
    src: 'https://www.youtube.com/s/desktop/f20cf4c8/jsbin/scheduler.vflset/scheduler.js',
    getAttribute(k) { return k === 'src' ? this.src : k === 'nonce' ? this.nonce : null; },
  };
  headChildren.push(mBaseLink, schedScript);
  headObsCbs[0]([{ addedNodes: [mBaseLink, schedScript] }]);

  await Promise.resolve();

  const hrefs = appended.map((el) => el.href);
  assert.ok(hrefs.some((h) => h.endsWith('/d=1/exm=base/ed=1/br=1/rs=AGKMywTest/m=late,app')));
  assert.ok(hrefs.some((h) => h.endsWith('/jsbin/spf.vflset/spf.js')));
  assert.ok(hrefs.some((h) => h.endsWith('/jsbin/network.vflset/network.js')));
  assert.ok(appended.every((el) => el.fetchPriority === 'low' && el.nonce === 'abc123'));

  // On Home where m=late,app is already in head, do not inject duplicate
  const appendedHome = [];
  const homeChildren = [
    {
      tagName: 'LINK',
      rel: 'preload',
      as: 'script',
      href: mBaseLink.href,
      getAttribute(k) { return k === 'href' ? this.href : null; },
    },
    {
      tagName: 'LINK',
      rel: 'preload',
      as: 'script',
      href: mBaseLink.href.replace('/d=1/br=1/', '/d=1/exm=base/ed=1/br=1/').replace(/\/m=base$/, '/m=late,app'),
      getAttribute(k) { return k === 'href' ? this.href : null; },
    },
  ];
  const homeDoc = {
    readyState: 'loading',
    head: { children: homeChildren, appendChild(el) { appendedHome.push(el); return el; } },
    createElement: doc.createElement,
    addEventListener() {},
  };
  const homeWin = { ...win, location: { pathname: '/', href: 'https://www.youtube.com/' } };
  createColdLoadPreloader({ win: homeWin, doc: homeDoc, config: { ...DEFAULT_CONFIG } }).initHead();
  await Promise.resolve();
  assert.equal(appendedHome.length, 0);
});

test('cold-preload: preloadHeroThumbnails preloads up to 4 on Home and 2 on /results', () => {
  const appended = [];
  const doc = {
    head: { appendChild(el) { appended.push(el); return el; } },
    createElement(tag) {
      return { tagName: tag.toUpperCase(), setAttribute() {} };
    },
  };
  const makeVid = (id) => ({
    richItemRenderer: {
      content: {
        videoRenderer: {
          thumbnail: {
            thumbnails: [
              { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 360 },
              { url: `https://i.ytimg.com/vi/${id}/hq720.jpg`, width: 720 },
            ],
          },
        },
      },
    },
  });
  const homeData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: [makeVid('a'), makeVid('b'), makeVid('c'), makeVid('d'), makeVid('e')] } } } }],
      },
    },
  };
  const winHome = {
    location: { pathname: '/' },
    devicePixelRatio: 1,
    navigator: { connection: { saveData: false } },
  };
  const countHome = createColdLoadPreloader({ win: winHome, doc, config: { ...DEFAULT_CONFIG } }).preloadThumbs(homeData);
  assert.equal(countHome, 4);
  assert.ok(appended.every((el) => el.rel === 'preload' && el.as === 'image' && el.fetchPriority === 'high' && el.href.includes('hq720.jpg')));

  const appendedSearch = [];
  const searchDoc = {
    head: { appendChild(el) { appendedSearch.push(el); return el; } },
    createElement: doc.createElement,
  };
  const searchData = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [{ itemSectionRenderer: { contents: [makeVid('s1').richItemRenderer.content, makeVid('s2').richItemRenderer.content, makeVid('s3').richItemRenderer.content] } }],
          },
        },
      },
    },
  };
  const winSearch = { ...winHome, location: { pathname: '/results' } };
  const countSearch = createColdLoadPreloader({ win: winSearch, doc: searchDoc, config: { ...DEFAULT_CONFIG } }).preloadThumbs(searchData);
  assert.equal(countSearch, 2);
});

test('page-load-accelerator: L2 localStorage SWR cache hits across fresh tabs and purges on invalidation', async () => {
  const localMap = new Map();
  const makeStorage = (m) => ({
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  });
  const localStorage = makeStorage(localMap);

  const makeEnv = () => {
    const sessMap = new Map();
    const win = {
      location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
      sessionStorage: makeStorage(sessMap),
      localStorage,
      ytcfg: { get: (k) => (k === 'LOGGED_IN' ? true : k === 'HL' ? 'fr' : '') },
      Response: class {
        constructor(body, init) {
          this._body = body;
          this.status = init?.status || 200;
          this.statusText = init?.statusText || 'OK';
          this.headers = { get: () => init?.headers?.['Content-Type'] || 'application/json' };
        }
        async text() { return this._body; }
        clone() { return this; }
      },
      addEventListener() {},
    };
    const doc = { readyState: 'complete', head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }), addEventListener() {}, querySelectorAll: () => [] };
    const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: async () => new win.Response('{"items":[]}', { status: 200 }) };
    const pla = installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG, cleanMenus: false }, stats: createStats(), natives });
    return { win, pla, natives };
  };

  // Tab 1 populates guide cache
  const tab1 = makeEnv();
  const res1 = await tab1.pla.handleFetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST' }, 'https://www.youtube.com/youtubei/v1/guide', tab1.natives.fetch, tab1.win, null, 'guide');
  assert.equal(await res1.text(), '{"items":[]}');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(localMap.has('ytho_swr_l2_v1:guide:guide'));

  // Tab 2 (empty sessionStorage) hits L2 localStorage
  const tab2 = makeEnv();
  let netCalls = 0;
  const res2 = await tab2.pla.handleFetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST' }, 'https://www.youtube.com/youtubei/v1/guide', async () => { netCalls += 1; return null; }, tab2.win, null, 'guide');
  assert.equal(await res2.text(), '{"items":[]}');
  assert.equal(netCalls, 0);

  // Invalidation purges both sessionStorage and localStorage
  tab2.pla.handleFetch('https://www.youtube.com/youtubei/v1/subscription/subscribe', { method: 'POST' }, 'https://www.youtube.com/youtubei/v1/subscription/subscribe', tab2.natives.fetch, tab2.win, null, 'subscription/subscribe');
  assert.equal(localMap.has('ytho_swr_l2_v1:guide:guide'), false);
});

test('font-defer: disconnects on DOMContentLoaded and defers dynamic Google Font links', () => {
  const headChildren = [];
  const docListeners = new Map();
  let obsCb = null;
  let disconnected = false;
  const doc = {
    readyState: 'loading',
    head: { children: headChildren },
    addEventListener(t, fn) { docListeners.set(t, fn); },
  };
  const win = {
    location: { href: 'https://www.youtube.com/' },
    MutationObserver: class {
      constructor(cb) { obsCb = cb; }
      observe() {}
      disconnect() { disconnected = true; }
    },
  };
  const deferrer = createGoogleFontDeferrer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  deferrer.init();
  assert.equal(disconnected, false);

  const lateLink = {
    tagName: 'LINK',
    rel: 'stylesheet',
    media: '',
    getAttribute: (k) => (k === 'href' ? 'https://fonts.googleapis.com/css?family=Roboto+Mono:400' : null),
    setAttribute() {},
    addEventListener() {},
  };
  obsCb([{ addedNodes: [lateLink] }]);
  assert.equal(lateLink.media, 'print');

  docListeners.get('DOMContentLoaded')?.();
  assert.equal(disconnected, true);
});

test('ytcfg-patcher: disables UI deferral flags (defer_menus, defer_overlays, wil_icon_render_when_idle, stop_scheduler) and sets web_player_defer_modules', () => {
  const store = {
    EXPERIMENT_FLAGS: {},
    WEB_PLAYER_CONTEXT_CONFIGS: {
      A: { serializedExperimentFlags: 'foo=1' },
      B: { serializedExperimentFlags: 'foo=1' },
    },
  };
  const win = { ytcfg: { data_: store, d: () => store, get: (k) => store[k], set() {} } };
  installYtcfgPatcher({ win, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  assert.equal(store.EXPERIMENT_FLAGS.defer_menus, false);
  assert.equal(store.EXPERIMENT_FLAGS.defer_overlays, false);
  assert.equal(store.EXPERIMENT_FLAGS.wil_icon_render_when_idle, false);
  assert.equal(store.EXPERIMENT_FLAGS.web_watch_stop_scheduler_on_player_response, false);
  assert.ok(store.WEB_PLAYER_CONTEXT_CONFIGS.A.serializedExperimentFlags.includes('web_player_defer_modules=true'));
  assert.equal(store.WEB_PLAYER_CONTEXT_CONFIGS.A.serializedExperimentFlags, store.WEB_PLAYER_CONTEXT_CONFIGS.B.serializedExperimentFlags);
});

test('iframe-guard: skips text/comment/empty-fragment fast-paths without touching win.frames', () => {
  let framesRead = 0;
  function NodeCtor() {}
  NodeCtor.prototype.appendChild = function (n) { return n; };
  NodeCtor.prototype.insertBefore = function (n) { return n; };
  const win = {
    Node: NodeCtor,
    Element: { prototype: { append() {}, prepend() {}, replaceWith() {} } },
    frames: {
      get length() {
        framesRead += 1;
        return 0;
      },
    },
  };
  installShieldIframeGuard(win, { enabled: true, proactiveAdShield: true }, null);

  const parent = {};
  NodeCtor.prototype.appendChild.call(parent, { nodeType: 3 });
  NodeCtor.prototype.appendChild.call(parent, { nodeType: 1, tagName: 'DIV' });
  NodeCtor.prototype.appendChild.call(parent, { nodeType: 11, firstElementChild: null });
  assert.equal(framesRead, 0);
});

test('telemetry-collector: captures coldLoadFcpMs and coldLoadToFinishMs', () => {
  const winListeners = new Map();
  let paintCb = null;
  const win = {
    location: { pathname: '/watch' },
    performance: { now: () => 420 },
    PerformanceObserver: class {
      constructor(cb) { paintCb = cb; }
      observe() {}
      disconnect() {}
    },
    addEventListener(t, fn) { winListeners.set(t, fn); },
    removeEventListener() {},
  };
  win.top = win;
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {}, getElementsByTagName: () => [] };
  const tel = installTelemetryCollector({ win, doc, stats: createStats(), natives: {} });
  paintCb({ getEntries: () => [{ name: 'first-contentful-paint', startTime: 310.4 }] });
  winListeners.get('yt-navigate-finish')?.();
  const summary = tel.getSessionMetrics();
  assert.equal(summary.coldLoadFcpMs, 310);
  assert.equal(summary.coldLoadToFinishMs, 420);
  tel.destroy();
});

test('idle-scheduler: isVideoLoading() is true on cold /watch and /shorts/ while loading, false after markNavPlaying()', () => {
  for (const pathname of ['/watch', '/shorts/abc12345678']) {
    const boost = createIdleSchedulerBoost({
      win: { location: { pathname } },
      doc: { readyState: 'loading', querySelector: () => null },
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: { setTimeout, clearTimeout, requestIdleCallback: () => 1 },
    });
    assert.equal(boost.isVideoLoading(), true, `${pathname} should be loading initially`);
    boost.markNavPlaying();
    assert.equal(boost.isVideoLoading(), false, `${pathname} should be ready after markNavPlaying()`);
  }
});

test('cold-preload: on /shorts/ preloads spf.js, network.js, and m=late,app without low-priority downgrade', async () => {
  const appended = [];
  const headChildren = [];
  const headObsCbs = [];
  const doc = {
    readyState: 'loading',
    head: {
      children: headChildren,
      appendChild(el) {
        appended.push(el);
        headChildren.push(el);
        return el;
      },
    },
    createElement(tag) {
      const attrs = {};
      return {
        tagName: tag.toUpperCase(),
        attrs,
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
      };
    },
    addEventListener() {},
  };
  const win = {
    location: { pathname: '/shorts/abc12345678', href: 'https://www.youtube.com/shorts/abc12345678' },
    navigator: { connection: { saveData: false } },
    MutationObserver: class {
      constructor(cb) { headObsCbs.push(cb); }
      observe() {}
      disconnect() {}
    },
  };
  createColdLoadPreloader({ win, doc, config: { ...DEFAULT_CONFIG } }).initHead();
  const mBaseLink = {
    tagName: 'LINK',
    rel: 'preload',
    as: 'script',
    href: 'https://www.youtube.com/s/_/ytmainappweb/_/js/k=ytmainappweb.base_module_set.en_US.Test.2021.O/am=AAAA/d=1/br=1/rs=AGKMywTest/m=base',
    getAttribute(k) { return k === 'href' ? this.href : null; },
  };
  const schedScript = {
    tagName: 'SCRIPT',
    src: 'https://www.youtube.com/s/desktop/f20cf4c8/jsbin/scheduler.vflset/scheduler.js',
    getAttribute(k) { return k === 'src' ? this.src : null; },
  };
  headChildren.push(mBaseLink, schedScript);
  headObsCbs[0]([{ addedNodes: [mBaseLink, schedScript] }]);
  await Promise.resolve();

  const lateLink = appended.find((el) => el.href.endsWith('/m=late,app'));
  assert.ok(lateLink, 'm=late,app should be preloaded on /shorts/');
  assert.equal(lateLink.fetchPriority, undefined, 'm=late,app should not be downgraded to low on /shorts/');
  assert.ok(appended.some((el) => el.href.endsWith('/jsbin/spf.vflset/spf.js')));
  assert.ok(appended.some((el) => el.href.endsWith('/jsbin/network.vflset/network.js')));
});
