import {
  SHIELD_GENUINE_ERROR_LINK,
  SHIELD_RELOAD_COOLDOWN_MS,
  SHIELD_UBO_UA_TAG_RE,
  isPreservedPlayerResponse,
  stripUboUaTag,
} from './constants.js';
import { SHIELD_MODES, isInterruptionSnackbarText } from './payload.js';

export function isPlayerStalledAtStart(player) {
  if (!player) return false;
  try {
    const v = player.querySelector?.('video');
    if (v && v.readyState >= 1 && v.buffered && v.buffered.length > 0) return false;
    const isBuf = Boolean(player.getPlayerStateObject?.()?.isBuffering);
    const st = player.getStatsForNerds?.();
    return isBuf && st?.buffer_health_seconds === '0.00 s' && st?.resolution === '0x0';
  } catch {
    return false;
  }
}

export function isPlayerBufferingEmpty(player) {
  try {
    const isBuf = Boolean(player?.getPlayerStateObject?.()?.isBuffering);
    const statsNerds = player?.getStatsForNerds?.();
    return isBuf && statsNerds?.buffer_health_seconds === '0.00 s';
  } catch {
    return false;
  }
}

export function createShieldDomRecovery(ctx, env) {
  const { win, doc, stats, natives } = ctx;
  let snackbarObserver = null;
  let observedSnackbarHost = null;
  let popupObserver = null;
  let observedPopupHost = null;
  let flexyObserver = null;
  let observedFlexy = null;
  let errorScreenHidden = false;
  let hiddenToastCount = 0;

  function maybeRestorePlaylist(player) {
    const href = win.location?.href || '';
    if (!href.includes('&list=') && !href.includes('?list=')) return;
    if (!player || typeof player.getPlaylistId !== 'function') return;
    try {
      if (player.getPlaylistId() !== null) return;
      const mgr = doc?.querySelector?.('yt-playlist-manager');
      const data = mgr?.getPlaylistData?.();
      if (data) {
        mgr.setPlaylistData?.(data);
        mgr.setPlayerPlaybackControlData?.({ playlistPanelRenderer: data });
      }
    } catch {
      // Ignore
    }
  }

  function toggleErrorScreenVisibility(hide) {
    if (!doc) return;
    if (!hide && !errorScreenHidden) return;
    try {
      const errScreen = doc.querySelector?.(
        'yt-playability-error-supported-renderers#error-screen'
      );
      const miniErr = doc.querySelector?.(
        'yt-playability-error-supported-renderers.ytdMiniplayerPlayerContainerPlayabilityError'
      );
      const flexy = doc.querySelector?.('ytd-watch-flexy[player-unavailable]');
      if (hide) {
        errorScreenHidden = true;
        errScreen?.style?.setProperty?.('display', 'none', 'important');
        miniErr?.style?.setProperty?.('display', 'none', 'important');
        flexy?.removeAttribute?.('player-unavailable');
      } else {
        errorScreenHidden = false;
        errScreen?.style?.removeProperty?.('display');
        miniErr?.style?.removeProperty?.('display');
      }
    } catch {
      // Ignore
    }
  }

  function scrubStaleUboUaTag() {
    if (!env.isActive()) return;
    try {
      const client =
        win.ytcfg?.data_?.INNERTUBE_CONTEXT?.client ||
        win.ytcfg?.d?.()?.INNERTUBE_CONTEXT?.client;
      if (client && typeof client.userAgent === 'string' && SHIELD_UBO_UA_TAG_RE.test(client.userAgent)) {
        client.userAgent = stripUboUaTag(client.userAgent);
      }
    } catch {
      // Ignore frozen ytcfg
    }
  }

  function triggerPlayerReload(videoId, advance, reason) {
    if (!env.isActive()) return false;
    const info = env.watch();
    const targetId = videoId || info.videoId;
    const player = info.player;
    if (!targetId || !player || typeof player.loadVideoById !== 'function') return false;

    const st = env.vidState(targetId);
    if (st.exhausted) {
      toggleErrorScreenVisibility(false);
      return false;
    }

    const now = Date.now();
    if (now - st.lastReloadTs < SHIELD_RELOAD_COOLDOWN_MS) return false;

    if (advance) {
      if (st.idx < SHIELD_MODES.length - 1) {
        st.idx += 1;
      } else {
        st.exhausted = true;
        env.setVis(false);
        toggleErrorScreenVisibility(false);
        return false;
      }
    }

    if (st.retries >= SHIELD_MODES.length) {
      st.exhausted = true;
      env.setVis(false);
      toggleErrorScreenVisibility(false);
      return false;
    }

    st.retries += 1;
    st.lastReloadTs = now;
    if (SHIELD_MODES[st.idx] === 'none') {
      env.setVis(false);
    } else {
      scrubStaleUboUaTag();
    }

    if (reason === 'error') {
      toggleErrorScreenVisibility(true);
    }

    env.clearStall();

    try {
      const t = info.startSeconds || 0;
      const loadedId =
        player.getVideoData?.()?.video_id ||
        player.getPlayerResponse?.()?.videoDetails?.videoId ||
        null;
      const sameVideoLoaded = !loadedId || loadedId === targetId;
      const stalledAtStart = reason === 'error' && isPlayerStalledAtStart(player);
      const curTime =
        sameVideoLoaded && !stalledAtStart && typeof player.getCurrentTime === 'function'
          ? player.getCurrentTime()
          : 0;
      const resumeAt = Number.isFinite(curTime) && curTime > 1 ? Math.floor(curTime) : t;
      player.loadVideoById(targetId, resumeAt);
      stats.playerShieldRecoveries += 1;
      natives.setTimeout(() => maybeRestorePlaylist(player), 400);
      return true;
    } catch {
      return false;
    }
  }

  function checkPlayerErrorState() {
    if (!env.isActive() || !env.href().watch) return;
    const player = doc?.getElementById?.('movie_player');
    if (!player) return;

    try {
      const genuineLink = doc?.querySelector?.(
        `yt-playability-error-supported-renderers#error-screen a[href^="${SHIELD_GENUINE_ERROR_LINK}"]`
      );
      if (genuineLink) {
        toggleErrorScreenVisibility(false);
        return;
      }

      const pr = player.getPlayerResponse?.();
      const status = pr?.playabilityStatus?.status;
      if (isPreservedPlayerResponse(pr)) {
        env.exhaust(pr?.videoDetails?.videoId || env.watch().videoId);
        env.setVis(false);
        toggleErrorScreenVisibility(false);
        return;
      }

      const flexyUnavailable = Boolean(doc?.querySelector?.('ytd-watch-flexy[player-unavailable]'));
      const playerErrEl = Boolean(doc?.querySelector?.('#movie_player > .ytp-error'));
      const errCode = player.getVideoData?.()?.errorCode;
      if (status === 'UNPLAYABLE' || ((flexyUnavailable || playerErrEl) && errCode != null)) {
        const vid = pr?.videoDetails?.videoId || env.watch().videoId;
        if (!vid) return;
        const st = env.vidState(vid);
        // Advance if current mode already sent a patched request OR a prior retry could not patch (YAHI/CHANNEL skip)
        const shouldAdvance = (st.patchedOnce && st.idx === st.lastPatchedIdx) || (!st.patchedOnce && st.retries > 0);
        triggerPlayerReload(vid, shouldAdvance, 'error');
      }
    } catch {
      // Ignore
    }
  }

  function restoreHiddenSnackbars(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    try {
      const hidden = root.querySelectorAll('[data-ytho-toast-hidden="1"]');
      for (let i = 0; i < hidden.length; i++) {
        hidden[i]?.style?.removeProperty?.('display');
        hidden[i]?.removeAttribute?.('data-ytho-toast-hidden');
      }
    } catch {
      // Ignore
    }
  }

  function scanSnackbars(root) {
    if (!root || !env.isOn()) return;
    try {
      const titles =
        typeof root.querySelectorAll === 'function'
          ? root.querySelectorAll(
              '.snackbarViewModelTitle, yt-formatted-string#text.yt-notification-action-renderer'
            )
          : [];
      const activeHiddenContainers = new Set();
      for (let i = 0; i < titles.length; i++) {
        const titleEl = titles[i];
        const text = titleEl?.textContent || '';
        const container =
          titleEl.closest?.('.ytSnackbarContainerOpened') ||
          titleEl.closest?.('snackbar-view-model') ||
          titleEl.closest?.('#toast') ||
          titleEl;
        if (!isInterruptionSnackbarText(text)) {
          if (container && container.getAttribute?.('data-ytho-toast-hidden') === '1') {
            container.style?.removeProperty?.('display');
            container.removeAttribute?.('data-ytho-toast-hidden');
            if (hiddenToastCount > 0) hiddenToastCount -= 1;
          }
          continue;
        }
        if (container) activeHiddenContainers.add(container);
        if (container && container.style?.display !== 'none') {
          container.style?.setProperty?.('display', 'none', 'important');
          container.setAttribute?.('data-ytho-toast-hidden', '1');
          hiddenToastCount += 1;
          stats.playerShieldToastsHidden += 1;
        }

        // If player is actively stuck at 0.00s / 0x0, recover immediately
        const { player, videoId } = env.watch();
        if (videoId && isPlayerStalledAtStart(player)) {
          const st = env.vidState(videoId);
          triggerPlayerReload(videoId, st.patchedOnce && st.idx === st.lastPatchedIdx, 'snackbar');
        }
      }
      if (hiddenToastCount > 0 && typeof root.querySelectorAll === 'function') {
        const tagged = root.querySelectorAll('[data-ytho-toast-hidden="1"]');
        for (let i = 0; i < tagged.length; i++) {
          if (!activeHiddenContainers.has(tagged[i])) {
            tagged[i]?.style?.removeProperty?.('display');
            tagged[i]?.removeAttribute?.('data-ytho-toast-hidden');
            if (hiddenToastCount > 0) hiddenToastCount -= 1;
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  function observeToastContainer(host, prevObs, setObs) {
    prevObs?.disconnect?.();
    let scanQueued = false;
    const obs = new win.MutationObserver(() => {
      if (!env.isOn() || scanQueued) return;
      scanQueued = true;
      const run = () => {
        scanQueued = false;
        if (env.isOn()) scanSnackbars(host);
      };
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(run);
      } else {
        run();
      }
    });
    obs.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    setObs(obs);
    scanSnackbars(host);
  }

  function attachScopedObservers() {
    if (!doc || typeof win.MutationObserver !== 'function') return;
    if (!env.isOn()) return;

    try {
      const popupHost = doc.querySelector?.('ytd-popup-container') || null;
      if (popupHost && popupHost !== observedPopupHost) {
        observeToastContainer(popupHost, popupObserver, (o) => {
          popupObserver = o;
        });
        observedPopupHost = popupHost;
      }

      const snackHost = doc.querySelector?.('snackbar-container') || null;
      const insidePopup = Boolean(snackHost && popupHost && popupHost.contains?.(snackHost));
      if (snackHost && !insidePopup && snackHost !== observedSnackbarHost) {
        observeToastContainer(snackHost, snackbarObserver, (o) => {
          snackbarObserver = o;
        });
        observedSnackbarHost = snackHost;
      } else if ((!snackHost || insidePopup) && snackbarObserver) {
        snackbarObserver.disconnect?.();
        snackbarObserver = null;
        observedSnackbarHost = null;
      }

      const flexy = doc.querySelector?.('ytd-watch-flexy') || null;
      if (flexy && flexy !== observedFlexy) {
        flexyObserver?.disconnect?.();
        flexyObserver = new win.MutationObserver(() => {
          if (flexy.hasAttribute?.('player-unavailable')) {
            checkPlayerErrorState();
          }
        });
        flexyObserver.observe(flexy, {
          attributes: true,
          attributeFilter: ['player-unavailable'],
        });
        observedFlexy = flexy;
      }
    } catch {
      // Ignore in minimal sandboxes
    }
  }

  function detachScopedObservers() {
    try {
      snackbarObserver?.disconnect?.();
      popupObserver?.disconnect?.();
      flexyObserver?.disconnect?.();
    } catch {
      // Ignore
    }
    restoreHiddenSnackbars(doc);
    toggleErrorScreenVisibility(false);
    snackbarObserver = null;
    observedSnackbarHost = null;
    popupObserver = null;
    observedPopupHost = null;
    flexyObserver = null;
    observedFlexy = null;
  }

  return {
    scrubUa: scrubStaleUboUaTag,
    reload: triggerPlayerReload,
    checkErr: checkPlayerErrorState,
    showErr: () => toggleErrorScreenVisibility(false),
    scanSnack: scanSnackbars,
    attachObs: attachScopedObservers,
    detachObs: detachScopedObservers,
  };
}
