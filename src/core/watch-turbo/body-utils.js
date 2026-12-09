import { NATIVE_JSON_PARSE, forEachHeader, isFn, isJsonContentType, isNonNavigableRawHref, isObj, isStr } from '../dom-helpers.js';
import {
  FASTCLICK_BLOCK_SELECTOR,
  GET_WATCH_CACHE_TTL_MS,
  MAX_GET_WATCH_CACHE_ENTRIES,
  MAX_GET_WATCH_TOTAL_CACHE_BYTES,
  parseOriginUrl,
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
    if (!isStr(k) || !k.startsWith(prefix)) continue;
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
  const hasIdx = idx !== null && idx !== undefined;
  const keys = [];
  const pushVariants = (tVal) => {
    keys.push(getWatchCacheKey(vid, pl, idx, tVal));
    if (hasIdx) {
      // URL ?index=N is 1-based while watchNextRequest/ep.index is 0-based (check both +1 and -1)
      keys.push(getWatchCacheKey(vid, pl, idx + 1, tVal));
      if (idx > 0) keys.push(getWatchCacheKey(vid, pl, idx - 1, tVal));
      keys.push(getWatchCacheKey(vid, pl, null, tVal));
    } else if (pl) {
      // Anchor ep.index === 0 may have cached under idx=0 while get_watch omitted playlistIndex
      keys.push(getWatchCacheKey(vid, pl, 0, tVal));
    }
  };
  pushVariants(t);
  if (t) pushVariants(null);
  else if (hintStartTimeSecs && Number.isFinite(hintStartTimeSecs) && hintStartTimeSecs > 0) {
    pushVariants(hintStartTimeSecs);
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
    if (isStr(k) && k.startsWith(prefix)) return true;
  }
  return false;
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
  if (!init || !isStr(init.body)) return null;
  try {
    return NATIVE_JSON_PARSE(init.body);
  } catch {
    return null;
  }
}

export function getNextCacheKey(videoId, playlistId, playlistIndex) {
  return `next:${videoId}:${playlistId || ''}:${playlistIndex ?? ''}`;
}

function getWatchCacheKey(videoId, playlistId, playlistIndex, startTimeSecs) {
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
  if (!res?.body || !isFn(res.body.getReader) || typeof RS !== 'function') {
    return false;
  }
  if (!isFn(win.Response)) return false;
  try {
    return res instanceof win.Response || (typeof globalThis.Response === 'function' && res instanceof globalThis.Response);
  } catch {
    return false;
  }
}

function hasBinaryInitBody(init) {
  const b = init && init.body;
  return Boolean(b && (b instanceof ArrayBuffer || ArrayBuffer.isView(b)));
}

function hasGzipEncodingHeader(headers) {
  if (!headers) return false;
  if (isFn(headers.get)) {
    return String(headers.get('Content-Encoding') || '').toLowerCase().includes('gzip');
  }
  let found = false;
  let decided = false;
  forEachHeader(headers, (k, v) => {
    if (!decided && String(k).toLowerCase() === 'content-encoding') {
      decided = true;
      found = String(v).toLowerCase().includes('gzip');
    }
  });
  return found;
}

export function hasEmptyBody(input, init) {
  if (init && init.body !== undefined) {
    return init.body === null;
  }
  if (!input || isStr(input) || input.body === null) return true;
  return isStr(input.href) && !('url' in input);
}

export function getRequestSignal(input, init) {
  if (init && 'signal' in init) return init.signal || null;
  if (input && !isStr(input) && input.signal) return input.signal;
  return null;
}

export function canInspectOpaqueBody(input, init) {
  if (init && init.body !== undefined) {
    return hasBinaryInitBody(init);
  }
  return Boolean(
    input &&
    !isStr(input) &&
    input.body !== null &&
    isFn(input.clone)
  );
}

export function isJsonResponse(res) {
  return isJsonContentType(res?.headers?.get?.('Content-Type') || '');
}

async function decodeJsonBytes(win, getTextDecoder, bytes, headerIsGzip) {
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
  return NATIVE_JSON_PARSE(text);
}

export async function readRequestBodyJson(win, getTextDecoder, input, init) {
  if (init && init.body !== undefined) {
    if (isStr(init.body)) return parseInitJsonBody(init);
    if (hasBinaryInitBody(init)) {
      try {
        return await decodeJsonBytes(win, getTextDecoder, toUint8Array(init.body), hasGzipEncodingHeader(init.headers));
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!input || isStr(input) || input.body === null || !isFn(input.clone)) return null;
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
  if (!rawUrl || !isStr(rawUrl)) return false;
  if (!rawUrl.includes('lc') && !rawUrl.includes('%6c') && !rawUrl.includes('%6C')) return false;
  try {
    return new URL(rawUrl, win.location?.origin || 'https://www.youtube.com').searchParams.has('lc');
  } catch {
    return /(?:[?&]|^)lc(?:=|&|$)/i.test(rawUrl);
  }
}

export function isSameOriginWatchUrl(win, rawHref) {
  if (!isStr(rawHref) || !rawHref.includes('/watch')) return false;
  return parseOriginUrl(rawHref, win.location?.origin || '')?.pathname === '/watch';
}

export function isFastClickEligible(win, config, ev, anchor) {
  if (!config.fastPointerNavigation || ev.defaultPrevented || !anchor?.href) return false;
  if (isNonNavigableRawHref(anchor.getAttribute?.('href'))) return false;
  if (ev.pointerType !== 'mouse' || ev.isPrimary === false) return false;
  if (anchor.target && anchor.target !== '_self') return false;
  if (anchor.hasAttribute?.('download')) return false;
  if (ev.target?.closest?.(FASTCLICK_BLOCK_SELECTOR)) return false;
  const url = parseOriginUrl(anchor.href, win.location?.origin || '');
  if (!url) return false;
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

export function buildYtiContext(baseCtx, badScreen, nextScreen, badGraft, nextGraft) {
  if (!isObj(baseCtx) || !isObj(baseCtx.client)) return baseCtx;
  const hasStaleClick = Boolean(baseCtx.clickTracking);
  if (!badGraft && !badScreen && !hasStaleClick) return baseCtx;
  const client = baseCtx.client;
  const nextClient = badGraft || badScreen ? { ...client } : client;
  if (badScreen) nextClient.clientScreen = nextScreen;
  if (badGraft) nextClient.mainAppWebInfo = { ...(client.mainAppWebInfo || {}), graftUrl: nextGraft };
  const nextCtx = { ...baseCtx, client: nextClient };
  if (hasStaleClick) delete nextCtx.clickTracking;
  return nextCtx;
}

export function emitRecordOrigins(ctx, com, rec) {
  if (Array.isArray(rec?.googlevideoOrigins) && rec.googlevideoOrigins.length > 0) {
    com.emitGv(rec.googlevideoOrigins);
  } else if (rec?.googlevideoOrigin) {
    ctx.onPreconnectOrigin?.(rec.googlevideoOrigin);
  }
}

export function tapResponseClone(ctx, com, promise, videoId, reqSignal, shouldTap = true) {
  if (!shouldTap || !ctx.onPreconnectOrigin || reqSignal?.aborted || !isFn(promise?.then)) return promise;
  return promise.then((res) => {
    if (res && res.status === 200 && !reqSignal?.aborted) com.tapClone(res, videoId);
    return res;
  });
}

export function sanitizeCapturedApiUrl(rawUrl) {
  if (!isStr(rawUrl) || !rawUrl) return null;
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const search = rawUrl.slice(qIdx + 1);
  if (
    !search.includes('&t=') &&
    !search.startsWith('t=') &&
    !search.includes('&id=') &&
    !search.startsWith('id=') &&
    !search.includes('&cpn=') &&
    !search.startsWith('cpn=')
  ) {
    return rawUrl;
  }
  const parts = search.split('&');
  const kept = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const eq = part.indexOf('=');
    const k = eq === -1 ? part : part.slice(0, eq);
    if (k === 'key' || k === 'prettyPrint') kept.push(part);
  }
  const base = rawUrl.slice(0, qIdx);
  return kept.length > 0 ? `${base}?${kept.join('&')}` : base;
}
