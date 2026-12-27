import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  SHIELD_MODES,
  patchPlaybackPayload,
  cleanPlayerResponseObject,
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

  // param_second sets oAEBogYBLg without touching clientScreen
  const r2 = patchPlaybackPayload(shared, 'param_second', { now: 1700000001000 });
  assert.equal(r2.modified, true);
  assert.equal(r2.payload.params, 'oAEBogYBLg');
  assert.equal(r2.payload.context.client.clientScreen, undefined);
  assert.equal(shared.context.client.clientScreen, undefined);

  // param_second is idempotent and keeps clientScreen untouched with a playlistId
  const plPayload = makeBasePlayerPayload({ playlistId: 'PL123' });
  const r2Pl = patchPlaybackPayload(plPayload, 'param_second', { now: 1700000001000 });
  assert.equal(r2Pl.modified, true);
  assert.equal(r2Pl.payload.params, 'oAEBogYBLg');
  assert.equal(r2Pl.payload.context.client.clientScreen, undefined);
  assert.equal(patchPlaybackPayload(r2Pl.payload, 'param_second', { now: 1700000002000 }).modified, false);

  // param_third sets 8AUB without touching clientScreen
  const r2Third = patchPlaybackPayload(shared, 'param_third', { now: 1700000001000 });
  assert.equal(r2Third.modified, true);
  assert.equal(r2Third.payload.params, '8AUB');
  assert.equal(r2Third.payload.context.client.clientScreen, undefined);
  assert.equal(patchPlaybackPayload(r2Third.payload, 'param_third', { now: 1700000002000 }).modified, false);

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
  const nestedCaptions = {
    context: makeBasePlayerPayload().context,
    playerRequest: {
      videoId: 'vidCap1',
      captionsRequested: true,
      playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
    },
  };
  assert.equal(patchPlaybackPayload(nestedCaptions, 'param_first').modified, false);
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

test('isInterruptionSnackbarText matches interruption notices and preserves normal toasts', () => {
  assert.equal(isInterruptionSnackbarText('Votre lecteur se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('La lecture de la vidéo se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('La lecture se bloque ?'), true);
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

  // Send patched request for vidA123 via outbound fetch boundary
  const reqA = shield.handleOutboundFetch(
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    { method: 'POST', body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidA123' })) },
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
  );
  const outA = JSON.parse(reqA.init.body);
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
  const reqB = shield.handleOutboundFetch(
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    { method: 'POST', body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidB999' })) },
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
  );
  const outB = JSON.parse(reqB.init.body);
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

test('installPlayerShield cold-load leaves Function.prototype.call untouched (zero global JS call overhead)', () => {
  const reloads = [];
  const player = {
    getCurrentTime: () => 0,
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
  const env = makeMockEnv({ readyState: 'loading', player });
  const origCall = env.win.Function.prototype.call;

  installPlayerShield(env.ctx);
  env.win.ytInitialPlayerResponse = { streamingData: { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/videoplayback' } };
  assert.equal(env.win.Function.prototype.call, origCall);

  env.emitDoc('DOMContentLoaded');
  assert.equal(env.win.Function.prototype.call, origCall);
  assert.equal(reloads.length, 0);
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
  const shield = installPlayerShield(env.ctx);
  const out = shield.patchPayload(makeBasePlayerPayload());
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
  assert.equal(SHIELD_MODES.length, 4);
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
  assert.equal(env.win.Function.prototype.call, origCall);

  // yt-player-updated and DOMContentLoaded fire on a healthy cold refresh
  env.emitWin('yt-player-updated');
  env.emitDoc('DOMContentLoaded');

  // Function.prototype.call untouched, ads stripped, stale UA scrubbed, and ZERO video reload/double-start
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
  assert.equal(env2.timers.filter((t) => !t.cleared).length, 0, 'Must not arm cold stall timer while readyState is loading');
  env2.doc.readyState = 'complete';
  env2.emitWin('load');
  const stallTimer = env2.timers.find((t) => !t.cleared && t.ms === 5000);
  assert.ok(stallTimer, 'Expected 5000ms unpatched startup stall watchdog after load');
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
  class MockHTMLIFrameElement {
    constructor(src, cw) {
      this.tagName = 'IFRAME';
      this.src = src;
      this._cw = cw;
    }
    get contentWindow() { return this._cw; }
    get contentDocument() { return { defaultView: this._cw }; }
  }
  env.win.TextEncoder = MockTextEncoder;
  env.win.TextDecoder = TextDecoder;
  env.win.Request = MockRequest;
  env.win.Node = MockNode;
  env.win.HTMLIFrameElement = MockHTMLIFrameElement;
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

  // 4. about:blank iframe gets same-realm wrappers (not win.* overwrites) that still shield player traffic
  const cwFetchCalls = [];
  const origCwFetch = (url, init) => {
    cwFetchCalls.push({ url, init });
    return Promise.resolve({
      json: () =>
        Promise.resolve({
          videoDetails: { videoId: 'vidIframeFetch1' },
          playabilityStatus: { status: 'OK' },
          adPlacements: [{}],
        }),
    });
  };
  class CleanReq {
    constructor(input, init) {
      this.url = typeof input === 'string' ? input : input?.url || '';
      this.body = init?.body;
    }
  }
  class CleanTE {
    encode(str) {
      return new TextEncoder().encode(str);
    }
  }
  const origCwEncode = CleanTE.prototype.encode;
  const origCwStringify = JSON.stringify.bind(JSON);
  const origCwParse = JSON.parse.bind(JSON);
  const iframeWin = {
    fetch: origCwFetch,
    Request: CleanReq,
    JSON: { stringify: origCwStringify, parse: origCwParse },
    TextEncoder: CleanTE,
  };
  const iframe = new MockHTMLIFrameElement('about:blank', iframeWin);
  new MockNode().appendChild(iframe);
  assert.equal(iframe.contentWindow, iframeWin);
  assert.notEqual(iframeWin.fetch, env.win.fetch);
  assert.notEqual(iframeWin.fetch, origCwFetch);
  assert.notEqual(iframeWin.Request, env.win.Request);
  assert.equal(iframeWin.TextEncoder, CleanTE);
  assert.notEqual(iframeWin.TextEncoder.prototype.encode, origCwEncode);
  assert.notEqual(iframeWin.TextEncoder.prototype.encode, env.win.TextEncoder.prototype.encode);
  assert.equal(iframeWin.JSON.stringify, origCwStringify);
  assert.notEqual(iframeWin.JSON.parse, env.win.JSON.parse);

  // Verify functional shielding inside iframe
  const cwFetchRes = await iframeWin.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidIframeFetch1' })),
  });
  assert.equal(JSON.parse(cwFetchCalls[0].init.body).params, 'eAFgAQ');
  const cwFetchData = await cwFetchRes.json();
  assert.equal(cwFetchData.adPlacements, undefined);

  const cwReq = new iframeWin.Request('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidIframeReq1' })),
  });
  assert.equal(cwReq instanceof iframeWin.Request, true);
  assert.equal(cwReq instanceof CleanReq, true);
  assert.equal(JSON.parse(cwReq.body).params, 'eAFgAQ');

  const cwParsed = iframeWin.JSON.parse(
    JSON.stringify({ videoDetails: { videoId: 'vidIframeParse1' }, playabilityStatus: { status: 'OK' }, adPlacements: [{}] })
  );
  assert.equal(cwParsed.adPlacements, undefined);

  const cwEnc = new iframeWin.TextEncoder().encode(JSON.stringify(makeBasePlayerPayload({ videoId: 'vidIframeEnc1' })));
  assert.equal(JSON.parse(new TextDecoder().decode(cwEnc)).params, 'eAFgAQ');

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
  assert.equal(env.timers[0].ms, 4500);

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

test('installPlayerShield parseTimeParamSeconds helper covers all formats cleanly and never deopts Function.prototype.call', () => {
  const reloads = [];
  const player = { getCurrentTime: () => 0, loadVideoById: (id, t) => reloads.push({ id, t }) };
  const env = makeMockEnv({ readyState: 'loading', player });
  const origCall = env.win.Function.prototype.call;
  installPlayerShield(env.ctx);
  assert.equal(env.win.Function.prototype.call, origCall);
  env.emitWin('yt-player-updated');
  assert.equal(reloads.length, 0);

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

  // Advance vidFall1 from param_first -> param_second -> param_third
  const advanceOnce = () => {
    shield.handleOutboundFetch(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      { method: 'POST', body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidFall1' })) },
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
    );
    env.win.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'vidFall1' }, playabilityStatus: { status: 'UNPLAYABLE' } }));
  };
  advanceOnce(); // -> param_second
  advanceOnce(); // -> param_third
  assert.equal(shield.getMode('vidFall1'), 'param_third');

  for (const expectedMode of ['param_third']) {
    assert.equal(shield.getMode('vidFall1'), expectedMode);
    const patchedBefore = env.stats.playerShieldPatched;
    const firstOut = shield.handleOutboundFetch(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      { method: 'POST', body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidFall1' })) },
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
    );
    const body = firstOut.init.body;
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

  // Unpatched session (because only speculative hover occurred) still arms 5000ms startup waiting timer
  const video = { tagName: 'VIDEO', seeking: false, closest: () => null };
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].ms, 5000);
  env.emitDoc('playing', { target: video });

  // Now perform a real (non-speculative) patch -> patchedOnce = true
  shield.patchPayload(makeBasePlayerPayload({ videoId: 'vidSpec1' }));

  // Non-seeking waiting on already-patched playing video must NOT arm any dead timer
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 1);

  // Seeking waiting on already-patched video arms conservative 10000ms timer
  video.seeking = true;
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 2);
  assert.equal(env.timers[1].ms, 10000);

  // With non-zero buffer health (4.00 s), firing does NOT reload
  env.timers[1].fn();
  assert.equal(reloads.length, 0);

  // With video.seeking && isBuffering && buffer_health_seconds === '0.00 s', firing recovers & advances mode
  bufHealth = '0.00 s';
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 3);
  assert.equal(env.timers[2].ms, 10000);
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

  class MockHTMLIFrameElement {
    constructor(src, cw) {
      this.tagName = 'IFRAME';
      this.src = src;
      this._cw = cw;
    }
    get contentWindow() { return this._cw; }
    get contentDocument() { return { defaultView: this._cw }; }
  }

  env.win.TextEncoder = MockTextEncoder;
  env.win.TextDecoder = TextDecoder;
  env.win.Request = MockRequest;
  env.win.XMLHttpRequest = MockXHR;
  env.win.Node = MockNode;
  env.win.Element = MockElement;
  env.win.HTMLIFrameElement = MockHTMLIFrameElement;
  env.win.fetch = () => Promise.resolve({});

  installPlayerShield(env.ctx);

  const makeBlankIframe = () => {
    const fetchCalls = [];
    const xhrCalls = [];
    class CleanXHR {
      open(method, url) {
        this._url = url;
      }
      send(body) {
        xhrCalls.push({ url: this._url, body });
      }
    }
    class CleanReq {
      constructor(input, init) {
        this.url = typeof input === 'string' ? input : input?.url || '';
        this.body = init?.body;
      }
    }
    class CleanTE {
      encode(str) {
        return new TextEncoder().encode(str);
      }
    }
    const origFetch = (url, init) => {
      fetchCalls.push({ url, init });
      return Promise.resolve({ json: () => Promise.resolve({}) });
    };
    const origStringify = JSON.stringify.bind(JSON);
    const origParse = JSON.parse.bind(JSON);
    const origEncode = CleanTE.prototype.encode;
    const origOpen = CleanXHR.prototype.open;
    const origSend = CleanXHR.prototype.send;
    const cw = {
      fetch: origFetch,
      XMLHttpRequest: CleanXHR,
      Request: CleanReq,
      JSON: { stringify: origStringify, parse: origParse },
      TextEncoder: CleanTE,
      _orig: { fetch: origFetch, XHR: CleanXHR, Req: CleanReq, TE: CleanTE, stringify: origStringify, parse: origParse, encode: origEncode, open: origOpen, send: origSend },
      _fetchCalls: fetchCalls,
      _xhrCalls: xhrCalls,
    };
    return new MockHTMLIFrameElement('about:blank', cw);
  };

  const assertPatched = (iframe, label) => {
    const cw = iframe.contentWindow;
    const o = cw._orig;
    // Same-realm constructors preserved; methods wrapped locally rather than overwritten with win.*
    assert.notEqual(cw.fetch, env.win.fetch, `${label}: fetch not cross-realm`);
    assert.notEqual(cw.fetch, o.fetch, `${label}: fetch wrapped`);
    assert.equal(cw.XMLHttpRequest, o.XHR, `${label}: XHR constructor preserved`);
    assert.notEqual(cw.XMLHttpRequest.prototype.send, o.send, `${label}: XHR.send wrapped`);
    assert.notEqual(cw.Request, env.win.Request, `${label}: Request not cross-realm`);
    assert.notEqual(cw.Request, o.Req, `${label}: Request subclassed`);
    assert.equal(cw.JSON.stringify, o.stringify, `${label}: JSON.stringify left native`);
    assert.notEqual(cw.JSON.parse, env.win.JSON.parse, `${label}: JSON.parse not cross-realm`);
    assert.notEqual(cw.JSON.parse, o.parse, `${label}: JSON.parse wrapped`);
    assert.equal(cw.TextEncoder, o.TE, `${label}: TextEncoder constructor preserved`);
    assert.notEqual(cw.TextEncoder.prototype.encode, o.encode, `${label}: TextEncoder.encode wrapped`);

    // Functional check: player API payload is patched via iframe fetch & XHR
    cw.fetch('https://www.youtube.com/youtubei/v1/player', {
      method: 'POST',
      body: JSON.stringify(makeBasePlayerPayload({ videoId: `vid_${label}` })),
    });
    assert.equal(JSON.parse(cw._fetchCalls[0].init.body).params, 'eAFgAQ', `${label}: fetch patches player`);
    const xhr = new cw.XMLHttpRequest();
    assert.equal(xhr instanceof cw.XMLHttpRequest, true, `${label}: XHR instanceof preserved`);
    xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
    xhr.send(JSON.stringify(makeBasePlayerPayload({ videoId: `vidXhr_${label}` })));
    assert.equal(JSON.parse(cw._xhrCalls[0].body).params, 'eAFgAQ', `${label}: XHR patches player`);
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
    TextEncoder: class { encode(s) { return new TextEncoder().encode(s); } },
    WeakRef,
    console,
  };
  win.top = win;
  win.window = win;

  const api = bootHyperOpt(win);
  assert.equal(api.getStats().playerShieldMode, 'param_first');
  assert.equal(api.getStats().playerShieldExhausted, false);

  // Patched request + UNPLAYABLE response advances mode to param_second
  new win.TextEncoder().encode(JSON.stringify(makeBasePlayerPayload({ videoId: 'vidDiag1' })));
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

test('about:blank iframe guard preserves same-realm intrinsics, isolates BotGuard/WebPO/timedtext, shields player API, and is idempotent', async () => {
  const env = makeMockEnv({ href: 'https://www.youtube.com/watch?v=vidRealm1' });
  let topFetchCalls = 0;
  class TopTextEncoder {
    encode(s) {
      return new TextEncoder().encode(s);
    }
  }
  class TopRequest {
    constructor(input, init) {
      this.url = typeof input === 'string' ? input : input?.url || '';
      this.body = init?.body;
    }
  }
  class TopXHR {}
  class MockNode {}
  MockNode.prototype.appendChild = function appendChild(child) {
    return child;
  };
  class MockHTMLIFrameElement {
    constructor(src, cw) {
      this.tagName = 'IFRAME';
      this.src = src;
      this._cw = cw;
    }
    get contentWindow() { return this._cw; }
    get contentDocument() { return { defaultView: this._cw }; }
  }
  env.win.TextEncoder = TopTextEncoder;
  env.win.TextDecoder = TextDecoder;
  env.win.Request = TopRequest;
  env.win.XMLHttpRequest = TopXHR;
  env.win.Node = MockNode;
  env.win.HTMLIFrameElement = MockHTMLIFrameElement;
  env.win.fetch = () => {
    topFetchCalls += 1;
    return Promise.resolve({ fromTop: true });
  };

  const capturedPoTokens = [];
  env.ctx.onPoTokenCaptured = (sid) => capturedPoTokens.push(sid);

  installPlayerShield(env.ctx);

  // Create a genuine separate JS realm using node:vm so cw.Object !== Object, cw.Array !== Array, cw.Uint8Array !== Uint8Array
  const cwCtx = vm.createContext({
    _hostEncode: (s) => Array.from(new TextEncoder().encode(s)),
  });
  const cw = vm.runInContext(
    `
    var fetchCalls = [];
    var xhrCalls = [];
    function fetch(input, init) {
      fetchCalls.push({ input: input, init: init });
      return Promise.resolve({
        fromCw: true,
        json: function () {
          return Promise.resolve({
            videoDetails: { videoId: 'vidRealmPlayer' },
            playabilityStatus: { status: 'OK' },
            adPlacements: [{}],
            playerAds: [{}]
          });
        }
      });
    }
    this.Request = class Request {
      constructor(input, init) {
        this.url = typeof input === 'string' ? input : (input && input.url) || '';
        this.body = init && init.body;
      }
    };
    this.XMLHttpRequest = class XMLHttpRequest {
      open(method, url) {
        this._method = method;
        this._url = url;
      }
      send(body) {
        xhrCalls.push({ method: this._method, url: this._url, body: body });
      }
    };
    this.TextEncoder = class TextEncoder {
      encode(str) {
        return new Uint8Array(_hostEncode(String(str)));
      }
    };
    globalThis;
    `,
    cwCtx
  );

  // Verify the vm realm truly has distinct intrinsics from the host realm
  assert.notEqual(cw.Object, Object);
  assert.notEqual(cw.Array, Array);
  assert.notEqual(cw.Uint8Array, Uint8Array);

  const origCwTextEncoder = cw.TextEncoder;
  const origCwXHR = cw.XMLHttpRequest;
  const origCwRequest = cw.Request;

  const iframe = new MockHTMLIFrameElement('about:blank', cw);
  const parent = new MockNode();
  parent.appendChild(iframe);
  assert.equal(iframe.contentWindow, cw);

  // (a) Same-realm preservation
  assert.equal(cw.TextEncoder, origCwTextEncoder, 'cw.TextEncoder constructor must not be overwritten');
  assert.equal(cw.XMLHttpRequest, origCwXHR, 'cw.XMLHttpRequest constructor must not be overwritten');

  const bgBytes = new cw.TextEncoder().encode('botguard-challenge-payload');
  assert.equal(bgBytes instanceof cw.Uint8Array, true, 'TextEncoder.encode must return same-realm cw.Uint8Array');
  assert.equal(bgBytes instanceof Uint8Array, false, 'must not leak host-realm Uint8Array');

  const parsedObj = cw.JSON.parse('{"token":"webpo_abc","nested":{"k":1}}');
  assert.equal(parsedObj instanceof cw.Object, true, 'JSON.parse object must belong to cw realm');
  assert.equal(parsedObj instanceof Object, false);

  const parsedArr = cw.JSON.parse('[1, 2, {"a":3}]');
  assert.equal(parsedArr instanceof cw.Array, true, 'JSON.parse array must belong to cw realm');
  assert.equal(parsedArr instanceof Array, false);

  const xhrInst = new cw.XMLHttpRequest();
  assert.equal(xhrInst instanceof cw.XMLHttpRequest, true, 'XHR instance must be instanceof cw.XMLHttpRequest');

  const reqInst = new cw.Request('https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/Create', {
    method: 'POST',
    body: '{"challenge":1}',
  });
  assert.equal(reqInst instanceof cw.Request, true, 'Request instance must be instanceof cw.Request');
  assert.equal(reqInst instanceof origCwRequest, true, 'Request instance must be instanceof original cw.Request');
  assert.equal(reqInst.body, '{"challenge":1}');

  // (b) BotGuard / WebPO / timedtext isolation — direct same-realm native calls, zero win.fetch, untouched bodies
  const bgUrl = 'https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT';
  const ttUrl = 'https://www.youtube.com/api/timedtext?v=abc12345678&lang=ru&tlang=en&potc=1&pot=xyz';
  const bgRes = await cw.fetch(bgUrl, { method: 'POST', body: '["bg_blob"]' });
  assert.equal(bgRes.fromCw, true);
  const ttRes = await cw.fetch(ttUrl);
  assert.equal(ttRes.fromCw, true);
  assert.equal(topFetchCalls, 0, 'top-window win.fetch must never be invoked by iframe non-player calls');
  assert.equal(cw.fetchCalls.length, 2);
  assert.equal(cw.fetchCalls[0].input, bgUrl);
  assert.equal(cw.fetchCalls[0].init.body, '["bg_blob"]');
  assert.equal(cw.fetchCalls[1].input, ttUrl);

  const xhrTt = new cw.XMLHttpRequest();
  xhrTt.open('GET', ttUrl);
  xhrTt.send(null);
  const xhrAtt = new cw.XMLHttpRequest();
  xhrAtt.open('POST', 'https://www.youtube.com/youtubei/v1/att/get');
  xhrAtt.send('{"engagementType":"ENGAGEMENT_TYPE_UNBOUND"}');
  assert.equal(cw.xhrCalls.length, 2);
  assert.equal(cw.xhrCalls[0].url, ttUrl);
  assert.equal(cw.xhrCalls[1].body, '{"engagementType":"ENGAGEMENT_TYPE_UNBOUND"}');

  // (c) Anti-adblock shield parity inside iframe
  const playerPayloadStr = JSON.stringify(makeBasePlayerPayload({ videoId: 'vidRealmPlayer' }));
  const playerRes = await cw.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: playerPayloadStr,
  });
  assert.equal(topFetchCalls, 0, 'iframe player fetch still executes on cw native fetch');
  assert.equal(JSON.parse(cw.fetchCalls[2].init.body).params, 'eAFgAQ');
  const cleanedPlayerRes = await playerRes.json();
  assert.equal(cleanedPlayerRes.adPlacements, undefined);
  assert.equal(cleanedPlayerRes.playerAds, undefined);

  const xhrPlayer = new cw.XMLHttpRequest();
  xhrPlayer.open('POST', 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
  xhrPlayer.send(JSON.stringify(makeBasePlayerPayload({ videoId: 'vidRealmXhr' })));
  assert.equal(JSON.parse(cw.xhrCalls[2].body).params, 'eAFgAQ');

  const reqPlayer = new cw.Request('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify(makeBasePlayerPayload({ videoId: 'vidRealmReq' })),
  });
  assert.equal(JSON.parse(reqPlayer.body).params, 'eAFgAQ');

  const poPayload = makeBasePlayerPayload({
    videoId: 'vidRealmStr',
    serviceIntegrityDimensions: { poToken: 'cw_po_tok_1' },
  });
  const poReq = new cw.Request('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify(poPayload),
  });
  assert.equal(JSON.parse(poReq.body).params, 'eAFgAQ');
  assert.equal(capturedPoTokens.length, 1);
  assert.equal(capturedPoTokens[0].poToken, 'cw_po_tok_1');

  const cwParsedPlayer = cw.JSON.parse(
    JSON.stringify({
      videoDetails: { videoId: 'vidRealmParse' },
      playabilityStatus: { status: 'OK' },
      adPlacements: [{}],
    })
  );
  assert.equal(cwParsedPlayer instanceof cw.Object, true, 'cleaned playerResponse still belongs to cw realm');
  assert.equal(cwParsedPlayer.adPlacements, undefined);

  const cwEncodedPlayer = new cw.TextEncoder().encode(
    JSON.stringify(makeBasePlayerPayload({ videoId: 'vidRealmEnc' }))
  );
  assert.equal(cwEncodedPlayer instanceof cw.Uint8Array, true, 'patched TextEncoder output still belongs to cw realm');
  assert.equal(JSON.parse(new TextDecoder().decode(cwEncodedPlayer)).params, 'eAFgAQ');

  // (d) Idempotency: patching same contentWindow via a second iframe wrapper does not double-wrap
  const wrappedFetch = cw.fetch;
  const wrappedReq = cw.Request;
  const wrappedParse = cw.JSON.parse;
  const wrappedStringify = cw.JSON.stringify;
  const wrappedEncode = cw.TextEncoder.prototype.encode;
  const wrappedXhrSend = cw.XMLHttpRequest.prototype.send;

  parent.appendChild({ tagName: 'IFRAME', src: 'about:blank', contentWindow: cw });
  assert.equal(cw.fetch, wrappedFetch);
  assert.equal(cw.Request, wrappedReq);
  assert.equal(cw.JSON.parse, wrappedParse);
  assert.equal(cw.JSON.stringify, wrappedStringify);
  assert.equal(cw.TextEncoder.prototype.encode, wrappedEncode);
  assert.equal(cw.XMLHttpRequest.prototype.send, wrappedXhrSend);
});

test('cleanPlayerResponseObject restores exp=xpe on timedtext captionTracks baseUrl without breaking signed sparams', () => {
  const missingExpUrl =
    'https://www.youtube.com/api/timedtext?v=Tn6-PIqc4UM&caps=asr&xoaf=5&xowf=1&sparams=ip,ipbits,expire,v,ei,caps,opi,xoaf&signature=ABC&lang=en&kind=asr';
  const partialExpUrl =
    'https://www.youtube.com/api/timedtext?v=Tn6-PIqc4UM&exp=xwmhp&sparams=ip,expire,v&signature=DEF&lang=en&kind=asr';
  const alreadyXpeUrl =
    'https://www.youtube.com/api/timedtext?v=Tn6-PIqc4UM&exp=xpo,xwmhp,xpe&sparams=ip,expire,v&signature=GHI&lang=en&kind=asr';
  const signedExpUrl =
    'https://www.youtube.com/api/timedtext?v=Tn6-PIqc4UM&sparams=ip%2Cexp%2Cv&signature=JKL&lang=en&kind=asr';
  const otherUrl = 'https://www.youtube.com/watch?v=Tn6-PIqc4UM';

  const pr = {
    videoDetails: { videoId: 'Tn6-PIqc4UM' },
    playabilityStatus: { status: 'OK' },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: missingExpUrl, languageCode: 'en', kind: 'asr' },
          { baseUrl: partialExpUrl, languageCode: 'fr', kind: 'asr' },
          { baseUrl: alreadyXpeUrl, languageCode: 'de' },
          { baseUrl: signedExpUrl, languageCode: 'es' },
          { baseUrl: otherUrl, languageCode: 'it' },
        ],
      },
    },
  };

  const res1 = cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(res1.cleaned, true);
  const tracks = pr.captions.playerCaptionsTracklistRenderer.captionTracks;
  assert.equal(tracks[0].baseUrl, `${missingExpUrl}&exp=xpe`);
  assert.equal(
    tracks[1].baseUrl,
    'https://www.youtube.com/api/timedtext?v=Tn6-PIqc4UM&exp=xwmhp,xpe&sparams=ip,expire,v&signature=DEF&lang=en&kind=asr'
  );
  assert.equal(tracks[2].baseUrl, alreadyXpeUrl);
  assert.equal(tracks[3].baseUrl, signedExpUrl);
  assert.equal(tracks[4].baseUrl, otherUrl);

  // Second pass is an idempotent no-op
  const res2 = cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(res2.cleaned, false);
});
