import { attachFullscreenListeners, bumpDeadline, isDocumentFullscreen, isFn, isStr, onSharedEvent, unwrapTextNode } from '../dom-helpers.js';

const PO_FS_POLISH_WINDOW_MS = 32;
const PO_FS_EXIT_BOOST_MS = 220;
const PO_FS_TOOLTIP_SETTLE_DELAYS_MS = [80, 220, 420];
const PO_FS_TOOLTIP_DETACH_GAP_PX = 110;
const PO_FS_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
const PO_FS_PANEL_OPEN_ACTIONS = new Set([
  'changeEngagementPanelVisibilityAction', 'showEngagementPanelEndpoint', 'scrollToEngagementPanelCommand',
  'yt-show-engagement-panel', 'yt-toggle-engagement-panel', 'yt-change-engagement-panel-visibility-action',
  'yt-scroll-to-engagement-panel-command', 'yt-activate-engagement-panel',
]);
const PO_SHORTS_DBLCLICK_PLAYER_SELECTOR =
  '#shorts-player, .html5-video-player, #player-container, .ytdReelVideoRendererPlayerContainer';
const PO_SHORTS_DBLCLICK_EXCLUDE_SELECTOR =
  'button, a, input, textarea, select, label, [role="button"]:not(#player-container):not(.ytdReelVideoRendererPlayerContainer):not(#shorts-player), [role="slider"], [role="menuitem"], [contenteditable="true"], ' +
  'ytd-shorts-player-controls, desktop-shorts-player-controls, .ytdShortsPlayerControlsHost, volume-controls, ' +
  '.ytp-chrome-top, .ytp-chrome-bottom, .ytp-popup, .ytp-settings-menu, .ytp-suggested-action, ' +
  '#actions, reel-action-bar-view-model, #yt-hyperopt-fb-shorts-wrap, ' +
  '#metapanel, yt-reel-metapanel-view-model, yt-reel-channel-bar-view-model, yt-shorts-video-title-view-model, ' +
  '#progress-bar, yt-progress-bar, .ytPlayerProgressBarHost, tp-yt-paper-slider, ' +
  'ytd-engagement-panel-section-list-renderer, #anchored-panel, #shorts-panel-container, .navigation-container, .navigation-button, ' +
  'tp-yt-iron-dropdown, tp-yt-paper-dialog, yt-sheet-view-model, yt-dialog-view-model';
const PO_SHORTS_FS_BTN_SELECTOR =
  '.ytdShortsPlayerControlsFullscreenButtonShape button, #fullscreen-button-shape button, button#fullscreen-button-shape';
const PO_SHORTS_FS_WRAP_ID = 'ytho-shorts-fs-wrap';
const PO_SHORTS_FS_BTN_ID = 'ytho-shorts-fs-btn';
const PO_SHORTS_FS_NATIVE_SELECTOR =
  '.ytdShortsPlayerControlsFullscreenButtonShape, #fullscreen-button-shape';
const PO_SHORTS_FS_ENTER_PATH =
  'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z';
const PO_SHORTS_FS_EXIT_PATH =
  'M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z';
const PO_SVG_NS = 'http://www.w3.org/2000/svg';

export function installDeferredFullscreen(ctx) {
  const { win, doc, config } = ctx || {};
  if (!win || !doc || ctx.__ythoFsInstalled) return;
  ctx.__ythoFsInstalled = true;

  let cachedIsShortsRoute = false;
  const syncShortsRoute = () => {
    const p = win.location?.pathname;
    cachedIsShortsRoute = !isStr(p) || p.startsWith('/shorts/');
  };
  syncShortsRoute();
  let lastShortsFsEnsureTs = 0;
  let cachedWatchHost = null;
  let fsExitingActive = false;
  let fsExitingRafId = null;
  let exitAttrObserver = null;
  let exitResizeListener = null;
  let exitDriverRafId = null;
  let exitCleanupTimer = null;
  let exitNudged = false;
  let coldFsReconcileTimer = null;
  let coldFsReconciled = false;
  let fsTooltipTimers = [];
  let fsTooltipMoveListener = null;
  let fsTooltipMoveX = null;
  let fsTooltipMoveY = null;
  let fsTooltipUserMoved = false;

  const hasHostFullscreenAttr = (h) => Boolean(h && (h.hasAttribute?.('fullscreen') || (isFn(h.getAttribute) && h.getAttribute('fullscreen') !== null)));
  const getDocFsEl = () => doc && (doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || null);
  const isWatchPathname = () => win.location?.pathname === '/watch';

  const scheduleTimeout = isFn(win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
  const cancelTimeout = isFn(win.clearTimeout) ? win.clearTimeout.bind(win) : clearTimeout;

  const getWatchHost = () => (cachedWatchHost && cachedWatchHost.isConnected !== false)
    ? cachedWatchHost
    : (cachedWatchHost = doc?.querySelector?.('ytd-watch-flexy, ytd-watch-grid') || null);

  const cleanupColdFsReconcile = () => {
    if (coldFsReconcileTimer !== null) {
      try { cancelTimeout(coldFsReconcileTimer); } catch {}
      coldFsReconcileTimer = null;
    }
  };

  let fsTooltipInitRafId = null;
  const cleanupFsTooltipSweep = () => {
    if (fsTooltipInitRafId !== null) {
      if (isFn(win.cancelAnimationFrame)) { try { win.cancelAnimationFrame(fsTooltipInitRafId); } catch {} }
      fsTooltipInitRafId = null;
    }
    for (let i = 0; i < fsTooltipTimers.length; i++) {
      try { cancelTimeout(fsTooltipTimers[i]); } catch {}
    }
    fsTooltipTimers = [];
    if (fsTooltipMoveListener && isFn(doc?.removeEventListener)) {
      try { doc.removeEventListener('pointermove', fsTooltipMoveListener, true); } catch {}
      fsTooltipMoveListener = null;
    }
    fsTooltipMoveX = null;
    fsTooltipMoveY = null;
    fsTooltipUserMoved = false;
  };

  const dismissStaleProgressTooltip = (mp, forceIfActive = false, cached = null) => {
    if (!config.enabled || !mp || mp.isConnected === false || !isFn(mp.querySelector)) return false;
    const pbContainer = cached && cached.pbContainer !== undefined && (!cached.pbContainer || cached.pbContainer.isConnected !== false)
      ? cached.pbContainer
      : (mp.querySelector('.ytp-progress-bar-container') || null);
    if (cached) cached.pbContainer = pbContainer;
    if (mp.classList?.contains?.('ytp-scrubbing') || pbContainer?.classList?.contains?.('ytp-drag')) {
      return false;
    }
    const hasHoverCls = Boolean(mp.classList?.contains?.('ytp-progress-bar-hover'));
    const tt = cached && cached.tt && cached.tt.isConnected !== false
      ? cached.tt
      : (cached && cached.tt === null && !hasHoverCls
        ? null
        : (mp.querySelector('.ytp-tooltip.ytp-preview') || null));
    if (cached && (tt || !hasHoverCls)) cached.tt = tt;
    const ttStyle = tt?.style;
    const ttVisible = Boolean(tt && ttStyle?.display !== 'none' && ttStyle?.visibility !== 'hidden' && ttStyle?.opacity !== '0');
    if (!hasHoverCls && !ttVisible) return false;

    const pb = cached && cached.pb !== undefined && (!cached.pb || cached.pb.isConnected !== false)
      ? cached.pb
      : (pbContainer?.querySelector?.('.ytp-progress-bar') || mp.querySelector('.ytp-progress-bar') || null);
    if (cached) cached.pb = pb;
    if (!forceIfActive) {
      let isStale = !fsTooltipUserMoved;
      let hovered = false;
      if (!isStale && pb && isFn(pb.matches)) {
        try {
          hovered = pb.matches(':hover') || Boolean(pbContainer && pbContainer !== pb && isFn(pbContainer.matches) && pbContainer.matches(':hover'));
          if (!hovered) isStale = true;
        } catch {}
      }
      if (!isStale && hovered && ttVisible && pb && isFn(tt.getBoundingClientRect) && isFn(pb.getBoundingClientRect)) {
        try {
          const ttRect = tt.getBoundingClientRect();
          const pbRect = ttRect && ttRect.height > 0 ? pb.getBoundingClientRect() : null;
          if (
            ttRect && pbRect && ttRect.height > 0 && pbRect.height > 0 &&
            (pbRect.top - ttRect.bottom > PO_FS_TOOLTIP_DETACH_GAP_PX || ttRect.top > pbRect.bottom)
          ) {
            isStale = true;
          }
        } catch {}
      }
      if (!isStale) return false;
    }

    const MouseEv = win.MouseEvent || (typeof MouseEvent === 'function' ? MouseEvent : null);
    const PointerEv = win.PointerEvent || (typeof PointerEvent === 'function' ? PointerEvent : null);
    const isStillActive = () =>
      (hasHoverCls
        ? Boolean(mp.classList?.contains?.('ytp-progress-bar-hover'))
        : Boolean(tt && tt.style?.display !== 'none'));

    if (MouseEv && pb && isFn(pb.dispatchEvent)) {
      try {
        pb.dispatchEvent(new MouseEv('mouseout', { bubbles: true, cancelable: true, relatedTarget: mp }));
      } catch {}
    }
    if (isStillActive() && PointerEv && pb && isFn(pb.dispatchEvent)) {
      try {
        pb.dispatchEvent(new PointerEv('pointerout', { bubbles: true, cancelable: true, relatedTarget: mp }));
      } catch {}
    }
    if (isStillActive() && MouseEv && pbContainer && pbContainer !== pb && isFn(pbContainer.dispatchEvent)) {
      try {
        pbContainer.dispatchEvent(new MouseEv('mouseout', { bubbles: true, cancelable: true, relatedTarget: mp }));
      } catch {}
    }
    return true;
  };

  const scheduleFsTooltipSweep = () => {
    cleanupFsTooltipSweep();
    if (!config.enabled) return;
    const mp = doc?.getElementById?.('movie_player') || null;
    if (!mp || mp.isConnected === false || !isFn(mp.querySelector)) return;
    const sweepCache = { mp, pbContainer: undefined, pb: undefined, tt: undefined };
    const runInitialDismiss = () => {
      fsTooltipInitRafId = null;
      if (!config.enabled) return;
      let curMp = sweepCache.mp;
      if (!curMp || curMp.isConnected === false) {
        curMp = doc?.getElementById?.('movie_player') || null;
        sweepCache.mp = curMp;
        sweepCache.pbContainer = undefined;
        sweepCache.pb = undefined;
        sweepCache.tt = undefined;
      }
      if (!curMp || !isFn(curMp.querySelector)) return;
      if (!sweepCache.pb) {
        sweepCache.pb = curMp.querySelector('.ytp-progress-bar') || null;
        if (!sweepCache.pb) return;
      }
      dismissStaleProgressTooltip(curMp, true, sweepCache);
    };
    if (isFn(win.requestAnimationFrame)) {
      fsTooltipInitRafId = win.requestAnimationFrame(runInitialDismiss);
    } else {
      runInitialDismiss();
    }

    if (isFn(doc?.addEventListener)) {
      fsTooltipMoveListener = (ev) => {
        const cx = ev?.clientX;
        const cy = ev?.clientY;
        if (typeof cx !== 'number' || typeof cy !== 'number') return;
        if (fsTooltipMoveX === null) {
          fsTooltipMoveX = cx;
          fsTooltipMoveY = cy;
          return;
        }
        if (Math.abs(cx - fsTooltipMoveX) > 2 || Math.abs(cy - fsTooltipMoveY) > 2) {
          fsTooltipUserMoved = true;
        }
      };
      try {
        doc.addEventListener('pointermove', fsTooltipMoveListener, { capture: true, passive: true });
      } catch {
        fsTooltipMoveListener = null;
      }
    }

    for (let i = 0; i < PO_FS_TOOLTIP_SETTLE_DELAYS_MS.length; i++) {
      const isLast = i === PO_FS_TOOLTIP_SETTLE_DELAYS_MS.length - 1;
      const tid = scheduleTimeout(() => {
        const idx = fsTooltipTimers.indexOf(tid);
        if (idx !== -1) fsTooltipTimers.splice(idx, 1);
        let curMp = sweepCache.mp;
        if (!curMp || curMp.isConnected === false) {
          curMp = doc?.getElementById?.('movie_player') || mp;
          sweepCache.mp = curMp;
          sweepCache.pbContainer = undefined;
          sweepCache.pb = undefined;
          sweepCache.tt = undefined;
        }
        dismissStaleProgressTooltip(curMp, false, sweepCache);
        if (isLast) cleanupFsTooltipSweep();
      }, PO_FS_TOOLTIP_SETTLE_DELAYS_MS[i]);
      fsTooltipTimers.push(tid);
    }
  };

  const applyFsRevealAttr = (host) => {
    const ctrl = host.polymerController || host.inst || host;
    const ctrlHasExpandedFlag = typeof ctrl?.engagementPanelExpanded === 'boolean';
    const hasExpandedPanel = ctrl?.engagementPanelExpanded || ctrl?.fixedPanelExpanded || ctrl?.liveChatPresentAndExpanded || ctrl?.panelExpanded ||
      (!ctrlHasExpandedFlag && Boolean(host.querySelector?.(`ytd-engagement-panel-section-list-renderer[visibility="${PO_FS_EXPANDED_VIS}"]`)));
    const shouldReveal = (win.scrollY || 0) > 20 || Boolean(hasExpandedPanel);
    if (Boolean(host.hasAttribute?.('data-ytho-fs-reveal')) !== shouldReveal) {
      if (shouldReveal) host.setAttribute?.('data-ytho-fs-reveal', '1');
      else host.removeAttribute?.('data-ytho-fs-reveal');
    }
  };

  const scheduleColdFsReconcile = (initialDelayMs = 100) => {
    if (!config.enabled || !isWatchPathname() || coldFsReconcileTimer !== null) return;
    if (getDocFsEl() !== doc.documentElement) return;
    let attempts = 0;
    let delayMs = 100;
    const maxAttempts = 25;
    const tick = () => {
      coldFsReconcileTimer = null;
      attempts += 1;
      if (!config.enabled || !isWatchPathname() || getDocFsEl() !== doc.documentElement) return;
      const host = getWatchHost();
      if (host && hasHostFullscreenAttr(host)) return;
      const mp = doc?.getElementById?.('movie_player') || null;
      const ready = Boolean(host && mp && isFn(host.contains) && host.contains(mp));
      if (ready) {
        const ctrl = host.polymerController || host.inst || host;
        if (ctrl && ctrl.active !== undefined && isFn(ctrl.onFullscreenReduxValueUpdate)) {
          try { ctrl.onFullscreenReduxValueUpdate(true); } catch {}
          if (hasHostFullscreenAttr(host)) {
            coldFsReconciled = true;
            if (isFn(mp.setFauxFullscreen) && !(isFn(mp.isFullscreen) && mp.isFullscreen())) {
              try { mp.setFauxFullscreen(true); } catch {}
            }
            try { mp.setSize?.(); } catch {}
            applyFsRevealAttr(host);
            return;
          }
        }
      }
      if (attempts < maxAttempts) {
        const nextDelay = delayMs;
        delayMs = Math.min(400, delayMs * 2);
        coldFsReconcileTimer = scheduleTimeout(tick, nextDelay);
      }
    };
    coldFsReconcileTimer = scheduleTimeout(tick, initialDelayMs);
  };

  const cleanupExitDriver = () => {
    if (exitAttrObserver) {
      try { exitAttrObserver.disconnect(); } catch {}
      exitAttrObserver = null;
    }
    if (exitResizeListener && isFn(win.removeEventListener)) {
      try { win.removeEventListener('resize', exitResizeListener); } catch {}
      exitResizeListener = null;
    }
    if (exitDriverRafId !== null) {
      if (isFn(win.cancelAnimationFrame)) { try { win.cancelAnimationFrame(exitDriverRafId); } catch {} }
      exitDriverRafId = null;
    }
    if (exitCleanupTimer !== null) {
      try { cancelTimeout(exitCleanupTimer); } catch {}
      exitCleanupTimer = null;
    }
  };

  const clearFsExiting = () => {
    if (fsExitingRafId !== null) {
      if (isFn(win.cancelAnimationFrame)) { try { win.cancelAnimationFrame(fsExitingRafId); } catch {} }
      fsExitingRafId = null;
    }
    if (!fsExitingActive) return;
    fsExitingActive = false;
    getWatchHost()?.removeAttribute?.('data-ytho-fs-exiting');
  };

  const revealFsWatchContent = () => {
    clearFsExiting();
    if (!isDocumentFullscreen(doc)) return;
    const host = getWatchHost();
    if (host && host.getAttribute?.('data-ytho-fs-reveal') !== '1') host.setAttribute?.('data-ytho-fs-reveal', '1');
  };

  const driveFsExitResize = (host) => {
    if (exitNudged || isDocumentFullscreen(doc)) return;
    const h = host && host.isConnected !== false ? host : getWatchHost();
    if (hasHostFullscreenAttr(h)) return;
    clearFsExiting();
    exitNudged = true;
    if (h) {
      try { h.calculateNormalPlayerSize_?.(); } catch {}
    }
    const player = doc?.getElementById?.('movie_player');
    if (player) {
      try { player.setSize?.(); } catch {}
    }
  };

  const scheduleFsExitResizeDriver = (host) => {
    if (exitNudged) return false;
    cleanupExitDriver();
    let driven = false;
    const triggerDrive = () => {
      if (driven || exitNudged || isDocumentFullscreen(doc)) return;
      driven = true;
      cleanupExitDriver();
      const run = () => {
        exitDriverRafId = null;
        clearFsExiting();
        driveFsExitResize(host);
      };
      if (isFn(win.requestAnimationFrame)) {
        exitDriverRafId = win.requestAnimationFrame(run);
      } else {
        scheduleTimeout(run, 0);
      }
    };

    if (!hasHostFullscreenAttr(host)) {
      triggerDrive();
      return driven;
    }

    if (isFn(win.MutationObserver) && host) {
      try {
        exitAttrObserver = new win.MutationObserver(() => {
          if (!hasHostFullscreenAttr(host)) {
            triggerDrive();
          }
        });
        exitAttrObserver.observe(host, { attributes: true, attributeFilter: ['fullscreen'] });
      } catch {
        exitAttrObserver = null;
      }
    }

    if (isFn(win.addEventListener)) {
      exitResizeListener = () => {
        if (!hasHostFullscreenAttr(host)) {
          triggerDrive();
        }
      };
      win.addEventListener('resize', exitResizeListener, { passive: true, once: true });
    }

    // 2-rAF fallback if attribute mutation already occurred or isn't observed
    if (isFn(win.requestAnimationFrame)) {
      exitDriverRafId = win.requestAnimationFrame(() => {
        exitDriverRafId = win.requestAnimationFrame(() => {
          exitDriverRafId = null;
          if (!driven && !isDocumentFullscreen(doc)) triggerDrive();
        });
      });
    } else {
      scheduleTimeout(() => { if (!driven && !isDocumentFullscreen(doc)) triggerDrive(); }, 16);
    }

    exitCleanupTimer = scheduleTimeout(cleanupExitDriver, PO_FS_EXIT_BOOST_MS);
    return false;
  };

  const markFsTransition = (ms) => {
    ctx.fsTransitionUntil = bumpDeadline(ctx.fsTransitionUntil || 0, ms);
  };

  const onFsChange = (ms) => {
    markFsTransition(ms);
    ctx.fsPolishUntil = bumpDeadline(ctx.fsPolishUntil || 0, PO_FS_POLISH_WINDOW_MS);
    if (cachedIsShortsRoute) {
      const fbBtn = doc.getElementById?.(PO_SHORTS_FS_BTN_ID);
      if (fbBtn) syncFallbackShortsFsBtnState(fbBtn);
      else ensureShortsFullscreenButton();
      exitNudged = false;
      coldFsReconciled = false;
      cleanupColdFsReconcile();
      cleanupExitDriver();
      clearFsExiting();
      const watchHost = getWatchHost();
      if (watchHost) watchHost.removeAttribute?.('data-ytho-fs-reveal');
      scheduleFsTooltipSweep();
      if (isFn(ctx.syncShortsAfterFullscreen)) {
        ctx.syncShortsAfterFullscreen();
      } else {
        const shortsEl = doc?.querySelector?.('ytd-shorts');
        if (shortsEl) {
          shortsEl.shouldUpdateItemHeight = true;
          if (isFn(win?.requestAnimationFrame)) {
            win.requestAnimationFrame(() => {
              try { shortsEl.updateItemHeight?.(); } catch {}
            });
          }
        }
      }
      return;
    }
    scheduleFsTooltipSweep();
    const host = getWatchHost();
    if (isDocumentFullscreen(doc)) {
      exitNudged = false;
      cleanupExitDriver();
      clearFsExiting();
      if (!host) {
        scheduleColdFsReconcile(100);
        return;
      }
      applyFsRevealAttr(host);
      if (!hasHostFullscreenAttr(host) && getDocFsEl() === doc.documentElement) {
        const mp = doc?.getElementById?.('movie_player') || null;
        const mounted = Boolean(mp && isFn(host.contains) && host.contains(mp));
        scheduleColdFsReconcile(mounted ? 250 : 100);
      }
      return;
    }
    cleanupColdFsReconcile();
    if (!host) {
      coldFsReconciled = false;
      return;
    }
    if (coldFsReconciled) {
      coldFsReconciled = false;
      const ctrl = host.polymerController || host.inst || host;
      if (hasHostFullscreenAttr(host) && isFn(ctrl?.onFullscreenReduxValueUpdate)) {
        try { ctrl.onFullscreenReduxValueUpdate(false); } catch {}
      }
      const mp = doc?.getElementById?.('movie_player') || null;
      if (isFn(mp?.setFauxFullscreen)) {
        try { mp.setFauxFullscreen(false); } catch {}
      }
    }
    if (Date.now() >= (ctx.fsExitUntil || 0)) exitNudged = false;
    ctx.fsExitUntil = bumpDeadline(ctx.fsExitUntil || 0, PO_FS_EXIT_BOOST_MS);
    host.removeAttribute?.('data-ytho-fs-reveal');
    const willDriveResize = Boolean(config.enabled && config.disableHeavyTransitions);
    const needFsExiting = Boolean(config.enabled && config.cssContainment && host.isConnected !== false);
    if (needFsExiting) {
      clearFsExiting();
      fsExitingActive = true;
      host.setAttribute?.('data-ytho-fs-exiting', '1');
    }
    const scheduled = willDriveResize ? scheduleFsExitResizeDriver(host) : false;
    if (needFsExiting && !scheduled) {
      if (isFn(win.requestAnimationFrame)) {
        fsExitingRafId = win.requestAnimationFrame(() => { fsExitingRafId = null; clearFsExiting(); });
      } else {
        scheduleTimeout(clearFsExiting, 16);
      }
    }
  };

  attachFullscreenListeners(doc, config, onFsChange, markFsTransition);
  if (isDocumentFullscreen(doc) && isWatchPathname() && getDocFsEl() === doc.documentElement) {
    const initHost = getWatchHost();
    if (!initHost || !hasHostFullscreenAttr(initHost)) {
      scheduleColdFsReconcile(initHost ? 250 : 100);
    }
  }

  onSharedEvent(win, 'scroll', () => {
    if (fsExitingActive) clearFsExiting();
    if (isDocumentFullscreen(doc) && (win.scrollY || 0) > 20) revealFsWatchContent();
  }, { passive: true });
  onSharedEvent(win, 'wheel', (ev) => {
    if (fsExitingActive) clearFsExiting();
    if (isDocumentFullscreen(doc) && (Number(ev?.deltaY) || 0) > 0) revealFsWatchContent();
  }, { passive: true });
  onSharedEvent(doc, 'yt-engagement-panel-visible-changed', (ev) => {
    if (!isDocumentFullscreen(doc) && !fsExitingActive) return;
    const vis = ev?.detail?.visibility || ev?.target?.getAttribute?.('visibility') || ev?.target?.visibility;
    if (vis === PO_FS_EXPANDED_VIS) revealFsWatchContent();
    else if (fsExitingActive) clearFsExiting();
  }, { capture: true, passive: true });
  onSharedEvent(win, 'yt-action', (ev) => {
    if (!isDocumentFullscreen(doc) && !fsExitingActive) return;
    const actionName = ev?.detail?.actionName;
    if (!actionName) return;
    if (actionName === 'yt-engagement-panel-visible-changed') {
      const args = ev?.detail?.args;
      if ((Array.isArray(args) && args[0]?.visibility === PO_FS_EXPANDED_VIS) || ev?.target?.visibility === PO_FS_EXPANDED_VIS) revealFsWatchContent();
    } else if (PO_FS_PANEL_OPEN_ACTIONS.has(actionName)) {
      revealFsWatchContent();
    }
  }, { capture: true, passive: true });

  function toggleShortsFullscreen(shortsEl, rawTarget) {
    markFsTransition(1500);
    const slide =
      rawTarget.closest('ytd-reel-video-renderer, ytd-reel-video-renderer-cow, .reel-video-in-sequence-new') ||
      shortsEl.querySelector?.('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active], [is-active]');
    const fsBtn =
      slide?.querySelector?.(PO_SHORTS_FS_BTN_SELECTOR) ||
      shortsEl.querySelector?.(PO_SHORTS_FS_BTN_SELECTOR);
    let fsBtnVisible = true;
    if (fsBtn && isFn(fsBtn.getBoundingClientRect)) {
      const r = fsBtn.getBoundingClientRect();
      fsBtnVisible = Boolean(r && (r.width > 0 || r.height > 0));
    }
    if (fsBtn && fsBtnVisible && isFn(fsBtn.click) && !fsBtn.disabled && fsBtn.getAttribute?.('aria-disabled') !== 'true') {
      fsBtn.click();
      return true;
    }
    try {
      const isFs = isDocumentFullscreen(doc);
      if (isFs) {
        const fn = doc.exitFullscreen || doc.webkitExitFullscreen || doc.mozCancelFullScreen;
        if (isFn(fn)) {
          const p = fn.call(doc);
          if (p && isFn(p.catch)) p.catch(() => {});
          return true;
        }
      } else {
        const reqFs = shortsEl?.requestFullscreen || shortsEl?.webkitRequestFullscreen || shortsEl?.mozRequestFullScreen;
        if (isFn(reqFs)) {
          try {
            const p = reqFs.call(shortsEl);
            if (p && isFn(p.catch)) {
              p.catch(() => {
                const fbFn = doc.documentElement?.requestFullscreen || doc.documentElement?.webkitRequestFullscreen || doc.documentElement?.mozRequestFullScreen;
                if (isFn(fbFn)) {
                  const p2 = fbFn.call(doc.documentElement);
                  if (p2 && isFn(p2.catch)) p2.catch(() => {});
                }
              });
            }
            return true;
          } catch {}
        }
        const fbFn = doc.documentElement?.requestFullscreen || doc.documentElement?.webkitRequestFullscreen || doc.documentElement?.mozRequestFullScreen;
        if (isFn(fbFn)) {
          const p = fbFn.call(doc.documentElement);
          if (p && isFn(p.catch)) p.catch(() => {});
          return true;
        }
      }
    } catch {
      // Ignore fullscreen request errors outside valid user activation
    }
    return false;
  }

  function syncFallbackShortsFsBtnState(btn) {
    if (!btn) return;
    const isFs = isDocumentFullscreen(doc);
    const label = isFs ? 'Exit full screen (f)' : 'Full screen (f)';
    btn.setAttribute?.('aria-label', label);
    btn.setAttribute?.('title', label);
    const pathEl = btn.querySelector?.('path');
    if (pathEl) pathEl.setAttribute?.('d', isFs ? PO_SHORTS_FS_EXIT_PATH : PO_SHORTS_FS_ENTER_PATH);
  }

  function ensureShortsFullscreenButton(targetHint = null) {
    if (!config.enabled || !cachedIsShortsRoute || !isFn(doc.createElement)) return null;
    let controls = targetHint && isFn(targetHint.closest)
      ? targetHint.closest('ytd-shorts-player-controls')
      : null;
    if (!controls && isFn(doc.querySelector)) {
      controls =
        doc.querySelector('ytd-reel-video-renderer[is-active] ytd-shorts-player-controls, ytd-reel-video-renderer-cow[is-active] ytd-shorts-player-controls') ||
        doc.querySelector('ytd-shorts-player-controls');
    }
    if (!controls || controls.classList?.contains?.('ytdShortsPlayerControlsIsAdsOverlay')) return null;
    const rightControls = controls.querySelector?.('#right-controls, .ytdShortsPlayerControlsRightControls');
    if (!rightControls) return null;

    const existingWrap = rightControls.querySelector?.(`#${PO_SHORTS_FS_WRAP_ID}`);
    if (rightControls.querySelector?.(PO_SHORTS_FS_NATIVE_SELECTOR)) {
      if (existingWrap && isFn(existingWrap.remove)) existingWrap.remove();
      return null;
    }
    if (existingWrap) {
      const existingBtn = existingWrap.querySelector?.(`#${PO_SHORTS_FS_BTN_ID}`);
      if (existingBtn) syncFallbackShortsFsBtnState(existingBtn);
      return existingBtn || existingWrap;
    }

    const wrap = doc.createElement('div');
    wrap.id = PO_SHORTS_FS_WRAP_ID;
    const btn = doc.createElement('button');
    btn.id = PO_SHORTS_FS_BTN_ID;
    btn.type = 'button';

    if (isFn(doc.createElementNS)) {
      const svg = doc.createElementNS(PO_SVG_NS, 'svg');
      svg.setAttribute?.('viewBox', '0 0 24 24');
      svg.setAttribute?.('width', '24');
      svg.setAttribute?.('height', '24');
      svg.setAttribute?.('aria-hidden', 'true');
      const pathEl = doc.createElementNS(PO_SVG_NS, 'path');
      pathEl.setAttribute?.('fill', 'currentColor');
      svg.appendChild?.(pathEl);
      btn.appendChild?.(svg);
    }

    syncFallbackShortsFsBtnState(btn);
    btn.addEventListener?.('click', (ev) => {
      ev?.preventDefault?.();
      ev?.stopPropagation?.();
      const shortsEl = btn.closest?.('ytd-shorts') || doc.querySelector?.('ytd-shorts');
      if (shortsEl) toggleShortsFullscreen(shortsEl, btn);
    });

    wrap.appendChild?.(btn);
    rightControls.appendChild?.(wrap);
    return btn;
  }

  onSharedEvent(
    doc,
    'dblclick',
    (ev) => {
      if (!config.enabled || !cachedIsShortsRoute || !ev || ev.defaultPrevented) return;
      if (ev.button !== 0 || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
      const rawTarget = unwrapTextNode(ev.target);
      if (!rawTarget || !isFn(rawTarget.closest)) return;
      const shortsEl = rawTarget.closest('ytd-shorts');
      if (!shortsEl) return;
      if (!rawTarget.closest(PO_SHORTS_DBLCLICK_PLAYER_SELECTOR)) return;
      if (rawTarget.closest(PO_SHORTS_DBLCLICK_EXCLUDE_SELECTOR)) return;
      ev.preventDefault?.();
      toggleShortsFullscreen(shortsEl, rawTarget);
    },
    { capture: false, passive: false }
  );

  onSharedEvent(
    doc,
    'pointerover',
    (ev) => {
      if (!config.enabled || !cachedIsShortsRoute) return;
      if (doc.getElementById?.(PO_SHORTS_FS_BTN_ID)) return;
      const now = Date.now();
      if (now - lastShortsFsEnsureTs < 1000) return;
      const t = unwrapTextNode(ev?.target);
      if (!t || !isFn(t.closest)) return;
      const controls =
        t.closest('ytd-shorts-player-controls') ||
        t.closest('ytd-reel-video-renderer, ytd-reel-video-renderer-cow')?.querySelector?.('ytd-shorts-player-controls');
      if (!controls) return;
      lastShortsFsEnsureTs = now;
      ensureShortsFullscreenButton(controls);
    },
    { passive: true }
  );

  onSharedEvent(win, 'yt-navigate-start', () => {
    syncShortsRoute();
    lastShortsFsEnsureTs = 0;
    exitNudged = false;
    coldFsReconciled = false;
    cleanupColdFsReconcile();
    cleanupFsTooltipSweep();
    cleanupExitDriver();
    clearFsExiting();
    cachedWatchHost = null;
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', () => {
    syncShortsRoute();
    if (cachedIsShortsRoute) ensureShortsFullscreenButton();
  }, { passive: true });
  onSharedEvent(win, 'yt-page-data-updated', () => {
    if (cachedIsShortsRoute) ensureShortsFullscreenButton();
  }, { passive: true });

  if (cachedIsShortsRoute) ensureShortsFullscreenButton();
}
