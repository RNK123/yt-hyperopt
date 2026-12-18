import test from 'node:test';
import assert from 'node:assert/strict';
import { createShortsTurbo } from '../src/core/watch-turbo/shorts-turbo.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function makeShortsEnv({ pathname = '/', seqBody }) {
  const timers = [];
  const shortsEl = { firstShortsData: null, reelWatchSequenceResponse: undefined };
  const win = {
    location: { origin: 'https://www.youtube.com', href: `https://www.youtube.com${pathname}`, pathname },
    Response,
    AbortController,
    ytcfg: { get: () => null },
  };
  const ctx = {
    win,
    doc: { hidden: false, querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null) },
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, warpWatchPrefetch: true },
    stats: createStats(),
    natives: { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} },
  };
  const rt = {
    wGen: 1, actPf: 0, gwF: new Map(), shC: new Map(), shF: new Map(), shPC: new Map(), shPF: new Map(),
    shIds: new Set(), shSeenMeta: new Set(), shSeenPlayer: new Set(), cap: {},
    navS: { videoId: 'seedShort001', ts: Date.now() },
    abortHover() {}, canStart: () => false, capCtx() {}, ctx: () => ({ client: { clientName: 'WEB' } }),
    authHdr: () => ({}), isMob: () => false, apiUrl: (ep) => `/youtubei/v1/${ep}`, nf: async () => null,
  };
  const shorts = createShortsTurbo(ctx, rt, { emitGv() {}, tapClone() {} }, { boost() {} });
  const baseFetch = async () => new Response(JSON.stringify(seqBody), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const runTimers = () => { while (timers.length) timers.shift()(); };
  return { win, shorts, shortsEl, baseFetch, runTimers, timers };
}

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const SEQ_INIT = { method: 'POST', body: JSON.stringify({ sequenceParams: 'CgtzZWVk' }) };

test('shorts-turbo: handleSequence passes reel_watch_sequence straight through without fake "{}" hijacking', async () => {
  const seqBody = { entries: [{ command: { reelWatchEndpoint: { videoId: 'nextShort01' } } }] };
  const env = makeShortsEnv({ pathname: '/', seqBody });
  const res = await env.shorts.handleSequence('/youtubei/v1/reel/reel_watch_sequence', SEQ_INIT, env.baseFetch, env.win, []);
  assert.deepEqual(await res.json(), seqBody);
  await flush();
  assert.equal(env.timers.length, 0);
  assert.equal(env.shortsEl.reelWatchSequenceResponse, undefined);
});

test('shorts-turbo: leaving Shorts drops the previous feed prefetch queue', async () => {
  const seqBody = { entries: [{ command: { reelWatchEndpoint: { videoId: 'staleShort1' } } }] };
  const env = makeShortsEnv({ pathname: '/shorts/seedShort001', seqBody });
  env.win.location.href = 'https://www.youtube.com/shorts/seedShort001';
  env.shortsEl.firstShortsData = {};
  await env.shorts.handleSequence('/youtubei/v1/reel/reel_watch_sequence', SEQ_INIT, env.baseFetch, env.win, []);
  await flush();
  env.runTimers();
  env.shorts.onShortsNavStart(false); // navigate away from Shorts
  env.timers.length = 0;
  env.shorts.onShortsNavFinish('otherShort01'); // next Shorts visit
  assert.equal(env.timers.length, 0, 'no stale sequence prefetch must be scheduled');
});

test('polymer-optimizer: extra avatar image tags defined after the define hook is removed are still patched', async () => {
  const registry = new Map();
  const waiters = new Map();
  const ce = {
    get: (n) => registry.get(n),
    whenDefined: (n) => (registry.has(n) ? Promise.resolve() : new Promise((r) => waiters.set(n, r))),
    define(n, c) { registry.set(n, c); waiters.get(n)?.(); },
  };
  const win = {
    customElements: ce,
    location: { pathname: '/', href: 'https://www.youtube.com/' },
    addEventListener: () => {},
    matchMedia: () => ({ matches: false }),
  };
  const doc = { readyState: 'loading', addEventListener: () => {}, querySelector: () => null, documentElement: {} };
  installPolymerOptimizer({ win, doc, config: { ...DEFAULT_CONFIG, enabled: true }, stats: createStats(), natives: { setTimeout, clearTimeout } });
  const tags = ['tp-yt-paper-ripple', 'ytd-shorts', 'ytd-reel-video-renderer', 'ytd-shorts-carousel', 'yt-image', 'yt-thumbnail-view-model',
    'ytd-watch-flexy', 'ytd-watch-next-secondary-results-renderer', 'ytd-item-section-renderer', 'ytd-page-manager',
    'ytd-structured-description-content-renderer', 'ytd-watch-metadata'];
  for (const t of tags) win.customElements.define(t, class { static get is() { return t; } });
  class Avatar { updateImage_() {} }
  win.customElements.define('yt-avatar-shape', Avatar);
  await flush(2);
  const proto = Avatar.prototype;
  assert.ok(proto.__ytHyperOptPatched || proto.updateImage_.name === 'hyperThumbHint', 'yt-avatar-shape must be patched');
});

test('shorts-snap: guards mismatched getActiveReelVideo IDs and ignores wheel inside yt-sheet-view-model', () => {
  const wheelListeners = [];
  const scrolled = [];
  const slide0 = { id: '0', getBoundingClientRect: () => ({ top: 0, height: 600 }) };
  const slide1 = { id: '1', getBoundingClientRect: () => ({ top: 600, height: 600 }) };
  const scroller = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, height: 600 }),
    scrollTo: (opts) => scrolled.push(opts.top),
    addEventListener: (t, fn) => { if (t === 'wheel') wheelListeners.push(fn); },
  };
  const shortsEl = {
    index: 0,
    cowCarousel: false,
    shortsContainer: scroller,
    // Simulate a broken/changed getActiveReelVideo that ignores index and returns slide0
    getActiveReelVideo: () => slide0,
    querySelector: (sel) => (sel === '.reel-video-in-sequence-new[id="1"]' ? slide1 : null),
  };
  class FakeShorts {}
  const ce = {
    get: (n) => (n === 'ytd-shorts' ? FakeShorts : undefined),
    define() {},
    whenDefined: () => new Promise(() => {}),
  };
  const win = {
    location: { pathname: '/shorts/t5uK5nuz2p0', href: 'https://www.youtube.com/shorts/t5uK5nuz2p0' },
    customElements: ce,
    addEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null),
  };
  installDeferredShortsSnap({ win, doc, config: { ...DEFAULT_CONFIG, enabled: true, disableHeavyTransitions: true } });
  assert.equal(wheelListeners.length, 1);

  // Wheel inside yt-sheet-view-model must NOT be prevented
  let prevented = false;
  wheelListeners[0]({
    deltaY: 120,
    deltaX: 0,
    deltaMode: 0,
    target: { closest: (sel) => (sel.includes('yt-sheet-view-model') ? {} : null) },
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(scrolled.length, 0);

  // Wheel on player advances to slide1 despite getActiveReelVideo returning slide0
  wheelListeners[0]({
    deltaY: 120,
    deltaX: 0,
    deltaMode: 0,
    target: { closest: (sel) => (sel.includes('#shorts-player') ? {} : null) },
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.deepEqual(scrolled, [600]);
});

test('telemetry-collector: hydrates early boot cold-load timings when installed lazily', () => {
  const win = {
    location: { pathname: '/shorts/t5uK5nuz2p0', href: 'https://www.youtube.com/shorts/t5uK5nuz2p0' },
    performance: { now: () => 5200 },
    addEventListener() {},
    removeEventListener() {},
  };
  win.top = win;
  const doc = { hidden: false, readyState: 'complete', addEventListener() {}, removeEventListener() {} };
  const tc = installTelemetryCollector({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout, setInterval, clearInterval },
    __ythoColdTiming: { finishMs: 1840.4, playMs: 2150.7, invalidated: false },
  });
  const metrics = tc.getSessionMetrics();
  assert.equal(metrics.coldLoadToFinishMs, 1840);
  assert.equal(metrics.coldLoadToPlayingMs, 2151);
  tc.destroy();
});
