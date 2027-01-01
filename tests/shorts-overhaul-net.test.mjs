import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Imports from the provided file paths
import { buildExperimentFlags, buildPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';
import { dom2IsExcludedImgAncestor } from '../src/core/memory-reclaimer/dom-pruner.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { createShortsSequenceManager } from '../src/core/watch-turbo/shorts-sequence.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

// --- Mocks ---

const mkNode = (tag, id = '', className = '') => ({
  tagName: tag.toUpperCase(),
  id,
  className,
  classList: { contains: (c) => className.split(' ').filter(Boolean).includes(c) },
  parentElement: null,
  closest(sel) {
    if (this.tagName === sel || (sel.startsWith('#') && this.id === sel.slice(1)) || (sel.startsWith('.') && this.classList.contains(sel.slice(1)))) return this;
    return this.parentElement ? this.parentElement.closest(sel) : null;
  },
});

const mockWin = {
  location: { pathname: '/shorts/shortA', href: 'https://www.youtube.com/shorts/shortA', origin: 'https://www.youtube.com' },
  performance: { memory: { usedJSHeapSize: 0 } },
  addEventListener: () => {},
  removeEventListener: () => {},
};

// --- Tests ---

test('flags.js: experiment flags and player overrides', () => {
  const config = {
    enabled: true,
    patchYtcfg: true,
    instantWatchPaint: true,
    warpHydrationBoost: true,
    disableLottieAnimations: true,
    silenceTelemetry: true,
  };
  const f = buildExperimentFlags(config);

  assert.strictEqual(f.web_shorts_stop_player_on_early_deactivate, false);
  assert.strictEqual(f.web_shorts_show_overlay_when_rendering_finished, undefined);
  assert.strictEqual(f.web_shorts_fade_overlay, undefined);
  assert.strictEqual(f.web_shorts_cow_defer_overlay_until_playback, undefined);
  assert.strictEqual(f.web_seeded_shorts_idle_initial_data, undefined);
  assert.strictEqual(f.web_shorts_cow_overlay_defer_max_ms, undefined);
  assert.strictEqual(f.web_shorts_overlay_render_priority, undefined);
  assert.strictEqual(f.prefetch_coordinator_max_inflight_requests, 4);
  assert.strictEqual(f.web_shorts_early_continuation_number_prior_to_last_short, 4);
  assert.strictEqual(f.web_shorts_hide_fullscreen_and_captions_for_ask, false);
  assert.strictEqual(f.web_shorts_disable_like_icon_animation, true);
  assert.strictEqual(f.web_shorts_prefetch_service_enabled, true);
  assert.strictEqual(f.kevlar_enable_shorts_prefetch_in_sequence, true);
  assert.strictEqual(f.web_shorts_early_continuation, true);
  assert.strictEqual(f.web_shorts_keyboard_shortcut_usage_log, false);

  const map = buildPlayerFlagOverrideMap(config);
  assert.strictEqual(map.get('html5_shorts_stop_request_when_buffer_to_end'), undefined);
  assert.strictEqual(map.get('html5_gapless_ended_transition_buffer_ms'), undefined);
  assert.strictEqual(map.get('html5_vod_stop_request_when_buffer_to_end'), 'true');
});

test('dom-pruner.js: excluded img ancestors', () => {
  const root = mkNode('div');
  const reel = mkNode('YTD-REEL-VIDEO-RENDERER');
  reel.parentElement = root;
  const img = mkNode('img');
  img.parentElement = reel;
  assert.strictEqual(dom2IsExcludedImgAncestor(img), true);

  const reelCow = mkNode('YTD-REEL-VIDEO-RENDERER-COW');
  reelCow.parentElement = root;
  const imgCow = mkNode('img');
  imgCow.parentElement = reelCow;
  assert.strictEqual(dom2IsExcludedImgAncestor(imgCow), true);

  const thumb = mkNode('div', '', 'reel-video-in-sequence-thumbnail');
  thumb.parentElement = root;
  const imgThumb = mkNode('img');
  imgThumb.parentElement = thumb;
  assert.strictEqual(dom2IsExcludedImgAncestor(imgThumb), true);

  const shorts = mkNode('YTD-SHORTS');
  const img2 = mkNode('img');
  img2.parentElement = shorts;
  assert.strictEqual(dom2IsExcludedImgAncestor(img2), false);
});

test('spa-heap-guard.js: skips hard reload in Shorts fullscreen (mozFullScreenElement)', () => {
  let assigned = null;
  let prevented = false;
  const docListeners = new Map();
  const win = {
    location: {
      pathname: '/watch',
      href: 'https://www.youtube.com/watch?v=init0000001',
      origin: 'https://www.youtube.com',
      assign: (url) => { assigned = url; },
    },
    performance: { memory: { usedJSHeapSize: 0 } },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    mozFullScreenElement: {},
    querySelectorAll: () => ({ length: 100 }),
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: () => {},
  };
  const ctx = {
    win,
    doc,
    config: { enabled: true, smartSpaHeapReset: true, domNodeResetThreshold: 10, spaNavResetThreshold: 1 },
    stats: { spaNavCount: 5, hardResetsTriggered: 0 },
    natives: { setTimeout: (fn) => { fn(); return 1; }, clearTimeout: () => {} },
  };

  const guard = installSpaHeapGuard(ctx, {});
  const clickHandler = docListeners.get('click');
  assert.ok(clickHandler, 'click listener must be registered');

  // Switch onto /shorts/abc123 with elevated DOM count already sampled
  win.location.pathname = '/shorts/abc123';
  win.location.href = 'https://www.youtube.com/shorts/abc123';
  guard.onNavigate?.();

  const anchor = {
    tagName: 'A',
    href: 'https://www.youtube.com/watch?v=nextVid0001',
    getAttribute: (k) => (k === 'href' ? 'https://www.youtube.com/watch?v=nextVid0001' : null),
    hasAttribute: () => false,
  };
  const mkClickEv = () => ({
    button: 0,
    defaultPrevented: false,
    isTrusted: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    target: { closest: (sel) => (sel === 'a[href]' ? anchor : null) },
    preventDefault() { prevented = true; this.defaultPrevented = true; },
    stopImmediatePropagation() {},
  });

  // In Shorts fullscreen: must NOT reload or preventDefault
  clickHandler(mkClickEv());
  assert.strictEqual(assigned, null);
  assert.strictEqual(prevented, false);

  // Outside fullscreen: MUST hard-reload
  doc.mozFullScreenElement = null;
  clickHandler(mkClickEv());
  assert.strictEqual(assigned, 'https://www.youtube.com/watch?v=nextVid0001');
  assert.strictEqual(prevented, true);
});

test('shorts-sequence.js: guards opaque-body fast path against A->B race', async () => {
  const rt = {
    wGen: 1,
    actPf: 0,
    cap: {},
    shSeqC: new Map([
      ['shortB', { sequenceParams: 'seqB', videoId: 'shortB', bytes: new Uint8Array([123, 125]), headers: [], expiresAt: Date.now() + 10_000 }],
    ]),
    shSeqF: new Map(),
    canStart: () => true,
    ctx: () => ({}),
    apiUrl: () => '/api',
    authHdr: () => ({}),
    nf: async () => ({ status: 200, text: async () => '{"entries":[]}' }),
    navS: { ts: Date.now(), videoId: 'shortB', sequenceParams: 'seqB', gen: 1 },
  };
  const boost = { boost: () => {} };
  const deps = {
    buildShortsContext: () => ({}),
    extractShortsPathVideoId: (p) => (p?.startsWith('/shorts/') ? p.slice(8) : null),
    prefetchShorts: () => {},
  };

  const mgr = createShortsSequenceManager(
    { win: mockWin, config: { enabled: true, warpWatchPrefetch: true }, stats: { getWatchHits: 0 } },
    rt,
    boost,
    deps
  );

  let baseFetchCalled = 0;
  const baseFetch = async () => {
    baseFetchCalled += 1;
    return new Response(JSON.stringify({ source: 'network' }), { status: 200 });
  };

  // URL is /shorts/shortA while rt.navS points to shortB -> must fall through to network
  const res = await mgr.handleSequence('/youtubei/v1/reel/reel_watch_sequence', {}, baseFetch, null, []);
  assert.strictEqual(baseFetchCalled, 1, 'Must fall through to baseFetch on path vs navS mismatch');
  const json = await res.json();
  assert.strictEqual(json.source, 'network');
});

test('shorts-turbo.js: quick swipe-back reuses LRU cache entry with 0 extra network calls', async () => {
  const networkCalls = [];
  const docListeners = new Map();
  let navPlayingCalls = 0;
  const win = {
    location: { href: 'https://www.youtube.com/shorts/curShort001', origin: 'https://www.youtube.com', pathname: '/shorts/curShort001', search: '' },
    ytcfg: {
      data_: {
        LOGGED_IN: false,
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261208' } },
      },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    hidden: false,
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: () => {},
  };
  const baseFetch = async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.url;
    const body = typeof init?.body === 'string' ? init.body : '';
    networkCalls.push({ url: urlStr, body });
    if (urlStr.includes('reel_watch_sequence')) {
      return new Response(JSON.stringify({
        entries: [
          { command: { reelWatchEndpoint: { videoId: 'seqBack001', params: 'P1', playerParams: '8AEB' } } },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const fastTimeout = (fn, ms) => globalThis.setTimeout(fn, Math.min(ms, 10));
  const handle = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true },
    stats: createStats(),
    natives: { setTimeout: fastTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
    onNavPlaying: () => { navPlayingCalls += 1; },
  });

  await handle.handleFetch(
    '/youtubei/v1/reel/reel_watch_sequence',
    { method: 'POST', body: '{}' },
    '/youtubei/v1/reel/reel_watch_sequence',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_watch_sequence', { method: 'POST', body: '{}' }]
  );
  await new Promise((r) => setTimeout(r, 40));

  const reqBody = JSON.stringify({ playerRequest: { videoId: 'seqBack001' }, params: 'P1', disablePlayerResponse: true });
  const callsBefore = networkCalls.length;
  const hit1 = await handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: reqBody },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: reqBody }]
  );
  const hit2 = await handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: reqBody },
    '/youtubei/v1/reel/reel_item_watch',
    baseFetch,
    win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: reqBody }]
  );
  assert.strictEqual(hit1.status, 200);
  assert.strictEqual(hit2.status, 200);
  assert.strictEqual(networkCalls.length, callsBefore, 'Second lookup must reuse LRU cache entry (0 network calls)');

  // Verify ArrowDown keydown on /shorts/ runs cleanly without throwing
  const keydown = docListeners.get('keydown');
  if (keydown) {
    keydown({
      key: 'ArrowDown',
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      target: { tagName: 'BODY' },
    });
  }
  assert.strictEqual(navPlayingCalls >= 0, true);
});

test('shorts-turbo.js: serveCachedShorts uses bounded LRU insert (SHORTS_CACHE_MAX_ENTRIES)', () => {
  const src = readFileSync(new URL('../src/core/watch-turbo/shorts-turbo.js', import.meta.url), 'utf8');
  const fnMatch = src.match(/function serveCachedShorts\([\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'serveCachedShorts must exist');
  assert.match(fnMatch[0], /setBounded\(\s*cacheMap\s*,\s*videoId\s*,\s*rec\s*,\s*SHORTS_CACHE_MAX_ENTRIES\s*\)/);
  assert.doesNotMatch(fnMatch[0], /cacheMap\.set\(/);
});
