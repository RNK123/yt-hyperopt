import {
  hookWindowObjectProp,
  isChannelPath,
  isFn,
  isGooglevideoHost,
  isMediaPath,
  isObj,
  isShortsPath,
  isStr,
  whenDocRootReady,
} from '../dom-helpers.js';
import { trimInitialDataObject } from '../payload-trimmer.js';
import { plaIsSafeStaticAssetUrl } from './cold-preload.js';

const STREAMING_URL_KEYS = ['serverAbrStreamingUrl', 'hlsManifestUrl', 'dashManifestUrl'];

function extractHttpsOriginAndHost(rawUrl) {
  if (!isStr(rawUrl) || !rawUrl.startsWith('https://')) return null;
  let end = rawUrl.length;
  const slashIdx = rawUrl.indexOf('/', 8);
  const queryIdx = rawUrl.indexOf('?', 8);
  const hashIdx = rawUrl.indexOf('#', 8);
  if (slashIdx !== -1 && slashIdx < end) end = slashIdx;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  if (end <= 8) return null;
  const authority = rawUrl.slice(8, end);
  if (authority.indexOf('@') !== -1) return null;
  const colonIdx = authority.indexOf(':');
  const host = (colonIdx !== -1 ? authority.slice(0, colonIdx) : authority).toLowerCase();
  if (!host) return null;
  const port = colonIdx !== -1 ? authority.slice(colonIdx + 1) : '';
  const origin = !port || port === '443' ? `https://${host}` : `https://${host}:${port}`;
  return { origin, host };
}

export function createPageLoadWarmups(
  ctx,
  attachPreconnect,
  _preloadThumbs = null,
  preloadWatchPoster = null,
  preloadAsset = null,
  warmMediaOrigin = null
) {
  const { win, doc, config, stats } = ctx;

  let discoveredJsUrl = null;
  let discoveredCssUrl = null;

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

  // Only preload player assets when already on an active media route (/watch, /shorts, /live, /embed).
  // Never speculatively load 3 MB player base.js / www-player.css on Home, Search, or Subscriptions.
  function onPlayerAssetsDiscovered(jsUrl, cssUrl) {
    const validJs = plaIsSafeStaticAssetUrl(jsUrl, '/s/player/', '.js') ? jsUrl : null;
    const validCss = plaIsSafeStaticAssetUrl(cssUrl, '/s/player/', '.css') ? cssUrl : null;
    if (isStr(jsUrl) && jsUrl) discoveredJsUrl = jsUrl;
    if (isStr(cssUrl) && cssUrl) discoveredCssUrl = cssUrl;
    if (!validJs && !validCss || !canPreloadStatic()) return;
    if (isMediaPath(win.location?.pathname || '')) {
      if (validJs) injectStaticPreload('script', validJs, false);
      if (validCss) injectStaticPreload('style', validCss, false);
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
    if (!fromSpa && (p === '/watch' || p.startsWith('/live/') || p.startsWith('/shorts/'))) {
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
    const maxOrigins = isColdPreDcl ? 2 : 4;
    const warmedOrigins = new Set();
    for (let i = 0; i < rawUrls.length && warmedOrigins.size < maxOrigins; i++) {
      const parsed = extractHttpsOriginAndHost(rawUrls[i]);
      if (parsed && isGooglevideoHost(parsed.host) && !warmedOrigins.has(parsed.origin)) {
        warmedOrigins.add(parsed.origin);
        if (isColdPreDcl) {
          attachPreconnect(parsed.origin, true, true);
        } else if (isFn(warmMediaOrigin)) {
          warmMediaOrigin(parsed.origin);
        } else {
          attachPreconnect(parsed.origin, true, true);
        }
      }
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

  function processInitialData(val) {
    if (!config.enabled || !isObj(val) || trimmedInitialData.has(val)) return;
    trimmedInitialData.add(val);
    const p = win.location?.pathname || '';
    if (isShortsPath(p)) {
      if (config.hideLowViewRecs) {
        try { ctx.onShortsMetaParsed?.(val); } catch {}
      }
      if (Array.isArray(val.entries) || Array.isArray(val.reelWatchSequenceResponse?.entries)) {
        const res = trimInitialDataObject(val, config);
        if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
      }
      return;
    }
    if (p === '/watch' || p.startsWith('/live/')) {
      if (ctx.commentGuard) ctx.commentGuard.ingestWatchNext?.(val);
      else ctx.bufferEarlyWatchNext?.(val);
    }
    const res = trimInitialDataObject(val, config, {
      isHomePath: p === '/' || p === '',
      isWatchPath: p === '/watch' || p.startsWith('/live/'),
    });
    if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    if (!isMediaPath(p)) {
      ctx.onColdHomeInitialData?.(val);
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
    const res = trimInitialDataObject(resp, config, { isHomePath: true });
    if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
  }

  return {
    onAssetsDiscovered: onPlayerAssetsDiscovered,
    getDiscoveredAssets,
    cancelPostLoadWarmup() {},
    warmMedia: warmInitialMediaOrigin,
    warmMediaFromResp: warmMediaOriginFromResp,
    warmMediaIfChanged: warmInitialMediaIfChanged,
    hookPr: hookInitialPlayerResponseForWarmup,
    hookData: hookInitialDataForTrimming,
    deferCommentsHint() {},
    warmAvatar: warmChannelAvatarOrigin,
    trimSpaHome: trimSpaHomeData,
  };
}
