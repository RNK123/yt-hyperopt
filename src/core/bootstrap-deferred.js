import { extractCurrentVideoId, hasAnyKey, isFn, onSharedEvent } from './dom-helpers.js';
import { installDeferredWatchUi } from './polymer-optimizer/watch-ui.js';
import { installDeferredFullscreen } from './polymer-optimizer/fullscreen.js';
import { installDeferredShortsSnap } from './polymer-optimizer/shorts-snap.js';
import { installShieldIframeGuard } from './player-shield/iframe-guard.js';
import { createShieldDomRecovery, psCreateStallWatchdog } from './player-shield/dom-recovery.js';
import { plaCreateDeferredWarmups } from './page-load-accelerator/deferred-warmups.js';
import { plaCreateMenuHeightManager } from './page-load-accelerator/menu-height.js';
import { installWatchTurbo } from './watch-turbo.js';
import { installMediaOptimizer } from './media-optimizer.js';
import { installMemoryReclaimer } from './memory-reclaimer.js';
import { installSponsorBlock } from './sponsorblock.js';
import { installFlashbangDefender } from './flashbang-defender.js';
import { installSpaHeapGuard } from './spa-heap-guard.js';
import { installTelemetryCollector } from './telemetry-collector.js';

const BOOT_DEF_WATCH_TURBO_KEYS = new Set(['enabled', 'warpWatchPrefetch', 'warpBrowsePrefetch', 'predictiveWatchUi']);
const PHASE_B_SETTLE_MS = 3200;

export function bootHyperOptDeferred(win = globalThis) {
  const boot = win?.[Symbol.for('ytho.boot.v1')];
  if (!boot || boot.deferredBooted) return false;
  boot.deferredBooted = true;

  const { ctx, isSubFrame, isBlankSubFrame, domReadyFlushed, playerShield, pageLoad, netPipeline } = boot;
  const { doc, natives, onDomReady } = ctx;

  function scheduleIdleTask(fn, timeoutMs = 1500) {
    if (isFn(natives.requestIdleCallback)) {
      try {
        natives.requestIdleCallback(() => fn(), { timeout: timeoutMs });
        return;
      } catch {}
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

  function scheduleAfterLoadSettleIdle(fn, settleMs = PHASE_B_SETTLE_MS, idleTimeoutMs = 1500) {
    if (boot.wasCompleteAtBoot) {
      scheduleIdleTask(fn, idleTimeoutMs);
      return;
    }
    const armSettle = () => {
      if (isFn(natives.setTimeout)) {
        natives.setTimeout(() => scheduleIdleTask(fn, idleTimeoutMs), settleMs);
      } else {
        scheduleIdleTask(fn, idleTimeoutMs);
      }
    };
    if (doc?.readyState === 'complete') {
      armSettle();
    } else if (isFn(win?.addEventListener)) {
      win.addEventListener('load', armSettle, { once: true, passive: true });
    } else {
      scheduleAfterDomIdle(fn, idleTimeoutMs);
    }
  }

  // Lightweight factory attach (zero DOM work at document_idle)
  pageLoad?.attachDeferredWarmups?.(plaCreateDeferredWarmups);
  playerShield?.attachIframeGuard?.(installShieldIframeGuard);

  let reclaimerHandle = null;
  let watchTurboHandle = null;
  let mediaHandle = null;
  let spaHandle = null;
  let sbHandle = null;
  let fbHandle = null;
  let telemetryCollectorHandle = null;

  let ensureTelemetryCollector = () => telemetryCollectorHandle;
  if (!isSubFrame) {
    ensureTelemetryCollector = () => {
      if (!telemetryCollectorHandle) {
        telemetryCollectorHandle = installTelemetryCollector(ctx);
        const earlyDiag = boot.drainEarlyDiagEvents?.();
        if (earlyDiag) {
          for (let i = 0; i < earlyDiag.length; i += 3) {
            telemetryCollectorHandle.recordEvent(earlyDiag[i], earlyDiag[i + 1], earlyDiag[i + 2]);
          }
        }
      }
      return telemetryCollectorHandle;
    };
    ctx.recordDiagEvent = (mod, code, msg) => {
      if (telemetryCollectorHandle) {
        telemetryCollectorHandle.recordEvent(mod, code, msg);
      } else {
        boot.bufferEarlyDiagEvent?.(mod, code, msg);
      }
    };

    // Phase A (immediate): critical SPA interceptors + FlashBang + media optimizer
    watchTurboHandle = installWatchTurbo(ctx);
    ctx.onAuthConfigReady = () => watchTurboHandle?.warmAuth?.();
    ctx.onWatchCommentsHint = (wnObj) => watchTurboHandle?.prefetchWatchComments?.(wnObj);
    ctx.onPoTokenCaptured = (sid) => watchTurboHandle?.capturePoToken?.(sid);
    watchTurboHandle.warmAuth?.();
    ctx.onXhrHeader = (name, value) => watchTurboHandle?.captureHeaders?.([[name, value]]);
    ctx.isWatchNavActive = () => watchTurboHandle.isWatchNavActive();
    ctx.isShortsNavActive = (videoId) => watchTurboHandle.isShortsNavActive(videoId);
    netPipeline?.registerWatchTurbo?.(watchTurboHandle);

    const earlyHints = boot.drainEarlyHints?.();
    if (earlyHints) {
      if (earlyHints.xhrHeaders) watchTurboHandle.captureHeaders?.(earlyHints.xhrHeaders);
      if (earlyHints.poToken) watchTurboHandle.capturePoToken?.(earlyHints.poToken);
      if (earlyHints.commentsHint) {
        // Never fire /next synchronously at document_idle; gate on load + flexy visible + idle
        if (isFn(pageLoad?.deferWatchCommentsHint)) {
          pageLoad.deferWatchCommentsHint(earlyHints.commentsHint);
        } else {
          scheduleAfterDomIdle(() => watchTurboHandle?.prefetchWatchComments?.(earlyHints.commentsHint), 2500);
        }
      }
    }

    const ensureMediaOptimizer = () => {
      if (!mediaHandle) mediaHandle = installMediaOptimizer(ctx);
      return mediaHandle;
    };

    const ensureSponsorBlock = () => {
      if (!sbHandle) sbHandle = installSponsorBlock(ctx);
      return sbHandle;
    };

    let phaseBInstalled = false;
    const ensurePhaseB = () => {
      if (phaseBInstalled) return;
      phaseBInstalled = true;
      ensureMediaOptimizer();
      pageLoad?.attachMenuHeightManager?.(plaCreateMenuHeightManager);
      playerShield?.attachDomRecovery?.(createShieldDomRecovery, psCreateStallWatchdog);
      if (!isBlankSubFrame && !reclaimerHandle) {
        reclaimerHandle = installMemoryReclaimer(ctx);
      }
      ensureSponsorBlock();
      if (!spaHandle) {
        spaHandle = installSpaHeapGuard(ctx, reclaimerHandle);
      }
      ensureTelemetryCollector();
    };

    const pathname = win.location?.pathname || '';
    const isMediaRoute =
      Boolean(extractCurrentVideoId(win.location?.href)) ||
      pathname === '/watch' ||
      pathname.startsWith('/shorts') ||
      pathname.startsWith('/live') ||
      pathname.startsWith('/embed');
    if (isMediaRoute) {
      ensureMediaOptimizer();
    } else if (doc) {
      onSharedEvent(
        doc,
        'playing',
        (ev) => {
          if (!mediaHandle && ev?.target?.tagName === 'VIDEO') ensureMediaOptimizer();
        },
        { passive: true, capture: true }
      );
    }

    fbHandle = installFlashbangDefender(ctx);

    if (typeof installDeferredWatchUi === 'function') {
      installDeferredWatchUi(ctx);
    }
    if (typeof installDeferredFullscreen === 'function') {
      installDeferredFullscreen(ctx);
    }
    if (typeof installDeferredShortsSnap === 'function') {
      installDeferredShortsSnap(ctx);
    }

    ctx.onWatchTargetHint = (videoId) => ensureSponsorBlock().prefetchForVideo(videoId);
    ctx.onBeforeReset = () => watchTurboHandle?.pruneExpiredCaches?.(true);
    if (earlyHints?.watchTargetHint) {
      ensureSponsorBlock().prefetchForVideo(earlyHints.watchTargetHint);
    }

    onSharedEvent(win, 'yt-navigate-start', () => {
      ensurePhaseB();
    }, { passive: true });

    // On media routes, stage SponsorBlock on DOMContentLoaded + idle so skip segments arrive in time for playback;
    // heavy Phase B modules (reclaimer, heap guard, telemetry, menu heights, dom recovery) wait for window.load + 3200ms + idle.
    if (isMediaRoute) {
      scheduleAfterDomIdle(() => {
        ensureSponsorBlock();
      }, 1500);
    }
    scheduleAfterLoadSettleIdle(ensurePhaseB);

    boot.registerDeferred({
      onConfigUpdate(changedKeys) {
        if (hasAnyKey(changedKeys, BOOT_DEF_WATCH_TURBO_KEYS)) watchTurboHandle?.updateConfig?.();
        mediaHandle?.updateConfig?.(changedKeys);
        reclaimerHandle?.updateConfig(changedKeys);
        sbHandle?.updateConfig(changedKeys);
        fbHandle?.updateConfig(changedKeys);
      },
      purgeNow() {
        ensurePhaseB();
        reclaimerHandle?.purgeNow();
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
    scheduleAfterLoadSettleIdle(ensureSubPhaseB);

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
