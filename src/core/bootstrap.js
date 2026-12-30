import { DEFAULT_CONFIG, loadConfig, saveConfig, sanitizeConfig, migrateConfig } from './config.js';
import { createStats } from './stats.js';
import { dispatchJsonEvent, hasAnyKey, hookWindowObjectProp, isFn, isMediaPath, isShortsPath, isStr, monoNow, onSharedEvent, setBounded, syncYthoCssAttributes, whenDocRootReady } from './dom-helpers.js';
import { installYtcfgPatcher } from './ytcfg-patcher.js';
import { installPolymerOptimizer } from './polymer-optimizer.js';
import { installTelemetrySilencer } from './telemetry-silencer.js';
import { installPlayerShield } from './player-shield.js';
import { createIdleSchedulerBoost } from './watch-turbo/idle-scheduler.js';
import { installPageLoadAccelerator } from './page-load-accelerator.js';
import { installNetPipeline } from './net-pipeline.js';
import { installTimerScheduler } from './timer-scheduler.js';
import { installDomWriteDedup } from './dom-write-dedup.js';
import { createWatchCommentGuard } from './watch-comment-guard.js';
import { extractShortsPlayerMeta, stripAdsFromFeedData, trimWatchNextObject } from './payload-trimmer.js';
/* @ytho-strip-start */
import { bootHyperOptDeferred } from './bootstrap-deferred.js';
/* @ytho-strip-end */

const BOOT_HANDOFF_SYM = Symbol.for('ytho.boot.v1');

let bootConfigKeys = null;
function getBootConfigKeys() {
  return bootConfigKeys || (bootConfigKeys = Object.freeze(Object.keys(DEFAULT_CONFIG).sort()));
}

function fnvMixStr(h, s) {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h;
}

function fnvMixVal(h, v) {
  if (typeof v === 'boolean') return fnvMixStr(h, v ? 'true' : 'false');
  if (typeof v === 'string') return fnvMixStr(h, v);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      if (i > 0) { h ^= 44; h = Math.imul(h, 16777619); }
      h = fnvMixStr(h, String(v[i]));
    }
    return h;
  }
  return fnvMixStr(h, String(v));
}

function bootComputeCfgDigest(cfg, useDefaultKeys = false) {
  if (!cfg || typeof cfg !== 'object') return '';
  const sortedDefault = getBootConfigKeys();
  let keys = sortedDefault;
  if (!useDefaultKeys) {
    let ownCount = 0;
    for (const k in cfg) {
      if (Object.hasOwn(cfg, k)) ownCount += 1;
    }
    if (ownCount !== sortedDefault.length) {
      keys = Object.keys(cfg).sort();
    } else {
      for (let i = 0; i < sortedDefault.length; i++) {
        if (!Object.hasOwn(cfg, sortedDefault[i])) {
          keys = Object.keys(cfg).sort();
          break;
        }
      }
    }
  }
  let h = 2166136261;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    h = fnvMixStr(h, k);
    h ^= 61; h = Math.imul(h, 16777619); // '='
    h = fnvMixVal(h, cfg[k]);
    h ^= 59; h = Math.imul(h, 16777619); // ';'
  }
  return (h >>> 0).toString(36);
}

let boot2KeySets = null;
function boot2GetKeySets() {
  if (!boot2KeySets) {
    boot2KeySets = {
      ytcfg: new Set([
        'enabled', 'patchYtcfg', 'disableAmbientMode', 'disableLottieAnimations', 'silenceTelemetry',
        'instantWatchPaint', 'disableHeavyTransitions', 'reduceBlurFilters',
        'trimWatchPayload', 'warpHydrationBoost', 'warpWatchPrefetch', 'elementPoolCap', 'maxInlinePreviewPlayers',
      ]),
      timer: new Set(['enabled', 'timerScheduler', 'backgroundIntervalFloorMs']),
      shield: new Set(['enabled', 'proactiveAdShield']),
      flashbang: new Set(['enabled', 'flashbangDefender', 'flashbangBrightness', 'flashbangContrast']),
      cssAttrs: new Set([
        'enabled', 'cssContainment', 'instantWatchPaint', 'disableHeavyTransitions',
        'disableRipples', 'reduceBlurFilters', 'disableAmbientMode', 'cleanMenus', 'trimWatchPayload',
      ]),
      configKeys: getBootConfigKeys(),
    };
  }
  return boot2KeySets;
}

export function bootHyperOpt(win = globalThis, bootOpts = null) {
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
  const wasCompleteAtBoot = doc?.readyState === 'complete';
  let domReadyFlushed = !doc || doc.readyState !== 'loading' || !isFn(doc.addEventListener);
  function onDomReady(fn) {
    if (domReadyFlushed) {
      fn();
      return;
    }
    domReadyQueue.push(fn);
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

  const timerHandle = installTimerScheduler(ctx);
  if (!isBlankSubFrame && !ctx.__ythoDwdInstalled && typeof installDomWriteDedup === 'function') {
    installDomWriteDedup(ctx);
    ctx.__ythoDwdInstalled = true;
  }
  const telemetryHandle = installTelemetrySilencer(ctx);

  let ytcfgHandle = null;
  let playerShieldHandle = null;
  let pageLoadHandle = null;
  let netPipelineHandle = null;
  let deferredHandlers = null;
  let earlyDiagEvents = null;
  let earlyPoToken = null;
  let earlyXhrHeaders = null;
  let earlyWatchTargetHint = null;

  function bufferEarlyDiagEvent(mod, code, msg, ts = Date.now()) {
    if (!earlyDiagEvents) earlyDiagEvents = [];
    if (earlyDiagEvents.length < 80) earlyDiagEvents.push(mod, code, msg, ts);
  }

  let earlyFbPropsWritten = false;
  let earlyFbApplied = false;
  function syncEarlyFlashbang() {
    if (doc && !doc.head && !doc.documentElement) {
      whenDocRootReady(doc, win, syncEarlyFlashbang);
    }
    const root = doc?.documentElement;
    const isEnabled = Boolean(config.enabled && config.flashbangDefender);
    const brightPct = config.flashbangBrightness || 55;
    const contrastPct = config.flashbangContrast || 100;
    if (root) {
      if (isEnabled) {
        if (!earlyFbApplied) {
          root.setAttribute?.('data-ytho-fb', '1');
          earlyFbApplied = true;
        }
        // content.css provides default var(--ytho-fb-bright, 0.55) / var(--ytho-fb-contrast, 1) fallbacks,
        // so skip 3 inline style.setProperty DOM mutations on default document_start boot.
        if (brightPct !== 55 || contrastPct !== 100 || earlyFbPropsWritten) {
          const bright = (brightPct * 0.01).toFixed(2);
          const contrast = (contrastPct * 0.01).toFixed(2);
          const filterVal = contrastPct === 100 ? `brightness(${bright})` : `brightness(${bright}) contrast(${contrast})`;
          if (contrastPct !== 100) root.setAttribute?.('data-ytho-fb-contrast', '1');
          else root.removeAttribute?.('data-ytho-fb-contrast');
          const style = root.style;
          if (style) {
            earlyFbPropsWritten = true;
            if (isFn(style.setProperty)) {
              style.setProperty('--ytho-fb-bright', bright);
              style.setProperty('--ytho-fb-contrast', contrast);
              style.setProperty('--ytho-fb-filter', filterVal);
            } else {
              style['--ytho-fb-bright'] = bright;
              style['--ytho-fb-contrast'] = contrast;
              style['--ytho-fb-filter'] = filterVal;
            }
          }
        }
      } else if (earlyFbApplied || earlyFbPropsWritten) {
        earlyFbApplied = false;
        root.removeAttribute?.('data-ytho-fb');
        root.removeAttribute?.('data-ytho-fb-contrast');
      }
    }
    stats.fbEnabled = isEnabled;
    stats.fbBrightnessPct = isEnabled ? brightPct : 100;
  }

  if (!isSubFrame) {
    ctx.recordDiagEvent = bufferEarlyDiagEvent;
    ctx.unifiedInitialPrHook = true;
    ctx.commentGuard = createWatchCommentGuard(ctx);
    ytcfgHandle = installYtcfgPatcher(ctx);
    playerShieldHandle = installPlayerShield(ctx);
    ctx.patchPlaybackPayload = (payload, options) => playerShieldHandle.patchPayload(payload, options);
    ctx.onShieldPrefetchClaimed = (videoId) => playerShieldHandle.markPrefetchClaimed(videoId);
    ctx.onXhrSend = (urlStr, body, xhr) => playerShieldHandle.handleXhrSend(urlStr, body, xhr);
    const idleBoost = createIdleSchedulerBoost(ctx);
    ctx.idleBoost = idleBoost;
    ctx.runWithWatchPageDataUpdate = idleBoost.runWithWatchPageDataUpdate;
    ctx.runWithWatchUiUpdate = idleBoost.runWithWatchUiUpdate;
    ctx.isVideoLoading = idleBoost.isVideoLoading;
    idleBoost.wrapYt();
    win.addEventListener?.('script-load-dpj', idleBoost.wrapYt);
    onDomReady(idleBoost.wrapYt);
    if (doc) {
      const coldTiming = (ctx.__ythoColdTiming = { finishMs: null, playMs: null, invalidated: Boolean(doc.hidden) });
      let bootSawNavStart = false;
      onSharedEvent(win, 'yt-navigate-start', () => {
        bootSawNavStart = true;
        coldTiming.invalidated = true;
      }, { passive: true });
      onSharedEvent(win, 'yt-navigate-finish', () => {
        if (!bootSawNavStart && !coldTiming.invalidated && coldTiming.finishMs === null && !doc.hidden) {
          coldTiming.finishMs = monoNow(win);
        }
      }, { passive: true });
      const onBootVideoReady = (ev) => {
        if (ev?.target?.tagName === 'VIDEO' && !ev.target.closest?.('#inline-preview-player')) {
          if (ev.type === 'playing' && !bootSawNavStart && !coldTiming.invalidated && coldTiming.playMs === null && !doc.hidden) {
            const p = win.location?.pathname || '';
            if (p === '/watch' || p.startsWith('/shorts/')) coldTiming.playMs = monoNow(win);
          }
          idleBoost.markNavPlaying(true);
        }
      };
      onSharedEvent(doc, 'playing', onBootVideoReady, { passive: true, capture: true });
      onSharedEvent(doc, 'loadeddata', onBootVideoReady, { passive: true, capture: true });
    }
    installPolymerOptimizer(ctx);
    ctx.onPoTokenCaptured = (sid) => { earlyPoToken = sid; };
    ctx.onXhrHeader = (name, value) => {
      if (!earlyXhrHeaders) earlyXhrHeaders = [];
      if (earlyXhrHeaders.length < 16) earlyXhrHeaders.push([name, value]);
    };
    ctx.isWatchNavActive = () => false;
    ctx.isShortsNavActive = () => false;
    ctx.onWatchTargetHint = (videoId) => { earlyWatchTargetHint = videoId; };
    pageLoadHandle = installPageLoadAccelerator(ctx);
    const shortsMetaCache = (ctx.shortsMetaCache = new Map());
    const shortsMetaSeenObjs = new WeakSet();
    function ingestShortsSequenceEntries(entries) {
      if (!Array.isArray(entries) || entries.length === 0) return;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!e || typeof e !== 'object') continue;
        const rwe = e.command?.reelWatchEndpoint || e.reelWatchEndpoint;
        const pf = rwe?.unserializedPrefetchData || e.unserializedPrefetchData;
        if (!pf || typeof pf !== 'object') continue;
        const entryVid = (isStr(rwe?.videoId) && rwe.videoId) || (isStr(e.videoId) && e.videoId) || null;
        if (pf.playerResponse && typeof pf.playerResponse === 'object') {
          ctx.onShortsMetaParsed(pf.playerResponse, entryVid);
        }
        if (pf.reelItemWatchResponse && typeof pf.reelItemWatchResponse === 'object') {
          ctx.onShortsMetaParsed(pf.reelItemWatchResponse, entryVid);
        }
      }
    }
    ctx.onShortsMetaParsed = (obj, fallbackVideoId = null) => {
      if (!config.enabled || !config.hideLowViewRecs || !obj || typeof obj !== 'object') return;
      if (shortsMetaSeenObjs.has(obj)) return;
      const hasTopEntries = Array.isArray(obj.entries);
      const hasNestedEntries = Array.isArray(obj.reelWatchSequenceResponse?.entries);
      if (hasTopEntries || hasNestedEntries) {
        shortsMetaSeenObjs.add(obj);
        if (hasTopEntries) ingestShortsSequenceEntries(obj.entries);
        if (hasNestedEntries) ingestShortsSequenceEntries(obj.reelWatchSequenceResponse.entries);
      }
      const meta = extractShortsPlayerMeta(obj);
      const rawVid = meta?.videoId || (isStr(fallbackVideoId) && fallbackVideoId ? fallbackVideoId : null);
      const videoId = rawVid && rawVid.length >= 6 && rawVid.length <= 20 ? rawVid : null;
      if (!videoId || !meta) return;
      shortsMetaSeenObjs.add(obj);
      const prev = shortsMetaCache.get(videoId);
      const merged = {
        videoId,
        views: meta.views !== null && meta.views !== undefined ? meta.views : (prev ? prev.views : null),
        isLive: Boolean(meta.isLive || prev?.isLive),
        isSubscribed:
          typeof meta.isSubscribed === 'boolean'
            ? meta.isSubscribed
            : (prev ? prev.isSubscribed : null),
        ts: Date.now(),
      };
      setBounded(shortsMetaCache, videoId, merged, 128);
      ctx.onShortsMetaUpdated?.(videoId, merged);
    };
    const bootPath = win.location?.pathname || '';
    if (isMediaPath(bootPath) || isShortsPath(bootPath)) {
      hookWindowObjectProp(
        win,
        'ytInitialPlayerResponse',
        (val) => {
          playerShieldHandle.handleInitialPlayerResp(val);
          pageLoadHandle.warmMediaFromResp(val);
          if (config.enabled && config.hideLowViewRecs) ctx.onShortsMetaParsed(val);
        },
        { onExisting: true }
      );
    }
    netPipelineHandle = installNetPipeline(ctx, {
      telemetry: telemetryHandle,
      pageLoad: pageLoadHandle,
      watchTurbo: null,
      playerShield: playerShieldHandle,
    });
    syncEarlyFlashbang();
    syncYthoCssAttributes(ctx);

    ctx.onPreconnectOrigin = (origin) => pageLoadHandle.injectPreconnect(origin);
    ctx.onWarmMediaOrigin = (origin) => pageLoadHandle.warmMediaOrigin(origin);
    ctx.onPlayerAssetsDiscovered = (jsUrl, cssUrl) =>
      pageLoadHandle.onPlayerAssetsDiscovered(jsUrl, cssUrl);
    ctx.onWarmPlayerAssets = () => pageLoadHandle.warmPlayerAssetsForIntent();
    ctx.onWatchNextParsed = (wnObj) => {
      ctx.commentGuard?.ingestWatchNext?.(wnObj);
      const res = trimWatchNextObject(wnObj, config);
      if (res.trimmedItems > 0) {
        stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
      }
    };
    ctx.onFeedParsed = (feedObj) => {
      const p = win.location?.pathname || '';
      const res = stripAdsFromFeedData(feedObj, config, {
        isHomePath: p === '/' || p === '',
        isWatchPath: p === '/watch' || p.startsWith('/live/'),
      });
      if (res.trimmedItems > 0) {
        stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
      }
      if (
        config.enabled &&
        config.hideLowViewRecs &&
        (feedObj.overlay?.reelPlayerOverlayRenderer !== undefined ||
          feedObj.playerResponse?.videoDetails !== undefined ||
          Array.isArray(feedObj.entries) ||
          Array.isArray(feedObj.reelWatchSequenceResponse?.entries) ||
          Array.isArray(feedObj.engagementPanels))
      ) {
        ctx.onShortsMetaParsed?.(feedObj);
      }
    };
    ctx.onMenuParsed = (menuObj) => pageLoadHandle.trimMenuObject(menuObj);
    if (win.ytcfg) {
      pageLoadHandle.onPlayerAssetsDiscovered(
        win.ytcfg.get?.('PLAYER_JS_URL') || null,
        win.ytcfg.get?.('PLAYER_CSS_URL') || null
      );
    }
  }

  let cachedConfigSnapshot = null;
  const snapshotConfig = () =>
    cachedConfigSnapshot || (cachedConfigSnapshot = { ...config, sponsorBlockCategories: [...config.sponsorBlockCategories] });
  let cachedCfgDigest = null;
  const getBootCfgDigest = () => cachedCfgDigest || (cachedCfgDigest = bootComputeCfgDigest(config, true));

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
    cachedConfigSnapshot = null;
    cachedCfgDigest = null;
    saveConfig(config, storage);
    try {
      doc?.documentElement?.setAttribute?.('data-ytho-cfg', getBootCfgDigest());
    } catch {}

    if (hasAnyKey(changedKeys, keySets.ytcfg)) ytcfgHandle?.updateConfig();
    if (hasAnyKey(changedKeys, keySets.shield)) playerShieldHandle?.updateConfig();
    pageLoadHandle?.updateConfig?.(changedKeys);
    if (hasAnyKey(changedKeys, keySets.timer)) timerHandle.updateConfig();
    if (!isSubFrame && !deferredHandlers?.hasFlashbang?.() && hasAnyKey(changedKeys, keySets.flashbang)) {
      syncEarlyFlashbang();
    }
    if (!isSubFrame && hasAnyKey(changedKeys, keySets.cssAttrs)) {
      syncYthoCssAttributes(ctx);
    }
    deferredHandlers?.onConfigUpdate?.(changedKeys);

    const snapshot = snapshotConfig();
    if (!fromBridge) {
      dispatchJsonEvent(win, 'yt-hyperopt:config-updated', { partial: changedPartial, full: snapshot });
    }
    return snapshot;
  }

  let lastFallbackDomCount = 0;
  let lastFallbackDomTs = 0;

  const api = {
    getStats() {
      const usedHeap = win.performance?.memory?.usedJSHeapSize;
      const cachedDom = ctx.getCachedDomCount?.();
      let domNodes = 0;
      if (typeof cachedDom === 'number') {
        domNodes = cachedDom;
      } else if (doc) {
        const now = Date.now();
        if (lastFallbackDomTs === 0 || now - lastFallbackDomTs >= 2000) {
          lastFallbackDomCount = doc.getElementsByTagName?.('*')?.length ?? doc.querySelectorAll?.('*')?.length ?? 0;
          lastFallbackDomTs = now;
        }
        domNodes = lastFallbackDomCount;
      }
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
      deferredHandlers?.purgeNow?.();
      return api.getStats();
    },
    hardReloadPreservingTime() {
      deferredHandlers?.hardReloadPreservingTime?.();
    },
    isResetArmed() {
      return deferredHandlers ? deferredHandlers.isResetArmed() : false;
    },
    getTelemetrySession() {
      const handle = !isSubFrame ? deferredHandlers?.ensureTelemetryCollector?.() : null;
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
        result = { flushed: Boolean((!isSubFrame ? deferredHandlers?.ensureTelemetryCollector?.() : null)?.flush?.()) };
        break;
    }
    dispatchJsonEvent(win, 'yt-hyperopt:res', { id: req.id, result });
  });

  const bootHandoff = {
    ctx,
    isSubFrame,
    isBlankSubFrame,
    wasCompleteAtBoot,
    domReadyFlushed: () => domReadyFlushed,
    playerShield: playerShieldHandle,
    pageLoad: pageLoadHandle,
    netPipeline: netPipelineHandle,
    exports: bootOpts?.exports || null,
    bufferEarlyDiagEvent,
    drainEarlyDiagEvents() {
      const out = earlyDiagEvents;
      earlyDiagEvents = null;
      return out;
    },
    drainEarlyHints() {
      const out = {
        poToken: earlyPoToken,
        xhrHeaders: earlyXhrHeaders,
        watchTargetHint: earlyWatchTargetHint,
      };
      earlyPoToken = null;
      earlyXhrHeaders = null;
      earlyWatchTargetHint = null;
      return out;
    },
    registerDeferred(handlers) {
      deferredHandlers = handlers;
    },
    deferredBooted: false,
  };
  try {
    Object.defineProperty(win, BOOT_HANDOFF_SYM, {
      value: bootHandoff,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  } catch {
    win[BOOT_HANDOFF_SYM] = bootHandoff;
  }

  /* @ytho-strip-start */
  if (!bootOpts?.skipDeferred) bootHyperOptDeferred(win, { eager: true });
  /* @ytho-strip-end */

  const markReady = () => {
    try {
      doc?.documentElement?.setAttribute?.('data-ytho-cfg', getBootCfgDigest());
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
