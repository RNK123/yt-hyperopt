import { callFetch, getApiEndpoint, getRequestUrl, getUrlHostname, isFn, isGooglevideoHost } from './dom-helpers.js';

const PASSTHROUGH_HOSTS = new Set([
  'i.ytimg.com',
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
  'lh3.googleusercontent.com',
  'fonts.gstatic.com',
  'www.gstatic.com',
  // Direct SponsorBlock fallback (e.g. unit tests without MV3 background proxy)
  'sponsor.ajay.app',
]);

function isPassthroughHost(host) {
  return isGooglevideoHost(host) || PASSTHROUGH_HOSTS.has(host) || host.endsWith('.i.ytimg.com');
}

function isSameOriginYoutubeUrl(urlStr) {
  if (!urlStr) return false;
  const c0 = urlStr.charCodeAt(0);
  if (c0 === 47) return urlStr.charCodeAt(1) !== 47; // relative '/...'
  return (
    c0 === 104 &&
    (urlStr.startsWith('https://www.youtube.com/') || urlStr.startsWith('https://m.youtube.com/'))
  );
}

export function installNetPipeline(ctx, handlers) {
  const { win, natives } = ctx;
  const nativeFetch = natives.fetch;
  if (!nativeFetch) return {};

  const { telemetry, pageLoad, watchTurbo, playerShield } = handlers;
  const onTelemetry = isFn(telemetry?.handleFetch) ? telemetry.handleFetch : null;
  const onCapture = isFn(watchTurbo?.captureFromFetch) ? watchTurbo.captureFromFetch : null;
  const onPageLoad = isFn(pageLoad?.handleFetch) ? pageLoad.handleFetch : null;
  const onWatchTurbo = isFn(watchTurbo?.handleFetch) ? watchTurbo.handleFetch : null;
  const onShieldOut = isFn(playerShield?.handleOutboundFetch) ? playerShield.handleOutboundFetch : null;
  const onShieldRes = isFn(playerShield?.handleFetchResponse) ? playerShield.handleFetchResponse : null;

  win.fetch = function hyperUnifiedFetch(input, init) {
    const urlStr = getRequestUrl(input);

    if (!isSameOriginYoutubeUrl(urlStr)) {
      const host = getUrlHostname(urlStr);
      if (host && isPassthroughHost(host)) return callFetch(nativeFetch, this, input, init);
    }

    if (onTelemetry) {
      const silenced = onTelemetry(urlStr);
      if (silenced) {
        if (onCapture && urlStr.includes('/youtubei/v1/')) onCapture(input, init);
        return silenced;
      }
    }

    const endpoint = getApiEndpoint(urlStr);
    if (!endpoint) return callFetch(nativeFetch, this, input, init);

    const isPlayerEp = endpoint === 'player' || endpoint === 'get_watch';
    let effInput = input;
    let effInit = init;
    if (onShieldOut && isPlayerEp) {
      const patched = onShieldOut(input, init, urlStr, endpoint);
      if (patched) {
        effInput = patched.input;
        effInit = patched.init;
      }
    }

    if (onCapture) onCapture(effInput, effInit);

    if (onPageLoad) {
      const cached = onPageLoad(effInput, effInit, urlStr, nativeFetch, this, null, endpoint);
      if (cached) return onShieldRes && isPlayerEp ? onShieldRes(urlStr, cached, endpoint) : cached;
    }

    const res = onWatchTurbo
      ? onWatchTurbo(effInput, effInit, urlStr, nativeFetch, this, null, endpoint)
      : callFetch(nativeFetch, this, effInput, effInit);
    return onShieldRes && isPlayerEp ? onShieldRes(urlStr, res, endpoint) : res;
  };

  return {};
}
