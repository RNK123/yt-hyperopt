import { extractCurrentVideoId, hasAnyKey, isFn } from './dom-helpers.js';
import { createShieldDomRecovery, psCreateStallWatchdog } from './player-shield/dom-recovery.js';
import { plaCreateMenuHeightManager } from './page-load-accelerator/menu-height.js';
import { installWatchTurbo } from './watch-turbo.js';
import { installMediaOptimizer } from './media-optimizer.js';
import { installMemoryReclaimer } from './memory-reclaimer.js';
import { installSponsorBlock } from './sponsorblock.js';
import { installFlashbangDefender } from './flashbang-defender.js';
import { installSpaHeapGuard } from './spa-heap-guard.js';
import { installTelemetryCollector } from './telemetry-collector.js';

const BOOT_DEF_WATCH_TURBO_KEYS = new Set(['enabled', 'warpWatchPrefetch', 'warpBrowsePrefetch', 'predictiveWatchUi']);

export function bootHyperOptDeferred(win = globalThis) {
  const boot = win?.[Symbol.for('ytho.boot.v1')];
  if (!boot || boot.deferredBooted) return false;
  boot.deferredBooted = true;

  const { ctx, isSubFrame, isBlankSubFrame, domReadyFlushed, playerShield, pageLoad, netPipeline } = boot;
  const { natives, onDomReady } = ctx;

  pageLoad?.attachMenuHeightManager?.(plaCreateMenuHeightManager);

  playerShield?.attachDomRecovery?.(createShieldDomRecovery, psCreateStallWatchdog);

  let reclaimerHandle = null;
  if (!isBlankSubFrame) {
    onDomReady(() => {
      reclaimerHandle = installMemoryReclaimer(ctx);
    });
  }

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
    if (domReadyFlushed()) {
      ensureTelemetryCollector();
    } else {
      onDomReady(ensureTelemetryCollector);
    }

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
      if (earlyHints.commentsHint) watchTurboHandle.prefetchWatchComments?.(earlyHints.commentsHint);
    }

    const pathname = win.location?.pathname || '';
    const isMediaRoute =
      Boolean(extractCurrentVideoId(win.location?.href)) ||
      pathname === '/watch' ||
      pathname.startsWith('/shorts') ||
      pathname.startsWith('/live') ||
      pathname.startsWith('/embed');
    if (domReadyFlushed() || isMediaRoute) {
      mediaHandle = installMediaOptimizer(ctx);
    } else {
      onDomReady(() => {
        mediaHandle = installMediaOptimizer(ctx);
      });
    }

    const ensureSponsorBlock = () => {
      if (!sbHandle) sbHandle = installSponsorBlock(ctx);
      return sbHandle;
    };
    if (domReadyFlushed()) {
      ensureSponsorBlock();
    } else {
      onDomReady(() => {
        if (isFn(natives.requestIdleCallback)) {
          natives.requestIdleCallback(() => ensureSponsorBlock(), { timeout: 1500 });
        } else {
          ensureSponsorBlock();
        }
      });
    }

    fbHandle = installFlashbangDefender(ctx);
    onDomReady(() => {
      spaHandle = installSpaHeapGuard(ctx, reclaimerHandle);
    });

    ctx.onWatchTargetHint = (videoId) => ensureSponsorBlock().prefetchForVideo(videoId);
    if (earlyHints?.watchTargetHint) {
      ensureSponsorBlock().prefetchForVideo(earlyHints.watchTargetHint);
    }
  }

  boot.registerDeferred({
    onConfigUpdate(changedKeys) {
      if (hasAnyKey(changedKeys, BOOT_DEF_WATCH_TURBO_KEYS)) watchTurboHandle?.updateConfig?.();
      mediaHandle?.updateConfig?.(changedKeys);
      reclaimerHandle?.updateConfig(changedKeys);
      sbHandle?.updateConfig(changedKeys);
      fbHandle?.updateConfig(changedKeys);
    },
    purgeNow() {
      reclaimerHandle?.purgeNow();
      watchTurboHandle?.pruneExpiredCaches?.(true);
    },
    hardReloadPreservingTime() {
      spaHandle?.hardReloadPreservingTime();
    },
    isResetArmed() {
      return spaHandle ? spaHandle.isResetArmed() : false;
    },
    ensureTelemetryCollector,
    hasFlashbang() {
      return Boolean(fbHandle);
    },
  });

  return true;
}
