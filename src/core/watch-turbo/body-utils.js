import { isJsonContentType, isNonNavigableRawHref } from '../dom-helpers.js';
import {
  FASTCLICK_BLOCK_SELECTOR,
  GET_WATCH_CACHE_TTL_MS,
  MAX_GET_WATCH_CACHE_ENTRIES,
  MAX_GET_WATCH_TOTAL_CACHE_BYTES,
} from './constants.js';

export function isHistoryMutationEndpoint(ep) {
  const c0 = ep.charCodeAt(0);
  return (
    (c0 === 115 && ep.startsWith('subscription/')) ||
    (c0 === 112 && ep.startsWith('playlist/')) ||
    (c0 === 98 && (ep === 'browse/edit_playlist' || ep.startsWith('browse/edit_'))) ||
    (c0 === 97 && ep === 'account/set_setting')
  );
}

export function isLightInteractionMutationEndpoint(ep) {
  const c0 = ep.charCodeAt(0);
  return (
    (c0 === 99 && ep.startsWith('comment/')) ||
    (c0 === 108 && ep.startsWith('like/')) ||
    (c0 === 100 && ep.startsWith('dislike/'))
  );
}

export function getFreshCache(map, key, now = Date.now()) {
  const rec = map.get(key);
  if (!rec) return null;
  if (rec.expiresAt > now) return rec;
  map.delete(key);
  return null;
}

export function findFreshKey(map, exactKey, fallbackKey, now = Date.now()) {
  if (getFreshCache(map, exactKey, now)) return exactKey;
  if (fallbackKey && getFreshCache(map, fallbackKey, now)) return fallbackKey;
  return null;
}

export function findMatchingKey(map, keys, freshOnly = false, now = Date.now()) {
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k) continue;
    if (freshOnly ? getFreshCache(map, k, now) : map.has(k)) return k;
  }
  return null;
}

export function findMatchingWatchKey(map, target, hintStartTimeSecs = null, freshOnly = false, now = Date.now()) {
  if (!map || map.size === 0 || !target || !target.videoId) return null;
  const lookupKeys = getWatchLookupKeys(target, hintStartTimeSecs);
  const direct = findMatchingKey(map, lookupKeys, freshOnly, now);
  if (direct) return direct;

  // Fallback for logged-in resume progress & inline-preview &t= drift on the same (videoId, playlistId)
  const pl = target.playlistId || '';
  const prefix = `gw:${target.videoId}:${pl}:`;
  const idx = target.playlistIndex;
  const hasIdx = idx !== null && idx !== undefined;
  for (const k of map.keys()) {
    if (typeof k !== 'string' || !k.startsWith(prefix)) continue;
    if (hasIdx && pl) {
      const rest = k.slice(prefix.length);
      const colon = rest.indexOf(':');
      const kIdxStr = colon === -1 ? rest : rest.slice(0, colon);
      if (kIdxStr !== '') {
        const kIdx = Number(kIdxStr);
        if (kIdx !== idx && kIdx !== idx + 1 && kIdx !== idx - 1) continue;
      }
    }
    if (freshOnly ? getFreshCache(map, k, now) : true) return k;
  }
  return null;
}

export function getWatchLookupKeys(target, hintStartTimeSecs = null) {
  const vid = target.videoId;
  const pl = target.playlistId;
  const idx = target.playlistIndex;
  const t = target.startTimeSecs;
  const keys = [getWatchCacheKey(vid, pl, idx, t)];
  const hasIdx = idx !== null && idx !== undefined;
  if (hasIdx) {
    // URL ?index=N is 1-based while watchNextRequest/ep.index is 0-based (check both +1 and -1)
    keys.push(getWatchCacheKey(vid, pl, idx + 1, t));
    if (idx > 0) keys.push(getWatchCacheKey(vid, pl, idx - 1, t));
    keys.push(getWatchCacheKey(vid, pl, null, t));
  } else if (pl) {
    // Anchor ep.index === 0 may have cached under idx=0 while get_watch omitted playlistIndex
    keys.push(getWatchCacheKey(vid, pl, 0, t));
  }
  if (t) {
    // Inline preview ticks &t=Ns after hover cached t=null; YouTube still seeks via watchEndpoint/URL
    keys.push(getWatchCacheKey(vid, pl, idx, null));
    if (hasIdx) {
      keys.push(getWatchCacheKey(vid, pl, idx + 1, null));
      if (idx > 0) keys.push(getWatchCacheKey(vid, pl, idx - 1, null));
      keys.push(getWatchCacheKey(vid, pl, null, null));
    } else if (pl) {
      keys.push(getWatchCacheKey(vid, pl, 0, null));
    }
  } else if (hintStartTimeSecs && Number.isFinite(hintStartTimeSecs) && hintStartTimeSecs > 0) {
    // Clicked anchor had ?t=Ns / ep.startTimeSeconds (cached under t=hint) while get_watch body omitted startTimeSecs
    keys.push(getWatchCacheKey(vid, pl, idx, hintStartTimeSecs));
    if (hasIdx) {
      keys.push(getWatchCacheKey(vid, pl, idx + 1, hintStartTimeSecs));
      if (idx > 0) keys.push(getWatchCacheKey(vid, pl, idx - 1, hintStartTimeSecs));
      keys.push(getWatchCacheKey(vid, pl, null, hintStartTimeSecs));
    } else if (pl) {
      keys.push(getWatchCacheKey(vid, pl, 0, hintStartTimeSecs));
    }
  }
  return keys;
}

export function storeBoundedGetWatch(
  map,
  key,
  rec,
  maxEntries = MAX_GET_WATCH_CACHE_ENTRIES,
  maxTotalBytes = MAX_GET_WATCH_TOTAL_CACHE_BYTES
) {
  if (map.has(key)) map.delete(key);
  const recBytes = rec?.bytes?.byteLength || 0;
  let totalBytes = recBytes;
  const now = Date.now();
  for (const [k, existing] of map.entries()) {
    if (!existing || existing.expiresAt <= now) {
      map.delete(k);
    } else {
      totalBytes += existing.bytes?.byteLength || 0;
    }
  }
  while (map.size >= maxEntries || (map.size > 0 && totalBytes > maxTotalBytes)) {
    const oldestKey = map.keys().next().value;
    const oldest = map.get(oldestKey);
    totalBytes -= oldest?.bytes?.byteLength || 0;
    map.delete(oldestKey);
  }
  map.set(key, rec);
}

export function hasAnyKeyForVideoId(map, videoId) {
  if (!map || map.size === 0 || !videoId) return false;
  const prefix = `gw:${videoId}:`;
  for (const k of map.keys()) {
    if (typeof k === 'string' && k.startsWith(prefix)) return true;
  }
  return false;
}

export function findPresentKey(map, exactKey, fallbackKey) {
  if (map.has(exactKey)) return exactKey;
  if (fallbackKey && map.has(fallbackKey)) return fallbackKey;
  return null;
}

export function wakeStreamPull(st) {
  if (st && st.pullResolve) {
    const fn = st.pullResolve;
    st.pullResolve = null;
    fn();
  }
}

export function cancelStreamState(st) {
  if (!st) return;
  st.onDone = null;
  st.cancelled = true;
  st.controller = null;
  st.chunks.length = 0;
  wakeStreamPull(st);
  try {
    st.reader?.cancel?.()?.catch?.(() => {});
  } catch {
    // Ignore synchronous reader.cancel errors
  }
}

export function cancelReader(reader) {
  reader.cancel().catch(() => {});
}

export function makeGetWatchRecord(
  bytes,
  statusText,
  contentType,
  commentsToken,
  googlevideoOrigins,
  shieldPatched = false
) {
  return {
    bytes,
    status: 200,
    statusText,
    contentType,
    expiresAt: Date.now() + GET_WATCH_CACHE_TTL_MS,
    commentsToken,
    googlevideoOrigin: googlevideoOrigins[0] || null,
    googlevideoOrigins,
    shieldPatched: Boolean(shieldPatched),
  };
}

export function makeTextRecord(res, bodyText, ttlMs, extra = null) {
  const rec = {
    bodyText,
    status: res.status,
    statusText: res.statusText || 'OK',
    contentType: res.headers?.get?.('Content-Type') || 'application/json',
    expiresAt: Date.now() + ttlMs,
  };
  return extra ? Object.assign(rec, extra) : rec;
}

export function parseInitJsonBody(init) {
  if (!init || typeof init.body !== 'string') return null;
  try {
    return JSON.parse(init.body);
  } catch {
    return null;
  }
}

export function getNextCacheKey(videoId, playlistId, playlistIndex) {
  return `next:${videoId}:${playlistId || ''}:${playlistIndex ?? ''}`;
}

export function getWatchCacheKey(videoId, playlistId, playlistIndex, startTimeSecs) {
  return `gw:${videoId}:${playlistId || ''}:${playlistIndex ?? ''}:${startTimeSecs ?? ''}`;
}

export function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(value);
}

export function concatUint8Chunks(chunks, totalBytes) {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

export function canStreamResponse(win, res) {
  const RS = win.ReadableStream || globalThis.ReadableStream;
  if (!res?.body || typeof res.body.getReader !== 'function' || typeof RS !== 'function') {
    return false;
  }
  if (typeof win.Response !== 'function') return false;
  try {
    return res instanceof win.Response || (typeof globalThis.Response === 'function' && res instanceof globalThis.Response);
  } catch {
    return false;
  }
}

export function hasBinaryInitBody(init) {
  const b = init && init.body;
  return Boolean(b && (b instanceof ArrayBuffer || ArrayBuffer.isView(b)));
}

export function hasGzipEncodingHeader(headers) {
  if (!headers) return false;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) {
      const entry = headers[i];
      if (Array.isArray(entry) && entry.length >= 2 && String(entry[0]).toLowerCase() === 'content-encoding') {
        return String(entry[1]).toLowerCase().includes('gzip');
      }
    }
    return false;
  }
  if (typeof headers.get === 'function') {
    return String(headers.get('Content-Encoding') || '').toLowerCase().includes('gzip');
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === 'content-encoding') {
        return String(v).toLowerCase().includes('gzip');
      }
    }
  }
  return false;
}

export function hasEmptyBody(input, init) {
  if (init && init.body !== undefined) {
    return init.body === null;
  }
  if (!input || typeof input === 'string' || input.body === null) return true;
  return typeof input.href === 'string' && !('url' in input);
}

export function getRequestSignal(input, init) {
  if (init && 'signal' in init) return init.signal || null;
  if (input && typeof input !== 'string' && input.signal) return input.signal;
  return null;
}

export function canInspectOpaqueBody(input, init) {
  if (init && init.body !== undefined) {
    return hasBinaryInitBody(init);
  }
  return Boolean(
    input &&
    typeof input !== 'string' &&
    input.body !== null &&
    typeof input.clone === 'function'
  );
}

export function isJsonResponse(res) {
  return isJsonContentType(res?.headers?.get?.('Content-Type') || '');
}

export async function decodeJsonBytes(win, getTextDecoder, bytes, headerIsGzip) {
  if (!bytes || bytes.byteLength === 0) return null;
  const isGzip = (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) || headerIsGzip;
  const DecompStream = globalThis.DecompressionStream || win.DecompressionStream;
  const Resp = globalThis.Response || win.Response;
  let text;
  if (isGzip && typeof DecompStream === 'function' && typeof Resp === 'function') {
    const ds = new DecompStream('gzip');
    const decompressedStream = new Resp(bytes).body.pipeThrough(ds);
    text = await new Resp(decompressedStream).text();
  } else if (isGzip) {
    return null;
  } else {
    const decoder = getTextDecoder();
    if (!decoder) return null;
    text = decoder.decode(bytes);
  }
  return JSON.parse(text);
}

export async function readRequestBodyJson(win, getTextDecoder, input, init) {
  if (init && init.body !== undefined) {
    if (typeof init.body === 'string') {
      try {
        return JSON.parse(init.body);
      } catch {
        return null;
      }
    }
    if (hasBinaryInitBody(init)) {
      try {
        return await decodeJsonBytes(win, getTextDecoder, toUint8Array(init.body), hasGzipEncodingHeader(init.headers));
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!input || typeof input === 'string' || input.body === null || typeof input.clone !== 'function') {
    return null;
  }
  try {
    const cloned = input.clone();
    const buf = await cloned.arrayBuffer();
    if (!buf || buf.byteLength === 0) return null;
    const hdrs = init && init.headers ? init.headers : input.headers;
    return await decodeJsonBytes(win, getTextDecoder, new Uint8Array(buf), hasGzipEncodingHeader(hdrs));
  } catch {
    return null;
  }
}

export function hasLinkedCommentParam(win, rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (!rawUrl.includes('lc') && !rawUrl.includes('%6c') && !rawUrl.includes('%6C')) return false;
  try {
    return new URL(rawUrl, win.location?.origin || 'https://www.youtube.com').searchParams.has('lc');
  } catch {
    return /(?:[?&]|^)lc(?:=|&|$)/i.test(rawUrl);
  }
}

export function isSameOriginWatchUrl(win, rawHref) {
  if (!rawHref || typeof rawHref !== 'string' || !rawHref.includes('/watch')) return false;
  const origin = win.location?.origin || 'https://www.youtube.com';
  try {
    const url = new URL(rawHref, origin);
    return (!win.location?.origin || url.origin === win.location.origin) && url.pathname === '/watch';
  } catch {
    return false;
  }
}

export function isFastClickEligible(win, config, ev, anchor) {
  if (!config.fastPointerNavigation || ev.defaultPrevented) return false;
  if (!anchor || !anchor.href) return false;
  const rawHref = anchor.getAttribute?.('href');
  if (isNonNavigableRawHref(rawHref)) {
    return false;
  }
  if (ev.pointerType !== 'mouse' || ev.isPrimary === false) return false;
  if (anchor.target && anchor.target !== '_self') return false;
  if (anchor.hasAttribute?.('download')) return false;
  if (ev.target && typeof ev.target.closest === 'function' && ev.target.closest(FASTCLICK_BLOCK_SELECTOR)) {
    return false;
  }
  let url;
  try {
    url = new URL(anchor.href, win.location?.origin || 'https://www.youtube.com');
  } catch {
    return false;
  }
  if (win.location?.origin && url.origin !== win.location.origin) return false;
  const p = url.pathname;
  return (
    p === '/watch' ||
    p === '/' ||
    p.startsWith('/feed/') ||
    p.startsWith('/channel/') ||
    p.startsWith('/@') ||
    (p === '/playlist' && url.searchParams.has('list'))
  );
}
