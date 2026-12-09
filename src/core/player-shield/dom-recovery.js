import { getYtcfgValue, isFn, isStr } from '../dom-helpers.js';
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
  const popupToastObservers = new Map(); // toastHost -> MutationObserver
  let flexyObserver = null;
  let observedFlexy = null;
  let errorScreenHidden = false;
  let hiddenToastCount = 0;

  function maybeRestorePlaylist(player) {
    const href = win.location?.href || '';
    if (!href.includes('&list=') && !href.includes('?list=')) return;
    if (!player || !isFn(player.getPlaylistId)) return;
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
      const client = getYtcfgValue(win, 'INNERTUBE_CONTEXT')?.client;
      if (isStr(client?.userAgent) && SHIELD_UBO_UA_TAG_RE.test(client.userAgent)) {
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
    if (!targetId || !player || !isFn(player.loadVideoById)) return false;

    const st = env.vidState(targetId);
    if (st.exhausted) {
      toggleErrorScreenVisibility(false);
      return false;
    }

    const now = Date.now();
    if (now - st.lastReloadTs < SHIELD_RELOAD_COOLDOWN_MS) return false;

    if (advance && st.idx < SHIELD_MODES.length - 1) {
      st.idx += 1;
    } else if (advance || st.retries >= SHIELD_MODES.length) {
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
        sameVideoLoaded && !stalledAtStart && isFn(player.getCurrentTime)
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

  function unhideToastEl(el) {
    el?.style?.removeProperty?.('display');
    el?.removeAttribute?.('data-ytho-toast-hidden');
  }

  function restoreHiddenSnackbars(root) {
    if (!isFn(root?.querySelectorAll)) return;
    try {
      const hidden = root.querySelectorAll('[data-ytho-toast-hidden="1"]');
      for (let i = 0; i < hidden.length; i++) unhideToastEl(hidden[i]);
    } catch {
      // Ignore
    }
  }

  function scanSnackbars(root) {
    if (!root || !env.isOn()) return;
    try {
      const titles =
        isFn(root.querySelectorAll)
          ? root.querySelectorAll(
              '.snackbarViewModelTitle, yt-formatted-string#text.yt-notification-action-renderer'
            )
          : [];
      const hadHiddenBefore = hiddenToastCount > 0;
      if (titles.length === 0 && !hadHiddenBefore) return;
      const activeHiddenContainers = hadHiddenBefore ? new Set() : null;
      for (let i = 0; i < titles.length; i++) {
        const titleEl = titles[i];
        const text = titleEl?.textContent || '';
        const container =
          titleEl.closest?.('.ytSnackbarContainerOpened') ||
          titleEl.closest?.('snackbar-view-model') ||
          titleEl.closest?.('#toast') ||
          titleEl;
        if (!isInterruptionSnackbarText(text)) {
          if (container?.getAttribute?.('data-ytho-toast-hidden') === '1') {
            unhideToastEl(container);
            if (hiddenToastCount > 0) hiddenToastCount -= 1;
          }
          continue;
        }
        if (container && activeHiddenContainers) activeHiddenContainers.add(container);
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
      if (hadHiddenBefore && hiddenToastCount > 0 && isFn(root.querySelectorAll)) {
        const tagged = root.querySelectorAll('[data-ytho-toast-hidden="1"]');
        for (let i = 0; i < tagged.length; i++) {
          if (!activeHiddenContainers.has(tagged[i])) {
            unhideToastEl(tagged[i]);
            if (hiddenToastCount > 0) hiddenToastCount -= 1;
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  function isToastNode(n) {
    if (!n) return false;
    if (n.id === 'toast') return true;
    const tag = isStr(n.tagName) ? n.tagName : '';
    if (
      tag &&
      (tag.includes('SNACKBAR') ||
        tag.includes('TOAST') ||
        tag.includes('NOTIFICATION') ||
        tag.includes('snackbar') ||
        tag.includes('toast') ||
        tag.includes('notification'))
    ) {
      return true;
    }
    const cls = isStr(n.className) ? n.className : '';
    return cls.includes('Snackbar') || cls.includes('snackbar') || cls.includes('toast') || cls.includes('notification');
  }

  const TOAST_HOST_SELECTOR =
    'snackbar-container, tp-yt-paper-toast, yt-notification-action-renderer, #toast';
  const TOAST_SUBTREE_SELECTOR =
    `${TOAST_HOST_SELECTOR}, .snackbarViewModelTitle, yt-formatted-string#text.yt-notification-action-renderer`;

  function isToastRelevantMutation(m, host) {
    if (isToastNode(m.target)) return true;
    const added = m.addedNodes;
    if (!added || added.length === 0) return false;
    const isDirectHostInsert = m.target === host;
    for (let i = 0; i < added.length; i++) {
      const n = added[i];
      if (isToastNode(n)) return true;
      if (isDirectHostInsert) {
        if (!n || (!isStr(n.tagName) && !isStr(n.className))) return true;
        if (n.querySelector?.('.snackbarViewModelTitle, yt-formatted-string#text.yt-notification-action-renderer')) {
          return true;
        }
      }
    }
    return false;
  }

  function observeToastContainer(host, prevObs, setObs) {
    prevObs?.disconnect?.();
    let scanQueued = false;
    const obs = new win.MutationObserver((mutations) => {
      if (!env.isActive() || scanQueued) return;
      if (Array.isArray(mutations) && mutations.length > 0 && !mutations.some((m) => isToastRelevantMutation(m, host))) return;
      scanQueued = true;
      const run = () => {
        scanQueued = false;
        if (env.isActive()) scanSnackbars(host);
      };
      if (isFn(queueMicrotask)) queueMicrotask(run);
      else run();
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

  function clearPopupToastObservers() {
    for (const obs of popupToastObservers.values()) {
      try {
        obs?.disconnect?.();
      } catch {
        // Ignore
      }
    }
    popupToastObservers.clear();
  }

  function ensurePopupToastObserved(toastHost) {
    if (!toastHost || popupToastObservers.has(toastHost)) return;
    observeToastContainer(toastHost, null, (o) => {
      popupToastObservers.set(toastHost, o);
    });
  }

  function attachExistingPopupToastHosts(popupHost) {
    if (!isFn(popupHost?.querySelectorAll)) return;
    const hosts = popupHost.querySelectorAll(TOAST_HOST_SELECTOR);
    for (let i = 0; i < hosts.length; i++) {
      ensurePopupToastObserved(hosts[i]);
    }
  }

  function observePopupContainer(popupHost) {
    popupObserver?.disconnect?.();
    clearPopupToastObservers();
    let scanQueued = false;
    const queuePopupScan = () => {
      if (scanQueued) return;
      scanQueued = true;
      const run = () => {
        scanQueued = false;
        if (env.isActive()) scanSnackbars(popupHost);
      };
      if (isFn(queueMicrotask)) queueMicrotask(run);
      else run();
    };
    const obs = new win.MutationObserver((mutations) => {
      if (!env.isActive()) return;
      let relevant = false;
      if (!Array.isArray(mutations) || mutations.length === 0) {
        relevant = true;
      } else {
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          const removed = m?.removedNodes;
          if (removed && removed.length > 0 && popupToastObservers.size > 0) {
            for (let j = 0; j < removed.length; j++) {
              const r = removed[j];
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
              if (isToastNode(n)) {
                ensurePopupToastObserved(n);
                relevant = true;
              } else if (isDirectHostInsert && (!n || (!isStr(n.tagName) && !isStr(n.className)))) {
                relevant = true;
              } else if (isFn(n?.querySelectorAll)) {
                const nested = n.querySelectorAll(TOAST_SUBTREE_SELECTOR);
                if (nested.length > 0) {
                  for (let k = 0; k < nested.length; k++) {
                    const hit = nested[k];
                    if (isToastNode(hit) || hit?.id === 'toast') ensurePopupToastObserved(hit);
                  }
                  relevant = true;
                }
              } else if (
                isDirectHostInsert &&
                n?.querySelector?.('.snackbarViewModelTitle, yt-formatted-string#text.yt-notification-action-renderer')
              ) {
                relevant = true;
              }
            }
          }
          if (!relevant && isToastNode(m?.target)) {
            relevant = true;
          }
        }
      }
      if (relevant) queuePopupScan();
    });
    obs.observe(popupHost, { childList: true });
    popupObserver = obs;
    attachExistingPopupToastHosts(popupHost);
    scanSnackbars(popupHost);
  }

  function attachScopedObservers() {
    if (!doc || !isFn(win.MutationObserver)) return;
    if (!env.isOn()) return;

    try {
      const popupHost = doc.querySelector?.('ytd-popup-container') || null;
      if (popupHost && popupHost !== observedPopupHost) {
        observePopupContainer(popupHost);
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
      if (snackHost && insidePopup) {
        ensurePopupToastObserved(snackHost);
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
      for (const obs of [snackbarObserver, popupObserver, flexyObserver]) obs?.disconnect?.();
      clearPopupToastObservers();
    } catch {
      // Ignore
    }
    restoreHiddenSnackbars(doc);
    toggleErrorScreenVisibility(false);
    snackbarObserver = observedSnackbarHost = popupObserver = observedPopupHost = flexyObserver = observedFlexy = null;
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
