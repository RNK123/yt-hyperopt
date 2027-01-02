import { callFetch, getApiEndpoint, getRequestUrl, isFn, isGooglevideoHost, isStaticCdnOrigin } from './dom-helpers.js';
import { tsRange, tsScanHostPathRange } from './telemetry-silencer.js';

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

function isStaticAssetPath(urlStr, pathStart) {
  if (pathStart < 0 || urlStr.charCodeAt(pathStart) !== 47) return false;
  return (
    urlStr.startsWith('/s/', pathStart) ||
    urlStr.startsWith('/img/', pathStart) ||
    urlStr.startsWith('/yts/', pathStart)
  );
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

  // Shared IC-3 WeakSets so player-shield/request-hooks.js skips duplicate ingestWatchNext/onShortsMetaParsed work.
  const trimmedFeeds = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());
  const trimmedWn = ctx.trimmedWatchNextObjs || (ctx.trimmedWatchNextObjs = new WeakSet());

  const { telemetry, pageLoad, watchTurbo, playerShield } = handlers;
  const onTelemetry = isFn(telemetry?.handleFetch) ? telemetry.handleFetch : null;
  let onCapture = isFn(watchTurbo?.captureFromFetch) ? watchTurbo.captureFromFetch : null;
  const onPageLoad = isFn(pageLoad?.handleFetch) ? pageLoad.handleFetch : null;
  let onWatchTurbo = isFn(watchTurbo?.handleFetch) ? watchTurbo.handleFetch : null;
  const onShieldOut = isFn(playerShield?.handleOutboundFetch) ? playerShield.handleOutboundFetch : null;
  const onShieldRes = isFn(playerShield?.handleFetchResponse) ? playerShield.handleFetchResponse : null;
  const onEmptyTimedtext = isFn(playerShield?.handleEmptyTimedtext) ? playerShield.handleEmptyTimedtext : null;

  function extractReqVideoId(init) {
    const body = init?.body;
    if (typeof body !== 'string' || body.length < 16) return null;
    const keyIdx = body.indexOf('"videoId"');
    if (keyIdx === -1) return null;
    const colon = body.indexOf(':', keyIdx + 9);
    if (colon === -1) return null;
    const q1 = body.indexOf('"', colon + 1);
    if (q1 === -1) return null;
    const q2 = body.indexOf('"', q1 + 1);
    if (q2 === -1 || q2 - q1 - 1 > 20 || q2 - q1 - 1 < 6) return null;
    return body.slice(q1 + 1, q2);
  }

  function wrapShortsPlayerMetaJson(promise) {
    if (!isFn(promise?.then)) return promise;
    const { config } = ctx;
    if (!config?.enabled || !config?.hideLowViewRecs || !isFn(ctx.onShortsMetaParsed)) return promise;
    return promise.then((res) => {
      if (!res || res.status !== 200 || !isFn(res.json) || res.__ytHyperOptShortsMetaWrapped) return res;
      const origJson = res.json.bind(res);
      try {
        Object.defineProperty(res, '__ytHyperOptShortsMetaWrapped', { value: true });
        res.json = function hyperShortsMetaJson() {
          return origJson().then((data) => {
            if (data && typeof data === 'object' && (data.videoDetails !== undefined || data.playerResponse !== undefined)) {
              try { ctx.onShortsMetaParsed(data); } catch {}
            }
            return data;
          });
        };
      } catch {}
      return res;
    });
  }

  function wrapFeedResponseJson(promise, endpoint = null, reqVideoId = null) {
    if (!isFn(promise?.then)) return promise;
    const { config } = ctx;
    const wantTrim = Boolean(config?.trimWatchPayload || config?.hideLowViewRecs);
    const wantCommentGuard = endpoint === 'next' && Boolean(ctx.commentGuard);
    if (!config?.enabled || (!wantTrim && !wantCommentGuard)) return promise;
    const hasFeed = wantTrim && isFn(ctx.onFeedParsed);
    const hasWn = wantTrim && isFn(ctx.onWatchNextParsed);
    const wantShortsMeta = endpoint === 'reel/reel_item_watch' && Boolean(config?.hideLowViewRecs && isFn(ctx.onShortsMetaParsed));
    if (!hasFeed && !hasWn && !wantShortsMeta && !wantCommentGuard) return promise;
    const isNextEp = endpoint === 'next';
    return promise.then((res) => {
      if (!res || res.status !== 200 || !isFn(res.json) || res.__ytHyperOptFeedTrimmed) return res;
      const origJson = res.json.bind(res);
      try {
        Object.defineProperty(res, '__ytHyperOptFeedTrimmed', { value: true });
        res.json = function hyperTrimmedFeedJson() {
          return origJson().then((data) => {
            if (data && typeof data === 'object') {
              if (
                isNextEp &&
                (data.contents?.twoColumnWatchNextResults !== undefined ||
                  data.contents?.singleColumnWatchNextResults !== undefined)
              ) {
                if (!trimmedWn.has(data)) {
                  trimmedWn.add(data);
                  try { ctx.commentGuard?.ingestWatchNext?.(data); } catch {}
                  if (hasWn) {
                    try { ctx.onWatchNextParsed(data); } catch {}
                  }
                }
              } else if (!trimmedFeeds.has(data)) {
                trimmedFeeds.add(data);
                if (wantShortsMeta) {
                  try { ctx.onShortsMetaParsed(data, reqVideoId); } catch {}
                }
                if (hasFeed) {
                  try { ctx.onFeedParsed(data); } catch {}
                }
              }
            }
            return data;
          });
        };
      } catch {}
      return res;
    });
  }

  // Keep hyperUnifiedFetch outermost even if another extension (e.g. uBlock Origin's
  // json-prune-fetch-response) wraps window.fetch later at document_start, while still
  // running downstream wrappers on non-intercepted requests without buffering split /get_watch streams.
  const downstreamWrappers = [];
  const activeAsyncCalls = new Map();
  let chainDepth = 0;
  let chainCursor = 0;
  let sawSyncReentry = false;

  const hasWeakRef = typeof WeakRef === 'function';
  const wrapRef = (v) => (hasWeakRef && v && typeof v === 'object' ? new WeakRef(v) : v);
  const unwrapRef = (v) => (hasWeakRef && v instanceof WeakRef ? v.deref() : v);

  function consumeMatchingAsyncCall(wrapper, input, init) {
    const list = activeAsyncCalls.get(wrapper);
    if (!list || list.length === 0) return false;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const eInput = unwrapRef(entry.input);
      const eInit = unwrapRef(entry.init);
      if ((entry.hasInputObj && eInput === undefined) || (entry.hasInitObj && eInit === undefined)) {
        const last = list.length - 1;
        if (i !== last) list[i] = list[last];
        list.pop();
        i -= 1;
        continue;
      }
      if (eInput === input && eInit === init) {
        const last = list.length - 1;
        if (i !== last) list[i] = list[last];
        list.pop();
        if (list.length === 0) activeAsyncCalls.delete(wrapper);
        return true;
      }
    }
    if (list.length === 0) activeAsyncCalls.delete(wrapper);
    return false;
  }

  function callDownstream(thisArg, input, init, args) {
    if (downstreamWrappers.length === 0) {
      return callFetch(nativeFetch, thisArg, input, init, args);
    }
    let idx = chainDepth > 0 ? chainCursor - 1 : downstreamWrappers.length - 1;
    while (idx >= 0 && consumeMatchingAsyncCall(downstreamWrappers[idx], input, init)) {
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
      let list = activeAsyncCalls.get(wrapper);
      if (!list) {
        list = [];
        activeAsyncCalls.set(wrapper, list);
      }
      if (list.length >= 32) list.shift();
      const entry = {
        input: wrapRef(input),
        init: wrapRef(init),
        hasInputObj: Boolean(hasWeakRef && input && typeof input === 'object'),
        hasInitObj: Boolean(hasWeakRef && init && typeof init === 'object'),
      };
      list.push(entry);
      const release = () => {
        const cur = activeAsyncCalls.get(wrapper);
        if (!cur) return;
        const pos = cur.indexOf(entry);
        if (pos !== -1) {
          const last = cur.length - 1;
          if (pos !== last) cur[pos] = cur[last];
          cur.pop();
        }
        if (cur.length === 0) activeAsyncCalls.delete(wrapper);
      };
      res.then(release, release);
    }
    return res;
  }

  function downstreamBaseFetch(input, init) {
    return callDownstream(this === undefined ? win : this, input, init, arguments);
  }

  function callStaticBypass(thisArg, input, init, args) {
    return downstreamWrappers.length === 0
      ? (init === undefined ? nativeFetch(input) : nativeFetch.call(thisArg, input, init))
      : callDownstream(thisArg, input, init, args);
  }

  function hyperUnifiedFetch(input, init) {
    if (chainDepth > 0) {
      sawSyncReentry = true;
      return callDownstream(this, input, init, arguments);
    }

    const fastUrl = typeof input === 'string' ? input : input?.url;

    // Ultra-fast early exit: static CDN origins, googlevideo media, and same-origin
    // static asset paths never need telemetry/page-load/watch-turbo processing.
    // Policy: external static CDN & googlevideo media always bypass downstreamWrappers
    // directly to nativeFetch so zero-buffer streaming stays intact.
    if (typeof fastUrl === 'string' && fastUrl.startsWith('https://')) {
      if (isStaticCdnOrigin(fastUrl)) {
        return init === undefined ? nativeFetch(input) : nativeFetch.call(this, input, init);
      }
      const slash = fastUrl.indexOf('/', 8);
      const hostEnd = slash === -1 ? fastUrl.length : slash;
      if (hostEnd > 23 && fastUrl.startsWith('.googlevideo.com', hostEnd - 16)) {
        return init === undefined ? nativeFetch(input) : nativeFetch.call(this, input, init);
      }
    }

    if (
      typeof fastUrl === 'string' &&
      fastUrl.charCodeAt(0) === 47 &&
      fastUrl.charCodeAt(1) !== 47 &&
      isStaticAssetPath(fastUrl, 0)
    ) {
      return callStaticBypass(this, input, init, arguments);
    }

    const urlStr = typeof fastUrl === 'string' ? fastUrl : getRequestUrl(input);

    const isSameOrigin = isSameOriginYoutubeUrl(urlStr);
    let pathStart = -1;
    if (isSameOrigin && typeof urlStr === 'string') {
      pathStart = urlStr.charCodeAt(0) === 47 ? 0 : (urlStr.charCodeAt(8) === 119 ? 23 : 21);
      if (isStaticAssetPath(urlStr, pathStart)) {
        return callStaticBypass(this, input, init, arguments);
      }
    }
    if (!isSameOrigin) {
      if (tsScanHostPathRange(urlStr) && tsRange.he > tsRange.hs) {
        const host = tsRange.up
          ? urlStr.slice(tsRange.hs, tsRange.he).toLowerCase()
          : urlStr.slice(tsRange.hs, tsRange.he);
        if (isPassthroughHost(host)) return callFetch(nativeFetch, this, input, init, arguments);
      }
    }

    if (onTelemetry) {
      const silenced = onTelemetry(urlStr, isSameOrigin);
      if (silenced) {
        if (onCapture && urlStr.includes('/youtubei/v1/')) onCapture(input, init);
        return silenced;
      }
    }

    const endpoint = getApiEndpoint(urlStr);
    if (!endpoint) {
      const resPromise = callDownstream(this, input, init, arguments);
      if (
        isSameOrigin &&
        onEmptyTimedtext &&
        typeof urlStr === 'string' &&
        pathStart >= 0 &&
        urlStr.charCodeAt(pathStart) === 47 &&
        urlStr.startsWith('/api/timedtext', pathStart) &&
        !urlStr.includes('&pot=') &&
        !urlStr.includes('?pot=') &&
        isFn(resPromise?.then)
      ) {
        resPromise.then((res) => { if (res && res.status === 200 && res.headers?.get?.('content-length') === '0') { try { onEmptyTimedtext(urlStr); } catch {} } }, () => {});
      }
      return resPromise;
    }

    const isPlayerEp = endpoint === 'player' || endpoint === 'get_watch';
    const isFeedEp =
      endpoint === 'browse' ||
      endpoint === 'search' ||
      endpoint === 'next' ||
      endpoint === 'reel/reel_watch_sequence' ||
      endpoint === 'reel/reel_item_watch';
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

    const reqVideoId =
      endpoint === 'reel/reel_item_watch' && ctx.config?.enabled && ctx.config?.hideLowViewRecs
        ? extractReqVideoId(effInit)
        : null;

    if (onPageLoad) {
      const cached = onPageLoad(effInput, effInit, urlStr, baseFetch, this, null, endpoint);
      if (cached) {
        if (isPlayerEp) {
          const shielded = onShieldRes ? onShieldRes(urlStr, cached, endpoint) : cached;
          return wrapShortsPlayerMetaJson(shielded);
        }
        return isFeedEp ? wrapFeedResponseJson(cached, endpoint, reqVideoId) : cached;
      }
    }

    const res = onWatchTurbo
      ? onWatchTurbo(effInput, effInit, urlStr, baseFetch, this, null, endpoint)
      : endpoint === 'next' && ctx.config?.enabled && ctx.commentGuard
        ? ctx.commentGuard.guardColdNextFetch(effInput, effInit, baseFetch, this, null)
        : callFetch(baseFetch, this, effInput, effInit);
    if (isPlayerEp) {
      const shielded = onShieldRes ? onShieldRes(urlStr, res, endpoint) : res;
      return wrapShortsPlayerMetaJson(shielded);
    }
    return isFeedEp ? wrapFeedResponseJson(res, endpoint, reqVideoId) : res;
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
            activeAsyncCalls.clear();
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
