export const NATIVE_JSON_PARSE = JSON.parse;
export const NATIVE_JSON_STRINGIFY = JSON.stringify;

export const isFn = (v) => typeof v === 'function';
export const isStr = (v) => typeof v === 'string';
export const isObj = (v) => Boolean(v && typeof v === 'object');
export const isMediaPath = (p) => p === '/watch' || p.startsWith('/shorts/') || p.startsWith('/live/');
export const isChannelPath = (p) => p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/');

export const SAFE_YTI_HEADERS = new Set([
  'authorization',
  'x-goog-authuser',
  'x-goog-pageid',
  'x-youtube-client-name',
  'x-youtube-client-version',
  'x-youtube-bootstrap-logged-in',
  'x-goog-visitor-id',
  'x-origin',
]);

export function forEachHeader(headers, fn) {
  if (!headers) return;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) if (headers[i]) fn(headers[i][0], headers[i][1]);
  } else if (isFn(headers.forEach)) {
    headers.forEach((v, k) => fn(k, v));
  } else if (isObj(headers)) {
    for (const [k, v] of Object.entries(headers)) fn(k, v);
  }
}

export function monoNow(win) {
  try { if (isFn(win?.performance?.now)) return win.performance.now(); } catch {}
  return Date.now();
}

export function clearTimer(natives, id, win) {
  if (id !== null) win ? natives.clearTimeout?.call(win, id) : natives.clearTimeout?.(id);
  return null;
}

export function scheduleIdle(natives, fn, timeout = 1000, fallbackMs = 0, win = null) {
  if (isFn(natives?.requestIdleCallback)) return natives.requestIdleCallback(fn, { timeout });
  if (fallbackMs === null) { fn(); return null; }
  return win ? natives.setTimeout.call(win, fn, fallbackMs) : natives.setTimeout(fn, fallbackMs);
}

export function addBoundedSet(set, val, max) {
  if (set.size >= max) set.clear();
  set.add(val);
}

export function extractOriginFast(urlStr) {
  if (!isStr(urlStr)) return null;
  if (urlStr.startsWith('https://')) {
    const slash = urlStr.indexOf('/', 8);
    return slash !== -1 ? urlStr.slice(0, slash) : urlStr;
  }
  try { return new URL(urlStr).origin; } catch { return null; }
}

export function filterLazy(arr, keepPred) {
  let out = null;
  for (let i = 0; i < arr.length; i++) {
    if (keepPred(arr[i], i)) { if (out) out.push(arr[i]); }
    else if (!out) out = arr.slice(0, i);
  }
  return out || arr;
}

export function readJsonStorage(storage, key) {
  try { const raw = storage?.getItem?.(key); return raw ? NATIVE_JSON_PARSE(raw) : null; } catch { return null; }
}

export function writeJsonStorage(storage, key, val) {
  try { storage?.setItem?.(key, NATIVE_JSON_STRINGIFY(val)); } catch {}
}

export function makeAbortError(win) {
  return isFn(win?.DOMException)
    ? new win.DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

export const SEEK_KEY_CODES = new Set([
  'ArrowLeft', 'ArrowRight', 'KeyJ', 'KeyL', 'Home', 'End',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
]);

export const SEEK_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'j', 'J', 'l', 'L', 'Home', 'End',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

export const PLAYER_EXCLUDE_SELECTOR =
  '#movie_player, #shorts-player, .html5-video-player, .ytp-tooltip-bg, .ytp-cued-thumbnail-overlay-image, ytd-reel-video-renderer .player-wrapper, ytd-reel-video-renderer-cow .player-wrapper, .reel-video-in-sequence-new';

export function isGooglevideoHost(hostname) {
  return hostname === 'googlevideo.com' || hostname.endsWith('.googlevideo.com');
}

export function getRequestUrl(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') return input.url || input.href || '';
  return '';
}

export function getUrlHostname(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  const c0 = urlStr.charCodeAt(0);
  if (c0 === 47 && urlStr.charCodeAt(1) !== 47) return '';
  let start = 0;
  if (c0 === 47 && urlStr.charCodeAt(1) === 47) {
    start = 2;
  } else {
    const sep = urlStr.indexOf('://');
    if (sep === -1) return '';
    start = sep + 3;
  }
  const len = urlStr.length;
  let end = len;
  let hasUpper = false;
  let lastAt = -1;
  for (let i = start; i < len; i++) {
    const c = urlStr.charCodeAt(i);
    if (c === 47 || c === 63 || c === 35 || c === 58) {
      end = i;
      break;
    }
    if (c === 64) {
      lastAt = i;
      hasUpper = false;
    } else if (c >= 65 && c <= 90) {
      hasUpper = true;
    }
  }
  if (lastAt >= start) start = lastAt + 1;
  const host = urlStr.slice(start, end);
  return hasUpper ? host.toLowerCase() : host;
}

export function isNonNavigableRawHref(rawHref) {
  if (rawHref === null || rawHref === undefined) return false;
  const trimmed = String(rawHref).trim();
  return !trimmed || trimmed.charCodeAt(0) === 35 || /^javascript:/i.test(trimmed);
}

const YTI_PREFIX = '/youtubei/v1/';
const YTI_PREFIX_LEN = YTI_PREFIX.length;

function findUrlPathStart(urlStr, end) {
  const c0 = urlStr.charCodeAt(0);
  if (c0 === 47) {
    if (urlStr.charCodeAt(1) === 47) {
      const s = urlStr.indexOf('/', 2);
      return s === -1 || s >= end ? -1 : s;
    }
    return 0;
  }
  const sep = urlStr.indexOf('://');
  if (sep === -1 || sep >= end) return -1;
  const s = urlStr.indexOf('/', sep + 3);
  return s === -1 || s >= end ? -1 : s;
}

export function getApiEndpoint(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  const q = urlStr.indexOf('?');
  const h = urlStr.indexOf('#');
  const end = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : urlStr.length;
  const pathStart = findUrlPathStart(urlStr, end);
  if (pathStart === -1 || end - pathStart <= YTI_PREFIX_LEN || !urlStr.startsWith(YTI_PREFIX, pathStart)) {
    return null;
  }
  return urlStr.slice(pathStart + YTI_PREFIX_LEN, end);
}

export function hasApiEndpoint(urlStr, endpoint) {
  return getApiEndpoint(urlStr) === endpoint;
}

export function extractQueryParamFast(searchStr, name) {
  if (!searchStr || searchStr.length < name.length + 2) return undefined;
  const startOffset = searchStr.charCodeAt(0) === 63 ? 1 : 0;
  let pos = startOffset;
  const len = searchStr.length;
  const nLen = name.length;
  while (pos <= len) {
    let amp = searchStr.indexOf('&', pos);
    if (amp === -1) amp = len;
    if (amp - pos >= nLen) {
      const eq = searchStr.indexOf('=', pos);
      const keyEnd = eq !== -1 && eq < amp ? eq : amp;
      if (keyEnd - pos === nLen && searchStr.startsWith(name, pos)) {
        if (eq === -1 || eq >= amp) return '';
        const raw = searchStr.slice(eq + 1, amp);
        if (raw.includes('%') || raw.includes('+')) return undefined; // Signal fallback to URLSearchParams
        return raw;
      }
    }
    pos = amp + 1;
  }
  return null;
}

export function extractCurrentVideoId(href, baseOrigin) {
  if (!href || typeof href !== 'string') return null;
  const hasWatch = href.includes('/watch');
  const hasShorts = !hasWatch && href.includes('/shorts/');
  const hasLive = !hasWatch && !hasShorts && href.includes('/live/');
  if (!hasWatch && !hasShorts && !hasLive) return null;

  // Fast zero-URL path for standard absolute or root-relative URLs without percent-encoding or dot-segments
  const c0 = href.charCodeAt(0);
  if ((c0 === 47 && href.charCodeAt(1) !== 47 && baseOrigin) || c0 === 104 || c0 === 72) {
    let pathStart = 0;
    if (c0 !== 47) {
      const sep = href.indexOf('://');
      if (sep !== -1) {
        pathStart = href.indexOf('/', sep + 3);
      } else {
        pathStart = -1;
      }
    }
    if (pathStart !== -1 && !href.includes('/.', pathStart)) {
      const len = href.length;
      const q = href.indexOf('?', pathStart);
      const h = href.indexOf('#', pathStart);
      const pathEnd = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : len;
      const pathLen = pathEnd - pathStart;
      if (pathLen === 6 && href.startsWith('/watch', pathStart)) {
        if (q === -1 || (h !== -1 && h < q)) return null;
        const searchEnd = h !== -1 ? h : len;
        const fastV = extractQueryParamFast(href.slice(q, searchEnd), 'v');
        if (fastV !== undefined) return fastV;
      } else if (
        (pathLen > 8 && href.startsWith('/shorts/', pathStart)) ||
        (pathLen > 6 && href.startsWith('/live/', pathStart))
      ) {
        const idStart = pathStart + (href.charCodeAt(pathStart + 1) === 115 ? 8 : 6);
        const slash = href.indexOf('/', idStart);
        const idEnd = slash !== -1 && slash < pathEnd ? slash : pathEnd;
        const id = href.slice(idStart, idEnd);
        if (!id.includes('%')) return id || null;
      } else if (pathLen > 0) {
        return null;
      }
    }
  }

  let u;
  try {
    u = baseOrigin ? new URL(href, baseOrigin) : new URL(href);
  } catch {
    return null;
  }
  if (u.pathname === '/watch') {
    return u.searchParams.get('v');
  }
  if (u.pathname.startsWith('/shorts/')) {
    const id = u.pathname.slice('/shorts/'.length).split('/')[0];
    return id || null;
  }
  if (u.pathname.startsWith('/live/')) {
    const id = u.pathname.slice('/live/'.length).split('/')[0];
    return id || null;
  }
  return null;
}

export function parseTimeParamSeconds(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  const len = s.length;
  if (len === 0) return null;
  let total = 0;
  let num = 0;
  let hasDigits = false;
  let stage = 0; // 0 = before h, 1 = after h, 2 = after m, 3 = after s
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      num = num * 10 + (c - 48);
      hasDigits = true;
    } else if (hasDigits && (c === 104 || c === 72) && stage === 0) {
      total += num * 3600;
      num = 0;
      hasDigits = false;
      stage = 1;
    } else if (hasDigits && (c === 109 || c === 77) && stage < 2) {
      total += num * 60;
      num = 0;
      hasDigits = false;
      stage = 2;
    } else if (hasDigits && (c === 115 || c === 83) && stage < 3 && i === len - 1) {
      total += num;
      num = 0;
      hasDigits = false;
      stage = 3;
    } else {
      return null;
    }
  }
  if (hasDigits) {
    if (stage !== 0) return null;
    total = num;
  }
  return total > 0 ? total : null;
}

export function isShortsHref(href) {
  return typeof href === 'string' && href.includes('/shorts/');
}

export function isDocumentFullscreen(doc) {
  return Boolean(doc && (doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement));
}

export function isEditableTarget(target) {
  const tag = target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable || target?.closest?.('[contenteditable="true"]'));
}

const sharedEventHubs = new WeakMap();

export function onSharedEvent(target, type, fn, opts) {
  if (!target || typeof target.addEventListener !== 'function' || typeof fn !== 'function') {
    return () => {};
  }
  const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
  const passive = typeof opts === 'object' && opts !== null && opts.passive !== undefined ? Boolean(opts.passive) : true;
  const key = `${type}\0${capture ? 1 : 0}\0${passive ? 1 : 0}`;

  let map = sharedEventHubs.get(target);
  if (!map) {
    map = new Map();
    sharedEventHubs.set(target, map);
  }
  let entry = map.get(key);
  if (!entry) {
    const listeners = new Set();
    const dispatcher = (ev) => {
      for (const listener of listeners) {
        try {
          listener(ev);
        } catch {
          // Isolate listener failures across multiplexed subscribers
        }
      }
    };
    const nativeOpts = typeof opts === 'boolean' ? opts : { capture, passive };
    target.addEventListener(type, dispatcher, nativeOpts);
    entry = { listeners, dispatcher, nativeOpts };
    map.set(key, entry);
  }
  entry.listeners.add(fn);

  let disposed = false;
  return function disposeSharedEvent() {
    if (disposed) return;
    disposed = true;
    entry.listeners.delete(fn);
    if (entry.listeners.size === 0 && map.get(key) === entry) {
      map.delete(key);
      target.removeEventListener?.(type, entry.dispatcher, entry.nativeOpts);
    }
  };
}

export function runWhenDomReady(ctx, fn) {
  if (typeof fn !== 'function') return;
  if (typeof ctx?.onDomReady === 'function') {
    ctx.onDomReady(fn);
  } else if (ctx?.doc?.readyState === 'loading' && typeof ctx.doc.addEventListener === 'function') {
    ctx.doc.addEventListener('DOMContentLoaded', fn, { once: true });
  } else {
    fn();
  }
}

export function callFetch(baseFetch, thisArg, input, init, args) {
  if (args) return baseFetch.apply(thisArg, args);
  return init === undefined ? baseFetch.call(thisArg, input) : baseFetch.call(thisArg, input, init);
}

export function isJsonContentType(contentType) {
  return !contentType || contentType.toLowerCase().includes('json');
}

const fullscreenHubs = new WeakMap();
const BASE_FS_POINTER_SELECTOR =
  '.ytp-fullscreen-button, #fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape';

export function hookWindowObjectProp(win, prop, callback, options = {}) {
  if (!win || !prop || typeof callback !== 'function') return;
  const {
    onExisting = true,
    isReady = (v) => Boolean(v && typeof v === 'object'),
  } = options || {};

  let existing;
  try {
    existing = win[prop];
  } catch {
    return;
  }

  if (isReady(existing)) {
    if (onExisting !== false) {
      try {
        callback(existing);
      } catch {
        // Isolate callback errors
      }
    }
    return;
  }

  try {
    const desc = Object.getOwnPropertyDescriptor(win, prop);
    if (desc) {
      if (desc.set && Array.isArray(desc.set.__ythoCallbacks)) {
        desc.set.__ythoCallbacks.push(callback);
        return;
      }
      if (!desc.configurable) return;
    }
    const callbacks = [callback];
    const prevGet = desc?.get;
    const prevSet = desc?.set;
    let currentVal = existing;
    const setter = function ythoWindowPropSet(val) {
      currentVal = val;
      if (!isReady(val)) {
        if (prevSet) prevSet.call(win, val);
        return;
      }
      if (prevSet) {
        prevSet.call(win, val);
        try {
          if (Object.getOwnPropertyDescriptor(win, prop)?.set === setter) {
            Object.defineProperty(win, prop, {
              get: prevGet,
              set: prevSet,
              configurable: true,
              enumerable: desc.enumerable,
            });
          }
        } catch {
          // Ignore if non-configurable
        }
      } else {
        try {
          Object.defineProperty(win, prop, {
            value: val,
            writable: true,
            configurable: true,
            enumerable: true,
          });
        } catch {
          // Ignore if non-configurable
        }
      }
      const list = callbacks.splice(0, callbacks.length);
      for (let i = 0; i < list.length; i++) {
        try {
          list[i](val);
        } catch {
          // Isolate callback errors
        }
      }
    };
    setter.__ythoCallbacks = callbacks;
    Object.defineProperty(win, prop, {
      configurable: true,
      enumerable: true,
      get() {
        return prevGet ? prevGet.call(win) : currentVal;
      },
      set: setter,
    });
  } catch {
    // Fallback if window property is non-configurable
  }
}

export function attachFullscreenListeners(doc, config, onChange, onIntent, extra = null) {
  if (!doc?.addEventListener) return () => {};
  const sub = {
    config,
    onChange,
    onIntent,
    skipPointer: Boolean(extra?.skipPointer),
    extraPointerSelector: extra?.pointerSelector || null,
    extraKeyMatch: extra?.keyMatch || null,
  };

  let hub = fullscreenHubs.get(doc);
  if (!hub) {
    const opts = { capture: true, passive: true };
    const subscribers = new Set();

    const rebuildPointerSelector = () => {
      const parts = [BASE_FS_POINTER_SELECTOR];
      for (const s of subscribers) {
        if (!s.skipPointer && s.extraPointerSelector && !parts.includes(s.extraPointerSelector)) {
          parts.push(s.extraPointerSelector);
        }
      }
      hub.combinedPointerSelector = parts.join(', ');
    };

    const handleFsChange = () => {
      for (const s of subscribers) {
        if (s.config.enabled) s.onChange(1000);
      }
    };

    const handlePointerDown = (ev) => {
      const target = ev?.target;
      if (!target?.closest) return;
      let hasPointerSub = false;
      for (const s of subscribers) {
        if (s.config.enabled && !s.skipPointer) {
          hasPointerSub = true;
          break;
        }
      }
      if (!hasPointerSub) return;
      if (!target.closest(hub.combinedPointerSelector)) return;
      let fsMatch;
      let lastExtraSel = null;
      let lastExtraMatch = false;
      for (const s of subscribers) {
        if (!s.config.enabled || s.skipPointer) continue;
        if (fsMatch === undefined) {
          fsMatch = Boolean(target.closest(BASE_FS_POINTER_SELECTOR));
        }
        if (fsMatch) {
          s.onIntent(1500);
          continue;
        }
        const extraSel = s.extraPointerSelector;
        if (extraSel) {
          if (extraSel !== lastExtraSel) {
            lastExtraSel = extraSel;
            lastExtraMatch = Boolean(target.closest(extraSel));
          }
          if (lastExtraMatch) s.onIntent(1500);
        }
      }
    };

    const handleKeyDown = (ev) => {
      if (!ev || ev.ctrlKey || ev.altKey || ev.metaKey || isEditableTarget(ev.target)) return;
      let isBaseFsKey;
      for (const s of subscribers) {
        if (!s.config.enabled) continue;
        if (isBaseFsKey === undefined) {
          isBaseFsKey =
            ev.code === 'KeyF' ||
            ev.key === 'f' ||
            ev.key === 'F' ||
            ((ev.code === 'Escape' || ev.key === 'Escape') && isDocumentFullscreen(doc));
        }
        if (isBaseFsKey || s.extraKeyMatch?.(ev)) {
          s.onIntent(1500);
        }
      }
    };

    const handleDblClick = (ev) => {
      const t = ev?.target;
      if (!t?.closest) return;
      let matched;
      for (const s of subscribers) {
        if (!s.config.enabled) continue;
        if (matched === undefined) {
          matched = Boolean(
            t.closest('.html5-video-player') &&
            !t.closest('.ytp-chrome-bottom, .ytp-chrome-top, .ytp-popup')
          );
        }
        if (matched) s.onIntent(1500);
      }
    };

    const disposers = [
      onSharedEvent(doc, 'fullscreenchange', handleFsChange, opts),
      onSharedEvent(doc, 'webkitfullscreenchange', handleFsChange, opts),
      onSharedEvent(doc, 'mozfullscreenchange', handleFsChange, opts),
      onSharedEvent(doc, 'pointerdown', handlePointerDown, opts),
      onSharedEvent(doc, 'keydown', handleKeyDown, opts),
      onSharedEvent(doc, 'dblclick', handleDblClick, opts),
    ];

    hub = {
      subscribers,
      disposers,
      combinedPointerSelector: BASE_FS_POINTER_SELECTOR,
      rebuildPointerSelector,
    };
    fullscreenHubs.set(doc, hub);
  }

  hub.subscribers.add(sub);
  hub.rebuildPointerSelector();

  let disposed = false;
  return function disposeFullscreenListeners() {
    if (disposed) return;
    disposed = true;
    hub.subscribers.delete(sub);
    if (hub.subscribers.size === 0 && fullscreenHubs.get(doc) === hub) {
      fullscreenHubs.delete(doc);
      for (let i = 0; i < hub.disposers.length; i++) {
        hub.disposers[i]();
      }
    } else if (hub.subscribers.size > 0) {
      hub.rebuildPointerSelector();
    }
  };
}

export function setBounded(map, key, val, max) {
  if (map.size >= max) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
  map.set(key, val);
}

function makeResponseInit(rec) {
  return {
    status: rec.status || 200,
    statusText: rec.statusText || 'OK',
    headers: { 'Content-Type': rec.contentType || 'application/json' },
  };
}

export function makeJsonResponse(win, rec) {
  return new win.Response(rec.bodyText, makeResponseInit(rec));
}

export function makeBytesResponse(win, rec) {
  const bytes = rec.bytes;
  if (isFn(win.Response)) {
    return new win.Response(bytes, makeResponseInit(rec));
  }
  return {
    ok: true,
    status: rec.status || 200,
    statusText: rec.statusText || 'OK',
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? rec.contentType || 'application/json' : null;
      },
    },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    async text() {
      return typeof win.TextDecoder === 'function' ? new win.TextDecoder().decode(bytes) : '';
    },
    clone() {
      return makeBytesResponse(win, rec);
    },
  };
}

export function getYtcfgValue(win, key) {
  return win.ytcfg?.get?.(key) ?? win.ytcfg?.d?.()?.[key] ?? win.ytcfg?.data_?.[key];
}

export function hasAnyKey(changedKeys, targetSet) {
  if (!changedKeys) return true;
  for (const k of changedKeys) {
    if (targetSet.has(k)) return true;
  }
  return false;
}

const docRootWaiters = new WeakMap();

export function whenDocRootReady(doc, win, cb) {
  if (!doc || typeof cb !== 'function') return;
  if (doc.head || doc.documentElement) {
    cb();
    return;
  }
  let state = docRootWaiters.get(doc);
  if (state) {
    if (!state.callbacks.includes(cb)) state.callbacks.push(cb);
    return;
  }
  state = { callbacks: [cb], observer: null, flushed: false };
  docRootWaiters.set(doc, state);

  const cleanup = () => {
    state.flushed = true;
    docRootWaiters.delete(doc);
    if (state.observer) {
      try {
        state.observer.disconnect();
      } catch {
        // Ignore
      }
      state.observer = null;
    }
    doc.removeEventListener?.('readystatechange', flush);
    doc.removeEventListener?.('DOMContentLoaded', onDomContentLoaded);
  };

  const flush = () => {
    if (state.flushed || !(doc.head || doc.documentElement)) return;
    cleanup();
    const list = state.callbacks.splice(0, state.callbacks.length);
    for (let i = 0; i < list.length; i++) {
      try {
        list[i]();
      } catch {
        // Isolate callback failures
      }
    }
  };

  const onDomContentLoaded = () => {
    if (state.flushed) return;
    if (doc.head || doc.documentElement) {
      flush();
    } else {
      state.callbacks.length = 0;
      cleanup();
    }
  };

  if (typeof win?.MutationObserver === 'function') {
    try {
      const obs = new win.MutationObserver(flush);
      obs.observe(doc, { childList: true });
      state.observer = obs;
    } catch {
      // Fall back to DOM lifecycle events
    }
  }
  doc.addEventListener?.('readystatechange', flush, { passive: true });
  doc.addEventListener?.('DOMContentLoaded', onDomContentLoaded, { passive: true, once: true });
}

export function parseNavigableSameOriginUrl(anchor, win) {
  if (!anchor || anchor.target === '_blank' || anchor.hasAttribute?.('download')) return null;
  if (anchor.getAttribute?.('role') === 'button') return null;

  const rawHref = anchor.getAttribute?.('href');
  if (isNonNavigableRawHref(rawHref)) {
    return null;
  }

  let targetUrl;
  try {
    targetUrl = new URL(anchor.href, win.location.href);
  } catch {
    return null;
  }

  if (targetUrl.origin !== win.location.origin) return null;
  if (targetUrl.pathname === win.location.pathname && targetUrl.search === win.location.search) {
    return null;
  }

  if (targetUrl.pathname === '/watch' && win.location.pathname === '/watch') {
    const curUrl = new URL(win.location.href);
    const targetVid = extractCurrentVideoId(targetUrl.href);
    const curVid = extractCurrentVideoId(curUrl.href);
    if (
      targetVid &&
      targetVid === curVid &&
      targetUrl.searchParams.get('list') === curUrl.searchParams.get('list')
    ) {
      return null;
    }
  }

  return targetUrl;
}

const SHORTS_PLAYER_SELECTORS = [
  '#shorts-player',
  'ytd-reel-video-renderer[is-active] .html5-video-player',
  'ytd-shorts .html5-video-player',
  'ytd-reel-video-renderer .html5-video-player',
  'ytd-reel-video-renderer-cow .html5-video-player',
  'ytd-reel-video-renderer[is-active]',
  'ytd-reel-video-renderer',
  'ytd-reel-video-renderer-cow',
  '#movie_player',
  '.html5-video-player',
];

const SHORTS_VIDEO_SELECTORS = [
  '#shorts-player video.html5-main-video',
  '#shorts-player video',
  'ytd-reel-video-renderer[is-active] video',
  'ytd-shorts video.html5-main-video',
  'ytd-shorts video',
];

function queryFirstSelector(doc, selectors) {
  if (typeof doc?.querySelector !== 'function') return null;
  for (let i = 0; i < selectors.length; i++) {
    const el = doc.querySelector(selectors[i]);
    if (el) return el;
  }
  return null;
}

export function getPrimaryPlayer(doc, href) {
  if (!doc) return null;
  if (isShortsHref(href)) {
    return queryFirstSelector(doc, SHORTS_PLAYER_SELECTORS);
  }

  const moviePlayer = doc.querySelector?.('#movie_player');
  if (moviePlayer) return moviePlayer;

  if (typeof doc.querySelectorAll === 'function') {
    const players = doc.querySelectorAll('.html5-video-player');
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p) continue;
      if (p.id === 'inline-preview-player' || p.id === 'shorts-player') continue;
      if (p.closest?.('#inline-preview-player, #shorts-player')) continue;
      return p;
    }
  }

  return doc.querySelector?.('.html5-video-player') || null;
}

const isActiveVideo = (v) =>
  Boolean(v && !v.paused && !v.ended && v.readyState >= 2 && (v.videoWidth === undefined || v.videoWidth > 0));

export function findPlayingVideo(doc) {
  if (!doc) return null;
  if (isFn(doc.querySelector)) {
    const main = doc.querySelector('#movie_player video.html5-main-video');
    if (isActiveVideo(main)) return main;
    const shorts = doc.querySelector('#shorts-player video');
    if (isActiveVideo(shorts)) return shorts;
  }
  const videos = isFn(doc.querySelectorAll) ? doc.querySelectorAll('video') : null;
  if (!videos || videos.length === 0) {
    const single = doc.querySelector?.('video.html5-main-video');
    return single && !single.paused && !single.ended && single.readyState >= 2 ? single : null;
  }

  let best = null;
  let previewFallback = null;
  for (let i = 0; i < videos.length; i++) {
    const v = videos[i];
    if (!isActiveVideo(v)) continue;
    if (v.closest?.('#inline-preview-player')) {
      if (!previewFallback) previewFallback = v;
      continue;
    }
    if (v.closest?.('#movie_player, #shorts-player, ytd-reel-video-renderer[is-active], ytd-shorts')) {
      return v;
    }
    if (v.classList?.contains?.('html5-main-video')) return v;
    if (!best || (v.videoWidth || 0) > (best.videoWidth || 0)) {
      best = v;
    }
  }
  return best || previewFallback;
}

export function findActiveOrPrimaryVideo(doc, href) {
  if (isShortsHref(href)) {
    const shortsVideo = queryFirstSelector(doc, SHORTS_VIDEO_SELECTORS);
    if (shortsVideo) return shortsVideo;
  } else {
    const movieVideo = doc?.querySelector?.('#movie_player video.html5-main-video');
    if (movieVideo) return movieVideo;
  }
  return (
    findPlayingVideo(doc) ||
    doc?.querySelector?.('video.html5-main-video') ||
    doc?.querySelector?.('video') ||
    null
  );
}
