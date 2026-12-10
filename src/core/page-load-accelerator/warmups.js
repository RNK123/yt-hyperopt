import { getYtcfgValue, hookWindowObjectProp, isChannelPath, isFn, isGooglevideoHost, isMediaPath, isObj, isStr, runWhenDomReady } from '../dom-helpers.js';
import { extractPlayerAssetsFromWpcc } from '../ytcfg-patcher.js';
import { trimInitialDataObject } from '../payload-trimmer.js';
import { plaAppendPreloadLink } from './cold-preload.js';

const PLAYER_BASE_JS_RE = /\/s\/player\/[^/]+\/.*base\.js/;
const PLAYER_CSS_RE = /www-player\.css/;
const STREAMING_URL_KEYS = ['serverAbrStreamingUrl', 'hlsManifestUrl', 'dashManifestUrl'];

const SAFE_PLAYER_ASSET_RE = /^\/s\/player\/[A-Za-z0-9._/@~-]+(?:\?[A-Za-z0-9._=&%-]*)?$/;

function plaStripQuery(raw) {
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

function isSafePlayerAssetUrl(rawUrl, expectedExt) {
  if (!isStr(rawUrl) || !rawUrl.startsWith('/s/player/')) return false;
  if (!SAFE_PLAYER_ASSET_RE.test(rawUrl)) return false;
  return plaStripQuery(rawUrl).endsWith(expectedExt);
}

export function createPageLoadWarmups(ctx, attachPreconnect, preloadThumbs = null, preloadWatch = null, preloadWatchPoster = null) {
  const { win, doc, config, stats } = ctx;

  // Safe Player Bundle Warmup (base.js + www-player.css)
  const preloadedAssets = new Set();
  const loadedAssetCache = new Set();
  let playerWarmupScheduled = false;
  let discoveredJsUrl = null;
  let discoveredCssUrl = null;

  const canWarm = () =>
    Boolean(config.enabled && config.cdnPreconnect && win.navigator?.connection?.saveData !== true);

  function resolvePlayerAssetUrls(hintJsUrl = null, hintCssUrl = null) {
    const wpccAssets = extractPlayerAssetsFromWpcc(getYtcfgValue(win, 'WEB_PLAYER_CONTEXT_CONFIGS'));
    const jsUrl = hintJsUrl || wpccAssets.jsUrl || getYtcfgValue(win, 'PLAYER_JS_URL') || discoveredJsUrl;
    const cssUrl = hintCssUrl || wpccAssets.cssUrl || getYtcfgValue(win, 'PLAYER_CSS_URL') || discoveredCssUrl;
    if (isStr(jsUrl) && jsUrl) discoveredJsUrl = jsUrl;
    if (isStr(cssUrl) && cssUrl) discoveredCssUrl = cssUrl;
    return { jsUrl, cssUrl };
  }

  function preloadPlayerAsset(url, ext, asType, highPriority = true, sharedScan = null) {
    if (!canWarm()) return false;
    const head = doc.head || doc.documentElement;
    if (!head || !isFn(doc.createElement)) return false;
    if (!isSafePlayerAssetUrl(url, ext) || preloadedAssets.has(url)) return false;
    preloadedAssets.add(url);
    if (isAssetAlreadyLoaded(url, ext, sharedScan)) return false;
    plaAppendPreloadLink(doc, head, asType, url, highPriority);
    return true;
  }

  function preloadPair(jsUrl, cssUrl) {
    const needJs = Boolean(jsUrl && !preloadedAssets.has(jsUrl));
    const needCss = Boolean(cssUrl && !preloadedAssets.has(cssUrl));
    if (!needJs && !needCss) return;
    const sharedScan = {};
    if (needJs) preloadPlayerAsset(jsUrl, '.js', 'script', true, sharedScan);
    if (needCss) preloadPlayerAsset(cssUrl, '.css', 'style', true, sharedScan);
  }

  function onPlayerAssetsDiscovered(jsUrl, cssUrl) {
    if (isStr(jsUrl) && jsUrl) discoveredJsUrl = jsUrl;
    if (isStr(cssUrl) && cssUrl) discoveredCssUrl = cssUrl;
  }

  function warmPlayerAssetsForIntent() {
    if (!canWarm()) return;
    if (discoveredJsUrl && discoveredCssUrl && preloadedAssets.has(discoveredJsUrl) && preloadedAssets.has(discoveredCssUrl)) {
      return;
    }
    const { jsUrl, cssUrl } = resolvePlayerAssetUrls();
    preloadPair(jsUrl, cssUrl);
  }

  function isAssetAlreadyLoaded(url, ext, sharedScan = null) {
    const pathOnly = plaStripQuery(url);
    if (loadedAssetCache.has(pathOnly)) return true;
    const isJs = ext === '.js';
    const matchesAssetPath = (raw) => {
      if (!isStr(raw) || !raw) return false;
      const rawPath = plaStripQuery(raw);
      return rawPath === pathOnly || rawPath.endsWith(pathOnly) || (isJs ? PLAYER_BASE_JS_RE : PLAYER_CSS_RE).test(rawPath);
    };

    let scannedScripts = false;
    if (isJs && doc.scripts && typeof doc.scripts.length === 'number') {
      scannedScripts = true;
      try {
        for (let i = 0; i < doc.scripts.length; i++) {
          const s = doc.scripts[i];
          if (matchesAssetPath(s?.getAttribute?.('src') || s?.src || '')) {
            loadedAssetCache.add(pathOnly);
            return true;
          }
        }
      } catch {
        scannedScripts = false;
      }
    }

    const qRoot = isJs ? doc : (doc.head && isFn(doc.head.querySelector) ? doc.head : doc);
    if ((!isJs || !scannedScripts) && isFn(qRoot.querySelector)) {
      const tag = isJs ? 'script' : 'link';
      const attr = isJs ? 'src' : 'href';
      try {
        if (
          matchesAssetPath(qRoot.querySelector(`${tag}[${attr}*="/s/player/"]`)?.[attr]) ||
          qRoot.querySelector(`${tag}[${attr}="${url}"]`)
        ) {
          loadedAssetCache.add(pathOnly);
          return true;
        }
      } catch {}
    }

    if (!doc.scripts && !isFn(doc.querySelector) && isFn(doc.querySelectorAll)) {
      try {
        let nodes = sharedScan?.domNodes;
        if (nodes === undefined) {
          nodes = doc.querySelectorAll('script[src], link[href]');
          if (sharedScan) sharedScan.domNodes = nodes;
        }
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const raw = el.getAttribute?.('src') || el.getAttribute?.('href') || el.src || el.href || '';
          if (matchesAssetPath(raw)) {
            loadedAssetCache.add(pathOnly);
            return true;
          }
        }
      } catch {}
    }

    if ((!doc.readyState || doc.readyState === 'complete') && isFn(win.performance?.getEntriesByType)) {
      try {
        let entries = sharedScan?.perfEntries;
        if (entries === undefined) {
          entries = win.performance.getEntriesByType('resource');
          if (sharedScan) sharedScan.perfEntries = entries;
        }
        if (Array.isArray(entries)) {
          for (let i = 0; i < entries.length; i++) {
            if (matchesAssetPath(entries[i]?.name)) {
              loadedAssetCache.add(pathOnly);
              return true;
            }
          }
        }
      } catch {}
    }
    return false;
  }

  function schedulePlayerWarmup() {
    if (playerWarmupScheduled) return;
    playerWarmupScheduled = true;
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
          attachPreconnect(u.origin, true, true);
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
    if (!isMediaPath(win.location?.pathname || '')) return;
    hookWindowObjectProp(win, 'ytInitialPlayerResponse', (val) => warmMediaOriginFromResp(val), { onExisting: true });
  }

  // One-Shot window.ytInitialData SSR Trimmer (shares ctx.trimmedFeedObjs to prevent double-trimming SPA feeds)
  const trimmedInitialData = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());
  let pendingCommentsHintCleanup = null;

  function deferWatchCommentsHint(val) {
    if (!isFn(ctx.onWatchCommentsHint)) return;
    const isColdLoading = !doc?.readyState || doc.readyState !== 'complete';
    if (!isColdLoading) {
      ctx.onWatchCommentsHint(val);
      return;
    }
    if (pendingCommentsHintCleanup) {
      pendingCommentsHintCleanup();
      pendingCommentsHintCleanup = null;
    }
    let fired = false;
    let idleId = null;
    let fallbackTimer = null;
    const natives = ctx.natives || {};
    const cleanup = () => {
      if (idleId != null && isFn(natives.cancelIdleCallback)) {
        try { natives.cancelIdleCallback(idleId); } catch {}
        idleId = null;
      }
      if (fallbackTimer != null && isFn(natives.clearTimeout)) {
        try { natives.clearTimeout(fallbackTimer); } catch {}
        fallbackTimer = null;
      }
      try { doc?.removeEventListener?.('playing', onVideoReady, true); } catch {}
      try { doc?.removeEventListener?.('canplay', onVideoReady, true); } catch {}
      try { win?.removeEventListener?.('load', onWinLoad); } catch {}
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
      if (fired || idleId != null || fallbackTimer != null) return;
      if (isFn(natives.requestIdleCallback)) {
        try {
          idleId = natives.requestIdleCallback(run, { timeout: 1500 });
          return;
        } catch {}
      }
      if (isFn(natives.setTimeout)) {
        fallbackTimer = natives.setTimeout(run, 200);
      } else {
        run();
      }
    };
    const onVideoReady = (ev) => {
      if (ev?.target?.tagName === 'VIDEO') scheduleIdle();
    };
    const onWinLoad = () => scheduleIdle();
    const onNavStart = () => {
      fired = true;
      cleanup();
    };
    pendingCommentsHintCleanup = cleanup;
    try {
      const video = doc?.querySelector?.('video');
      if (video && !video.paused && video.readyState >= 3) {
        scheduleIdle();
        return;
      }
    } catch {}
    doc?.addEventListener?.('playing', onVideoReady, { capture: true, passive: true });
    doc?.addEventListener?.('canplay', onVideoReady, { capture: true, passive: true });
    win?.addEventListener?.('load', onWinLoad, { once: true, passive: true });
    win?.addEventListener?.('yt-navigate-start', onNavStart, { once: true, passive: true });
  }

  function processInitialData(val) {
    if (!config.enabled || !isObj(val) || trimmedInitialData.has(val)) return;
    trimmedInitialData.add(val);
    const p = win.location?.pathname || '';
    const res = trimInitialDataObject(val, config);
    if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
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
  }

  return {
    warmAssetsForIntent: warmPlayerAssetsForIntent,
    onAssetsDiscovered: onPlayerAssetsDiscovered,
    scheduleAssets: schedulePlayerWarmup,
    warmMedia: warmInitialMediaOrigin,
    warmMediaFromResp: warmMediaOriginFromResp,
    warmMediaIfChanged: warmInitialMediaIfChanged,
    hookPr: hookInitialPlayerResponseForWarmup,
    hookData: hookInitialDataForTrimming,
    warmAvatar: warmChannelAvatarOrigin,
    trimSpaHome: trimSpaHomeData,
  };
}
