import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';
import { plaCreateDeferredWarmups } from '../src/core/page-load-accelerator/deferred-warmups.js';
import { createHeadNodeObserver } from '../src/core/page-load-accelerator/cold-preload.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';
import { POPUP_JS_FILES } from '../src/popup/files.mjs';

function makeMinimalEnv({ pathname = '/', readyState = 'loading' } = {}) {
  const winListeners = new Map();
  const docListeners = new Map();
  const rootAttrs = new Map();
  const rootStyle = {};
  let getElementsByTagNameCalls = 0;

  const doc = {
    readyState,
    hidden: false,
    head: { children: [], appendChild() {} },
    body: readyState === 'loading' ? null : {},
    documentElement: {
      style: rootStyle,
      setAttribute(k, v) { rootAttrs.set(k, String(v)); },
      getAttribute(k) { return rootAttrs.get(k) ?? null; },
      removeAttribute(k) { rootAttrs.delete(k); },
    },
    scripts: [],
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        style: {},
        attrs: new Map(),
        setAttribute(k, v) { this.attrs.set(k, String(v)); },
        getAttribute(k) { return this.attrs.get(k) ?? null; },
        removeAttribute(k) { this.attrs.delete(k); },
        addEventListener() {},
        remove() {},
      };
    },
    getElementsByTagName(tag) {
      if (tag === '*') getElementsByTagNameCalls += 1;
      return { length: 123 };
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };

  let idleCb = null;
  const win = {
    document: doc,
    location: {
      href: `https://www.youtube.com${pathname}`,
      origin: 'https://www.youtube.com',
      pathname,
      search: '',
    },
    navigator: { userAgent: 'Mozilla/5.0' },
    performance: { now: () => 100, getEntriesByType: () => [] },
    setTimeout: (fn) => { return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestIdleCallback: (fn) => { idleCb = fn; return 1; },
    cancelIdleCallback: () => {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent() {},
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
  };
  win.top = win;

  return {
    win,
    doc,
    rootAttrs,
    getGetElementsByTagNameCalls: () => getElementsByTagNameCalls,
    fireDcl() {
      doc.readyState = 'interactive';
      doc.body = {};
      for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
    },
    runIdle() {
      if (idleCb) {
        const fn = idleCb;
        idleCb = null;
        fn();
      }
    },
  };
}

test('bootstrap activates Flashbang Defender pre-paint filter at document_start', () => {
  const env = makeMinimalEnv({ pathname: '/', readyState: 'loading' });
  bootHyperOpt(env.win);
  assert.equal(env.rootAttrs.get('data-ytho-fb'), '1', 'Flashbang Defender must set pre-paint filter at document_start');
  env.fireDcl();
  assert.equal(env.rootAttrs.get('data-ytho-fb'), '1');
});

test('bootstrap getStats uses cached DOM count from spa-heap-guard when available', () => {
  const env = makeMinimalEnv({ pathname: '/watch', readyState: 'complete' });
  const api = bootHyperOpt(env.win);
  // Before idle sampling, getStats falls back to getElementsByTagName('*')
  const s1 = api.getStats();
  assert.equal(s1.domNodes, 123);
  assert.equal(env.getGetElementsByTagNameCalls(), 1);

  // Trigger Phase B idle (installs spa-heap-guard) and spa-heap-guard idle DOM sample (uses getElementsByTagName('*') -> 123)
  env.runIdle();
  env.runIdle();
  const callsBefore = env.getGetElementsByTagNameCalls();
  const s2 = api.getStats();
  assert.equal(s2.domNodes, 123);
  assert.equal(env.getGetElementsByTagNameCalls(), callsBefore, 'getStats must not scan DOM when cached count is fresh');
});

test('warmups isAssetAlreadyLoaded skips doc.querySelector for .js when doc.scripts exists and scopes .css to doc.head', () => {
  let docQsCalls = 0;
  let headQsCalls = 0;
  const appended = [];
  const doc = {
    readyState: 'loading',
    scripts: [{ src: 'https://www.youtube.com/s/player/abc123/base.js' }],
    head: {
      appendChild(el) { appended.push(el); },
      querySelector(sel) {
        headQsCalls += 1;
        if (sel.includes('/s/player/')) return { href: 'https://www.youtube.com/s/player/abc123/www-player.css' };
        return null;
      },
    },
    querySelector() {
      docQsCalls += 1;
      return null;
    },
    createElement(tag) { return { tagName: tag.toUpperCase(), setAttribute() {} }; },
  };
  const win = {
    document: doc,
    location: { pathname: '/watch', origin: 'https://www.youtube.com' },
    navigator: {},
  };
  const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
  const warmups = createPageLoadWarmups(ctx, () => {});
  const deferredWarmups = plaCreateDeferredWarmups(ctx, {
    getDiscoveredAssets: warmups.getDiscoveredAssets,
    setDiscoveredAssets: warmups.onAssetsDiscovered,
    canPreload: () => true,
    injectPreloadLink: () => null,
    preloadedUrls: new Set(),
  });

  warmups.onAssetsDiscovered('/s/player/abc123/player_ias.vflset/en_US/base.js', '/s/player/abc123/www-player.css');
  assert.equal(docQsCalls, 0, 'must not call doc.querySelector during ytcfg.set');
  assert.equal(headQsCalls, 0, 'must not call doc.head.querySelector during ytcfg.set on cold /watch');
  deferredWarmups.warmAssetsForIntent();
  assert.equal(docQsCalls, 0, 'must not call full-document doc.querySelector when doc.scripts and doc.head.querySelector exist');
  assert.equal(headQsCalls, 1, 'must scope .css lookup to doc.head.querySelector');
  assert.equal(appended.length, 0, 'already-loaded assets must not be preloaded');
});

test('head observer reads localStorage lazily, defers multiple Google Font links, and disconnects when doc.body exists', () => {
  let disconnected = 0;
  let obsCb = null;
  class FakeMutationObserver {
    constructor(cb) { obsCb = cb; }
    observe() {}
    disconnect() { disconnected += 1; }
  }

  let lsReads = 0;
  const fakeLocalStorage = {
    getItem() { lsReads += 1; return null; },
    setItem() {},
  };

  const doc = {
    readyState: 'loading',
    head: { children: [], appendChild() {} },
    body: null,
    addEventListener() {},
  };
  const timeouts = [];
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    MutationObserver: FakeMutationObserver,
    localStorage: fakeLocalStorage,
  };
  const natives = {
    setTimeout(fn) { timeouts.push(fn); return timeouts.length; },
    clearTimeout() {},
  };
  const ctx = { win, doc, config: { ...DEFAULT_CONFIG, patchYtcfg: false }, stats: createStats(), natives };
  const fonts = createGoogleFontDeferrer(ctx);
  fonts.init();

  assert.equal(lsReads, 0, 'localStorage must not be read synchronously in init() before a font link is seen');
  assert.equal(disconnected, 0);

  // Non-font node does not read localStorage or disconnect
  obsCb([{ addedNodes: [{ tagName: 'META' }] }]);
  assert.equal(lsReads, 0);
  assert.equal(disconnected, 0);

  // First Google Font link lazily reads localStorage once and stays attached for potential second font link
  const makeLink = (href) => ({
    tagName: 'LINK',
    rel: 'stylesheet',
    media: '',
    attrs: new Map([['href', href]]),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    addEventListener() {},
  });
  const fontLink1 = makeLink('https://fonts.googleapis.com/css2?family=Roboto:wght@400&display=swap');
  obsCb([{ addedNodes: [fontLink1] }]);
  assert.equal(lsReads, 0, 'font-defer must not read localStorage (always defers unloaded Google Font links)');
  assert.equal(fontLink1.media, 'print', 'first Google Font link must be deferred');
  assert.equal(disconnected, 0, 'observer must remain attached until doc.body appears');

  // Second Google Font link added later in <head> is also deferred without reading localStorage
  const fontLink2 = makeLink('https://fonts.googleapis.com/css?family=YouTube+Sans');
  obsCb([{ addedNodes: [fontLink2] }]);
  assert.equal(lsReads, 0, 'font-defer never reads localStorage');
  assert.equal(fontLink2.media, 'print', 'second Google Font link must also be deferred');

  // Once doc.body exists, observer disconnects immediately
  doc.body = {};
  obsCb([{ addedNodes: [{ tagName: 'STYLE' }] }]);
  assert.equal(disconnected, 1, 'head observer must disconnect as soon as doc.body exists');
});

test('createHeadNodeObserver disconnects when doc.body appears', () => {
  let disconnected = 0;
  let obsCb = null;
  class FakeMutationObserver {
    constructor(cb) { obsCb = cb; }
    observe() {}
    disconnect() { disconnected += 1; }
  }
  const doc = { readyState: 'loading', head: { children: [] }, body: null, addEventListener() {} };
  const win = { MutationObserver: FakeMutationObserver };
  const obs = createHeadNodeObserver(win, doc, () => false, { stopOnDcl: true });
  obs.init();
  assert.equal(disconnected, 0);
  doc.body = {};
  obsCb([{ addedNodes: [{ tagName: 'STYLE' }] }]);
  assert.equal(disconnected, 1, 'head observer must disconnect as soon as doc.body exists');
});

test('popup lifecycle renders stored config optimistically before GET_SNAPSHOT resolves and reconciles after', async () => {
  const popupCode = POPUP_JS_FILES
    .map((f) => fs.readFileSync(path.resolve(f), 'utf8'))
    .join('\n');

  let resolveSnap;
  const snapPromise = new Promise((r) => { resolveSnap = r; });

  const elements = new Map();
  const makeEl = (id = '') => ({
    id,
    textContent: '',
    checked: false,
    disabled: false,
    value: '',
    open: false,
    classList: {
      classes: new Set(),
      add(c) { this.classes.add(c); },
      remove(c) { this.classes.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (this.classes.has(c)) this.classes.delete(c);
          else this.classes.add(c);
        } else if (force) this.classes.add(c);
        else this.classes.delete(c);
      },
      contains(c) { return this.classes.has(c); },
    },
    attrs: new Map(),
    children: [],
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    appendChild(child) { this.children.push(child); return child; },
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() { return []; },
  });

  const ids = [
    'toggle-enabled', 'status-pill', 'status-text', 'main-content', 'inactive-banner',
    'kpi-strip', 'kpi-mem-val', 'kpi-mem-sub', 'kpi-sb-val', 'kpi-sb-sub',
    'kpi-boost-val', 'kpi-boost-sub', 'stats-box', 'diag-box', 'stats-details',
    'essential-list', 'advanced-groups', 'sb-categories', 'sb-hint', 'codec-select',
    'auto-discard-delay-wrap', 'auto-discard-delay', 'auto-discard-delay-val',
    'tab-essential', 'tab-advanced', 'panel-essential', 'panel-advanced',
    'btn-purge', 'btn-reload', 'btn-reset', 'btn-copy-diag', 'btn-reset-diag',
  ];
  for (const id of ids) elements.set(id, makeEl(id));

  const sandbox = {
    URL,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    document: {
      hidden: false,
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeEl(tag),
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
      close() {},
    },
    chrome: {
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { enabled: false, sponsorBlock: false } }),
          set: async () => {},
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
      tabs: {
        query: async () => [{ id: 42, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
        sendMessage: async (_tabId, msg) => {
          if (msg.type === 'GET_SNAPSHOT') return snapPromise;
          return null;
        },
      },
      runtime: { sendMessage: async () => ({ ok: false }) },
    },
  };

  vm.runInNewContext(popupCode, sandbox);
  // Flush microtasks so storage.local.get resolves while GET_SNAPSHOT is still pending
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(
    elements.get('toggle-enabled').checked,
    false,
    'stored config must hydrate controls optimistically before GET_SNAPSHOT resolves'
  );
  assert.equal(elements.get('status-text').textContent, 'En pause');

  // Now resolve GET_SNAPSHOT with live-tab override (enabled: true)
  resolveSnap({
    stats: { domNodes: 500, jsHeapMB: 80, spaNavCount: 1, getWatchHits: 2, browseHits: 1, ytcfgFlagsPatched: 5, sponsorsSkipped: 0, sponsorSecondsSaved: 0, telemetrySilenced: 3, liveChatPruned: 0, mseSecondsFreed: 0 },
    config: { enabled: true, sponsorBlock: true },
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(
    elements.get('toggle-enabled').checked,
    true,
    'live GET_SNAPSHOT config must reconcile over optimistic stored config'
  );
  assert.equal(elements.get('status-text').textContent, 'Actif');
});

test('popup lifecycle does not clobber user toggle made after optimistic hydration while GET_SNAPSHOT is in flight', async () => {
  const popupCode = POPUP_JS_FILES
    .map((f) => fs.readFileSync(path.resolve(f), 'utf8'))
    .join('\n');

  let resolveSnap;
  const snapPromise = new Promise((r) => { resolveSnap = r; });
  let resolveWrite;
  const writePromise = new Promise((r) => { resolveWrite = r; });

  const elements = new Map();
  const makeEl = (id = '') => {
    const listeners = new Map();
    return {
      id,
      textContent: '',
      checked: false,
      disabled: false,
      value: '',
      open: false,
      classList: {
        classes: new Set(),
        add(c) { this.classes.add(c); },
        remove(c) { this.classes.delete(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (this.classes.has(c)) this.classes.delete(c);
            else this.classes.add(c);
          } else if (force) this.classes.add(c);
          else this.classes.delete(c);
        },
        contains(c) { return this.classes.has(c); },
      },
      attrs: new Map(),
      children: [],
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      getAttribute(k) { return this.attrs.get(k) ?? null; },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatch(type) {
        for (const fn of listeners.get(type) || []) fn();
      },
      querySelectorAll() { return []; },
    };
  };

  const ids = [
    'toggle-enabled', 'status-pill', 'status-text', 'main-content', 'inactive-banner',
    'kpi-strip', 'kpi-mem-val', 'kpi-mem-sub', 'kpi-sb-val', 'kpi-sb-sub',
    'kpi-boost-val', 'kpi-boost-sub', 'stats-box', 'diag-box', 'stats-details',
    'essential-list', 'advanced-groups', 'sb-categories', 'sb-hint', 'codec-select',
    'auto-discard-delay-wrap', 'auto-discard-delay', 'auto-discard-delay-val',
    'tab-essential', 'tab-advanced', 'panel-essential', 'panel-advanced',
    'btn-purge', 'btn-reload', 'btn-reset', 'btn-copy-diag', 'btn-reset-diag',
  ];
  for (const id of ids) elements.set(id, makeEl(id));

  const sandbox = {
    URL,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    document: {
      hidden: false,
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeEl(tag),
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
      close() {},
    },
    chrome: {
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { enabled: true } }),
          set: async () => writePromise,
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
      tabs: {
        query: async () => [{ id: 42, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
        sendMessage: async (_tabId, msg) => {
          if (msg.type === 'GET_SNAPSHOT') return snapPromise;
          if (msg.type === 'UPDATE_CONFIG') {
            return {
              stats: { domNodes: 500, jsHeapMB: 80, spaNavCount: 1, getWatchHits: 2, browseHits: 1, ytcfgFlagsPatched: 5, sponsorsSkipped: 0, sponsorSecondsSaved: 0, telemetrySilenced: 3, liveChatPruned: 0, mseSecondsFreed: 0 },
              config: { enabled: false },
            };
          }
          return null;
        },
      },
      runtime: { sendMessage: async () => ({ ok: false }) },
    },
  };

  vm.runInNewContext(popupCode, sandbox);
  await new Promise((r) => setTimeout(r, 10));

  // Optimistic hydration set enabled = true
  const toggle = elements.get('toggle-enabled');
  assert.equal(toggle.checked, true);

  // User toggles enabled -> false while GET_SNAPSHOT is still in flight (pendingConfigWrites === 1)
  toggle.checked = false;
  toggle.dispatch('change');
  assert.equal(elements.get('status-text').textContent, 'En pause');

  // Late initial GET_SNAPSHOT arrives with stale enabled: true — must NOT clobber user's edit
  resolveSnap({
    stats: { domNodes: 500, jsHeapMB: 80, spaNavCount: 1, getWatchHits: 2, browseHits: 1, ytcfgFlagsPatched: 5, sponsorsSkipped: 0, sponsorSecondsSaved: 0, telemetrySilenced: 3, liveChatPruned: 0, mseSecondsFreed: 0 },
    config: { enabled: true },
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(toggle.checked, false, 'late GET_SNAPSHOT must not overwrite in-flight user toggle');
  assert.equal(elements.get('status-text').textContent, 'En pause');

  // Finish the pending write cleanly
  resolveWrite();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(toggle.checked, false);
});
