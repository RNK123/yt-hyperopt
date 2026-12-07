import { getApiEndpoint, getRequestUrl, getUrlHostname, isGooglevideoHost } from './dom-helpers.js';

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
  const onTelemetry = typeof telemetry?.handleFetch === 'function' ? telemetry.handleFetch : null;
  const onCapture = typeof watchTurbo?.captureFromFetch === 'function' ? watchTurbo.captureFromFetch : null;
  const onPageLoad = typeof pageLoad?.handleFetch === 'function' ? pageLoad.handleFetch : null;
  const onWatchTurbo = typeof watchTurbo?.handleFetch === 'function' ? watchTurbo.handleFetch : null;
  const onShieldOut =
    typeof playerShield?.handleOutboundFetch === 'function'
      ? playerShield.handleOutboundFetch
      : null;
  const onShieldRes =
    typeof playerShield?.handleFetchResponse === 'function'
      ? playerShield.handleFetchResponse
      : null;

  win.fetch = function hyperUnifiedFetch(input, init) {
    const urlStr = getRequestUrl(input);

    if (!isSameOriginYoutubeUrl(urlStr)) {
      const host = getUrlHostname(urlStr);
      if (host && isPassthroughHost(host)) {
        return init === undefined ? nativeFetch.call(this, input) : nativeFetch.call(this, input, init);
      }
    }

    if (onTelemetry) {
      const silenced = onTelemetry(urlStr);
      if (silenced) {
        if (onCapture && urlStr.includes('/youtubei/v1/')) {
          onCapture(input, init);
        }
        return silenced;
      }
    }

    const endpoint = getApiEndpoint(urlStr);
    if (!endpoint) {
      return init === undefined ? nativeFetch.call(this, input) : nativeFetch.call(this, input, init);
    }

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
      : effInit === undefined
        ? nativeFetch.call(this, effInput)
        : nativeFetch.call(this, effInput, effInit);
    return onShieldRes && isPlayerEp ? onShieldRes(urlStr, res, endpoint) : res;
  };

  return {};
}
