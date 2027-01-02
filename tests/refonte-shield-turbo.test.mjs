import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analyzePlayerResponse,
  restoreCaptionTrackPotExp,
} from '../src/core/player-shield/payload.js';
import { hasNumericErrorCodeText } from '../src/core/player-shield/error-screen.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import {
  isPlayerStalledAtStart,
  psCreateStallWatchdog,
} from '../src/core/player-shield/stall-watchdog.js';
import {
  storeBoundedGetWatch,
  wtWaitFlightWithTimeoutAndAbort,
} from '../src/core/watch-turbo/body-utils.js';
import { wtIdleCreateUiSliceQueue } from '../src/core/watch-turbo/idle-ui-slice.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function makeMinimalCtx(overrides = {}) {
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      pathname: '/watch',
      search: '?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
      hostname: 'www.youtube.com',
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    ...(overrides.win || {}),
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: {
      getAttribute: () => null,
      setAttribute: () => {},
      removeAttribute: () => {},
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    ...(overrides.doc || {}),
  };
  return {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true, ...(overrides.config || {}) },
    stats: createStats(),
    natives: {
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
    },
    ...overrides,
  };
}

test('analyzePlayerResponse handles direct, wrapped, array, and non-player shapes', () => {
  assert.deepEqual(analyzePlayerResponse(null), { videoId: null, shape: 'none', pr: null, isArray: false });

  const direct = { videoDetails: { videoId: 'abc12345678' } };
  assert.deepEqual(analyzePlayerResponse(direct), {
    videoId: 'abc12345678',
    shape: 'direct',
    pr: direct,
    isArray: false,
  });

  const inner = { videoDetails: { videoId: 'wrap1234567' } };
  assert.deepEqual(analyzePlayerResponse({ playerResponse: inner }), {
    videoId: 'wrap1234567',
    shape: 'wrapped',
    pr: inner,
    isArray: false,
  });

  const arr = [{}, { playerResponse: inner }];
  assert.deepEqual(analyzePlayerResponse(arr), {
    videoId: 'wrap1234567',
    shape: 'array',
    pr: inner,
    isArray: true,
  });
});

test('hasNumericErrorCodeText is stateless across repeated calls and ignores 2802245', () => {
  assert.equal(hasNumericErrorCodeText('Error 12345678 occurred'), true);
  assert.equal(hasNumericErrorCodeText('Error 12345678 occurred'), true);
  assert.equal(hasNumericErrorCodeText('See answer 2802245 for details'), false);
  assert.equal(hasNumericErrorCodeText('Short 12345'), false);
  assert.equal(hasNumericErrorCodeText('Answer 2802245 code 987654'), true);
});

test('restoreCaptionTrackPotExp handles percent-encoded commas with hoisted regex', () => {
  const pr = {
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&exp=foo%2Cbar' },
          { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&sparams=v%2Cexp' },
        ],
      },
    },
  };
  assert.equal(restoreCaptionTrackPotExp(pr), true);
  assert.equal(pr.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl.includes('xpe'), true);
  assert.equal(pr.captions.playerCaptionsTracklistRenderer.captionTracks[1].baseUrl.includes('xpe'), false);
});

test('request-hooks contains errors thrown by onFeedParsed / onWatchNextParsed / handleParsedResponse', () => {
  const ctx = makeMinimalCtx({
    config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true, trimWatchPayload: true, hideLowViewRecs: true },
    onFeedParsed: () => { throw new Error('feed boom'); },
    onWatchNextParsed: () => { throw new Error('wn boom'); },
    onShortsMetaParsed: () => { throw new Error('shorts boom'); },
  });
  installShieldRequestHooks(ctx, {
    isActiveForCurrentPage: () => true,
    maybePatchObject: (x) => x,
    handleParsedResponse: () => { throw new Error('player boom'); },
  });

  const parsedFeed = ctx.win.JSON.parse('{"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[]}}}');
  assert.ok(parsedFeed.contents.twoColumnBrowseResultsRenderer);

  const parsedWn = ctx.win.JSON.parse('{"contents":{"twoColumnWatchNextResults":{"results":{}}}}');
  assert.ok(parsedWn.contents.twoColumnWatchNextResults);

  const parsedPr = ctx.win.JSON.parse('{"playabilityStatus":{"status":"OK"},"videoDetails":{"videoId":"abc123"}}');
  assert.equal(parsedPr.playabilityStatus.status, 'OK');
});

test('request-hooks gates patchJsonStringBody with isActiveForCurrentPage before scanning body', () => {
  let activeChecks = 0;
  const ctx = makeMinimalCtx();
  const { patchJsonStringBody } = installShieldRequestHooks(ctx, {
    isActiveForCurrentPage: () => { activeChecks += 1; return false; },
    maybePatchObject: (x) => x,
    handleParsedResponse: (x) => x,
  });
  const body = JSON.stringify({
    playbackContext: { contentPlaybackContext: { currentUrl: '/watch?v=abc' } },
    videoId: 'abc12345678',
  });
  assert.equal(patchJsonStringBody(body), body);
  assert.equal(activeChecks, 1);
});

test('wrapShieldResponse uses WeakSet on frozen response and skips inactive pages', async () => {
  const ctx = makeMinimalCtx();
  const shield = installPlayerShield(ctx);

  const frozen = Object.freeze({
    status: 200,
    json: async () => ({ playabilityStatus: { status: 'OK' } }),
    clone() { return frozen; },
  });
  const res1 = await shield.handleFetchResponse('https://www.youtube.com/youtubei/v1/player', Promise.resolve(frozen), 'player');
  const res2 = await shield.handleFetchResponse('https://www.youtube.com/youtubei/v1/player', Promise.resolve(frozen), 'player');
  assert.equal(res1, frozen);
  assert.equal(res2, frozen);

  ctx.win.location.href = 'https://www.youtube.com/embed/abc';
  const rawEmbed = { status: 200, json: async () => ({ playabilityStatus: { status: 'OK' } }) };
  const embedRes = await shield.handleFetchResponse('https://www.youtube.com/youtubei/v1/player', Promise.resolve(rawEmbed), 'player');
  assert.equal(embedRes.__ytHyperOptShielded, undefined);
});

test('isPlayerStalledAtStart calls getStatsForNerds only once', () => {
  let statsCalls = 0;
  const player = {
    querySelector: () => ({ readyState: 0, buffered: { length: 0 } }),
    getPlayerStateObject: () => ({ isBuffering: true }),
    getStatsForNerds: () => {
      statsCalls += 1;
      return { buffer_health_seconds: '0.00 s', resolution: '0x0' };
    },
  };
  assert.equal(isPlayerStalledAtStart(player), true);
  assert.equal(statsCalls, 1);
});

test('stall-watchdog ignores stale timer after clearStall and skips onSeek when seeking === false', () => {
  const timers = [];
  const ctx = makeMinimalCtx({
    natives: {
      setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
      clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
    },
  });
  let reloads = 0;
  const wd = psCreateStallWatchdog(ctx, {
    isActive: () => true,
    hasSpaNav: () => true,
    href: () => ({ watch: true }),
    watch: () => ({
      videoId: 'vid123',
      startSeconds: 0,
      player: {
        querySelector: () => ({ readyState: 0, buffered: { length: 0 } }),
        getPlayerStateObject: () => ({ isBuffering: true }),
        getStatsForNerds: () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' }),
      },
    }),
    vidState: () => ({ exhausted: false, patchedOnce: false, idx: 0, lastPatchedIdx: -1 }),
    reload: () => { reloads += 1; },
  });
  const video = { ended: false, paused: false, seeking: false, isConnected: true };
  wd.armWait(video);
  assert.equal(timers.length, 1);
  // onSeek with explicit seeking === false must NOT re-arm or clear
  wd.onSeek(video);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].cleared, false);
  // clearStall invalidates timer generation
  wd.clearStall();
  timers[0].fn();
  assert.equal(reloads, 0);
});

test('storeBoundedGetWatch drops oversized entry before mutating existing cache', () => {
  const map = new Map();
  const existing = { bytes: new Uint8Array(100), byteLength: 100, expiresAt: Date.now() + 60_000 };
  map.set('keep', existing);
  const huge = { bytes: new Uint8Array(1000), byteLength: 1000, expiresAt: Date.now() + 60_000 };
  storeBoundedGetWatch(map, 'huge', huge, 4, 500);
  assert.equal(map.has('huge'), false);
  assert.equal(map.has('keep'), true);
});

test('wtWaitFlightWithTimeoutAndAbort resolves settled promise even if sibling abortController aborts', async () => {
  const ac = new AbortController();
  let resolveInner;
  const inner = new Promise((r) => { resolveInner = r; });
  const waited = wtWaitFlightWithTimeoutAndAbort(inner, null, ac, 5000);
  ac.abort();
  resolveInner('late-value');
  assert.equal(await waited, 'late-value');
});

test('idle-ui-slice bounds cancelled set to 512 entries', () => {
  const ctx = makeMinimalCtx();
  const q = wtIdleCreateUiSliceQueue({
    ctx,
    win: ctx.win,
    enqueueMicrotask: (fn) => fn(),
    nowMs: () => 0,
    hasMicroJobs: () => true,
  });
  for (let i = 1; i <= 600; i++) q.cancel(-i);
  assert.ok(q.cancelled.size <= 512);
});

test('wrapShieldResponse supports chained res.clone().clone() after consuming root response', async () => {
  const ctx = makeMinimalCtx();
  const shield = installPlayerShield(ctx);

  const makeMockResponse = (label) => {
    const obj = {
      label,
      used: false,
      async json() {
        if (this.used) throw new TypeError(`body used on ${this.label}`);
        this.used = true;
        return { playabilityStatus: { status: 'OK' }, _label: this.label };
      },
      clone() {
        if (this.used) throw new TypeError(`body used on ${this.label}`);
        return makeMockResponse(`${this.label}-clone`);
      },
    };
    return obj;
  };

  const root = makeMockResponse('root');
  const wrapped = await shield.handleFetchResponse(
    'https://www.youtube.com/youtubei/v1/player',
    Promise.resolve(root),
    'player'
  );
  const c1 = wrapped.clone();
  await wrapped.json(); // consume root
  assert.equal(root.used, true);
  // Cloning c1 must clone c1, NOT the consumed root!
  const c2 = c1.clone();
  const data1 = await c1.json();
  const data2 = await c2.json();
  assert.equal(data1._label, 'root-clone');
  assert.equal(data2._label, 'root-clone-clone');
  assert.equal(c1.__ytHyperOptShielded, true);
  assert.equal(c2.__ytHyperOptShielded, true);
});

test('wrapShieldResponse does not mark response shielded when setting res.json throws', async () => {
  const ctx = makeMinimalCtx();
  const shield = installPlayerShield(ctx);

  const badJsonRes = {
    __ytHyperOptShielded: undefined,
    clone: null,
  };
  Object.defineProperty(badJsonRes, 'json', {
    configurable: true,
    get() { return async () => ({ playabilityStatus: { status: 'OK' } }); },
    set() { throw new TypeError('Xray setter denied'); },
  });

  const out = await shield.handleFetchResponse(
    'https://www.youtube.com/youtubei/v1/player',
    Promise.resolve(badJsonRes),
    'player'
  );
  assert.equal(out, badJsonRes);
  assert.equal(out.__ytHyperOptShielded, undefined);
});
