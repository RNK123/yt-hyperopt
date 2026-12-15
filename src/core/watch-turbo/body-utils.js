import { NATIVE_JSON_PARSE, forEachHeader, getYtcfgValue, isFn, isJsonContentType, isObj, isStr } from '../dom-helpers.js';
/* @ytho-strip-start */
import { clearTimer, onSharedEvent, runWhenDomReady } from '../dom-helpers.js';
/* @ytho-strip-end */
import {
  GET_WATCH_CACHE_TTL_MS,
  MAX_GET_WATCH_CACHE_ENTRIES,
  MAX_GET_WATCH_TOTAL_CACHE_BYTES,
  WT_EXPLICIT_HOME_TTL_MS,
  WT_EXPLICIT_SUBS_TTL_MS,
  WT_VIDEO_PREVIEW_SELECTOR,
  parseOriginUrl,
  wtCancelRecordPreparse,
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
  wtCancelRecordPreparse(rec);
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

export function findMatchingWatchKey(
  map,
  target,
  hintStartTimeSecs = null,
  freshOnly = false,
  now = Date.now(),
  predicate = null
) {
  if (!map || map.size === 0 || !target || !target.videoId) return null;
  const matches = (k) => {
    const val = freshOnly ? getFreshCache(map, k, now) : map.get(k);
    if (!val) return false;
    return predicate ? Boolean(predicate(val)) : true;
  };
  if (
    !target.playlistId &&
    (target.playlistIndex === null || target.playlistIndex === undefined) &&
    !target.startTimeSecs &&
    !hintStartTimeSecs
  ) {
    const fastKey = `gw:${target.videoId}:::`;
    if (matches(fastKey)) return fastKey;
  } else {
    const lookupKeys = getWatchLookupKeys(target, hintStartTimeSecs);
    for (let i = 0; i < lookupKeys.length; i++) {
      const k = lookupKeys[i];
      if (k && matches(k)) return k;
    }
  }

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
    if (matches(k)) return k;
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
  if (map.has(key)) {
    const prev = map.get(key);
    if (prev && prev !== rec) wtCancelRecordPreparse(prev);
    map.delete(key);
  }
  const recBytes = rec?.byteLength || rec?.bytes?.byteLength || 0;
  let totalBytes = recBytes;
  const now = Date.now();
  for (const [k, existing] of map.entries()) {
    if (!existing || existing.expiresAt <= now) {
      wtCancelRecordPreparse(existing);
      map.delete(k);
    } else {
      totalBytes += existing.byteLength || existing.bytes?.byteLength || 0;
    }
  }
  while (map.size >= maxEntries || (map.size > 0 && totalBytes > maxTotalBytes)) {
    const oldestKey = map.keys().next().value;
    const oldest = map.get(oldestKey);
    totalBytes -= oldest?.byteLength || oldest?.bytes?.byteLength || 0;
    wtCancelRecordPreparse(oldest);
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
  googlevideoOrigins,
  shieldPatched = false
) {
  return {
    bytes,
    status: 200,
    statusText,
    contentType,
    expiresAt: Date.now() + GET_WATCH_CACHE_TTL_MS,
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

// /next requests carry a 0-based playlistIndex while anchor URLs carry a 1-based ?index=N.
// Normalize once so prefetch payloads and cache keys match what YouTube actually requests.
export function wtZeroBasedPlaylistIndex(target) {
  const idx = target?.playlistIndex;
  if (typeof idx !== 'number' || !Number.isFinite(idx)) return null;
  return target.indexIsZeroBased ? idx : Math.max(0, idx - 1);
}

export function wtNextLookupKeys(target) {
  if (!target || !target.videoId) return [];
  const idx = wtZeroBasedPlaylistIndex(target);
  const exact = getNextCacheKey(target.videoId, target.playlistId, idx);
  return idx === null ? [exact] : [exact, getNextCacheKey(target.videoId, target.playlistId, null)];
}

// Claim a hover/pointer /next prefetch (rt.nextC / rt.nextF) for a get_watch split response so
// the prefetched body is reused instead of firing a duplicate /next request.
export function wtClaimPrefetchedNext(rt, stats, target, { countHit = true } = {}) {
  if (!rt?.nextC || !target?.videoId) return null;
  const keys = wtNextLookupKeys(target);
  const hitKey = findMatchingKey(rt.nextC, keys, true);
  if (hitKey) {
    const rec = rt.nextC.get(hitKey);
    rt.nextC.delete(hitKey);
    if (countHit) stats.watchNextHits += 1;
    return Promise.resolve(rec);
  }
  const flightKey = rt.nextF ? findMatchingKey(rt.nextF, keys, false) : null;
  if (!flightKey) return null;
  const p = rt.nextF.get(flightKey);
  rt.nextF.delete(flightKey);
  return Promise.resolve(p).then((rec) => {
    if (!rec) return null;
    rt.nextC.delete(flightKey);
    if (countHit) stats.watchNextHits += 1;
    return rec;
  });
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

export function hasUninspectableInitBody(init) {
  return Boolean(
    init &&
      init.body !== undefined &&
      init.body !== null &&
      !isStr(init.body) &&
      !hasBinaryInitBody(init)
  );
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
  const q = rawUrl.indexOf('?');
  if (q === -1) return false;
  const h = rawUrl.indexOf('#', q + 1);
  const sEnd = h === -1 ? rawUrl.length : h;
  const pct = rawUrl.indexOf('%', q + 1);
  if (pct === -1 || pct >= sEnd) {
    let pos = q + 1;
    while (pos < sEnd) {
      if (
        pos + 1 < sEnd &&
        rawUrl.charCodeAt(pos) === 108 &&
        rawUrl.charCodeAt(pos + 1) === 99
      ) {
        const next = pos + 2 < sEnd ? rawUrl.charCodeAt(pos + 2) : 38;
        if (next === 61 || next === 38) return true;
      }
      const amp = rawUrl.indexOf('&', pos);
      if (amp === -1 || amp >= sEnd) break;
      pos = amp + 1;
    }
    return false;
  }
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

export function emitRecordOrigins(scanner, rec) {
  if (Array.isArray(rec?.googlevideoOrigins) && rec.googlevideoOrigins.length > 0) {
    scanner.emitGv(rec.googlevideoOrigins);
  }
}

export function tapResponseClone(ctx, scanner, promise, reqSignal, shouldTap = true) {
  if (!shouldTap || !ctx.onPreconnectOrigin || reqSignal?.aborted || !isFn(promise?.then)) return promise;
  return promise.then((res) => {
    if (res && res.status === 200 && !reqSignal?.aborted) scanner.tapClone(res);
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

export function wtIsJsonObjectText(txt) {
  return isStr(txt) && txt.length >= 2 && txt.trimStart().charCodeAt(0) === 123;
}

export function wtIsJsonObjectBytes(bytes) {
  if (!bytes || bytes.byteLength < 2) return false;
  const lim = bytes.byteLength < 64 ? bytes.byteLength : 64;
  for (let i = 0; i < lim; i++) {
    const b = bytes[i];
    if (b === 32 || b === 9 || b === 10 || b === 13) continue;
    return b === 123;
  }
  return false;
}

export function wtCreateAbortController(win) {
  const AC = win.AbortController || globalThis.AbortController;
  return isFn(AC) ? new AC() : null;
}

export function wtSafeAbort(ac, reason) {
  try {
    reason !== undefined ? ac?.abort?.(reason) : ac?.abort?.();
  } catch {}
}

export function wtBindAbortSignal(reqSignal, onAbort) {
  if (!isFn(reqSignal?.addEventListener)) return () => {};
  let active = true;
  const handler = () => {
    if (!active) return;
    active = false;
    onAbort();
  };
  reqSignal.addEventListener('abort', handler, { once: true });
  return () => {
    if (active && isFn(reqSignal.removeEventListener)) reqSignal.removeEventListener('abort', handler);
    active = false;
  };
}

export function wtWaitFlightWithAbort(promise, reqSignal, abortController) {
  if (!isFn(reqSignal?.addEventListener)) {
    return promise.then((rec) => ({ aborted: false, rec }));
  }
  return new Promise((resolve) => {
    let settled = false;
    let detach = () => {};
    const finish = (val) => {
      if (settled) return;
      settled = true;
      detach();
      resolve(val);
    };
    detach = wtBindAbortSignal(reqSignal, () => {
      wtSafeAbort(abortController);
      finish({ aborted: true });
    });
    promise.then(
      (rec) => finish({ aborted: false, rec }),
      () => finish({ aborted: false, rec: null })
    );
  });
}

export function wtMakeBytesRecord(res, bytes, ttlMs, extra = null) {
  const rec = {
    bytes,
    status: res.status,
    statusText: res.statusText || 'OK',
    contentType: res.headers?.get?.('Content-Type') || 'application/json',
    expiresAt: Date.now() + ttlMs,
  };
  return extra ? Object.assign(rec, extra) : rec;
}

export function wtTrimPayloadAndCount(trimFn, rawText, config, stats) {
  const res = trimFn(rawText, config);
  if (res.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
  return res;
}

export function wtHasFreshExplicitBrowseHist(config, rt, browseKey, histKey, now = Date.now()) {
  if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi || !browseKey) return false;
  const explicitTtl =
    browseKey === 'FEwhat_to_watch'
      ? WT_EXPLICIT_HOME_TTL_MS
      : browseKey === 'FEsubscriptions'
        ? WT_EXPLICIT_SUBS_TTL_MS
        : 0;
  if (!explicitTtl) return false;
  const rec = rt.hiC.get(histKey);
  return Boolean(rec && rec.expiresAt > now && typeof rec.storedAt === 'number' && now - rec.storedAt < explicitTtl);
}

export function wtBuildWatchContext(baseCtx, videoId) {
  const client = baseCtx?.client;
  const rawGraft = client?.mainAppWebInfo?.graftUrl;
  const cs = client?.clientScreen;
  return buildYtiContext(
    baseCtx,
    cs === 'SHORTS' || cs === 'CHANNEL' || cs === 'BROWSE' || cs === 'SEARCH',
    'WATCH',
    isStr(rawGraft) && rawGraft.length > 0 && !rawGraft.startsWith('/watch') && !rawGraft.includes('/watch?'),
    videoId ? `/watch?v=${videoId}` : '/watch'
  );
}

export function wtBuildWatchRequestPayloads(
  win,
  config,
  rt,
  baseCtx,
  target,
  hintStartTimeSecs = null,
  poToken = null
) {
  const context = wtBuildWatchContext(baseCtx, target.videoId);
  const ytData = win.ytcfg?.data_;
  const sts = (ytData && typeof ytData === 'object' && ytData.STS !== undefined)
    ? ytData.STS
    : getYtcfgValue(win, 'STS');
  const contentPlaybackContext = {
    html5Preference: 'HTML5_PREF_WANTS',
    referer: win.location?.href || 'https://www.youtube.com/',
  };
  if (sts !== undefined && sts !== null) contentPlaybackContext.signatureTimestamp = sts;
  if (config.disableAmbientMode) {
    contentPlaybackContext.watchAmbientModeContext = { watchAmbientModeEnabled: false };
  }
  const playerRequest = {
    videoId: target.videoId,
    playbackContext: {
      contentPlaybackContext,
      devicePlaybackCapabilities: { supportsVp9Encoding: true, supportXhr: true },
    },
    racyCheckOk: false,
    contentCheckOk: false,
  };
  const viewerLangs = rt.captionLangs?.();
  if (viewerLangs) {
    playerRequest.captionParams = { viewerSelectedCaptionLangs: viewerLangs };
  }
  const watchNextRequest = {
    videoId: target.videoId,
    autonavState: 'STATE_NONE',
    racyCheckOk: false,
    contentCheckOk: false,
  };
  if (target.playlistId) {
    playerRequest.playlistId = target.playlistId;
    watchNextRequest.playlistId = target.playlistId;
  }
  const zeroIdx = wtZeroBasedPlaylistIndex(target);
  if (zeroIdx !== null) {
    playerRequest.playlistIndex = zeroIdx + 1;
    watchNextRequest.playlistIndex = zeroIdx;
  }
  const startT = target.startTimeSecs || hintStartTimeSecs || null;
  if (startT) {
    playerRequest.startTimeSecs = startT;
  }
  if (isStr(target.params) && target.params) {
    playerRequest.params = target.params;
  }
  if (poToken) {
    playerRequest.serviceIntegrityDimensions = poToken;
  }
  return { context, playerRequest, watchNextRequest };
}

export function wtClosestAnchor(target, includePreview = false, preResolvedDirect = undefined) {
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  const direct = preResolvedDirect !== undefined ? preResolvedDirect : el.closest('a[href]');
  if (direct) return direct;
  if (includePreview) {
    const preview = el.closest(WT_VIDEO_PREVIEW_SELECTOR);
    if (preview) {
      const host = preview.closest?.('ytd-video-preview') || preview;
      if (isFn(host.querySelector)) {
        const a = host.querySelector('a#media-container-link[href], a[href*="/watch?v="], a[href]');
        if (a) return a;
      }
    }
  }
  const logoHost = el.closest('ytd-topbar-logo-renderer');
  if (logoHost && isFn(logoHost.querySelector)) {
    return logoHost.querySelector('a#logo[href], a[href="/"]');
  }
  const guideHost = el.closest('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer');
  if (guideHost && isFn(guideHost.querySelector)) {
    return guideHost.querySelector('a#endpoint[href], a[href]');
  }
  return null;
}

export function wtExtractPreviewWatchTarget(target, lastHover = null) {
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  const preview = el.closest(WT_VIDEO_PREVIEW_SELECTOR);
  if (!preview) return null;
  const host = preview.closest?.('ytd-video-preview') || preview;
  const data = host.data || host.__data?.data || preview.data || preview.__data?.data || null;
  const we =
    data?.navigationEndpoint?.watchEndpoint ||
    data?.videoPreview?.navigationEndpoint?.watchEndpoint ||
    null;
  const vid = (isStr(we?.videoId) && we.videoId) || (isStr(data?.videoId) && data.videoId) || null;
  if (vid) {
    return {
      videoId: vid,
      playlistId: (isStr(we?.playlistId) && we.playlistId) || null,
      playlistIndex: typeof we?.index === 'number' && Number.isFinite(we.index) ? we.index : null,
      startTimeSecs: typeof we?.startTimeSeconds === 'number' && we.startTimeSeconds > 0 ? Math.floor(we.startTimeSeconds) : null,
      indexIsZeroBased: typeof we?.index === 'number',
    };
  }
  if (lastHover && lastHover.target?.videoId && Date.now() - lastHover.ts < 10_000) {
    return lastHover.target;
  }
  return null;
}

/* @ytho-strip-start */
const wtHoverDispatchers = new WeakMap();

function getSharedHoverDispatcher(doc) {
  let state = wtHoverDispatchers.get(doc);
  if (state) return state;
  state = { entries: [], lastTarget: null };
  wtHoverDispatchers.set(doc, state);

  doc.addEventListener(
    'pointerover',
    (ev) => {
      if (doc.hidden === true) return;
      const target = ev.target;
      if (target && target === state.lastTarget) return;
      const entries = state.entries;
      const now = Date.now();
      let anyEligible = false;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].isEligible(ev, now)) {
          anyEligible = true;
          break;
        }
      }
      if (!anyEligible) return;
      state.lastTarget = target || null;
      const el = target && target.nodeType === 3 ? target.parentElement : target;
      const directAnchor = el && isFn(el.closest) ? el.closest('a[href]') : null;
      for (let i = 0; i < entries.length; i++) {
        entries[i].onOver(ev, now, el, directAnchor);
      }
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'pointerout',
    (ev) => {
      state.lastTarget = null;
      const entries = state.entries;
      for (let i = 0; i < entries.length; i++) {
        entries[i].onOut(ev);
      }
    },
    { passive: true, capture: true }
  );

  return state;
}

export function wtCreateHoverDwell(ctx, opts) {
  const { win, doc, natives } = ctx;
  const schedTimeout = natives?.setTimeout || setTimeout;
  const dwellMs = opts.dwellMs ?? 135;
  const cooldownMs = Math.max(200, opts.cooldownMs ?? 250);

  let hoverTimer = null;
  let hoveredKey = null;
  let hoveredHost = null;
  let scrollCooldownUntil = 0;
  let dispatcher = null;

  function clearHoverState() {
    hoverTimer = clearTimer(natives, hoverTimer);
    hoveredKey = null;
    hoveredHost = null;
  }

  function clear() {
    clearHoverState();
    if (dispatcher) dispatcher.lastTarget = null;
  }

  function bumpCooldown(ms = cooldownMs) {
    scrollCooldownUntil = Math.max(scrollCooldownUntil, Date.now() + ms);
    clear();
  }

  let attached = false;
  function attach() {
    if (attached || !doc || !isFn(doc.addEventListener)) return;
    attached = true;

    const onScrollOrWheel = () => {
      scrollCooldownUntil = Date.now() + cooldownMs;
      clear();
    };
    onSharedEvent(doc, 'scroll', onScrollOrWheel, { passive: true, capture: true });
    onSharedEvent(doc, 'wheel', onScrollOrWheel, { passive: true, capture: true });
    if (win && win !== doc && isFn(win.addEventListener)) {
      onSharedEvent(win, 'scroll', onScrollOrWheel, { passive: true });
      onSharedEvent(win, 'wheel', onScrollOrWheel, { passive: true });
    }

    dispatcher = getSharedHoverDispatcher(doc);
    dispatcher.entries.push({
      isEligible(ev, now) {
        return now >= scrollCooldownUntil && opts.isEnabled() && opts.allowPointer(ev);
      },
      onOver(ev, now, el, directAnchor) {
        if (now < scrollCooldownUntil || !opts.isEnabled() || !opts.allowPointer(ev)) return;
        const resolved = opts.resolve(ev, el, directAnchor);
        if (!resolved || !resolved.key) return;
        if (resolved.key === hoveredKey) return;
        clearHoverState();
        hoveredKey = resolved.key;
        hoveredHost = resolved.host;
        hoverTimer = schedTimeout(() => {
          hoverTimer = null;
          if (hoveredKey !== resolved.key || Date.now() < scrollCooldownUntil) return;
          opts.onDwell(resolved);
        }, dwellMs);
      },
      onOut(ev) {
        if (hoveredKey === null && hoverTimer === null) return;
        const rel = ev.relatedTarget;
        if (rel && hoveredHost && isFn(hoveredHost.contains) && hoveredHost.contains(rel)) return;
        if (rel && opts.keepOnRelated?.(rel, hoveredHost, hoveredKey)) return;
        const prevKey = hoveredKey;
        clear();
        if (prevKey !== null) opts.onLeave?.(prevKey);
      },
    });
  }

  runWhenDomReady(ctx, attach);
  return { clear, bumpCooldown };
}
/* @ytho-strip-end */
