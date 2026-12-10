import { getYtcfgValue, hookWindowObjectProp, isChannelPath, isFn, isGooglevideoHost, isMediaPath, isObj, isStr, runWhenDomReady } from '../dom-helpers.js';
import { extractPlayerAssetsFromWpcc } from '../ytcfg-patcher.js';
import { trimInitialDataObject } from '../payload-trimmer.js';
import { plaAppendPreloadLink } from './cold-preload.js';

const PLAYER_BASE_JS_RE = /\/s\/player\/[^/]+\/.*base\.js/;
const PLAYER_CSS_RE = /www-player\.css/;
const STREAMING_URL_KEYS = ['serverAbrStreamingUrl', 'hlsManifestUrl', 'dashManifestUrl'];

function plaStripQuery(raw) {
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

function isSafePlayerAssetUrl(rawUrl, expectedExt) {
  if (!isStr(rawUrl) || !rawUrl.startsWith('/s/player/')) return false;
  const len = rawUrl.length;
  let pathEnd = len;
  let inQuery = false;
  for (let i = 10; i < len; i++) {
    const c = rawUrl.charCodeAt(i);
    if (!inQuery) {
      if (c === 63) { // '?'
        if (i === 10) return false;
        pathEnd = i;
        inQuery = true;
        continue;
      }
      const ok =
        (c >= 97 && c <= 122) || // a-z
        (c >= 65 && c <= 90) ||  // A-Z
        (c >= 48 && c <= 57) ||  // 0-9
        c === 46 || c === 95 || c === 47 || c === 64 || c === 126 || c === 45; // . _ / @ ~ -
      if (!ok) return false;
    } else {
      const ok =
        (c >= 97 && c <= 122) ||
        (c >= 65 && c <= 90) ||
        (c >= 48 && c <= 57) ||
        c === 46 || c === 95 || c === 61 || c === 38 || c === 37 || c === 45; // . _ = & % -
      if (!ok) return false;
    }
  }
  if (pathEnd <= 10) return false;
  const extLen = expectedExt.length;
  return pathEnd >= extLen && rawUrl.startsWith(expectedExt, pathEnd - extLen);
}

export function createPageLoadWarmups(ctx, attachPreconnect, preloadThumbs = null, preloadWatch = null) {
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
    if (canWarm() && isMediaPath(win.location?.pathname || '')) {
      preloadPair(discoveredJsUrl, discoveredCssUrl);
    }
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
    if (isMediaPath(win.location?.pathname || '')) {
      runWhenDomReady(ctx, () => {
        const { jsUrl } = resolvePlayerAssetUrls();
        if (jsUrl) preloadPlayerAsset(jsUrl, '.js', 'script', true);
      });
    }
  }

  const warmedPlayerResps = new WeakSet();
  let lastWarmedInitialPr = null;

  function warmMediaOriginFromResp(playerResp, fromSpa = false) {
    if (!config.enabled || !config.cdnPreconnect) return;
    if (!isObj(playerResp) || warmedPlayerResps.has(playerResp)) return;
    warmedPlayerResps.add(playerResp);
    if (playerResp === win.ytInitialPlayerResponse) lastWarmedInitialPr = playerResp;
    if (!fromSpa && !isMediaPath(win.location?.pathname || '')) return;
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

  function processInitialData(val) {
    if (!config.enabled || !isObj(val) || trimmedInitialData.has(val)) return;
    trimmedInitialData.add(val);
    const p = win.location?.pathname || '';
    const res = trimInitialDataObject(val, config);
    if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    if (!isMediaPath(p)) {
      preloadThumbs?.(val);
    } else if (p === '/watch' || p.startsWith('/live/')) {
      preloadWatch?.(val, false);
      ctx.onWatchCommentsHint?.(val);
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
