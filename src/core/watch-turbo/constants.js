import { NATIVE_JSON_PARSE, isFn, isObj, isStr, makeBytesResponse, makeJsonResponse } from '../dom-helpers.js';

export const GOOGLEVIDEO_SUFFIX = '.googlevideo.com';
export const GOOGLEVIDEO_SUFFIX_LEN = GOOGLEVIDEO_SUFFIX.length;
export const GOOGLEVIDEO_CI_RE = /\.googlevideo\.com/gi;
export const MAX_GET_WATCH_CACHE_BYTES = 8 * 1024 * 1024;
export const MAX_GET_WATCH_TOTAL_CACHE_BYTES = 5 * 1024 * 1024;
export const MAX_GET_WATCH_CACHE_ENTRIES = 5;
export const GET_WATCH_CACHE_TTL_MS = 60_000;
export const MAX_GET_WATCH_SCAN_BYTES = 4 * 1024 * 1024;
export const SHORTS_PATH_RE = /^\/shorts\/([A-Za-z0-9_-]{11})(?:\/|$)/;
export const BROWSE_CHANNEL_RE = /^\/channel\/(UC[A-Za-z0-9_-]+)\/?$/;
export const BROWSE_STATIC_MAP = new Map([
  ['/', 'FEwhat_to_watch'],
  ['/feed/subscriptions', 'FEsubscriptions'],
  ['/feed/history', 'FEhistory'],
  ['/feed/you', 'FEyou'],
  ['/feed/library', 'FElibrary'],
  ['/feed/channels', 'FEchannels'],
  ['/feed/playlists', 'FEplaylist_aggregation'],
  ['/feed/trending', 'FEtrending'],
  ['/feed/storefront', 'FEstorefront'],
]);
// FEdownloads / FEsmart_downloads are served 100% locally via xIx.shouldPreferLocalResponse (mainapp_app.js)
export const LOCAL_ONLY_BROWSE_IDS = new Set(['FEdownloads', 'FEsmart_downloads']);
export const SEARCH_FORM_SELECTOR = 'yt-searchbox form, ytd-searchbox form, form[action="/results"]';
export const WT_VIDEO_CARD_SELECTOR =
  'yt-lockup-view-model, .ytLockupViewModel, .ytLockupViewModelHost, .yt-lockup-view-model, .yt-lockup-view-model-wiz, ytd-compact-video-renderer, ytd-rich-item-renderer, ytd-rich-grid-media, ytd-video-renderer, ytd-grid-video-renderer, ytd-playlist-panel-video-renderer';
export const WT_VIDEO_PREVIEW_SELECTOR = 'ytd-video-preview, #inline-preview-player';
export const WT_CARD_ACTION_BLOCK_SELECTOR =
  'button, yt-icon-button, ytd-menu-renderer, ytd-thumbnail-overlay-toggle-button-renderer, [role="button"]';
export const WT_EXPLICIT_HOME_TTL_MS = 75_000;
export const WT_EXPLICIT_SUBS_TTL_MS = 45_000;

export function wtIsAsciiHostByte(b) {
  return (b >= 97 && b <= 122) || (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || b === 45 || b === 46;
}

export function wtFindSameOriginPathStart(rawHref, origin) {
  const c0 = rawHref.charCodeAt(0);
  if (c0 === 47 && rawHref.charCodeAt(1) !== 47) return 0;
  if (origin && rawHref.startsWith(origin)) {
    const after = rawHref.charCodeAt(origin.length);
    return after === 47 || after === 63 || after === 35 || Number.isNaN(after) ? origin.length : -1;
  }
  if (!origin && (c0 === 104 || c0 === 72)) {
    const sep = rawHref.indexOf('://');
    if (sep === -1) return -1;
    const s = rawHref.indexOf('/', sep + 3);
    return s === -1 ? rawHref.length : s;
  }
  return -1;
}

export function wtIsWatchOrLivePath(win) {
  const p = win.location?.pathname || '';
  return p === '/watch' || p.startsWith('/live/');
}

export function wtIsHomeOrSubsPath(browseKey, pathname) {
  return (
    (browseKey === 'FEwhat_to_watch' && (pathname === '/' || pathname === '')) ||
    (browseKey === 'FEsubscriptions' && pathname === '/feed/subscriptions')
  );
}

export function parseOriginUrl(rawHref, origin) {
  if (!isStr(rawHref) || !rawHref) return null;
  try {
    const url = new URL(rawHref, origin || 'https://www.youtube.com');
    return origin && url.origin !== origin ? null : url;
  } catch {
    return null;
  }
}

export function isValidBrowseEndpoint(ep) {
  return Boolean(ep && isStr(ep.browseId) && ep.browseId && !LOCAL_ONLY_BROWSE_IDS.has(ep.browseId));
}

export function getBrowseCacheKey(browseId, params) {
  if (!isStr(browseId) || !browseId) return null;
  if (params == null || params === '') return browseId;
  return isStr(params) ? `${browseId}::${params}` : null;
}

// Fast zero-alloc JSON scalar readers for known InnerTube body keys.
// Return: string/boolean on exact match, null when key is absent, undefined on ambiguity (caller falls back to JSON.parse).
export function wt2ReadJsonStr(body, keyToken) {
  const idx = body.indexOf(keyToken);
  if (idx === -1) return null;
  if (body.indexOf(keyToken, idx + keyToken.length) !== -1) return undefined; // ambiguous/nested duplicate key
  let i = idx + keyToken.length;
  const len = body.length;
  while (i < len && body.charCodeAt(i) <= 32) i++;
  if (i >= len || body.charCodeAt(i) !== 58) return undefined; // ':'
  i++;
  while (i < len && body.charCodeAt(i) <= 32) i++;
  if (i >= len || body.charCodeAt(i) !== 34) return undefined; // '"'
  const start = ++i;
  while (i < len) {
    const c = body.charCodeAt(i);
    if (c === 34) return body.slice(start, i);
    if (c === 92) return undefined; // '\\' escape -> fallback to JSON.parse
    i++;
  }
  return undefined;
}

export function wt2ReadJsonBool(body, keyToken) {
  const idx = body.indexOf(keyToken);
  if (idx === -1) return null;
  if (body.indexOf(keyToken, idx + keyToken.length) !== -1) return undefined; // ambiguous/nested duplicate key
  let i = idx + keyToken.length;
  const len = body.length;
  while (i < len && body.charCodeAt(i) <= 32) i++;
  if (i >= len || body.charCodeAt(i) !== 58) return undefined;
  i++;
  while (i < len && body.charCodeAt(i) <= 32) i++;
  if (body.startsWith('true', i)) return true;
  if (body.startsWith('false', i)) return false;
  return undefined;
}

// Zero-alloc fast path for plain same-origin /watch?v=<11-char-id> URLs (no extra query params).
export function wt2FastPlainWatchTarget(href, origin) {
  if (!origin || !href) return null;
  const oLen = origin.length;
  if (href.length !== oLen + 20) return null;
  if (!href.startsWith(origin) || !href.startsWith('/watch?v=', oLen)) return null;
  const start = oLen + 9;
  for (let i = start; i < start + 11; i++) {
    const c = href.charCodeAt(i);
    if (
      !((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 95)
    ) {
      return null;
    }
  }
  return {
    videoId: href.slice(start, start + 11),
    playlistId: null,
    playlistIndex: null,
    startTimeSecs: null,
  };
}

// Pre-parse single-use cached JSON payload during background prefetch (off the SPA critical path).
// Uses win.JSON.parse when player-shield's JSON.parse hook is installed so ad-shield + feed/watch-next
// trimming run exactly once (guarded by WeakSets); otherwise falls back to NATIVE_JSON_PARSE + trim hooks.
export function wtPreparseJson(ctx, rt, raw) {
  if (!raw) return null;
  let text = null;
  if (isStr(raw)) {
    text = raw;
  } else if (raw instanceof Uint8Array) {
    const dec = rt?.dec?.();
    if (!dec) return null;
    try {
      text = dec.decode(raw);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (!text || text.length < 2) return null;
  try {
    const parseFn =
      ctx?.hasJsonParseHook && isFn(ctx.win?.JSON?.parse)
        ? ctx.win.JSON.parse
        : NATIVE_JSON_PARSE;
    const obj = parseFn(text);
    if (!isObj(obj)) return null;
    if (!ctx?.hasJsonParseHook && ctx?.config?.enabled) {
      if (ctx?.config?.trimWatchPayload || ctx?.config?.hideLowViewRecs) {
        const trimmedFeeds = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());
        if (
          isFn(ctx.onFeedParsed) &&
          !trimmedFeeds.has(obj) &&
          (obj.contents?.twoColumnBrowseResultsRenderer !== undefined ||
            obj.contents?.singleColumnBrowseResultsRenderer !== undefined ||
            obj.contents?.twoColumnSearchResultsRenderer !== undefined ||
            obj.onResponseReceivedActions !== undefined ||
            obj.overlay?.reelPlayerOverlayRenderer !== undefined ||
            (Array.isArray(obj.entries) && obj.responseContext !== undefined) ||
            isObj(obj.reelWatchSequenceResponse))
        ) {
          trimmedFeeds.add(obj);
          ctx.onFeedParsed(obj);
        }
        if (
          isFn(ctx.onWatchNextParsed) &&
          (obj.contents?.twoColumnWatchNextResults !== undefined ||
            obj.contents?.singleColumnWatchNextResults !== undefined)
        ) {
          ctx.onWatchNextParsed(obj);
        }
        if (
          ctx.config.hideLowViewRecs &&
          isFn(ctx.onShortsMetaParsed) &&
          (obj.videoDetails?.videoId !== undefined || obj.playerResponse?.videoDetails?.videoId !== undefined)
        ) {
          try { ctx.onShortsMetaParsed(obj); } catch {}
        }
      }
      if (
        isFn(ctx.onPlayerResponseParsed) &&
        (obj.playabilityStatus !== undefined ||
          obj.playerResponse !== undefined ||
          obj.captions !== undefined ||
          (Array.isArray(obj) && isObj(obj[0]) && obj[0].playerResponse !== undefined))
      ) {
        try { ctx.onPlayerResponseParsed(obj); } catch {}
      }
    }
    return obj;
  } catch {
    return null;
  }
}

// Schedule background pre-parse inside requestIdleCallback (timeout 1200ms) so 400KB JSON.parse never
// stalls scroll/playback frames. If claimed before idle fires, holder.resolve() cancels idle and parses once on demand.
export function wtScheduleIdlePreparse(ctx, rt, raw, onParsed = null) {
  if (!raw) return null;
  const win = ctx?.win;
  const natives = ctx?.natives || {};
  let done = false;
  let parsed = null;
  let idleId = null;
  let timerId = null;
  let pendingRaw = raw;

  const cancelScheduled = () => {
    if (idleId !== null) {
      try { (natives.cancelIdleCallback || win?.cancelIdleCallback)?.(idleId); } catch {}
      idleId = null;
    }
    if (timerId !== null) {
      try { (natives.clearTimeout || clearTimeout)(timerId); } catch {}
      timerId = null;
    }
  };

  const runParse = () => {
    if (done) return parsed;
    done = true;
    cancelScheduled();
    const src = pendingRaw;
    pendingRaw = null;
    parsed = wtPreparseJson(ctx, rt, src);
    if (parsed && isFn(onParsed)) {
      try { onParsed(parsed); } catch {}
    }
    return parsed;
  };

  const ric = natives.requestIdleCallback || win?.requestIdleCallback;
  if (isFn(ric)) {
    try {
      idleId = ric(runParse, { timeout: 1200 });
    } catch {
      idleId = null;
    }
  } else {
    const st = natives.setTimeout || win?.setTimeout || setTimeout;
    if (isFn(st)) {
      timerId = st(runParse, 60);
    }
  }

  const cancel = () => {
    done = true;
    cancelScheduled();
    pendingRaw = null;
    parsed = null;
  };

  return {
    __ythoLazyPreparse: true,
    resolve: runParse,
    cancel,
  };
}

export function wtCancelRecordPreparse(rec) {
  if (!rec || typeof rec !== 'object') return;
  if (rec.parsedObj) {
    rec.parsedObj.cancel?.();
    rec.parsedObj = null;
  }
  const sc = rec.splitChunks;
  if (sc) {
    sc.pParsedObj?.cancel?.();
    sc.nParsedObj?.cancel?.();
    sc.pParsedObj = null;
    sc.nParsedObj = null;
    sc.pBytes = null;
    sc.nBytes = null;
    rec.splitChunks = null;
  }
  if (rec.bodyBytes !== undefined) rec.bodyBytes = null;
  if (rec.bodyText !== undefined) rec.bodyText = null;
  const bytesDesc = Object.getOwnPropertyDescriptor(rec, 'bytes');
  if (bytesDesc && bytesDesc.writable) rec.bytes = null;
}

export function wtSetBoundedRecord(map, key, rec, maxEntries) {
  if (!map || !maxEntries || maxEntries <= 0) return;
  if (map.has(key)) {
    const prev = map.get(key);
    if (prev && prev !== rec) wtCancelRecordPreparse(prev);
    map.delete(key);
  }
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = map.get(oldestKey);
    map.delete(oldestKey);
    wtCancelRecordPreparse(evicted);
  }
  map.set(key, rec);
}

// Build a synthetic Response for single-use cached entries with a one-shot zero-parse .json() fast path,
// keeping native bytes/bodyText intact if YouTube calls .text(), .arrayBuffer(), or .clone() instead.
export function wtMakeFastCachedResponse(win, rec, ctx = null) {
  const rawParsed = rec.parsedObj;
  const isLazy = Boolean(rawParsed && rawParsed.__ythoLazyPreparse && isFn(rawParsed.resolve));
  const res = rec.bytes
    ? makeBytesResponse(win, rec)
    : makeJsonResponse(
        win,
        rec.bodyText != null ? rec : { ...rec, bodyText: JSON.stringify(isLazy ? (rawParsed.resolve() || {}) : (rawParsed || {})) }
      );
  if (rawParsed && isObj(rawParsed) && res && typeof res === 'object') {
    let parsed = rawParsed;
    rec.parsedObj = null;
    const origJson = isFn(res.json) ? res.json : null;
    try {
      Object.defineProperty(res, 'json', {
        configurable: true,
        writable: true,
        value: function hyperCachedJson() {
          if (parsed !== null) {
            const cur = parsed;
            parsed = null;
            const obj = cur.__ythoLazyPreparse && isFn(cur.resolve) ? cur.resolve() : cur;
            if (obj !== null && typeof obj === 'object') {
              if (isFn(ctx?.onPlayerResponseParsed)) try { ctx.onPlayerResponseParsed(obj); } catch {}
              return Promise.resolve(obj);
            }
          }
          if (origJson) {
            if (isFn(ctx?.onPlayerResponseParsed)) {
              return origJson.call(this).then((data) => {
                if (isObj(data)) {
                  try { ctx.onPlayerResponseParsed(data); } catch {}
                }
                return data;
              });
            }
            return origJson.call(this);
          }
          return Promise.reject(new TypeError('Body has already been consumed'));
        },
      });
    } catch {}
  }
  return res;
}
