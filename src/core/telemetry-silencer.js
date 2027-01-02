import { SAFE_YTI_HEADERS, getRequestUrl, isFn, isGooglevideoHost, isStaticCdnOrigin, isStr } from './dom-helpers.js';

const PRESERVE_PATH_RE =
  /\/(?:api\/(?:timedtext|stats\/(?:watchtime|playback|atr)|jnn\/|drm\/)|youtubei\/v1\/(?:att\/|get_watch|reel\/|player|next|browse|search|feedback|comment|live_chat))/;

const JSON_200_PATH_RE = /\/youtubei\/v1\/(?:log_event|log_interaction|pcs\/activeview|error_204)/;

const EMPTY_204_PATH_RE =
  /\/(?:api\/stats\/(?:qoe|delayplay|ads)|ptracking|get_midroll_info|pagead\/(?:interaction|adview|paralleladview|viewthroughconversion|conversion|gen_204|1p-user-list\/|lvz|ad_status)|pcs\/activeview|(?:csi|error|generate)_204)/;

const TELEMETRY_HINT_RE = /log_event|log_interaction|play\.google\.com\/log|stats\/|ptracking|get_midroll_info|activeview|pagead\/|_204/;

const STATS_EMPTY204_PREFIXES = 'qoe delayplay ads'.split(' ');

function isYtiPreservedAt(rawUrl, pos) {
  switch (rawUrl.charCodeAt(pos)) {
    case 97: return rawUrl.startsWith('att/', pos);
    case 98: return rawUrl.startsWith('browse', pos);
    case 99: return rawUrl.startsWith('comment', pos);
    case 102: return rawUrl.startsWith('feedback', pos);
    case 103: return rawUrl.startsWith('get_watch', pos);
    case 108: return rawUrl.startsWith('live_chat', pos);
    case 110: return rawUrl.startsWith('next', pos);
    case 112: return rawUrl.startsWith('player', pos);
    case 114: return rawUrl.startsWith('reel/', pos);
    case 115: return rawUrl.startsWith('search', pos);
    default: return false;
  }
}

function isPageadEmpty204At(rawUrl, pos) {
  switch (rawUrl.charCodeAt(pos)) {
    case 49: return rawUrl.startsWith('1p-user-list/', pos);
    case 97: return rawUrl.startsWith('adview', pos) || rawUrl.startsWith('ad_status', pos);
    case 99: return rawUrl.startsWith('conversion', pos);
    case 103: return rawUrl.startsWith('gen_204', pos);
    case 105: return rawUrl.startsWith('interaction', pos);
    case 108: return rawUrl.startsWith('lvz', pos);
    case 112: return rawUrl.startsWith('paralleladview', pos);
    case 118: return rawUrl.startsWith('viewthroughconversion', pos);
    default: return false;
  }
}

const SPOOF_GET_HEADER_JSON = (name) =>
  String(name).toLowerCase() === 'content-type' ? 'application/json' : null;
const SPOOF_GET_HEADER_EMPTY = () => null;
const SPOOF_GET_ALL_HEADERS_JSON = () => 'content-type: application/json\r\n';
const SPOOF_GET_ALL_HEADERS_EMPTY = () => '';

function defineConfigurableProp(obj, prop, value) {
  Object.defineProperty(obj, prop, { value, configurable: true });
}

function isMediaCdnHost(hostname) {
  return isGooglevideoHost(hostname) || hostname.endsWith('.c.youtube.com');
}

function isMediaCdnHostRange(rawUrl, hs, he, hasUpper) {
  const len = he - hs;
  if (!hasUpper) {
    return (
      (len === 15 && rawUrl.startsWith('googlevideo.com', hs)) ||
      (len > 16 && rawUrl.startsWith('.googlevideo.com', he - 16)) ||
      (len > 14 && rawUrl.startsWith('.c.youtube.com', he - 14))
    );
  }
  return isMediaCdnHost(rawUrl.slice(hs, he).toLowerCase());
}

function startsWithAnyAt(str, pos, list) {
  for (let i = 0; i < list.length; i++) {
    if (str.startsWith(list[i], pos)) return true;
  }
  return false;
}

function hasNoOverride(rawUrl, start, end) {
  if (end - start < 5) return true;
  const a = rawUrl.indexOf('/api/', start);
  if (a !== -1 && a < end) return false;
  if (end - start < 13) return true;
  const y = rawUrl.indexOf('/youtubei/v1/', start);
  return y === -1 || y >= end;
}

// Reusable scratch range (sync single-threaded only; zero heap allocation per call)
export const tsRange = { hs: 0, he: 0, ps: -1, pe: 0, up: false };

function tsFindPathEnd(rawUrl, ps) {
  const len = rawUrl.length;
  for (let i = ps; i < len; i++) {
    const c = rawUrl.charCodeAt(i);
    if (c === 63 || c === 35) return i;
    if (c === 92) return -1;
    if (c === 46 && i > ps && rawUrl.charCodeAt(i - 1) === 47) return -1;
  }
  return len;
}

export function tsScanHostPathRange(rawUrl) {
  const len = rawUrl.length;
  if (len === 0) return false;
  const c0 = rawUrl.charCodeAt(0);

  let hs = 0;
  let he = 0;
  let ps = -1;
  let up = false;

  if (c0 === 47 && rawUrl.charCodeAt(1) !== 47) {
    ps = 0;
  } else if (c0 === 104 && len > 24 && rawUrl.startsWith('https://www.youtube.com/')) {
    hs = 8;
    he = 23;
    ps = 23;
  } else {
    let start = -1;
    if (c0 === 47 && rawUrl.charCodeAt(1) === 47) start = 2;
    else if (c0 === 104 || c0 === 72) {
      const sep = rawUrl.indexOf('://');
      if (sep === 4 || sep === 5) start = sep + 3;
    }
    if (start === -1) return false;
    hs = start;
    he = len;
    let lastAt = -1;
    for (let i = start; i < len; i++) {
      const c = rawUrl.charCodeAt(i);
      if (c === 47) { he = i; ps = i; break; }
      if (c === 63 || c === 35) { he = i; break; }
      if (c === 92) return false;
      if (c === 58) {
        he = i;
        for (let j = i + 1; j < len; j++) {
          const cj = rawUrl.charCodeAt(j);
          if (cj === 47) { ps = j; break; }
          if (cj === 63 || cj === 35) break;
          if (cj === 92) return false;
        }
        break;
      }
      if (c === 64) { lastAt = i; up = false; }
      else if (c >= 65 && c <= 90) up = true;
    }
    if (lastAt >= hs) hs = lastAt + 1;
  }

  let end = ps === -1 ? he : tsFindPathEnd(rawUrl, ps);
  if (end === -1) return false;
  tsRange.hs = hs;
  tsRange.he = he;
  tsRange.ps = ps;
  tsRange.pe = end;
  tsRange.up = up;
  return true;
}

function classifyTelemetryFallback(rawUrl, baseHref) {
  let hostname;
  let path;
  try {
    const url = new URL(rawUrl, baseHref);
    hostname = url.hostname;
    path = url.pathname;
  } catch {
    return null;
  }
  if (hostname && isMediaCdnHost(hostname)) return null;
  if (hostname === 'play.google.com' && path === '/log') return 'json200';
  if (PRESERVE_PATH_RE.test(path)) return null;
  if (JSON_200_PATH_RE.test(path)) return 'json200';
  if (EMPTY_204_PATH_RE.test(path)) return 'empty204';
  return null;
}

function isHotPreservedYtiAt(rawUrl, pos) {
  const c = rawUrl.charCodeAt(pos);
  return (
    (c === 112 && rawUrl.startsWith('player', pos)) ||
    (c === 110 && rawUrl.startsWith('next', pos)) ||
    (c === 103 && rawUrl.startsWith('get_watch', pos)) ||
    (c === 98 && rawUrl.startsWith('browse', pos)) ||
    (c === 115 && rawUrl.startsWith('search', pos))
  );
}

function classifyPathRangeFast(rawUrl, ps, pe) {
  const pLen = pe - ps;
  if (pLen > 1) {
    const c1 = rawUrl.charCodeAt(ps + 1);
    if (c1 === 121 && pLen > 13 && rawUrl.startsWith('/youtubei/v1/', ps)) {
      const p = ps + 13;
      const c2 = rawUrl.charCodeAt(p);
      if (c2 === 108) { // 'l'
        if (rawUrl.startsWith('live_chat', p)) return null;
        if ((rawUrl.startsWith('log_event', p) || rawUrl.startsWith('log_interaction', p)) && hasNoOverride(rawUrl, p + 9, pe)) {
          return 'json200';
        }
      } else if (c2 === 112) { // 'p'
        if (rawUrl.startsWith('player', p)) return null;
        if (rawUrl.startsWith('pcs/activeview', p) && hasNoOverride(rawUrl, p + 14, pe)) return 'json200';
      } else if (c2 === 101) { // 'e'
        if (rawUrl.startsWith('error_204', p) && hasNoOverride(rawUrl, p + 9, pe)) return 'json200';
      } else if (isYtiPreservedAt(rawUrl, p)) {
        return null;
      }
    } else if (c1 === 97 && pLen > 5 && rawUrl.startsWith('/api/', ps)) {
      const p = ps + 5;
      if (rawUrl.startsWith('stats/', p)) {
        const s = p + 6;
        if (rawUrl.startsWith('watchtime', s) || rawUrl.startsWith('playback', s) || rawUrl.startsWith('atr', s)) return null;
        if (startsWithAnyAt(rawUrl, s, STATS_EMPTY204_PREFIXES) && hasNoOverride(rawUrl, s, pe)) return 'empty204';
      } else if (rawUrl.startsWith('timedtext', p) || rawUrl.startsWith('jnn/', p) || rawUrl.startsWith('drm/', p)) {
        return null;
      }
    } else if (c1 === 112) {
      if (
        (rawUrl.startsWith('/ptracking', ps) && hasNoOverride(rawUrl, ps + 10, pe)) ||
        (rawUrl.startsWith('/pcs/activeview', ps) && hasNoOverride(rawUrl, ps + 15, pe)) ||
        (rawUrl.startsWith('/pagead/', ps) && isPageadEmpty204At(rawUrl, ps + 8) && hasNoOverride(rawUrl, ps + 8, pe))
      ) {
        return 'empty204';
      }
    } else if (c1 === 103) {
      if (
        (rawUrl.startsWith('/generate_204', ps) && hasNoOverride(rawUrl, ps + 13, pe)) ||
        (rawUrl.startsWith('/get_midroll_info', ps) && hasNoOverride(rawUrl, ps + 17, pe))
      ) {
        return 'empty204';
      }
    } else if (c1 === 99 && rawUrl.startsWith('/csi_204', ps) && hasNoOverride(rawUrl, ps + 8, pe)) {
      return 'empty204';
    } else if (c1 === 101 && rawUrl.startsWith('/error_204', ps) && hasNoOverride(rawUrl, ps + 10, pe)) {
      return 'empty204';
    }
  }
  if (pLen < 8 || !TELEMETRY_HINT_RE.test(rawUrl)) return null;
  const path = rawUrl.slice(ps, pe);
  if (PRESERVE_PATH_RE.test(path)) return null;
  if (JSON_200_PATH_RE.test(path)) return 'json200';
  if (EMPTY_204_PATH_RE.test(path)) return 'empty204';
  return null;
}

function classifyFastKnownPath(rawUrl, ps, baseHref) {
  if (rawUrl.charCodeAt(ps + 1) === 121 && rawUrl.startsWith('/youtubei/v1/', ps) && isHotPreservedYtiAt(rawUrl, ps + 13)) {
    return null;
  }
  const pe = tsFindPathEnd(rawUrl, ps);
  return pe === -1 ? classifyTelemetryFallback(rawUrl, baseHref) : classifyPathRangeFast(rawUrl, ps, pe);
}

function classifySameOriginYoutubeUrl(rawUrl, baseHref = 'https://www.youtube.com/') {
  if (!rawUrl || !isStr(rawUrl)) return null;
  const len = rawUrl.length;
  const c0 = rawUrl.charCodeAt(0);
  if (c0 === 47 && rawUrl.charCodeAt(1) !== 47) return classifyFastKnownPath(rawUrl, 0, baseHref);
  if (c0 === 104 && len > 24 && rawUrl.startsWith('https://www.youtube.com/')) {
    return classifyFastKnownPath(rawUrl, 23, baseHref);
  }
  return classifyTelemetryUrl(rawUrl, baseHref);
}

export function classifyTelemetryUrl(rawUrl, baseHref = 'https://www.youtube.com/') {
  if (!rawUrl || !isStr(rawUrl)) return null;
  const len = rawUrl.length;
  const c0 = rawUrl.charCodeAt(0);
  if (c0 === 104) {
    if (isStaticCdnOrigin(rawUrl)) return null;
    if (len > 24 && rawUrl.startsWith('https://www.youtube.com/')) {
      return classifyFastKnownPath(rawUrl, 23, baseHref);
    }
    if (len >= 27 && rawUrl.charCodeAt(8) === 112 && rawUrl.startsWith('https://play.google.com/log')) {
      if (len === 27 || rawUrl.charCodeAt(27) === 63 || rawUrl.charCodeAt(27) === 35) return 'json200';
    }
    if (len > 28 && rawUrl.charCodeAt(8) === 114 && rawUrl.charCodeAt(9) === 114 && rawUrl.startsWith('https://')) {
      const slash = rawUrl.indexOf('/', 10);
      if (slash > 26 && rawUrl.startsWith('.googlevideo.com', slash - 16)) {
        let safe = true;
        for (let i = 10; i < slash; i++) {
          const ch = rawUrl.charCodeAt(i);
          if (ch === 63 || ch === 35 || ch === 64 || ch === 92) { safe = false; break; }
        }
        if (safe) return null;
      }
    }
  } else if (c0 === 47 && rawUrl.charCodeAt(1) !== 47) {
    return classifyFastKnownPath(rawUrl, 0, baseHref);
  }
  if (!TELEMETRY_HINT_RE.test(rawUrl)) return null;
  if (!tsScanHostPathRange(rawUrl)) return classifyTelemetryFallback(rawUrl, baseHref);

  const { hs, he, ps, pe, up } = tsRange;
  if (he > hs) {
    if (isMediaCdnHostRange(rawUrl, hs, he, up)) return null;
    if (
      he - hs === 15 &&
      ps !== -1 &&
      pe - ps === 4 &&
      rawUrl.startsWith('/log', ps) &&
      (!up ? rawUrl.startsWith('play.google.com', hs) : rawUrl.slice(hs, he).toLowerCase() === 'play.google.com')
    ) {
      return 'json200';
    }
  }

  if (ps === -1) return null;
  return classifyPathRangeFast(rawUrl, ps, pe);
}

function pathEndsWithGenerate204(urlStr, baseHref) {
  if (tsScanHostPathRange(urlStr)) {
    return tsRange.ps !== -1 && tsRange.pe - tsRange.ps >= 13 && urlStr.startsWith('/generate_204', tsRange.pe - 13);
  }
  try {
    return new URL(urlStr, baseHref).pathname.endsWith('/generate_204');
  } catch {
    return false;
  }
}

export function installTelemetrySilencer(ctx) {
  const { win, config, stats } = ctx;

  function classifyActive(urlStr, isSameOriginHint = false) {
    // Allow YouTube's /generate_204 connectivity probe through when browser reports offline
    if (
      win.navigator?.onLine === false &&
      isStr(urlStr) &&
      pathEndsWithGenerate204(urlStr, win.location?.href || 'https://www.youtube.com/')
    ) {
      return null;
    }
    return isSameOriginHint
      ? classifySameOriginYoutubeUrl(urlStr, win.location?.href)
      : classifyTelemetryUrl(urlStr, win.location?.href);
  }

  function handleFetch(urlStr, isSameOriginHint = false) {
    if (!config.enabled || !config.silenceTelemetry) return null;
    const mode = classifyActive(urlStr, isSameOriginHint);
    if (mode === 'json200') {
      stats.telemetrySilenced += 1;
      return Promise.resolve(
        new win.Response('{}', {
          status: 200,
          statusText: 'OK',
          headers: { 'Content-Type': 'application/json' },
        })
      );
    }
    if (mode === 'empty204') {
      stats.telemetrySilenced += 1;
      return Promise.resolve(
        new win.Response(null, { status: 204, statusText: 'No Content' })
      );
    }
    return null;
  }

  if (!ctx.useUnifiedFetch && isFn(win.fetch)) {
    const nativeFetch = win.fetch;
    win.fetch = function hyperFetch(input) {
      if (config.enabled && config.silenceTelemetry) {
        const urlStr = getRequestUrl(input);
        const silenced = handleFetch(urlStr);
        if (silenced) return silenced;
      }
      return nativeFetch.apply(this, arguments);
    };
  }

  if (win.navigator && isFn(win.navigator.sendBeacon)) {
    const nativeBeacon = win.navigator.sendBeacon;
    win.navigator.sendBeacon = function hyperSendBeacon(url) {
      if (config.enabled && config.silenceTelemetry) {
        const mode = classifyActive(isStr(url) ? url : String(url));
        if (mode !== null) {
          stats.telemetrySilenced += 1;
          return true;
        }
      }
      return nativeBeacon.apply(this, arguments);
    };
  }

  if (isFn(win.XMLHttpRequest) && win.XMLHttpRequest.prototype) {
    const xhrProto = win.XMLHttpRequest.prototype;
    const nativeOpen = xhrProto.open;
    const nativeSend = xhrProto.send;
    const nativeAbort = xhrProto.abort;
    const nativeSetRequestHeader = xhrProto.setRequestHeader;
    const xhrStates = new WeakMap(); // fallback for non-extensible XHR mocks
    const TS_STATE_SYM = Symbol('ytho.ts.xhr');
    let hasFallbackStates = false;
    const SPOOFED_PROPS = [
      'readyState',
      'status',
      'statusText',
      'response',
      'responseText',
      'getResponseHeader',
      'getAllResponseHeaders',
    ];

    function getXhrState(xhr) {
      return xhr[TS_STATE_SYM] || (hasFallbackStates ? xhrStates.get(xhr) : null);
    }

    function getOrCreateState(xhr) {
      let st = getXhrState(xhr);
      if (!st) {
        st = { gen: 0, mode: null, url: null, spoofed: false };
        try {
          xhr[TS_STATE_SYM] = st;
        } catch {
          hasFallbackStates = true;
          xhrStates.set(xhr, st);
        }
      }
      return st;
    }

    function clearSpoofedProps(xhr, st) {
      if (!st || !st.spoofed) return;
      st.spoofed = false;
      for (let i = 0; i < SPOOFED_PROPS.length; i++) {
        try {
          delete xhr[SPOOFED_PROPS[i]];
        } catch {
          // Ignore non-configurable properties
        }
      }
    }

    xhrProto.open = function hyperXhrOpen(_, url) {
      const urlStr = isStr(url) ? url : String(url);
      let st = getXhrState(this);
      const isYtiPath = urlStr.includes('/youtubei/v1/');
      if (!st) {
        if (urlStr.charCodeAt(0) === 104 && isStaticCdnOrigin(urlStr)) {
          return nativeOpen.apply(this, arguments);
        }
        if (urlStr.includes('googlevideo.com') && !isYtiPath) {
          return nativeOpen.apply(this, arguments);
        }
      }
      const isYti = (isFn(ctx.onXhrSend) || isFn(ctx.onXhrHeader)) && isYtiPath;
      const mode = config.enabled && config.silenceTelemetry ? classifyActive(urlStr) : null;
      if (st || isYti || mode !== null) {
        if (!st) st = getOrCreateState(this);
        st.gen += 1;
        if (st.spoofed) clearSpoofedProps(this, st);
        st.url = isYti ? urlStr : null;
        st.mode = mode;
        st.async = arguments.length < 3 || arguments[2] !== false;
      }
      return nativeOpen.apply(this, arguments);
    };

    if (isFn(nativeAbort)) {
      xhrProto.abort = function hyperXhrAbort() {
        const st = getXhrState(this);
        if (st) {
          st.gen += 1;
          st.mode = null;
          st.url = null;
          if (st.spoofed) clearSpoofedProps(this, st);
        }
        return nativeAbort.apply(this, arguments);
      };
    }

    if (isFn(nativeSetRequestHeader)) {
      xhrProto.setRequestHeader = function hyperXhrSetRequestHeader(name, value) {
        if (isFn(ctx.onXhrHeader) && name != null && value != null) {
          const st = getXhrState(this);
          const urlStr = st?.url;
          if (urlStr) {
            const lower = String(name).toLowerCase();
            if (SAFE_YTI_HEADERS.has(lower)) {
              const trimmed = String(value).trim();
              if (trimmed) {
                try {
                  ctx.onXhrHeader(lower, trimmed, urlStr);
                } catch {
                  // Passive header capture must never break XHR.setRequestHeader
                }
              }
            }
          }
        }
        return nativeSetRequestHeader.apply(this, arguments);
      };
    }

    xhrProto.send = function hyperXhrSend() {
      const st = this[TS_STATE_SYM] || (hasFallbackStates ? xhrStates.get(this) : null);
      if (!st) return nativeSend.apply(this, arguments);
      if (st.mode && config.enabled && config.silenceTelemetry) {
        const mode = st.mode;
        st.mode = null;
        const sendGen = ++st.gen;
        stats.telemetrySilenced += 1;
        const xhr = this;
        const isJson = mode === 'json200';
        const status = isJson ? 200 : 204;
        const statusText = isJson ? 'OK' : 'No Content';
        const body = isJson ? '{}' : '';

        const isAsync = st.async !== false;
        const completeSpoof = () => {
          if (st.gen !== sendGen) return;
          try {
            st.spoofed = true;
            defineConfigurableProp(xhr, 'readyState', 4);
            defineConfigurableProp(xhr, 'status', status);
            defineConfigurableProp(xhr, 'statusText', statusText);
            defineConfigurableProp(xhr, 'getResponseHeader', isJson ? SPOOF_GET_HEADER_JSON : SPOOF_GET_HEADER_EMPTY);
            defineConfigurableProp(xhr, 'getAllResponseHeaders', isJson ? SPOOF_GET_ALL_HEADERS_JSON : SPOOF_GET_ALL_HEADERS_EMPTY);
            const rt = xhr.responseType;
            if (rt === 'json') {
              defineConfigurableProp(xhr, 'response', isJson ? {} : null);
            } else if (rt === 'arraybuffer') {
              defineConfigurableProp(xhr, 'response', isJson ? new Uint8Array([123, 125]).buffer : new ArrayBuffer(0));
            } else if (rt === 'blob' && isFn(win.Blob)) {
              defineConfigurableProp(
                xhr,
                'response',
                new win.Blob(isJson ? ['{}'] : [], { type: isJson ? 'application/json' : '' })
              );
            } else {
              defineConfigurableProp(xhr, 'responseText', body);
              defineConfigurableProp(xhr, 'response', body);
            }
          } catch {
            // Ignore if properties are non-configurable in mock/env
          }
          const emit = (type, prop) => {
            if (st.gen !== sendGen) return;
            if (isFn(xhr.dispatchEvent)) {
              xhr.dispatchEvent(new win.Event(type));
            } else if (isFn(xhr[prop])) {
              xhr[prop](new win.Event(type));
            }
          };
          emit('readystatechange', 'onreadystatechange');
          emit('load', 'onload');
          emit('loadend', 'onloadend');
        };
        if (isAsync) {
          queueMicrotask(completeSpoof);
        } else {
          completeSpoof();
        }
        return;
      }
      if (st.url && isFn(ctx.onXhrSend)) {
        const origBody = arguments.length > 0 ? arguments[0] : null;
        const nextBody = ctx.onXhrSend(st.url, origBody, this);
        if (arguments.length > 0 && origBody != null && nextBody !== origBody) {
          arguments[0] = nextBody;
        }
      }
      return nativeSend.apply(this, arguments);
    };
  }

  return {
    handleFetch,
  };
}
