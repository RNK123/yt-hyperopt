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
    // Keep multi-second safety timeouts intact while keeping short debounce timers fast
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms >= 1000 ? ms : Math.min(ms, 10)),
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
  const bgSrc =
    fs.readFileSync(path.join(ROOT, 'src/background/caches.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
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

test('installTitleAntiTranslate never overwrites Shorts shelf thumbnail anchors and restores only metadata titles', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/title-antitranslate.js'), 'utf8');
  assert.ok(
    !src.includes("'ytm-shorts-lockup-view-model a[href*=\"/shorts/\"]'") &&
      !src.includes("'ytm-shorts-lockup-view-model-v2 a[href*=\"/shorts/\"]'"),
    'TAT_FEED_CARD_SELECTOR must not match generic Shorts anchor tags (which include thumbnail links)'
  );

  // Build a realistic ytm-shorts-lockup-view-model card with BOTH a thumbnail <a> and a title <h3><a><span>
  const card = makeEl('ytm-shorts-lockup-view-model');
  const thumbLink = makeEl('a', {
    attrs: {
      class: 'shortsLockupViewModelHostEndpoint reel-item-endpoint',
      href: '/shorts/Sh0rtVid001',
      'aria-hidden': 'true',
    },
    parent: card,
  });
  const thumbBox = makeEl('div', {
    attrs: { class: 'shortsLockupViewModelHostThumbnailContainer' },
    parent: thumbLink,
  });
  const thumbImg = makeEl('img', {
    attrs: { class: 'ytCoreImageHost', src: 'https://i.ytimg.com/vi/Sh0rtVid001/oardefault.jpg', alt: 'Short traduit' },
    parent: thumbBox,
  });

  // Also test a thumbnail link WITHOUT aria-hidden/reel-item-endpoint class (pure <img> descendant guard)
  const bareThumbLink = makeEl('a', {
    attrs: { href: '/shorts/Sh0rtVid002' },
    parent: card,
  });
  makeEl('img', {
    attrs: { src: 'https://i.ytimg.com/vi/Sh0rtVid002/oardefault.jpg' },
    parent: bareThumbLink,
  });

  const metaH3 = makeEl('h3', {
    attrs: { class: 'shortsLockupViewModelHostMetadataTitle' },
    parent: card,
  });
  const titleLink = makeEl('a', {
    attrs: {
      class: 'shortsLockupViewModelHostEndpoint shortsLockupViewModelHostOutsideMetadataEndpoint',
      href: '/shorts/Sh0rtVid001',
      title: 'Short traduit',
    },
    parent: metaH3,
  });
  const titleSpan = makeEl('span', {
    text: 'Short traduit',
    attrs: { class: 'yt-core-attributed-string' },
    parent: titleLink,
  });

  // Also test overlay-style Shorts card where <a> wraps thumbnail + <h3><span> (h3 has no child <a>)
  const overlayCard = makeEl('ytm-shorts-lockup-view-model-v2');
  const overlayAnchor = makeEl('a', {
    attrs: { href: '/shorts/Sh0rtVid003', title: 'Overlay traduit' },
    parent: overlayCard,
  });
  const overlayThumb = makeEl('div', {
    attrs: { class: 'shortsLockupViewModelHostThumbnailContainer' },
    parent: overlayAnchor,
  });
  makeEl('img', {
    attrs: { src: 'https://i.ytimg.com/vi/Sh0rtVid003/oardefault.jpg' },
    parent: overlayThumb,
  });
  const overlayH3 = makeEl('h3', {
    attrs: { class: 'shortsLockupViewModelHostMetadataTitle' },
    parent: overlayAnchor,
  });
  const overlaySpan = makeEl('span', {
    text: 'Overlay traduit',
    attrs: { class: 'yt-core-attributed-string' },
    parent: overlayH3,
  });

  const fetchedIds = [];
  const titlesById = {
    Sh0rtVid001: 'Original Short Title One',
    Sh0rtVid002: 'Should Never Fetch For Bare Thumb',
    Sh0rtVid003: 'Original Overlay Short Title',
  };

  const env = makeEnv({
    pathname: '/',
    href: 'https://www.youtube.com/',
    queryMap: {
      // Simulate both the legitimate title targets AND hostile/accidental thumbnail matches
      'ytm-shorts-lockup-view-model h3 a[href]': [thumbLink, bareThumbLink, titleLink],
      'ytm-shorts-lockup-view-model-v2 h3': [overlayH3],
    },
    fetchImpl: async (url) => {
      const m = decodeURIComponent(url).match(/v=([A-Za-z0-9_-]{11})/);
      const id = m?.[1];
      fetchedIds.push(id);
      if (id && titlesById[id]) {
        return { ok: true, status: 200, json: async () => ({ title: titlesById[id] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });

  const handle = installTitleAntiTranslate(env.ctx);
  await new Promise((r) => setTimeout(r, 40));

  // Thumbnail links must remain completely untouched (textContent stays empty, img child intact)
  assert.equal(thumbLink.textContent, '', 'Shorts thumbnail <a> must never have textContent overwritten');
  assert.equal(thumbLink.children.length, 1, 'Shorts thumbnail container must stay intact');
  assert.equal(thumbBox.children[0], thumbImg, 'Shorts thumbnail <img> must stay intact');
  assert.equal(bareThumbLink.textContent, '', 'Any <a> containing a thumbnail <img> must never be overwritten');
  assert.ok(!fetchedIds.includes('Sh0rtVid002'), 'Must not fetch oEmbed for thumbnail-only anchors');

  // Metadata titles must be restored properly
  assert.equal(titleSpan.textContent, 'Original Short Title One');
  assert.equal(titleLink.getAttribute('title'), 'Original Short Title One');
  assert.equal(overlaySpan.textContent, 'Original Overlay Short Title');
  assert.equal(overlayAnchor.getAttribute('title'), 'Original Overlay Short Title');

  handle.destroy();
});

test('installTitleAntiTranslate updates <yt-formatted-string> via nodeValue/Polymer text without corrupting ShadyDOM or leaving is-empty', async () => {
  // Single-Text-node <yt-formatted-string> (watch title): must mutate childNodes[0].nodeValue
  // in-place instead of calling the host .textContent setter (which desyncs Polymer ShadyDOM
  // and causes YouTube textChanged_ to set is-empty="" / display:none on the next SPA nav).
  let hostTextContentWrites = 0;
  const textNode = { nodeType: 3, nodeValue: 'Titre Traduit Watch' };
  const attrs = new Map([['title', 'Titre Traduit Watch'], ['is-empty', '']]);
  const watchTitleEl = {
    tagName: 'YT-FORMATTED-STRING',
    isConnected: true,
    childNodes: [textNode],
    polymerController: { isEmpty: true },
    get textContent() { return textNode.nodeValue; },
    set textContent(v) { hostTextContentWrites += 1; textNode.nodeValue = String(v); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
  };

  // Multi-run <yt-formatted-string> (e.g. title with emoji/hashtag spans): must use Polymer's
  // .text = { simpleText } property instead of overwriting .textContent directly.
  let multiHostTextContentWrites = 0;
  let assignedPolymerText = null;
  let multiText = 'Titre Multi Traduit';
  const multiAttrs = new Map([['title', 'Titre Multi Traduit']]);
  const multiRunEl = {
    tagName: 'YT-FORMATTED-STRING',
    isConnected: true,
    childNodes: [{ nodeType: 1, tagName: 'SPAN' }, { nodeType: 1, tagName: 'SPAN' }],
    get text() { return assignedPolymerText; },
    set text(v) { assignedPolymerText = v; multiText = v?.simpleText || ''; },
    get textContent() { return multiText; },
    set textContent(v) { multiHostTextContentWrites += 1; multiText = String(v); },
    getAttribute(k) { return multiAttrs.has(k) ? multiAttrs.get(k) : null; },
    setAttribute(k, v) { multiAttrs.set(k, String(v)); },
    removeAttribute(k) { multiAttrs.delete(k); },
    hasAttribute(k) { return multiAttrs.has(k); },
    closest() { return { querySelector: () => ({ getAttribute: () => '/watch?v=MulTiRun001' }) }; },
  };

  const titles = {
    ShadyDom001: 'Original Watch Title',
    MulTiRun001: 'Original Multi Run Title',
  };

  const env = makeEnv({
    pathname: '/watch',
    href: 'https://www.youtube.com/watch?v=ShadyDom001',
    queryMap: {
      'ytd-watch-metadata #title h1 yt-formatted-string': [watchTitleEl],
      'ytd-compact-video-renderer #video-title': [multiRunEl],
    },
    fetchImpl: async (url) => {
      const m = decodeURIComponent(url).match(/v=([A-Za-z0-9_-]{11})/);
      const id = m?.[1];
      if (id && titles[id]) return { ok: true, status: 200, json: async () => ({ title: titles[id] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });

  const handle = installTitleAntiTranslate(env.ctx);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(textNode.nodeValue, 'Original Watch Title');
  assert.equal(hostTextContentWrites, 0, 'Must mutate Text.nodeValue in-place, never host .textContent');
  assert.equal(watchTitleEl.hasAttribute('is-empty'), false, 'Must clear stale is-empty attribute');
  assert.equal(watchTitleEl.polymerController.isEmpty, false, 'Must reset controller.isEmpty');

  assert.deepEqual(assignedPolymerText, { simpleText: 'Original Multi Run Title' });
  assert.equal(multiHostTextContentWrites, 0, 'Multi-run yt-formatted-string must use Polymer .text property');

  // Toggle OFF must also revert via nodeValue / Polymer .text without touching host .textContent
  env.config.disableAutoTranslateTitles = false;
  handle.updateConfig(new Set(['disableAutoTranslateTitles']));
  assert.equal(textNode.nodeValue, 'Titre Traduit Watch');
  assert.equal(hostTextContentWrites, 0, 'revertAll must also avoid direct host .textContent writes');
  assert.deepEqual(assignedPolymerText, { simpleText: 'Titre Multi Traduit' });
  assert.equal(multiHostTextContentWrites, 0);

  handle.destroy();
});

test('installTitleAntiTranslate defers watch title DOM writes between yt-navigate-start and yt-page-data-updated', async () => {
  const textNode = { nodeType: 3, nodeValue: 'Video A Title' };
  const attrs = new Map([['title', 'Video A Title']]);
  const watchTitleEl = {
    tagName: 'YT-FORMATTED-STRING',
    isConnected: true,
    childNodes: [textNode],
    get textContent() { return textNode.nodeValue; },
    set textContent(v) { textNode.nodeValue = String(v); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
  };

  const fetched = [];
  const titles = {
    VidAlpha001: 'Video A Title',
    VidBravo002: 'Video B Original Title',
  };

  const env = makeEnv({
    pathname: '/watch',
    href: 'https://www.youtube.com/watch?v=VidAlpha001',
    queryMap: {
      'ytd-watch-metadata #title h1 yt-formatted-string': [watchTitleEl],
    },
    fetchImpl: async (url) => {
      const m = decodeURIComponent(url).match(/v=([A-Za-z0-9_-]{11})/);
      const id = m?.[1];
      fetched.push(id);
      if (id && titles[id]) return { ok: true, status: 200, json: async () => ({ title: titles[id] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
  // Preserve multi-second safety timeouts while keeping short debounce timers fast
  env.ctx.natives.setTimeout = (fn, ms) => globalThis.setTimeout(fn, ms >= 1000 ? ms : Math.min(ms, 10));

  const handle = installTitleAntiTranslate(env.ctx);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(env.stats.titlesRestored, 0);

  // Simulate SPA navigation start: URL switches to Video B while DOM still holds Video A's title
  env.win.location.href = 'https://www.youtube.com/watch?v=VidBravo002';
  env.win.dispatchEvent(new env.win.CustomEvent('yt-navigate-start'));
  handle.scanNow();
  await new Promise((r) => setTimeout(r, 40));

  // Prefetched into cache, but did NOT prematurely overwrite Video A's DOM or falsely count a restore
  assert.ok(fetched.includes('VidBravo002'), 'Should warm title cache during navigation');
  assert.equal(textNode.nodeValue, 'Video A Title', 'Must not mutate stale watch title before yt-page-data-updated');
  assert.equal(env.stats.titlesRestored, 0, 'Must not falsely increment titlesRestored mid-navigation');

  // YouTube now renders Video B's (auto-translated) title and fires yt-page-data-updated
  textNode.nodeValue = 'Titre B Traduit';
  attrs.set('title', 'Titre B Traduit');
  env.win.dispatchEvent(new env.win.CustomEvent('yt-page-data-updated'));
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(textNode.nodeValue, 'Video B Original Title');
  assert.equal(attrs.get('title'), 'Video B Original Title');
  assert.equal(env.stats.titlesRestored, 1);

  handle.destroy();
});

test('buildRestoredDocumentTitle collapses consecutive ASCII whitespace to match HTML document.title getter', () => {
  assert.equal(
    buildRestoredDocumentTitle('MODERN PROBLEMS NEED SIMPLE SOLUTION 🫀 - YouTube', 'MODERN PROBLEMS NEED  SIMPLE SOLUTION 🫀'),
    'MODERN PROBLEMS NEED SIMPLE SOLUTION 🫀 - YouTube'
  );
  assert.equal(
    buildRestoredDocumentTitle('(2)   Titre traduit - YouTube', 'Line1\n\t  Line2'),
    '(2) Line1 Line2 - YouTube'
  );
});

test('installTitleAntiTranslate avoids infinite titleObserver microtask loop when original title has double spaces or browser normalizes doc.title', async () => {
  const titleEl = makeEl('title', { text: 'MODERN PROBLEMS NEED SIMPLE SOLUTION 🫀 - YouTube' });
  const env = makeEnv({
    pathname: '/shorts/t5uK5nuz2p0',
    href: 'https://www.youtube.com/shorts/t5uK5nuz2p0',
    queryMap: {
      title: [titleEl],
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ title: 'MODERN PROBLEMS NEED  SIMPLE SOLUTION 🫀' }),
    }),
  });

  // Simulate HTML Living Standard document.title getter (collapses ASCII whitespace)
  // AND async microtask MutationObserver firing on every doc.title write unless takeRecords() drains it.
  let rawDocTitle = 'MODERN PROBLEMS NEED SIMPLE SOLUTION 🫀 - YouTube';
  let titleWrites = 0;
  let titleObserverCb = null;
  let pendingRecords = [];
  let microtaskScheduled = false;

  env.win.MutationObserver = class MockMO {
    constructor(cb) {
      this._cb = cb;
      this._observingTitle = false;
    }
    observe(target) {
      if (target === titleEl) {
        this._observingTitle = true;
        titleObserverCb = this._cb;
      }
    }
    takeRecords() {
      if (!this._observingTitle) return [];
      const out = pendingRecords;
      pendingRecords = [];
      return out;
    }
    disconnect() {
      if (this._observingTitle) {
        this._observingTitle = false;
        titleObserverCb = null;
        pendingRecords = [];
      }
    }
  };

  Object.defineProperty(env.doc, 'title', {
    configurable: true,
    get() {
      return rawDocTitle.replace(/[\t\n\f\r ]+/g, ' ').trim();
    },
    set(val) {
      titleWrites += 1;
      rawDocTitle = String(val);
      pendingRecords.push({ type: 'childList', target: titleEl });
      if (!microtaskScheduled && titleObserverCb) {
        microtaskScheduled = true;
        queueMicrotask(() => {
          microtaskScheduled = false;
          if (pendingRecords.length > 0 && titleObserverCb) {
            const recs = pendingRecords;
            pendingRecords = [];
            titleObserverCb(recs);
          }
        });
      }
    },
  });

  const handle = installTitleAntiTranslate(env.ctx);
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(titleWrites, 0, 'Already-matching whitespace-collapsed title should not even write doc.title');

  // Now simulate a translated doc.title where browser also alters a character on write (e.g. control char stripped)
  rawDocTitle = 'Problèmes modernes - YouTube';
  pendingRecords.push({ type: 'childList', target: titleEl });
  if (titleObserverCb) {
    const recs = pendingRecords;
    pendingRecords = [];
    titleObserverCb(recs);
  }
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(titleWrites, 1, 'Should write doc.title at most once and never loop in titleObserver');
  assert.equal(env.doc.title, 'MODERN PROBLEMS NEED SIMPLE SOLUTION 🫀 - YouTube');

  handle.destroy();
});

test('installTitleAntiTranslate restores 2026 #reel-video-renderer Shorts h1/span (even when mounted late), syncs aria-label, skips feed scans, and guards titleObserver during nav', async () => {
  let resolveFetch;
  const fetchPromise = new Promise((r) => { resolveFetch = r; });
  let feedQueryCalls = 0;

  const reelRenderer = makeEl('ytd-reel-video-renderer', { attrs: { id: 'reel-video-renderer' } });
  const titleModel = makeEl('yt-shorts-video-title-view-model', { parent: reelRenderer });
  const h1 = makeEl('h1', {
    attrs: {
      class: 'ytShortsVideoTitleViewModelShortsVideoTitle',
      'aria-label': 'À PROBLÈMES MODERNES, SOLUTIONS SIMPLES 🫀',
    },
    parent: titleModel,
  });
  const outerSpan = makeEl('span', {
    text: 'À PROBLÈMES MODERNES, SOLUTIONS SIMPLES 🫀',
    attrs: { class: 'ytAttributedStringHost' },
    parent: h1,
  });
  const innerSpan = makeEl('span', { text: '#shorts', parent: outerSpan });
  outerSpan.contains = (n) => n === outerSpan || n === innerSpan;
  innerSpan.contains = (n) => n === innerSpan;

  let domMounted = false;
  reelRenderer.querySelectorAll = () => (domMounted ? [outerSpan, innerSpan] : []);

  const titleEl = makeEl('title', { text: 'À PROBLÈMES MODERNES, SOLUTIONS SIMPLES 🫀 - YouTube' });
  const env = makeEnv({
    pathname: '/shorts/t5uK5nuz2p0',
    href: 'https://www.youtube.com/shorts/t5uK5nuz2p0',
    docTitle: 'À PROBLÈMES MODERNES, SOLUTIONS SIMPLES 🫀 - YouTube',
    queryMap: { title: [titleEl] },
    fetchImpl: () => fetchPromise,
  });
  env.doc.getElementById = (id) => (id === 'reel-video-renderer' ? reelRenderer : null);
  const origQsa = env.doc.querySelectorAll.bind(env.doc);
  env.doc.querySelectorAll = (sel) => {
    if (sel.includes('ytLockupMetadataViewModelTitle')) feedQueryCalls += 1;
    return origQsa(sel);
  };
  h1.closest = (sel) => (sel.includes('h1[aria-label]') ? h1 : null);
  outerSpan.closest = (sel) => (sel.includes('h1[aria-label]') ? h1 : null);

  const handle = installTitleAntiTranslate(env.ctx);
  await new Promise((r) => setTimeout(r, 20));

  // Mount the Shorts title DOM AFTER the initial scan & fetch started, then resolve oEmbed
  domMounted = true;
  resolveFetch({
    ok: true,
    status: 200,
    json: async () => ({ title: 'MODERN PROBLEMS NEED  SIMPLE SOLUTION 🫀' }),
  });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(outerSpan.textContent, 'MODERN PROBLEMS NEED  SIMPLE SOLUTION 🫀');
  assert.equal(innerSpan.textContent, '#shorts', 'Nested child span must not be overwritten separately');
  assert.equal(h1.getAttribute('aria-label'), 'MODERN PROBLEMS NEED  SIMPLE SOLUTION 🫀');
  assert.equal(env.doc.title, 'MODERN PROBLEMS NEED SIMPLE SOLUTION 🫀 - YouTube');
  assert.equal(env.stats.titlesRestored, 1);
  assert.equal(feedQueryCalls, 0, 'Must skip full-document feed card scans on /shorts/*');

  // During SPA navigation (watchNavPending), titleObserver must NOT clobber incoming doc.title
  env.win.dispatchEvent(new env.win.CustomEvent('yt-navigate-start'));
  env.doc.title = 'Next Short Title - YouTube';
  const titleObs = env.observers.find((o) => o.observed.some((x) => x.target === titleEl));
  titleObs?.trigger([{ type: 'childList', target: titleEl }]);
  assert.equal(env.doc.title, 'Next Short Title - YouTube');

  // Reverts both text and aria-label cleanly
  handle.revertAll();
  assert.equal(outerSpan.textContent, 'À PROBLÈMES MODERNES, SOLUTIONS SIMPLES 🫀');
  assert.equal(h1.getAttribute('aria-label'), 'À PROBLÈMES MODERNES, SOLUTIONS SIMPLES 🫀');

  handle.destroy();
});



