import test from 'node:test';
import assert from 'node:assert/strict';
import { isRecoverablePlayabilityError, SHIELD_RELOAD_COOLDOWN_MS, getShieldReloadCooldownMs } from '../src/core/player-shield/payload.js';
import { createBootErrorGuard, psPerformShieldReload } from '../src/core/player-shield/error-screen.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';
import { addBoundedSet } from '../src/core/dom-helpers/deferred-utils.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';

function makeVideoUnavailablePayload(videoId = 'vid123', opts = {}) {
  return {
    videoDetails: { videoId },
    playabilityStatus: {
      status: 'ERROR',
      reason: "Cette vidéo n'est pas disponible",
      errorScreen: {
        playerInterstitialRenderer: {
          content: {
            interstitialViewModel: {
              title: { content: 'Vidéo non disponible' },
              description: { content: "Cette vidéo n'est pas disponible" },
            },
          },
        },
      },
    },
    ...opts,
  };
}

function makeRecoveryEnv(overrides = {}) {
  const calls = { loadVideoById: [], exhaust: [], setVis: [], markMasked: 0, clearPendingError: 0, vids: [] };
  const vidState = new Map();
  const env = {
    isActive: () => true,
    href: () => ({ watch: true }),
    watch: () => ({ player: overrides.player, videoId: overrides.videoId || 'vid123' }),
    hasPendingError: () => false,
    markMasked: () => { calls.markMasked += 1; },
    clearPendingError: () => { calls.clearPendingError += 1; },
    exhaust: (id) => { calls.exhaust.push(id); },
    setVis: (v) => { calls.setVis.push(v); },
    vidState: (id) => { calls.vids.push(id); return vidState.get(id); },
    ...overrides.env,
  };
  return { env, calls, vidState };
}

function makeWatchDoc({ flexyUnavailable = false, payload, player } = {}) {
  const attrs = new Map();
  const documentElement = {
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    getAttribute: (k) => attrs.get(k) ?? null,
  };
  const flexy = {
    hasAttribute: (n) => n === 'player-unavailable' && flexyUnavailable,
    removeAttribute: (n) => { if (n === 'player-unavailable') flexyUnavailable = false; },
    isConnected: true,
  };
  const doc = {
    documentElement,
    querySelector: (sel) => {
      if (sel.includes('ytd-watch-flexy[player-unavailable]') || sel.includes('ytd-watch-grid[player-unavailable]')) {
        return flexyUnavailable ? flexy : null;
      }
      if (sel === 'ytd-watch-flexy' || sel === 'ytd-watch-grid') return flexy;
      if (sel.includes('yt-playability-error-supported-renderers#error-screen') || sel === '#error-screen') return null;
      if (sel === '#movie_player .ytp-error') return null;
      if (sel === 'ytd-player' || sel === 'player-container-outer') return null;
      return null;
    },
    getElementById: (id) => {
      if (id === 'movie_player') return player || null;
      return null;
    },
  };
  return doc;
}

function makePlayer({ payload, errorCode = 150, videoId = 'vid123' } = {}) {
  const loaded = [];
  const player = {
    getPlayerResponse: () => payload,
    getVideoData: () => ({ video_id: videoId, errorCode }),
    getCurrentTime: () => 0,
    loadVideoById: (id, time) => { loaded.push([id, time]); },
    querySelector: () => null,
    _loaded: loaded,
  };
  return player;
}

test('isRecoverablePlayabilityError returns false for French Vido non disponible interstitial', () => {
  const payload = makeVideoUnavailablePayload();
  assert.equal(isRecoverablePlayabilityError(payload), false);
});

test('createBootErrorGuard does not mask or reload certificate-style unavailable error, calls exhaust', () => {
  const payload = makeVideoUnavailablePayload('vid123');
  const player = makePlayer({ payload, errorCode: 150 });
  const { env, calls } = makeRecoveryEnv({ player });
  const doc = makeWatchDoc({ flexyUnavailable: true, payload, player });
  const setAttrCalls = [];
  const origSet = doc.documentElement.setAttribute;
  doc.documentElement.setAttribute = (k, v) => { setAttrCalls.push([k, v]); origSet(k, v); };
  const win = { location: { href: 'https://www.youtube.com/watch?v=vid123' }, MutationObserver: undefined, queueMicrotask: (fn) => fn() };
  const ctx = { win, doc, stats: {}, natives: { setTimeout: (fn) => 1 } };
  const guard = createBootErrorGuard(ctx, env);
  guard.checkErr();
  assert.equal(setAttrCalls.some(([k]) => k === 'data-ytho-shield-recovering'), false);
  assert.deepEqual(player._loaded, []);
  assert.deepEqual(calls.exhaust, ['vid123']);
});

test('createShieldDomRecovery checkErr does not reload and calls exhaust for exact payload', () => {
  const payload = makeVideoUnavailablePayload('vid123');
  const player = makePlayer({ payload, errorCode: 150 });
  const { env, calls } = makeRecoveryEnv({ player });
  const doc = makeWatchDoc({ flexyUnavailable: true, payload, player });
  const win = { location: { href: 'https://www.youtube.com/watch?v=vid123' }, MutationObserver: undefined, queueMicrotask: (fn) => fn() };
  const ctx = { win, doc, stats: {}, natives: { setTimeout: () => 1 } };
  const recovery = createShieldDomRecovery(ctx, env);
  recovery.checkErr();
  assert.deepEqual(player._loaded, []);
  assert.deepEqual(calls.exhaust, ['vid123']);
});

test('SHIELD_RELOAD_COOLDOWN_MS and getShieldReloadCooldownMs scaling', () => {
  assert.ok(SHIELD_RELOAD_COOLDOWN_MS >= 450);
  assert.ok(SHIELD_RELOAD_COOLDOWN_MS > 250);
  assert.equal(getShieldReloadCooldownMs(0), SHIELD_RELOAD_COOLDOWN_MS);
  const c1 = getShieldReloadCooldownMs(1);
  const c2 = getShieldReloadCooldownMs(2);
  const c3 = getShieldReloadCooldownMs(3);
  assert.ok(c1 > getShieldReloadCooldownMs(0));
  assert.ok(c2 > c1);
  assert.ok(c3 > c2);
  assert.equal(getShieldReloadCooldownMs(4), c3);
  assert.equal(getShieldReloadCooldownMs(10), c3);
});

test('addBoundedSet evicts oldest instead of clearing', () => {
  const set = new Set();
  addBoundedSet(set, 'a', 3);
  addBoundedSet(set, 'b', 3);
  addBoundedSet(set, 'c', 3);
  addBoundedSet(set, 'd', 3);
  assert.equal(set.size, 3);
  assert.equal(set.has('a'), false);
  assert.equal(set.has('b'), true);
  assert.equal(set.has('c'), true);
  assert.equal(set.has('d'), true);
});

test('spa-heap-guard hardReloadPreservingTime lazily samples DOM count', () => {
  const diagEvents = [];
  const replaced = [];
  const mockDoc = {
    addEventListener: () => {},
    getElementsByTagName: (tag) => (tag === '*' ? { length: 3 } : { length: 0 }),
    querySelector: () => null,
    getElementById: () => null,
    readyState: 'complete',
  };
  const mockWin = {
    location: {
      href: 'https://www.youtube.com/watch?v=abc',
      pathname: '/watch',
      search: '',
      replace: (u) => replaced.push(u),
      assign: (u) => replaced.push(u),
      reload: () => replaced.push('reload'),
    },
    performance: { memory: { usedJSHeapSize: 0 } },
    addEventListener: () => {},
  };
  const ctx = {
    win: mockWin,
    doc: mockDoc,
    config: { enabled: false, jsHeapResetMB: 0, domNodeResetThreshold: 0, spaNavResetThreshold: 0, smartSpaHeapReset: false },
    stats: { spaNavCount: 0, hardResetsTriggered: 0 },
    natives: { setTimeout: (fn) => 1 },
    recordDiagEvent: (...args) => diagEvents.push(args),
  };
  const guard = installSpaHeapGuard(ctx, {});
  guard.hardReloadPreservingTime();
  const resetEvents = diagEvents.filter((e) => e[0] === 'spa-heap-guard' && e[1] === 'hard_reset');
  assert.ok(resetEvents.length >= 1);
  assert.ok(resetEvents.some((e) => e[2] === 'manual,dom=3,navs=0'), `expected dom=3 but got ${JSON.stringify(resetEvents)}`);
});

test('psPerformShieldReload preserves resumeAt and invokes setTimeout for playlist restore', () => {
  const player = {
    getVideoData: () => ({ video_id: 'vid123' }),
    getPlayerResponse: () => null,
    getCurrentTime: () => 42,
    loadVideoById: (id, t) => { player.lastLoad = [id, t]; },
    getPlaylistId: () => null,
  };
  const timeouts = [];
  const pendingResumes = [];
  const natives = { setTimeout: (fn, ms) => { timeouts.push(ms); return 1; } };
  const st = { retries: 0, idx: 0, lastReloadTs: 0, lastReloadIdx: -1, resumeAt: 77 };
  const res = psPerformShieldReload({
    ctx: {},
    win: { location: { href: 'https://www.youtube.com/watch?v=vid123&list=PL1' } },
    doc: {},
    stats: { playerShieldRecoveries: 0 },
    natives,
    env: { isActive: () => true, setVis: () => {} },
    player,
    targetId: 'vid123',
    st,
    reason: 'error',
    stalledAtStart: false,
    onPendingResume: (p) => pendingResumes.push(p),
  });
  assert.equal(res.ok, true);
  assert.equal(st.resumeAt, 42);
  assert.deepEqual(player.lastLoad, ['vid123', 42]);
  assert.ok(timeouts.includes(400));
  assert.equal(pendingResumes.length, 1);
  assert.equal(pendingResumes[0].videoId, 'vid123');
  assert.equal(pendingResumes[0].time, 42);
});
