import test from 'node:test';
import assert from 'node:assert/strict';
import { FEED_AD_KEY_SET } from '../src/core/payload-trimmer/feed-ads.js';
import { trimWatchNextPayload } from '../src/core/payload-trimmer.js';
import { cleanPlayerResponseObject } from '../src/core/player-shield.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';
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
