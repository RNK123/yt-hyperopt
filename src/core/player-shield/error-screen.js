// Player error-screen (playability error) DOM helpers: selectors, visibility, retry & recovery detection.
// Kept in its own module so dom-recovery.js stays within the repo's 900-line modularity budget.

import { clearTimer, isFn, isStr } from '../dom-helpers.js';
import { SHIELD_GENUINE_ERROR_LINK, SHIELD_SUPPORT_HELP_RE } from './payload.js';

export const PS_ERROR_SCREEN_SEL = 'yt-playability-error-supported-renderers#error-screen';
const PS_PLAYER_YTP_ERROR_SEL = '#movie_player .ytp-error';
const PS_MINI_ERROR_SEL = 'yt-playability-error-supported-renderers.ytdMiniplayerPlayerContainerPlayabilityError';
const PS_EMBEDDED_NUMERIC_ERR_RE = /(?:^|\D)(\d{6,12})(?:\D|$)/g;

export function findErrorScreenEl(doc) {
  return doc?.querySelector?.(PS_ERROR_SCREEN_SEL) || doc?.querySelector?.('#error-screen') || null;
}

export function hasNumericErrorCodeText(text) {
  if (!isStr(text) || text.length < 6) return false;
  PS_EMBEDDED_NUMERIC_ERR_RE.lastIndex = 0;
  let match;
  while ((match = PS_EMBEDDED_NUMERIC_ERR_RE.exec(text)) !== null) {
    if (match[1] !== '2802245') return true;
  }
  return false;
}

export function isErrorElVisiblyRendered(el, win) {
  if (!el || el.isConnected === false) return false;
  const hiddenAttr = el.getAttribute?.('hidden');
  if (el.hidden === true || (hiddenAttr !== null && hiddenAttr !== undefined)) return false;
  if (el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
  let checkedLayout = false;
  if (isFn(win?.getComputedStyle)) {
    try {
      const cs = win.getComputedStyle(el);
      if (cs) {
        checkedLayout = true;
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      }
    } catch {}
  }
  if (isFn(el.getBoundingClientRect)) {
    try {
      const rect = el.getBoundingClientRect();
      if (rect) {
        checkedLayout = true;
        if (rect.width <= 0 || rect.height <= 0) return false;
      }
    } catch {}
  }
  return checkedLayout;
}

function checkRecoverableErrorNode(el, captchaSel, requireActionControl) {
  if (!el) return { matched: false, genuineBlocked: false };
  if (captchaSel && el.querySelector?.(captchaSel)) return { matched: false, genuineBlocked: true };
  const hrefs = Array.from(el.querySelectorAll?.('a[href]') || [], (a) => a.getAttribute?.('href') || '');
  if (hrefs.some((h) => h.includes(SHIELD_GENUINE_ERROR_LINK))) return { matched: false, genuineBlocked: true };
  if (hrefs.some((h) => SHIELD_SUPPORT_HELP_RE.test(h))) return { matched: true, genuineBlocked: false };
  const rawText = (isStr(el.innerText) && el.innerText.trim()) ? el.innerText : (el.textContent || '');
  const hasCode = hasNumericErrorCodeText(rawText);
  if (hrefs.some((h) => h === '/' || h === 'https://www.youtube.com/') && !hasCode) {
    return { matched: false, genuineBlocked: false };
  }
  if (!hasCode) return { matched: false, genuineBlocked: false };
  const hasControl = !requireActionControl || Boolean(el.querySelector?.('button, a[href], yt-button-view-model'));
  return { matched: hasControl, genuineBlocked: false };
}

export function inspectRecoverableErrorScreenDom(doc, win, { flexyUnavailable = false, captchaSel = '' } = {}) {
  if (!doc) return { matched: false, genuineBlocked: false, errScreen: null };
  const errScreen = findErrorScreenEl(doc);
  if (errScreen) {
    if (captchaSel && errScreen.querySelector?.(captchaSel)) return { matched: false, genuineBlocked: true, errScreen };
    if (doc.querySelector?.(`${PS_ERROR_SCREEN_SEL} a[href*="${SHIELD_GENUINE_ERROR_LINK}"]`)) {
      return { matched: false, genuineBlocked: true, errScreen };
    }
    if (flexyUnavailable || isErrorElVisiblyRendered(errScreen, win)) {
      const res = checkRecoverableErrorNode(errScreen, captchaSel, true);
      if (res.genuineBlocked || res.matched) return { ...res, errScreen };
    }
  }
  const ytpErr = doc.querySelector?.(PS_PLAYER_YTP_ERROR_SEL) || null;
  if (ytpErr && (flexyUnavailable || isErrorElVisiblyRendered(ytpErr, win))) {
    const res = checkRecoverableErrorNode(ytpErr, captchaSel, false);
    if (res.genuineBlocked || res.matched) return { ...res, errScreen: ytpErr };
  }
  return { matched: false, genuineBlocked: false, errScreen };
}

export function createErrorRetryController(natives, env, onRetry) {
  let timer = null;
  let attempts = 0;
  let queued = false;
  function clear() {
    timer = clearTimer(natives, timer);
    attempts = 0;
  }
  function arm() {
    if (timer !== null || !isFn(natives?.setTimeout) || !env.isActive() || !env.href?.()?.watch || attempts >= 24) return false;
    timer = natives.setTimeout(() => {
      timer = null;
      attempts += 1;
      try { onRetry(); } catch {}
    }, 250);
    return true;
  }
  function queue() {
    if (queued) return;
    queued = true;
    const run = () => { queued = false; if (env.isActive()) onRetry(); };
    if (isFn(queueMicrotask)) queueMicrotask(run);
    else run();
  }
  return { clear, arm, queue, hasPending: () => Boolean(timer), attempts: () => attempts };
}

function hideErrorEl(el) {
  const st = el?.style;
  if (!st?.setProperty) return;
  const alreadyHidden = isFn(st.getPropertyValue)
    ? st.getPropertyValue('display') === 'none' &&
      st.getPropertyValue('visibility') === 'hidden' &&
      st.getPropertyValue('pointer-events') === 'none'
    : st.display === 'none' && st.visibility === 'hidden' && st.pointerEvents === 'none';
  if (alreadyHidden) return;
  st.setProperty('display', 'none', 'important');
  st.setProperty('visibility', 'hidden', 'important');
  st.setProperty('pointer-events', 'none', 'important');
}

function showErrorEl(el) {
  const st = el?.style;
  if (!st?.removeProperty) return;
  st.removeProperty('display');
  st.removeProperty('visibility');
  st.removeProperty('pointer-events');
}

export function isLiveVideoPlaying(player) {
  const liveVideo = player?.querySelector?.('video') || null;
  return Boolean(liveVideo && !liveVideo.paused && !liveVideo.ended && liveVideo.readyState >= 2);
}

export function keepErrorScreenHiddenInDom(doc, win, toggleErrorScreenVisibility, captchaSel) {
  if (!doc) return;
  try {
    const flexyUnavailable = Boolean(doc.querySelector?.('ytd-watch-flexy[player-unavailable]'));
    const domErr = inspectRecoverableErrorScreenDom(doc, win, { flexyUnavailable, captchaSel });
    if (domErr.genuineBlocked) { toggleErrorScreenVisibility(false); return; }
    if (toggleErrorScreenVisibility.isHidden() || domErr.matched || flexyUnavailable) toggleErrorScreenVisibility(true);
  } catch {}
}

export function createErrorScreenToggler(doc) {
  let errorScreenHidden = false;
  function toggleErrorScreenVisibility(hide) {
    if (!doc || (!hide && !errorScreenHidden)) return;
    try {
      const errScreen = findErrorScreenEl(doc);
      const miniErr = doc.querySelector?.(PS_MINI_ERROR_SEL);
      const ytpErr = doc.querySelector?.(PS_PLAYER_YTP_ERROR_SEL);
      if (hide) {
        errorScreenHidden = true;
        hideErrorEl(errScreen);
        hideErrorEl(miniErr);
        hideErrorEl(ytpErr);
        doc.querySelector?.('ytd-watch-flexy[player-unavailable]')?.removeAttribute?.('player-unavailable');
        for (const id of ['ytd-player', 'player-container-outer']) {
          const container = doc.getElementById?.(id) || doc.querySelector?.(`#${id}`);
          if (container && (container.hasAttribute?.('hidden') || container.hidden === true)) {
            container.removeAttribute?.('hidden');
            if (container.hidden === true) container.hidden = false;
          }
        }
      } else {
        errorScreenHidden = false;
        showErrorEl(errScreen);
        showErrorEl(miniErr);
        showErrorEl(ytpErr);
      }
    } catch {}
  }
  toggleErrorScreenVisibility.isHidden = () => errorScreenHidden;
  return toggleErrorScreenVisibility;
}
