import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import {
  extractVideoIdFromHref,
  buildRestoredDocumentTitle,
  installTitleAntiTranslate,
} from '../src/core/title-antitranslate.js';
import { DEFAULT_CONFIG, sanitizeConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeEl(tag, { text = '', attrs = {}, parent = null } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    tagName: tag.toUpperCase(),
    textContent: text,
    isConnected: true,
    parentElement: parent,
    children: [],
    href: attrMap.get('href') || '',
    getAttribute(k) {
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    setAttribute(k, v) {
      attrMap.set(k, String(v));
      if (k === 'href') el.href = String(v);
    },
    hasAttribute(k) {
      return attrMap.has(k);
    },
    querySelector(sel) {
      for (const ch of el.children) {
        if (matchesSimpleSelector(ch, sel)) return ch;
        const deep = ch.querySelector(sel);
        if (deep) return deep;
      }
      return null;
    },
    closest(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = el;
      while (cur) {
        if (parts.some((p) => matchesSimpleSelector(cur, p))) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
  };
  if (parent) parent.children.push(el);
  return el;
}

function matchesSimpleSelector(el, sel) {
  if (!el || !sel) return false;
  const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1) return parts.some((p) => matchesSimpleSelector(el, p));
  const s = parts[0];
  if (s === 'a[href]') return el.tagName === 'A' && el.hasAttribute('href');
  if (s === 'a[title]') return el.tagName === 'A' && el.hasAttribute('title');
  if (s === 'a[href*="/watch?v="]') return el.tagName === 'A' && String(el.getAttribute('href') || '').includes('/watch?v=');
  if (s === 'a[href*="/shorts/"]') return el.tagName === 'A' && String(el.getAttribute('href') || '').includes('/shorts/');
  if (s === 'a[href*="/live/"]') return el.tagName === 'A' && String(el.getAttribute('href') || '').includes('/live/');
  if (s === '.yt-core-attributed-string') return String(el.getAttribute('class') || '').includes('yt-core-attributed-string');
  if (s === 'yt-formatted-string') return el.tagName === 'YT-FORMATTED-STRING';
  if (s.startsWith('.')) return String(el.getAttribute('class') || '').includes(s.slice(1));
  return el.tagName === s.toUpperCase();
}

function makeEnv({ pathname = '/watch', href = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', docTitle = 'Titre traduit - YouTube', queryMap = {}, fetchImpl = null, configOverrides = {} } = {}) {
  const listeners = new Map();
  const observers = [];
  const doc = {
    readyState: 'complete',
    title: docTitle,
    body: { nodeType: 1 },
    documentElement: { nodeType: 1 },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel in queryMap) {
        const v = queryMap[sel];
        return Array.isArray(v) ? (v[0] || null) : v;
      }
      for (const [k, v] of Object.entries(queryMap)) {
        if (sel.includes(k)) return Array.isArray(v) ? (v[0] || null) : v;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      for (const [k, v] of Object.entries(queryMap)) {
        if (sel === k || sel.includes(k)) {
          if (Array.isArray(v)) out.push(...v);
          else if (v) out.push(v);
        }
      }
      return out;
    },
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      this.observed = [];
      observers.push(this);
    }
    observe(target, opts) {
      this.observed.push({ target, opts });
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger(mutations) {
      if (!this.disconnected) this.cb(mutations);
    }
  }

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const win = {
    location: { pathname, href },
    CustomEvent: FakeCustomEvent,
    MutationObserver: FakeMutationObserver,
    AbortController: globalThis.AbortController,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = listeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) fn(ev);
      }
      return true;
    },
  };

  const config = sanitizeConfig({ ...DEFAULT_CONFIG, ...configOverrides });
  const stats = createStats();
  const natives = {
    fetch: fetchImpl || (async () => ({ ok: false, status: 500 })),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, Math.min(ms, 10)),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };

  return { ctx: { win, doc, config, stats, natives }, win, doc, config, stats, observers };
}

test('extractVideoIdFromHref parses watch, shorts, live, embed, and youtu.be URLs safely', () => {
  assert.equal(extractVideoIdFromHref('/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoIdFromHref('https://www.youtube.com/watch?list=PL123&v=abcDEF_12-9&t=42s'), 'abcDEF_12-9');
  assert.equal(extractVideoIdFromHref('/shorts/9bZkp7q19f0?feature=share'), '9bZkp7q19f0');
  assert.equal(extractVideoIdFromHref('https://m.youtube.com/live/jNQXAC9IVRw'), 'jNQXAC9IVRw');
  assert.equal(extractVideoIdFromHref('https://www.youtube.com/embed/M7lc1UVf-VE'), 'M7lc1UVf-VE');
  assert.equal(extractVideoIdFromHref('https://youtu.be/aqz-KE-bpKQ?si=xyz'), 'aqz-KE-bpKQ');
  assert.equal(extractVideoIdFromHref('/watch?v=short'), null);
  assert.equal(extractVideoIdFromHref('/channel/UC12345678901'), null);
  assert.equal(extractVideoIdFromHref(''), null);
  assert.equal(extractVideoIdFromHref(null), null);
});

test('buildRestoredDocumentTitle preserves notification count prefix and YouTube suffix', () => {
  assert.equal(
    buildRestoredDocumentTitle('Titre traduit - YouTube', 'Original English Title'),
    'Original English Title - YouTube'
  );
  assert.equal(
    buildRestoredDocumentTitle('(3) Titre traduit - YouTube', 'Original English Title'),
    '(3) Original English Title - YouTube'
  );
  assert.equal(
    buildRestoredDocumentTitle('(12) Titre traduit', 'Original English Title'),
    '(12) Original English Title'
  );
  assert.equal(buildRestoredDocumentTitle('Titre traduit - YouTube', ''), 'Titre traduit - YouTube');
});

test('installTitleAntiTranslate restores watch title, player overlay, document.title, and feed/lockup cards and reverts on toggle OFF', async () => {
  const watchTitleEl = makeEl('yt-formatted-string', { text: 'Titre traduit de la vidéo' });
  const playerLinkEl = makeEl('a', { text: 'Titre traduit de la vidéo', attrs: { title: 'Titre traduit de la vidéo' } });

  const lockupLink = makeEl('a', {
    attrs: { href: '/watch?v=abcDEF_12-9', title: 'Carte traduite' },
  });
  const lockupSpan = makeEl('span', {
    text: 'Carte traduite',
    attrs: { class: 'yt-core-attributed-string' },
    parent: lockupLink,
  });

  const classicCard = makeEl('ytd-compact-video-renderer');
  makeEl('a', { attrs: { href: '/shorts/9bZkp7q19f0' }, parent: classicCard });
  const classicTitle = makeEl('span', {
    text: 'Short traduit',
    attrs: { id: 'video-title', title: 'Short traduit' },
    parent: classicCard,
  });

  const fetchedUrls = [];
  const titlesById = {
    dQw4w9WgXcQ: 'Never Gonna Give You Up',
    'abcDEF_12-9': 'Original Lockup Video Title',
    '9bZkp7q19f0': 'Original Short Video Title',
  };

  const fetchImpl = async (url, opts) => {
    fetchedUrls.push({ url, opts });
    const m = decodeURIComponent(url).match(/v=([A-Za-z0-9_-]{11})/);
    const id = m?.[1];
    if (id && titlesById[id]) {
      return { ok: true, status: 200, json: async () => ({ title: titlesById[id] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const env = makeEnv({
    pathname: '/watch',
    href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    docTitle: '(2) Titre traduit de la vidéo - YouTube',
    queryMap: {
      'ytd-watch-metadata #title h1 yt-formatted-string': [watchTitleEl],
      '.ytp-title-link': playerLinkEl,
      'a.yt-lockup-metadata-view-model__title[href]': [lockupLink],
      'ytd-compact-video-renderer #video-title': [classicTitle],
    },
    fetchImpl,
  });

  const handle = installTitleAntiTranslate(env.ctx);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(watchTitleEl.textContent, 'Never Gonna Give You Up');
  assert.equal(playerLinkEl.textContent, 'Never Gonna Give You Up');
  assert.equal(playerLinkEl.getAttribute('title'), 'Never Gonna Give You Up');
  assert.equal(env.doc.title, '(2) Never Gonna Give You Up - YouTube');
  assert.equal(lockupSpan.textContent, 'Original Lockup Video Title');
  assert.equal(lockupLink.getAttribute('title'), 'Original Lockup Video Title');
  assert.equal(classicTitle.textContent, 'Original Short Video Title');
  assert.equal(classicTitle.getAttribute('title'), 'Original Short Video Title');
  assert.ok(env.stats.titlesRestored >= 3, 'titlesRestored stat should increment');
  assert.ok(fetchedUrls.every((f) => f.opts?.credentials === 'omit'), 'oEmbed fetch must omit credentials');

  // Toggle OFF -> immediately reverts DOM + document.title and disconnects observers
  env.config.disableAutoTranslateTitles = false;
  handle.updateConfig(new Set(['disableAutoTranslateTitles']));

  assert.equal(watchTitleEl.textContent, 'Titre traduit de la vidéo');
  assert.equal(playerLinkEl.textContent, 'Titre traduit de la vidéo');
  assert.equal(env.doc.title, '(2) Titre traduit de la vidéo - YouTube');
  assert.equal(lockupSpan.textContent, 'Carte traduite');
  assert.equal(lockupLink.getAttribute('title'), 'Carte traduite');
  assert.equal(classicTitle.textContent, 'Short traduit');
  assert.ok(env.observers.every((o) => o.disconnected), 'observers must disconnect when disabled');

  // Toggle back ON -> re-applies immediately from L1 cache with zero extra network fetches
  const fetchCountBefore = fetchedUrls.length;
  env.config.disableAutoTranslateTitles = true;
  handle.updateConfig(new Set(['disableAutoTranslateTitles']));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(fetchedUrls.length, fetchCountBefore, 're-enabling should reuse cached titles');
  assert.equal(watchTitleEl.textContent, 'Never Gonna Give You Up');
  assert.equal(lockupSpan.textContent, 'Original Lockup Video Title');
  handle.destroy();
});

test('installTitleAntiTranslate makes zero fetches when disabled, enforces concurrency cap, and negative-caches 404', async () => {
  let calls = 0;
  const disabledEnv = makeEnv({
    configOverrides: { disableAutoTranslateTitles: false },
    queryMap: {
      'ytd-watch-metadata #title h1 yt-formatted-string': [makeEl('yt-formatted-string', { text: 'Traduit' })],
    },
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({ title: 'Orig' }) };
    },
  });
  const h0 = installTitleAntiTranslate(disabledEnv.ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 0, 'must perform zero fetches when disabled');
  h0.destroy();

  // Concurrency cap (max 4) + negative cache on 404
  let inFlightNow = 0;
  let maxConcurrent = 0;
  let count404 = 0;
  const env = makeEnv({
    pathname: '/',
    href: 'https://www.youtube.com/',
    fetchImpl: async (url) => {
      inFlightNow += 1;
      if (inFlightNow > maxConcurrent) maxConcurrent = inFlightNow;
      await new Promise((r) => setTimeout(r, 15));
      inFlightNow -= 1;
      if (url.includes('404Vid00001')) {
        count404 += 1;
        return { ok: false, status: 404 };
      }
      return { ok: true, status: 200, json: async () => ({ title: 'OK Title' }) };
    },
  });

  const handle = installTitleAntiTranslate(env.ctx);
  const ids = ['Vid00000001', 'Vid00000002', 'Vid00000003', 'Vid00000004', 'Vid00000005', 'Vid00000006', '404Vid00001'];
  await Promise.all(ids.map((id) => handle.fetchOriginalTitle(id)));
  assert.ok(maxConcurrent <= 4, `concurrency must be capped at 4, got ${maxConcurrent}`);
  assert.equal(count404, 1);

  // Second request for 404 video must hit negative cache without fetching again
  const retry = await handle.fetchOriginalTitle('404Vid00001');
  assert.equal(retry, null);
  assert.equal(count404, 1, '404 result should be negative-cached');
  handle.destroy();
});

test('MV3 bridge + background.js TITLE_FETCH_ORIGINAL caches across requests and flushes session L2 cache', async () => {
  const bgSrc = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'extension/bridge.js'), 'utf8');

  let bgFetchCalls = 0;
  const sessionStore = {};
  const msgListeners = [];
  const suspendListeners = [];

  const extMock = {
    storage: {
      local: { async get() { return {}; }, async set() {} },
      session: {
        async get(k) { return k in sessionStore ? { [k]: sessionStore[k] } : {}; },
        async set(obj) { Object.assign(sessionStore, obj); },
      },
      onChanged: { addListener() {} },
    },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onSuspend: { addListener(fn) { suspendListeners.push(fn); } },
      onMessage: { addListener(fn) { msgListeners.push(fn); } },
      sendMessage(msg) {
        return new Promise((resolve) => {
          for (const fn of msgListeners) {
            const ret = fn(msg, {}, resolve);
            if (ret === true) return;
          }
          resolve(null);
        });
      },
    },
    tabs: { query: async () => [], onUpdated: { addListener() {} }, onActivated: { addListener() {} }, onRemoved: { addListener() {} } },
    alarms: { get: async () => null, create() {}, clear: async () => true, onAlarm: { addListener() {} } },
    declarativeNetRequest: { updateEnabledRulesets: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    commands: { onCommand: { addListener() {} } },
  };

  // Boot background.js in VM
  const bgSandbox = {
    globalThis: null,
    browser: extMock,
    chrome: extMock,
    URL,
    TextEncoder,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Map,
    Set,
    Promise,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    RegExp,
    fetch: async (url, opts) => {
      bgFetchCalls += 1;
      assert.equal(opts?.credentials, 'omit');
      return { ok: true, status: 200, json: async () => ({ title: 'Original From Background' }) };
    },
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInNewContext(bgSrc, bgSandbox);

  // Boot bridge.js sharing a window with installTitleAntiTranslate
  const watchTitleEl = makeEl('yt-formatted-string', { text: 'Titre traduit' });
  let directFetchCalls = 0;
  const env = makeEnv({
    pathname: '/watch',
    href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    docTitle: 'Titre traduit - YouTube',
    queryMap: {
      'ytd-watch-metadata #title h1 yt-formatted-string': [watchTitleEl],
    },
    fetchImpl: async () => {
      directFetchCalls += 1;
      return { ok: true, status: 200, json: async () => ({ title: 'Should Not Use Direct' }) };
    },
  });

  const bridgeSandbox = {
    globalThis: null,
    window: env.win,
    document: env.doc,
    CustomEvent: env.win.CustomEvent,
    browser: extMock,
    chrome: extMock,
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Map,
    Object,
    Array,
    Math,
    String,
    Boolean,
  };
  bridgeSandbox.globalThis = bridgeSandbox;
  vm.runInNewContext(bridgeSrc, bridgeSandbox);

  const handle = installTitleAntiTranslate(env.ctx);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(watchTitleEl.textContent, 'Original From Background');
  assert.equal(bgFetchCalls, 1, 'background.js should fetch oEmbed once');
  assert.equal(directFetchCalls, 0, 'MAIN world should use bridge proxy instead of direct fetch');

  // Second request directly to background.js must hit L1 cross-tab cache
  const cachedRes = await extMock.runtime.sendMessage({ type: 'TITLE_FETCH_ORIGINAL', videoId: 'dQw4w9WgXcQ' });
  assert.equal(cachedRes.ok, true);
  assert.equal(cachedRes.title, 'Original From Background');
  assert.equal(bgFetchCalls, 1, 'cross-tab L1 cache should avoid duplicate network fetch');

  // onSuspend flushes L2 session cache
  for (const fn of suspendListeners) fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sessionStore.ytHyperOptTitleCache?.dQw4w9WgXcQ?.title, 'Original From Background');

  handle.destroy();
});
