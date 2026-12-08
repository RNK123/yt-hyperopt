import { DEFAULT_CONFIG, loadConfig, saveConfig, sanitizeConfig, migrateConfig } from './config.js';
import { createStats } from './stats.js';
import { extractCurrentVideoId, hasAnyKey, whenDocRootReady } from './dom-helpers.js';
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
import { installSpaHeapGuard } from './spa-heap-guard.js';
import { installTelemetryCollector } from './telemetry-collector.js';
import { stripAdsFromFeedData, stripServiceTrackingParams, trimWatchNextObject } from './payload-trimmer.js';

const YTCFG_KEYS = new Set([
  'enabled',
  'patchYtcfg',
  'disableAmbientMode',
  'disableLottieAnimations',
  'silenceTelemetry',
  'instantWatchPaint',
  'disableHeavyTransitions',
  'fastFullscreen',
  'reduceBlurFilters',
  'trimWatchPayload',
  'warpHydrationBoost',
  'warpWatchPrefetch',
  'elementPoolCap',
  'maxInlinePreviewPlayers',
]);
const WATCH_TURBO_KEYS = new Set([
  'enabled',
  'boostIdleCallbacks',
  'warpWatchPrefetch',
  'warpBrowsePrefetch',
  'warpCommentsPrefetch',
]);
const TIMER_KEYS = new Set([
  'enabled',
  'timerScheduler',
  'coalesceVisibleTimeouts',
  'backgroundIntervalFloorMs',
]);
const CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_CONFIG));
const SHIELD_KEYS = new Set(['enabled', 'proactiveAdShield']);

export function bootHyperOpt(win = globalThis) {
  if (win.__YT_HYPEROPT_BOOTED__) {
    return win.__YT_HYPEROPT__;
  }
  win.__YT_HYPEROPT_BOOTED__ = true;

  const doc = win.document;
  const isSubFrame = win !== win.top;
  const isBlankSubFrame = isSubFrame && (win.location?.href === 'about:blank' || win.location?.href === 'about:srcdoc');
  const natives = {
    fetch: typeof win.fetch === 'function' ? win.fetch.bind(win) : null,
    setTimeout: win.setTimeout.bind(win),
    clearTimeout: win.clearTimeout.bind(win),
    setInterval: win.setInterval.bind(win),
    clearInterval: win.clearInterval.bind(win),
    requestAnimationFrame:
      typeof win.requestAnimationFrame === 'function'
        ? win.requestAnimationFrame.bind(win)
        : null,
    cancelAnimationFrame:
      typeof win.cancelAnimationFrame === 'function'
        ? win.cancelAnimationFrame.bind(win)
        : null,
    requestIdleCallback:
      typeof win.requestIdleCallback === 'function'
        ? win.requestIdleCallback.bind(win)
        : null,
    cancelIdleCallback:
      typeof win.cancelIdleCallback === 'function'
        ? win.cancelIdleCallback.bind(win)
        : null,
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
  let domReadyFlushed = !doc || doc.readyState !== 'loading' || typeof doc.addEventListener !== 'function';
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
    useUnifiedPointer: !isSubFrame,
    onConfigChange: null,
    onAnchorHover: null,
    onAnchorDown: null,
    onWatchTargetHint: null,
    onPreconnectOrigin: null,
    onWarmMediaOrigin: null,
    onPlayerAssetsDiscovered: null,
    onWarmPlayerAssets: null,
    onWatchNextParsed: null,
    patchPlaybackPayload: null,
    onShieldPrefetchClaimed: null,
    onXhrSend: null,
    onXhrHeader: null,
    isWatchNavActive: null,
    isShortsNavActive: null,
    recordDiagEvent: null,
    hasJsonParseHook: false,
    onFeedParsed: null,
  };

  const timerHandle = installTimerScheduler(ctx);
  if (!isBlankSubFrame) installDomWriteDedup(ctx);
  const telemetryHandle = installTelemetrySilencer(ctx);
  const reclaimerHandle = isBlankSubFrame ? null : installMemoryReclaimer(ctx);

  let ytcfgHandle = null;
  let playerShieldHandle = null;
  let watchTurboHandle = null;
  let pageLoadHandle = null;
  let mediaHandle = null;
  let spaHandle = null;
  let sbHandle = null;
  let fbHandle = null;
  let telemetryCollectorHandle = null;

  if (!isSubFrame) {
    telemetryCollectorHandle = installTelemetryCollector(ctx);
    ctx.recordDiagEvent = (mod, code, msg) => telemetryCollectorHandle.recordEvent(mod, code, msg);
    ytcfgHandle = installYtcfgPatcher(ctx);
    playerShieldHandle = installPlayerShield(ctx);
    ctx.patchPlaybackPayload = (payload, options) => playerShieldHandle.patchPayload(payload, options);
    ctx.onShieldPrefetchClaimed = (videoId) => playerShieldHandle.markPrefetchClaimed(videoId);
    ctx.onXhrSend = (urlStr, body) => playerShieldHandle.handleXhrSend(urlStr, body);
    installPolymerOptimizer(ctx);
    watchTurboHandle = installWatchTurbo(ctx);
    ctx.onXhrHeader = (name, value) => watchTurboHandle?.captureHeaders?.([[name, value]]);
    ctx.isWatchNavActive = () => watchTurboHandle.isWatchNavActive();
    ctx.isShortsNavActive = (videoId) => watchTurboHandle.isShortsNavActive(videoId);
    pageLoadHandle = installPageLoadAccelerator(ctx, () => spaHandle);
    installNetPipeline(ctx, {
      telemetry: telemetryHandle,
      pageLoad: pageLoadHandle,
      watchTurbo: watchTurboHandle,
      playerShield: playerShieldHandle,
    });
    mediaHandle = installMediaOptimizer(ctx);
    const ensureSponsorBlock = () => {
      if (!sbHandle) sbHandle = installSponsorBlock(ctx);
      return sbHandle;
    };
    if (domReadyFlushed || extractCurrentVideoId(win.location?.href)) {
      ensureSponsorBlock();
    } else {
      onDomReady(ensureSponsorBlock);
    }
    fbHandle = installFlashbangDefender(ctx);
    onDomReady(() => {
      spaHandle = installSpaHeapGuard(ctx, reclaimerHandle);
    });

    ctx.onAnchorHover = (anchor) => pageLoadHandle.triggerPrefetchForAnchor(anchor);
    ctx.onAnchorDown = (anchor) => pageLoadHandle.triggerPrefetchForAnchor(anchor);
    ctx.onWatchTargetHint = (videoId) => ensureSponsorBlock().prefetchForVideo(videoId);
    ctx.onPreconnectOrigin = (origin) => pageLoadHandle.injectPreconnect(origin);
    ctx.onWarmMediaOrigin = () => pageLoadHandle.warmLastMediaOrigin();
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
      const stp = stripServiceTrackingParams(feedObj) ? 1 : 0;
      const total = (res.trimmedItems || 0) + stp;
      if (total > 0) {
        stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + total;
      }
    };
    pageLoadHandle.onPlayerAssetsDiscovered(
      win.ytcfg?.get?.('PLAYER_JS_URL') || null,
      win.ytcfg?.get?.('PLAYER_CSS_URL') || null
    );
  }

  const snapshotConfig = () => ({ ...config, sponsorBlockCategories: [...config.sponsorBlockCategories] });

  function dispatchCustomEvent(name, detail) {
    try {
      if (typeof win.CustomEvent === 'function' && typeof win.dispatchEvent === 'function') {
        const ev = detail === undefined ? new win.CustomEvent(name) : new win.CustomEvent(name, { detail });
        win.dispatchEvent(ev);
      }
    } catch {
      // Ignore in minimal test sandboxes
    }
  }

  function applyConfigUpdate(partial, { fromBridge = false } = {}) {
    const next = sanitizeConfig({ ...config, ...(partial || {}) });
    const changedKeys = new Set();
    const changedPartial = {};
    for (let i = 0; i < CONFIG_KEYS.length; i++) {
      const k = CONFIG_KEYS[i];
      if (k === 'sponsorBlockCategories') {
        const a = next[k];
        const b = config[k];
        let diff = a.length !== b.length;
        if (!diff) {
          for (let j = 0; j < a.length; j++) {
            if (a[j] !== b[j]) {
              diff = true;
              break;
            }
          }
        }
        if (diff) {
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

    if (hasAnyKey(changedKeys, YTCFG_KEYS)) ytcfgHandle?.updateConfig();
    if (hasAnyKey(changedKeys, SHIELD_KEYS)) playerShieldHandle?.updateConfig();
    if (hasAnyKey(changedKeys, WATCH_TURBO_KEYS)) watchTurboHandle?.updateConfig?.();
    pageLoadHandle?.updateConfig?.(changedKeys);
    mediaHandle?.updateConfig?.(changedKeys);
    if (hasAnyKey(changedKeys, TIMER_KEYS)) timerHandle.updateConfig();
    reclaimerHandle?.updateConfig(changedKeys);
    sbHandle?.updateConfig(changedKeys);
    fbHandle?.updateConfig(changedKeys);

    const snapshot = snapshotConfig();
    if (!fromBridge) {
      dispatchCustomEvent('yt-hyperopt:config-updated', JSON.stringify({ partial: changedPartial, full: snapshot }));
    }
    return snapshot;
  }

  const api = {
    getStats() {
      const usedHeap = win.performance?.memory?.usedJSHeapSize;
      return {
        ...stats,
        domNodes: doc ? (doc.querySelectorAll?.('*').length ?? doc.getElementsByTagName?.('*').length ?? 0) : 0,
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
      pageLoadHandle?.clearMemoryCache?.();
      return api.getStats();
    },
    hardReloadPreservingTime() {
      spaHandle?.hardReloadPreservingTime();
    },
    isResetArmed() {
      return spaHandle ? spaHandle.isResetArmed() : false;
    },
    getTelemetrySession() {
      return telemetryCollectorHandle ? telemetryCollectorHandle.getSessionMetrics() : null;
    },
  };

  ctx.onConfigChange = (partial) => applyConfigUpdate(partial, { fromBridge: false });
  win.__YT_HYPEROPT__ = api;

  // Bridge for MV3 extension (Firefox & Chromium) ISOLATED <-> MAIN world (JSON string detail avoids Xray errors)
  win.addEventListener('yt-hyperopt:cmd', (ev) => {
    let req;
    try {
      req = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
    } catch {
      return;
    }
    if (!req || !req.id) return;

    let result = null;
    if (req.type === 'GET_SNAPSHOT') {
      result = { stats: api.getStats(), config: api.getConfig() };
    } else if (req.type === 'UPDATE_CONFIG') {
      const updatedConfig = applyConfigUpdate(req.payload, { fromBridge: true });
      result = { stats: api.getStats(), config: updatedConfig };
    } else if (req.type === 'SYNC_STORED_CONFIG') {
      const migrated = migrateConfig(req.payload);
      applyConfigUpdate(migrated, { fromBridge: true });
      result = { ok: true };
    } else if (req.type === 'PURGE_NOW') {
      result = { stats: api.purgeNow(), config: api.getConfig() };
    } else if (req.type === 'HARD_RELOAD_KEEP_TIME') {
      api.hardReloadPreservingTime();
      result = { ok: true };
    } else if (req.type === 'FLUSH_TELEMETRY') {
      result = { flushed: Boolean(telemetryCollectorHandle?.flush?.()) };
    }

    win.dispatchEvent(
      new win.CustomEvent('yt-hyperopt:res', {
        detail: JSON.stringify({ id: req.id, result }),
      })
    );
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
  dispatchCustomEvent('yt-hyperopt:ready');

  return api;
}
