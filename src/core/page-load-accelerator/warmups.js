import {
  clearTimer,
  getSafeStorage,
  hookWindowObjectProp,
  isChannelPath,
  isFn,
  isGooglevideoHost,
  isMediaPath,
  isObj,
  isStr,
  readJsonStorage,
  whenDocRootReady,
  writeJsonStorage,
} from '../dom-helpers.js';
import { trimInitialDataObject } from '../payload-trimmer.js';
import { extractDeferredHomeRichGridItems } from '../payload-trimmer/feed-ads.js';
import { plaIsSafeStaticAssetUrl } from './cold-preload.js';

const STREAMING_URL_KEYS = ['serverAbrStreamingUrl', 'hlsManifestUrl', 'dashManifestUrl'];
const COMMENTS_HINT_DELAY_MS = 1500;
const COMMENTS_HINT_RETRY_MS = 1000;
const COMMENTS_HINT_MAX_RETRIES = 3;
const STATIC_ASSETS_LS_KEY = 'ytho:static_assets_v1';
const STATIC_ASSETS_TTL_MS = 24 * 60 * 60 * 1000;
const HOME_INITIAL_KEEP = 8;
const HOME_FLUSH_CHUNK = 8;
const HOME_GRID_MAX_RETRIES = 45;

export function createPageLoadWarmups(
  ctx,
  attachPreconnect,
  preloadThumbs = null,
  preloadWatchPoster = null,
  preloadAsset = null,
  warmMediaOrigin = null
) {
  const { win, doc, config, stats } = ctx;
  const natives = ctx.natives || {};

  let discoveredJsUrl = null;
  let discoveredCssUrl = null;
  let cachedLs;
  let persistedAssets = null;
  let postLoadWarmupScheduled = false;
  let postLoadIdleId = null;
  let postLoadTimerId = null;
  let postLoadListenerBound = false;

  function getLocalStorage() {
    if (cachedLs === undefined) cachedLs = getSafeStorage(win, 'localStorage');
    return cachedLs;
  }

  function readStaticAssetsCache() {
    if (persistedAssets !== null) return persistedAssets;
    const ls = getLocalStorage();
    const raw = ls ? readJsonStorage(ls, STATIC_ASSETS_LS_KEY) : null;
    const now = Date.now();
    const out = { playerJs: null, playerCss: null, polymerJs: null, ts: 0 };
    if (isObj(raw)) {
      const ts = Number(raw.ts) || 0;
      if (ts > 0 && now - ts < STATIC_ASSETS_TTL_MS) {
        out.ts = ts;
        if (plaIsSafeStaticAssetUrl(raw.playerJs, '/s/player/', '.js')) out.playerJs = raw.playerJs;
        if (plaIsSafeStaticAssetUrl(raw.playerCss, '/s/player/', '.css')) out.playerCss = raw.playerCss;
        if (plaIsSafeStaticAssetUrl(raw.polymerJs, '/s/desktop/', '.js')) out.polymerJs = raw.polymerJs;
      }
    }
    persistedAssets = out;
    return out;
  }

  function persistStaticAssets(patch) {
    const cur = readStaticAssetsCache();
    let changed = false;
    if (patch.playerJs && plaIsSafeStaticAssetUrl(patch.playerJs, '/s/player/', '.js') && cur.playerJs !== patch.playerJs) {
      cur.playerJs = patch.playerJs;
      changed = true;
    }
    if (patch.playerCss && plaIsSafeStaticAssetUrl(patch.playerCss, '/s/player/', '.css') && cur.playerCss !== patch.playerCss) {
      cur.playerCss = patch.playerCss;
      changed = true;
    }
    if (patch.polymerJs && plaIsSafeStaticAssetUrl(patch.polymerJs, '/s/desktop/', '.js') && cur.polymerJs !== patch.polymerJs) {
      cur.polymerJs = patch.polymerJs;
      changed = true;
    }
    if (!changed) return;
    cur.ts = Date.now();
    const ls = getLocalStorage();
    if (ls) writeJsonStorage(ls, STATIC_ASSETS_LS_KEY, cur);
  }

  const canPreloadStatic = () =>
    Boolean(config.enabled && config.cdnPreconnect && win.navigator?.connection?.saveData !== true);

  function injectStaticPreload(asType, href, highPriority) {
    if (!href || !canPreloadStatic() || !isFn(preloadAsset)) return false;
    if (!doc?.head && !doc?.documentElement) {
      whenDocRootReady(doc, win, () => {
        if (canPreloadStatic()) preloadAsset(asType, href, highPriority);
      });
      return false;
    }
    return Boolean(preloadAsset(asType, href, highPriority));
  }

  function preloadCachedStaticAssets() {
    if (!canPreloadStatic()) return;
    if (!doc?.head && !doc?.documentElement) {
      whenDocRootReady(doc, win, preloadCachedStaticAssets);
      return;
    }
    const cached = readStaticAssetsCache();
    if (cached.polymerJs) injectStaticPreload('script', cached.polymerJs, false);
    if (isMediaPath(win.location?.pathname || '')) {
      if (cached.playerJs) injectStaticPreload('script', cached.playerJs, true);
      if (cached.playerCss) injectStaticPreload('style', cached.playerCss, true);
    }
  }

  function runPostLoadPlayerAssetWarmup() {
    postLoadIdleId = null;
    postLoadTimerId = null;
    if (!canPreloadStatic()) return;
    const js = discoveredJsUrl || readStaticAssetsCache().playerJs;
    const css = discoveredCssUrl || readStaticAssetsCache().playerCss;
    if (js && plaIsSafeStaticAssetUrl(js, '/s/player/', '.js')) injectStaticPreload('script', js, false);
    if (css && plaIsSafeStaticAssetUrl(css, '/s/player/', '.css')) injectStaticPreload('style', css, false);
  }

  function scheduleIdlePlayerWarmup() {
    if (postLoadIdleId != null || postLoadTimerId != null) return;
    if (isFn(natives.requestIdleCallback)) {
      try {
        postLoadIdleId = natives.requestIdleCallback(runPostLoadPlayerAssetWarmup, { timeout: 1200 });
        return;
      } catch {}
    }
    if (isFn(natives.setTimeout)) {
      postLoadTimerId = natives.setTimeout(runPostLoadPlayerAssetWarmup, 200);
    } else {
      runPostLoadPlayerAssetWarmup();
    }
  }

  function schedulePostLoadPlayerWarmup() {
    if (postLoadWarmupScheduled || !canPreloadStatic()) return;
    postLoadWarmupScheduled = true;
    if (doc?.readyState === 'complete') {
      scheduleIdlePlayerWarmup();
    } else if (!postLoadListenerBound && isFn(win?.addEventListener)) {
      postLoadListenerBound = true;
      win.addEventListener('load', scheduleIdlePlayerWarmup, { once: true, passive: true });
    }
  }

  function onPlayerAssetsDiscovered(jsUrl, cssUrl) {
    const validJs = plaIsSafeStaticAssetUrl(jsUrl, '/s/player/', '.js') ? jsUrl : null;
    const validCss = plaIsSafeStaticAssetUrl(cssUrl, '/s/player/', '.css') ? cssUrl : null;
    if (isStr(jsUrl) && jsUrl) discoveredJsUrl = jsUrl;
    if (isStr(cssUrl) && cssUrl) discoveredCssUrl = cssUrl;
    if (!validJs && !validCss) return;
    persistStaticAssets({ playerJs: validJs, playerCss: validCss });
    if (!canPreloadStatic()) return;
    const p = win.location?.pathname || '';
    if (isMediaPath(p)) {
      if (validJs) injectStaticPreload('script', validJs, true);
      if (validCss) injectStaticPreload('style', validCss, true);
    } else {
      schedulePostLoadPlayerWarmup();
    }
  }

  function scanPolymerScript() {
    if (!doc?.scripts || typeof doc.scripts.length !== 'number') return null;
    try {
      for (let i = 0; i < doc.scripts.length; i++) {
        const s = doc.scripts[i];
        const raw = s?.getAttribute?.('src') || s?.src || '';
        if (!raw || !raw.includes('desktop_polymer')) continue;
        let candidate = raw;
        if (!candidate.startsWith('/')) {
          try {
            const u = new URL(raw, win.location?.href || 'https://www.youtube.com/');
            candidate = `${u.pathname}${u.search}`;
          } catch {
            continue;
          }
        }
        if (plaIsSafeStaticAssetUrl(candidate, '/s/desktop/', '.js')) {
          persistStaticAssets({ polymerJs: candidate });
          return candidate;
        }
      }
    } catch {}
    return null;
  }

  function getDiscoveredAssets() {
    return { jsUrl: discoveredJsUrl, cssUrl: discoveredCssUrl };
  }

  const warmedPlayerResps = new WeakSet();
  let lastWarmedInitialPr = null;

  function warmMediaOriginFromResp(playerResp, fromSpa = false) {
    if (!config.enabled || !config.cdnPreconnect) return;
    if (!isObj(playerResp) || warmedPlayerResps.has(playerResp)) return;
    warmedPlayerResps.add(playerResp);
    if (playerResp === win.ytInitialPlayerResponse) lastWarmedInitialPr = playerResp;
    const p = win.location?.pathname || '';
    if (!fromSpa && !isMediaPath(p)) return;
    if (!fromSpa && p === '/watch') {
      preloadWatchPoster?.(playerResp);
    }
    const sd = playerResp.streamingData;
    if (!isObj(sd)) return;
    const rawUrls = [];
    for (let i = 0; i < STREAMING_URL_KEYS.length; i++) {
      const u = sd[STREAMING_URL_KEYS[i]];
      if (isStr(u) && u) rawUrls.push(u);
    }
    if (Array.isArray(sd.adaptiveFormats) && sd.adaptiveFormats.length > 0) {
      const fmts = sd.adaptiveFormats;
      const firstUrl = fmts[0]?.url;
      if (isStr(firstUrl) && firstUrl) rawUrls.push(firstUrl);
      let lastAudioUrl = null;
      for (let i = fmts.length - 1; i >= 0; i--) {
        const fmt = fmts[i];
        if (isStr(fmt?.url) && fmt.url && isStr(fmt.mimeType) && fmt.mimeType.startsWith('audio/')) {
          lastAudioUrl = fmt.url;
          break;
        }
      }
      if (!lastAudioUrl) {
        const tailUrl = fmts[fmts.length - 1]?.url;
        if (isStr(tailUrl) && tailUrl) lastAudioUrl = tailUrl;
      }
      if (lastAudioUrl) rawUrls.push(lastAudioUrl);
    }
    const warmedOrigins = new Set();
    for (let i = 0; i < rawUrls.length && warmedOrigins.size < 2; i++) {
      try {
        const u = new URL(rawUrls[i]);
        if (u.protocol === 'https:' && isGooglevideoHost(u.hostname) && !warmedOrigins.has(u.origin)) {
          warmedOrigins.add(u.origin);
          if (isFn(warmMediaOrigin)) warmMediaOrigin(u.origin);
          else attachPreconnect(u.origin, true, true);
        }
      } catch {}
    }
  }

  function warmInitialMediaOrigin() {
    warmMediaOriginFromResp(win.ytInitialPlayerResponse);
  }

  function warmInitialMediaIfChanged() {
    const pr = win.ytInitialPlayerResponse;
    if (pr && pr !== lastWarmedInitialPr) warmMediaOriginFromResp(pr);
  }

  function hookInitialPlayerResponseForWarmup() {
    if (ctx.unifiedInitialPrHook) return;
    if (!isMediaPath(win.location?.pathname || '')) return;
    hookWindowObjectProp(win, 'ytInitialPlayerResponse', (val) => warmMediaOriginFromResp(val), { onExisting: true });
  }

  // One-Shot window.ytInitialData SSR Trimmer (shares ctx.trimmedFeedObjs to prevent double-trimming SPA feeds)
  const trimmedInitialData = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());
  let pendingCommentsHintCleanup = null;

  function isWatchFlexyVisible() {
    if (!doc || !isFn(doc.querySelector)) return true;
    try {
      const flexy = doc.querySelector('ytd-watch-flexy');
      if (!flexy) return false;
      return typeof flexy.offsetHeight === 'number' ? flexy.offsetHeight > 100 : true;
    } catch {
      return true;
    }
  }

  function deferWatchCommentsHint(val) {
    if (!isFn(ctx.onWatchCommentsHint)) return;
    if (pendingCommentsHintCleanup) {
      pendingCommentsHintCleanup();
      pendingCommentsHintCleanup = null;
    }
    let fired = false;
    let loadDone = doc?.readyState === 'complete';
    let idleId = null;
    let delayTimer = null;
    let retries = 0;
    const natives = ctx.natives || {};

    const cleanup = () => {
      if (idleId != null && isFn(natives.cancelIdleCallback)) {
        try { natives.cancelIdleCallback(idleId); } catch {}
        idleId = null;
      }
      if (delayTimer != null && isFn(natives.clearTimeout)) {
        try { natives.clearTimeout(delayTimer); } catch {}
        delayTimer = null;
      }
      try { win?.removeEventListener?.('load', onWinLoad); } catch {}
      try { win?.removeEventListener?.('scroll', onScrollIntent); } catch {}
      try { win?.removeEventListener?.('wheel', onScrollIntent); } catch {}
      try { win?.removeEventListener?.('yt-navigate-start', onNavStart); } catch {}
      if (pendingCommentsHintCleanup === cleanup) pendingCommentsHintCleanup = null;
    };

    const run = () => {
      if (fired) return;
      fired = true;
      cleanup();
      const curPath = win.location?.pathname || '';
      if (config.enabled && (curPath === '/watch' || curPath.startsWith('/live/'))) {
        ctx.onWatchCommentsHint?.(val);
      }
    };

    const scheduleIdle = () => {
      if (fired || idleId != null) return;
      if (delayTimer != null && isFn(natives.clearTimeout)) {
        try { natives.clearTimeout(delayTimer); } catch {}
        delayTimer = null;
      }
      if (isFn(natives.requestIdleCallback)) {
        try {
          idleId = natives.requestIdleCallback(run, { timeout: 1500 });
          return;
        } catch {}
      }
      if (isFn(natives.setTimeout)) {
        delayTimer = natives.setTimeout(run, 200);
      } else {
        run();
      }
    };

    const checkFlexyThenIdle = () => {
      delayTimer = null;
      if (fired || !loadDone) return;
      if (isWatchFlexyVisible()) {
        scheduleIdle();
      } else if (retries < COMMENTS_HINT_MAX_RETRIES && isFn(natives.setTimeout)) {
        retries += 1;
        delayTimer = natives.setTimeout(checkFlexyThenIdle, COMMENTS_HINT_RETRY_MS);
      }
    };

    const armPostLoadDelay = () => {
      if (fired || !loadDone || delayTimer != null || idleId != null) return;
      if (isFn(natives.setTimeout)) {
        delayTimer = natives.setTimeout(checkFlexyThenIdle, COMMENTS_HINT_DELAY_MS);
      } else if (isWatchFlexyVisible()) {
        scheduleIdle();
      }
    };

    const onWinLoad = () => {
      loadDone = true;
      armPostLoadDelay();
    };

    const onScrollIntent = () => {
      if (fired || !loadDone) return;
      // Avoid reading flexy.offsetHeight synchronously inside scroll/wheel (forced layout reflow).
      if (!doc || !isFn(doc.querySelector) || Boolean(doc.querySelector('ytd-watch-flexy'))) {
        scheduleIdle();
      }
    };

    const onNavStart = () => {
      fired = true;
      cleanup();
    };

    pendingCommentsHintCleanup = cleanup;
    win?.addEventListener?.('scroll', onScrollIntent, { passive: true });
    win?.addEventListener?.('wheel', onScrollIntent, { passive: true });
    win?.addEventListener?.('yt-navigate-start', onNavStart, { once: true, passive: true });
    if (loadDone) {
      armPostLoadDelay();
    } else {
      win?.addEventListener?.('load', onWinLoad, { once: true, passive: true });
    }
  }

  // Progressive viewport-first Home richGridRenderer hydration (live browser DOM only)
  let pendingHomeHydrationCancel = null;

  function isLiveBrowserDom() {
    return Boolean(doc?.createElement && win?.customElements && isFn(win?.requestAnimationFrame));
  }

  function insertBeforeContinuation(arr, items) {
    if (!Array.isArray(arr) || items.length === 0) return;
    let idx = arr.length;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i]?.continuationItemRenderer !== undefined) {
        idx = i;
        break;
      }
    }
    const deduped = [];
    for (let i = 0; i < items.length; i++) {
      if (!arr.includes(items[i])) deduped.push(items[i]);
    }
    if (deduped.length > 0) arr.splice(idx, 0, ...deduped);
  }

  function scheduleProgressiveHomeHydration(plan) {
    if (!plan || !Array.isArray(plan.deferred) || plan.deferred.length === 0) return;
    if (pendingHomeHydrationCancel) {
      pendingHomeHydrationCancel();
      pendingHomeHydrationCancel = null;
    }

    const raf = natives.requestAnimationFrame || win.requestAnimationFrame?.bind(win);
    const cancelRaf = natives.cancelAnimationFrame || win.cancelAnimationFrame?.bind(win);
    if (!isFn(raf)) {
      insertBeforeContinuation(plan.contents, plan.deferred);
      plan.deferred.length = 0;
      return;
    }

    let cancelled = false;
    let rafId = null;
    let retries = 0;

    const cleanup = () => {
      if (rafId !== null && isFn(cancelRaf)) {
        try { cancelRaf(rafId); } catch {}
      }
      rafId = null;
      try { win?.removeEventListener?.('yt-navigate-start', onNavCancel); } catch {}
      if (pendingHomeHydrationCancel === cancel) pendingHomeHydrationCancel = null;
      if (ctx.homeDeferredPlan === plan && plan.deferred.length === 0) ctx.homeDeferredPlan = null;
    };

    const cancel = () => {
      cancelled = true;
      cleanup();
    };

    const onNavCancel = () => cancel();
    pendingHomeHydrationCancel = cancel;
    ctx.homeDeferredPlan = plan;
    win?.addEventListener?.('yt-navigate-start', onNavCancel, { once: true, passive: true });

    const flushChunk = () => {
      rafId = null;
      if (cancelled || !config.enabled) {
        cleanup();
        return;
      }
      const p = win.location?.pathname || '';
      if (p !== '/' && p !== '') {
        cleanup();
        return;
      }
      const grid =
        doc.querySelector?.('ytd-browse[page-subtype="home"] ytd-rich-grid-renderer') ||
        doc.querySelector?.('ytd-rich-grid-renderer') ||
        null;
      const ctrl = grid ? (grid.polymerController || grid.inst || grid) : null;
      let path = null;
      let targetArr = null;
      if (ctrl && Array.isArray(ctrl.contents)) {
        path = 'contents';
        targetArr = ctrl.contents;
      } else if (ctrl && Array.isArray(ctrl.data?.contents)) {
        path = 'data.contents';
        targetArr = ctrl.data.contents;
      } else if (grid && Array.isArray(grid.data?.contents)) {
        path = 'data.contents';
        targetArr = grid.data.contents;
      }

      if (!grid || !targetArr) {
        if (retries < HOME_GRID_MAX_RETRIES) {
          retries += 1;
          rafId = raf(flushChunk);
        } else {
          insertBeforeContinuation(plan.contents, plan.deferred);
          plan.deferred.length = 0;
          cleanup();
        }
        return;
      }

      const batch = plan.deferred.splice(0, HOME_FLUSH_CHUNK);
      if (targetArr !== plan.contents) {
        insertBeforeContinuation(plan.contents, batch);
      }
      const toInsert = [];
      for (let i = 0; i < batch.length; i++) {
        if (!targetArr.includes(batch[i])) toInsert.push(batch[i]);
      }

      if (toInsert.length > 0) {
        let insertIdx = targetArr.length;
        for (let i = 0; i < targetArr.length; i++) {
          if (targetArr[i]?.continuationItemRenderer !== undefined) {
            insertIdx = i;
            break;
          }
        }
        const beforeLen = targetArr.length;
        let splicedViaPolymer = false;
        if (isFn(ctrl?.splice) && path) {
          try {
            ctrl.splice(path, insertIdx, 0, ...toInsert);
            splicedViaPolymer = targetArr.length >= beforeLen + toInsert.length;
          } catch {}
        }
        if (!splicedViaPolymer) {
          if (targetArr.length === beforeLen) {
            targetArr.splice(insertIdx, 0, ...toInsert);
          }
          if (isFn(ctrl?.notifySplices) && path) {
            try {
              ctrl.notifySplices(path, [
                {
                  index: insertIdx,
                  removed: [],
                  addedCount: toInsert.length,
                  object: targetArr,
                  type: 'splice',
                },
              ]);
            } catch {}
          } else if (grid.data && targetArr === grid.data.contents) {
            try {
              grid.data = { ...grid.data, contents: targetArr.slice() };
            } catch {}
          }
        }
      }

      if (plan.deferred.length > 0) {
        rafId = raf(flushChunk);
      } else {
        cleanup();
      }
    };

    // Wait for first paint (2 rAF ticks) before progressively stamping deferred cards
    rafId = raf(() => {
      if (cancelled) return;
      rafId = raf(flushChunk);
    });
  }

  function processInitialData(val) {
    if (!config.enabled || !isObj(val) || trimmedInitialData.has(val)) return;
    trimmedInitialData.add(val);
    const p = win.location?.pathname || '';
    const res = trimInitialDataObject(val, config);
    if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    if ((p === '/' || p === '') && config.trimWatchPayload !== false && isLiveBrowserDom()) {
      const plan = extractDeferredHomeRichGridItems(val, HOME_INITIAL_KEEP);
      if (plan) {
        plan.data = val;
        scheduleProgressiveHomeHydration(plan);
      }
    }
    if (!isMediaPath(p)) {
      preloadThumbs?.(val);
    } else if (p === '/watch' || p.startsWith('/live/')) {
      deferWatchCommentsHint(val);
    }
  }

  function hookInitialDataForTrimming() {
    hookWindowObjectProp(win, 'ytInitialData', processInitialData, { onExisting: true });
  }

  function warmChannelAvatarOrigin() {
    if (config.enabled && config.cdnPreconnect && isChannelPath(win.location?.pathname || '')) {
      attachPreconnect('https://yt3.googleusercontent.com', false, true);
    }
  }

  function trimSpaHomeData(pageData) {
    if (!config.enabled || !isObj(pageData)) return;
    const resp = pageData.response;
    if (!isObj(resp) || trimmedInitialData.has(resp)) return;
    if (pageData.url !== '/' && pageData.endpoint?.browseEndpoint?.browseId !== 'FEwhat_to_watch') return;
    trimmedInitialData.add(resp);
    const res = trimInitialDataObject(resp, config);
    if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    if (config.trimWatchPayload !== false && isLiveBrowserDom()) {
      const plan = extractDeferredHomeRichGridItems(resp, HOME_INITIAL_KEEP);
      if (plan) {
        plan.data = resp;
        scheduleProgressiveHomeHydration(plan);
      }
    }
  }

  function cancelPostLoadWarmup() {
    if (postLoadIdleId != null && isFn(natives.cancelIdleCallback)) {
      try { natives.cancelIdleCallback(postLoadIdleId); } catch {}
      postLoadIdleId = null;
    }
    postLoadTimerId = clearTimer(natives, postLoadTimerId);
  }

  return {
    onAssetsDiscovered: onPlayerAssetsDiscovered,
    getDiscoveredAssets,
    preloadCachedStaticAssets,
    scanPolymerScript,
    cancelPostLoadWarmup,
    warmMedia: warmInitialMediaOrigin,
    warmMediaFromResp: warmMediaOriginFromResp,
    warmMediaIfChanged: warmInitialMediaIfChanged,
    hookPr: hookInitialPlayerResponseForWarmup,
    hookData: hookInitialDataForTrimming,
    deferCommentsHint: deferWatchCommentsHint,
    warmAvatar: warmChannelAvatarOrigin,
    trimSpaHome: trimSpaHomeData,
  };
}
