import { DEFAULT_CONFIG, loadConfig, saveConfig, sanitizeConfig, migrateConfig } from './config.js';
import { createStats } from './stats.js';
import { dispatchJsonEvent, extractCurrentVideoId, hasAnyKey, isFn, isStr, whenDocRootReady } from './dom-helpers.js';
import { installYtcfgPatcher } from './ytcfg-patcher.js';
import { installPolymerOptimizer } from './polymer-optimizer.js';
import { installTelemetrySilencer } from './telemetry-silencer.js';
import { installPlayerShield } from './player-shield.js';
import { installWatchTurbo } from './watch-turbo.js';
import { installPageLoadAccelerator } from './page-load-accelerator.js';
import { installNetPipeline } from './net-pipeline.js';
import { installTimerScheduler } from './timer-scheduler.js';
import { installDomWriteDedup } from './dom-write-dedup.js';
import { installMediaOptimizer } from './media-optimizer.js';
import { installMemoryReclaimer } from './memory-reclaimer.js';
import { installSponsorBlock } from './sponsorblock.js';
import { installFlashbangDefender } from './flashbang-defender.js';
import { installFullscreenPanels } from './fullscreen-panels.js';
import { installSpaHeapGuard } from './spa-heap-guard.js';
import { installTelemetryCollector } from './telemetry-collector.js';
import { stripAdsFromFeedData, trimWatchNextObject } from './payload-trimmer.js';

let boot2KeySets = null;
function boot2GetKeySets() {
  if (!boot2KeySets) {
    boot2KeySets = {
      ytcfg: new Set([
        'enabled', 'patchYtcfg', 'disableAmbientMode', 'disableLottieAnimations', 'silenceTelemetry',
        'instantWatchPaint', 'disableHeavyTransitions', 'fastFullscreen', 'reduceBlurFilters',
        'trimWatchPayload', 'warpHydrationBoost', 'warpWatchPrefetch', 'elementPoolCap', 'maxInlinePreviewPlayers',
      ]),
      watchTurbo: new Set(['enabled', 'warpWatchPrefetch', 'warpBrowsePrefetch', 'predictiveWatchUi']),
      timer: new Set(['enabled', 'timerScheduler', 'backgroundIntervalFloorMs']),
      shield: new Set(['enabled', 'proactiveAdShield']),
      configKeys: Object.freeze(Object.keys(DEFAULT_CONFIG)),
    };
  }
  return boot2KeySets;
}

export function bootHyperOpt(win = globalThis) {
  if (win.__YT_HYPEROPT_BOOTED__) {
    return win.__YT_HYPEROPT__;
  }
  win.__YT_HYPEROPT_BOOTED__ = true;

  const doc = win.document;
  const isSubFrame = win !== win.top;
  const isBlankSubFrame = isSubFrame && (win.location?.href === 'about:blank' || win.location?.href === 'about:srcdoc');
  const natives = {
    setTimeout: win.setTimeout.bind(win),
    clearTimeout: win.clearTimeout.bind(win),
    setInterval: win.setInterval.bind(win),
    clearInterval: win.clearInterval.bind(win),
    fetch: isFn(win.fetch) ? win.fetch.bind(win) : null,
    requestAnimationFrame: isFn(win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : null,
    cancelAnimationFrame: isFn(win.cancelAnimationFrame) ? win.cancelAnimationFrame.bind(win) : null,
    requestIdleCallback: isFn(win.requestIdleCallback) ? win.requestIdleCallback.bind(win) : null,
    cancelIdleCallback: isFn(win.cancelIdleCallback) ? win.cancelIdleCallback.bind(win) : null,
  };

  let storage = null;
  try {
    storage = win.localStorage;
  } catch {
    storage = null;
  }

  const config = loadConfig(storage);
  const stats = createStats();
  const domReadyQueue = [];
  let domReadyFlushed = !doc || doc.readyState !== 'loading' || !isFn(doc.addEventListener);
  function onDomReady(fn) {
    if (domReadyFlushed) {
      fn();
      return;
    }
    domReadyQueue.push(fn);
  }
  if (!domReadyFlushed) {
    doc.addEventListener(
      'DOMContentLoaded',
      () => {
        domReadyFlushed = true;
        while (domReadyQueue.length > 0) {
          const fn = domReadyQueue.shift();
          try {
            fn();
          } catch (err) {
            ctx.recordDiagEvent?.('bootstrap', 'dom_ready_err', String(err?.message || err));
          }
        }
      },
      { once: true }
    );
  }

  const ctx = {
    win,
    doc,
    config,
    stats,
    natives,
    onDomReady,
    useUnifiedFetch: !isSubFrame,
    hasJsonParseHook: false,
    trimmedFeedObjs: new WeakSet(),
  };

  const timerHandle = installTimerScheduler(ctx);
  if (!isBlankSubFrame) installDomWriteDedup(ctx);
  const telemetryHandle = installTelemetrySilencer(ctx);
  let reclaimerHandle = null;
  if (!isBlankSubFrame) {
    onDomReady(() => {
      reclaimerHandle = installMemoryReclaimer(ctx);
    });
  }

  let ytcfgHandle = null;
  let playerShieldHandle = null;
  let watchTurboHandle = null;
  let pageLoadHandle = null;
  let mediaHandle = null;
  let spaHandle = null;
  let sbHandle = null;
  let fbHandle = null;
  let fsPanelsHandle = null;
  let telemetryCollectorHandle = null;

  let ensureTelemetryCollector = () => telemetryCollectorHandle;
  if (!isSubFrame) {
    let earlyDiagEvents = null;
    ensureTelemetryCollector = () => {
      if (!telemetryCollectorHandle) {
        telemetryCollectorHandle = installTelemetryCollector(ctx);
        if (earlyDiagEvents) {
          for (let i = 0; i < earlyDiagEvents.length; i += 3) {
            telemetryCollectorHandle.recordEvent(earlyDiagEvents[i], earlyDiagEvents[i + 1], earlyDiagEvents[i + 2]);
          }
          earlyDiagEvents = null;
        }
      }
      return telemetryCollectorHandle;
    };
    ctx.recordDiagEvent = (mod, code, msg) => {
      if (telemetryCollectorHandle) {
        telemetryCollectorHandle.recordEvent(mod, code, msg);
      } else {
        if (!earlyDiagEvents) earlyDiagEvents = [];
        if (earlyDiagEvents.length < 60) earlyDiagEvents.push(mod, code, msg);
      }
    };
    if (domReadyFlushed) {
      ensureTelemetryCollector();
    } else {
      onDomReady(ensureTelemetryCollector);
    }
    ytcfgHandle = installYtcfgPatcher(ctx);
    playerShieldHandle = installPlayerShield(ctx);
    ctx.patchPlaybackPayload = (payload, options) => playerShieldHandle.patchPayload(payload, options);
    ctx.onShieldPrefetchClaimed = (videoId) => playerShieldHandle.markPrefetchClaimed(videoId);
    ctx.onXhrSend = (urlStr, body) => playerShieldHandle.handleXhrSend(urlStr, body);
    installPolymerOptimizer(ctx);
    watchTurboHandle = installWatchTurbo(ctx);
    ctx.onAuthConfigReady = () => watchTurboHandle?.warmAuth?.();
    ctx.onWatchCommentsHint = (wnObj) => watchTurboHandle?.prefetchWatchComments?.(wnObj);
    ctx.onPoTokenCaptured = (sid) => watchTurboHandle?.capturePoToken?.(sid);
    watchTurboHandle.warmAuth?.();
    ctx.onXhrHeader = (name, value) => watchTurboHandle?.captureHeaders?.([[name, value]]);
    ctx.isWatchNavActive = () => watchTurboHandle.isWatchNavActive();
    ctx.isShortsNavActive = (videoId) => watchTurboHandle.isShortsNavActive(videoId);
    pageLoadHandle = installPageLoadAccelerator(ctx);
    installNetPipeline(ctx, {
      telemetry: telemetryHandle,
      pageLoad: pageLoadHandle,
      watchTurbo: watchTurboHandle,
      playerShield: playerShieldHandle,
    });
    const pathname = win.location?.pathname || '';
    const isMediaRoute =
      Boolean(extractCurrentVideoId(win.location?.href)) ||
      pathname === '/watch' ||
      pathname.startsWith('/shorts') ||
      pathname.startsWith('/live') ||
      pathname.startsWith('/embed');
    if (domReadyFlushed || isMediaRoute) {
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
    if (domReadyFlushed) {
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
      fsPanelsHandle = installFullscreenPanels(ctx);
      spaHandle = installSpaHeapGuard(ctx, reclaimerHandle);
    });

    ctx.onWatchTargetHint = (videoId) => ensureSponsorBlock().prefetchForVideo(videoId);
    ctx.onPreconnectOrigin = (origin) => pageLoadHandle.injectPreconnect(origin);
    ctx.onPlayerAssetsDiscovered = (jsUrl, cssUrl) =>
      pageLoadHandle.onPlayerAssetsDiscovered(jsUrl, cssUrl);
    ctx.onWarmPlayerAssets = () => pageLoadHandle.warmPlayerAssetsForIntent();
    ctx.onWatchNextParsed = (wnObj) => {
      const res = trimWatchNextObject(wnObj, config);
      if (res.trimmedItems > 0) {
        stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
      }
    };
    ctx.onFeedParsed = (feedObj) => {
      const res = stripAdsFromFeedData(feedObj, config);
      if (res.trimmedItems > 0) {
        stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
      }
      pageLoadHandle.preloadSpaThumbs?.(feedObj);
    };
    ctx.onMenuParsed = (menuObj) => pageLoadHandle.trimMenuObject(menuObj);
    pageLoadHandle.onPlayerAssetsDiscovered(
      win.ytcfg?.get?.('PLAYER_JS_URL') || null,
      win.ytcfg?.get?.('PLAYER_CSS_URL') || null
    );
  }

  const snapshotConfig = () => ({ ...config, sponsorBlockCategories: [...config.sponsorBlockCategories] });

  function applyConfigUpdate(partial, { fromBridge = false } = {}) {
    const next = sanitizeConfig({ ...config, ...(partial || {}) });
    const changedKeys = new Set();
    const changedPartial = {};
    const keySets = boot2GetKeySets();
    const configKeys = keySets.configKeys;
    for (let i = 0; i < configKeys.length; i++) {
      const k = configKeys[i];
      if (k === 'sponsorBlockCategories') {
        const a = next[k];
        const b = config[k];
        if (a.length !== b.length || a.some((v, j) => v !== b[j])) {
          changedKeys.add(k);
          changedPartial[k] = [...a];
        }
      } else if (next[k] !== config[k]) {
        changedKeys.add(k);
        changedPartial[k] = next[k];
      }
    }
    if (changedKeys.size === 0) {
      return snapshotConfig();
    }

    Object.assign(config, next);
    saveConfig(config, storage);

    if (hasAnyKey(changedKeys, keySets.ytcfg)) ytcfgHandle?.updateConfig();
    if (hasAnyKey(changedKeys, keySets.shield)) playerShieldHandle?.updateConfig();
    if (hasAnyKey(changedKeys, keySets.watchTurbo)) watchTurboHandle?.updateConfig?.();
    pageLoadHandle?.updateConfig?.(changedKeys);
    mediaHandle?.updateConfig?.(changedKeys);
    if (hasAnyKey(changedKeys, keySets.timer)) timerHandle.updateConfig();
    reclaimerHandle?.updateConfig(changedKeys);
    sbHandle?.updateConfig(changedKeys);
    fbHandle?.updateConfig(changedKeys);
    fsPanelsHandle?.updateConfig?.(changedKeys);

    const snapshot = snapshotConfig();
    if (!fromBridge) {
      dispatchJsonEvent(win, 'yt-hyperopt:config-updated', { partial: changedPartial, full: snapshot });
    }
    return snapshot;
  }

  const api = {
    getStats() {
      const usedHeap = win.performance?.memory?.usedJSHeapSize;
      const cachedDom = ctx.getCachedDomCount?.();
      const domNodes =
        typeof cachedDom === 'number'
          ? cachedDom
          : doc
            ? (doc.getElementsByTagName?.('*')?.length ?? doc.querySelectorAll?.('*')?.length ?? 0)
            : 0;
      return {
        ...stats,
        domNodes,
        jsHeapMB: usedHeap ? Math.round(usedHeap / 1048576) : null,
        isTopFrame: !isSubFrame,
        playerShieldMode: playerShieldHandle?.getMode?.() || null,
        playerShieldExhausted: Boolean(playerShieldHandle?.isExhausted?.()),
      };
    },
    getConfig: snapshotConfig,
    updateConfig(partial) {
      return applyConfigUpdate(partial, { fromBridge: false });
    },
    purgeNow() {
      reclaimerHandle?.purgeNow();
      watchTurboHandle?.pruneExpiredCaches?.(true);
      return api.getStats();
    },
    hardReloadPreservingTime() {
      spaHandle?.hardReloadPreservingTime();
    },
    isResetArmed() {
      return spaHandle ? spaHandle.isResetArmed() : false;
    },
    getTelemetrySession() {
      const handle = !isSubFrame ? ensureTelemetryCollector() : null;
      return handle ? handle.getSessionMetrics() : null;
    },
  };

  ctx.onConfigChange = (partial) => applyConfigUpdate(partial, { fromBridge: false });
  win.__YT_HYPEROPT__ = api;

  // Bridge for MV3 extension (Firefox & Chromium) ISOLATED <-> MAIN world (JSON string detail avoids Xray errors)
  win.addEventListener('yt-hyperopt:cmd', (ev) => {
    let req;
    try {
      req = isStr(ev.detail) ? JSON.parse(ev.detail) : ev.detail;
    } catch {
      return;
    }
    if (!req || !req.id) return;
    let result = null;
    switch (req.type) {
      case 'GET_SNAPSHOT':
        result = { stats: api.getStats(), config: api.getConfig() };
        break;
      case 'UPDATE_CONFIG': {
        const nextCfg = applyConfigUpdate(req.payload, { fromBridge: true });
        result = { stats: api.getStats(), config: nextCfg };
        break;
      }
      case 'SYNC_STORED_CONFIG':
        applyConfigUpdate(migrateConfig(req.payload), { fromBridge: true });
        result = { ok: true };
        break;
      case 'PURGE_NOW':
        result = { stats: api.purgeNow(), config: api.getConfig() };
        break;
      case 'HARD_RELOAD_KEEP_TIME':
        api.hardReloadPreservingTime();
        result = { ok: true };
        break;
      case 'FLUSH_TELEMETRY':
        result = { flushed: Boolean((!isSubFrame ? ensureTelemetryCollector() : null)?.flush?.()) };
        break;
    }
    dispatchJsonEvent(win, 'yt-hyperopt:res', { id: req.id, result });
  });

  const markReady = () => {
    try {
      doc?.documentElement?.setAttribute?.('data-ytho-ready', '1');
    } catch {
      // Ignore in minimal test sandboxes
    }
  };
  if (doc?.documentElement) {
    markReady();
  } else if (doc && !doc.head) {
    whenDocRootReady(doc, win, markReady);
  }
  try {
    if (isFn(win.CustomEvent) && isFn(win.dispatchEvent)) {
      win.dispatchEvent(new win.CustomEvent('yt-hyperopt:ready'));
    }
  } catch {}

  return api;
}
