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
  runWhenDomReady,
  whenDocRootReady,
  writeJsonStorage,
} from '../dom-helpers.js';
import { trimInitialDataObject } from '../payload-trimmer.js';
import { plaIsSafeStaticAssetUrl } from './cold-preload.js';

const STREAMING_URL_KEYS = ['serverAbrStreamingUrl', 'hlsManifestUrl', 'dashManifestUrl'];
const COMMENTS_HINT_DELAY_MS = 1500;
const COMMENTS_HINT_RETRY_MS = 1000;
const COMMENTS_HINT_MAX_RETRIES = 3;
const STATIC_ASSETS_LS_KEY = 'ytho:static_assets_v1';
const STATIC_ASSETS_TTL_MS = 24 * 60 * 60 * 1000;
const POST_DCL_PLAYER_WARMUP_DELAY_MS = 260;
const POST_DCL_PLAYER_WARMUP_POLL_MS = 80;
const POST_DCL_PLAYER_WARMUP_CAP_MS = 1400;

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
  let polymerScanned = false;
  let polymerScanTimerId = null;

  function getLocalStorage() {
    if (cachedLs === undefined) cachedLs = getSafeStorage(win, 'localStorage');
    return cachedLs;
  }

  function readStaticAssetsCache() {
    if (persistedAssets !== null) return persistedAssets;
    const ls = getLocalStorage();
    const raw = ls ? readJsonStorage(ls, STATIC_ASSETS_LS_KEY) : null;
    const now = Date.now();
    const out = { playerJs: null, playerCss: null, polymerJs: null, desktopCss: null, schedulerJs: null, ts: 0 };
    if (isObj(raw)) {
      const ts = Number(raw.ts) || 0;
      if (ts > 0 && now - ts < STATIC_ASSETS_TTL_MS) {
        out.ts = ts;
        if (plaIsSafeStaticAssetUrl(raw.playerJs, '/s/player/', '.js')) out.playerJs = raw.playerJs;
        if (plaIsSafeStaticAssetUrl(raw.playerCss, '/s/player/', '.css')) out.playerCss = raw.playerCss;
        if (plaIsSafeStaticAssetUrl(raw.polymerJs, '/s/desktop/', '.js')) out.polymerJs = raw.polymerJs;
        if (plaIsSafeStaticAssetUrl(raw.desktopCss, '/s/desktop/', '.css')) out.desktopCss = raw.desktopCss;
        if (plaIsSafeStaticAssetUrl(raw.schedulerJs, '/s/desktop/', '.js')) out.schedulerJs = raw.schedulerJs;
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
    if (patch.desktopCss && plaIsSafeStaticAssetUrl(patch.desktopCss, '/s/desktop/', '.css') && cur.desktopCss !== patch.desktopCss) {
      cur.desktopCss = patch.desktopCss;
      changed = true;
    }
    if (patch.schedulerJs && plaIsSafeStaticAssetUrl(patch.schedulerJs, '/s/desktop/', '.js') && cur.schedulerJs !== patch.schedulerJs) {
      cur.schedulerJs = patch.schedulerJs;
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
    if (cached.polymerJs) injectStaticPreload('script', cached.polymerJs, true);
    if (cached.desktopCss) injectStaticPreload('style', cached.desktopCss, true);
    if (cached.schedulerJs) injectStaticPreload('script', cached.schedulerJs, false);
    if (isMediaPath(win.location?.pathname || '')) {
      if (cached.playerJs) injectStaticPreload('script', cached.playerJs, false);
      if (cached.playerCss) injectStaticPreload('style', cached.playerCss, true);
    }
  }

  function runPostLoadPlayerAssetWarmup() {
    postLoadIdleId = null;
    postLoadTimerId = null;
    if (!polymerScanned) scanPolymerScript();
    if (!canPreloadStatic()) return;
    const js = discoveredJsUrl || readStaticAssetsCache().playerJs;
    const css = discoveredCssUrl || readStaticAssetsCache().playerCss;
    if (js && plaIsSafeStaticAssetUrl(js, '/s/player/', '.js')) injectStaticPreload('script', js, false);
    if (css && plaIsSafeStaticAssetUrl(css, '/s/player/', '.css')) injectStaticPreload('style', css, false);
  }

  function isFeedHeroImgReady() {
    if (!doc || !isFn(doc.querySelector)) return true;
    try {
      if (!isMediaPath(win.location?.pathname || '')) {
        if (doc.readyState !== 'complete') return false;
        if (isFn(doc.querySelectorAll)) {
          const imgs = doc.querySelectorAll('ytd-rich-item-renderer img, ytd-video-renderer img');
          let ok = 0;
          for (let i = 0; i < imgs.length && ok < 6; i++) {
            if (imgs[i].complete && (typeof imgs[i].naturalWidth !== 'number' || imgs[i].naturalWidth > 0)) ok++;
          }
          return ok >= Math.min(6, imgs.length);
        }
      }
      const img = doc.querySelector('ytd-rich-item-renderer img, ytd-video-renderer img');
      if (!img) {
        return Boolean(
          doc.readyState === 'complete' &&
          (!isFn(doc.querySelectorAll) || doc.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer').length === 0)
        );
      }
      return Boolean(img.complete && (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0));
    } catch {
      return true;
    }
  }

  function scheduleIdlePlayerWarmup() {
    if (postLoadIdleId != null || postLoadTimerId != null) return;
    const armIdle = () => {
      postLoadTimerId = null;
      if (!canPreloadStatic()) return;
      if (isFn(natives.requestIdleCallback)) {
        try {
          postLoadIdleId = natives.requestIdleCallback(runPostLoadPlayerAssetWarmup, { timeout: 400 });
          return;
        } catch {}
      }
      runPostLoadPlayerAssetWarmup();
    };
    if (isFn(natives.setTimeout)) {
      let elapsed = POST_DCL_PLAYER_WARMUP_DELAY_MS;
      const checkHero = () => {
        postLoadTimerId = null;
        if (!canPreloadStatic()) return;
        const cap = isMediaPath(win.location?.pathname || '') ? POST_DCL_PLAYER_WARMUP_CAP_MS : 6000;
        if (isFeedHeroImgReady() || elapsed >= cap) {
          armIdle();
          return;
        }
        elapsed += POST_DCL_PLAYER_WARMUP_POLL_MS;
        postLoadTimerId = natives.setTimeout(checkHero, POST_DCL_PLAYER_WARMUP_POLL_MS);
      };
      postLoadTimerId = natives.setTimeout(checkHero, POST_DCL_PLAYER_WARMUP_DELAY_MS);
    } else {
      armIdle();
    }
  }

  function schedulePostLoadPlayerWarmup() {
    if (postLoadWarmupScheduled || !canPreloadStatic()) return;
    postLoadWarmupScheduled = true;
    if (doc?.readyState && doc.readyState !== 'loading') {
      scheduleIdlePlayerWarmup();
    } else if (!postLoadListenerBound && isFn(doc?.addEventListener)) {
      postLoadListenerBound = true;
      doc.addEventListener('DOMContentLoaded', scheduleIdlePlayerWarmup, { once: true, passive: true });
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
      if (validJs) injectStaticPreload('script', validJs, false);
      if (validCss) injectStaticPreload('style', validCss, true);
    } else {
      schedulePostLoadPlayerWarmup();
    }
  }

  function scanPolymerScript() {
    polymerScanned = true;
    polymerScanTimerId = clearTimer(natives, polymerScanTimerId);
    const patch = {};
    const toRelDesktop = (raw) => {
      if (!raw) return null;
      if (raw.startsWith('/')) return raw;
      try {
        const u = new URL(raw, win.location?.href || 'https://www.youtube.com/');
        return `${u.pathname}${u.search}`;
      } catch {
        return null;
      }
    };
    if (doc?.scripts && typeof doc.scripts.length === 'number') {
      try {
        for (let i = 0; i < doc.scripts.length; i++) {
          const s = doc.scripts[i];
          const raw = s?.getAttribute?.('src') || s?.src || '';
          if (!raw) continue;
          if (!patch.polymerJs && raw.includes('desktop_polymer')) {
            const c = toRelDesktop(raw);
            if (plaIsSafeStaticAssetUrl(c, '/s/desktop/', '.js')) patch.polymerJs = c;
          } else if (!patch.schedulerJs && raw.includes('scheduler')) {
            const c = toRelDesktop(raw);
            if (plaIsSafeStaticAssetUrl(c, '/s/desktop/', '.js')) patch.schedulerJs = c;
          }
          if (patch.polymerJs && patch.schedulerJs) break;
        }
      } catch {}
    }
    if (doc?.head && isFn(doc.head.querySelectorAll)) {
      try {
        const links = doc.head.querySelectorAll('link[rel="stylesheet"][href*="/s/desktop/"]');
        for (let i = 0; i < links.length; i++) {
          const raw = links[i]?.getAttribute?.('href') || links[i]?.href || '';
          if (!raw || !raw.includes('www-main-desktop')) continue;
          if (raw.includes('watch-page-skeleton')) continue;
          const c = toRelDesktop(raw);
          if (plaIsSafeStaticAssetUrl(c, '/s/desktop/', '.css')) {
            patch.desktopCss = c;
            break;
          }
        }
      } catch {}
    }
    if (patch.polymerJs || patch.schedulerJs || patch.desktopCss) {
      persistStaticAssets(patch);
    }
    return patch.polymerJs || null;
  }

  function scheduleDeferredPolymerScan() {
    if (polymerScanned || polymerScanTimerId != null) return;
    if (isFn(natives.setTimeout)) {
      polymerScanTimerId = natives.setTimeout(() => {
        polymerScanTimerId = null;
        if (!polymerScanned) scanPolymerScript();
      }, 600);
    } else {
      scanPolymerScript();
    }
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
      for (let i = 0; i < fmts.length; i++) {
        const fmt = fmts[i];
        const h = Number(fmt?.height) || 0;
        if (h >= 360 && h <= 720 && isStr(fmt?.url) && fmt.url) {
          rawUrls.push(fmt.url);
          break;
        }
      }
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
    const isColdPreDcl = !fromSpa && doc?.readyState === 'loading';
    const maxOrigins = isColdPreDcl ? 1 : 3;
    const warmedOrigins = new Set();
    for (let i = 0; i < rawUrls.length && warmedOrigins.size < maxOrigins; i++) {
      try {
        const u = new URL(rawUrls[i]);
        if (u.protocol === 'https:' && isGooglevideoHost(u.hostname) && !warmedOrigins.has(u.origin)) {
          warmedOrigins.add(u.origin);
          if (isColdPreDcl) {
            attachPreconnect(u.origin, true, true);
            if (isFn(warmMediaOrigin)) {
              const origin = u.origin;
              runWhenDomReady(ctx, () => warmMediaOrigin(origin));
            }
          } else if (isFn(warmMediaOrigin)) {
            warmMediaOrigin(u.origin);
          } else {
            attachPreconnect(u.origin, true, true);
          }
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

  function processInitialData(val) {
    if (!config.enabled || !isObj(val) || trimmedInitialData.has(val)) return;
    trimmedInitialData.add(val);
    const p = win.location?.pathname || '';
    const res = trimInitialDataObject(val, config);
    if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    if (!isMediaPath(p)) {
      preloadThumbs?.(val);
      if (!isMediaPath(win.location?.pathname || '')) ctx.onColdHomeInitialData?.(val);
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
  }

  function cancelPostLoadWarmup() {
    if (postLoadIdleId != null && isFn(natives.cancelIdleCallback)) {
      try { natives.cancelIdleCallback(postLoadIdleId); } catch {}
      postLoadIdleId = null;
    }
    postLoadTimerId = clearTimer(natives, postLoadTimerId);
    polymerScanTimerId = clearTimer(natives, polymerScanTimerId);
  }

  return {
    onAssetsDiscovered: onPlayerAssetsDiscovered,
    getDiscoveredAssets,
    preloadCachedStaticAssets,
    scanPolymerScript,
    scheduleDeferredPolymerScan,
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
