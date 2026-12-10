import test from 'node:test';
import assert from 'node:assert/strict';
import { createShortsTurbo } from '../src/core/watch-turbo/shorts-turbo.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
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

test('shorts-turbo: decoupled sequence arriving before pushState (Home -> Shorts) is still delivered', async () => {
  const seqBody = { entries: [{ command: { reelWatchEndpoint: { videoId: 'nextShort01' } } }] };
  const env = makeShortsEnv({ pathname: '/', seqBody });
  const res = await env.shorts.handleSequence('/youtubei/v1/reel/reel_watch_sequence', SEQ_INIT, env.baseFetch, env.win, []);
  assert.equal(await res.text(), '{}'); // decoupled placeholder
  await flush();
  // URL is now updated and ytd-shorts initializes later than the first 150ms retry.
  env.win.location.pathname = '/shorts/seedShort001';
  env.win.location.href = 'https://www.youtube.com/shorts/seedShort001';
  env.timers.shift()?.();
  assert.equal(env.shortsEl.reelWatchSequenceResponse, undefined);
  env.shortsEl.firstShortsData = {};
  env.runTimers();
  assert.deepEqual(env.shortsEl.reelWatchSequenceResponse, seqBody);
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
