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
  if (!nativeFetch) return;

  const { telemetry, pageLoad, watchTurbo, playerShield } = handlers;
  const onTelemetry = isFn(telemetry?.handleFetch) ? telemetry.handleFetch : null;
  let onCapture = isFn(watchTurbo?.captureFromFetch) ? watchTurbo.captureFromFetch : null;
  const onPageLoad = isFn(pageLoad?.handleFetch) ? pageLoad.handleFetch : null;
  let onWatchTurbo = isFn(watchTurbo?.handleFetch) ? watchTurbo.handleFetch : null;
  const onShieldOut = isFn(playerShield?.handleOutboundFetch) ? playerShield.handleOutboundFetch : null;
  const onShieldRes = isFn(playerShield?.handleFetchResponse) ? playerShield.handleFetchResponse : null;

  // Keep hyperUnifiedFetch outermost even if another extension (e.g. uBlock Origin's
  // json-prune-fetch-response) wraps window.fetch later at document_start, while still
  // running downstream wrappers on non-intercepted requests without buffering split /get_watch streams.
  const downstreamWrappers = [];
  const activeAsyncWrappers = new Set();
  let chainDepth = 0;
  let chainCursor = 0;
  let sawSyncReentry = false;

  function callDownstream(thisArg, input, init, args) {
    if (downstreamWrappers.length === 0) {
      return callFetch(nativeFetch, thisArg, input, init, args);
    }
    let idx = chainDepth > 0 ? chainCursor - 1 : downstreamWrappers.length - 1;
    while (idx >= 0 && activeAsyncWrappers.has(downstreamWrappers[idx])) {
      idx -= 1;
    }
    if (idx < 0) {
      return callFetch(nativeFetch, thisArg, input, init, args);
    }
    const wrapper = downstreamWrappers[idx];
    const prevCursor = chainCursor;
    const prevSaw = sawSyncReentry;
    chainDepth += 1;
    chainCursor = idx;
    sawSyncReentry = false;
    let res;
    let reentered = false;
    try {
      res = callFetch(wrapper, thisArg, input, init, args);
      reentered = sawSyncReentry;
    } finally {
      chainDepth -= 1;
      chainCursor = prevCursor;
      sawSyncReentry = prevSaw;
    }
    if (!reentered && res && isFn(res.then)) {
      activeAsyncWrappers.add(wrapper);
      const release = () => activeAsyncWrappers.delete(wrapper);
      res.then(release, release);
    }
    return res;
  }

  function downstreamBaseFetch(input, init) {
    return callDownstream(this, input, init, arguments);
  }

  function hyperUnifiedFetch(input, init) {
    if (chainDepth > 0) {
      sawSyncReentry = true;
      return callDownstream(this, input, init, arguments);
    }

    const fastUrl = typeof input === 'string' ? input : input?.url;
    if (
      typeof fastUrl === 'string' &&
      fastUrl.charCodeAt(0) === 104 &&
      (fastUrl.startsWith('https://fonts.gstatic.com/') ||
        fastUrl.startsWith('https://i.ytimg.com/') ||
        fastUrl.startsWith('https://www.gstatic.com/') ||
        fastUrl.startsWith('https://yt3.ggpht.com/'))
    ) {
      return init === undefined ? nativeFetch(input) : nativeFetch.call(this, input, init);
    }

    const urlStr = typeof fastUrl === 'string' ? fastUrl : getRequestUrl(input);

    if (!isSameOriginYoutubeUrl(urlStr)) {
      const host = getUrlHostname(urlStr);
      if (host && isPassthroughHost(host)) return callFetch(nativeFetch, this, input, init, arguments);
    }

    if (onTelemetry) {
      const silenced = onTelemetry(urlStr);
      if (silenced) {
        if (onCapture && urlStr.includes('/youtubei/v1/')) onCapture(input, init);
        return silenced;
      }
    }

    const endpoint = getApiEndpoint(urlStr);
    if (!endpoint) return callDownstream(this, input, init, arguments);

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

    const baseFetch = downstreamWrappers.length > 0 ? downstreamBaseFetch : nativeFetch;

    if (onPageLoad) {
      const cached = onPageLoad(effInput, effInit, urlStr, baseFetch, this, null, endpoint);
      if (cached) return onShieldRes && isPlayerEp ? onShieldRes(urlStr, cached, endpoint) : cached;
    }

    const res = onWatchTurbo
      ? onWatchTurbo(effInput, effInit, urlStr, baseFetch, this, null, endpoint)
      : callFetch(baseFetch, this, effInput, effInit);
    return onShieldRes && isPlayerEp ? onShieldRes(urlStr, res, endpoint) : res;
  }

  let installedViaAccessor = false;
  try {
    const desc = Object.getOwnPropertyDescriptor(win, 'fetch');
    if (!desc || desc.configurable) {
      Object.defineProperty(win, 'fetch', {
        configurable: true,
        enumerable: desc ? desc.enumerable : true,
        get() {
          return hyperUnifiedFetch;
        },
        set(nextFetch) {
          if (!isFn(nextFetch) || nextFetch === hyperUnifiedFetch) return;
          if (nextFetch === nativeFetch) {
            downstreamWrappers.length = 0;
            activeAsyncWrappers.clear();
            return;
          }
          if (!downstreamWrappers.includes(nextFetch) && downstreamWrappers.length < 8) {
            downstreamWrappers.push(nextFetch);
          }
        },
      });
      installedViaAccessor = true;
    }
  } catch {
    installedViaAccessor = false;
  }
  if (!installedViaAccessor) {
    win.fetch = hyperUnifiedFetch;
  }

  return {
    registerWatchTurbo(nextWatchTurbo) {
      onCapture = isFn(nextWatchTurbo?.captureFromFetch) ? nextWatchTurbo.captureFromFetch : null;
      onWatchTurbo = isFn(nextWatchTurbo?.handleFetch) ? nextWatchTurbo.handleFetch : null;
    },
  };
}
