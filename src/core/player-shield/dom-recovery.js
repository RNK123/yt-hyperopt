import { isFn, isStr } from '../dom-helpers.js';
import { PS_CAPTCHA_GUARD_SEL, PS_PLAYER_YTP_ERROR_SEL, createErrorRetryController, createErrorScreenToggler, findErrorScreenEl, inspectRecoverableErrorScreenDom, isLiveVideoPlaying, keepErrorScreenHiddenInDom, psScrubStaleUboUaTag, psPerformShieldReload, psReadCurrentTime } from './error-screen.js';
import { SHIELD_MODES, SHIELD_POST_PATCH_EARLY_STALL_MS, SHIELD_POST_PATCH_SEEK_STALL_MS, SHIELD_RELOAD_COOLDOWN_MS, SHIELD_SEEK_STALL_MS, SHIELD_STALL_PATCHED_MS, SHIELD_STALL_UNPATCHED_MS, isInterruptionSnackbarText, isPreservedPlayerResponse, isRecoverablePlayabilityError } from './payload.js';
const PS_TOAST_RE = /snackbar|toast|notification/i;
const PS_TOAST_TITLE_SEL =
  '.snackbarViewModelTitle, .ytSnackbarViewModelTitle, .ytSnackbarViewModelText, snackbar-container .yt-core-attributed-string, yt-snackbar-container .yt-core-attributed-string, yt-snackbar-view-model .yt-core-attributed-string, snackbar-view-model .yt-core-attributed-string, yt-formatted-string#text.yt-notification-action-renderer, yt-notification-action-renderer #text, tp-yt-paper-toast #label, tp-yt-paper-toast #text';
const PS_TOAST_HOST_SEL =
  'snackbar-container, yt-snackbar-container, yt-snackbar-view-model, snackbar-view-model, tp-yt-paper-toast, yt-notification-action-renderer, #toast';
const PS_TOAST_SUBTREE_SEL = `${PS_TOAST_HOST_SEL}, ${PS_TOAST_TITLE_SEL}`;
const PS_TOAST_CONTAINER_SEL = '.ytSnackbarContainerOpened, snackbar-view-model, yt-snackbar-view-model, tp-yt-paper-toast, #toast';
const PS_TOAST_CONTAINER_FALLBACKS = [
  '.ytSnackbarContainerOpened',
  'snackbar-view-model',
  'yt-snackbar-view-model',
  'tp-yt-paper-toast',
  '#toast',
  'yt-notification-action-renderer',
];
const PS_RESUME_VERIFY_TTL_MS = 20000;
const PS_ENFORCEMENT_SEL = 'ytd-enforcement-message-view-model';
const PS_DIALOG_SEL = 'tp-yt-paper-dialog';
const PS_BACKDROP_SEL = 'tp-yt-iron-overlay-backdrop';
const PS_ENFORCEMENT_DISMISS_SEL =
  '#dismiss-button button, button[aria-label*="Close" i], button[aria-label*="Fermer" i], button[aria-label*="Dismiss" i], yt-button-view-model#dismiss-button button';
const PS_ENFORCEMENT_RESUME_WINDOW_MS = 2500;
import { isBufferHealthEmpty, hasHealthyForwardBuffer, isPlayerBufferingEmpty, isPlayerStalledAtStart, isVideoActivelyPaused, isPlayerEarlyStartStall } from './stall-watchdog.js';
export * from './stall-watchdog.js';
export function createShieldDomRecovery(ctx, env) {
  const { win, doc, stats, natives } = ctx;
  const toggleErrorScreenVisibility = createErrorScreenToggler(doc);
  let snackbarObserver = null;
  let observedSnackbarHost = null;
  let popupObserver = null;
  let observedPopupHost = null;
  const popupToastObservers = new Map();
  const dialogObservers = new Map();
  const lazyHostObservers = new Map();
  const trackedVideos = typeof WeakSet === 'function' ? new WeakSet() : null;
  let lastVideoPauseAt = 0;
  let sawVideoPlaying = false;
  let flexyObserver = null;
  let observedFlexy = null;
  let errorScreenObserver = null;
  let observedErrorScreen = null;
  let moviePlayerObserver = null;
  let observedMoviePlayer = null;
  let ytpErrorObserver = null;
  let observedYtpError = null;
  let hiddenToastCount = 0;
  let pendingResume = null;
  const errRetry = createErrorRetryController(natives, env, () => checkPlayerErrorState(), {
    onExhausted: () => {
      if (!isLiveVideoPlaying(doc?.getElementById?.('movie_player'))) {
        toggleErrorScreenVisibility(false);
      }
    },
  });
  function clearPendingResume() { pendingResume = null; }
  function verifyPendingResume(video) {
    if (!pendingResume || !env.isActive()) return false;
    const pr = pendingResume;
    if (Date.now() - pr.armedAt > PS_RESUME_VERIFY_TTL_MS) {
      pendingResume = null;
      return false;
    }
    const { player, videoId } = env.watch();
    if (!videoId || videoId !== pr.videoId) {
      pendingResume = null;
      return false;
    }
    const cur = psReadCurrentTime(player, video);
    if (cur >= pr.time - 2) {
      pendingResume = null;
      const st = env.vidState(videoId);
      if (st) st.resumeAt = 0;
      return false;
    }
    if (pr.attempts < 2 && cur <= 2) {
      pr.attempts += 1;
      try {
        if (isFn(player?.seekTo)) { player.seekTo(pr.time, true); return true; }
        if (video && typeof video.currentTime === 'number') { video.currentTime = pr.time; return true; }
      } catch {}
    }
    if (pr.attempts >= 2) pendingResume = null;
    return false;
  }
  function triggerPlayerReload(videoId, advance, reason) {
    if (!env.isActive()) return false;
    const info = env.watch();
    const targetId = videoId || info.videoId;
    if (!targetId) return false;
    const player = info.player;
    if (!player || !isFn(player.loadVideoById)) return false;
    const st = env.vidState(targetId);
    if (!st) return false;
    if (env.isSpaNavInFlight?.()) {
      if (reason === 'error') {
        env.markMasked?.();
        toggleErrorScreenVisibility(true);
      }
      env.deferNavReload?.();
      return false;
    }
    const res = psPerformShieldReload({
      ctx, win, doc, stats, natives, env, player, targetId, st,
      startSeconds: info.startSeconds || 0,
      advance,
      reason,
      stalledAtStart: reason === 'error' && isPlayerStalledAtStart(player),
      onMasked: () => { env.markMasked?.(); toggleErrorScreenVisibility(true); },
      onExhausted: () => toggleErrorScreenVisibility(false),
      onBeforeReload: () => env.clearStall(),
      onPendingResume: (prState) => { pendingResume = prState; },
    });
    return res.ok;
  }
  const keepErrorScreenHidden = () => { if (env.isActive()) keepErrorScreenHiddenInDom(doc, win, toggleErrorScreenVisibility, PS_CAPTCHA_GUARD_SEL, Boolean(env.href?.()?.watch)); };
  function checkPlayerErrorState() {
    if (!env.isActive() || !env.href?.()?.watch) return;
    try {
      const flexyUnavailable = Boolean(doc?.querySelector?.('ytd-watch-flexy[player-unavailable]') || doc?.querySelector?.('ytd-watch-grid[player-unavailable]'));
      const domErr = inspectRecoverableErrorScreenDom(doc, win, { flexyUnavailable, captchaSel: PS_CAPTCHA_GUARD_SEL, shieldHidden: toggleErrorScreenVisibility.isHidden() });
      if (domErr.genuineBlocked) {
        errRetry.clear();
        toggleErrorScreenVisibility(false);
        return;
      }
      const player = doc?.getElementById?.('movie_player');
      if (!player || !isFn(player.loadVideoById)) {
        if (domErr.matched) { env.markMasked?.(); toggleErrorScreenVisibility(true); }
        if (domErr.matched || flexyUnavailable) errRetry.arm();
        return;
      }
      const pr = player.getPlayerResponse?.();
      const status = pr?.playabilityStatus?.status;
      if (isPreservedPlayerResponse(pr)) {
        errRetry.clear();
        env.exhaust(pr?.videoDetails?.videoId || env.watch().videoId);
        env.setVis(false);
        toggleErrorScreenVisibility(false);
        return;
      }
      if (status === 'ERROR' && !isRecoverablePlayabilityError(pr) && !domErr.matched) {
        errRetry.clear();
        env.exhaust(pr?.videoDetails?.videoId || env.watch().videoId);
        env.setVis(false);
        toggleErrorScreenVisibility(false);
        return;
      }
      const videoPlaying = isLiveVideoPlaying(player);
      if (videoPlaying) {
        if (toggleErrorScreenVisibility.isHidden() || domErr.matched || flexyUnavailable) { errRetry.clear(); env.markMasked?.(); toggleErrorScreenVisibility(true); }
        return;
      }
      const playerErrEl = Boolean(doc?.querySelector?.('#movie_player > .ytp-error'));
      const errCode = player.getVideoData?.()?.errorCode;
      const recoverablePr = isRecoverablePlayabilityError(pr);
      const recoverableDom = domErr.matched;
      if (status === 'UNPLAYABLE' || recoverablePr || recoverableDom || ((flexyUnavailable || playerErrEl) && errCode != null)) {
        const vid = pr?.videoDetails?.videoId || env.watch().videoId;
        if (!vid) return;
        const st = env.vidState(vid);
        if (!st) return;
        if (env.isSpaNavInFlight?.()) {
          env.markMasked?.();
          toggleErrorScreenVisibility(true);
          env.deferNavReload?.();
          errRetry.clear();
          return;
        }
        // Advance if current mode already sent a patched request OR a prior retry could not patch (YAHI/CHANNEL skip)
        const shouldAdvance = (st.patchedOnce && st.idx === st.lastPatchedIdx) || (!st.patchedOnce && st.retries > 0);
        if (triggerPlayerReload(vid, shouldAdvance, 'error')) errRetry.clear();
        else if (!st.exhausted) errRetry.arm();
      } else if (errRetry.attempts() > 0 && !videoPlaying && (flexyUnavailable || status === 'ERROR')) {
        errRetry.arm();
      }
    } catch {}
  }
  const hiddenToastEls = new Set();
  function findToastContainer(titleEl) {
    let hit = titleEl.closest?.(PS_TOAST_CONTAINER_SEL) || null;
    if (!hit && isFn(titleEl.closest)) {
      for (let i = 0; i < PS_TOAST_CONTAINER_FALLBACKS.length; i++) {
        hit = titleEl.closest(PS_TOAST_CONTAINER_FALLBACKS[i]);
        if (hit) break;
      }
    }
    if (!hit) return titleEl;
    if (hit.parentElement?.classList?.contains?.('ytSnackbarContainerOpened')) return hit.parentElement;
    return hit.closest?.('.ytSnackbarContainerOpened, tp-yt-paper-toast') || hit;
  }
  function unhideToastEl(el) {
    el?.style?.removeProperty?.('display');
    el?.removeAttribute?.('data-ytho-toast-hidden');
    hiddenToastEls.delete(el);
  }
  function trackVideoForEnforcement(video) {
    if (!video || !isFn(video.addEventListener) || !trackedVideos || trackedVideos.has(video)) return;
    trackedVideos.add(video);
    try {
      if (!video.paused && !video.ended) sawVideoPlaying = true;
      video.addEventListener('play', () => {
        sawVideoPlaying = true;
        lastVideoPauseAt = 0;
      }, { passive: true });
      video.addEventListener('pause', () => {
        if (sawVideoPlaying && !video.ended) lastVideoPauseAt = Date.now();
      }, { passive: true });
    } catch {}
  }
  function isDialogEl(n) {
    return Boolean(n && isStr(n.tagName) && n.tagName.toLowerCase() === PS_DIALOG_SEL);
  }
  function isEnforcementEl(n) {
    return Boolean(n && isStr(n.tagName) && n.tagName.toLowerCase() === PS_ENFORCEMENT_SEL);
  }
  function restoreHiddenEnforcementDialog(dialog) {
    if (dialog?.getAttribute?.('data-ytho-enforcement-hidden') !== '1') return;
    dialog.removeAttribute?.('data-ytho-enforcement-hidden');
    dialog.style?.removeProperty?.('display');
    dialog.removeAttribute?.('aria-hidden');
  }
  function isOtherDialogOpen(docRoot) {
    if (!isFn(docRoot?.querySelectorAll)) return false;
    const dialogs = docRoot.querySelectorAll(PS_DIALOG_SEL);
    for (let i = 0; i < dialogs.length; i++) {
      const d = dialogs[i];
      if (!d || d.getAttribute?.('data-ytho-enforcement-hidden') === '1') continue;
      if (d.hasAttribute?.('opened') && d.style?.display !== 'none') return true;
    }
    return false;
  }
  function clearOrphanedBackdrops() {
    if (!doc || !isFn(doc.querySelectorAll) || isOtherDialogOpen(doc)) return;
    const backdrops = doc.querySelectorAll(PS_BACKDROP_SEL);
    for (let i = 0; i < backdrops.length; i++) {
      const bd = backdrops[i];
      if (!bd) continue;
      bd.removeAttribute?.('opened');
      bd.setAttribute?.('aria-hidden', 'true');
      bd.style?.setProperty?.('display', 'none', 'important');
    }
  }
  function clearDialogObservers() {
    for (const obs of dialogObservers.values()) {
      try { obs?.disconnect?.(); } catch {}
    }
    dialogObservers.clear();
  }
  function ensureDialogObserved(dialog) {
    if (!dialog || !isFn(win.MutationObserver) || dialogObservers.has(dialog)) return;
    const obs = new win.MutationObserver(() => {
      if (!env.isActive()) return;
      scanEnforcementDialogs(dialog);
    });
    try {
      obs.observe(dialog, { attributes: true, attributeFilter: ['opened'], childList: true });
      dialogObservers.set(dialog, obs);
    } catch {}
  }
  function scanEnforcementDialogs(root) {
    if (!root || !env.isOn()) return false;
    let dismissedAny = false;
    try {
      const dialogs = [];
      if (isDialogEl(root)) dialogs.push(root);
      if (isFn(root.querySelectorAll)) {
        const found = root.querySelectorAll(PS_DIALOG_SEL);
        for (let i = 0; i < found.length; i++) dialogs.push(found[i]);
      }
      if (dialogs.length === 0) return false;
      for (let i = 0; i < dialogs.length; i++) {
        const dialog = dialogs[i];
        if (!dialog) continue;
        ensureDialogObserved(dialog);
        const enforcement = dialog.querySelector?.(PS_ENFORCEMENT_SEL) || null;
        if (!enforcement) {
          restoreHiddenEnforcementDialog(dialog);
          continue;
        }
        // Safety invariant: never dismiss dialogs containing CAPTCHA or anti-bot challenges
        if (dialog.querySelector?.(PS_CAPTCHA_GUARD_SEL)) continue;
        const alreadyHidden = dialog.getAttribute?.('data-ytho-enforcement-hidden') === '1' && !dialog.hasAttribute?.('opened');
        if (alreadyHidden) continue;
        const dismissBtn =
          enforcement.querySelector?.(PS_ENFORCEMENT_DISMISS_SEL) ||
          enforcement.querySelector?.('#dismiss-button') ||
          dialog.querySelector?.(PS_ENFORCEMENT_DISMISS_SEL) ||
          null;
        if (isFn(dismissBtn?.click)) {
          try { dismissBtn.click(); } catch {}
        }
        if (isFn(dialog.close)) {
          try { dialog.close(); } catch {}
        }
        dialog.removeAttribute?.('opened');
        dialog.setAttribute?.('aria-hidden', 'true');
        dialog.style?.setProperty?.('display', 'none', 'important');
        dialog.setAttribute?.('data-ytho-enforcement-hidden', '1');
        stats.playerShieldToastsHidden += 1;
        dismissedAny = true;
      }
      if (dismissedAny) {
        clearOrphanedBackdrops();
        const { player } = env.watch();
        const video = player?.querySelector?.('video') || doc?.querySelector?.('video') || null;
        if (
          video &&
          video.paused &&
          !video.ended &&
          sawVideoPlaying &&
          lastVideoPauseAt > 0 &&
          Date.now() - lastVideoPauseAt <= PS_ENFORCEMENT_RESUME_WINDOW_MS
        ) {
          lastVideoPauseAt = 0;
          try {
            if (isFn(video.play)) {
              const p = video.play();
              if (isFn(p?.catch)) p.catch(() => {});
            } else if (isFn(player?.playVideo)) {
              player.playVideo();
            }
          } catch {}
        }
      }
    } catch {}
    return dismissedAny;
  }
  function restoreHiddenSnackbars(root) {
    if (hiddenToastEls.size > 0) {
      const canCheckContains = root !== doc && isFn(root?.contains);
      for (const el of Array.from(hiddenToastEls)) {
        if (!el || el.isConnected === false || !canCheckContains || root.contains(el)) {
          unhideToastEl(el);
        }
      }
      if (root === doc) hiddenToastCount = 0;
      else hiddenToastCount = hiddenToastEls.size;
      return;
    }
    if (!isFn(root?.querySelectorAll)) return;
    try {
      const hidden = root.querySelectorAll('[data-ytho-toast-hidden="1"]');
      for (let i = 0; i < hidden.length; i++) unhideToastEl(hidden[i]);
    } catch {}
    // Keep the counter in sync: a stale non-zero count forces a full hidden-toast rescan on every scan.
    if (root === doc) hiddenToastCount = 0;
  }
  function scanSnackbars(root) {
    if (!root || !env.isOn()) return;
    try {
      const titles = isFn(root.querySelectorAll) ? root.querySelectorAll(PS_TOAST_TITLE_SEL) : [];
      const hadHiddenBefore = hiddenToastCount > 0 || hiddenToastEls.size > 0;
      if (titles.length === 0 && !hadHiddenBefore) return;
      const activeHiddenContainers = hadHiddenBefore ? new Set() : null;
      let matchedInterruption = false;
      for (let i = 0; i < titles.length; i++) {
        try {
          const titleEl = titles[i];
          const container = findToastContainer(titleEl);
          if (!isInterruptionSnackbarText(titleEl?.textContent || '')) {
            if (container?.getAttribute?.('data-ytho-toast-hidden') === '1' || hiddenToastEls.has(container)) {
              unhideToastEl(container);
            }
            continue;
          }
          matchedInterruption = true;
          if (container && activeHiddenContainers) activeHiddenContainers.add(container);
          if (container && container.style?.display !== 'none') {
            container.style?.setProperty?.('display', 'none', 'important');
            container.setAttribute?.('data-ytho-toast-hidden', '1');
            hiddenToastEls.add(container);
            stats.playerShieldToastsHidden += 1;
          }
        } catch {}
      }
      if (matchedInterruption) {
        // If player is actively stuck at 0.00s / 0x0, recover immediately
        const { player, videoId } = env.watch();
        if (videoId && isPlayerStalledAtStart(player)) {
          const st = env.vidState(videoId);
          triggerPlayerReload(videoId, st.patchedOnce && st.idx === st.lastPatchedIdx, 'snackbar');
        }
      }
      if (hadHiddenBefore && hiddenToastEls.size > 0) {
        const canCheckContains = root !== doc && isFn(root?.contains);
        for (const el of Array.from(hiddenToastEls)) {
          try {
            if (!el || el.isConnected === false || (!activeHiddenContainers.has(el) && (!canCheckContains || root.contains(el)))) {
              unhideToastEl(el);
            }
          } catch {
            hiddenToastEls.delete(el);
          }
        }
      }
    } catch {} finally {
      if (hiddenToastEls.size > 0) {
        for (const el of Array.from(hiddenToastEls)) {
          if (!el || el.isConnected === false) hiddenToastEls.delete(el);
        }
      }
      hiddenToastCount = hiddenToastEls.size;
    }
  }
  function isToastNode(n) {
    if (!n) return false;
    if (n.id === 'toast') return true;
    return Boolean((isStr(n.tagName) && PS_TOAST_RE.test(n.tagName)) || (isStr(n.className) && PS_TOAST_RE.test(n.className)));
  }
  function makeQueuedScan(host) {
    let queued = false;
    const run = () => {
      queued = false;
      if (env.isActive()) scanSnackbars(host);
    };
    return () => {
      if (queued) return;
      queued = true;
      if (isFn(queueMicrotask)) queueMicrotask(run);
      else run();
    };
  }
  function observeToastContainer(host, prevObs, setObs) {
    prevObs?.disconnect?.();
    const queueScan = makeQueuedScan(host);
    const obs = new win.MutationObserver(() => {
      if (!env.isActive()) return;
      queueScan();
    });
    obs.observe(host, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'opened', 'hidden', 'aria-hidden'],
    });
    setObs(obs);
    scanSnackbars(host);
  }
  function clearLazyHostObservers() {
    for (const obs of lazyHostObservers.values()) {
      try { obs?.disconnect?.(); } catch {}
    }
    lazyHostObservers.clear();
  }
  function watchLazyHostRoot(root) {
    if (!root || lazyHostObservers.has(root)) return;
    const obs = new win.MutationObserver((mutations) => {
      if (!env.isActive()) return;
      for (let i = 0; i < mutations.length; i++) {
        const added = mutations[i]?.addedNodes;
        if (!added || added.length === 0) continue;
        for (let j = 0; j < added.length; j++) {
          const n = added[j];
          if (!n || (typeof n.nodeType === 'number' && n.nodeType !== 1)) continue;
          const tag = isStr(n.tagName) ? n.tagName.toUpperCase() : '';
          if (tag === 'YTD-POPUP-CONTAINER' || tag === 'SNACKBAR-CONTAINER' || tag === 'YT-SNACKBAR-CONTAINER' || tag === 'YTD-WATCH-FLEXY' || tag === 'YT-PLAYABILITY-ERROR-SUPPORTED-RENDERERS' || n.id === 'error-screen') {
            attachScopedObservers();
            return;
          }
          if (isToastNode(n)) {
            ensurePopupToastObserved(n);
            return;
          }
          if (typeof n.childElementCount === 'number' && n.childElementCount === 0) continue;
          if (n.querySelector?.('ytd-popup-container, snackbar-container, yt-snackbar-container, ytd-watch-flexy, #error-screen')) {
            attachScopedObservers();
            return;
          }
        }
      }
    });
    obs.observe(root, { childList: true });
    lazyHostObservers.set(root, obs);
  }
  function clearPopupToastObservers() {
    for (const obs of popupToastObservers.values()) {
      try { obs?.disconnect?.(); } catch {}
    }
    popupToastObservers.clear();
  }
  function ensurePopupToastObserved(toastHost) {
    if (!toastHost || popupToastObservers.has(toastHost)) return;
    observeToastContainer(toastHost, null, (o) => popupToastObservers.set(toastHost, o));
  }
  function attachExistingPopupToastHosts(popupHost) {
    if (!isFn(popupHost?.querySelectorAll)) return;
    const hosts = popupHost.querySelectorAll(PS_TOAST_HOST_SEL);
    for (let i = 0; i < hosts.length; i++) ensurePopupToastObserved(hosts[i]);
  }
  function observePopupContainer(popupHost) {
    popupObserver?.disconnect?.();
    clearPopupToastObservers();
    const queuePopupScan = makeQueuedScan(popupHost);
    const obs = new win.MutationObserver((mutations) => {
      if (!env.isActive()) return;
      let relevant = !Array.isArray(mutations) || mutations.length === 0;
      let enforcementRelevant = relevant;
      if (!relevant) {
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          const removed = m?.removedNodes;
          if (removed && removed.length > 0 && popupToastObservers.size > 0) {
            for (let j = 0; j < removed.length; j++) {
              const r = removed[j];
              const directDialogObs = dialogObservers.get(r);
              if (directDialogObs) {
                directDialogObs.disconnect?.();
                dialogObservers.delete(r);
              }
              const directObs = popupToastObservers.get(r);
              if (directObs) {
                directObs.disconnect?.();
                popupToastObservers.delete(r);
                continue;
              }
              if (isFn(r?.contains)) {
                for (const [toastHost, childObs] of popupToastObservers) {
                  if (toastHost === r || toastHost.isConnected === false || r.contains(toastHost)) {
                    childObs.disconnect?.();
                    popupToastObservers.delete(toastHost);
                  }
                }
              }
            }
          }
          const added = m?.addedNodes;
          if (added && added.length > 0) {
            const isDirectHostInsert = m.target === popupHost;
            for (let j = 0; j < added.length; j++) {
              const n = added[j];
              if (!n || (typeof n.nodeType === 'number' && n.nodeType !== 1)) continue;
              if (isDialogEl(n)) {
                ensureDialogObserved(n);
                relevant = true;
                enforcementRelevant = true;
              } else if (isEnforcementEl(n)) {
                relevant = true;
                enforcementRelevant = true;
              }
              if (isToastNode(n)) {
                ensurePopupToastObserved(n);
                relevant = true;
              } else if (isDirectHostInsert && !isStr(n.tagName) && !isStr(n.className)) {
                relevant = true;
              } else if (typeof n.childElementCount === 'number' && n.childElementCount === 0) {
                if (isDirectHostInsert && isFn(n.matches) && n.matches(PS_TOAST_TITLE_SEL)) {
                  relevant = true;
                }
              } else if (isFn(n.querySelectorAll)) {
                const nested = n.querySelectorAll(`${PS_TOAST_SUBTREE_SEL}, ${PS_ENFORCEMENT_SEL}`);
                if (nested.length > 0) {
                  for (let k = 0; k < nested.length; k++) {
                    const hit = nested[k];
                    if (isEnforcementEl(hit)) {
                      enforcementRelevant = true;
                    } else if (isToastNode(hit) || hit?.id === 'toast') {
                      ensurePopupToastObserved(hit);
                    }
                  }
                  relevant = true;
                }
              } else if (n.querySelector?.(PS_ENFORCEMENT_SEL)) {
                relevant = true;
                enforcementRelevant = true;
              } else if (isDirectHostInsert && n.querySelector?.(PS_TOAST_TITLE_SEL)) {
                relevant = true;
              }
            }
          }
          if (!relevant && isToastNode(m?.target)) relevant = true;
        }
      }
      if (relevant) {
        queuePopupScan();
      }
      if (enforcementRelevant) {
        scanEnforcementDialogs(popupHost);
      }
    });
    obs.observe(popupHost, { childList: true });
    popupObserver = obs;
    attachExistingPopupToastHosts(popupHost);
    scanSnackbars(popupHost);
    scanEnforcementDialogs(popupHost);
  }
  function attachScopedObservers() {
    if (!doc || !isFn(win.MutationObserver) || !env.isOn()) return;
    const isWatch = Boolean(env.href?.()?.watch);
    if (observedPopupHost?.isConnected && observedSnackbarHost?.isConnected && (!isWatch || (observedFlexy?.isConnected && observedErrorScreen?.isConnected))) return;
    try {
      const { player } = env.watch();
      trackVideoForEnforcement(player?.querySelector?.('video') || doc?.querySelector?.('video') || null);
      const popupHost = observedPopupHost?.isConnected ? observedPopupHost : doc.querySelector?.('ytd-popup-container') || null;
      if (popupHost && popupHost !== observedPopupHost) { observePopupContainer(popupHost); observedPopupHost = popupHost; }
      const snackHost = observedSnackbarHost?.isConnected ? observedSnackbarHost : doc.querySelector?.('snackbar-container') || doc.querySelector?.('yt-snackbar-container') || null;
      const insidePopup = Boolean(snackHost && popupHost && popupHost.contains?.(snackHost));
      if (snackHost && !insidePopup && snackHost !== observedSnackbarHost) {
        observeToastContainer(snackHost, snackbarObserver, (o) => { snackbarObserver = o; });
        observedSnackbarHost = snackHost;
      } else if ((!snackHost || insidePopup) && snackbarObserver) {
        snackbarObserver.disconnect?.(); snackbarObserver = null; observedSnackbarHost = null;
      }
      if (snackHost && insidePopup) ensurePopupToastObserved(snackHost);
      const flexy = observedFlexy?.isConnected ? observedFlexy : doc.querySelector?.('ytd-watch-flexy') || null;
      if (flexy && flexy !== observedFlexy) {
        flexyObserver?.disconnect?.();
        flexyObserver = new win.MutationObserver(() => { if (flexy.hasAttribute?.('player-unavailable')) checkPlayerErrorState(); });
        flexyObserver.observe(flexy, { attributes: true, attributeFilter: ['player-unavailable'] });
        observedFlexy = flexy;
        if (flexy.hasAttribute?.('player-unavailable')) checkPlayerErrorState();
      }
      const errScreen = observedErrorScreen?.isConnected ? observedErrorScreen : findErrorScreenEl(doc);
      if (errScreen && errScreen !== observedErrorScreen) {
        errorScreenObserver?.disconnect?.();
        errorScreenObserver = new win.MutationObserver(() => {
          if (!env.isActive()) return;
          if (toggleErrorScreenVisibility.isHidden() && (!env.href?.()?.watch || isLiveVideoPlaying(doc.getElementById?.('movie_player')))) { keepErrorScreenHidden(); return; }
          errRetry.queue();
        });
        errorScreenObserver.observe(errScreen, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style'] });
        observedErrorScreen = errScreen;
      }
      const rawMpEl = isWatch ? (observedMoviePlayer?.isConnected ? observedMoviePlayer : (doc.querySelector?.('#movie_player') || doc.getElementById?.('movie_player') || null)) : null;
      const mpEl = rawMpEl && (rawMpEl === doc.querySelector?.('#movie_player') || rawMpEl.nodeType === 1) ? rawMpEl : null;
      if (mpEl && mpEl !== observedMoviePlayer) {
        moviePlayerObserver?.disconnect?.();
        moviePlayerObserver = new win.MutationObserver(() => {
          if (!env.isActive()) return;
          const ytpErr = mpEl.querySelector?.('.ytp-error') || doc.querySelector?.(PS_PLAYER_YTP_ERROR_SEL) || null;
          if (!ytpErr) return;
          if (ytpErr !== observedYtpError) attachScopedObservers();
          if (toggleErrorScreenVisibility.isHidden() && (!env.href?.()?.watch || isLiveVideoPlaying(mpEl))) { keepErrorScreenHidden(); return; }
          errRetry.queue();
        });
        try { moviePlayerObserver.observe(mpEl, { childList: true }); observedMoviePlayer = mpEl; } catch {}
      }
      const ytpErrEl = isWatch ? (observedYtpError?.isConnected ? observedYtpError : (doc.querySelector?.(PS_PLAYER_YTP_ERROR_SEL) || mpEl?.querySelector?.('.ytp-error') || null)) : null;
      if (ytpErrEl && ytpErrEl !== observedYtpError) {
        ytpErrorObserver?.disconnect?.();
        ytpErrorObserver = new win.MutationObserver(() => {
          if (!env.isActive()) return;
          if (toggleErrorScreenVisibility.isHidden() && (!env.href?.()?.watch || isLiveVideoPlaying(doc.getElementById?.('movie_player')))) { keepErrorScreenHidden(); return; }
          errRetry.queue();
        });
        try { ytpErrorObserver.observe(ytpErrEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style'] }); observedYtpError = ytpErrEl; } catch {}
      }
      const bothHostsBound = Boolean(observedPopupHost && (observedSnackbarHost || insidePopup));
      if (bothHostsBound && (!isWatch || (observedFlexy && observedErrorScreen))) {
        clearLazyHostObservers();
      } else if (bothHostsBound && doc.body && lazyHostObservers.has(doc.body)) {
        const obs = lazyHostObservers.get(doc.body);
        try { obs?.disconnect?.(); } catch {}
        lazyHostObservers.delete(doc.body);
      } else if (!bothHostsBound && doc.body) {
        watchLazyHostRoot(doc.body);
      }
      const appHost = doc.querySelector?.('ytd-app') || null;
      if (appHost && appHost !== doc.body) watchLazyHostRoot(appHost);
    } catch {}
  }
  function detachScopedObservers() {
    try {
      for (const obs of [snackbarObserver, popupObserver, flexyObserver, errorScreenObserver, moviePlayerObserver, ytpErrorObserver]) obs?.disconnect?.();
      clearPopupToastObservers();
      clearDialogObservers();
      clearLazyHostObservers();
    } catch {}
    errRetry.clear();
    restoreHiddenSnackbars(doc);
    toggleErrorScreenVisibility(false);
    snackbarObserver = observedSnackbarHost = popupObserver = observedPopupHost = flexyObserver = observedFlexy = errorScreenObserver = observedErrorScreen = moviePlayerObserver = observedMoviePlayer = ytpErrorObserver = observedYtpError = null;
  }
  return {
    scrubUa: () => psScrubStaleUboUaTag(win, env.isActive),
    reload: triggerPlayerReload,
    maskErr: () => { if (env.isActive()) { toggleErrorScreenVisibility(true); attachScopedObservers(); } },
    checkErr: checkPlayerErrorState,
    showErr: () => toggleErrorScreenVisibility(false),
    keepErrHidden: keepErrorScreenHidden,
    verifyResume: verifyPendingResume,
    clearResume: clearPendingResume,
    armErrRetry: errRetry.arm,
    clearErrRetry: errRetry.clear,
    hasPendingError: errRetry.hasPending,
    scanSnack: scanSnackbars,
    scanEnforcement: scanEnforcementDialogs,
    attachObs: attachScopedObservers,
    detachObs: detachScopedObservers,
  };
}
