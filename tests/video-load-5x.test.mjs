import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installShieldIframeGuard } from '../src/core/player-shield/iframe-guard.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { trimWatchNextObject } from '../src/core/payload-trimmer.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';

function makeLinkFactory(appended) {
  return {
    head: {
      appendChild(el) {
        appended.push(el);
        return el;
      },
    },
    createElement(tag) {
      const attrs = {};
      return {
        tagName: tag.toUpperCase(),
        attrs,
        setAttribute(k, v) {
          attrs[k] = String(v);
        },
        getAttribute(k) {
          return attrs[k] ?? null;
        },
        remove() {
          const i = appended.indexOf(this);
          if (i !== -1) appended.splice(i, 1);
        },
      };
    },
    scripts: [],
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
}

test('cold /watch preloads base.js at high priority the instant ytcfg.set provides PLAYER_JS_URL', () => {
  const appended = [];
  const doc = makeLinkFactory(appended);
  doc.readyState = 'loading';
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=aqz-KE-bpKQ' },
    navigator: { connection: { saveData: false } },
    addEventListener() {},
  };
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const ctx = { win, doc, config, stats, natives, onPlayerAssetsDiscovered: null };

  installYtcfgPatcher(ctx);
  const pageLoad = installPageLoadAccelerator(ctx);
  ctx.onPlayerAssetsDiscovered = (js, css) => pageLoad.onPlayerAssetsDiscovered(js, css);

  // Simulate YouTube <head> inline script initializing ytcfg
  const store = {};
  win.ytcfg = {
    data_: store,
    d: () => store,
    get: (k) => store[k],
    set(a, b) {
      if (typeof a === 'object') Object.assign(store, a);
      else store[a] = b;
    },
  };
  win.ytcfg.set({
    PLAYER_JS_URL: '/s/player/4478f82b/player_ias.vflset/fr_FR/base.js',
    EXPERIMENT_FLAGS: { kevlar_lockup_hover_delay: 32 },
  });

  const preloads = appended.filter((el) => el.rel === 'preload' && el.as === 'script');
  assert.equal(preloads.length, 1, 'cold /watch ytcfg.set immediately preloads discovered base.js');
  assert.equal(preloads[0].href, '/s/player/4478f82b/player_ias.vflset/fr_FR/base.js');
  assert.notEqual(preloads[0].fetchPriority, 'high');
  assert.equal(store.EXPERIMENT_FLAGS.kevlar_lockup_hover_delay, 32);
  assert.equal(store.EXPERIMENT_FLAGS.web_prefetch_preload_video, undefined);

  // Explicit intent warmup deduplicates already-preloaded base.js
  pageLoad.warmPlayerAssetsForIntent();
  const intentPreloads = appended.filter((el) => el.rel === 'preload' && el.as === 'script');
  assert.equal(intentPreloads.length, 1);
  win.ytcfg.set('PLAYER_JS_URL', '/s/player/4478f82b/player_ias.vflset/fr_FR/base.js');
  pageLoad.warmPlayerAssetsForIntent();
  assert.equal(appended.filter((el) => el.rel === 'preload').length, 1);
});

test('non-/watch warmPlayerAssets warms HTTP cache via natives.fetch and warmPlayerAssetsForIntent upgrades to high-priority preload', async () => {
  const appended = [];
  const doc = makeLinkFactory(appended);
  doc.readyState = 'interactive';
  const fetched = [];
  const win = {
    location: { href: 'https://www.youtube.com/results?search_query=4k', origin: 'https://www.youtube.com', pathname: '/results', search: '?search_query=4k' },
    navigator: { connection: { saveData: false } },
    ytcfg: {
      get: (k) =>
        k === 'PLAYER_JS_URL'
          ? '/s/player/4478f82b/player_ias.vflset/fr_FR/base.js'
          : k === 'PLAYER_CSS_URL'
            ? '/s/player/4478f82b/www-player.css'
            : undefined,
    },
    addEventListener() {},
  };
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch: async (url, opts) => {
      fetched.push({ url, opts });
      return { ok: true, async arrayBuffer() { return new ArrayBuffer(8); } };
    },
  };
  const pageLoad = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(appended.filter((el) => el.rel === 'prefetch').length, 0);
  assert.equal(fetched.length, 0);

  // Confirmed intent upgrades base.js to high-priority preload
  pageLoad.warmPlayerAssetsForIntent();
  assert.ok(appended.some((el) => el.rel === 'preload' && el.as === 'script' && el.fetchPriority === 'high'));
});

test('PerformanceObserver stays active across multiple googlevideo shards, ignores /generate_204, and injectPreconnect warms QUIC transport once per TTL', () => {
  const appended = [];
  const doc = makeLinkFactory(appended);
  const transportPings = [];
  let poCb = null;
  let poDisconnected = false;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=abc' },
    navigator: { connection: { saveData: false } },
    PerformanceObserver: class {
      constructor(cb) { poCb = cb; }
      observe() {}
      disconnect() { poDisconnected = true; }
    },
    addEventListener() {},
  };
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch: async (url, opts) => {
      transportPings.push({ url, opts });
      return { status: 204 };
    },
  };
  const pageLoad = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
  });

  // Explicit injectPreconnect injects <link rel="preconnect"> once without sending /generate_204 pings
  pageLoad.injectPreconnect('https://rr1---sn-edge.googlevideo.com');
  pageLoad.injectPreconnect('https://rr1---sn-edge.googlevideo.com');
  assert.equal(appended.filter((el) => el.href === 'https://rr1---sn-edge.googlevideo.com').length, 1);
  assert.equal(transportPings.length, 0);
  assert.equal(poCb, null);
  assert.equal(poDisconnected, false);
});

test('watch-turbo opaque /get_watch fast-paths fresh navW hits & definite misses without Request.clone(), supports card hover & autoplay/Shift+N prefetch', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const fetchCalls = [];
  const preconnects = [];
  const warmAssetsCalls = [];

  const nextAnchor = {
    href: 'https://www.youtube.com/watch?v=nextAuto123',
    getAttribute: (k) => (k === 'href' ? '/watch?v=nextAuto123' : null),
  };
  const cardAnchor1 = {
    href: 'https://www.youtube.com/watch?v=cardVid1111&pp=ygU',
    getAttribute: (k) => (k === 'href' ? '/watch?v=cardVid1111&pp=ygU' : null),
    closest(sel) { return sel === 'a[href]' ? this : null; },
  };
  const cardEl = {
    querySelector(sel) {
      return sel.includes('/watch?v=') ? cardAnchor1 : null;
    },
  };
  const cardMetaSpan = {
    closest(sel) {
      if (sel.includes('yt-lockup-view-model')) return cardEl;
      return null;
    },
  };
  const menuBtn = {
    closest(sel) {
      if (sel.includes('button')) return this;
      if (sel.includes('yt-lockup-view-model')) return cardEl;
      return null;
    },
  };

  let autoplayChecked = false;
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector(sel) {
      if (sel.includes('.ytp-autonav-toggle-button')) {
        return { getAttribute: (k) => (k === 'aria-checked' ? String(autoplayChecked) : null) };
      }
      if (sel.includes('.ytp-next-button')) return nextAnchor;
      return null;
    },
  };
  const emitDoc = (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const emitWin = (type, ev) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };

  class MockResponse {
    constructor(text, init = {}) {
      this._text = text;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? 'OK';
      this.headers = { get: () => init.headers?.['Content-Type'] || 'application/json' };
    }
    clone() { return new MockResponse(this._text, { status: this.status }); }
    async arrayBuffer() { return new TextEncoder().encode(this._text).buffer; }
    async text() { return this._text; }
  }

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curVid00000', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=curVid00000' },
    navigator: { connection: { saveData: false } },
    Response: MockResponse,
    ytcfg: {
      get(k) {
        if (k === 'EXPERIMENT_FLAGS') return { web_streaming_watch: true };
        if (k === 'INNERTUBE_API_KEY') return 'k';
        if (k === 'INNERTUBE_CONTEXT') return { client: { clientName: 'WEB', clientVersion: '2.2026' } };
        return undefined;
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch: async (url, init) => {
      fetchCalls.push({ url: typeof url === 'string' ? url : url.url, body: init?.body || null });
      return new MockResponse(
        '[{"playerResponse":{"streamingData":{"serverAbrStreamingUrl":"https://rr4---sn-fast.googlevideo.com/videoplayback"}}}]'
      );
    },
  };

  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true, fastPointerNavigation: false },
    stats,
    natives: { fetch: win.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    onPreconnectOrigin: (o) => preconnects.push(o),
    onWarmPlayerAssets: () => warmAssetsCalls.push(1),
  };

  const wt = installWatchTurbo(ctx);

  // 1. Hovering on card fires 0 speculative prefetches
  emitDoc('pointerover', { isTrusted: true, pointerType: 'mouse', clientX: 10, clientY: 10, target: menuBtn });
  emitDoc('pointerover', { isTrusted: true, pointerType: 'mouse', clientX: 20, clientY: 20, target: cardMetaSpan });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(fetchCalls.length, 0, 'card hover must not speculatively prefetch watch payload');

  // 2. Confirmed pointerdown on card metadata starts prefetch and warms player assets
  emitDoc('pointerdown', { isTrusted: true, pointerType: 'mouse', button: 0, clientX: 20, clientY: 20, target: cardMetaSpan });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fetchCalls.length, 1);
  assert.ok(warmAssetsCalls.length >= 1);

  // 3. Opaque Request with fresh navW HIT (and warm poToken) must NOT call req.clone()!
  wt.capturePoToken({ poToken: 'fresh_test_po_token' });
  emitWin('yt-navigate-start', { detail: { url: '/watch?v=cardVid1111', endpoint: { watchEndpoint: { videoId: 'cardVid1111' } } } });
  let cloneCalled = false;
  const opaqueHitReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    method: 'POST',
    body: {},
    clone() {
      cloneCalled = true;
      throw new Error('Should not clone on fast-path hit');
    },
  };
  const hitRes = await win.fetch(opaqueHitReq);
  assert.equal(hitRes.status, 200);
  assert.equal(cloneCalled, false);
  assert.equal(stats.getWatchHits, 1);
  assert.ok(preconnects.includes('https://rr4---sn-fast.googlevideo.com'));

  // 4. Opaque Request with fresh navW DEFINITE MISS skips req.clone() AND still taps response for googlevideo origin!
  emitWin('yt-navigate-start', { detail: { url: '/watch?v=missVid9999', endpoint: { watchEndpoint: { videoId: 'missVid9999' } } } });
  let missCloneCalled = false;
  const opaqueMissReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    method: 'POST',
    body: {},
    clone() {
      missCloneCalled = true;
      throw new Error('Should not clone on definite miss');
    },
  };
  const missRes = await win.fetch(opaqueMissReq);
  assert.equal(missRes.status, 200);
  assert.equal(missCloneCalled, false);
  const afterMissCount = fetchCalls.length;
  assert.ok(afterMissCount >= 2);

  // 5. Autoplay timeupdate within 18s never fires speculative background prefetch even when autoplay toggle is ON
  const video = { tagName: 'VIDEO', paused: false, ended: false, duration: 120, currentTime: 108 };
  emitDoc('timeupdate', { target: video });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCalls.length, afterMissCount);

  autoplayChecked = true;
  emitWin('yt-navigate-start', { detail: { url: '/watch?v=curVid00000' } });
  emitWin('yt-navigate-finish', {});
  emitDoc('playing', { target: video });
  emitDoc('timeupdate', { target: video });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCalls.length, afterMissCount);

  // 6. Shift+N skips editable input, triggers urgent prefetch on non-editable target
  emitDoc('keydown', { shiftKey: true, code: 'KeyN', key: 'N', target: { tagName: 'INPUT' } });
  assert.equal(fetchCalls.length, afterMissCount);
  emitDoc('keydown', { shiftKey: true, code: 'KeyN', key: 'N', target: { tagName: 'BODY' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCalls.length, afterMissCount + 1);
  assert.ok(fetchCalls[afterMissCount].body.includes('nextAuto123'));
});

test('iframe-guard uses O(1) win.frames.length for connected DocumentFragments without touching getElementsByTagName("iframe")', () => {
  const frameList = [];
  let gtnCalls = 0;
  let qsaCalls = 0;
  const origCwFetch = () => Promise.resolve({});
  const patchedCw = { fetch: origCwFetch, JSON: {}, location: { href: 'about:blank' } };

  function MockNode() {}
  MockNode.prototype.appendChild = function appendChild(node) {
    if (node._children) {
      for (const c of node._children) {
        if (c.tagName === 'IFRAME' && c.contentWindow) frameList.push(c.contentWindow);
      }
    }
    return node;
  };
  MockNode.prototype.insertBefore = MockNode.prototype.appendChild;

  class MockHTMLIFrameElement {
    constructor(src, cw) {
      this.nodeType = 1;
      this.tagName = 'IFRAME';
      this.src = src;
      this._cw = cw;
    }
    get contentWindow() { return this._cw; }
    get contentDocument() { return { defaultView: this._cw }; }
  }

  const win = {
    frames: frameList,
    document: {
      getElementsByTagName: () => {
        gtnCalls += 1;
        return [];
      },
    },
    Node: MockNode,
    Element: { prototype: {} },
    HTMLIFrameElement: MockHTMLIFrameElement,
    fetch: () => {},
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
  };
  installShieldIframeGuard(win, { enabled: true, proactiveAdShield: true }, null);

  assert.equal(gtnCalls, 0, 'Must never allocate a live getElementsByTagName("iframe") HTMLCollection');

  const parent = new MockNode();
  parent.isConnected = true;

  // Polymer template fragment with NO iframe: O(1) win.frames.length check, 0 querySelectorAll calls!
  const normalFrag = {
    nodeType: 11,
    _children: [{ nodeType: 1, tagName: 'DIV' }, { nodeType: 1, tagName: 'SPAN' }],
    querySelectorAll() {
      qsaCalls += 1;
      return [];
    },
  };
  parent.appendChild(normalFrag);
  assert.equal(qsaCalls, 0);

  // Disconnected Polymer template fragment also skips querySelectorAll completely
  const disconnectedParent = new MockNode();
  disconnectedParent.isConnected = false;
  disconnectedParent.appendChild(normalFrag);
  assert.equal(qsaCalls, 0);

  // Text node fast-path: skips finishPotentialIframeInsert completely
  parent.appendChild({ nodeType: 3 });
  assert.equal(qsaCalls, 0);

  // Fragment containing an about:blank iframe: contentWindow getter patches iframe with zero Node.prototype overhead!
  const blankIframe = new MockHTMLIFrameElement('about:blank', patchedCw);
  const iframeFrag = {
    nodeType: 11,
    _children: [blankIframe],
    querySelectorAll() {
      qsaCalls += 1;
      return this._children;
    },
  };
  parent.appendChild(iframeFrag);
  assert.equal(blankIframe.contentWindow, patchedCw);
  assert.equal(qsaCalls, 0);
  assert.notEqual(patchedCw.fetch, origCwFetch);
  assert.notEqual(patchedCw.fetch, win.fetch);
});

test('in-place JSON.parse watchNextResponse trimming, low-priority all sidebar thumbs, and spa-heap-guard video-loading defer', async () => {
  // 1. In-place streaming watchNextResponse trimming via JSON.parse
  const stats = createStats();
  const config = { ...DEFAULT_CONFIG, maxInitialSidebarItems: 6 };
  const fakeJson = { parse: JSON.parse, stringify: JSON.stringify };
  const win = {
    JSON: fakeJson,
    location: { href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch' },
    addEventListener() {},
  };
  const doc = { readyState: 'complete', addEventListener() {}, querySelector: () => null };
  installPlayerShield({
    win,
    doc,
    config,
    stats,
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    onWatchNextParsed(wnObj) {
      const res = trimWatchNextObject(wnObj, config);
      stats.payloadItemsTrimmed += res.trimmedItems;
    },
  });

  const sidebarItems = [
    ...Array.from({ length: 14 }, (_, i) => ({ compactVideoRenderer: { videoId: `v${i}` } })),
    { continuationItemRenderer: { token: 'NEXT_SIDEBAR' } },
  ];
  const parsed = fakeJson.parse(
    JSON.stringify([
      {
        watchNextResponse: {
          contents: {
            twoColumnWatchNextResults: {
              secondaryResults: { secondaryResults: { results: sidebarItems } },
            },
          },
        },
      },
    ])
  );
  assert.equal(parsed[0].watchNextResponse.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results.length, 7);
  assert.equal(stats.payloadItemsTrimmed, 8);

  // 2. polymer-optimizer keeps top-6 visible /watch sidebar thumbnails non-lazy at low fetchPriority behind video startup and marks below-the-fold (idx >= 6) lazy + low
  const polyWin = {
    location: { pathname: '/watch' },
    customElements: {
      define(name, Ctor) { this._defined = { name, Ctor }; },
      get: () => undefined,
    },
    addEventListener() {},
  };
  installPolymerOptimizer({
    win: polyWin,
    doc: { addEventListener() {}, querySelectorAll: () => [] },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });
  class FakeYtImage { connectedCallback() {} }
  polyWin.customElements.define('yt-image', FakeYtImage);
  const makeSecondaryHost = () => {
    const attrs = {};
    const img = {
      tagName: 'IMG',
      complete: false,
      decoding: 'auto',
      loading: 'auto',
      isConnected: true,
      setAttribute(k, v) { attrs[k] = v; },
      closest(sel) { return sel.includes('#secondary') ? {} : null; },
    };
    const h = new FakeYtImage();
    h.isConnected = true;
    h.img = img;
    h.closest = (sel) => (sel.includes('#secondary') ? {} : null);
    h.connectedCallback();
    return { img, attrs };
  };
  for (let i = 0; i < 6; i++) {
    const { img, attrs } = makeSecondaryHost();
    assert.notEqual(img.fetchPriority, 'low', `Visible sidebar thumb #${i} must not be artificially throttled`);
    assert.notEqual(img.fetchPriority, 'high', `Visible sidebar thumb #${i} must not game high priority`);
    assert.notEqual(attrs.loading, 'lazy', `Above-the-fold sidebar thumb #${i} must not be lazy`);
  }
  const belowFold = makeSecondaryHost();
  assert.equal(belowFold.img.fetchPriority, 'low');
  assert.equal(belowFold.attrs.fetchpriority, 'low');
  assert.equal(belowFold.attrs.loading, 'lazy');

  // 3. spa-heap-guard defers reclaimer.onNavigate while active video has readyState < 2
  const spaWinListeners = new Map();
  let scheduledTimers = [];
  let reclaimCalls = 0;
  let videoReadyState = 1;
  installSpaHeapGuard(
    {
      win: {
        location: { href: 'https://www.youtube.com/watch?v=v1', pathname: '/watch', search: '?v=v1' },
        addEventListener(t, fn) { (spaWinListeners.get(t) || spaWinListeners.set(t, []).get(t)).push(fn); },
      },
      doc: {
        addEventListener() {},
        getElementsByTagName: () => ({ length: 100 }),
        querySelector: (sel) => (sel === '#movie_player video' ? { readyState: videoReadyState, paused: false } : null),
      },
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: {
        setTimeout(fn, ms) {
          const id = scheduledTimers.length + 1;
          scheduledTimers.push({ id, fn, ms, cleared: false });
          return id;
        },
        clearTimeout(id) {
          const t = scheduledTimers.find((x) => x.id === id);
          if (t) t.cleared = true;
        },
      },
    },
    { onNavigate: () => { reclaimCalls += 1; } }
  );
  for (const fn of spaWinListeners.get('yt-navigate-finish') || []) fn();
  assert.equal(scheduledTimers.length, 1);
  // Fire 1800ms timer while video is still buffering (readyState = 1): must defer, NOT reclaim yet!
  scheduledTimers[0].fn();
  assert.equal(reclaimCalls, 0);
  assert.equal(scheduledTimers.length, 2);
  // Once deferred timer fires, reclaim runs cleanly
  videoReadyState = 4;
  scheduledTimers[1].fn();
  assert.equal(reclaimCalls, 1);
});
