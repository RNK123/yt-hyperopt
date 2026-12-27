import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FEED_AD_KEY_SET } from '../src/core/payload-trimmer/feed-ads.js';
import { trimWatchNextPayload } from '../src/core/payload-trimmer.js';
import { cleanPlayerResponseObject, installPlayerShield, isRecoverablePlayabilityError } from '../src/core/player-shield.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';
import { findErrorScreenEl, inspectRecoverableErrorScreenDom } from '../src/core/player-shield/error-screen.js';
import { classifyTelemetryUrl } from '../src/core/telemetry-silencer.js';
import { createStats } from '../src/core/stats.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';

function matchesSimple(el, sel) {
  const s = sel.trim();
  if (!s || !el) return false;
  if (s === '#dismiss-button') return el.id === 'dismiss-button';
  if (s === '#dismiss-button button') return el.tagName === 'BUTTON' && el.parentElement?.id === 'dismiss-button';
  if (s === 'yt-button-view-model#dismiss-button button') {
    return el.tagName === 'BUTTON' && el.parentElement?.id === 'dismiss-button' && el.parentElement?.tagName === 'YT-BUTTON-VIEW-MODEL';
  }
  if (s.includes('aria-label*=')) {
    const m = /aria-label\*="([^"]+)"/.exec(s);
    const label = el.getAttribute('aria-label') || '';
    return el.tagName === 'BUTTON' && Boolean(m && label.toLowerCase().includes(m[1].toLowerCase()));
  }
  if (s.includes('src*=')) {
    const m = /src\*="([^"]+)"/.exec(s);
    const src = el.getAttribute('src') || '';
    return el.tagName === 'IFRAME' && Boolean(m && src.toLowerCase().includes(m[1].toLowerCase()));
  }
  if (s === '[class*="captcha" i]') {
    return (el.getAttribute('class') || '').toLowerCase().includes('captcha');
  }
  return el.tagName.toLowerCase() === s.toLowerCase();
}

function makeEl(tagName, attrs = {}, children = []) {
  const attrMap = new Map(Object.entries(attrs));
  const styleMap = new Map();
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    id: attrs.id || '',
    children: [],
    parentElement: null,
    isConnected: true,
    closed: false,
    clicked: 0,
    paused: false,
    ended: false,
    playCalls: 0,
    style: {
      setProperty(k, v) { styleMap.set(k, v); },
      removeProperty(k) { styleMap.delete(k); },
      get display() { return styleMap.get('display') || ''; },
    },
    hasAttribute(k) { return attrMap.has(k); },
    getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
    setAttribute(k, v) {
      attrMap.set(k, String(v));
      if (k === 'id') el.id = String(v);
    },
    removeAttribute(k) { attrMap.delete(k); },
    appendChild(child) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx !== -1) el.children.splice(idx, 1);
      child.parentElement = null;
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type) {
      for (const fn of listeners.get(type) || []) fn({ type, target: el });
    },
    click() { el.clicked += 1; },
    close() { el.closed = true; el.removeAttribute('opened'); },
    play() { el.playCalls += 1; el.paused = false; return Promise.resolve(); },
    querySelectorAll(sel) {
      const parts = sel.split(',');
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (parts.some((p) => matchesSimple(ch, p))) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
  };
  for (const ch of children) el.appendChild(ch);
  return el;
}

function makeEnv({ isOn = true, dialogs = [], backdrops = [], video = null } = {}) {
  const popupHost = makeEl('ytd-popup-container', {}, dialogs);
  const player = makeEl('div', { id: 'movie_player' }, video ? [video] : []);
  const root = makeEl('body', {}, [popupHost, player, ...backdrops]);
  const doc = {
    body: root,
    querySelector: (sel) => (sel === 'ytd-popup-container' ? popupHost : root.querySelector(sel)),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
  };
  const win = {
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  const stats = createStats();
  const recovery = createShieldDomRecovery(
    { win, doc, stats },
    { isOn: () => isOn, isActive: () => isOn, watch: () => ({ player, videoId: 'vid123' }), vidState: () => ({}), getMode: () => 'param_first', isExh: () => false }
  );
  return { recovery, stats, popupHost, player };
}

test('FEED_AD_KEY_SET includes enforcementMessageViewModel and bkaEnforcementMessageViewModel', () => {
  assert.equal(FEED_AD_KEY_SET.has('enforcementMessageViewModel'), true);
  assert.equal(FEED_AD_KEY_SET.has('bkaEnforcementMessageViewModel'), true);
});

test('trimWatchNextPayload strips enforcement openPopupAction and overlay while preserving non-enforcement modals', () => {
  const raw = JSON.stringify({
    overlay: { bkaEnforcementMessageViewModel: { title: 'blocked' } },
    twoColumnWatchNextResults: { secondaryResults: { secondaryResults: { results: [] } } },
    onResponseReceivedActions: [
      { openPopupAction: { popup: { enforcementMessageViewModel: { title: '3 videos' } } } },
      { openPopupAction: { popup: { bkaEnforcementMessageViewModel: { title: '3 videos' } } } },
      { openPopupAction: { popup: { confirmDialogRenderer: { title: 'Keep me' } } } },
      { openPopupAction: { popup: { playerCaptchaViewModel: { siteKey: 'abc' } } } },
    ],
  });
  const res = trimWatchNextPayload(raw, { ...DEFAULT_CONFIG, trimWatchPayload: true });
  assert.ok(res.trimmedItems >= 3);
  const out = JSON.parse(res.text);
  assert.equal(out.overlay, undefined);
  assert.equal(out.onResponseReceivedActions.length, 2);
  assert.ok(out.onResponseReceivedActions[0].openPopupAction.popup.confirmDialogRenderer);
  assert.ok(out.onResponseReceivedActions[1].openPopupAction.popup.playerCaptchaViewModel);
});

test('cleanPlayerResponseObject strips auxiliaryUi enforcement view models while preserving sibling renderers', () => {
  const bare = {
    auxiliaryUi: {
      messageRenderers: {
        bkaEnforcementMessageViewModel: { text: '3 videos' },
        enforcementMessageViewModel: { text: 'adblock' },
        otherRenderer: { keep: true },
      },
    },
  };
  const r1 = cleanPlayerResponseObject(bare, 'param_first', true);
  assert.equal(r1.cleaned, true);
  assert.equal(bare.auxiliaryUi.messageRenderers.bkaEnforcementMessageViewModel, undefined);
  assert.equal(bare.auxiliaryUi.messageRenderers.enforcementMessageViewModel, undefined);
  assert.deepEqual(bare.auxiliaryUi.messageRenderers.otherRenderer, { keep: true });

  const wrapped = {
    playerResponse: {
      playabilityStatus: { status: 'OK' },
      auxiliaryUi: { messageRenderers: { bkaEnforcementMessageViewModel: { text: '3 videos' } } },
    },
  };
  const r2 = cleanPlayerResponseObject(wrapped, 'param_first', true);
  assert.equal(r2.cleaned, true);
  assert.equal(wrapped.playerResponse.auxiliaryUi.messageRenderers.bkaEnforcementMessageViewModel, undefined);
});

test('cleanPlayerResponseObject strips enforcement sub-renderers on errorScreen when not CAPTCHA or genuine error', () => {
  const pr = {
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: {
        bkaEnforcementMessageViewModel: { text: '3 videos' },
        playerErrorMessageRenderer: {
          enforcementMessageViewModel: { text: 'adblock' },
          reason: { simpleText: 'Ad blockers violate ToS' },
        },
      },
    },
  };
  const r = cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(r.cleaned, true);
  assert.equal(r.unplayable, true);
  assert.equal(r.preserve, false);
  assert.equal(pr.playabilityStatus.errorScreen.bkaEnforcementMessageViewModel, undefined);
  assert.equal(pr.playabilityStatus.errorScreen.playerErrorMessageRenderer.enforcementMessageViewModel, undefined);
});

test('cleanPlayerResponseObject strictly preserves playerCaptchaViewModel, genuine error links, and preserved statuses', () => {
  const captchaPr = {
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: { playerCaptchaViewModel: { challenge: 'verify' } },
    },
  };
  const rc = cleanPlayerResponseObject(captchaPr, 'param_first', true);
  assert.equal(rc.preserve, true);
  assert.equal(rc.cleaned, false);
  assert.ok(captchaPr.playabilityStatus.errorScreen.playerCaptchaViewModel);

  const genuinePr = {
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: {
        playerErrorMessageRenderer: {
          subreason: {
            runs: [{ navigationEndpoint: { urlEndpoint: { url: 'https://support.google.com/youtube/answer/2802245' } } }],
          },
        },
      },
    },
  };
  const rg = cleanPlayerResponseObject(genuinePr, 'param_first', true);
  assert.equal(rg.preserve, true);
  assert.equal(rg.cleaned, false);

  for (const status of ['LOGIN_REQUIRED', 'CONTENT_CHECK_REQUIRED', 'LIVE_STREAM_OFFLINE']) {
    const rs = cleanPlayerResponseObject({ playabilityStatus: { status } }, 'param_first', true);
    assert.equal(rs.preserve, true);
    assert.equal(rs.cleaned, false);
  }
});

test('scanEnforcement dismisses ytd-enforcement-message-view-model dialog and clears orphaned backdrop', () => {
  const dismissBtn = makeEl('button', { 'aria-label': 'Close' });
  const enforcement = makeEl('ytd-enforcement-message-view-model', {}, [
    makeEl('div', { id: 'dismiss-button' }, [dismissBtn]),
  ]);
  const dialog = makeEl('tp-yt-paper-dialog', { opened: '' }, [enforcement]);
  const backdrop = makeEl('tp-yt-iron-overlay-backdrop', { opened: '' });
  const { recovery, stats, popupHost } = makeEnv({ dialogs: [dialog], backdrops: [backdrop] });

  const dismissed = recovery.scanEnforcement(popupHost);
  assert.equal(dismissed, true);
  assert.equal(dismissBtn.clicked, 1);
  assert.equal(dialog.closed, true);
  assert.equal(dialog.hasAttribute('opened'), false);
  assert.equal(dialog.getAttribute('aria-hidden'), 'true');
  assert.equal(dialog.style.display, 'none');
  assert.equal(dialog.getAttribute('data-ytho-enforcement-hidden'), '1');
  assert.equal(backdrop.hasAttribute('opened'), false);
  assert.equal(backdrop.style.display, 'none');
  assert.equal(stats.playerShieldToastsHidden, 1);
});

test('scanEnforcement preserves backdrop when another non-enforcement dialog is open and ignores unrelated dialogs', () => {
  const enfDialog = makeEl('tp-yt-paper-dialog', { opened: '' }, [makeEl('ytd-enforcement-message-view-model')]);
  const otherDialog = makeEl('tp-yt-paper-dialog', { opened: '' }, [makeEl('ytd-settings-dialog')]);
  const backdrop = makeEl('tp-yt-iron-overlay-backdrop', { opened: '' });
  const { recovery, popupHost } = makeEnv({ dialogs: [enfDialog, otherDialog], backdrops: [backdrop] });

  recovery.scanEnforcement(popupHost);
  assert.equal(enfDialog.getAttribute('data-ytho-enforcement-hidden'), '1');
  assert.equal(otherDialog.hasAttribute('opened'), true);
  assert.equal(otherDialog.getAttribute('data-ytho-enforcement-hidden'), null);
  assert.equal(backdrop.hasAttribute('opened'), true);
  assert.equal(backdrop.style.display, '');
});

test('scanEnforcement never dismisses CAPTCHA dialogs and does nothing when disabled', () => {
  const captchaDialog = makeEl('tp-yt-paper-dialog', { opened: '' }, [
    makeEl('ytd-enforcement-message-view-model'),
    makeEl('player-captcha-view-model'),
  ]);
  const iframeDialog = makeEl('tp-yt-paper-dialog', { opened: '' }, [
    makeEl('ytd-enforcement-message-view-model'),
    makeEl('iframe', { src: 'https://www.google.com/recaptcha/api2/anchor' }),
  ]);
  const env = makeEnv({ dialogs: [captchaDialog, iframeDialog] });
  assert.equal(env.recovery.scanEnforcement(env.popupHost), false);
  assert.equal(captchaDialog.hasAttribute('opened'), true);
  assert.equal(iframeDialog.hasAttribute('opened'), true);

  const enfDialog = makeEl('tp-yt-paper-dialog', { opened: '' }, [makeEl('ytd-enforcement-message-view-model')]);
  const disabled = makeEnv({ isOn: false, dialogs: [enfDialog] });
  assert.equal(disabled.recovery.scanEnforcement(disabled.popupHost), false);
  assert.equal(enfDialog.hasAttribute('opened'), true);
});

test('scanEnforcement restores playback only when paused right after playing, never on ended video', () => {
  const video = makeEl('video');
  const { recovery, popupHost } = makeEnv({ dialogs: [], video });

  recovery.attachObs();
  video.dispatchEvent('play');
  video.paused = true;
  video.dispatchEvent('pause');
  popupHost.appendChild(makeEl('tp-yt-paper-dialog', { opened: '' }, [makeEl('ytd-enforcement-message-view-model')]));
  recovery.scanEnforcement(popupHost);
  assert.equal(video.playCalls, 1);

  // Ended video must not resume
  const endedVideo = makeEl('video');
  endedVideo.ended = true;
  const env2 = makeEnv({ dialogs: [], video: endedVideo });
  env2.recovery.attachObs();
  endedVideo.dispatchEvent('play');
  endedVideo.paused = true;
  endedVideo.dispatchEvent('pause');
  env2.popupHost.appendChild(makeEl('tp-yt-paper-dialog', { opened: '' }, [makeEl('ytd-enforcement-message-view-model')]));
  env2.recovery.scanEnforcement(env2.popupHost);
  assert.equal(endedVideo.playCalls, 0);
});

test('scanEnforcement restores reused tp-yt-paper-dialog when enforcement node is removed', () => {
  const enforcement = makeEl('ytd-enforcement-message-view-model');
  const dialog = makeEl('tp-yt-paper-dialog', { opened: '' }, [enforcement]);
  const { recovery, popupHost } = makeEnv({ dialogs: [dialog] });

  recovery.scanEnforcement(popupHost);
  assert.equal(dialog.getAttribute('data-ytho-enforcement-hidden'), '1');

  dialog.removeChild(enforcement);
  dialog.setAttribute('opened', '');
  recovery.scanEnforcement(popupHost);
  assert.equal(dialog.getAttribute('data-ytho-enforcement-hidden'), null);
  assert.equal(dialog.getAttribute('aria-hidden'), null);
  assert.equal(dialog.style.display, '');
});

const ERR_SCREEN_SEL = 'yt-playability-error-supported-renderers#error-screen';
const LEARN_MORE_BUTTON = {
  buttonViewModel: { title: 'En savoir plus', onTap: { innertubeCommand: { urlEndpoint: { url: 'https://support.google.com/youtube/answer/3037019' } } } },
};
const BROWSE_BUTTON = {
  buttonRenderer: { text: { simpleText: 'Retour' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } },
};

function makeInterstitialPr({ title, description, primaryButton }) {
  return {
    videoDetails: { videoId: 'vidErr1' },
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: {
        playerInterstitialRenderer: {
          content: { interstitialViewModel: { title: { content: title }, description: { content: description }, primaryButton } },
        },
      },
    },
  };
}

function makeErrorScreenDom({ text = '', hrefs = [], buttons = 0, captcha = false } = {}) {
  const anchors = hrefs.map((href) => ({ getAttribute: (k) => (k === 'href' ? href : null) }));
  return {
    textContent: text,
    hrefs,
    querySelector(sel) {
      if (sel.includes('captcha')) return captcha ? {} : null;
      if (sel.includes('button') && (buttons > 0 || anchors.length > 0)) return {};
      return null;
    },
    querySelectorAll: (sel) => (sel === 'a[href]' ? anchors : []),
  };
}

function makeRecoveryDom({ player, errorScreen = null, flexyUnavailable = false }) {
  const flexy = { hasAttribute: (k) => flexyUnavailable && k === 'player-unavailable' };
  return {
    getElementById: (id) => (id === 'movie_player' ? player : null),
    querySelector(sel) {
      if (sel === 'ytd-watch-flexy[player-unavailable]') return flexyUnavailable ? flexy : null;
      if (sel === 'ytd-watch-flexy') return flexy;
      if (sel === ERR_SCREEN_SEL) return errorScreen;
      const link = /^yt-playability-error-supported-renderers#error-screen a\[href\*="([^"]+)"\]$/.exec(sel);
      if (link) return errorScreen?.hrefs.some((h) => h.includes(link[1])) ? {} : null;
      return null;
    },
    querySelectorAll: () => [],
  };
}

function makeRecoveryPlayer(pr, { errorCode, reloads }) {
  return {
    getPlayerResponse: () => pr,
    getVideoData: () => (errorCode === undefined ? {} : { errorCode }),
    getCurrentTime: () => 0,
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };
}

function makeRecoveryRecovery(doc, player) {
  const stats = createStats();
  const states = new Map();
  const ctx = {
    win: { MutationObserver: class { observe() {} disconnect() {} } },
    doc,
    stats,
    natives: { setTimeout: () => 0, clearTimeout() {} },
  };
  const env = {
    isOn: () => true,
    isActive: () => true,
    hasSpaNav: () => false,
    href: () => ({ watch: true }),
    watch: () => ({ player, videoId: 'vidErr1', startSeconds: 0 }),
    vidState: (id) => {
      if (!states.has(id)) {
        states.set(id, { idx: 0, lastPatchedIdx: -1, lastReloadIdx: -1, retries: 0, lastReloadTs: 0, resumeAt: 0, patchedOnce: false, exhausted: false });
      }
      return states.get(id);
    },
    exhaust: () => {},
    setVis: () => {},
    clearStall: () => {},
    reload: () => {},
  };
  return createShieldDomRecovery(ctx, env);
}

test('recoverable 282054944 interstitial (En savoir plus) is recoverable and reloads without player errorCode', () => {
  for (const url of ['https://support.google.com/youtube/answer/3037019', 'https://support.google.com/youtube?p=videoError']) {
    const pr = makeInterstitialPr({
      title: 'Un problème est survenu. Veuillez réessayer plus tard.',
      description: '282054944',
      primaryButton: { buttonViewModel: { title: 'En savoir plus', onTap: { innertubeCommand: { urlEndpoint: { url } } } } },
    });
    assert.equal(isRecoverablePlayabilityError(pr), true, url);
    const clean = cleanPlayerResponseObject(pr, 'param_first', true);
    assert.equal(clean.unplayable, true, url);
    assert.equal(clean.preserve, false, url);

    const reloads = [];
    const player = makeRecoveryPlayer(pr, { reloads });
    const recovery = makeRecoveryRecovery(makeRecoveryDom({ player }), player);
    recovery.checkErr();
    assert.equal(reloads.length, 1, url);
    assert.equal(reloads[0].id, 'vidErr1');
  }
});

test('genuine deleted/unavailable video is not recoverable and does not reload', () => {
  const pr = makeInterstitialPr({
    title: 'Vidéo non disponible',
    description: "Cette vidéo n'est pas disponible",
    primaryButton: BROWSE_BUTTON,
  });
  assert.equal(isRecoverablePlayabilityError(pr), false);
  assert.equal(cleanPlayerResponseObject(pr, 'param_first', true).unplayable, false);

  const reloads = [];
  const player = makeRecoveryPlayer(pr, { reloads });
  makeRecoveryRecovery(makeRecoveryDom({ player }), player).checkErr();
  assert.equal(reloads.length, 0);
});

test('genuine 2802245 links and CAPTCHA error screens are preserved and never reloaded', () => {
  const genuineIvm = makeInterstitialPr({
    title: 'Un problème est survenu.',
    description: '282054944',
    primaryButton: { buttonViewModel: { title: 'En savoir plus', onTap: { innertubeCommand: { urlEndpoint: { url: 'https://support.google.com/youtube/answer/2802245' } } } } },
  });
  assert.equal(cleanPlayerResponseObject(genuineIvm, 'param_first', true).preserve, true);
  const reloadsIvm = [];
  const playerIvm = makeRecoveryPlayer(genuineIvm, { reloads: reloadsIvm, errorCode: 2 });
  makeRecoveryRecovery(makeRecoveryDom({ player: playerIvm, flexyUnavailable: true }), playerIvm).checkErr();
  assert.equal(reloadsIvm.length, 0);

  const captchaPr = {
    videoDetails: { videoId: 'vidErr1' },
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: { playerErrorMessageRenderer: { playerCaptchaViewModel: { challenge: 'verify' } } },
    },
  };
  assert.equal(cleanPlayerResponseObject(captchaPr, 'param_first', true).preserve, true);
  const reloadsCaptcha = [];
  const playerCaptcha = makeRecoveryPlayer(captchaPr, { reloads: reloadsCaptcha, errorCode: 2 });
  makeRecoveryRecovery(makeRecoveryDom({ player: playerCaptcha, flexyUnavailable: true }), playerCaptcha).checkErr();
  assert.equal(reloadsCaptcha.length, 0);

  const domPr = { videoDetails: { videoId: 'vidErr1' }, playabilityStatus: { status: 'ERROR' } };
  for (const errorScreen of [
    makeErrorScreenDom({ text: '282054944', hrefs: ['https://support.google.com/youtube/answer/2802245'], buttons: 1 }),
    makeErrorScreenDom({ text: '282054944', buttons: 1, captcha: true }),
  ]) {
    const reloads = [];
    const player = makeRecoveryPlayer(domPr, { reloads, errorCode: 2 });
    makeRecoveryRecovery(makeRecoveryDom({ player, errorScreen, flexyUnavailable: true }), player).checkErr();
    assert.equal(reloads.length, 0);
  }
});

test('DOM-only fallback recovers 282054944 when flexy is player-unavailable and attaching flexy observer checks immediately', () => {
  const pr = { videoDetails: { videoId: 'vidErr1' }, playabilityStatus: { status: 'ERROR' } };
  const errorScreen = makeErrorScreenDom({
    text: 'Un problème est survenu. Veuillez réessayer plus tard. 282054944 En savoir plus',
    buttons: 1,
  });

  const reloads = [];
  const player = makeRecoveryPlayer(pr, { reloads });
  makeRecoveryRecovery(makeRecoveryDom({ player, errorScreen, flexyUnavailable: true }), player).checkErr();
  assert.equal(reloads.length, 1);

  const attachReloads = [];
  const attachPlayer = makeRecoveryPlayer(pr, { reloads: attachReloads });
  const attachRecovery = makeRecoveryRecovery(makeRecoveryDom({ player: attachPlayer, errorScreen, flexyUnavailable: true }), attachPlayer);
  attachRecovery.attachObs();
  assert.equal(attachReloads.length, 1, 'flexyObserver must check error state immediately for an already [player-unavailable] flexy');

  const idleReloads = [];
  const idlePlayer = makeRecoveryPlayer(pr, { reloads: idleReloads });
  makeRecoveryRecovery(makeRecoveryDom({ player: idlePlayer, errorScreen, flexyUnavailable: false }), idlePlayer).attachObs();
  assert.equal(idleReloads.length, 0);
});

test('stripping bkaEnforcementMessageViewModel directly on errorScreen still marks playabilityStatus recoverable', () => {
  const pr = {
    videoDetails: { videoId: 'vidErr1' },
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: { bkaEnforcementMessageViewModel: { text: '3 videos' } },
    },
  };
  const clean = cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(clean.unplayable, true);
  assert.equal(pr.playabilityStatus.errorScreen.bkaEnforcementMessageViewModel, undefined);
  assert.equal(isRecoverablePlayabilityError(pr), true);

  const reloads = [];
  const player = makeRecoveryPlayer(pr, { reloads });
  makeRecoveryRecovery(makeRecoveryDom({ player }), player).checkErr();
  assert.equal(reloads.length, 1);
});

test('installPlayerShield does not monkey-patch Promise.prototype.then', () => {
  class FakePromise extends Promise {}
  const origThen = FakePromise.prototype.then;
  const win = { location: { href: 'https://www.youtube.com/watch?v=vidAbn1', pathname: '/watch', origin: 'https://www.youtube.com' }, JSON: { stringify: JSON.stringify, parse: JSON.parse }, Promise: FakePromise, addEventListener() {}, removeEventListener() {} };
  const cfg = { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true };
  installPlayerShield({ win, doc: null, config: cfg, stats: createStats(), natives: { setTimeout, clearTimeout } });
  assert.equal(FakePromise.prototype.then, origThen);
});

test('concatenated 282054944 textContent and visible error-screen recover even when status is OK without interrupting playing video', () => {
  const err = makeErrorScreenDom({ text: 'Un problème est survenu. Veuillez réessayer plus tard.282054944En savoir plus', buttons: 1 });
  err.getBoundingClientRect = () => ({ width: 800, height: 450 });
  const prOk = { videoDetails: { videoId: 'vidOk1' }, playabilityStatus: { status: 'OK' } };
  const reloads = [], player = makeRecoveryPlayer(prOk, { reloads });
  const dom = makeRecoveryDom({ player, errorScreen: err, flexyUnavailable: false });
  assert.equal(inspectRecoverableErrorScreenDom(dom, {}, { flexyUnavailable: false }).matched, true);
  makeRecoveryRecovery(dom, player).checkErr();
  assert.equal(reloads.length, 1);
  const playReloads = [], playPlayer = makeRecoveryPlayer(prOk, { reloads: playReloads });
  playPlayer.querySelector = (sel) => (sel === 'video' ? { paused: false, ended: false, readyState: 4 } : null);
  makeRecoveryRecovery(makeRecoveryDom({ player: playPlayer, errorScreen: err, flexyUnavailable: false }), playPlayer).checkErr();
  assert.equal(playReloads.length, 0);
});

test('cold-load retry recovers once movie_player.loadVideoById mounts and falls back to watch URL videoId', () => {
  const err = makeErrorScreenDom({ text: 'Veuillez réessayer plus tard.282054944En savoir plus', buttons: 1 });
  const reloads = [], timers = [];
  let mp = null;
  const doc = makeRecoveryDom({ player: null, errorScreen: err, flexyUnavailable: true });
  doc.getElementById = (id) => (id === 'movie_player' ? mp : null);
  const st = { idx: 0, lastPatchedIdx: -1, lastReloadIdx: -1, retries: 0, lastReloadTs: 0, resumeAt: 0, patchedOnce: false, exhausted: false };
  const rec = createShieldDomRecovery(
    { win: { location: { href: 'https://www.youtube.com/watch?v=vidCold9' }, MutationObserver: class { observe() {} disconnect() {} } }, doc, stats: createStats(), natives: { setTimeout: (fn) => timers.push(fn), clearTimeout() {} } },
    { isOn: () => true, isActive: () => true, href: () => ({ watch: true, videoId: 'vidCold9', startSeconds: 4 }), watch: () => ({ player: mp, videoId: 'vidCold9', startSeconds: 4 }), vidState: () => st, exhaust: () => { st.exhausted = true; }, setVis() {}, clearStall() {} }
  );
  rec.checkErr();
  assert.equal(reloads.length, 0);
  assert.equal(timers.length, 1);
  mp = makeRecoveryPlayer({ playabilityStatus: { status: 'ERROR' } }, { reloads });
  timers.shift()();
  assert.equal(reloads.length, 1);
  assert.equal(reloads[0].id, 'vidCold9');
  assert.equal(reloads[0].t, 4);
});

function makeStyleBag() {
  const m = new Map();
  return {
    setProperty(k, v, p) { m.set(k, { v, p }); this[k === 'pointer-events' ? 'pointerEvents' : k] = v; },
    removeProperty(k) { m.delete(k); delete this[k === 'pointer-events' ? 'pointerEvents' : k]; },
    getPropertyValue: (k) => m.get(k)?.v || '',
    getPropertyPriority: (k) => m.get(k)?.p || '',
  };
}

test('playback resume/pause keeps error-screen & .ytp-error hidden until navigation, exhaustion, or preserved error', () => {
  const winEv = new Map(), docEv = new Map();
  const errScreen = { ...makeErrorScreenDom({ text: '282054944 En savoir plus', buttons: 1 }), style: makeStyleBag() };
  const ytpErr = { style: makeStyleBag(), textContent: '282054944', querySelectorAll: () => [] };
  const ytdPlayer = { hidden: true, hasAttribute: (a) => a === 'hidden' && ytdPlayer.hidden, removeAttribute: (a) => { if (a === 'hidden') ytdPlayer.hidden = false; } };
  const outer = { hidden: true, hasAttribute: (a) => a === 'hidden' && outer.hidden, removeAttribute: (a) => { if (a === 'hidden') outer.hidden = false; } };
  const flexy = { isConnected: true, attrs: new Set(['player-unavailable']), hasAttribute(a) { return this.attrs.has(a); }, removeAttribute(a) { this.attrs.delete(a); } };
  const video = { tagName: 'VIDEO', paused: true, ended: false, readyState: 0 };
  let pr = makeInterstitialPr({ title: 'Erreur', description: '282054944' });
  const reloads = [], player = { getPlayerResponse: () => pr, getVideoData: () => ({}), getCurrentTime: () => 0, loadVideoById: (id, t) => reloads.push({ id, t }), querySelector: (s) => (s === 'video' ? video : null) };
  const doc = {
    readyState: 'complete',
    getElementById: (id) => ({ movie_player: player, 'ytd-player': ytdPlayer, 'player-container-outer': outer }[id] || null),
    querySelector: (s) => (s === 'ytd-watch-flexy[player-unavailable]' ? (flexy.hasAttribute('player-unavailable') ? flexy : null) : s === 'ytd-watch-flexy' ? flexy : (s === 'yt-playability-error-supported-renderers#error-screen' || s === '#error-screen') ? errScreen : s === '#movie_player .ytp-error' ? ytpErr : null),
    querySelectorAll: () => [],
    addEventListener: (t, fn) => { (docEv.get(t) || docEv.set(t, []).get(t)).push(fn); }, removeEventListener() {},
  };
  const win = { location: { href: 'https://www.youtube.com/watch?v=vidKeep1', pathname: '/watch', origin: 'https://www.youtube.com' }, JSON: { stringify: JSON.stringify, parse: JSON.parse }, MutationObserver: class { observe() {} disconnect() {} }, addEventListener: (t, fn) => { (winEv.get(t) || winEv.set(t, []).get(t)).push(fn); }, removeEventListener() {} };
  installPlayerShield({ win, doc, config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } });
  assert.equal(reloads.length, 1);
  for (const el of [errScreen, ytpErr]) { assert.equal(el.style.getPropertyValue('display'), 'none'); assert.equal(el.style.getPropertyPriority('display'), 'important'); assert.equal(el.style.getPropertyValue('visibility'), 'hidden'); assert.equal(el.style.getPropertyValue('pointer-events'), 'none'); }
  assert.equal(flexy.hasAttribute('player-unavailable'), false);
  assert.equal(ytdPlayer.hidden, false); assert.equal(outer.hidden, false);
  video.paused = false; video.readyState = 4;
  flexy.attrs.add('player-unavailable'); // simulate Polymer re-adding before canplay/playing
  for (const evName of ['canplay', 'playing', 'pause']) { (docEv.get(evName) || []).forEach((fn) => fn({ target: video })); }
  assert.equal(flexy.hasAttribute('player-unavailable'), false);
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  assert.equal(ytpErr.style.getPropertyValue('display'), 'none');
  win.location.href = 'https://www.youtube.com/';
  win.location.pathname = '/';
  (winEv.get('yt-navigate-start') || []).forEach((fn) => fn({}));
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  assert.equal(ytpErr.style.getPropertyValue('display'), 'none');
  (docEv.get('playing') || []).forEach((fn) => fn({ target: video }));
  (winEv.get('yt-navigate-finish') || []).forEach((fn) => fn({}));
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  assert.equal(ytpErr.style.getPropertyValue('display'), 'none');
  win.location.href = 'https://www.youtube.com/watch?v=vidKeepNext';
  win.location.pathname = '/watch';
  pr = { videoDetails: { videoId: 'vidKeepNext' }, playabilityStatus: { status: 'OK' } };
  (winEv.get('yt-navigate-start') || []).forEach((fn) => fn({}));
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  video.paused = true;
  (winEv.get('yt-navigate-finish') || []).forEach((fn) => fn({}));
  assert.equal(errScreen.style.getPropertyValue('display'), '');
  assert.equal(ytpErr.style.getPropertyValue('display'), '');
  // Exhaustion & preserved error also restore visibility
  const st = { idx: 0, lastPatchedIdx: -1, lastReloadIdx: -1, retries: 0, lastReloadTs: 0, resumeAt: 0, patchedOnce: false, exhausted: false };
  const rec2 = createShieldDomRecovery({ win, doc, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } }, { isOn: () => true, isActive: () => true, href: () => ({ watch: true, videoId: 'vidKeep2' }), watch: () => ({ player, videoId: 'vidKeep2', startSeconds: 0 }), vidState: () => st, exhaust: () => { st.exhausted = true; }, setVis() {}, clearStall() {} });
  rec2.reload('vidKeep2', false, 'error');
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  st.exhausted = true; rec2.reload('vidKeep2', false, 'error');
  assert.equal(errScreen.style.getPropertyValue('display'), '');
  st.exhausted = false; st.lastReloadTs = 0; rec2.reload('vidKeep2', false, 'error');
  pr = { videoDetails: { videoId: 'vidKeep2' }, playabilityStatus: { status: 'LOGIN_REQUIRED' } };
  rec2.checkErr();
  assert.equal(errScreen.style.getPropertyValue('display'), '');
});

test('Polymer re-adding player-unavailable while video plays strips it and keeps error-screen hidden without reloading', () => {
  const obsCallbacks = [];
  const errScreen = { ...makeErrorScreenDom({ text: '282054944 En savoir plus', buttons: 1 }), style: makeStyleBag() };
  const flexy = { isConnected: true, attrs: new Set(), hasAttribute(a) { return this.attrs.has(a); }, removeAttribute(a) { this.attrs.delete(a); } };
  const reloads = [], player = { ...makeRecoveryPlayer({ videoDetails: { videoId: 'vidPlay1' }, playabilityStatus: { status: 'OK' } }, { reloads }), querySelector: (s) => (s === 'video' ? { paused: false, ended: false, readyState: 4 } : null) };
  const doc = { getElementById: (id) => (id === 'movie_player' ? player : null), querySelector: (s) => (s === 'ytd-watch-flexy[player-unavailable]' ? (flexy.hasAttribute('player-unavailable') ? flexy : null) : s === 'ytd-watch-flexy' ? flexy : (s === 'yt-playability-error-supported-renderers#error-screen' || s === '#error-screen') ? errScreen : null), querySelectorAll: () => [] };
  const rec = createShieldDomRecovery({ win: { MutationObserver: class { constructor(cb) { obsCallbacks.push(cb); } observe() {} disconnect() {} } }, doc, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } }, { isOn: () => true, isActive: () => true, href: () => ({ watch: true, videoId: 'vidPlay1' }), watch: () => ({ player, videoId: 'vidPlay1', startSeconds: 0 }), vidState: () => ({ idx: 0, lastPatchedIdx: -1, lastReloadIdx: -1, retries: 0, lastReloadTs: 0, resumeAt: 0, patchedOnce: false, exhausted: false }), exhaust() {}, setVis() {}, clearStall() {} });
  rec.attachObs();
  flexy.attrs.add('player-unavailable');
  obsCallbacks[0]([]);
  assert.equal(flexy.hasAttribute('player-unavailable'), false);
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  assert.equal(reloads.length, 0);
});

test('Watch->Home observer re-hiding, findErrorScreenEl watch scoping, and videoPlaying markMasked guard', () => {
  const watchErr = { id: 'error-screen', closest: () => null };
  const shortsErr = { id: 'error-screen', closest: (s) => (s === 'ytd-shorts' ? {} : null) };
  assert.equal(findErrorScreenEl({ querySelector: (s) => (s.includes('ytd-watch-flexy') ? watchErr : shortsErr), getElementById: () => shortsErr }), watchErr);
  assert.equal(findErrorScreenEl({ querySelector: (s) => (s.includes('ytd-watch-flexy') ? null : shortsErr), getElementById: () => shortsErr }), null);
  const obsCbs = [], errScreen = { ...makeErrorScreenDom({ text: '282054944 En savoir plus', buttons: 1 }), isConnected: true, style: makeStyleBag() };
  const ytdPlayer = { hidden: true, hasAttribute: (a) => a === 'hidden' && ytdPlayer.hidden, removeAttribute: (a) => { if (a === 'hidden') ytdPlayer.hidden = false; } };
  const video = { paused: false, ended: false, readyState: 4 };
  const player = { ...makeRecoveryPlayer({ videoDetails: { videoId: 'vidObs1' }, playabilityStatus: { status: 'OK' } }, {}), querySelector: (s) => (s === 'video' ? video : null) };
  let isWatch = true, markMaskedCalls = 0;
  const doc = { getElementById: (id) => ({ movie_player: player, 'ytd-player': ytdPlayer }[id] || null), querySelector: (s) => (s.includes('error-screen') && !s.includes('a[href') ? errScreen : null), querySelectorAll: () => [] };
  const rec = createShieldDomRecovery(
    { win: { MutationObserver: class { constructor(cb) { obsCbs.push(cb); } observe() {} disconnect() {} } }, doc, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } },
    { isOn: () => true, isActive: () => true, href: () => ({ watch: isWatch, videoId: isWatch ? 'vidObs1' : null }), watch: () => ({ player, videoId: 'vidObs1', startSeconds: 0 }), vidState: () => ({ idx: 0, lastPatchedIdx: -1, lastReloadIdx: -1, retries: 0, lastReloadTs: 0, resumeAt: 0, patchedOnce: false, exhausted: false }), exhaust() {}, setVis() {}, clearStall() {}, markMasked: () => { markMaskedCalls += 1; } }
  );
  rec.maskErr();
  rec.checkErr();
  assert.equal(markMaskedCalls, 1);
  isWatch = false; video.paused = true; ytdPlayer.hidden = true; errScreen.style.removeProperty('display');
  obsCbs.forEach((cb) => cb([]));
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  assert.equal(ytdPlayer.hidden, true);
});

test('/api/stats/atr attestation is preserved across telemetry-silencer, dnr-telemetry.json, and payload.js', () => {
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/atr?docid=abc'), null);
  const dnrRules = JSON.parse(fs.readFileSync(new URL('../extension/dnr-telemetry.json', import.meta.url), 'utf8'));
  assert.equal(dnrRules.some((r) => String(r.condition?.urlFilter || r.condition?.regexFilter || '').includes('/api/stats/atr')), false);
  const pr = { videoDetails: { videoId: 'vidAtr12345' }, playabilityStatus: { status: 'OK' }, playbackTracking: { atrUrl: { baseUrl: 'https://www.youtube.com/api/stats/atr' }, qoeUrl: { baseUrl: 'https://www.youtube.com/api/stats/qoe' } } };
  cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(pr.playbackTracking.atrUrl?.baseUrl, 'https://www.youtube.com/api/stats/atr');
  assert.equal(pr.playbackTracking.qoeUrl, undefined);
});

test('dom-recovery null vidState guard and player-shield getCurrentMode/isPremiumUser guards', () => {
  const reloads = [];
  const pr = { videoDetails: { videoId: 'vidNull1' }, playabilityStatus: { status: 'ERROR' } };
  const player = makeRecoveryPlayer(pr, { reloads });
  const doc = makeRecoveryDom({ player, errorScreen: null, flexyUnavailable: false });
  const stats = createStats();
  const win = { MutationObserver: class { observe() {} disconnect() {} }, location: { href: 'https://www.youtube.com/watch?v=vidNull1', pathname: '/watch', origin: 'https://www.youtube.com' } };
  const recovery = createShieldDomRecovery(
    { win, doc, stats, natives: { setTimeout: () => 0, clearTimeout() {} } },
    { isOn: () => true, isActive: () => true, hasSpaNav: () => false, href: () => ({ watch: true, videoId: 'vidNull1' }), watch: () => ({ player, videoId: 'vidNull1', startSeconds: 0 }), vidState: () => null, exhaust: () => {}, setVis: () => {}, clearStall: () => {}, reload: () => {} }
  );
  assert.equal(recovery.reload('vidNull1', false, 'error'), false);
  assert.doesNotThrow(() => recovery.checkErr());

  // enabled -> param_first
  const docEnabled = {
    readyState: 'complete',
    getElementById: (id) => (id === 'movie_player' ? null : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const winEnabled = {
    location: { href: 'https://www.youtube.com/watch?v=vidGuard1', pathname: '/watch', origin: 'https://www.youtube.com' },
    ytInitialData: undefined,
    JSON: { stringify: JSON.stringify, parse: JSON.parse },
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    Document: { prototype: {} },
  };
  const shieldEnabled = installPlayerShield({ win: winEnabled, doc: docEnabled, config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } });
  assert.equal(shieldEnabled.getMode('vidGuard1'), 'param_first');

  // disabled -> null
  const shieldDisabled = installPlayerShield({ win: { ...winEnabled }, doc: { ...docEnabled }, config: { ...DEFAULT_CONFIG, enabled: false, proactiveAdShield: true }, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } });
  assert.equal(shieldDisabled.getMode('vidGuard1'), null);

  // excluded -> /embed
  const winExcl = { ...winEnabled, location: { href: 'https://www.youtube.com/embed/vidGuard1', pathname: '/embed/vidGuard1', origin: 'https://www.youtube.com' } };
  const shieldExcl = installPlayerShield({ win: winExcl, doc: { ...docEnabled }, config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } });
  assert.equal(shieldExcl.getMode('vidGuard1'), 'excluded');

  // mobile
  const winMobile = { ...winEnabled, location: { href: 'https://m.youtube.com/watch?v=vidGuard1', pathname: '/watch', origin: 'https://m.youtube.com' } };
  const shieldMobile = installPlayerShield({ win: winMobile, doc: { ...docEnabled }, config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } });
  assert.equal(shieldMobile.getMode('vidGuard1'), 'mobile_lact');

  // premium appears after document_start; negative not cached prematurely
  let masthead = null;
  const docLoading = {
    readyState: 'loading',
    getElementById(id) { return id === 'masthead' ? masthead : null; },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const winLoading = {
    location: { href: 'https://www.youtube.com/watch?v=vidGuard1', pathname: '/watch', origin: 'https://www.youtube.com' },
    ytInitialData: undefined,
    JSON: { stringify: JSON.stringify, parse: JSON.parse },
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    Document: { prototype: {} },
  };
  const shieldLoading = installPlayerShield({ win: winLoading, doc: docLoading, config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } });
  assert.equal(shieldLoading.getMode('vidGuard1'), 'param_first');
  masthead = { getAttribute(k) { return k === 'logo-type' ? 'YOUTUBE_PREMIUM_LOGO' : null; } };
  assert.equal(shieldLoading.getMode('vidGuard1'), 'premium');

  // interactive non-premium caches negative; second call does not re-query masthead
  let mastheadQueries = 0;
  const mastheadNonPrem = { getAttribute(k) { return null; } };
  const docInteractive = {
    readyState: 'interactive',
    getElementById(id) {
      if (id === 'masthead') { mastheadQueries += 1; return mastheadNonPrem; }
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const winInteractive = {
    location: { href: 'https://www.youtube.com/watch?v=vidGuard1', pathname: '/watch', origin: 'https://www.youtube.com' },
    ytInitialData: undefined,
    JSON: { stringify: JSON.stringify, parse: JSON.parse },
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    Document: { prototype: {} },
  };
  const shieldInteractive = installPlayerShield({ win: winInteractive, doc: docInteractive, config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, stats: createStats(), natives: { setTimeout: () => 0, clearTimeout() {} } });
  assert.equal(shieldInteractive.getMode('vidGuard1'), 'param_first');
  const queriesAfterFirst = mastheadQueries;
  assert.equal(shieldInteractive.getMode('vidGuard1'), 'param_first');
  assert.equal(mastheadQueries, queriesAfterFirst);
});
