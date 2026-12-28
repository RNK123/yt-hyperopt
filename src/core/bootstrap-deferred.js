import { extractCurrentVideoId, hasAnyKey, isFn, isShortsPath, onSharedEvent } from './dom-helpers.js';
import { installDomWriteDedup } from './dom-write-dedup.js';
import { installDeferredWatchComments } from './polymer-optimizer/watch-comments.js';
import { installDeferredWatchUi } from './polymer-optimizer/watch-ui.js';
import { installDeferredFullscreen } from './polymer-optimizer/fullscreen.js';
import { installDeferredShortsSnap } from './polymer-optimizer/shorts-snap.js';
import { installDeferredShortsLowView } from './polymer-optimizer/shorts-low-view.js';
import { installDeferredSidebarTransition } from './polymer-optimizer/sidebar-transition.js';
import { installDeferredUiAnimations } from './polymer-optimizer/ui-animations.js';
import { installShieldIframeGuard } from './player-shield/iframe-guard.js';
import { createShieldDomRecovery, psCreateStallWatchdog } from './player-shield/dom-recovery.js';
import { plaCreateDeferredWarmups } from './page-load-accelerator/deferred-warmups.js';
import { plaCreateMenuHeightManager } from './page-load-accelerator/menu-height.js';
import { installWatchTurbo } from './watch-turbo.js';
import { installMediaOptimizer } from './media-optimizer.js';
import { installMemoryReclaimer } from './memory-reclaimer.js';
import { installSponsorBlock } from './sponsorblock.js';
import { installFlashbangDefender } from './flashbang-defender.js';
import { installTitleAntiTranslate } from './title-antitranslate.js';
import { installSpaHeapGuard } from './spa-heap-guard.js';
import { installTelemetryCollector } from './telemetry-collector.js';

const BOOT_DEF_WATCH_TURBO_KEYS = new Set(['enabled', 'warpWatchPrefetch', 'warpBrowsePrefetch', 'predictiveWatchUi']);
const HOVER_WAKEUP_EVENTS_DEFAULT = ['pointerover', 'mouseover'];
const INTERACTION_WAKEUP_EVENTS = [
  'pointerdown', 'mousedown',
  'touchstart', 'keydown', 'wheel', 'click', 'submit',
  'fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange',
];
const PHASE_B_WAKEUP_EVENTS = ['scroll', 'wheel', 'click', 'keydown', 'touchstart'];
const isMediaPathname = (p) =>
  p === '/watch' || p.startsWith('/shorts') || p.startsWith('/live') || p.startsWith('/embed');

export function bootHyperOptDeferred(win = globalThis, opts = null) {
  const boot = win?.[Symbol.for('ytho.boot.v1')];
  if (!boot || boot.deferredBooted) return false;
  boot.deferredBooted = true;
  const eager = Boolean(opts?.eager);

  const { ctx, isSubFrame, isBlankSubFrame, domReadyFlushed, playerShield, pageLoad, netPipeline } = boot;
  const { doc, natives, onDomReady } = ctx;

  function scheduleIdleTask(fn, timeoutMs = 1500) {
    if (isFn(natives.requestIdleCallback)) {
      try {
        natives.requestIdleCallback(() => fn(), { timeout: timeoutMs });
        return;
      } catch {}
    }
    if (isFn(natives.setTimeout)) {
      natives.setTimeout(() => fn(), 0);
      return;
    }
    fn();
  }

  function scheduleAfterDomIdle(fn, timeoutMs = 1500) {
    if (domReadyFlushed()) {
      scheduleIdleTask(fn, timeoutMs);
    } else {
      onDomReady(() => scheduleIdleTask(fn, timeoutMs));
    }
  }

  // Lightweight factory attach (zero DOM work at document_idle)
  pageLoad?.attachDeferredWarmups?.(plaCreateDeferredWarmups);
  // A guide response may arrive before Phase B is awakened by user input.
  ctx.onMenuRequired = () => pageLoad?.attachMenuHeightManager?.(plaCreateMenuHeightManager);
  if (eager || isSubFrame) playerShield?.attachIframeGuard?.(installShieldIframeGuard);
  const ensureShieldDomRecovery = !isSubFrame && playerShield
    ? () => {
        playerShield.attachDomRecovery?.(createShieldDomRecovery, psCreateStallWatchdog);
      }
    : null;
  if (ensureShieldDomRecovery) {
    ctx.onShieldWaiting = ensureShieldDomRecovery;
    ctx.onShieldError = ensureShieldDomRecovery;
    if (playerShield.hasPendingWaiting?.() || playerShield.hasPendingError?.()) {
      ensureShieldDomRecovery();
    }
  }
  if (!isBlankSubFrame && !ctx.__ythoDwdInstalled && typeof installDomWriteDedup === 'function') {
    installDomWriteDedup(ctx);
    ctx.__ythoDwdInstalled = true;
  }

  let reclaimerHandle = null;
  let watchTurboHandle = null;
  let mediaHandle = null;
  let spaHandle = null;
  let sbHandle = null;
  let fbHandle = null;
  let titleHandle = null;
  let shortsLowViewHandle = null;
  let telemetryCollectorHandle = null;

  let ensureTelemetryCollector = () => telemetryCollectorHandle;
  if (!isSubFrame) {
    ensureTelemetryCollector = () => {
      if (!telemetryCollectorHandle) {
        telemetryCollectorHandle = installTelemetryCollector(ctx);
        const earlyDiag = boot.drainEarlyDiagEvents?.();
        if (earlyDiag) {
          const stride = earlyDiag.length % 4 === 0 && typeof earlyDiag[3] === 'number' ? 4 : 3;
          for (let i = 0; i < earlyDiag.length; i += stride) {
            telemetryCollectorHandle.recordEvent(earlyDiag[i], earlyDiag[i + 1], earlyDiag[i + 2], stride === 4 ? earlyDiag[i + 3] : undefined);
          }
        }
      }
      return telemetryCollectorHandle;
    };
    ctx.recordDiagEvent = (mod, code, msg, ts) => {
      if (telemetryCollectorHandle) telemetryCollectorHandle.recordEvent(mod, code, msg, ts);
      else boot.bufferEarlyDiagEvent?.(mod, code, msg, ts ?? Date.now());
    };

    const ensureMediaOptimizer = () => {
      if (!mediaHandle) mediaHandle = installMediaOptimizer(ctx);
      return mediaHandle;
    };

    const ensureSponsorBlock = () => {
      if (!sbHandle) sbHandle = installSponsorBlock(ctx);
      return sbHandle;
    };

    const ensureTitleAntiTranslate = () => {
      if (!titleHandle && typeof installTitleAntiTranslate === 'function') {
        titleHandle = installTitleAntiTranslate(ctx);
      }
      return titleHandle;
    };

    let watchTurboInstalled = false;
    let interactionPhaseAInstalled = false;
    let watchUiInstalled = false;
    let disposeInteractionWakeups = null;
    let disposePhaseBWakeups = null;
    let disposeScrollTracker = null;
    const SCROLL_QUIET_MS = 260;
    let activeScrollUntil = 0;
    let lastHoverScrollY = win?.scrollY || 0;

    const ensureWatchTurbo = () => {
      if (watchTurboInstalled) return;
      watchTurboInstalled = true;
      watchTurboHandle = installWatchTurbo(ctx);
      ctx.onAuthConfigReady = () => watchTurboHandle?.warmAuth?.();
      ctx.onPoTokenCaptured = (sid) => watchTurboHandle?.capturePoToken?.(sid);
      watchTurboHandle.warmAuth?.();
      ctx.onXhrHeader = (name, value) => watchTurboHandle?.captureHeaders?.([[name, value]]);
      ctx.isWatchNavActive = () => watchTurboHandle.isWatchNavActive();
      ctx.isShortsNavActive = (videoId) => watchTurboHandle.isShortsNavActive(videoId);
      ctx.onShieldReloadVideo = (videoId) => watchTurboHandle?.invalidateVideo?.(videoId);
      netPipeline?.registerWatchTurbo?.(watchTurboHandle);

      const earlyHints = boot.drainEarlyHints?.();
      if (earlyHints) {
        if (earlyHints.xhrHeaders) watchTurboHandle.captureHeaders?.(earlyHints.xhrHeaders);
        if (earlyHints.poToken) watchTurboHandle.capturePoToken?.(earlyHints.poToken);
        if (earlyHints.watchTargetHint) {
          ensureSponsorBlock().prefetchForVideo(earlyHints.watchTargetHint);
        }
      }
    };

    const installWatchUiNow = () => {
      if (watchUiInstalled || ctx.__ythoWatchUiInstalled) {
        watchUiInstalled = true;
        if (typeof installDeferredWatchComments === 'function') installDeferredWatchComments(ctx);
        return;
      }
      const fn = isFn(ctx.installWatchUi)
        ? ctx.installWatchUi
        : (typeof installDeferredWatchUi === 'function' ? () => installDeferredWatchUi(ctx) : null);
      if (typeof fn === 'function') {
        watchUiInstalled = true;
        fn();
      }
      if (typeof installDeferredWatchComments === 'function') installDeferredWatchComments(ctx);
    };

    const SLICE_BUDGET_MS = 2;
    const nowPerfMs = () => (isFn(win?.performance?.now) ? win.performance.now() : Date.now());
    const scheduleNextSlice = (fn) => {
      if (isFn(natives.setTimeout)) {
        const rem = activeScrollUntil - Date.now();
        natives.setTimeout(fn, rem > 0 ? rem : 0);
      } else {
        scheduleIdleTask(fn, 100);
      }
    };

    const phaseASteps = [
      () => ensureWatchTurbo(),
      () => {
        if (ensureShieldDomRecovery && ctx.config?.enabled && ctx.config?.proactiveAdShield) {
          ensureShieldDomRecovery();
        }
        if (isMediaPathname(win.location?.pathname || '')) {
          ensureMediaOptimizer();
        }
      },
      () => {
        if (!fbHandle) fbHandle = installFlashbangDefender(ctx);
      },
      () => {
        if (ctx.config?.enabled && ctx.config?.disableAutoTranslateTitles) {
          ensureTitleAntiTranslate();
        }
      },
      () => {
        // Install fullscreen before watch-ui so watch-ui's !ctx.__ythoFsInstalled listener dedup triggers.
        if (typeof installDeferredFullscreen === 'function') {
          installDeferredFullscreen(ctx);
        }
      },
      () => installWatchUiNow(),
      () => {
        if (typeof installDeferredShortsSnap === 'function') {
          installDeferredShortsSnap(ctx);
        }
        if (ctx.config?.enabled && ctx.config?.hideLowViewRecs && typeof installDeferredShortsLowView === 'function') {
          shortsLowViewHandle = installDeferredShortsLowView(ctx);
        }
      },
    ];
    let phaseAStepIdx = 0;
    let phaseASlicePending = false;

    const drainPhaseASteps = (sync = false, hoverOnly = false) => {
      if (sync || eager || !isFn(natives.setTimeout)) {
        phaseASlicePending = false;
        while (phaseAStepIdx < phaseASteps.length) {
          phaseASteps[phaseAStepIdx++]();
        }
        return;
      }
      const scrollRem = activeScrollUntil - Date.now();
      if (scrollRem > 0) {
        if (!phaseASlicePending) {
          phaseASlicePending = true;
          natives.setTimeout(() => {
            phaseASlicePending = false;
            drainPhaseASteps(false, hoverOnly);
          }, scrollRem);
        }
        return;
      }
      if (hoverOnly) {
        if (phaseAStepIdx === 0) phaseASteps[phaseAStepIdx++]();
        if (phaseAStepIdx < phaseASteps.length && !phaseASlicePending) {
          phaseASlicePending = true;
          scheduleNextSlice(() => {
            phaseASlicePending = false;
            drainPhaseASteps(false, false);
          });
        }
        return;
      }
      const start = nowPerfMs();
      while (phaseAStepIdx < phaseASteps.length) {
        phaseASteps[phaseAStepIdx++]();
        if (phaseAStepIdx < phaseASteps.length && nowPerfMs() - start >= SLICE_BUDGET_MS) {
          if (!phaseASlicePending) {
            phaseASlicePending = true;
            scheduleNextSlice(() => {
              phaseASlicePending = false;
              drainPhaseASteps(false, false);
            });
          }
          return;
        }
      }
    };

    const ensureInteractionPhaseA = (opts) => {
      const sync = Boolean(opts && opts.sync === true);
      const hover = Boolean(opts && opts.hover === true);
      if (interactionPhaseAInstalled) {
        if (sync && phaseAStepIdx < phaseASteps.length) drainPhaseASteps(true, false);
        return;
      }
      interactionPhaseAInstalled = true;
      if (disposeInteractionWakeups) {
        disposeInteractionWakeups();
        disposeInteractionWakeups = null;
      }
      drainPhaseASteps(sync, hover);
    };

    let phaseBInstalled = false;
    const phaseBSteps = [
      () => ensureMediaOptimizer(),
      () => pageLoad?.attachMenuHeightManager?.(plaCreateMenuHeightManager),
      () => playerShield?.attachDomRecovery?.(createShieldDomRecovery, psCreateStallWatchdog),
      () => {
        if (!isBlankSubFrame && !reclaimerHandle) {
          reclaimerHandle = installMemoryReclaimer(ctx);
        }
      },
      () => ensureSponsorBlock(),
      () => {
        if (!spaHandle) {
          spaHandle = installSpaHeapGuard(ctx, reclaimerHandle);
        }
      },
      () => ensureTelemetryCollector(),
    ];
    let phaseBStepIdx = 0;
    let phaseBSlicePending = false;

    const drainPhaseBSteps = (sync = false) => {
      if (sync || eager || !isFn(natives.setTimeout)) {
        phaseBSlicePending = false;
        while (phaseBStepIdx < phaseBSteps.length) {
          phaseBSteps[phaseBStepIdx++]();
        }
        return;
      }
      const scrollRem = activeScrollUntil - Date.now();
      if (scrollRem > 0) {
        if (!phaseBSlicePending) {
          phaseBSlicePending = true;
          natives.setTimeout(() => {
            phaseBSlicePending = false;
            drainPhaseBSteps(false);
          }, scrollRem);
        }
        return;
      }
      const start = nowPerfMs();
      while (phaseBStepIdx < phaseBSteps.length) {
        phaseBSteps[phaseBStepIdx++]();
        if (phaseBStepIdx < phaseBSteps.length && nowPerfMs() - start >= SLICE_BUDGET_MS) {
          if (!phaseBSlicePending) {
            phaseBSlicePending = true;
            scheduleNextSlice(() => {
              phaseBSlicePending = false;
              drainPhaseBSteps(false);
            });
          }
          return;
        }
      }
    };

    const ensurePhaseB = (opts) => {
      const sync = Boolean(opts && opts.sync === true);
      if (phaseBInstalled) {
        if (sync) {
          ensureInteractionPhaseA({ sync: true });
          if (phaseBStepIdx < phaseBSteps.length) drainPhaseBSteps(true);
        }
        return;
      }
      phaseBInstalled = true;
      if (disposePhaseBWakeups) {
        disposePhaseBWakeups();
        disposePhaseBWakeups = null;
      }
      if (disposeScrollTracker) {
        disposeScrollTracker();
        disposeScrollTracker = null;
      }
      ensureInteractionPhaseA({ sync });
      drainPhaseBSteps(sync);
    };

    const pathname = win.location?.pathname || '';
    const isShortsRoute = isShortsPath(pathname);
    const isMediaRoute =
      Boolean(extractCurrentVideoId(win.location?.href)) || isMediaPathname(pathname);
    const isColdWatchRoute =
      isMediaRoute && !isShortsRoute && !eager && !boot.wasCompleteAtBoot && doc?.readyState !== 'complete';
    if (ensureShieldDomRecovery && isMediaRoute && !isShortsRoute && ctx.config?.enabled && ctx.config?.proactiveAdShield) {
      ensureShieldDomRecovery();
    }
    if (isMediaRoute || eager) {
      if (isColdWatchRoute) {
        let mediaStagedDone = false;
        let mediaStageTimer = null;
        const runStagedMediaOptimizer = () => {
          if (mediaStagedDone) return;
          mediaStagedDone = true;
          if (mediaStageTimer !== null && isFn(natives.clearTimeout)) {
            try { natives.clearTimeout(mediaStageTimer); } catch {}
            mediaStageTimer = null;
          }
          try { doc?.removeEventListener?.('playing', onMediaStageReady, true); } catch {}
          try { doc?.removeEventListener?.('loadeddata', onMediaStageReady, true); } catch {}
          ensureMediaOptimizer();
        };
        const onMediaStageReady = (ev) => {
          const targetEl = ev?.target;
          if (targetEl?.tagName && targetEl.tagName !== 'VIDEO') return;
          if (isFn(targetEl?.closest) && targetEl.closest('#inline-preview-player')) return;
          runStagedMediaOptimizer();
        };
        if (doc && isFn(doc.addEventListener)) {
          doc.addEventListener('playing', onMediaStageReady, { capture: true, passive: true });
          doc.addEventListener('loadeddata', onMediaStageReady, { capture: true, passive: true });
        }
        if (isFn(natives.setTimeout)) {
          mediaStageTimer = natives.setTimeout(runStagedMediaOptimizer, 2500);
        } else {
          runStagedMediaOptimizer();
        }
      } else if (domReadyFlushed() || isMediaRoute) {
        ensureMediaOptimizer();
      } else {
        onDomReady(() => {
          ensureMediaOptimizer();
        });
      }
    }

    ctx.onWatchTargetHint = (videoId) => ensureSponsorBlock().prefetchForVideo(videoId);
    ctx.onBeforeReset = () => watchTurboHandle?.pruneExpiredCaches?.(true);
    ctx.onMemoryPurge = (info) => {
      mediaHandle?.trimNow?.(Boolean(info?.hidden));
      watchTurboHandle?.pruneExpiredCaches?.(false);
    };

    if (eager) {
      ensureInteractionPhaseA();
      if (typeof installDeferredSidebarTransition === 'function') installDeferredSidebarTransition(ctx);
      if (typeof installDeferredUiAnimations === 'function') installDeferredUiAnimations(ctx);
    } else {
      if ((doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement) && typeof installDeferredFullscreen === 'function') {
        installDeferredFullscreen(ctx);
      }
      // Slice non-critical deferred installs off the initial document_idle turn (keep attachDomRecovery sync above).
      const coldSteps = [];
      if (playerShield?.attachIframeGuard) coldSteps.push(() => playerShield.attachIframeGuard(installShieldIframeGuard));
      if (isMediaRoute && !isShortsRoute && !watchUiInstalled && !ctx.__ythoWatchUiInstalled) {
        if (ctx.fsPolishUntil === undefined) ctx.fsPolishUntil = 0;
        coldSteps.push(() => installWatchUiNow());
      }
      if (isShortsRoute && typeof installDeferredShortsSnap === 'function') coldSteps.push(() => installDeferredShortsSnap(ctx));
      if (typeof installDeferredSidebarTransition === 'function') coldSteps.push(() => installDeferredSidebarTransition(ctx));
      if (typeof installDeferredUiAnimations === 'function') coldSteps.push(() => installDeferredUiAnimations(ctx));
      if (isShortsRoute && ctx.config?.enabled && ctx.config?.hideLowViewRecs && typeof installDeferredShortsLowView === 'function') {
        coldSteps.push(() => { if (!shortsLowViewHandle) shortsLowViewHandle = installDeferredShortsLowView(ctx); });
      }
      if (coldSteps.length > 0) {
        let coldIdx = 0;
        const drainColdSteps = () => {
          if (coldIdx >= coldSteps.length) return;
          coldSteps[coldIdx++]();
          if (coldIdx < coldSteps.length) scheduleNextSlice(drainColdSteps);
        };
        if (isFn(natives.setTimeout)) scheduleNextSlice(drainColdSteps);
        else while (coldIdx < coldSteps.length) coldSteps[coldIdx++]();
      }
      if (isFn(win?.addEventListener)) {
        const captureOpts = { capture: true, passive: true };
        let hoverWakeTimer = null;
        let asyncPhaseATimer = null;
        const isNavOrPlaybackIntent = (ev) => {
          if (!ev || ev.type === 'yt-navigate-start') return true;
          if (ev.type === 'keydown') {
            const k = ev.key;
            if (
              k !== 'Enter' &&
              k !== ' ' &&
              k !== 'Spacebar' &&
              k !== 'k' &&
              k !== 'K' &&
              k !== 'j' &&
              k !== 'J' &&
              k !== 'l' &&
              k !== 'L' &&
              k !== 'ArrowLeft' &&
              k !== 'ArrowRight'
            ) {
              return false;
            }
          }
          const target = ev.target;
          if (!target || !isFn(target.closest)) return true;
          if (
            target.closest(
              '#guide-button, .ytp-size-button, .ytp-miniplayer-button, .ytp-settings-button, .ytp-subtitles-button, .ytp-autonav-toggle-button, .ytp-fullscreen-button, .ytp-mute-button, ytd-searchbox, #search-icon-legacy, ytd-topbar-menu-button-renderer, ytd-notification-topbar-button-renderer, ytd-menu-renderer'
            )
          ) {
            return false;
          }
          if (ev.type === 'keydown') return true;
          return Boolean(
            target.closest(
              'a[href], ytd-thumbnail, yt-thumbnail-view-model, ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, yt-lockup-view-model, ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer, ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer, #logo, ytd-topbar-logo-renderer, video, .html5-video-container, .ytp-play-button, .ytp-progress-bar-container, .ytp-cued-thumbnail-overlay, .ytp-large-play-button, .ytp-next-button, .ytp-prev-button'
            )
          );
        };
        const onFirstInteraction = (ev) => {
          if (hoverWakeTimer !== null && isFn(natives.clearTimeout)) {
            try { natives.clearTimeout(hoverWakeTimer); } catch {}
            hoverWakeTimer = null;
          }
          const evType = ev?.type;
          const isGuideToggle =
            (evType === 'click' ||
              evType === 'pointerdown' ||
              evType === 'mousedown' ||
              evType === 'touchstart' ||
              (evType === 'keydown' && (ev?.key === 'Enter' || ev?.key === ' ' || ev?.key === 'Spacebar'))) &&
            Boolean(isFn(ev?.target?.closest) && ev.target.closest('#guide-button'));
          if (isGuideToggle) {
            ctx.notifySidebarTransition?.(600);
          }
          if (isNavOrPlaybackIntent(ev)) {
            if (asyncPhaseATimer !== null && isFn(natives.clearTimeout)) {
              try { natives.clearTimeout(asyncPhaseATimer); } catch {}
              asyncPhaseATimer = null;
            }
            ensureInteractionPhaseA({ sync: true });
            return;
          }
          if (interactionPhaseAInstalled || asyncPhaseATimer !== null) return;
          if (isFn(natives.setTimeout)) {
            asyncPhaseATimer = natives.setTimeout(() => {
              asyncPhaseATimer = null;
              ensureInteractionPhaseA({ sync: false });
            }, isGuideToggle ? 300 : 0);
          } else {
            ensureInteractionPhaseA({ sync: false });
          }
        };
        const onHoverInteraction = () => {
          if (interactionPhaseAInstalled) return;
          const curScrollY = win?.scrollY || 0;
          if (curScrollY !== lastHoverScrollY) {
            lastHoverScrollY = curScrollY;
            const until = Date.now() + SCROLL_QUIET_MS;
            if (until > activeScrollUntil) activeScrollUntil = until;
          }
          const rem = activeScrollUntil - Date.now();
          if (rem > 0 && isFn(natives.setTimeout)) {
            if (hoverWakeTimer !== null) return;
            const waitHoverQuiet = () => {
              hoverWakeTimer = null;
              if (interactionPhaseAInstalled) return;
              const nextRem = activeScrollUntil - Date.now();
              if (nextRem > 0) {
                hoverWakeTimer = natives.setTimeout(waitHoverQuiet, nextRem);
                return;
              }
              ensureInteractionPhaseA({ hover: true });
            };
            hoverWakeTimer = natives.setTimeout(waitHoverQuiet, rem);
            return;
          }
          ensureInteractionPhaseA({ hover: true });
        };
        for (let i = 0; i < INTERACTION_WAKEUP_EVENTS.length; i++) {
          win.addEventListener(INTERACTION_WAKEUP_EVENTS[i], onFirstInteraction, captureOpts);
        }
        const hoverWakeupEvents = isFn(win?.PointerEvent) ? ['pointerover'] : HOVER_WAKEUP_EVENTS_DEFAULT;
        for (let i = 0; i < hoverWakeupEvents.length; i++) {
          win.addEventListener(hoverWakeupEvents[i], onHoverInteraction, captureOpts);
        }
        onSharedEvent(win, 'yt-navigate-start', onFirstInteraction, captureOpts);
        disposeInteractionWakeups = () => {
          if (hoverWakeTimer !== null && isFn(natives.clearTimeout)) {
            try { natives.clearTimeout(hoverWakeTimer); } catch {}
            hoverWakeTimer = null;
          }
          for (let i = 0; i < INTERACTION_WAKEUP_EVENTS.length; i++) {
            try { win.removeEventListener?.(INTERACTION_WAKEUP_EVENTS[i], onFirstInteraction, captureOpts); } catch {}
          }
          for (let i = 0; i < hoverWakeupEvents.length; i++) {
            try { win.removeEventListener?.(hoverWakeupEvents[i], onHoverInteraction, captureOpts); } catch {}
          }
        };
      }
      const armWatchTurboEarly = () => {
        if (watchTurboInstalled) return;
        if (isShortsRoute) {
          ensureWatchTurbo();
          if (ctx.config?.enabled && ctx.config?.disableAutoTranslateTitles) {
            scheduleIdleTask(() => ensureTitleAntiTranslate(), 1000);
          }
          return;
        }
        const launch = () => {
          const steps = [
            () => {
              if (!watchTurboInstalled) ensureWatchTurbo();
            },
            () => installWatchUiNow(),
            () => {
              if (ctx.config?.enabled && ctx.config?.disableAutoTranslateTitles) {
                ensureTitleAntiTranslate();
              }
            },
          ];
          if (!isFn(natives.setTimeout)) {
            for (let i = 0; i < steps.length; i++) steps[i]();
            return;
          }
          let idx = 0;
          const runStep = () => {
            const start = nowPerfMs();
            while (idx < steps.length) {
              steps[idx++]();
              if (idx < steps.length && nowPerfMs() - start >= SLICE_BUDGET_MS) {
                scheduleNextSlice(runStep);
                return;
              }
            }
          };
          runStep();
        };
        const isColdLoad = !boot.wasCompleteAtBoot && doc?.readyState !== 'complete';
        if (isColdLoad) {
          let armed = false;
          let fallbackTimer = null;
          const onReadyToSchedule = () => {
            if (armed) return;
            armed = true;
            if (fallbackTimer != null && isFn(natives.clearTimeout)) {
              try { natives.clearTimeout(fallbackTimer); } catch {}
              fallbackTimer = null;
            }
            try { win?.removeEventListener?.('load', onReadyToSchedule); } catch {}
            try { doc?.removeEventListener?.('playing', onWatchMediaReady, true); } catch {}
            try { doc?.removeEventListener?.('loadeddata', onWatchMediaReady, true); } catch {}
            scheduleIdleTask(launch, 1000);
          };
          const onWatchMediaReady = (ev) => {
            const targetEl = ev?.target;
            if (targetEl?.tagName && targetEl.tagName !== 'VIDEO') return;
            if (isFn(targetEl?.closest) && targetEl.closest('#inline-preview-player')) return;
            onReadyToSchedule();
          };
          if (isColdWatchRoute) {
            if (doc && isFn(doc.addEventListener)) {
              doc.addEventListener('playing', onWatchMediaReady, { capture: true, passive: true });
              doc.addEventListener('loadeddata', onWatchMediaReady, { capture: true, passive: true });
            }
            if (isFn(natives.setTimeout)) {
              fallbackTimer = natives.setTimeout(onReadyToSchedule, 2500);
            } else {
              onReadyToSchedule();
            }
            return;
          }
          if (isFn(win?.addEventListener)) {
            win.addEventListener('load', onReadyToSchedule, { once: true, passive: true });
          }
          if (win?.location?.pathname === '/' && isFn(win?.addEventListener)) {
            // cold home: wait for window load (interaction wakeups remain instant)
            if (isFn(natives.setTimeout)) fallbackTimer = natives.setTimeout(onReadyToSchedule, 4000);
          } else if (isFn(natives.setTimeout)) {
            fallbackTimer = natives.setTimeout(onReadyToSchedule, 900);
          } else {
            onReadyToSchedule();
          }
          return;
        }
        if (isFn(natives.setTimeout)) {
          natives.setTimeout(launch, 10);
        } else {
          launch();
        }
      };
      if (domReadyFlushed() || boot.wasCompleteAtBoot || doc?.readyState === 'interactive' || doc?.readyState === 'complete') {
        armWatchTurboEarly();
      } else {
        onDomReady(armWatchTurboEarly);
      }
    }

    if (isFn(win?.addEventListener)) {
      const phaseBOpts = { capture: true, passive: true };
      const onScrollActivity = () => {
        activeScrollUntil = Date.now() + SCROLL_QUIET_MS;
        lastHoverScrollY = win?.scrollY || 0;
      };
      win.addEventListener('scroll', onScrollActivity, phaseBOpts);
      win.addEventListener('wheel', onScrollActivity, phaseBOpts);
      disposeScrollTracker = () => {
        try { win.removeEventListener?.('scroll', onScrollActivity, phaseBOpts); } catch {}
        try { win.removeEventListener?.('wheel', onScrollActivity, phaseBOpts); } catch {}
      };
      const onPhaseBWakeup = () => {
        if (disposePhaseBWakeups) {
          disposePhaseBWakeups();
          disposePhaseBWakeups = null;
        }
        if (isFn(natives.setTimeout)) {
          const waitScrollQuiet = () => {
            if (phaseBInstalled) return;
            const rem = activeScrollUntil - Date.now();
            if (rem > 0) {
              natives.setTimeout(waitScrollQuiet, rem);
              return;
            }
            scheduleIdleTask(ensurePhaseB, 1200);
          };
          natives.setTimeout(waitScrollQuiet, 60);
        } else {
          ensurePhaseB();
        }
      };
      for (let i = 0; i < PHASE_B_WAKEUP_EVENTS.length; i++) {
        win.addEventListener(PHASE_B_WAKEUP_EVENTS[i], onPhaseBWakeup, phaseBOpts);
      }
      disposePhaseBWakeups = () => {
        for (let i = 0; i < PHASE_B_WAKEUP_EVENTS.length; i++) {
          try { win.removeEventListener?.(PHASE_B_WAKEUP_EVENTS[i], onPhaseBWakeup, phaseBOpts); } catch {}
        }
      };
      onSharedEvent(win, 'pagehide', () => ensurePhaseB({ sync: true }), { passive: true });
    }
    if (doc && isFn(doc.addEventListener)) {
      onSharedEvent(doc, 'visibilitychange', () => {
        if (doc.hidden === true) ensurePhaseB({ sync: true });
      }, { passive: true });
    }

    const deferredBootAt = Date.now();
    let initialNavDone = Boolean(boot.wasCompleteAtBoot);
    const markInitialNavDone = () => {
      initialNavDone = true;
    };
    onSharedEvent(win, 'yt-navigate-finish', markInitialNavDone, { passive: true });
    if (!initialNavDone) {
      const armInitialNavTimer = () => {
        if (isFn(natives.setTimeout)) {
          natives.setTimeout(markInitialNavDone, 500);
        } else {
          markInitialNavDone();
        }
      };
      if (doc?.readyState === 'complete') {
        armInitialNavTimer();
      } else if (isFn(win?.addEventListener)) {
        win.addEventListener('load', armInitialNavTimer, { once: true, passive: true });
      }
    }
    onSharedEvent(win, 'yt-navigate-start', () => {
      const isShortsNav = (win.location?.pathname || '').startsWith('/shorts/');
      if (!isShortsNav && !initialNavDone && Date.now() - deferredBootAt <= 3000) return;
      initialNavDone = true;
      ensureInteractionPhaseA();
      ensurePhaseB();
    }, { passive: true });

    // On media routes, stage SponsorBlock once video data actually loads/plays so cold-watch boot stays lean;
    // heavy Phase B modules (reclaimer, heap guard, telemetry, menu heights, dom recovery) are 100% event-driven.
    // In eager mode (Node ESM bootHyperOpt), preserve immediate DOM-idle SponsorBlock & complete-at-boot Phase B.
    if (eager) {
      if (isMediaRoute) {
        scheduleAfterDomIdle(() => ensureSponsorBlock(), 1500);
      }
      if (boot.wasCompleteAtBoot) {
        scheduleIdleTask(ensurePhaseB, 1500);
      }
    } else if (isMediaRoute && ctx.config?.enabled && doc && isFn(doc.addEventListener)) {
      let sbArmed = false;
      let passivePhaseBArmed = false;
      const armPassiveWatchPhaseB = () => {
        if (passivePhaseBArmed || phaseBInstalled) return;
        passivePhaseBArmed = true;
        const scheduleQuietPhaseB = () => {
          if (phaseBInstalled) return;
          if (isFn(natives.setTimeout)) {
            const waitQuiet = () => {
              if (phaseBInstalled) return;
              const rem = activeScrollUntil - Date.now();
              if (rem > 0) {
                natives.setTimeout(waitQuiet, rem);
                return;
              }
              scheduleIdleTask(ensurePhaseB, 1500);
            };
            natives.setTimeout(waitQuiet, 5000);
          }
        };
        if (doc.readyState === 'complete') {
          scheduleQuietPhaseB();
        } else if (isFn(win?.addEventListener)) {
          win.addEventListener('load', scheduleQuietPhaseB, { once: true, passive: true });
        }
      };
      const onMediaReady = (ev) => {
        const targetEl = ev?.target;
        if (targetEl?.tagName && targetEl.tagName !== 'VIDEO') return;
        if (isFn(targetEl?.closest) && targetEl.closest('#inline-preview-player')) return;
        if (!sbArmed && ctx.config?.sponsorBlock) {
          sbArmed = true;
          scheduleIdleTask(() => ensureSponsorBlock(), 800);
        }
        if (ev?.type === 'playing' || !ctx.config?.sponsorBlock) {
          try { doc.removeEventListener('playing', onMediaReady, true); } catch {}
          try { doc.removeEventListener('loadeddata', onMediaReady, true); } catch {}
          try { doc.removeEventListener('loadedmetadata', onMediaReady, true); } catch {}
        }
        if (ev?.type === 'playing') {
          armPassiveWatchPhaseB();
        }
      };
      doc.addEventListener('playing', onMediaReady, { capture: true, passive: true });
      if (ctx.config?.sponsorBlock) {
        doc.addEventListener('loadeddata', onMediaReady, { capture: true, passive: true });
        doc.addEventListener('loadedmetadata', onMediaReady, { capture: true, passive: true });
        scheduleAfterDomIdle(() => {
          if (!sbArmed && ctx.config?.enabled && ctx.config?.sponsorBlock) {
            sbArmed = true;
            ensureSponsorBlock();
          }
        }, 1500);
      }
    }

    boot.registerDeferred({
      onConfigUpdate(changedKeys) {
        if (hasAnyKey(changedKeys, BOOT_DEF_WATCH_TURBO_KEYS)) watchTurboHandle?.updateConfig?.();
        mediaHandle?.updateConfig?.(changedKeys);
        reclaimerHandle?.updateConfig(changedKeys);
        sbHandle?.updateConfig(changedKeys);
        fbHandle?.updateConfig(changedKeys);
        if (titleHandle) {
          titleHandle.updateConfig(changedKeys);
        } else if (ctx.config?.enabled && ctx.config?.disableAutoTranslateTitles) {
          ensureTitleAntiTranslate();
        }
        if (shortsLowViewHandle) {
          shortsLowViewHandle.updateConfig(changedKeys);
        } else if (ctx.config?.enabled && ctx.config?.hideLowViewRecs && typeof installDeferredShortsLowView === 'function') {
          shortsLowViewHandle = installDeferredShortsLowView(ctx);
        }
      },
      purgeNow() {
        ensurePhaseB({ sync: true });
        reclaimerHandle?.purgeNow();
        mediaHandle?.trimNow?.(Boolean(doc?.hidden));
        watchTurboHandle?.pruneExpiredCaches?.(true);
      },
      hardReloadPreservingTime() {
        ensurePhaseB();
        spaHandle?.hardReloadPreservingTime();
      },
      isResetArmed() {
        ensurePhaseB();
        return spaHandle ? spaHandle.isResetArmed() : false;
      },
      ensureTelemetryCollector,
      hasFlashbang() {
        return Boolean(fbHandle);
      },
    });

    return true;
  } else {
    let subPhaseBInstalled = false;
    const ensureSubPhaseB = () => {
      if (subPhaseBInstalled) return;
      subPhaseBInstalled = true;
      pageLoad?.attachMenuHeightManager?.(plaCreateMenuHeightManager);
      playerShield?.attachDomRecovery?.(createShieldDomRecovery, psCreateStallWatchdog);
      if (!isBlankSubFrame && !reclaimerHandle) {
        reclaimerHandle = installMemoryReclaimer(ctx);
      }
    };
    if (isFn(win?.addEventListener)) {
      onSharedEvent(win, 'pagehide', () => ensureSubPhaseB(), { passive: true });
    }
    if (doc && isFn(doc.addEventListener)) {
      onSharedEvent(doc, 'visibilitychange', () => {
        if (doc.hidden === true) ensureSubPhaseB();
      }, { passive: true });
    }

    boot.registerDeferred({
      onConfigUpdate(changedKeys) {
        reclaimerHandle?.updateConfig(changedKeys);
      },
      purgeNow() {
        ensureSubPhaseB();
        reclaimerHandle?.purgeNow();
      },
      hardReloadPreservingTime() {},
      isResetArmed() {
        return false;
      },
      ensureTelemetryCollector,
      hasFlashbang() {
        return false;
      },
    });
  }

  return true;
}
