import test from 'node:test';
import assert from 'node:assert/strict';

import {
  installPlayerShield,
  isInterruptionSnackbarText,
  SHIELD_POST_PATCH_SEEK_STALL_MS,
  SHIELD_SEEK_STALL_MS,
} from '../src/core/player-shield.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

function makeEnv({
  href = 'https://www.youtube.com/watch?v=0Nn6li9XJ_E',
  curTime = 240,
  isBuffering = true,
  bufHealth = '0.00 s',
  resolution = '1920x1080',
  video = null,
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = [];
  const reloads = [];
  const seeks = [];
  const diagEvents = [];
  let nextTimerId = 1;
  let state = { curTime, isBuffering, bufHealth, resolution };

  const activeVideo = video || {
    tagName: 'VIDEO',
    seeking: false,
    paused: false,
    ended: false,
    currentTime: curTime,
    readyState: 1,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    isConnected: true,
    closest: () => null,
  };

  const player = {
    querySelector: (sel) => (sel === 'video' ? activeVideo : null),
    getPlayerStateObject: () => ({ isBuffering: state.isBuffering }),
    getStatsForNerds: () => ({ buffer_health_seconds: state.bufHealth, resolution: state.resolution }),
    getCurrentTime: () => state.curTime,
    getVideoData: () => ({ video_id: '0Nn6li9XJ_E' }),
    getPlayerResponse: () => ({ videoDetails: { videoId: '0Nn6li9XJ_E' }, playabilityStatus: { status: 'OK' } }),
    loadVideoById: (id, t) => reloads.push({ id, t }),
    seekTo: (t, allowSeekAhead) => {
      seeks.push({ t, allowSeekAhead });
      state.curTime = t;
      activeVideo.currentTime = t;
    },
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    visibilityState: 'visible',
    getElementById: (id) => (id === 'movie_player' ? player : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };

  const win = {
    location: { href, origin: 'https://www.youtube.com', pathname: '/watch' },
    Document: { prototype: {} },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };

  const natives = {
    setTimeout: (fn, ms) => {
      const entry = { id: nextTimerId++, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };

  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
    recordDiagEvent: (mod, code, detail) => diagEvents.push({ mod, code, detail }),
  };

  return {
    ctx,
    win,
    doc,
    player,
    video: activeVideo,
    state,
    timers,
    reloads,
    seeks,
    diagEvents,
    emitDoc: (type, ev = {}) => {
      for (const fn of docListeners.get(type) || []) fn({ type, ...ev });
    },
    emitWin: (type, ev = {}) => {
      for (const fn of winListeners.get(type) || []) fn({ type, ...ev });
    },
  };
}

function makePlayerReq(videoId = '0Nn6li9XJ_E') {
  return {
    videoId,
    context: { client: { clientName: 'WEB', clientScreen: 'WATCH' } },
    playbackContext: { contentPlaybackContext: {} },
  };
}

test('repeated backward arrow-key seeks reset watchdog and never trigger premature reload', () => {
  const env = makeEnv({ curTime: 200 });
  const shield = installPlayerShield(env.ctx);
  shield.patchPayload(makePlayerReq());

  // First arrow press exits buffer: seeking -> waiting arms 10s post-patch seek timer
  env.video.seeking = true;
  env.state.curTime = 195;
  env.video.currentTime = 195;
  env.emitDoc('seeking', { target: env.video });
  env.emitDoc('waiting', { target: env.video });
  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].ms, SHIELD_POST_PATCH_SEEK_STALL_MS);
  assert.equal(env.timers[0].cleared, false);

  // Second and third arrow presses while still buffering clear old timer & re-arm fresh countdown
  env.state.curTime = 190;
  env.video.currentTime = 190;
  env.emitDoc('seeking', { target: env.video });
  assert.equal(env.timers[0].cleared, true, 'First seek timer must be cancelled on next arrow seek');
  assert.equal(env.timers.length, 2);
  assert.equal(env.timers[1].cleared, false);

  env.state.curTime = 185;
  env.video.currentTime = 185;
  env.emitDoc('seeking', { target: env.video });
  assert.equal(env.timers[1].cleared, true, 'Second seek timer must be cancelled on third arrow seek');
  assert.equal(env.timers.length, 3);
  assert.equal(env.timers[2].cleared, false);

  // Even if an old timer callback somehow ran after timestamp moved, it must NOT reload
  env.timers[0].fn();
  assert.equal(env.reloads.length, 0);

  // Playback resumes at 185s -> timer cleared cleanly, zero reloads
  env.video.seeking = false;
  env.emitDoc('canplay', { target: env.video });
  env.emitDoc('playing', { target: env.video });
  assert.equal(env.timers[2].cleared, true);
  assert.equal(env.reloads.length, 0);
});

test('paused video or healthy forward buffer never triggers seek_stall reload', () => {
  const env = makeEnv({ curTime: 120 });
  installPlayerShield(env.ctx);

  // Paused seek must not arm watchdog
  env.video.seeking = true;
  env.video.paused = true;
  env.emitDoc('waiting', { target: env.video });
  assert.equal(env.timers.length, 0);

  // Unpaused seek arms unpatched timer (4500ms)
  env.video.paused = false;
  env.emitDoc('waiting', { target: env.video });
  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].ms, SHIELD_SEEK_STALL_MS);

  // Healthy forward buffer (>= 0.25s) prevents reload when timer fires
  env.video.buffered = { length: 1, start: () => 118, end: () => 125 };
  env.timers[0].fn();
  assert.equal(env.reloads.length, 0);
});

test('genuine seek_stall reload restores timestamp via seekTo if YouTube resets playback to 0:00', () => {
  const env = makeEnv({ curTime: 240 });
  const shield = installPlayerShield(env.ctx);
  shield.patchPayload(makePlayerReq());

  env.video.seeking = true;
  env.emitDoc('waiting', { target: env.video });
  assert.equal(env.timers.length, 1);
  env.timers[0].fn();

  assert.equal(env.reloads.length, 1);
  assert.deepEqual(env.reloads[0], { id: '0Nn6li9XJ_E', t: 240 });

  // Simulate YouTube ignoring startSeconds on param_second reload and starting at 0.2s
  env.video.seeking = false;
  env.state.curTime = 0.2;
  env.video.currentTime = 0.2;
  env.emitDoc('canplay', { target: env.video });

  assert.equal(env.seeks.length, 1, 'verifyResume must restore 240s when YouTube resets to 0:00');
  assert.deepEqual(env.seeks[0], { t: 240, allowSeekAhead: true });

  // Once playback reaches 240s, pendingResume clears so later manual rewind to 0 is untouched
  env.emitDoc('playing', { target: env.video });
  env.state.curTime = 0;
  env.video.currentTime = 0;
  env.emitDoc('playing', { target: env.video });
  assert.equal(env.seeks.length, 1, 'Manual rewind to 0 after recovery must not be hijacked');
});

test('consecutive recovery retries preserve saved resumeAt even when currentTime drops to 0 during reload', () => {
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const env = makeEnv({ curTime: 310 });
    const shield = installPlayerShield(env.ctx);
    shield.patchPayload(makePlayerReq());

    // Retry 1: genuine seek stall at 310s
    env.video.seeking = true;
    env.emitDoc('waiting', { target: env.video });
    env.timers.at(-1).fn();
    assert.deepEqual(env.reloads[0], { id: '0Nn6li9XJ_E', t: 310 });

    // During reload teardown, currentTime resets to 0 and resolution drops to 0x0
    fakeNow += 5000;
    env.video.seeking = false;
    env.state.curTime = 0;
    env.video.currentTime = 0;
    env.state.resolution = '0x0';
    shield.patchPayload(makePlayerReq()); // patches param_second

    // Retry 2: startup stall during reload must still resume at 310s, NOT 0
    env.emitDoc('waiting', { target: env.video });
    env.timers.at(-1).fn();
    assert.equal(env.reloads.length, 2);
    assert.deepEqual(env.reloads[1], { id: '0Nn6li9XJ_E', t: 310 });
  } finally {
    Date.now = realNow;
  }
});

test('mode=none is retried at most once before cleanly exhausting instead of looping stalls', () => {
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const env = makeEnv({ curTime: 0, resolution: '0x0' });
    const shield = installPlayerShield(env.ctx);

    // Advance through all patched modes down to 'none' via UNPLAYABLE responses
    for (let i = 0; i < 5; i += 1) {
      shield.patchPayload(makePlayerReq());
      env.win.JSON.parse(JSON.stringify({
        videoDetails: { videoId: '0Nn6li9XJ_E' },
        playabilityStatus: { status: 'UNPLAYABLE' },
      }));
    }
    assert.equal(shield.getMode('0Nn6li9XJ_E'), 'none');
    assert.equal(shield.isExhausted('0Nn6li9XJ_E'), false);

    // First stall in 'none' reloads once
    env.emitDoc('waiting', { target: env.video });
    env.timers.at(-1).fn();
    assert.equal(env.reloads.length, 1);
    assert.equal(shield.isExhausted('0Nn6li9XJ_E'), false);

    // Second stall in 'none' must exhaust cleanly with ZERO additional reloads
    fakeNow += 2000;
    env.emitDoc('waiting', { target: env.video });
    env.timers.at(-1).fn();
    assert.equal(env.reloads.length, 1, 'Must not loop reloads in mode=none');
    assert.equal(shield.isExhausted('0Nn6li9XJ_E'), true);
  } finally {
    Date.now = realNow;
  }
});

test('French interruption toast "La lecture de la/votre vidéo se bloque ?" is matched and hidden', () => {
  assert.equal(isInterruptionSnackbarText('La lecture de la vidéo se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('La lecture de votre vidéo se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('La lecture de cette vidéo se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('La lecture de la video se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('La lecture se bloque ?'), true);
  assert.equal(isInterruptionSnackbarText('Vous rencontrez des interruptions ?'), true);
  assert.equal(isInterruptionSnackbarText('Ajouté à la file d’attente'), false);

  const env = makeEnv();
  const shield = installPlayerShield(env.ctx);
  const styleProps = new Map();
  const attrs = new Map();
  const container = {
    style: {
      display: '',
      setProperty: (k, v) => {
        styleProps.set(k, v);
        if (k === 'display') container.style.display = v;
      },
      removeProperty: (k) => {
        styleProps.delete(k);
        if (k === 'display') container.style.display = '';
      },
    },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
  };
  const titleEl = {
    textContent: 'La lecture de votre vidéo se bloque ?',
    closest: (sel) => (sel === 'yt-snackbar-view-model' ? container : null),
  };
  const root = {
    querySelectorAll: (sel) => (sel.includes('.ytSnackbarViewModelText') ? [titleEl] : []),
  };

  shield.scanSnackbars(root);
  assert.equal(styleProps.get('display'), 'none');
  assert.equal(attrs.get('data-ytho-toast-hidden'), '1');
  assert.equal(env.ctx.stats.playerShieldToastsHidden, 1);
});

test('lazily mounted snackbar-container and characterData updates hide interruption toast', async () => {
  const obsList = [];
  class MockMO {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      obsList.push(this);
    }
    observe(target, opts) { this.observed.push({ target, opts }); }
    disconnect() { this.disconnected = true; }
  }
  let snackMounted = false;
  const styleProps = new Map();
  const attrs = new Map();
  const toastBox = {
    style: {
      display: '',
      setProperty(k, v) { styleProps.set(k, v); if (k === 'display') this.display = v; },
      removeProperty(k) { styleProps.delete(k); if (k === 'display') this.display = ''; },
    },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
  };
  const titleEl = {
    textContent: '',
    closest: (sel) => (sel.includes('yt-snackbar-view-model') ? toastBox : null),
  };
  const snackHost = {
    tagName: 'SNACKBAR-CONTAINER',
    querySelectorAll: (sel) => (sel.includes('yt-core-attributed-string') ? [titleEl] : []),
  };
  const body = { tagName: 'BODY' };
  const env = makeEnv();
  env.win.MutationObserver = MockMO;
  env.doc.body = body;
  env.doc.readyState = 'complete';
  env.doc.querySelector = (sel) => (sel === 'snackbar-container' && snackMounted ? snackHost : null);
  env.doc.querySelectorAll = () => [];

  installPlayerShield(env.ctx);
  assert.equal(obsList.length, 1);
  assert.equal(obsList[0].observed[0].target, body);
  assert.deepEqual(obsList[0].observed[0].opts, { childList: true });

  // Simulate YouTube lazily appending snackbar-container at 0:03 and mutating text in place
  snackMounted = true;
  obsList[0].cb([{ target: body, addedNodes: [snackHost], removedNodes: [] }]);
  const snackObs = obsList.find((o) => o.observed.some((x) => x.target === snackHost));
  assert.ok(snackObs, 'lazy snackbar-container should immediately attach scoped observer');
  assert.equal(snackObs.observed[0].opts.characterData, true);

  titleEl.textContent = 'La lecture de votre vidéo se bloque ?';
  snackObs.cb([{ type: 'characterData', target: { nodeType: 3 }, addedNodes: [] }]);
  await Promise.resolve();
  assert.equal(styleProps.get('display'), 'none');
  assert.equal(env.ctx.stats.playerShieldToastsHidden, 1);
});

test('cold /watch deferred boot attaches player-shield domRecovery immediately without waiting/Phase B', () => {
  let domRecoveryAttached = 0;
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=0Nn6li9XJ_E', pathname: '/watch', search: '?v=0Nn6li9XJ_E' },
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  win[Symbol.for('ytho.boot.v1')] = {
    deferredBooted: false,
    wasCompleteAtBoot: false,
    isSubFrame: false,
    isBlankSubFrame: false,
    domReadyFlushed: () => true,
    ctx: {
      win,
      doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: { setTimeout: () => 1, clearTimeout() {}, requestIdleCallback: () => 1 },
      onDomReady: (fn) => fn(),
    },
    playerShield: {
      attachIframeGuard() {},
      hasPendingWaiting: () => false,
      attachDomRecovery() { domRecoveryAttached += 1; },
    },
    pageLoad: { attachDeferredWarmups() {}, attachMenuHeightManager() {} },
    netPipeline: {},
    registerDeferred() {},
    drainEarlyDiagEvents: () => null,
    bufferEarlyDiagEvent() {},
    drainEarlyHints: () => null,
  };

  bootHyperOptDeferred(win, { eager: false });
  assert.equal(domRecoveryAttached, 1, 'cold /watch must attach domRecovery immediately so early snackbars never flash');
});

test('interruption snackbar matcher covers French playback phrasing variants and wrapped yt-snackbar-container', () => {
  for (const sample of [
    'La vidéo se bloque ? Découvrez pourquoi',
    'Des problèmes de lecture ? Découvrez pourquoi',
    'Vous rencontrez des interruptions ?',
    'La lecture est interrompue ? Découvrez pourquoi',
    'Interruption de la lecture',
  ]) {
    assert.equal(isInterruptionSnackbarText(sample), true, `should match: ${sample}`);
  }
  assert.equal(isInterruptionSnackbarText('Ajouté à Regarder plus tard'), false);
});
