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

export function filterLazy(arr, keepPred) {
  let out = null;
  for (let i = 0; i < arr.length; i++) {
    if (keepPred(arr[i], i)) { if (out) out.push(arr[i]); }
    else if (!out) out = arr.slice(0, i);
  }
  return out || arr;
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
