import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  SHIELD_MODES,
  patchPlaybackPayload,
  cleanPlayerResponseObject,
  hasSabrBackoff,
  isInterruptionSnackbarText,
  isShieldExcludedHref,
  installPlayerShield,
} from '../src/core/player-shield.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { parseTimeParamSeconds } from '../src/core/dom-helpers.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function makeBasePlayerPayload(overrides = {}) {
  return {
    videoId: 'vidA123',
    context: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20261206.00.00',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0',
        configInfo: { appInstallData: 'secret-token', coldConfigData: 'keep' },
      },
    },
    playbackContext: {
      contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' },
    },
    ...overrides,
  };
}

function makeMockEnv({ href = 'https://www.youtube.com/watch?v=vidA123&t=42', readyState = 'complete', player = null } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = [];
  let hidden = false;

  class MockDocument {}
  Object.defineProperty(MockDocument.prototype, 'visibilityState', {
    get() {
      return hidden ? 'hidden' : 'visible';
    },
    configurable: true,
  });

  const doc = new MockDocument();
  doc.readyState = readyState;
  Object.defineProperty(doc, 'hidden', {
    get() {
      return hidden;
    },
    set(v) {
      hidden = Boolean(v);
    },
    configurable: true,
  });
  doc._elements = new Map();
  doc.getElementById = (id) => (id === 'movie_player' ? player : doc._elements.get(id) || null);
  doc.querySelector = (sel) => doc._elements.get(sel) || null;
  doc.querySelectorAll = (sel) => doc._elements.get(`all:${sel}`) || [];
  doc.addEventListener = (type, fn) => {
    const arr = docListeners.get(type) || [];
    arr.push(fn);
    docListeners.set(type, arr);
  };

  // Isolate JSON inside a lightweight clone so tests don't mutate globalThis.JSON
  const isolatedJson = {
    stringify: JSON.stringify.bind(JSON),
    parse: JSON.parse.bind(JSON),
  };

  // Isolated Function constructor & prototype for cold-load probe tests
  const fnRealm = vm.runInNewContext('({ Function, Reflect })');

  const win = {
    document: doc,
    Document: MockDocument,
    JSON: isolatedJson,
    Function: fnRealm.Function,
    Reflect: fnRealm.Reflect,
    location: { href, origin: 'https://www.youtube.com', pathname: new URL(href).pathname },
    MutationObserver: class MockMO {
      constructor(cb) {
        this.cb = cb;
      }
      observe() {}
      disconnect() {}
    },
    addEventListener: (type, fn) => {
      const arr = winListeners.get(type) || [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
  };

  const config = { ...DEFAULT_CONFIG, proactiveAdShield: true, enabled: true };
  const stats = createStats();
  const natives = {
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    fetch: null,
  };

  return {
    ctx: { win, doc, config, stats, natives, useUnifiedFetch: true },
    win,
    doc,
    config,
    stats,
    timers,
    emitDoc: (type, ev = {}) => (docListeners.get(type) || []).slice().forEach((fn) => fn(ev)),
    emitWin: (type, ev = {}) => (winListeners.get(type) || []).slice().forEach((fn) => fn(ev)),
    setHidden: (v) => {
      hidden = Boolean(v);
    },
  };
}

test('patchPlaybackPayload applies all fallback modes without mutating shared context.client', () => {
  const shared = makeBasePlayerPayload();
  const r1 = patchPlaybackPayload(shared, 'param_first', { now: 1700000000000 });
  assert.equal(r1.modified, true);
  assert.equal(r1.payload.params, 'eAFgAQ');
  assert.equal(r1.payload.playbackContext.params, 'eAFgAQ');
  assert.equal(r1.payload.playbackContext.contentPlaybackContext.lactMilliseconds, '1700000000000');
  assert.equal('appInstallData' in r1.payload.context.client.configInfo, false);
  assert.equal(r1.payload.context.client.configInfo.coldConfigData, 'keep');
  // Original untouched
  assert.equal(shared.params, undefined);
  assert.equal(shared.context.client.configInfo.appInstallData, 'secret-token');

  // Idempotent on param_first
  const r1Again = patchPlaybackPayload(r1.payload, 'param_first', { now: 1700000000500 });
  assert.equal(r1Again.modified, false);

  // param_second sets 8AUB + clientScreen CHANNEL when no playlist
  const r2 = patchPlaybackPayload(shared, 'param_second', { now: 1700000001000 });
  assert.equal(r2.modified, true);
  assert.equal(r2.payload.params, '8AUB');
  assert.equal(r2.payload.context.client.clientScreen, 'CHANNEL');
  assert.equal(shared.context.client.clientScreen, undefined);

  // param_second preserves clientScreen when playlistId is present and is idempotent
  const plPayload = makeBasePlayerPayload({ playlistId: 'PL123' });
  const r2Pl = patchPlaybackPayload(plPayload, 'param_second', { now: 1700000001000 });
  assert.equal(r2Pl.modified, true);
  assert.equal(r2Pl.payload.params, '8AUB');
  assert.equal(r2Pl.payload.context.client.clientScreen, undefined);
  assert.equal(patchPlaybackPayload(r2Pl.payload, 'param_second', { now: 1700000002000 }).modified, false);

  // pyv
  const r3 = patchPlaybackPayload(shared, 'pyv', { now: 1700000001000 });
  assert.deepEqual(r3.payload.playbackContext.adPlaybackContext, { pyv: true });

  // client_screen
  const r4 = patchPlaybackPayload(shared, 'client_screen', { now: 1700000001000 });
  assert.equal(r4.payload.context.client.clientScreen, 'CHANNEL');

  // ad_type
  const r5 = patchPlaybackPayload(shared, 'ad_type', { now: 1700000001000 });
  assert.deepEqual(r5.payload.playbackContext.adPlaybackContext, { adType: 'AD_TYPE_INSTREAM' });

  // none
  const r6 = patchPlaybackPayload(shared, 'none', { now: 1700000001000 });
  assert.equal(r6.modified, false);
  assert.equal(r6.payload, shared);
});

test('patchPlaybackPayload handles /get_watch playerRequest, mobile lact-only, and skip guards', () => {
  const gw = {
    context: { client: { clientName: 'WEB', configInfo: { appInstallData: 'tok' } } },
    playerRequest: {
      videoId: 'gwVid1',
      playbackContext: { contentPlaybackContext: {} },
    },
    watchNextRequest: { videoId: 'gwVid1' },
  };
  const rgw = patchPlaybackPayload(gw, 'param_first', { now: 12345 });
  assert.equal(rgw.modified, true);
  assert.equal(rgw.videoId, 'gwVid1');
  assert.equal(rgw.payload.params, 'eAFgAQ');
  assert.equal(rgw.payload.playerRequest.params, 'eAFgAQ');
  assert.equal(rgw.payload.playerRequest.playbackContext.contentPlaybackContext.lactMilliseconds, '12345');

  // Mobile host updates lactMilliseconds only (no desktop params)
  const mob = patchPlaybackPayload(makeBasePlayerPayload(), 'param_first', { isMobile: true, now: 999 });
  assert.equal(mob.modified, true);
  assert.equal(mob.payload.params, undefined);
  assert.equal(mob.payload.playbackContext.contentPlaybackContext.lactMilliseconds, '999');

  // Skip YAHI*, createCommentParams, shorts graftUrl, existing adPlaybackContext on param_first
  assert.equal(patchPlaybackPayload(makeBasePlayerPayload({ params: 'YAHIAQE' }), 'param_first').modified, false);
  assert.equal(patchPlaybackPayload(makeBasePlayerPayload({ createCommentParams: 'x' }), 'param_first').modified, false);
  assert.equal(patchPlaybackPayload(makeBasePlayerPayload({ captionsRequested: true }), 'param_first').modified, false);
  const shorts = makeBasePlayerPayload();
  shorts.context.client.mainAppWebInfo = { graftUrl: '/shorts/abc' };
  assert.equal(patchPlaybackPayload(shorts, 'param_first').modified, false);

  // Stale uBO UA tags are stripped (not yielded to forever!) when active, preserved only when mode === 'none'
  const uboTagged = makeBasePlayerPayload();
  uboTagged.context.client.userAgent = 'Mozilla/5.0 (X11; Linux x86_64; channel) Firefox/162.0';
  const rUbo = patchPlaybackPayload(uboTagged, 'param_first', { now: 12345 });
  assert.equal(rUbo.modified, true);
  assert.equal(rUbo.payload.params, 'eAFgAQ');
  assert.equal(rUbo.payload.context.client.userAgent, 'Mozilla/5.0 (X11; Linux x86_64) Firefox/162.0');
  assert.equal(uboTagged.context.client.userAgent.includes('; channel'), true);
  assert.equal(patchPlaybackPayload(uboTagged, 'none').modified, false);

  const explicitAd = makeBasePlayerPayload();
  explicitAd.playbackContext.adPlaybackContext = { pyv: true };
  assert.equal(patchPlaybackPayload(explicitAd, 'param_first').modified, false);
  // Transitioning from pyv fallback to client_screen cleanly strips our own pyv adPlaybackContext
  const rTrans = patchPlaybackPayload(explicitAd, 'client_screen', { now: 12345 });
  assert.equal(rTrans.modified, true);
  assert.equal(rTrans.payload.context.client.clientScreen, 'CHANNEL');
  assert.equal(rTrans.payload.playbackContext.adPlaybackContext, undefined);
});

test('cleanPlayerResponseObject strips muteOnStart/youThereRenderer, fixes locked speed, and preserves genuine errors', () => {
  const pr = {
    videoDetails: { videoId: 'v1' },
    playabilityStatus: { status: 'OK' },
    playerConfig: {
      audioConfig: { muteOnStart: true, loudnessDb: -3 },
      granularVariableSpeedConfig: { minimumPlaybackRate: 100, maximumPlaybackRate: 100 },
    },
    messages: [{ youThereRenderer: { configData: {} } }, { mealbarPromoRenderer: {} }],
  };
  const r = cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(r.cleaned, true);
  assert.equal(r.unplayable, false);
  assert.equal(pr.playerConfig.audioConfig.muteOnStart, undefined);
  assert.equal(pr.playerConfig.audioConfig.loudnessDb, -3);
  assert.equal(pr.messages.length, 1);
  assert.ok('mealbarPromoRenderer' in pr.messages[0]);
  assert.equal(pr.playerConfig.granularVariableSpeedConfig.minimumPlaybackRate, 25);
  assert.equal(pr.playerConfig.granularVariableSpeedConfig.maximumPlaybackRate, 200);
  assert.ok(pr.playerConfig.granularVariableSpeedConfig.defaultPlaybackRateOptions.length >= 5);

  // Streaming array chunk
  const chunk = [{ playerResponse: { playabilityStatus: { status: 'UNPLAYABLE' }, videoDetails: { videoId: 'v2' } } }];
  const rc = cleanPlayerResponseObject(chunk, 'param_first', true);
  assert.equal(rc.unplayable, true);
  assert.equal(rc.videoId, 'v2');

  // Preserve LOGIN_REQUIRED, CONTENT_CHECK_REQUIRED, captcha, genuine 2802245 link
  assert.equal(cleanPlayerResponseObject({ playabilityStatus: { status: 'LOGIN_REQUIRED' } }).preserve, true);
  assert.equal(cleanPlayerResponseObject({ playabilityStatus: { status: 'CONTENT_CHECK_REQUIRED' } }).preserve, true);
  assert.equal(
    cleanPlayerResponseObject({
      playabilityStatus: { status: 'UNPLAYABLE', errorScreen: { playerCaptchaViewModel: {} } },
    }).preserve,
    true
  );
  assert.equal(
    cleanPlayerResponseObject({
      playabilityStatus: {
        status: 'UNPLAYABLE',
        errorScreen: {
          playerErrorMessageRenderer: {
            subreason: {
              runs: [{ navigationEndpoint: { urlEndpoint: { url: '//support.google.com/youtube/answer/2802245' } } }],
            },
          },
        },
      },
    }).preserve,
    true
  );
});

test('hasSabrBackoff detects nested backoffTimeMs safely including cycles and throwing getters', () => {
  const cyc = { requestNumber: 1, snapshot: { nested: {} } };
  cyc.snapshot.nested.self = cyc;
  Object.defineProperty(cyc.snapshot, 'boom', {
    enumerable: true,
    get() {
      throw new Error('denied');
    },
  });
  assert.deepEqual(hasSabrBackoff(cyc), { found: false, hasBackoff: false });

  cyc.snapshot.nested.backoffTimeMs = undefined;
  assert.deepEqual(hasSabrBackoff(cyc), { found: true, hasBackoff: false });

  cyc.snapshot.nested.backoffTimeMs = 0;
  assert.deepEqual(hasSabrBackoff(cyc), { found: true, hasBackoff: false });

  cyc.snapshot.nested.backoffTimeMs = 5000;
  assert.deepEqual(hasSabrBackoff(cyc), { found: true, hasBackoff: true });

  cyc.snapshot.nested.backoffTimeMs = '7500';
  assert.deepEqual(hasSabrBackoff(cyc), { found: true, hasBackoff: true });
});

test('isInterruptionSnackbarText matches interruption notices and preserves normal toasts', () => {
  assert.equal(isInterruptionSnackbarText('Votre lecteur se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('  Experiencing interruptions?  '), true);
  assert.equal(isInterruptionSnackbarText('Kesintiler mi yaşıyorsunuz?'), true);
  assert.equal(isInterruptionSnackbarText('Возникли неполадки?'), true);
  assert.equal(isInterruptionSnackbarText('Film nie odtwarza się płynnie?'), true);

  assert.equal(isInterruptionSnackbarText('Lien copié dans le presse-papiers'), false);
  assert.equal(isInterruptionSnackbarText('Link copied to clipboard'), false);
  assert.equal(isInterruptionSnackbarText('Ajouté à Regarder plus tard'), false);
  assert.equal(isShieldExcludedHref('https://www.youtube.com/shorts/abc'), true);
  assert.equal(isShieldExcludedHref('https://www.youtube.com/watch?v=abc'), false);
});

test('installPlayerShield tracks per-video modes, avoids double-advance, and restores visibilityState cleanly', () => {
  const reloads = [];
  const player = {
    getPlayerResponse: () => ({
      videoDetails: { videoId: 'vidA123' },
      playabilityStatus: { status: 'UNPLAYABLE' },
    }),
    getVideoData: () => ({ video_id: 'vidA123', errorCode: 2 }),
    getCurrentTime: () => 0,
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const env = makeMockEnv({ player });
  const shield = installPlayerShield(env.ctx);

  // Send patched request for vidA123 via JSON.stringify wrapper
  const outA = JSON.parse(env.win.JSON.stringify(makeBasePlayerPayload({ videoId: 'vidA123' })));
  assert.equal(outA.params, 'eAFgAQ');
  assert.equal(env.stats.playerShieldPatched, 1);

  // visibilityState overridden to 'visible' while doc.hidden remains genuine!
  env.setHidden(true);
  assert.equal(env.doc.hidden, true);
  assert.equal(env.doc.visibilityState, 'visible');

  // Unplayable response advances vidA123 from param_first (0) -> param_second (1)
  env.win.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'vidA123' }, playabilityStatus: { status: 'UNPLAYABLE' } }));
  assert.equal(shield.getMode('vidA123'), 'param_second');

  // Hovering/prefetching vidB999 does NOT affect vidA123 mode
  const outB = JSON.parse(env.win.JSON.stringify(makeBasePlayerPayload({ videoId: 'vidB999' })));
  assert.equal(outB.params, 'eAFgAQ');
  assert.equal(shield.getMode('vidA123'), 'param_second');
  assert.equal(shield.getMode('vidB999'), 'param_first');

  // checkPlayerErrorState triggers reload WITHOUT skipping param_second (no double-advance!)
  shield.checkPlayerErrorState();
  assert.equal(reloads.length, 1);
  assert.deepEqual(reloads[0], { id: 'vidA123', t: 42 });
  assert.equal(shield.getMode('vidA123'), 'param_second');
  assert.equal(env.stats.playerShieldRecoveries, 1);

  // Toggling config off restores original visibilityState descriptor
  env.config.proactiveAdShield = false;
  shield.updateConfig();
  assert.equal(env.doc.visibilityState, 'hidden');
});

test('installPlayerShield cold-load SABR probe detects backoffTimeMs, restores Function.prototype.call, and reloads once', () => {
  const reloads = [];
  const player = {
    getCurrentTime: () => 0,
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const env = makeMockEnv({ readyState: 'loading', player });
  const origCall = env.win.Function.prototype.call;

  installPlayerShield(env.ctx);
  env.win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };
  assert.notEqual(env.win.Function.prototype.call, origCall);

  // Simulate YouTube calling fn.call(sabrState) where thisArg has requestNumber + snapshot.backoffTimeMs
  const sabrFn = new env.win.Function('return this.requestNumber;');
  const sabrState = { requestNumber: 1, snapshot: { backoffTimeMs: 6000 } };
  const ret = sabrFn.call(sabrState);
  assert.equal(ret, 1);

  // Immediately restored right after detecting backoffTimeMs!
  assert.equal(env.win.Function.prototype.call, origCall);

  env.emitDoc('DOMContentLoaded');
  assert.equal(reloads.length, 1);
  assert.deepEqual(reloads[0], { id: 'vidA123', t: 42 });
});

test('installPlayerShield cold-load SABR probe detaches immediately with zero reload when no backoff', () => {
  const reloads = [];
  const player = { loadVideoById: (id, t) => reloads.push({ id, t }) };
  const env = makeMockEnv({ readyState: 'loading', player });
  const origCall = env.win.Function.prototype.call;

  installPlayerShield(env.ctx);
  const sabrFn = new env.win.Function('return 7;');
  assert.equal(sabrFn.call({ requestNumber: 1, snapshot: { backoffTimeMs: undefined } }), 7);
  assert.equal(env.win.Function.prototype.call, origCall);

  env.emitDoc('DOMContentLoaded');
  assert.equal(reloads.length, 0);
});

test('installPlayerShield hides only interruption snackbar and recovers stalled player', () => {
  const reloads = [];
  const player = {
    getPlayerStateObject: () => ({ isBuffering: true }),
    getStatsForNerds: () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' }),
    getCurrentTime: () => 0,
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const env = makeMockEnv({ player });
  const shield = installPlayerShield(env.ctx);

  const makeToast = (text) => {
    const props = {};
    const container = {
      style: {
        get display() {
          return props.display || '';
        },
        setProperty(k, v) {
          props[k] = v;
        },
      },
    };
    return {
      container,
      titleEl: {
        textContent: text,
        closest: (sel) => (sel === '.ytSnackbarContainerOpened' ? container : null),
      },
    };
  };

  const badToast = makeToast('Votre lecteur se bloque ?');
  const goodToast = makeToast('Lien copié dans le presse-papiers');
  const fakeRoot = {
    querySelectorAll: () => [goodToast.titleEl, badToast.titleEl],
  };

  shield.scanSnackbars(fakeRoot);
  assert.equal(badToast.container.style.display, 'none');
  assert.equal(goodToast.container.style.display, '');
  assert.equal(env.stats.playerShieldToastsHidden, 1);
  assert.equal(reloads.length, 1);
  assert.equal(reloads[0].id, 'vidA123');
});

test('installPlayerShield skips YouTube Premium accounts', () => {
  const env = makeMockEnv();
  env.win.ytInitialData = {
    topbar: {
      desktopTopbarRenderer: {
        logo: { topbarLogoRenderer: { iconImage: { iconType: 'YOUTUBE_PREMIUM_LOGO' } } },
      },
    },
  };
  installPlayerShield(env.ctx);
  const out = JSON.parse(env.win.JSON.stringify(makeBasePlayerPayload()));
  assert.equal(out.params, undefined);
  assert.equal(env.stats.playerShieldPatched, 0);
});

test('net-pipeline + telemetry-silencer reuse single fetch/XHR hooks for pre-stringified bodies and Response.json()', async () => {
  const fetchCalls = [];
  const env = makeMockEnv();
  env.ctx.natives.fetch = async (input, init) => {
    fetchCalls.push({ input, init });
    return {
      status: 200,
      json: async () => ({
        videoDetails: { videoId: 'vidFetch' },
        playabilityStatus: { status: 'OK' },
        playerConfig: { audioConfig: { muteOnStart: true } },
      }),
    };
  };

  const xhrSent = [];
  class MockXHR {
    open(method, url) {
      this._url = url;
    }
    send(body) {
      xhrSent.push({ url: this._url, body });
    }
    abort() {}
  }
  env.win.XMLHttpRequest = MockXHR;

  const telemetry = installTelemetrySilencer(env.ctx);
  const shield = installPlayerShield(env.ctx);
  env.ctx.onXhrSend = (urlStr, body) => shield.handleXhrSend(urlStr, body);
  installNetPipeline(env.ctx, { telemetry, playerShield: shield });

  // Pre-stringified JSON (bypasses env.win.JSON.stringify!)
  const rawBody = JSON.stringify(makeBasePlayerPayload({ videoId: 'vidFetch' }));
  const res = await env.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: rawBody,
  });
  const sentBody = JSON.parse(fetchCalls[0].init.body);
  assert.equal(sentBody.params, 'eAFgAQ');

  const data = await res.json();
  assert.equal(data.playerConfig.audioConfig.muteOnStart, undefined);

  // XHR fallback
  const xhr = new env.win.XMLHttpRequest();
  xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
  xhr.send(JSON.stringify(makeBasePlayerPayload({ videoId: 'vidXhr' })));
  assert.equal(JSON.parse(xhrSent[0].body).params, 'eAFgAQ');

  // Non-player endpoint untouched
  const xhr2 = new env.win.XMLHttpRequest();
  xhr2.open('POST', 'https://www.youtube.com/youtubei/v1/browse');
  const browseRaw = JSON.stringify({ context: { client: { clientName: 'WEB' } }, browseId: 'FEwhat_to_watch' });
  xhr2.send(browseRaw);
  assert.equal(xhrSent[1].body, browseRaw);
  assert.equal(SHIELD_MODES.length, 6);
});

test('installPlayerShield cold-load cleans SSR /watch without double-starting playback when no SABR backoff or stall occurs', () => {
  const reloads = [];
  const player = {
    getCurrentTime: () => 0.4,
    getPlayerResponse: () => ({ playabilityStatus: { status: 'OK' } }),
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const env = makeMockEnv({ readyState: 'loading', player });
  env.win.ytInitialPlayerResponse = {
    videoDetails: { videoId: 'vidA123' },
    playabilityStatus: { status: 'OK' },
    streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' },
    adPlacements: [{ fake: 1 }],
    adSlots: [{ fake: 2 }],
    playerAds: [{ fake: 3 }],
  };
  env.win.ytcfg = {
    data_: {
      INNERTUBE_CONTEXT: {
        client: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; channel) Firefox/162.0' },
      },
    },
  };
  const origCall = env.win.Function.prototype.call;

  installPlayerShield(env.ctx);
  assert.notEqual(env.win.Function.prototype.call, origCall);

  // yt-player-updated and DOMContentLoaded fire on a healthy cold refresh before any SABR snapshot
  env.emitWin('yt-player-updated');
  env.emitDoc('DOMContentLoaded');

  // Function.prototype.call restored at DCL, ads stripped, stale UA scrubbed, and ZERO video reload/double-start
  assert.equal(env.win.Function.prototype.call, origCall);
  assert.equal(env.win.ytInitialPlayerResponse.adPlacements, undefined);
  assert.equal(env.win.ytInitialPlayerResponse.adSlots, undefined);
  assert.equal(env.win.ytInitialPlayerResponse.playerAds, undefined);
  assert.equal(env.win.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent.includes('; channel'), false);
  assert.equal(reloads.length, 0);
});

test('installPlayerShield skips cold-load reload on LOGIN_REQUIRED even with SABR backoff, and recovers on genuine startup stall or UNPLAYABLE', () => {
  const reloads1 = [];
  const env1 = makeMockEnv({
    readyState: 'loading',
    player: {
      getCurrentTime: () => 0,
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'vidA123' },
        playabilityStatus: { status: 'LOGIN_REQUIRED' },
      }),
      loadVideoById: (id, t) => reloads1.push({ id, t }),
    },
  });
  env1.win.ytInitialPlayerResponse = {
    videoDetails: { videoId: 'vidA123' },
    playabilityStatus: { status: 'LOGIN_REQUIRED' },
  };
  const origCall1 = env1.win.Function.prototype.call;
  installPlayerShield(env1.ctx);
  assert.equal(env1.win.Function.prototype.call, origCall1, 'Should not deopt Function.prototype.call before ytInitialPlayerResponse');
  env1.win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };
  const sabrFn1 = new env1.win.Function('return this.requestNumber;');
  sabrFn1.call({ requestNumber: 1, snapshot: { backoffTimeMs: 5000 } });
  const t1 = env1.timers.find((t) => !t.cleared && t.ms === 0);
  if (t1) t1.fn();
  env1.emitDoc('DOMContentLoaded');
  assert.equal(reloads1.length, 0);

  // Genuine startup stall after normal cold load still recovers via loadVideoById
  const reloads2 = [];
  const env2 = makeMockEnv({
    readyState: 'loading',
    player: {
      getCurrentTime: () => 0,
      getPlayerStateObject: () => ({ isBuffering: true }),
      getStatsForNerds: () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' }),
      getPlayerResponse: () => ({ videoDetails: { videoId: 'vidA123' }, playabilityStatus: { status: 'OK' } }),
      loadVideoById: (id, t) => reloads2.push({ id, t }),
    },
  });
  installPlayerShield(env2.ctx);
  env2.win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };
  env2.emitDoc('DOMContentLoaded');
  assert.equal(reloads2.length, 0);

  const video = { tagName: 'VIDEO', seeking: false, closest: () => null };
  env2.emitDoc('waiting', { target: video });
  const stallTimer = env2.timers.find((t) => !t.cleared && t.ms === 2000);
  assert.ok(stallTimer, 'Expected 2000ms unpatched startup stall watchdog');
  stallTimer.fn();
  assert.equal(reloads2.length, 1);
  assert.deepEqual(reloads2[0], { id: 'vidA123', t: 42 });

  // Genuine UNPLAYABLE on cold SSR load still recovers immediately at DOMContentLoaded
  const reloads3 = [];
  const env3 = makeMockEnv({
    readyState: 'loading',
    player: {
      getCurrentTime: () => 0,
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'vidA123' },
        playabilityStatus: { status: 'UNPLAYABLE' },
      }),
      loadVideoById: (id, t) => reloads3.push({ id, t }),
    },
  });
  installPlayerShield(env3.ctx);
  env3.emitDoc('DOMContentLoaded');
  assert.equal(reloads3.length, 1);
  assert.deepEqual(reloads3[0], { id: 'vidA123', t: 42 });
});

test('installPlayerShield patches TextEncoder, Request, binary fetch/XHR, about:blank iframe, and /get_watch array[1] + SPA muteOnStart', async () => {
  const env = makeMockEnv({ href: 'https://www.youtube.com/' });
  env.ctx.isWatchNavActive = () => true;

  class MockTextEncoder {
    encode(str) {
      return new TextEncoder().encode(str);
    }
  }
  class MockRequest {
    constructor(input, init) {
      this.url = typeof input === 'string' ? input : input?.url || '';
      this.body = init?.body;
    }
  }
  class MockNode {}
  MockNode.prototype.appendChild = function appendChild(child) {
    return child;
  };
  env.win.TextEncoder = MockTextEncoder;
  env.win.TextDecoder = TextDecoder;
  env.win.Request = MockRequest;
  env.win.Node = MockNode;
  env.win.fetch = () => Promise.resolve({});

  const shield = installPlayerShield(env.ctx);

  // 1. TextEncoder.prototype.encode patches pre-stringified playback payload
  const rawStr = JSON.stringify(makeBasePlayerPayload({ videoId: 'vidEnc1' }));
  const encoded = new env.win.TextEncoder().encode(rawStr);
  const decodedEnc = JSON.parse(new TextDecoder().decode(encoded));
  assert.equal(decodedEnc.params, 'eAFgAQ');
  assert.equal('appInstallData' in decodedEnc.context.client.configInfo, false);

  // 2. window.Request constructor patches both string and Uint8Array bodies on /get_watch & /player
  const req1 = new env.win.Request('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidReq1' })),
  });
  assert.equal(req1 instanceof MockRequest, true);
  assert.equal(JSON.parse(req1.body).params, 'eAFgAQ');

  const rawBin = new TextEncoder().encode(JSON.stringify(makeBasePlayerPayload({ videoId: 'vidBin1' })));
  const req2 = new env.win.Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: rawBin,
  });
  assert.equal(JSON.parse(new TextDecoder().decode(req2.body)).params, 'eAFgAQ');

  // 3. handleOutboundFetch handles binary Uint8Array body directly
  const outFetch = shield.handleOutboundFetch(
    'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    { method: 'POST', body: rawBin },
    'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false'
  );
  assert.ok(outFetch);
  assert.equal(JSON.parse(new TextDecoder().decode(outFetch.init.body)).params, 'eAFgAQ');

  // 4. about:blank iframe inherits patched fetch, Request, JSON, TextEncoder
  const iframeWin = {
    fetch: () => 'clean',
    Request: class CleanReq {},
    JSON: { stringify: () => 'clean', parse: () => 'clean' },
    TextEncoder: class CleanTE {},
  };
  iframeWin.TextEncoder.prototype.encode = () => new Uint8Array();
  const iframe = { tagName: 'IFRAME', src: 'about:blank', contentWindow: iframeWin };
  new MockNode().appendChild(iframe);
  assert.equal(iframeWin.fetch, env.win.fetch);
  assert.equal(iframeWin.Request, env.win.Request);
  assert.equal(iframeWin.JSON.stringify, env.win.JSON.stringify);
  assert.equal(iframeWin.JSON.parse, env.win.JSON.parse);
  assert.equal(iframeWin.TextEncoder.prototype.encode, env.win.TextEncoder.prototype.encode);

  // 5. /get_watch streaming array where playerResponse is at index 1 strips ads + muteOnStart while href is still '/'
  const streamed = env.win.JSON.parse(
    JSON.stringify([
      { watchNextResponse: { contents: {} } },
      {
        playerResponse: {
          videoDetails: { videoId: 'vidSpa1' },
          playabilityStatus: { status: 'OK' },
          adPlacements: [{}],
          adSlots: [{}],
          playerAds: [{}],
          playerConfig: { audioConfig: { muteOnStart: true } },
        },
      },
    ])
  );
  assert.equal(streamed[1].playerResponse.adPlacements, undefined);
  assert.equal(streamed[1].playerResponse.adSlots, undefined);
  assert.equal(streamed[1].playerResponse.playerAds, undefined);
  assert.equal(streamed[1].playerResponse.playerConfig.audioConfig.muteOnStart, undefined);
});

test('installPlayerShield waiting watchdog recovers fast startup stall and unpatched seek stall (and cancels on playing)', () => {
  const reloads = [];
  const curTime = 185.7;
  const isBuf = true;
  const player = {
    getPlayerStateObject: () => ({ isBuffering: isBuf }),
    getStatsForNerds: () => ({ buffer_health_seconds: '0.00 s', resolution: '1920x1080' }),
    getCurrentTime: () => curTime,
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const env = makeMockEnv({ player });
  installPlayerShield(env.ctx);

  const video = { tagName: 'VIDEO', seeking: true, closest: () => null };
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].ms, 2000);

  // Playing clears watchdog before it fires
  env.emitDoc('playing', { target: video });
  assert.equal(env.timers[0].cleared, true);

  // Seeking stall on unpatched session triggers recovery at floor(currentTime) = 185
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 2);
  env.timers[1].fn();
  assert.equal(reloads.length, 1);
  assert.deepEqual(reloads[0], { id: 'vidA123', t: 185 });
});

test('installPlayerShield cold-load accelerates backoff reload, yt-player-updated, and uses 16ms->50ms adaptive polling', () => {
  // 1. SABR backoff triggers cold_backoff immediately before DOMContentLoaded and never double-reloads
  const reloads1 = [];
  const player1 = { getCurrentTime: () => 0, loadVideoById: (id, t) => reloads1.push({ id, t }) };
  const env1 = makeMockEnv({ readyState: 'loading', player: player1, href: 'https://www.youtube.com/watch?v=vidFast1&t=1m30s' });
  const origCall1 = env1.win.Function.prototype.call;
  installPlayerShield(env1.ctx);
  assert.equal(env1.win.Function.prototype.call, origCall1, 'Should not deopt Function.prototype.call before ytInitialPlayerResponse');
  env1.win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };
  const sabrFn = new env1.win.Function('return this.requestNumber;');
  sabrFn.call({ requestNumber: 1, snapshot: { backoffTimeMs: 4000 } });

  const backoffTimer = env1.timers.find((t) => !t.cleared && t.ms === 0);
  assert.ok(backoffTimer, 'Expected immediate 0ms cold_backoff timer before DOMContentLoaded');
  backoffTimer.fn();
  assert.equal(reloads1.length, 1);
  assert.deepEqual(reloads1[0], { id: 'vidFast1', t: 90 });

  // Later DOMContentLoaded must NOT double-reload
  env1.emitDoc('DOMContentLoaded');
  assert.equal(reloads1.length, 1);

  // 2. yt-player-updated wakes up a pending cold_backoff reload immediately (and respects ?t=1h2m3s)
  const reloads2 = [];
  let latePlayer2 = null;
  const env2 = makeMockEnv({ readyState: 'loading', player: null, href: 'https://www.youtube.com/watch?v=vidFast2&t=1h2m3s' });
  env2.doc.getElementById = (id) => (id === 'movie_player' ? latePlayer2 : null);
  installPlayerShield(env2.ctx);
  env2.win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };
  const sabrFn2 = new env2.win.Function('return this.requestNumber;');
  sabrFn2.call({ requestNumber: 1, snapshot: { backoffTimeMs: 4000 } });
  const backoffTimer2 = env2.timers.find((t) => !t.cleared && t.ms === 0);
  backoffTimer2.fn(); // movie_player not ready yet -> arms poll timer
  assert.equal(reloads2.length, 0);
  latePlayer2 = { getCurrentTime: () => 0, loadVideoById: (id, t) => reloads2.push({ id, t }) };
  env2.emitWin('yt-player-updated');
  assert.equal(reloads2.length, 1);
  assert.deepEqual(reloads2[0], { id: 'vidFast2', t: 3723 });
  env2.emitDoc('DOMContentLoaded');
  assert.equal(reloads2.length, 1);

  // 3. yt-player-updated does NOT reload when no SABR backoff occurred (neither before nor after snapshot)
  const reloads3 = [];
  const player3 = { getCurrentTime: () => 0, loadVideoById: (id, t) => reloads3.push({ id, t }) };
  const env3 = makeMockEnv({ readyState: 'loading', player: player3 });
  installPlayerShield(env3.ctx);
  env3.emitWin('yt-player-updated');
  assert.equal(reloads3.length, 0);
  const sabrHealthyFn = new env3.win.Function('return 1;');
  sabrHealthyFn.call({ requestNumber: 1, snapshot: { backoffTimeMs: 0 } });
  env3.emitWin('yt-player-updated');
  assert.equal(reloads3.length, 0);

  // 4. Adaptive polling: 16ms during first 500ms, then 50ms when waiting for movie_player after SABR backoff
  const origNow = Date.now;
  let fakeNow = 10000;
  Date.now = () => fakeNow;
  try {
    const env4 = makeMockEnv({ readyState: 'loading', player: null });
    installPlayerShield(env4.ctx);
    env4.win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };
    const sabrFn4 = new env4.win.Function('return this.requestNumber;');
    sabrFn4.call({ requestNumber: 1, snapshot: { backoffTimeMs: 4000 } });
    env4.emitDoc('DOMContentLoaded');
    const fastPoll = env4.timers.find((t) => !t.cleared && t.ms === 16);
    assert.ok(fastPoll, 'Expected initial 16ms adaptive poll');
    fakeNow += 600;
    fastPoll.fn();
    const slowPoll = env4.timers.find((t) => !t.cleared && t.ms === 50);
    assert.ok(slowPoll, 'Expected fallback 50ms poll after 500ms fast window');
  } finally {
    Date.now = origNow;
  }

  // 5. parseTimeParamSeconds helper covers all formats cleanly
  assert.equal(parseTimeParamSeconds('42'), 42);
  assert.equal(parseTimeParamSeconds('42s'), 42);
  assert.equal(parseTimeParamSeconds('1m30s'), 90);
  assert.equal(parseTimeParamSeconds('1h2m3s'), 3723);
  assert.equal(parseTimeParamSeconds('0'), null);
  assert.equal(parseTimeParamSeconds('invalid'), null);
});

test('player-shield fallback modes (pyv, client_screen, ad_type) are idempotent with zero double-parse or double-count', () => {
  // Pure idempotence on pyv, client_screen, ad_type
  for (const mode of ['pyv', 'client_screen', 'ad_type']) {
    const first = patchPlaybackPayload(makeBasePlayerPayload(), mode, { now: 1700000000000 });
    assert.equal(first.modified, true, `Expected ${mode} to modify fresh payload`);
    const second = patchPlaybackPayload(first.payload, mode, { now: 1700000000500 });
    assert.equal(second.modified, false, `Expected ${mode} to be idempotent on second pass`);
  }

  // hyperShieldStringify -> handleOutboundFetch fast-skips via recent 2-string cache (no double count or double parse)
  const env = makeMockEnv({ href: 'https://www.youtube.com/watch?v=vidFall1' });
  let nativeParseCalls = 0;
  const realParse = JSON.parse;
  env.win.JSON.parse = function countedParse(text, reviver) {
    nativeParseCalls += 1;
    return realParse.call(JSON, text, reviver);
  };
  const shield = installPlayerShield(env.ctx);

  // Advance vidFall1 from param_first -> param_second -> pyv -> client_screen -> ad_type
  const advanceOnce = () => {
    env.win.JSON.stringify(makeBasePlayerPayload({ videoId: 'vidFall1' }));
    env.win.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'vidFall1' }, playabilityStatus: { status: 'UNPLAYABLE' } }));
  };
  advanceOnce(); // -> param_second
  advanceOnce(); // -> pyv
  assert.equal(shield.getMode('vidFall1'), 'pyv');

  for (const expectedMode of ['pyv', 'client_screen', 'ad_type']) {
    assert.equal(shield.getMode('vidFall1'), expectedMode);
    const patchedBefore = env.stats.playerShieldPatched;
    const body = env.win.JSON.stringify(makeBasePlayerPayload({ videoId: 'vidFall1' }));
    assert.equal(env.stats.playerShieldPatched, patchedBefore + 1);

    const parsesBefore = nativeParseCalls;
    const outbound = shield.handleOutboundFetch(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      { method: 'POST', body },
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
    );
    assert.equal(outbound, null, `Expected O(1) fast-skip on handleOutboundFetch for ${expectedMode}`);
    assert.equal(nativeParseCalls, parsesBefore, `Expected zero re-parse for ${expectedMode}`);
    assert.equal(env.stats.playerShieldPatched, patchedBefore + 1, `Expected zero double-count for ${expectedMode}`);

    if (expectedMode !== 'ad_type') {
      env.win.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'vidFall1' }, playabilityStatus: { status: 'UNPLAYABLE' } }));
    }
  }
});

test('installPlayerShield speculative prefetch does not pollute patchedOnce and post-patch waiting watchdog avoids dead timers', () => {
  const reloads = [];
  const isBuf = true;
  let bufHealth = '4.00 s';
  const player = {
    getPlayerStateObject: () => ({ isBuffering: isBuf }),
    getStatsForNerds: () => ({ buffer_health_seconds: bufHealth, resolution: '1920x1080' }),
    getCurrentTime: () => 50,
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const env = makeMockEnv({ player, href: 'https://www.youtube.com/watch?v=vidSpec1' });
  const shield = installPlayerShield(env.ctx);

  // Speculative prefetch patches payload but does NOT mark patchedOnce
  const pre = shield.patchPayload(makeBasePlayerPayload({ videoId: 'vidSpec1' }), { speculative: true });
  assert.equal(pre.params, 'eAFgAQ');

  // Unpatched session (because only speculative hover occurred) still arms 2000ms startup waiting timer
  const video = { tagName: 'VIDEO', seeking: false, closest: () => null };
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].ms, 2000);
  env.emitDoc('playing', { target: video });

  // Now perform a real (non-speculative) patch -> patchedOnce = true
  env.win.JSON.stringify(makeBasePlayerPayload({ videoId: 'vidSpec1' }));

  // Non-seeking waiting on already-patched playing video must NOT arm any dead timer
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1);

  // Seeking waiting on already-patched video arms conservative 4000ms timer
  video.seeking = true;
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 2);
  assert.equal(env.timers[1].ms, 4000);

  // With non-zero buffer health (4.00 s), firing does NOT reload
  env.timers[1].fn();
  assert.equal(reloads.length, 0);

  // With video.seeking && isBuffering && buffer_health_seconds === '0.00 s', firing recovers & advances mode
  bufHealth = '0.00 s';
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 3);
  assert.equal(env.timers[2].ms, 4000);
  env.timers[2].fn();
  assert.equal(reloads.length, 1);
  assert.equal(shield.getMode('vidSpec1'), 'param_second');
});

test('installPlayerShield extends about:blank iframe guard across insertBefore, append, prepend, replaceWith, and DocumentFragment', () => {
  const env = makeMockEnv({ href: 'https://www.youtube.com/watch?v=vidIframe1' });
  class MockTextEncoder { encode(s) { return new TextEncoder().encode(s); } }
  class MockRequest { constructor(u) { this.url = u; } }
  class MockXHR {}
  class MockNode {}
  MockNode.prototype.appendChild = function appendChild(node) {
    if (node?.nodeType === 11 && Array.isArray(node.childNodes)) node.childNodes.length = 0;
    return node;
  };
  MockNode.prototype.insertBefore = function insertBefore(node) {
    if (node?.nodeType === 11 && Array.isArray(node.childNodes)) node.childNodes.length = 0;
    return node;
  };
  class MockElement extends MockNode {}
  MockElement.prototype.append = function append(...nodes) {
    for (const n of nodes) if (n?.nodeType === 11 && Array.isArray(n.childNodes)) n.childNodes.length = 0;
  };
  MockElement.prototype.prepend = function prepend(...nodes) {
    for (const n of nodes) if (n?.nodeType === 11 && Array.isArray(n.childNodes)) n.childNodes.length = 0;
  };
  MockElement.prototype.replaceWith = function replaceWith(...nodes) {
    for (const n of nodes) if (n?.nodeType === 11 && Array.isArray(n.childNodes)) n.childNodes.length = 0;
  };

  env.win.TextEncoder = MockTextEncoder;
  env.win.TextDecoder = TextDecoder;
  env.win.Request = MockRequest;
  env.win.XMLHttpRequest = MockXHR;
  env.win.Node = MockNode;
  env.win.Element = MockElement;
  env.win.fetch = () => Promise.resolve({});

  installPlayerShield(env.ctx);

  const makeBlankIframe = () => {
    const cw = {
      fetch: () => 'clean',
      XMLHttpRequest: class CleanXHR {},
      Request: class CleanReq {},
      JSON: { stringify: () => 'clean', parse: () => 'clean' },
      TextEncoder: class CleanTE {},
    };
    cw.TextEncoder.prototype.encode = () => new Uint8Array();
    return { tagName: 'IFRAME', src: 'about:blank', contentWindow: cw };
  };

  const assertPatched = (iframe, label) => {
    const cw = iframe.contentWindow;
    assert.equal(cw.fetch, env.win.fetch, `${label}: fetch`);
    assert.equal(cw.XMLHttpRequest, env.win.XMLHttpRequest, `${label}: XHR`);
    assert.equal(cw.Request, env.win.Request, `${label}: Request`);
    assert.equal(cw.JSON.stringify, env.win.JSON.stringify, `${label}: JSON.stringify`);
    assert.equal(cw.JSON.parse, env.win.JSON.parse, `${label}: JSON.parse`);
    assert.equal(cw.TextEncoder, env.win.TextEncoder, `${label}: TextEncoder`);
  };

  const el = new MockElement();

  const f1 = makeBlankIframe();
  el.insertBefore(f1, null);
  assertPatched(f1, 'insertBefore');

  const f2 = makeBlankIframe();
  el.append('text', f2);
  assertPatched(f2, 'append');

  const f3 = makeBlankIframe();
  el.prepend(f3);
  assertPatched(f3, 'prepend');

  const f4 = makeBlankIframe();
  el.replaceWith(f4);
  assertPatched(f4, 'replaceWith');

  // DocumentFragment emptied during native insertion still patches its iframes
  const f5 = makeBlankIframe();
  const frag = {
    nodeType: 11,
    childNodes: [f5],
    querySelectorAll: (sel) => (sel === 'iframe' ? frag.childNodes.slice() : []),
  };
  el.appendChild(frag);
  assert.equal(frag.childNodes.length, 0);
  assertPatched(f5, 'DocumentFragment');
});

test('bootHyperOpt getStats exposes live playerShieldMode and playerShieldExhausted diagnostics', () => {
  const isolatedJson = {
    stringify: JSON.stringify.bind(JSON),
    parse: JSON.parse.bind(JSON),
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: { appendChild: () => {} },
    documentElement: {
      style: { setProperty: () => {} },
      setAttribute: () => {},
      removeAttribute: () => {},
    },
    body: { appendChild: () => {} },
    createElement: () => ({ id: '', textContent: '', style: {}, appendChild() {}, addEventListener() {} }),
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    getElementsByTagName: () => [],
    addEventListener: () => {},
  };
  const win = {
    document: doc,
    JSON: isolatedJson,
    location: { href: 'https://www.youtube.com/watch?v=vidDiag1', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=vidDiag1' },
    navigator: { sendBeacon: () => true },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    addEventListener: () => {},
    dispatchEvent: () => {},
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    Event: class Event { constructor(t) { this.type = t; } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    MediaSource: class { static isTypeSupported() { return true; } },
    HTMLMediaElement: class { canPlayType() { return 'probably'; } },
    WeakRef,
    console,
  };
  win.top = win;
  win.window = win;

  const api = bootHyperOpt(win);
  assert.equal(api.getStats().playerShieldMode, 'param_first');
  assert.equal(api.getStats().playerShieldExhausted, false);

  // Patched request + UNPLAYABLE response advances mode to param_second
  win.JSON.stringify(makeBasePlayerPayload({ videoId: 'vidDiag1' }));
  win.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'vidDiag1' }, playabilityStatus: { status: 'UNPLAYABLE' } }));
  assert.equal(api.getStats().playerShieldMode, 'param_second');
  assert.equal(api.getStats().playerShieldExhausted, false);

  // LOGIN_REQUIRED marks video as exhausted with mode 'none'
  win.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'vidDiag1' }, playabilityStatus: { status: 'LOGIN_REQUIRED' } }));
  assert.equal(api.getStats().playerShieldMode, 'none');
  assert.equal(api.getStats().playerShieldExhausted, true);

  // Excluded route reports 'excluded'
  win.location.href = 'https://www.youtube.com/shorts/abc12345678';
  assert.equal(api.getStats().playerShieldMode, 'excluded');

  // Disabled reports null
  api.updateConfig({ proactiveAdShield: false });
  assert.equal(api.getStats().playerShieldMode, null);
});
