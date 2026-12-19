export const NATIVE_JSON_PARSE = JSON.parse;
export const NATIVE_JSON_STRINGIFY = JSON.stringify;

export const isFn = (v) => typeof v === 'function';
export const isStr = (v) => typeof v === 'string';
export const isObj = (v) => Boolean(v && typeof v === 'object');

export const SAFE_YTI_HEADERS = new Set([
  'authorization',
  'x-goog-authuser',
  'x-goog-pageid',
  'x-youtube-client-name',
  'x-youtube-client-version',
  'x-youtube-bootstrap-logged-in',
  'x-goog-visitor-id',
  'x-goog-eom-visitor-id',
  'x-origin',
]);

export function forEachHeader(headers, fn) {
  if (!headers) return;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) if (headers[i]) fn(headers[i][0], headers[i][1]);
  } else if (isFn(headers.forEach)) {
    headers.forEach((v, k) => fn(k, v));
  } else if (isObj(headers)) {
    for (const k in headers) {
      if (Object.hasOwn(headers, k)) fn(k, headers[k]);
    }
  }
}

export function monoNow(win) {
  try { if (isFn(win?.performance?.now)) return win.performance.now(); } catch {}
  return Date.now();
}

export function enqueueMicrotask(win, fn) {
  if (!isFn(fn)) return;
  if (isFn(win?.queueMicrotask)) {
    win.queueMicrotask(fn);
  } else if (typeof queueMicrotask === 'function') {
    queueMicrotask(fn);
  } else {
    Promise.resolve().then(fn);
  }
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

export function setBounded(map, key, val, max) {
  if (map.size >= max) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
  map.set(key, val);
}

export function getSafeStorage(win, prop) {
  try { return win?.[prop] || null; } catch { return null; }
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

export function callFetch(baseFetch, thisArg, input, init, args) {
  if (args) {
    const len = args.length;
    if (len === 1) return baseFetch.call(thisArg, input);
    if (len === 2) return baseFetch.call(thisArg, input, init);
    return baseFetch.apply(thisArg, args);
  }
  return init === undefined ? baseFetch.call(thisArg, input) : baseFetch.call(thisArg, input, init);
}

export function isJsonContentType(contentType) {
  return !contentType || contentType.toLowerCase().includes('json');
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
      return isFn(win.TextDecoder) ? new win.TextDecoder().decode(bytes) : '';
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

export function bumpDeadline(currentUntil, ms, now = Date.now()) {
  const until = now + ms;
  return until > currentUntil ? until : currentUntil;
}

export function dispatchJsonEvent(win, name, detail) {
  if (!win || !isFn(win.dispatchEvent)) return false;
  try {
    const Ctor = win.CustomEvent || CustomEvent;
    if (!isFn(Ctor)) return false;
    win.dispatchEvent(new Ctor(name, { detail: NATIVE_JSON_STRINGIFY(detail) }));
    return true;
  } catch {
    return false;
  }
}

export function extractQueryParamFast(searchStr, name) {
  if (!searchStr || searchStr.length < name.length + 2) return undefined;
  const start = searchStr.charCodeAt(0) === 63 ? 1 : 0;
  return dom2ExtractQueryParamRange(searchStr, start, searchStr.length, name);
}

function dom2ExtractQueryParamRange(str, start, end, name) {
  const nLen = name.length;
  if (end - start < nLen + 1) return undefined;
  let pos = start;
  while (pos <= end) {
    let amp = str.indexOf('&', pos);
    if (amp === -1 || amp > end) amp = end;
    if (amp - pos >= nLen) {
      const eq = str.indexOf('=', pos);
      const keyEnd = eq !== -1 && eq < amp ? eq : amp;
      if (keyEnd - pos === nLen && str.startsWith(name, pos)) {
        if (eq === -1 || eq >= amp) return '';
        const raw = str.slice(eq + 1, amp);
        if (raw.includes('%') || raw.includes('+')) return undefined;
        return raw;
      }
    }
    pos = amp + 1;
  }
  return null;
}

export function extractCurrentVideoId(href, baseOrigin) {
  if (!href || !isStr(href)) return null;
  const len = href.length;
  const c0 = href.charCodeAt(0);

  if ((c0 === 47 && href.charCodeAt(1) !== 47 && baseOrigin) || c0 === 104 || c0 === 72) {
    let pathStart = 0;
    if (c0 !== 47) {
      const sep = href.indexOf('://');
      pathStart = sep !== -1 ? href.indexOf('/', sep + 3) : -1;
    }
    if (pathStart !== -1 && !href.includes('/.', pathStart)) {
      const c1 = href.charCodeAt(pathStart + 1);
      if (c1 !== 119 && c1 !== 115 && c1 !== 108) return null; // not /w, /s, /l
      const q = href.indexOf('?', pathStart);
      const h = href.indexOf('#', pathStart);
      const pathEnd = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : len;
      const pathLen = pathEnd - pathStart;
      if (c1 === 119 && pathLen === 6 && href.startsWith('/watch', pathStart)) {
        if (q === -1 || (h !== -1 && h < q)) return null;
        const fastV = dom2ExtractQueryParamRange(href, q + 1, h !== -1 ? h : len, 'v');
        if (fastV !== undefined) return fastV;
      } else if (
        (c1 === 115 && pathLen > 8 && href.startsWith('/shorts/', pathStart)) ||
        (c1 === 108 && pathLen > 6 && href.startsWith('/live/', pathStart))
      ) {
        const idStart = pathStart + (c1 === 115 ? 8 : 6);
        const slash = href.indexOf('/', idStart);
        const id = href.slice(idStart, slash !== -1 && slash < pathEnd ? slash : pathEnd);
        if (!id.includes('%')) return id || null;
      } else if (pathLen > 0) {
        return null;
      }
    }
  }

  const hasWatch = href.includes('/watch');
  const hasShorts = !hasWatch && href.includes('/shorts/');
  const hasLive = !hasWatch && !hasShorts && href.includes('/live/');
  if (!hasWatch && !hasShorts && !hasLive) return null;

  let u;
  try { u = baseOrigin ? new URL(href, baseOrigin) : new URL(href); } catch { return null; }
  if (u.pathname === '/watch') return u.searchParams.get('v');
  if (u.pathname.startsWith('/shorts/')) return u.pathname.slice(8).split('/')[0] || null;
  if (u.pathname.startsWith('/live/')) return u.pathname.slice(6).split('/')[0] || null;
  return null;
}
