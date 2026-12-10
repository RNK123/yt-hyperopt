import { hookWindowObjectProp, isChannelPath, isFn, isGooglevideoHost, isMediaPath, isObj, isStr } from '../dom-helpers.js';
import { trimInitialDataObject } from '../payload-trimmer.js';

const STREAMING_URL_KEYS = ['serverAbrStreamingUrl', 'hlsManifestUrl', 'dashManifestUrl'];
const COMMENTS_HINT_DELAY_MS = 1500;
const COMMENTS_HINT_RETRY_MS = 1000;
const COMMENTS_HINT_MAX_RETRIES = 3;

export function createPageLoadWarmups(ctx, attachPreconnect, preloadThumbs = null, preloadWatchPoster = null) {
  const { win, doc, config, stats } = ctx;

  let discoveredJsUrl = null;
  let discoveredCssUrl = null;

  function onPlayerAssetsDiscovered(jsUrl, cssUrl) {
    if (isStr(jsUrl) && jsUrl) discoveredJsUrl = jsUrl;
    if (isStr(cssUrl) && cssUrl) discoveredCssUrl = cssUrl;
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
    onAssetsDiscovered: onPlayerAssetsDiscovered,
    getDiscoveredAssets,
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
