// Player error-screen (playability error) DOM helpers: selectors, visibility, retry & recovery detection.
// Kept in its own module so dom-recovery.js stays within the repo's 900-line modularity budget.

import { clearTimer, getYtcfgValue, isFn, isStr } from '../dom-helpers.js';
import { SHIELD_GENUINE_ERROR_LINK, SHIELD_MODES, SHIELD_RELOAD_COOLDOWN_MS, SHIELD_SUPPORT_HELP_RE, SHIELD_UBO_UA_TAG_RE, isPreservedPlayerResponse, isRecoverablePlayabilityError, stripUboUaTag } from './payload.js';

export const PS_ERROR_SCREEN_SEL = 'yt-playability-error-supported-renderers#error-screen';
const PS_WATCH_ERROR_SCREEN_SEL = 'ytd-watch-flexy yt-playability-error-supported-renderers#error-screen, ytd-watch-grid yt-playability-error-supported-renderers#error-screen, ytd-watch-flexy #error-screen, ytd-watch-grid #error-screen';
export const PS_PLAYER_YTP_ERROR_SEL = '#movie_player .ytp-error';
export const PS_CAPTCHA_GUARD_SEL = 'player-captcha-view-model, [class*="captcha" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i]';
export const PS_SHIELD_RECOVERING_ATTR = 'data-ytho-shield-recovering';
const PS_MINI_ERROR_SEL = 'yt-playability-error-supported-renderers.ytdMiniplayerPlayerContainerPlayabilityError';
const PS_EMBEDDED_NUMERIC_ERR_RE = /(?:^|\D)(\d{6,12})(?:\D|$)/g;

export function findErrorScreenEl(doc) {
  const watchEl = doc?.querySelector?.(PS_WATCH_ERROR_SCREEN_SEL) || null;
  if (watchEl) return watchEl;
  const fallback = doc?.querySelector?.(PS_ERROR_SCREEN_SEL) || doc?.getElementById?.('error-screen') || doc?.querySelector?.('#error-screen') || null;
  return fallback?.closest?.('ytd-shorts') ? null : fallback;
}

export function setShieldRecoveringAttr(doc, active) {
  try {
    const el = doc?.documentElement;
    if (!el?.setAttribute || !el?.removeAttribute) return;
    if (active) {
      if (el.getAttribute?.(PS_SHIELD_RECOVERING_ATTR) === '1') return;
      el.setAttribute(PS_SHIELD_RECOVERING_ATTR, '1');
    } else {
      if (el.getAttribute?.(PS_SHIELD_RECOVERING_ATTR) !== '1') return;
      el.removeAttribute(PS_SHIELD_RECOVERING_ATTR);
    }
  } catch {}
}

export function psScrubStaleUboUaTag(win, isActive) {
  try {
    if (typeof isActive === 'function' ? !isActive() : isActive === false) return;
    const client = getYtcfgValue(win, 'INNERTUBE_CONTEXT')?.client;
    if (isStr(client?.userAgent) && SHIELD_UBO_UA_TAG_RE.test(client.userAgent)) client.userAgent = stripUboUaTag(client.userAgent);
  } catch {}
}

export function isElDomHidden(el) {
  if (!el) return true;
  if (el.isConnected === false) return true;
  if (el.hidden === true) return true;
  const attr = el.getAttribute?.('hidden');
  if (attr !== null && attr !== undefined) return true;
  return false;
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
  const rawText = isStr(el.textContent) ? el.textContent : (isStr(el.innerText) ? el.innerText : '');
  const hasCode = hasNumericErrorCodeText(rawText);
  if (hrefs.some((h) => h === '/' || h === 'https://www.youtube.com/') && !hasCode) {
    return { matched: false, genuineBlocked: false };
  }
  if (!hasCode) return { matched: false, genuineBlocked: false };
  const hasControl = !requireActionControl || Boolean(el.querySelector?.('button, a[href], yt-button-view-model'));
  return { matched: hasControl, genuineBlocked: false };
}

export function inspectRecoverableErrorScreenDom(doc, win, { flexyUnavailable = false, captchaSel = PS_CAPTCHA_GUARD_SEL, shieldHidden = false } = {}) {
  if (!doc) return { matched: false, genuineBlocked: false, errScreen: null };
  const errScreen = findErrorScreenEl(doc);
  const maskActive = shieldHidden || doc?.documentElement?.getAttribute?.(PS_SHIELD_RECOVERING_ATTR) === '1';
  if (errScreen) {
    if (captchaSel && errScreen.querySelector?.(captchaSel)) return { matched: false, genuineBlocked: true, errScreen };
    if (doc.querySelector?.(`${PS_ERROR_SCREEN_SEL} a[href*="${SHIELD_GENUINE_ERROR_LINK}"]`)) {
      return { matched: false, genuineBlocked: true, errScreen };
    }
    const res = checkRecoverableErrorNode(errScreen, captchaSel, true);
    if (res.genuineBlocked) return { ...res, errScreen };
    if (res.matched && (flexyUnavailable || (maskActive && !isElDomHidden(errScreen)) || isErrorElVisiblyRendered(errScreen, win))) {
      return { ...res, errScreen };
    }
  }
  const ytpErr = doc.querySelector?.(PS_PLAYER_YTP_ERROR_SEL) || null;
  if (ytpErr) {
    if (captchaSel && ytpErr.querySelector?.(captchaSel)) return { matched: false, genuineBlocked: true, errScreen: ytpErr };
    const res = checkRecoverableErrorNode(ytpErr, captchaSel, false);
    if (res.genuineBlocked) return { ...res, errScreen: ytpErr };
    if (res.matched && (flexyUnavailable || (maskActive && !isElDomHidden(ytpErr)) || isErrorElVisiblyRendered(ytpErr, win))) {
      return { ...res, errScreen: ytpErr };
    }
  }
  return { matched: false, genuineBlocked: false, errScreen };
}

export function createErrorRetryController(natives, env, onRetry, { delayMs = 250, maxAttempts = 24, onExhausted = null } = {}) {
  let timer = null;
  let attempts = 0;
  let queued = false;
  let exhaustedNotified = false;
  function clear() {
    timer = clearTimer(natives, timer);
    attempts = 0;
    exhaustedNotified = false;
  }
  function arm() {
    if (timer !== null || !isFn(natives?.setTimeout) || !env.isActive() || !env.href?.()?.watch) return false;
    if (attempts >= maxAttempts) {
      if (!exhaustedNotified && isFn(onExhausted)) {
        exhaustedNotified = true;
        try { onExhausted(); } catch {}
      }
      return false;
    }
    timer = natives.setTimeout(() => {
      timer = null;
      attempts += 1;
      try { onRetry(); } catch {}
    }, delayMs);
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

export function keepErrorScreenHiddenInDom(doc, win, toggleErrorScreenVisibility, captchaSel, isWatch = true) {
  if (!doc) return;
  try {
    const flexyUnavailable = Boolean(doc.querySelector?.('ytd-watch-flexy[player-unavailable]') || doc.querySelector?.('ytd-watch-grid[player-unavailable]'));
    const domErr = inspectRecoverableErrorScreenDom(doc, win, { flexyUnavailable, captchaSel });
    if (isWatch && domErr.genuineBlocked) { toggleErrorScreenVisibility(false); return; }
    if (toggleErrorScreenVisibility.isHidden() || domErr.matched || flexyUnavailable) toggleErrorScreenVisibility(true, { watch: isWatch });
  } catch {}
}

export function createErrorScreenToggler(doc) {
  let errorScreenHidden = Boolean(doc?.documentElement?.getAttribute?.(PS_SHIELD_RECOVERING_ATTR) === '1');
  function toggleErrorScreenVisibility(hide, opts) {
    if (!doc) return;
    if (!hide && !errorScreenHidden && doc?.documentElement?.getAttribute?.(PS_SHIELD_RECOVERING_ATTR) !== '1') return;
    try {
      const errScreen = findErrorScreenEl(doc);
      const miniErr = doc.querySelector?.(PS_MINI_ERROR_SEL);
      const ytpErr = doc.querySelector?.(PS_PLAYER_YTP_ERROR_SEL);
      if (hide) {
        errorScreenHidden = true;
        setShieldRecoveringAttr(doc, true);
        hideErrorEl(errScreen);
        hideErrorEl(miniErr);
        hideErrorEl(ytpErr);
        if (opts?.watch !== false) {
          (doc.querySelector?.('ytd-watch-flexy[player-unavailable]') || doc.querySelector?.('ytd-watch-grid[player-unavailable]'))?.removeAttribute?.('player-unavailable');
          for (const id of ['ytd-player', 'player-container-outer']) {
            const container = doc.getElementById?.(id) || doc.querySelector?.(`#${id}`);
            if (container && (container.hasAttribute?.('hidden') || container.hidden === true)) {
              container.removeAttribute?.('hidden');
              if (container.hidden === true) container.hidden = false;
            }
          }
        }
      } else {
        errorScreenHidden = false;
        setShieldRecoveringAttr(doc, false);
        showErrorEl(errScreen);
        showErrorEl(miniErr);
        showErrorEl(ytpErr);
      }
    } catch {}
  }
  toggleErrorScreenVisibility.isHidden = () => errorScreenHidden;
  return toggleErrorScreenVisibility;
}

export function createBootErrorGuard(ctx, env) {
  const { win, doc, stats, natives } = ctx || {};
  const toggleErrorScreenVisibility = createErrorScreenToggler(doc);
  const errRetry = createErrorRetryController(natives, env, () => checkBootErrorState(), {
    delayMs: 80,
    maxAttempts: 60,
    onExhausted: () => {
      if (!isLiveVideoPlaying(doc?.getElementById?.('movie_player'))) {
        env.clearPendingError?.();
        toggleErrorScreenVisibility(false);
      }
    },
  });
  let disposed = false;

  let spineObs = null;
  let spineTarget = null;
  const finderObservers = new Map();
  let flexyAttrObs = null;
  let errScreenObs = null;
  let moviePlayerObs = null;
  let ytpErrorObs = null;
  let observedFlexy = null;
  let observedErrScreen = null;
  let observedMoviePlayer = null;
  let observedYtpError = null;
  let bootScanQueued = false;
  const PLAYER_CHAIN_IDS = ['ytd-player', 'player-container', 'player-container-inner', 'player-container-outer', 'player', 'primary-inner', 'primary', 'columns'];
  function getById(id) { return doc?.getElementById?.(id) || doc?.querySelector?.('#' + id) || null; }
  function queueBootScan() {
    if (bootScanQueued || disposed || !env.isActive?.()) return;
    bootScanQueued = true;
    const run = () => {
      bootScanQueued = false;
      if (disposed || !env.isActive?.()) return;
      attachSpineAndFinders();
      checkBootErrorState();
    };
    const microtask = win?.queueMicrotask || globalThis.queueMicrotask;
    if (isFn(microtask)) microtask(run);
    else Promise.resolve().then(run);
  }
  function disconnectAllSpineAndFinders() {
    try { spineObs?.disconnect?.(); } catch {}
    spineObs = null;
    spineTarget = null;
    for (const o of finderObservers.values()) { try { o?.disconnect?.(); } catch {} }
    finderObservers.clear();
  }

  function disconnectAll() {
    disconnectAllSpineAndFinders();
    for (const o of [flexyAttrObs, errScreenObs, moviePlayerObs, ytpErrorObs]) { try { o?.disconnect?.(); } catch {} }
    flexyAttrObs = errScreenObs = moviePlayerObs = ytpErrorObs = null;
    observedFlexy = observedErrScreen = observedMoviePlayer = observedYtpError = null;
  }

  function attachSpecificObservers() {
    if (disposed || !doc || !win?.MutationObserver) return;
    const flexy = observedFlexy?.isConnected ? observedFlexy : doc.querySelector?.('ytd-watch-flexy') || null;
    if (flexy && flexy !== observedFlexy) {
      try { spineObs?.disconnect?.(); } catch {}
      spineObs = null;
      spineTarget = null;
      flexyAttrObs?.disconnect?.();
      flexyAttrObs = new win.MutationObserver(() => {
        if (disposed || !env.isActive?.()) return;
        if (!observedErrScreen?.isConnected || !observedMoviePlayer?.isConnected) attachSpecificObservers();
        if (flexy.hasAttribute?.('player-unavailable')) checkBootErrorState();
      });
      try { flexyAttrObs.observe(flexy, { attributes: true, attributeFilter: ['player-unavailable'] }); } catch {}
      observedFlexy = flexy;
      if (flexy.hasAttribute?.('player-unavailable')) checkBootErrorState();
    }
    const errScreen = observedErrScreen?.isConnected ? observedErrScreen : findErrorScreenEl(doc);
    if (errScreen && errScreen !== observedErrScreen) {
      errScreenObs?.disconnect?.();
      errScreenObs = new win.MutationObserver(() => {
        if (disposed || !env.isActive?.()) return;
        const isWatch = Boolean(env.href?.()?.watch);
        if (toggleErrorScreenVisibility.isHidden() && (!isWatch || isLiveVideoPlaying(doc?.getElementById?.('movie_player')))) { keepErrorScreenHiddenInDom(doc, win, toggleErrorScreenVisibility, PS_CAPTCHA_GUARD_SEL, isWatch); return; }
        errRetry.queue();
      });
      try { errScreenObs.observe(errScreen, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style'] }); } catch {}
      observedErrScreen = errScreen;
    }
    const moviePlayer = observedMoviePlayer?.isConnected ? observedMoviePlayer : (doc?.getElementById?.('movie_player') || doc?.querySelector?.('#movie_player') || null);
    if (moviePlayer && moviePlayer !== observedMoviePlayer) {
      moviePlayerObs?.disconnect?.();
      moviePlayerObs = new win.MutationObserver(() => {
        if (disposed || !env.isActive?.()) return;
        const ytpErr = moviePlayer.querySelector?.('.ytp-error') || doc?.querySelector?.(PS_PLAYER_YTP_ERROR_SEL) || null;
        if (!ytpErr && !env.hasPendingError?.() && !toggleErrorScreenVisibility.isHidden()) return;
        if (ytpErr && ytpErr !== observedYtpError) attachSpecificObservers();
        const isWatch = Boolean(env.href?.()?.watch);
        if (toggleErrorScreenVisibility.isHidden() && (!isWatch || isLiveVideoPlaying(moviePlayer))) { keepErrorScreenHiddenInDom(doc, win, toggleErrorScreenVisibility, PS_CAPTCHA_GUARD_SEL, isWatch); return; }
        errRetry.queue();
      });
      try { moviePlayerObs.observe(moviePlayer, { childList: true }); } catch {}
      observedMoviePlayer = moviePlayer;
    }
    const ytpErr = observedYtpError?.isConnected ? observedYtpError : (doc?.querySelector?.(PS_PLAYER_YTP_ERROR_SEL) || observedMoviePlayer?.querySelector?.('.ytp-error') || null);
    if (ytpErr && ytpErr !== observedYtpError) {
      ytpErrorObs?.disconnect?.();
      ytpErrorObs = new win.MutationObserver(() => {
        if (disposed || !env.isActive?.()) return;
        const isWatch = Boolean(env.href?.()?.watch);
        if (toggleErrorScreenVisibility.isHidden() && (!isWatch || isLiveVideoPlaying(doc?.getElementById?.('movie_player')))) { keepErrorScreenHiddenInDom(doc, win, toggleErrorScreenVisibility, PS_CAPTCHA_GUARD_SEL, isWatch); return; }
        errRetry.queue();
      });
      try { ytpErrorObs.observe(ytpErr, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style'] }); } catch {}
      observedYtpError = ytpErr;
    }
    if (observedFlexy?.isConnected !== false && observedFlexy && observedErrScreen?.isConnected !== false && observedErrScreen && observedMoviePlayer?.isConnected !== false && observedMoviePlayer) {
      disconnectAllSpineAndFinders();
    }
  }

  function attachSpineAndFinders() {
    if (disposed || !doc || !win?.MutationObserver) return;
    attachSpecificObservers();
    if ((observedFlexy && observedErrScreen && observedMoviePlayer) || (observedMoviePlayer && isLiveVideoPlaying(observedMoviePlayer))) {
      disconnectAllSpineAndFinders();
      return;
    }
    if (observedFlexy) {
      const desiredRoots = new Set();
      let deepestNode = null;
      let deepestIdx = -1;
      for (let i = 0; i < PLAYER_CHAIN_IDS.length; i++) {
        const el = getById(PLAYER_CHAIN_IDS[i]);
        if (el) { deepestNode = el; deepestIdx = i; break; }
      }
      if (deepestNode) {
        desiredRoots.add(deepestNode);
        if (!observedErrScreen && deepestIdx < 2) {
          const extra = getById('player-container-inner') || getById('player');
          if (extra) desiredRoots.add(extra);
        }
      } else {
        desiredRoots.add(observedFlexy);
      }
      const fbc = getById('full-bleed-container');
      if (fbc) desiredRoots.add(fbc);
      for (const [node, obs] of [...finderObservers]) {
        if (node?.isConnected === false || !desiredRoots.has(node)) {
          try { obs?.disconnect?.(); } catch {}
          finderObservers.delete(node);
        }
      }
      for (const root of desiredRoots) {
        if (finderObservers.has(root)) continue;
        const obs = new win.MutationObserver(queueBootScan);
        try { obs.observe(root, { childList: true }); finderObservers.set(root, obs); } catch {}
      }
      return;
    }
    // Single deepest spine hop: doc -> html -> body -> ytd-app -> #page-manager -> ytd-watch-flexy
    const pageManager = doc.getElementById?.('page-manager') || doc.querySelector?.('#page-manager, ytd-page-manager') || null;
    const app = pageManager ? null : doc.querySelector?.('ytd-app') || null;
    const nextTarget = pageManager || app || doc.body || doc.documentElement || doc;
    if (nextTarget && nextTarget !== spineTarget) {
      try { spineObs?.disconnect?.(); } catch {}
      const obs = new win.MutationObserver(queueBootScan);
      try { obs.observe(nextTarget, { childList: true }); spineObs = obs; spineTarget = nextTarget; } catch {}
    }
  }

  function checkBootErrorState() {
    if (disposed || !doc || !env.isActive?.() || !env.href?.()?.watch) return;
    try {
      const flexyUnavailable = Boolean(doc.querySelector?.('ytd-watch-flexy[player-unavailable]') || doc.querySelector?.('ytd-watch-grid[player-unavailable]'));
      const domErr = inspectRecoverableErrorScreenDom(doc, win, { flexyUnavailable, captchaSel: PS_CAPTCHA_GUARD_SEL, shieldHidden: toggleErrorScreenVisibility.isHidden() });
      if (domErr.genuineBlocked) {
        errRetry.clear();
        env.clearPendingError?.();
        toggleErrorScreenVisibility(false);
        return;
      }
      const info = env.watch?.() || {};
      const player = info.player || doc?.getElementById?.('movie_player') || null;
      const pr = player?.getPlayerResponse?.() || null;
      const initPr = win?.ytInitialPlayerResponse || null;
      if (isPreservedPlayerResponse(pr) || (!pr && isPreservedPlayerResponse(initPr))) {
        errRetry.clear();
        env.clearPendingError?.();
        env.exhaust?.(pr?.videoDetails?.videoId || initPr?.videoDetails?.videoId || info.videoId);
        env.setVis?.(false);
        toggleErrorScreenVisibility(false);
        return;
      }
      if (player && isLiveVideoPlaying(player)) {
        disconnectAllSpineAndFinders();
        if (toggleErrorScreenVisibility.isHidden() || domErr.matched || flexyUnavailable) {
          errRetry.clear();
          env.markMasked?.();
          toggleErrorScreenVisibility(true);
        }
        return;
      }
      const playerErrEl = Boolean(doc?.querySelector?.('#movie_player > .ytp-error'));
      let errCode = null;
      try { errCode = player?.getVideoData?.()?.errorCode; } catch {}
      const status = pr?.playabilityStatus?.status;
      const confirmed = status === 'UNPLAYABLE' || isRecoverablePlayabilityError(pr) || (!pr && isRecoverablePlayabilityError(initPr)) || domErr.matched || ((flexyUnavailable || playerErrEl) && errCode != null) || Boolean(env.hasPendingError?.());
      if (!confirmed) {
        if (flexyUnavailable) errRetry.arm();
        return;
      }
      env.markMasked?.();
      toggleErrorScreenVisibility(true);
      if (!player || !isFn(player.loadVideoById)) {
        errRetry.arm();
        return;
      }
      const vid = pr?.videoDetails?.videoId || initPr?.videoDetails?.videoId || info.videoId;
      if (!vid) {
        errRetry.arm();
        return;
      }
      const st = env.vidState?.(vid);
      if (st) {
        if (st.exhausted) { toggleErrorScreenVisibility(false); return; }
        const now = Date.now();
        if (now - (st.lastReloadTs || 0) < SHIELD_RELOAD_COOLDOWN_MS) { errRetry.arm(); return; }
        const isNoneMode = SHIELD_MODES[st.idx] === 'none';
        const shouldAdvance = (st.patchedOnce && st.idx === st.lastPatchedIdx) || (!st.patchedOnce && st.retries > 0);
        const effectiveAdvance = shouldAdvance || (isNoneMode && st.lastReloadIdx === st.idx);
        if (effectiveAdvance && st.idx < SHIELD_MODES.length - 1) {
          st.idx += 1;
        } else if (effectiveAdvance || (st.retries || 0) >= SHIELD_MODES.length) {
          st.exhausted = true;
          env.setVis?.(false);
          toggleErrorScreenVisibility(false);
          return;
        }
        st.retries = (st.retries || 0) + 1;
        st.lastReloadTs = now;
        st.lastReloadIdx = st.idx;
        if (SHIELD_MODES[st.idx] === 'none') env.setVis?.(false);
        else psScrubStaleUboUaTag(win, env.isActive);
      } else {
        psScrubStaleUboUaTag(win, env.isActive);
      }
      ctx.onShieldReloadVideo?.(vid);
      player.loadVideoById(vid, info.startSeconds || 0);
      if (stats) stats.playerShieldRecoveries += 1;
      ctx.recordDiagEvent?.('player-shield', 'recovery', `reason=error mode=${SHIELD_MODES[st?.idx ?? 0]} retry=${st?.retries ?? 1}`);
      env.clearPendingError?.();
      errRetry.clear();
    } catch {}
  }

  function attachWatchNodes() {
    if (disposed) return;
    attachSpineAndFinders();
    checkBootErrorState();
  }

  const maskErr = () => {
    if (!env.isActive?.()) return;
    toggleErrorScreenVisibility(true);
    attachWatchNodes();
  };

  const dispose = () => {
    disposed = true;
    errRetry.clear();
    disconnectAll();
  };

  return {
    scrubUa: () => psScrubStaleUboUaTag(win, env.isActive),
    reload: () => false,
    maskErr,
    showErr: () => toggleErrorScreenVisibility(false),
    keepErrHidden: () => { if (env.isActive?.()) keepErrorScreenHiddenInDom(doc, win, toggleErrorScreenVisibility, PS_CAPTCHA_GUARD_SEL, Boolean(env.href?.()?.watch)); },
    verifyResume: () => false,
    clearResume: () => {},
    attachObs: attachWatchNodes,
    detachObs: () => { errRetry.clear(); disconnectAll(); toggleErrorScreenVisibility(false); },
    dispose,
    checkErr: checkBootErrorState,
    armErrRetry: errRetry.arm,
    clearErrRetry: errRetry.clear,
    scanSnack: () => {},
  };
}