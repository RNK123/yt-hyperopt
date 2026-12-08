import { getRequestUrl, isGooglevideoHost } from './dom-helpers.js';

const PRESERVE_PATH_RE =
  /\/(?:api\/(?:timedtext|stats\/(?:watchtime|playback)|jnn\/|drm\/)|youtubei\/v1\/(?:att\/|get_watch|reel\/|player|next|browse|search|feedback|comment|live_chat))/;

const JSON_200_PATH_RE = /\/youtubei\/v1\/(?:log_event|log_interaction|pcs\/activeview|error_204)/;

const EMPTY_204_PATH_RE =
  /\/(?:api\/stats\/(?:qoe|atr|delayplay|ads)|ptracking|pagead\/(?:interaction|adview|paralleladview|viewthroughconversion|conversion|gen_204|1p-user-list\/|lvz)|pcs\/activeview|(?:csi|error|generate)_204)/;

const TELEMETRY_HINT_RE = /log_event|log_interaction|play\.google\.com\/log|stats\/|ptracking|activeview|pagead\/|_204/;

const SAFE_XHR_HEADERS = new Set([
  'authorization',
  'x-goog-authuser',
  'x-goog-pageid',
  'x-youtube-client-name',
  'x-youtube-client-version',
  'x-youtube-bootstrap-logged-in',
  'x-goog-visitor-id',
  'x-origin',
]);

function isMediaCdnHost(hostname) {
  return isGooglevideoHost(hostname) || hostname.endsWith('.c.youtube.com');
}

function fastExtractHostAndPath(rawUrl) {
  const len = rawUrl.length;
  if (len === 0 || rawUrl.includes('\\')) return null;
  const c0 = rawUrl.charCodeAt(0);
  const q = rawUrl.indexOf('?');
  const h = rawUrl.indexOf('#');
  const end = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : len;

  if (c0 === 47 && rawUrl.charCodeAt(1) !== 47) {
    const path = end === len ? rawUrl : rawUrl.slice(0, end);
    return path.includes('/.') ? null : { hostname: '', path };
  }

  let hostStart = -1;
  if (c0 === 47 && rawUrl.charCodeAt(1) === 47) {
    hostStart = 2;
  } else if (c0 === 104 || c0 === 72) {
    const sep = rawUrl.indexOf('://');
    if (sep === 4 || sep === 5) hostStart = sep + 3;
  }
  if (hostStart === -1) return null;

  let hostEnd = end;
  let pathStart = -1;
  let hasUpper = false;
  let lastAt = -1;
  for (let i = hostStart; i < end; i++) {
    const c = rawUrl.charCodeAt(i);
    if (c === 47) {
      hostEnd = i;
      pathStart = i;
      break;
    }
    if (c === 58) {
      hostEnd = i;
      pathStart = rawUrl.indexOf('/', i + 1);
      if (pathStart >= end) pathStart = -1;
      break;
    }
    if (c === 64) {
      lastAt = i;
      hasUpper = false;
    } else if (c >= 65 && c <= 90) {
      hasUpper = true;
    }
  }
  if (lastAt >= hostStart) hostStart = lastAt + 1;
  const rawHost = rawUrl.slice(hostStart, hostEnd);
  const hostname = hasUpper ? rawHost.toLowerCase() : rawHost;
  const path = pathStart === -1 ? '/' : rawUrl.slice(pathStart, end);
  return path.includes('/.') ? null : { hostname, path };
}

export function classifyTelemetryUrl(rawUrl, baseHref = 'https://www.youtube.com/') {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (!TELEMETRY_HINT_RE.test(rawUrl)) return null;

  let path;
  let hostname = '';
  const fast = fastExtractHostAndPath(rawUrl);
  if (fast) {
    hostname = fast.hostname;
    if (hostname && isMediaCdnHost(hostname)) return null;
    path = fast.path;
  } else {
    let url;
    try {
      url = new URL(rawUrl, baseHref);
    } catch {
      return null;
    }
    hostname = url.hostname;
    if (isMediaCdnHost(hostname)) return null;
    path = url.pathname;
  }
  if (hostname === 'play.google.com' && path === '/log') {
    return 'json200';
  }
  if (PRESERVE_PATH_RE.test(path)) return null;
  if (JSON_200_PATH_RE.test(path)) return 'json200';
  if (EMPTY_204_PATH_RE.test(path)) return 'empty204';
  return null;
}

export function installTelemetrySilencer(ctx) {
  const { win, config, stats } = ctx;

  function isGenerate204Path(rawUrl, baseHref) {
    const fast = fastExtractHostAndPath(rawUrl);
    if (fast) return fast.path.endsWith('/generate_204');
    try {
      return new URL(rawUrl, baseHref || 'https://www.youtube.com/').pathname.endsWith('/generate_204');
    } catch {
      return false;
    }
  }

  function classifyActive(urlStr) {
    // Allow YouTube's /generate_204 connectivity probe through when browser reports offline
    if (
      win.navigator?.onLine === false &&
      typeof urlStr === 'string' &&
      urlStr.includes('/generate_204') &&
      isGenerate204Path(urlStr, win.location?.href)
    ) {
      return null;
    }
    return classifyTelemetryUrl(urlStr, win.location?.href);
  }

  function handleFetch(urlStr) {
    if (!config.enabled || !config.silenceTelemetry) return null;
    const mode = classifyActive(urlStr);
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

  if (!ctx.useUnifiedFetch && typeof win.fetch === 'function') {
    const nativeFetch = win.fetch;
    win.fetch = function hyperFetch(input, init) {
      if (config.enabled && config.silenceTelemetry) {
        const urlStr = getRequestUrl(input);
        const silenced = handleFetch(urlStr);
        if (silenced) return silenced;
      }
      return nativeFetch.apply(this, arguments);
    };
  }

  if (win.navigator && typeof win.navigator.sendBeacon === 'function') {
    const nativeBeacon = win.navigator.sendBeacon;
    win.navigator.sendBeacon = function hyperSendBeacon(url, data) {
      if (config.enabled && config.silenceTelemetry) {
        const mode = classifyActive(String(url));
        if (mode !== null) {
          stats.telemetrySilenced += 1;
          return true;
        }
      }
      return nativeBeacon.apply(this, arguments);
    };
  }

  if (typeof win.XMLHttpRequest === 'function' && win.XMLHttpRequest.prototype) {
    const xhrProto = win.XMLHttpRequest.prototype;
    const nativeOpen = xhrProto.open;
    const nativeSend = xhrProto.send;
    const nativeAbort = xhrProto.abort;
    const nativeSetRequestHeader = xhrProto.setRequestHeader;
    const xhrStates = new WeakMap(); // xhr -> { gen, mode, url, spoofed }
    const SPOOFED_PROPS = [
      'readyState',
      'status',
      'statusText',
      'response',
      'responseText',
      'getResponseHeader',
      'getAllResponseHeaders',
    ];

    function getOrCreateState(xhr) {
      let st = xhrStates.get(xhr);
      if (!st) {
        st = { gen: 0, mode: null, url: null, spoofed: false };
        xhrStates.set(xhr, st);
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

    xhrProto.open = function hyperXhrOpen(method, url) {
      const urlStr = typeof url === 'string' ? url : String(url);
      let st = xhrStates.get(this);
      if (!st && urlStr.includes('googlevideo.com') && !urlStr.includes('/youtubei/v1/')) {
        return nativeOpen.apply(this, arguments);
      }
      const isYti =
        (typeof ctx.onXhrSend === 'function' || typeof ctx.onXhrHeader === 'function') &&
        urlStr.includes('/youtubei/v1/');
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

    if (typeof nativeAbort === 'function') {
      xhrProto.abort = function hyperXhrAbort() {
        const st = xhrStates.get(this);
        if (st) {
          st.gen += 1;
          st.mode = null;
          if (st.spoofed) clearSpoofedProps(this, st);
        }
        return nativeAbort.apply(this, arguments);
      };
    }

    if (typeof nativeSetRequestHeader === 'function') {
      xhrProto.setRequestHeader = function hyperXhrSetRequestHeader(name, value) {
        if (typeof ctx.onXhrHeader === 'function' && name != null && value != null) {
          const st = xhrStates.get(this);
          const urlStr = st?.url;
          if (urlStr) {
            const lower = String(name).toLowerCase();
            if (SAFE_XHR_HEADERS.has(lower)) {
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
      const st = xhrStates.get(this);
      if (st && st.mode && config.enabled && config.silenceTelemetry) {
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
          const defineProp = (prop, value) => Object.defineProperty(xhr, prop, { value, configurable: true });
          try {
            st.spoofed = true;
            defineProp('readyState', 4);
            defineProp('status', status);
            defineProp('statusText', statusText);
            defineProp('getResponseHeader', (name) =>
              isJson && String(name).toLowerCase() === 'content-type' ? 'application/json' : null
            );
            defineProp('getAllResponseHeaders', () =>
              isJson ? 'content-type: application/json\r\n' : ''
            );
            const rt = xhr.responseType;
            if (rt === 'json') {
              defineProp('response', isJson ? {} : null);
            } else if (rt === 'arraybuffer') {
              defineProp('response', isJson ? new Uint8Array([123, 125]).buffer : new ArrayBuffer(0));
            } else if (rt === 'blob' && typeof win.Blob === 'function') {
              defineProp(
                'response',
                new win.Blob(isJson ? ['{}'] : [], { type: isJson ? 'application/json' : '' })
              );
            } else {
              defineProp('responseText', body);
              defineProp('response', body);
            }
          } catch {
            // Ignore if properties are non-configurable in mock/env
          }
          const emit = (type, prop) => {
            if (st.gen !== sendGen) return;
            if (typeof xhr.dispatchEvent === 'function') {
              xhr.dispatchEvent(new win.Event(type));
            } else if (typeof xhr[prop] === 'function') {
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
      if (st && st.url && typeof ctx.onXhrSend === 'function' && arguments.length > 0 && arguments[0] != null) {
        const nextBody = ctx.onXhrSend(st.url, arguments[0]);
        if (nextBody !== arguments[0]) {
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
