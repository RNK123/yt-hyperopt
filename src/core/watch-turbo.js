import {
  extractCommentsTokenFromData,
  trimBrowseOrSearchPayload,
  trimGetWatchPayload,
  trimWatchNextPayload,
} from './payload-trimmer.js';
import {
  attachFullscreenListeners,
  callFetch,
  extractCurrentVideoId,
  extractQueryParamFast,
  getApiEndpoint,
  getRequestUrl,
  isJsonContentType,
  isNonNavigableRawHref,
  makeJsonResponse,
  makeBytesResponse,
  getYtcfgValue,
  onSharedEvent,
  parseTimeParamSeconds,
  runWhenDomReady,
  SEEK_KEY_CODES,
  SEEK_KEYS,
  setBounded,
} from './dom-helpers.js';

const COMMENT_CMD_G_RE = /"continuationCommand"\s*:\s*\{[^{}]*"token"\s*:\s*"([^"]+)"/g;
const COMMENT_CMD_RE = /"continuationCommand"\s*:\s*\{[^{}]*"token"\s*:\s*"([^"]+)"/;
const TOKEN_FALLBACK_RE = /"token"\s*:\s*"([^"]+)"/;
const AVATAR_RE = /https:\/\/yt3\.ggpht\.com\/[^"]+/;
const THUMB_RE = /https:\/\/i\.ytimg\.com\/vi(?:_webp)?\/[^"]+/g;

const GOOGLEVIDEO_SUFFIX = '.googlevideo.com';
const GOOGLEVIDEO_SUFFIX_LEN = GOOGLEVIDEO_SUFFIX.length;
const MAX_GET_WATCH_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_GET_WATCH_SCAN_BYTES = 4 * 1024 * 1024;
const STATIONARY_HOVER_GUARD_MS = 600;
const SHORTS_PATH_RE = /^\/shorts\/([A-Za-z0-9_-]{11})(?:\/|$)/;
const BROWSE_CHANNEL_RE = /^\/channel\/(UC[A-Za-z0-9_-]+)\/?$/;
const BROWSE_STATIC_MAP = new Map([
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
const LOCAL_ONLY_BROWSE_IDS = new Set(['FEdownloads', 'FEsmart_downloads']);
const FASTCLICK_BLOCK_SELECTOR =
  'button, [role="button"], [role="menu"], [role="menuitem"], input, textarea, select, tp-yt-paper-dialog, ytd-popup-container, #menu, #action-menu, #reorder, .ytp-chrome-bottom, .ytp-popup';
const SEARCH_FORM_SELECTOR = 'yt-searchbox form, ytd-searchbox form, form[action="/results"]';

const SAFE_HEADERS = new Set([
  'authorization',
  'x-goog-authuser',
  'x-goog-pageid',
  'x-goog-visitor-id',
  'x-youtube-client-name',
  'x-youtube-client-version',
  'x-youtube-bootstrap-logged-in',
  'x-origin',
]);

function parseOriginUrl(rawHref, origin) {
  if (!rawHref || typeof rawHref !== 'string') return null;
  let url;
  try {
    url = new URL(rawHref, origin);
  } catch {
    return null;
  }
  if (origin && url.origin !== origin) return null;
  return url;
}

function isValidBrowseEndpoint(ep) {
  return Boolean(
    ep && typeof ep.browseId === 'string' && ep.browseId && !LOCAL_ONLY_BROWSE_IDS.has(ep.browseId)
  );
}

function findSameOriginPathStart(rawHref, origin) {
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

export function extractWatchTarget(rawHref, origin = 'https://www.youtube.com') {
  if (!rawHref || typeof rawHref !== 'string' || !rawHref.includes('/watch')) return null;
  const pathStart = findSameOriginPathStart(rawHref, origin);
  if (pathStart !== -1 && !rawHref.includes('/.', pathStart)) {
    const len = rawHref.length;
    const q = rawHref.indexOf('?', pathStart);
    const h = rawHref.indexOf('#', pathStart);
    const pathEnd = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : len;
    if (pathEnd - pathStart !== 6 || !rawHref.startsWith('/watch', pathStart)) return null;
    if (q === -1 || (h !== -1 && h < q)) return null;

    // Single-pass query scan for v, list, index, t, lc (fallback to URL only on % or +)
    const sEnd = h !== -1 ? h : len;
    let videoId = null;
    let playlistId = null;
    let idxRaw = null;
    let tRaw = null;
    let needFallback = false;
    let pos = q + 1;
    while (pos <= sEnd) {
      let amp = rawHref.indexOf('&', pos);
      if (amp === -1 || amp > sEnd) amp = sEnd;
      if (amp > pos) {
        const eq = rawHref.indexOf('=', pos);
        const keyEnd = eq !== -1 && eq < amp ? eq : amp;
        const kLen = keyEnd - pos;
        if (kLen === 1) {
          const kc = rawHref.charCodeAt(pos);
          if (kc === 118 && videoId === null) {
            const val = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
            if (val.includes('%') || val.includes('+')) { needFallback = true; break; }
            videoId = val;
          } else if (kc === 116 && tRaw === null) {
            const val = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
            if (val.includes('%') || val.includes('+')) { needFallback = true; break; }
            tRaw = val;
          }
        } else if (kLen === 2 && rawHref.charCodeAt(pos) === 108 && rawHref.charCodeAt(pos + 1) === 99) {
          return null; // ?lc=
        } else if (kLen === 4 && playlistId === null && rawHref.startsWith('list', pos)) {
          const val = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
          if (val.includes('%') || val.includes('+')) { needFallback = true; break; }
          playlistId = val;
        } else if (kLen === 5 && idxRaw === null && rawHref.startsWith('index', pos)) {
          const val = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
          if (val.includes('%') || val.includes('+')) { needFallback = true; break; }
          idxRaw = val;
        } else if (rawHref.includes('%', pos) && rawHref.indexOf('%', pos) < keyEnd) {
          needFallback = true;
          break;
        }
      }
      pos = amp + 1;
    }
    if (!needFallback) {
      if (!videoId) return null;
      const playlistIndex = idxRaw !== null && Number.isFinite(Number(idxRaw)) ? Number(idxRaw) : null;
      return {
        videoId,
        playlistId: playlistId || null,
        playlistIndex,
        startTimeSecs: parseTimeParamSeconds(tRaw),
      };
    }
  }

  const url = parseOriginUrl(rawHref, origin);
  if (!url || url.pathname !== '/watch') return null;
  if (url.searchParams.has('lc')) return null;
  const videoId = url.searchParams.get('v');
  if (!videoId) return null;

  const playlistId = url.searchParams.get('list') || null;
  const idxRaw = url.searchParams.get('index');
  const playlistIndex = idxRaw !== null && Number.isFinite(Number(idxRaw)) ? Number(idxRaw) : null;
  const startTimeSecs = parseTimeParamSeconds(url.searchParams.get('t'));
  return { videoId, playlistId, playlistIndex, startTimeSecs };
}

export function extractShortsId(rawHref, origin = 'https://www.youtube.com') {
  if (!rawHref || typeof rawHref !== 'string' || !rawHref.includes('/shorts/')) return null;
  const pathStart = findSameOriginPathStart(rawHref, origin);
  if (pathStart !== -1 && !rawHref.includes('/.', pathStart)) {
    const q = rawHref.indexOf('?', pathStart);
    const h = rawHref.indexOf('#', pathStart);
    const pathEnd = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : rawHref.length;
    if (pathEnd - pathStart >= 19 && rawHref.startsWith('/shorts/', pathStart)) {
      const m = SHORTS_PATH_RE.exec(rawHref.slice(pathStart, pathEnd));
      return m ? m[1] : null;
    }
    return null;
  }
  const url = parseOriginUrl(rawHref, origin);
  if (!url) return null;
  const m = SHORTS_PATH_RE.exec(url.pathname);
  return m ? m[1] : null;
}

function extractBrowseTargetFromUrl(url) {
  if (!url) return null;
  if (url.pathname === '/playlist') {
    if (url.searchParams.has('playnext')) return null;
    const listId = url.searchParams.get('list');
    return listId ? { browseId: `VL${listId}` } : null;
  }
  if (url.search) return null;
  const staticId = BROWSE_STATIC_MAP.get(url.pathname);
  if (staticId) return { browseId: staticId };
  const chMatch = url.pathname.match(BROWSE_CHANNEL_RE);
  if (chMatch) return { browseId: chMatch[1] };
  return null;
}

export function extractBrowseTarget(rawHref, origin = 'https://www.youtube.com') {
  if (!rawHref || typeof rawHref !== 'string') return null;
  const pathStart = findSameOriginPathStart(rawHref, origin);
  if (pathStart !== -1 && !rawHref.includes('/.', pathStart)) {
    const len = rawHref.length;
    const q = rawHref.indexOf('?', pathStart);
    const h = rawHref.indexOf('#', pathStart);
    const pathEnd = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : len;
    const hasSearch = q !== -1 && (h === -1 || q < h) && (h !== -1 ? h : len) > q + 1;
    const pathname = pathStart === pathEnd ? '/' : rawHref.slice(pathStart, pathEnd);
    if (pathname === '/playlist') {
      if (!hasSearch) return null;
      const search = rawHref.slice(q, h !== -1 ? h : len);
      const playnext = extractQueryParamFast(search, 'playnext');
      if (playnext !== null && playnext !== undefined) return null;
      if (playnext !== undefined) {
        const listId = extractQueryParamFast(search, 'list');
        if (listId !== undefined) return listId ? { browseId: `VL${listId}` } : null;
      }
      return extractBrowseTargetFromUrl(parseOriginUrl(rawHref, origin));
    }
    if (hasSearch) return null;
    const staticId = BROWSE_STATIC_MAP.get(pathname);
    if (staticId) return { browseId: staticId };
    if (pathname.startsWith('/channel/UC')) {
      const chMatch = pathname.match(BROWSE_CHANNEL_RE);
      if (chMatch) return { browseId: chMatch[1] };
    }
    return null;
  }
  return extractBrowseTargetFromUrl(parseOriginUrl(rawHref, origin));
}

function isHostChar(c) {
  return (
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    c === 45 ||
    c === 46
  );
}

function scanGooglevideoOriginAt(rawText, suffixIdx) {
  let start = suffixIdx;
  const minStart = suffixIdx > 80 ? suffixIdx - 80 : 0;
  let hasUpper = false;
  while (start > minStart) {
    const c = rawText.charCodeAt(start - 1);
    if (!isHostChar(c)) break;
    if (c >= 65 && c <= 90) hasUpper = true;
    start -= 1;
  }
  if (suffixIdx - start < 3) return null;
  const c0 = rawText.charCodeAt(start);
  const c1 = rawText.charCodeAt(start + 1);
  if ((c0 !== 114 && c0 !== 82) || (c1 !== 114 && c1 !== 82)) return null;

  // Verify preceding https:// or https:\/\/ (case-insensitive)
  let p = start;
  if (p < 8 || rawText.charCodeAt(p - 1) !== 47) return null;
  p -= 1;
  if (p > 0 && rawText.charCodeAt(p - 1) === 92) p -= 1;
  if (p === 0 || rawText.charCodeAt(p - 1) !== 47) return null;
  p -= 1;
  if (p > 0 && rawText.charCodeAt(p - 1) === 92) p -= 1;
  if (p < 6 || rawText.charCodeAt(p - 1) !== 58) return null;
  const protoStart = p - 6;
  const s0 = rawText.charCodeAt(protoStart);
  const s1 = rawText.charCodeAt(protoStart + 1);
  const s2 = rawText.charCodeAt(protoStart + 2);
  const s3 = rawText.charCodeAt(protoStart + 3);
  const s4 = rawText.charCodeAt(protoStart + 4);
  if (
    (s0 !== 104 && s0 !== 72) ||
    (s1 !== 116 && s1 !== 84) ||
    (s2 !== 116 && s2 !== 84) ||
    (s3 !== 112 && s3 !== 80) ||
    (s4 !== 115 && s4 !== 83)
  ) {
    return null;
  }
  const host = rawText.slice(start, suffixIdx + GOOGLEVIDEO_SUFFIX_LEN);
  return { host, hasUpper };
}

const GOOGLEVIDEO_CI_RE = /\.googlevideo\.com/gi;

export function extractGooglevideoOrigin(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  let pos = rawText.indexOf(GOOGLEVIDEO_SUFFIX);
  while (pos !== -1) {
    const hit = scanGooglevideoOriginAt(rawText, pos);
    if (hit) return `https://${hit.hasUpper ? hit.host.toLowerCase() : hit.host}`;
    pos = rawText.indexOf(GOOGLEVIDEO_SUFFIX, pos + GOOGLEVIDEO_SUFFIX_LEN);
  }
  if (rawText.includes('GOOGLEVIDEO')) {
    GOOGLEVIDEO_CI_RE.lastIndex = 0;
    let m;
    while ((m = GOOGLEVIDEO_CI_RE.exec(rawText)) !== null) {
      const hit = scanGooglevideoOriginAt(rawText, m.index);
      if (hit) return `https://${hit.host.toLowerCase()}`;
    }
  }
  return null;
}

export function extractGooglevideoOrigins(rawText, limit = 2) {
  if (!rawText || typeof rawText !== 'string' || limit <= 0) return [];
  const out = [];
  let first = null;
  let seen = null;
  const pushHit = (hit, forceLower) => {
    if (!hit) return false;
    const origin = `https://${forceLower || hit.hasUpper ? hit.host.toLowerCase() : hit.host}`;
    if (first === null) {
      first = origin;
      out.push(origin);
    } else if (limit === 2) {
      if (origin !== first) {
        out.push(origin);
        return true;
      }
    } else {
      if (!seen) seen = new Set([first]);
      if (!seen.has(origin)) {
        seen.add(origin);
        out.push(origin);
      }
    }
    return out.length >= limit;
  };
  let pos = rawText.indexOf(GOOGLEVIDEO_SUFFIX);
  while (pos !== -1 && out.length < limit) {
    if (pushHit(scanGooglevideoOriginAt(rawText, pos), false)) return out;
    pos = rawText.indexOf(GOOGLEVIDEO_SUFFIX, pos + GOOGLEVIDEO_SUFFIX_LEN);
  }
  if (out.length < limit && rawText.includes('GOOGLEVIDEO')) {
    // Re-scan in original document order when mixed/uppercase domains appear
    out.length = 0;
    first = null;
    seen = null;
    GOOGLEVIDEO_CI_RE.lastIndex = 0;
    let m;
    while ((m = GOOGLEVIDEO_CI_RE.exec(rawText)) !== null) {
      if (pushHit(scanGooglevideoOriginAt(rawText, m.index), true)) break;
    }
  }
  return out;
}

function getBrowseCacheKey(browseId, params) {
  if (!browseId || typeof browseId !== 'string') return null;
  if (params === undefined || params === null || params === '') return browseId;
  if (typeof params !== 'string') return null;
  return `${browseId}::${params}`;
}

function normalizePathname(p) {
  try {
    return decodeURIComponent(String(p || '')).replace(/\/+$/, '') || '/';
  } catch {
    return String(p || '').replace(/\/+$/, '') || '/';
  }
}

function urlMatchesTarget(rawUrl, targetPath, targetSearch, origin) {
  try {
    const epUrl = new URL(rawUrl, origin);
    return normalizePathname(epUrl.pathname) === targetPath && epUrl.search === targetSearch;
  } catch {
    return false;
  }
}

export function extractBrowseTargetFromInteractive(targetEl) {
  if (!targetEl || typeof targetEl.closest !== 'function') return null;
  const el = targetEl.closest('yt-tab-shape, yt-chip-cloud-chip-renderer');
  if (!el) return null;

  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'YT-TAB-SHAPE' || (!tag && (el.data?.onTap || el._data?.onTap || el.data?.endpoint || el._data?.endpoint))) {
    if (el.getAttribute?.('aria-selected') === 'true') return null;
    let ep =
      el.data?.onTap?.innertubeCommand?.browseEndpoint ||
      el._data?.onTap?.innertubeCommand?.browseEndpoint ||
      el.data?.endpoint?.browseEndpoint ||
      el._data?.endpoint?.browseEndpoint;
    if (!ep) {
      const browseHost = el.closest?.('ytd-browse');
      const tabs =
        browseHost && !browseHost.hidden
          ? browseHost.data?.contents?.twoColumnBrowseResultsRenderer?.tabs
          : null;
      const tabTitle = el.getAttribute?.('tab-title');
      if (Array.isArray(tabs) && tabTitle) {
        for (let i = 0; i < tabs.length; i++) {
          const tr = tabs[i]?.tabRenderer;
          if (tr && tr.title === tabTitle && tr.selected !== true && tr.endpoint?.browseEndpoint) {
            ep = tr.endpoint.browseEndpoint;
            break;
          }
        }
      }
    }
    if (!isValidBrowseEndpoint(ep)) return null;
    if (ep.params !== undefined && ep.params !== null && typeof ep.params !== 'string') return null;
    return ep.params ? { browseId: ep.browseId, params: ep.params } : { browseId: ep.browseId };
  }

  if (el.getAttribute?.('aria-selected') === 'true' || el.hasAttribute?.('selected') || el.selected === true) {
    return null;
  }
  const ep =
    el.data?.navigationEndpoint?.browseEndpoint ||
    el.__data?.data?.navigationEndpoint?.browseEndpoint;
  if (!isValidBrowseEndpoint(ep)) return null;
  if (typeof ep.params !== 'string' || ep.params.length === 0) return null;
  return { browseId: ep.browseId, params: ep.params };
}

export function extractBrowseTargetFromAnchor(anchor, origin = 'https://www.youtube.com') {
  const url = parseOriginUrl(anchor?.href, origin);
  if (!url) return null;
  if (url.pathname === '/watch' || url.pathname.startsWith('/shorts/')) return null;

  const targetPath = normalizePathname(url.pathname);
  const targetSearch = url.search;
  const acceptEp = (ep, requireCanonicalMatch, navEp = null) => {
    if (!isValidBrowseEndpoint(ep)) return null;
    if (ep.params !== undefined && ep.params !== null && typeof ep.params !== 'string') return null;
    const metaUrl = navEp?.commandMetadata?.webCommandMetadata?.url;
    if (typeof metaUrl === 'string' && metaUrl && !urlMatchesTarget(metaUrl, targetPath, targetSearch, origin)) {
      return null;
    }
    if (typeof ep.canonicalBaseUrl === 'string' && ep.canonicalBaseUrl) {
      if (!urlMatchesTarget(ep.canonicalBaseUrl, targetPath, targetSearch, origin)) {
        return null;
      }
    } else if (requireCanonicalMatch) {
      return null;
    }
    return ep.params ? { browseId: ep.browseId, params: ep.params } : { browseId: ep.browseId };
  };

  const directNav = anchor.data?.navigationEndpoint;
  const polyNav = anchor.__data?.data?.navigationEndpoint;
  const wizNav = anchor._data;
  const direct =
    acceptEp(directNav?.browseEndpoint, false, directNav) ||
    acceptEp(polyNav?.browseEndpoint, false, polyNav) ||
    acceptEp(wizNav?.browseEndpoint, true, wizNav);
  if (direct) return direct;

  if (typeof anchor.closest === 'function') {
    const guideHost = anchor.closest('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer');
    const guideNav = guideHost?.data?.navigationEndpoint;
    const guideTarget = acceptEp(guideNav?.browseEndpoint, false, guideNav);
    if (guideTarget) return guideTarget;

    const chanHost = anchor.closest('ytd-video-owner-renderer, ytd-channel-name, ytd-channel-renderer');
    const chanNav = chanHost?.data?.navigationEndpoint;
    const chanTarget = acceptEp(chanNav?.browseEndpoint, true, chanNav);
    if (chanTarget) return chanTarget;
  }

  return extractBrowseTargetFromUrl(url);
}

export function extractCommentsContinuation(rawJsonText) {
  if (!rawJsonText || typeof rawJsonText !== 'string') return null;
  let idx = rawJsonText.indexOf('"comment-item-section"');
  if (idx === -1) idx = rawJsonText.indexOf('"comments-section"');
  if (idx === -1) return null;

  // Real YouTube JSON serializes continuationCommand.token BEFORE sectionIdentifier
  const beforeSlice = rawJsonText.slice(Math.max(0, idx - 2500), idx);
  COMMENT_CMD_G_RE.lastIndex = 0;
  let lastToken = null;
  let m;
  while ((m = COMMENT_CMD_G_RE.exec(beforeSlice)) !== null) {
    lastToken = m[1];
  }
  if (lastToken) return lastToken;

  const afterSlice = rawJsonText.slice(idx, idx + 2500);
  const afterCmd = afterSlice.match(COMMENT_CMD_RE);
  if (afterCmd) return afterCmd[1];
  const fallback = afterSlice.match(TOKEN_FALLBACK_RE);
  return fallback ? fallback[1] : null;
}

export function extractPrewarmImageUrls(rawJsonText, limit = 6) {
  if (!rawJsonText || typeof rawJsonText !== 'string' || limit <= 0) return [];
  const urls = [];
  const seen = new Set();

  const normalize = (raw) => {
    const clean = raw.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
    if (clean.includes('\\')) return null;
    return clean;
  };

  const avatarMatch = rawJsonText.match(AVATAR_RE);
  if (avatarMatch) {
    const clean = normalize(avatarMatch[0]);
    if (clean) {
      seen.add(clean);
      urls.push(clean);
    }
  }

  THUMB_RE.lastIndex = 0;
  let m;
  while (urls.length < limit && (m = THUMB_RE.exec(rawJsonText)) !== null) {
    const raw = m[0];
    if (raw.includes('storyboard') || raw.includes('hq720_custom')) continue;
    const clean = normalize(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    urls.push(clean);
  }

  return urls;
}

export function installWatchTurbo(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  // 1. Warp Hydration Boost (opt-in requestIdleCallback time-slicing + Watch comments job acceleration)
  let boostUntil = win.location?.pathname === '/watch' ? Date.now() + 2500 : 0;
  const IDLE_SYNTH_BASE = 2_000_000_000;
  let nextIdleId = IDLE_SYNTH_BASE;
  const idleQueue = [];
  let idleQueueHead = 0;
  const idleMap = new Map();
  let sliceScheduled = false;
  let idleWrapped = false;
  let flushTrigger = null;

  function activateBoost(ms = 2500) {
    const until = Date.now() + ms;
    if (until > boostUntil) boostUntil = until;
  }

  function flushIdleSlice() {
    sliceScheduled = false;
    const sliceStart = Date.now();
    while (idleQueueHead < idleQueue.length && Date.now() - sliceStart < 10) {
      const id = idleQueue[idleQueueHead++];
      const cb = idleMap.get(id);
      if (!cb) continue;
      idleMap.delete(id);
      try {
        cb({
          didTimeout: false,
          timeRemaining: () => Math.max(0, 10 - (Date.now() - sliceStart)),
        });
      } catch (err) {
        if (typeof win.reportError === 'function') win.reportError(err);
        else win.console?.error?.('[YT-HyperOpt idle]', err);
      }
    }
    if (idleQueueHead < idleQueue.length) {
      sliceScheduled = true;
      flushTrigger();
    } else {
      idleQueue.length = 0;
      idleQueueHead = 0;
    }
  }

  function ensureIdleWrapper() {
    if (idleWrapped || !config.boostIdleCallbacks || typeof natives.requestIdleCallback !== 'function') {
      return;
    }
    idleWrapped = true;

    if (typeof win.MessageChannel === 'function') {
      const ch = new win.MessageChannel();
      ch.port1.onmessage = flushIdleSlice;
      flushTrigger = () => ch.port2.postMessage(null);
    } else {
      flushTrigger = () => natives.setTimeout.call(win, flushIdleSlice, 0);
    }

    win.requestIdleCallback = function hyperRequestIdleCallback(cb, opts) {
      if (
        config.enabled &&
        config.boostIdleCallbacks &&
        config.warpHydrationBoost &&
        typeof cb === 'function' &&
        Date.now() < boostUntil
      ) {
        const id = nextIdleId++;
        idleMap.set(id, cb);
        idleQueue.push(id);
        stats.idleBoosted += 1;
        if (!sliceScheduled) {
          sliceScheduled = true;
          flushTrigger();
        }
        return id;
      }
      return natives.requestIdleCallback.call(win, cb, opts);
    };

    win.cancelIdleCallback = function hyperCancelIdleCallback(id) {
      if (typeof id === 'number' && id >= IDLE_SYNTH_BASE) {
        idleMap.delete(id);
        return;
      }
      if (typeof natives.cancelIdleCallback === 'function') {
        return natives.cancelIdleCallback.call(win, id);
      }
    };
  }

  ensureIdleWrapper();

  function tryWrapYtScheduler() {
    const inst = win.yt?.scheduler?.instance;
    if (!inst || inst.__ytHyperOptWrapped) return;
    try {
      Object.defineProperty(inst, '__ytHyperOptWrapped', { value: true, configurable: true });
    } catch {
      return;
    }

    // NOTE: setPriorityThreshold is intentionally left native — YouTube's player calls
    // setPriorityThreshold(4) during video startup to keep secondary UI off the main thread.
    if (typeof inst.addJob === 'function') {
      const origAddJob = inst.addJob;
      inst.addJob = function hyperAddJob(fn, priority, delayMs) {
        // Accelerate only YouTube's 1000ms QUZ comments job on /watch; leave priority 0 DEFERRED_DETACH in idle
        if (
          config.enabled &&
          config.warpHydrationBoost &&
          priority === 0 &&
          delayMs === 1000 &&
          Date.now() < boostUntil &&
          win.location?.pathname === '/watch'
        ) {
          stats.schedulerJobsPromoted += 1;
          return origAddJob.call(this, fn, 3, 30);
        }
        return origAddJob.apply(this, arguments);
      };
    }
  }

  let activeNavWatch = null;
  let activeNavBrowse = null;
  let activeNavShorts = null;
  let pendingNav = null;
  let lastFastClick = null;
  let hoverTimer = null;
  let hoverSecondaryTimer = null;
  let lastHoverHref = null;
  let lastPointerX = NaN;
  let lastPointerY = NaN;
  let stationaryGuardUntil = 0;

  function clearHoverTimers() {
    if (hoverTimer !== null) {
      natives.clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    if (hoverSecondaryTimer !== null) {
      natives.clearTimeout(hoverSecondaryTimer);
      hoverSecondaryTimer = null;
    }
  }

  function armStationaryHoverGuard() {
    clearHoverTimers();
    lastHoverHref = null;
    stationaryGuardUntil = Date.now() + STATIONARY_HOVER_GUARD_MS;
  }

  function hasPointerMoved(x, y) {
    return (
      Number.isFinite(lastPointerX) &&
      Number.isFinite(lastPointerY) &&
      (Math.abs(x - lastPointerX) >= 1 || Math.abs(y - lastPointerY) >= 1)
    );
  }

  function hasFinitePointerCoords(ev) {
    return Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY);
  }

  function getLocationKey() {
    return `${win.location?.href || ''}\0${win.location?.search || ''}`;
  }

  function extractNavVideoId(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const origin = win.location?.origin;
    if (origin && rawUrl.charCodeAt(0) !== 47) {
      if (!rawUrl.startsWith(origin)) {
        const u = parseOriginUrl(rawUrl, origin);
        if (!u) return null;
      }
    }
    return extractCurrentVideoId(rawUrl, origin || 'https://www.youtube.com');
  }

  function setPendingNav(url, videoId = null, ttlMs = 10_000, hasLcOverride = null) {
    const cleanUrl = typeof url === 'string' && url.length > 0 ? url : null;
    pendingNav = {
      url: cleanUrl,
      videoId:
        typeof videoId === 'string' && videoId
          ? videoId
          : cleanUrl
            ? extractNavVideoId(cleanUrl)
            : null,
      hasLc:
        typeof hasLcOverride === 'boolean'
          ? hasLcOverride
          : cleanUrl
            ? hasLinkedCommentParam(cleanUrl)
            : false,
      fromKey: getLocationKey(),
      expiresAt: Date.now() + ttlMs,
    };
  }

  function getActivePendingNav(now = Date.now()) {
    if (!pendingNav) return null;
    if (pendingNav.expiresAt <= now || getLocationKey() !== pendingNav.fromKey) {
      pendingNav = null;
      return null;
    }
    return pendingNav;
  }

  function isSameOriginWatchUrl(rawHref) {
    if (!rawHref || typeof rawHref !== 'string' || !rawHref.includes('/watch')) return false;
    const origin = win.location?.origin || 'https://www.youtube.com';
    try {
      const url = new URL(rawHref, origin);
      return (!win.location?.origin || url.origin === win.location.origin) && url.pathname === '/watch';
    } catch {
      return false;
    }
  }

  function clearActiveNav(clearPending = false) {
    activeNavWatch = null;
    activeNavBrowse = null;
    activeNavShorts = null;
    if (clearPending) pendingNav = null;
  }

  function recordNavTargetFromEndpoint(endpoint, destUrl) {
    const prevNav = getActivePendingNav();
    clearActiveNav();

    const ep = endpoint && typeof endpoint === 'object' ? endpoint : null;
    const metaUrl = typeof ep?.commandMetadata?.webCommandMetadata?.url === 'string'
      ? ep.commandMetadata.webCommandMetadata.url
      : '';
    const navUrl = (typeof destUrl === 'string' && destUrl) || metaUrl || '';
    const weVid = ep?.watchEndpoint?.videoId || (navUrl ? extractNavVideoId(navUrl) : null) || null;
    const navHasLc =
      hasLinkedCommentParam(destUrl) ||
      hasLinkedCommentParam(metaUrl) ||
      Boolean(!navUrl && prevNav && weVid && prevNav.videoId === weVid && prevNav.hasLc);
    if (navUrl) {
      setPendingNav(navUrl, weVid, 15_000, navHasLc);
    } else if (prevNav && weVid && prevNav.videoId === weVid) {
      setPendingNav(prevNav.url, weVid, 15_000, prevNav.hasLc);
    } else {
      pendingNav = null;
    }

    if (navHasLc) {
      return;
    }

    if (ep?.watchEndpoint?.videoId) {
      const we = ep.watchEndpoint;
      activeNavWatch = {
        target: {
          videoId: we.videoId,
          playlistId: we.playlistId || null,
          playlistIndex: typeof we.index === 'number' ? we.index : null,
          startTimeSecs: typeof we.startTimeSeconds === 'number' && we.startTimeSeconds > 0 ? we.startTimeSeconds : null,
        },
        ts: Date.now(),
      };
      return;
    }
    const watchTarget = extractWatchTarget(navUrl, win.location?.origin);
    if (watchTarget) {
      activeNavWatch = { target: watchTarget, ts: Date.now() };
      return;
    }
    if (ep?.reelWatchEndpoint?.videoId) {
      activeNavShorts = { videoId: ep.reelWatchEndpoint.videoId, ts: Date.now() };
      return;
    }
    const shortsId = extractShortsId(destUrl, win.location?.origin);
    if (shortsId) {
      activeNavShorts = { videoId: shortsId, ts: Date.now() };
      return;
    }
    if (ep?.browseEndpoint?.browseId) {
      if (LOCAL_ONLY_BROWSE_IDS.has(ep.browseEndpoint.browseId)) {
        return;
      }
      const key = getBrowseCacheKey(ep.browseEndpoint.browseId, ep.browseEndpoint.params);
      if (!key) return;
      activeNavBrowse = { key, ts: Date.now() };
      return;
    }
    const browseTarget = extractBrowseTarget(destUrl, win.location?.origin);
    if (browseTarget && !LOCAL_ONLY_BROWSE_IDS.has(browseTarget.browseId)) {
      activeNavBrowse = { key: browseTarget.browseId, ts: Date.now() };
    }
  }

  tryWrapYtScheduler();
  win.addEventListener?.('script-load-dpj', tryWrapYtScheduler);
  if (typeof ctx.onDomReady === 'function') {
    ctx.onDomReady(tryWrapYtScheduler);
  } else {
    doc?.addEventListener?.('DOMContentLoaded', tryWrapYtScheduler);
  }
  onSharedEvent(win, 'load', tryWrapYtScheduler, { passive: true });
  let coldWatchVid =
    win.location?.pathname === '/watch' ? extractCurrentVideoId(win.location?.href) : null;
  let lastWatchCommentsVid = null;
  let pendingWatchComments = null;
  let scheduledWatchCommentsKey = null;
  const currentWatchCommentTokens = new Set();

  function trackWatchCommentToken(token) {
    if (!token) return;
    if (currentWatchCommentTokens.size >= 16) currentWatchCommentTokens.clear();
    currentWatchCommentTokens.add(token);
  }

  function resetWatchCommentsState() {
    coldWatchVid = null;
    lastWatchCommentsVid = null;
    pendingWatchComments = null;
    scheduledWatchCommentsKey = null;
    currentWatchCommentTokens.clear();
  }

  onSharedEvent(win, 'yt-navigate-start', (ev) => {
    resetWatchCommentsState();
    const destUrl = ev?.detail?.url || '';
    recordNavTargetFromEndpoint(ev?.detail?.endpoint, destUrl);
    if (destUrl.includes('/watch') || win.location?.pathname === '/watch') {
      activateBoost(2500);
      invalidateHistoryFeedCache();
    }
    tryWrapYtScheduler();
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', (ev) => {
    pendingNav = null;
    armStationaryHoverGuard();
    if (win.location?.pathname === '/watch') {
      activateBoost(2500);
      invalidateHistoryFeedCache();
      const navResp = ev?.detail?.response;
      const watchResp = navResp?.response || (navResp?.contents ? navResp : null);
      if (watchResp) {
        handleWatchPageData(
          watchResp,
          navResp?.url || null,
          ev?.detail?.endpoint?.watchEndpoint?.videoId || navResp?.endpoint?.watchEndpoint?.videoId || null
        );
      }
    }
    pruneExpiredCaches(false);
    tryWrapYtScheduler();
  }, { passive: true });
  onSharedEvent(win, 'popstate', () => {
    resetWatchCommentsState();
    clearActiveNav(true);
    popstateCacheUntil = Date.now() + 2500;
  }, { passive: true });

  // 2. Passive Auth & Context Capture
  const captured = {
    apiUrl: null,
    getWatchUrl: null,
    browseUrl: null,
    searchUrl: null,
    reelItemWatchUrl: null,
    headers: null,
    context: null,
    hasAuth: false,
  };

  let sharedDecoder = null;
  function getTextDecoder() {
    if (sharedDecoder) return sharedDecoder;
    const TD = win.TextDecoder || globalThis.TextDecoder;
    if (typeof TD !== 'function') return null;
    try {
      sharedDecoder = new TD();
    } catch {
      return null;
    }
    return sharedDecoder;
  }

  let sharedEncoder = null;
  function getTextEncoder() {
    if (sharedEncoder) return sharedEncoder;
    const TE = win.TextEncoder || globalThis.TextEncoder;
    if (typeof TE !== 'function') return null;
    try {
      sharedEncoder = new TE();
    } catch {
      return null;
    }
    return sharedEncoder;
  }

  function isMobileYouTube() {
    const clientName = getYtcfgValue(win, 'INNERTUBE_CLIENT_NAME');
    if (clientName === 'MWEB') return true;
    if (clientName === 'WEB') return false;
    const hostOrOrigin = String(win.location?.hostname || win.location?.origin || '');
    return hostOrOrigin.startsWith('m.') || hostOrOrigin.includes('://m.');
  }

  let lastHeaderCaptureAt = 0;

  function captureHeaders(source) {
    if (!source) return;
    const delegatedIdRaw = getYtcfgValue(win, 'DELEGATED_SESSION_ID');
    const needsPageId = Boolean(
      delegatedIdRaw !== undefined && delegatedIdRaw !== null && String(delegatedIdRaw).trim()
    );
    const hasCompleteAuth = Boolean(
      captured.hasAuth &&
      captured.headers &&
      captured.headers['x-goog-authuser'] &&
      (!needsPageId || captured.headers['x-goog-pageid'])
    );
    if (hasCompleteAuth && Date.now() - lastHeaderCaptureAt < 120_000) return;
    const out = captured.headers || {};
    let gotFirstAuth = false;
    const acceptHeader = (k, v) => {
      if (v === undefined || v === null) return;
      const lower = String(k).toLowerCase();
      if (!SAFE_HEADERS.has(lower)) return;
      const val = String(v).trim();
      if (!val) return;
      out[lower] = val;
      if (lower === 'authorization') {
        if (!captured.hasAuth) gotFirstAuth = true;
        captured.hasAuth = true;
        lastHeaderCaptureAt = Date.now();
      }
    };

    if (Array.isArray(source)) {
      for (let i = 0; i < source.length; i++) {
        const entry = source[i];
        if (Array.isArray(entry) && entry.length >= 2) acceptHeader(entry[0], entry[1]);
      }
    } else if (typeof source.next === 'function') {
      // Never drain single-use HeadersInit iterators via ES2025 Iterator.prototype.forEach before nativeFetch
      return;
    } else if (typeof source.forEach === 'function') {
      source.forEach((v, k) => acceptHeader(k, v));
    } else if (typeof source === 'object') {
      for (const [k, v] of Object.entries(source)) {
        acceptHeader(k, v);
      }
    }
    if (Object.keys(out).length > 0) {
      captured.headers = out;
    }
    if (gotFirstAuth && pendingWatchComments && !pendingWatchComments.awaitingPlay) {
      flushPendingWatchComments();
    }
  }

  function getContext() {
    return captured.context || getYtcfgValue(win, 'INNERTUBE_CONTEXT') || null;
  }

  function isLoggedIn() {
    return Boolean(getYtcfgValue(win, 'LOGGED_IN'));
  }

  function getApiUrl(endpoint, capturedUrl) {
    if (capturedUrl) return capturedUrl;
    const key = getYtcfgValue(win, 'INNERTUBE_API_KEY');
    return key
      ? `/youtubei/v1/${endpoint}?key=${encodeURIComponent(key)}&prettyPrint=false`
      : `/youtubei/v1/${endpoint}?prettyPrint=false`;
  }

  function buildAuthHeaders() {
    const out = { ...(captured.headers || {}), 'content-type': 'application/json' };
    if (!out['x-youtube-client-name']) {
      const cn = getYtcfgValue(win, 'INNERTUBE_CONTEXT_CLIENT_NAME');
      if (cn !== undefined && cn !== null) out['x-youtube-client-name'] = String(cn);
    }
    if (!out['x-youtube-client-version']) {
      const cv = getYtcfgValue(win, 'INNERTUBE_CONTEXT_CLIENT_VERSION');
      if (cv) out['x-youtube-client-version'] = String(cv);
    }
    if (!out['x-goog-visitor-id']) {
      const vid = getYtcfgValue(win, 'VISITOR_DATA');
      if (vid) out['x-goog-visitor-id'] = String(vid);
    }
    if (!out['x-youtube-bootstrap-logged-in']) {
      const li = getYtcfgValue(win, 'LOGGED_IN');
      if (li !== undefined) out['x-youtube-bootstrap-logged-in'] = String(Boolean(li));
    }
    if (isLoggedIn()) {
      if (!out['x-goog-authuser']) {
        const si = getYtcfgValue(win, 'SESSION_INDEX');
        const siStr = si !== undefined && si !== null ? String(si).trim() : '';
        if (siStr) out['x-goog-authuser'] = siStr;
      }
      if (!out['x-goog-pageid']) {
        const pid = getYtcfgValue(win, 'DELEGATED_SESSION_ID');
        const pidStr = pid !== undefined && pid !== null ? String(pid).trim() : '';
        if (pidStr) out['x-goog-pageid'] = pidStr;
      }
    }
    return out;
  }

  let seekYieldUntil = 0;

  function triggerSeekBoost(ms = 1500) {
    seekYieldUntil = Math.max(seekYieldUntil, Date.now() + ms);
    activateBoost(ms);
  }

  function canPrefetch() {
    if (Date.now() < seekYieldUntil) return false;
    if (!getContext()) return false;
    if (isLoggedIn() && !captured.hasAuth) return false;
    return true;
  }

  // 3. Bounded Caches & Speculative Prefetch Engine
  const nextCache = new Map();
  const nextInFlight = new Map();
  const getWatchCache = new Map();
  const getWatchInFlight = new Map();
  const shortsCache = new Map();
  const shortsInFlight = new Map();
  const browseCache = new Map();
  const browseInFlight = new Map();
  const contCache = new Map();
  const contInFlight = new Map();
  const historyCache = new Map();
  const historyRevalidating = new Set();
  const searchPrefetchCache = new Map();
  const searchInFlight = new Map();
  const prewarmedUrls = new Set();
  let activePrefetches = 0;
  let watchCacheGen = 0;
  let browseCacheGen = 0;
  let commentsCacheGen = 0;
  let popstateCacheUntil = 0;
  let lastHistoryAuthKey = '';

  function getAuthKey() {
    const loggedIn = getYtcfgValue(win, 'LOGGED_IN') ?? '';
    const sessionIdx = getYtcfgValue(win, 'SESSION_INDEX') ?? '';
    const delegatedId = getYtcfgValue(win, 'DELEGATED_SESSION_ID') ?? '';
    const authUser = captured.headers?.['x-goog-authuser'] ?? '';
    const pageId = captured.headers?.['x-goog-pageid'] ?? '';
    const key = `${loggedIn}:${sessionIdx}:${delegatedId}:${authUser}:${pageId}`;
    if (lastHistoryAuthKey && lastHistoryAuthKey !== key) {
      historyCache.clear();
      searchPrefetchCache.clear();
    }
    lastHistoryAuthKey = key;
    return key;
  }

  function isHistoryMutationEndpoint(ep) {
    const c0 = ep.charCodeAt(0);
    return (
      (c0 === 115 && ep.startsWith('subscription/')) ||
      (c0 === 112 && ep.startsWith('playlist/')) ||
      (c0 === 98 && (ep === 'browse/edit_playlist' || ep.startsWith('browse/edit_'))) ||
      (c0 === 99 && ep.startsWith('comment/')) ||
      (c0 === 108 && ep.startsWith('like/')) ||
      (c0 === 100 && ep.startsWith('dislike/')) ||
      (c0 === 97 && ep === 'account/set_setting')
    );
  }

  function invalidateHistoryFeedCache() {
    for (const k of historyCache.keys()) {
      if (k.startsWith('browse:FEhistory')) {
        historyCache.delete(k);
      }
    }
  }

  function getFreshCache(map, key, now = Date.now()) {
    const rec = map.get(key);
    if (!rec) return null;
    if (rec.expiresAt > now) return rec;
    map.delete(key);
    return null;
  }

  function wakeStreamPull(st) {
    if (st && st.pullResolve) {
      const fn = st.pullResolve;
      st.pullResolve = null;
      fn();
    }
  }

  function cancelStreamState(st) {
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

  function cancelUnclaimedGetWatchStreams() {
    for (const [k, entry] of getWatchInFlight.entries()) {
      if (!entry || entry.claimed) continue;
      if (entry.streamState) {
        cancelStreamState(entry.streamState);
      }
      getWatchInFlight.delete(k);
    }
  }

  function pruneExpiredCaches(clearAll = false) {
    const caches = [
      nextCache,
      getWatchCache,
      shortsCache,
      browseCache,
      contCache,
      historyCache,
      searchPrefetchCache,
    ];
    if (clearAll) {
      watchCacheGen += 1;
      browseCacheGen += 1;
      commentsCacheGen += 1;
      cancelUnclaimedGetWatchStreams();
      for (let i = 0; i < caches.length; i++) caches[i].clear();
      prewarmedUrls.clear();
      prewarmRefs.length = 0;
      prewarmRefIdx = 0;
      return;
    }
    const now = Date.now();
    for (let i = 0; i < caches.length; i++) {
      const m = caches[i];
      for (const [k, rec] of m.entries()) {
        if (!rec || rec.expiresAt <= now) m.delete(k);
      }
    }
    if (prewarmedUrls.size > 32) prewarmedUrls.clear();
  }

  function findFreshKey(map, exactKey, fallbackKey, now = Date.now()) {
    if (getFreshCache(map, exactKey, now)) return exactKey;
    if (fallbackKey && getFreshCache(map, fallbackKey, now)) return fallbackKey;
    return null;
  }

  function findPresentKey(map, exactKey, fallbackKey) {
    if (map.has(exactKey)) return exactKey;
    if (fallbackKey && map.has(fallbackKey)) return fallbackKey;
    return null;
  }

  function cancelReader(reader) {
    reader.cancel().catch(() => {});
  }

  function makeGetWatchRecord(bytes, statusText, contentType, commentsToken, googlevideoOrigins) {
    return {
      bytes,
      status: 200,
      statusText,
      contentType,
      expiresAt: Date.now() + 30_000,
      commentsToken,
      googlevideoOrigin: googlevideoOrigins[0] || null,
      googlevideoOrigins,
    };
  }

  function canStartPrefetch(maxActive = 2) {
    if (!nativeFetch || !canPrefetch()) return false;
    if (activePrefetches >= maxActive) return false;
    if (win.navigator?.connection?.saveData) return false;
    return true;
  }

  function makeTextRecord(res, bodyText, ttlMs, extra = null) {
    const rec = {
      bodyText,
      status: res.status,
      statusText: res.statusText || 'OK',
      contentType: res.headers?.get?.('Content-Type') || 'application/json',
      expiresAt: Date.now() + ttlMs,
    };
    return extra ? Object.assign(rec, extra) : rec;
  }

  function parseInitJsonBody(init) {
    if (!init || typeof init.body !== 'string') return null;
    try {
      return JSON.parse(init.body);
    } catch {
      return null;
    }
  }

  function getNextCacheKey(videoId, playlistId, playlistIndex) {
    return `next:${videoId}:${playlistId || ''}:${playlistIndex ?? ''}`;
  }

  function getWatchCacheKey(videoId, playlistId, playlistIndex, startTimeSecs) {
    return `gw:${videoId}:${playlistId || ''}:${playlistIndex ?? ''}:${startTimeSecs ?? ''}`;
  }

  // When YouTube streams /get_watch, it never calls /next on click, so prefetching /next is pure waste.
  function isStreamingWatchEnabled() {
    const flags = getYtcfgValue(win, 'EXPERIMENT_FLAGS');
    return Boolean(flags && (flags.web_streaming_watch || flags.mweb_streaming_watch));
  }

  const prewarmRefs = [];
  let prewarmRefIdx = 0;

  function prewarmImages(bodyText) {
    if (!config.enabled || !config.warpImagePrewarm || typeof win.Image !== 'function') return;
    const urls = extractPrewarmImageUrls(bodyText, 6);
    if (prewarmedUrls.size > 64) prewarmedUrls.clear();
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i];
      if (prewarmedUrls.has(u)) continue;
      prewarmedUrls.add(u);
      const im = new win.Image();
      im.decoding = 'async';
      im.src = u;
      prewarmRefs[prewarmRefIdx] = im;
      prewarmRefIdx = (prewarmRefIdx + 1) % 12;
      stats.imagesPrewarmed += 1;
    }
  }

  const nativeFetch = natives.fetch || (typeof win.fetch === 'function' ? win.fetch.bind(win) : null);

  function prefetchComments(token, opts = null) {
    if (!config.enabled || !config.warpCommentsPrefetch || !token) return false;
    if (getFreshCache(contCache, token) || contInFlight.has(token)) {
      trackWatchCommentToken(token);
      return true;
    }
    if (!canStartPrefetch(2)) return false;

    trackWatchCommentToken(token);
    const startGen = commentsCacheGen;
    const context = getContext();
    const apiUrl = getApiUrl('next', captured.apiUrl);
    activePrefetches += 1;

    const fetchOpts = {
      method: 'POST',
      credentials: 'include',
      headers: buildAuthHeaders(),
      body: JSON.stringify({ context, continuation: token }),
    };
    if (opts && opts.priority) {
      fetchOpts.priority = opts.priority;
    }

    const p = nativeFetch(apiUrl, fetchOpts)
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const bodyText = await res.text();
        if (!config.enabled || !config.warpCommentsPrefetch || commentsCacheGen !== startGen) {
          return null;
        }
        const rec = makeTextRecord(res, bodyText, 90_000);
        setBounded(contCache, token, rec, 4);
        stats.commentsPrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        activePrefetches = Math.max(0, activePrefetches - 1);
        if (contInFlight.get(token) === p) contInFlight.delete(token);
      });

    contInFlight.set(token, p);
    return true;
  }

  function hasLinkedCommentParam(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    if (!rawUrl.includes('lc') && !rawUrl.includes('%6c') && !rawUrl.includes('%6C')) return false;
    try {
      return new URL(rawUrl, win.location?.origin || 'https://www.youtube.com').searchParams.has('lc');
    } catch {
      return /(?:[?&]|^)lc(?:=|&|$)/i.test(rawUrl);
    }
  }

  function isCurrentLocationLinkedComment() {
    const href = win.location?.href;
    if (typeof href === 'string' && href) {
      if (hasLinkedCommentParam(href)) return true;
      const search = win.location?.search;
      if (typeof search === 'string' && hasLinkedCommentParam(search)) {
        try {
          const hrefSearch = new URL(href, win.location?.origin || 'https://www.youtube.com').search;
          if (!hrefSearch) return true;
        } catch {
          // Ignore malformed href
        }
      }
      return false;
    }
    return hasLinkedCommentParam(win.location?.search);
  }

  function isLinkedCommentForTarget(targetVideoId = null) {
    const nav = getActivePendingNav();
    if (nav && nav.url) {
      if (!targetVideoId || !nav.videoId || nav.videoId === targetVideoId) {
        return nav.hasLc;
      }
    }
    return isCurrentLocationLinkedComment();
  }

  function canPrefetchCommentsForNav(targetVideoId = null) {
    if (!config.enabled || !config.warpCommentsPrefetch) return false;
    const nav = getActivePendingNav();
    if (nav && nav.videoId && targetVideoId && nav.videoId !== targetVideoId) {
      return false;
    }
    return !isLinkedCommentForTarget(targetVideoId);
  }

  function toUint8Array(value) {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return new Uint8Array(value);
  }

  function isCommentTokenKnown(token) {
    return Boolean(
      currentWatchCommentTokens.has(token) || getFreshCache(contCache, token) || contInFlight.has(token)
    );
  }

  function runDeferredCommentsPrefetch(vid, token, priority = null) {
    if (!config.enabled || !config.warpCommentsPrefetch || !vid || !token) return;
    if (isCurrentLocationLinkedComment()) return;
    if (vid === lastWatchCommentsVid) return;
    if (isCommentTokenKnown(token)) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
      return;
    }
    if (!canPrefetch()) {
      pendingWatchComments = { vid, token, awaitingPlay: false, priority };
      return;
    }
    const schedKey = `${vid}:${token}`;
    if (scheduledWatchCommentsKey === schedKey) return;
    pendingWatchComments = null;
    scheduledWatchCommentsKey = schedKey;
    const fire = () => {
      if (scheduledWatchCommentsKey === schedKey) scheduledWatchCommentsKey = null;
      if (!config.enabled || !config.warpCommentsPrefetch) return;
      if (win.location?.pathname !== '/watch' || isCurrentLocationLinkedComment()) return;
      if (extractCurrentVideoId(win.location?.href) !== vid) return;
      if (currentWatchCommentTokens.has(token)) {
        lastWatchCommentsVid = vid;
        return;
      }
      if (prefetchComments(token, priority ? { priority } : null)) {
        lastWatchCommentsVid = vid;
      } else if (!win.navigator?.connection?.saveData) {
        pendingWatchComments = { vid, token, awaitingPlay: false, priority };
      }
    };
    if (typeof natives.requestIdleCallback === 'function') {
      natives.requestIdleCallback(fire, { timeout: 1000 });
    } else {
      natives.setTimeout.call(win, fire, 200);
    }
  }

  function handleInitialCommentsToken(token) {
    if (!config.enabled || !config.warpCommentsPrefetch || !token) return;
    if (win.location?.pathname !== '/watch' || isCurrentLocationLinkedComment()) return;
    const vid = extractCurrentVideoId(win.location?.href);
    if (!vid || vid === lastWatchCommentsVid) return;
    if (isCommentTokenKnown(token)) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
      return;
    }
    if (!canPrefetch()) {
      pendingWatchComments = { vid, token, awaitingPlay: false, priority: 'low' };
      return;
    }
    if (prefetchComments(token, { priority: 'low' })) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
    } else if (!win.navigator?.connection?.saveData) {
      pendingWatchComments = { vid, token, awaitingPlay: false, priority: 'low' };
    }
  }

  ctx.onInitialCommentsToken = handleInitialCommentsToken;

  function flushPendingWatchComments() {
    if (!pendingWatchComments) return;
    const { vid, token, priority } = pendingWatchComments;
    if (
      !config.enabled ||
      !config.warpCommentsPrefetch ||
      win.location?.pathname !== '/watch' ||
      isCurrentLocationLinkedComment() ||
      extractCurrentVideoId(win.location?.href) !== vid
    ) {
      pendingWatchComments = null;
      return;
    }
    if (priority === 'low') {
      handleInitialCommentsToken(token);
      return;
    }
    runDeferredCommentsPrefetch(vid, token, priority);
  }

  function tryPrefetchWatchCommentsFromData(dataObj) {
    if (!config.enabled || !config.warpCommentsPrefetch || !dataObj || typeof dataObj !== 'object') return;
    if (win.location?.pathname !== '/watch' || isCurrentLocationLinkedComment()) return;
    const vid = extractCurrentVideoId(win.location?.href);
    if (!vid || vid === lastWatchCommentsVid) return;
    const token = extractCommentsTokenFromData(dataObj);
    if (token) {
      runDeferredCommentsPrefetch(vid, token);
    }
  }

  function handleWatchPageData(resp, pageUrl = null, endpointVid = null) {
    if (!config.enabled || !config.warpCommentsPrefetch || !resp || typeof resp !== 'object') return;
    const hasPageUrl = typeof pageUrl === 'string' && pageUrl.length > 0;
    if (hasPageUrl) {
      try {
        if (new URL(pageUrl, win.location?.origin || 'https://www.youtube.com').pathname !== '/watch') {
          return;
        }
      } catch {
        if (!pageUrl.startsWith('/watch')) return;
      }
    } else if (win.location?.pathname !== '/watch') {
      return;
    }
    const effectiveUrl = hasPageUrl ? pageUrl : win.location?.href;
    const curLocVid = extractCurrentVideoId(win.location?.href);
    const vid =
      (typeof endpointVid === 'string' && endpointVid) ||
      extractNavVideoId(effectiveUrl) ||
      curLocVid;
    if (hasLinkedCommentParam(effectiveUrl)) return;
    const activeNav = getActivePendingNav();
    if (activeNav && activeNav.url && (!vid || !activeNav.videoId || activeNav.videoId === vid)) {
      if (activeNav.hasLc) return;
    } else if ((!hasPageUrl || (vid && vid === curLocVid)) && isCurrentLocationLinkedComment()) {
      return;
    }
    if (!vid || vid === lastWatchCommentsVid) return;
    if (pendingWatchComments && pendingWatchComments.vid === vid) return;
    const token = extractCommentsTokenFromData(resp);
    if (!token) return;
    if (isCommentTokenKnown(token)) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
      return;
    }
    const video = doc.querySelector?.('#movie_player video');
    if (video && video.readyState >= 2 && !video.paused && (!curLocVid || curLocVid === vid)) {
      runDeferredCommentsPrefetch(vid, token);
    } else {
      pendingWatchComments = { vid, token, awaitingPlay: true };
    }
  }

  function emitGooglevideoOrigins(origins) {
    if (!origins || !ctx.onPreconnectOrigin) return;
    for (const origin of origins) {
      if (origin) ctx.onPreconnectOrigin(origin);
    }
  }

  function createGetWatchScanner(
    onOrigin,
    onComments,
    wantComments = true,
    maxScanBytes = MAX_GET_WATCH_SCAN_BYTES
  ) {
    const TD = win.TextDecoder || globalThis.TextDecoder;
    let decoder = null;
    if (typeof TD === 'function') {
      try {
        decoder = new TD();
      } catch {
        decoder = null;
      }
    }
    const shouldScanComments =
      typeof wantComments === 'function' ? wantComments : () => Boolean(wantComments);
    const gvOrigins = new Set();
    let commentsToken = null;
    let gvTail = '';
    let comTail = '';
    let totalBytes = 0;

    const originsComplete = () => !onOrigin || gvOrigins.size >= 2 || (gvOrigins.size >= 1 && totalBytes > 262_144);
    const allComplete = () =>
      !decoder ||
      totalBytes >= maxScanBytes ||
      ((!shouldScanComments() || commentsToken !== null) && originsComplete());

    const inspectText = (text) => {
      if (!text) return;
      if (!originsComplete()) {
        const gvBuf = gvTail + text;
        const found = extractGooglevideoOrigins(gvBuf, 2);
        for (let i = 0; i < found.length && gvOrigins.size < 2; i++) {
          if (!gvOrigins.has(found[i])) {
            gvOrigins.add(found[i]);
            onOrigin?.(found[i]);
          }
        }
        gvTail = !originsComplete() ? gvBuf.slice(-96) : '';
      } else if (gvTail) {
        gvTail = '';
      }
      if (commentsToken === null && shouldScanComments()) {
        const comBuf = comTail + text;
        const tok = extractCommentsContinuation(comBuf);
        if (tok) {
          commentsToken = tok;
          comTail = '';
          onComments?.(tok);
        } else {
          comTail = comBuf.slice(-3000);
        }
      } else if (comTail) {
        comTail = '';
      }
    };

    return {
      gvOrigins,
      getCommentsToken: () => commentsToken,
      isDone: allComplete,
      feed(chunk) {
        if (!chunk || !chunk.byteLength) return;
        if (allComplete()) return;
        const u8 = toUint8Array(chunk);
        const remaining = maxScanBytes - totalBytes;
        const slice = u8.byteLength > remaining ? u8.subarray(0, remaining) : u8;
        totalBytes += slice.byteLength;
        try {
          inspectText(decoder.decode(slice, { stream: true }));
        } catch {
          decoder = null;
        }
        if (totalBytes >= maxScanBytes) {
          gvTail = '';
          comTail = '';
          decoder = null;
        }
      },
      finish() {
        if (
          decoder &&
          totalBytes < maxScanBytes &&
          ((shouldScanComments() && commentsToken === null) || !originsComplete())
        ) {
          try {
            inspectText(decoder.decode());
          } catch {
            // Ignore malformed trailing UTF-8
          }
        }
        gvTail = '';
        comTail = '';
      },
    };
  }

  function tapGetWatchClone(res, targetVideoId = null) {
    if (!res || typeof res.clone !== 'function') return;
    const startWatchGen = watchCacheGen;
    const startComGen = commentsCacheGen;
    const canComment = () =>
      commentsCacheGen === startComGen && canPrefetchCommentsForNav(targetVideoId);
    const wantComments = canComment();
    if (!ctx.onPreconnectOrigin && !wantComments) return;
    if (
      res.body &&
      typeof res.body.getReader === 'function' &&
      typeof (win.TextDecoder || globalThis.TextDecoder) !== 'function'
    ) {
      return;
    }
    let cloned;
    try {
      cloned = res.clone();
    } catch {
      return;
    }
    if (cloned?.body && typeof cloned.body.getReader === 'function') {
      const reader = cloned.body.getReader();
      const scanner = createGetWatchScanner(
        ctx.onPreconnectOrigin
          ? (origin) => {
              if (config.enabled && watchCacheGen === startWatchGen) ctx.onPreconnectOrigin?.(origin);
            }
          : null,
        (token) => {
          if (canComment()) {
            prefetchComments(token, { priority: 'low' });
          }
        },
        wantComments ? canComment : false
      );
      if (scanner.isDone()) {
        cancelReader(reader);
        return;
      }
      (async () => {
        try {
          while (true) {
            if (!config.enabled || watchCacheGen !== startWatchGen || scanner.isDone()) {
              cancelReader(reader);
              return;
            }
            const { value, done } = await reader.read();
            if (done) break;
            if (!config.enabled || watchCacheGen !== startWatchGen || scanner.isDone()) {
              cancelReader(reader);
              return;
            }
            if (value) scanner.feed(value);
            if (scanner.isDone()) {
              cancelReader(reader);
              return;
            }
          }
          if (config.enabled && watchCacheGen === startWatchGen) {
            scanner.finish();
          }
        } catch {
          // Ignore clone read failures
        }
      })();
      return;
    }
    cloned
      .text()
      .then((text) => {
        if (!config.enabled || watchCacheGen !== startWatchGen) return;
        const scanText = text.length > MAX_GET_WATCH_SCAN_BYTES ? text.slice(0, MAX_GET_WATCH_SCAN_BYTES) : text;
        emitGooglevideoOrigins(extractGooglevideoOrigins(scanText, 2));
        if (wantComments && canComment()) {
          const token = extractCommentsContinuation(scanText);
          if (token) prefetchComments(token, { priority: 'low' });
        }
      })
      .catch(() => {});
  }

  function concatUint8Chunks(chunks, totalBytes) {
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

  function canStreamResponse(res) {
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

  function prefetchWatchNext(target, { eager = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return;
    if (!canStartPrefetch(2)) return;
    if (target.videoId === extractCurrentVideoId(win.location?.href)) return;

    const key = getNextCacheKey(target.videoId, target.playlistId, target.playlistIndex);
    const cached = getFreshCache(nextCache, key);
    if (cached) {
      if (eager) {
        if (cached.commentsToken) prefetchComments(cached.commentsToken);
        prewarmImages(cached.bodyText);
      }
      return;
    }

    if (nextInFlight.has(key)) {
      if (eager) {
        nextInFlight.get(key).then((rec) => {
          if (rec) {
            if (rec.commentsToken) prefetchComments(rec.commentsToken);
            prewarmImages(rec.bodyText);
          }
        });
      }
      return;
    }

    const context = getContext();
    const apiUrl = getApiUrl('next', captured.apiUrl);
    const payload = {
      context,
      videoId: target.videoId,
      racyCheckOk: false,
      contentCheckOk: false,
    };
    if (target.playlistId) payload.playlistId = target.playlistId;
    if (target.playlistIndex !== null) payload.playlistIndex = target.playlistIndex;

    const startGen = watchCacheGen;
    activePrefetches += 1;
    const p = nativeFetch(apiUrl, {
      method: 'POST',
      credentials: 'include',
      headers: buildAuthHeaders(),
      body: JSON.stringify(payload),
    })
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const rawText = await res.text();
        if (!config.enabled || !config.warpWatchPrefetch || watchCacheGen !== startGen) {
          return null;
        }
        const { text: bodyText, trimmedItems, commentsToken: trimmedToken } = trimWatchNextPayload(rawText, config);
        const commentsToken = trimmedToken || extractCommentsContinuation(rawText);
        if (trimmedItems > 0) stats.payloadItemsTrimmed += trimmedItems;
        const rec = makeTextRecord(res, bodyText, 90_000, { commentsToken });
        setBounded(nextCache, key, rec, 6);
        stats.watchNextPrefetched += 1;
        if (eager) {
          if (commentsToken) prefetchComments(commentsToken);
          prewarmImages(bodyText);
        }
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        activePrefetches = Math.max(0, activePrefetches - 1);
        if (nextInFlight.get(key) === p) nextInFlight.delete(key);
      });

    nextInFlight.set(key, p);
  }

  let cachedCaptionRaw = null;
  let cachedCaptionExp = 0;
  let cachedCaptionLangs = null;

  function readViewerCaptionLangs() {
    const flags = getYtcfgValue(win, 'EXPERIMENT_FLAGS');
    if (flags?.captions_prefs_killswitch) return null;
    let raw = null;
    try {
      raw = win.localStorage?.getItem?.('yt-player-caption-language-preferences');
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'string') return null;
    let langs;
    if (raw === cachedCaptionRaw) {
      if (cachedCaptionExp && cachedCaptionExp <= Date.now()) return null;
      langs = cachedCaptionLangs;
    } else {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      let exp = 0;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.expiration) {
          exp = Number(parsed.expiration) || 0;
          if (exp && exp <= Date.now()) return null;
        }
        if (typeof parsed.data === 'string') {
          try {
            parsed = JSON.parse(parsed.data);
          } catch {
            return null;
          }
        } else {
          parsed = parsed.data;
        }
      }
      if (!Array.isArray(parsed)) return null;
      langs = parsed.filter((x) => typeof x === 'string' && x.length > 0);
      cachedCaptionRaw = raw;
      cachedCaptionExp = exp;
      cachedCaptionLangs = langs;
    }
    if (!langs || langs.length === 0) return null;
    if (flags?.web_enable_player_request_captions_last_language_only) {
      return [langs[langs.length - 1]];
    }
    return langs;
  }

  function prefetchGetWatch(target) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return;
    if (!canStartPrefetch(3)) return;
    if (target.videoId === extractCurrentVideoId(win.location?.href)) return;

    const key = getWatchCacheKey(
      target.videoId,
      target.playlistId,
      target.playlistIndex,
      target.startTimeSecs
    );
    if (getFreshCache(getWatchCache, key)) return;
    if (getWatchInFlight.has(key)) return;

    const startGen = watchCacheGen;

    const context = getContext();
    const sts = getYtcfgValue(win, 'STS');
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
    const viewerLangs = readViewerCaptionLangs();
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
    if (target.playlistIndex !== null && target.playlistIndex !== undefined) {
      playerRequest.playlistIndex = target.playlistIndex + 1;
      watchNextRequest.playlistIndex = target.playlistIndex;
    }
    if (target.startTimeSecs) {
      playerRequest.startTimeSecs = target.startTimeSecs;
    }

    const entry = {
      promise: null,
      bodyPromise: null,
      streamState: null,
      claimed: false,
      startGen,
      releaseSlot: null,
    };
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      activePrefetches = Math.max(0, activePrefetches - 1);
      if (getWatchInFlight.get(key) === entry) {
        getWatchInFlight.delete(key);
      }
    };
    entry.releaseSlot = releaseSlot;

    activePrefetches += 1;
    const rawWatchPayload = { context, playerRequest, watchNextRequest };
    const watchPayload = ctx.patchPlaybackPayload
      ? ctx.patchPlaybackPayload(rawWatchPayload, { speculative: true })
      : rawWatchPayload;
    const p = nativeFetch(getApiUrl('get_watch', captured.getWatchUrl), {
      method: 'POST',
      credentials: 'include',
      priority: 'high',
      headers: buildAuthHeaders(),
      body: JSON.stringify(watchPayload),
    })
      .then((res) => {
        if (!res || res.status !== 200) {
          releaseSlot();
          return null;
        }
        if (entry.claimed) {
          releaseSlot();
          return res;
        }
        if (!config.enabled || !config.warpWatchPrefetch || watchCacheGen !== startGen) {
          res.body?.cancel?.().catch(() => {});
          releaseSlot();
          return null;
        }
        if (canStreamResponse(res)) {
          const reader = res.body.getReader();
          const st = {
            reader,
            videoId: target.videoId,
            chunks: [],
            totalBytes: 0,
            done: false,
            failed: false,
            error: null,
            cancelled: false,
            oversized: false,
            controller: null,
            pullResolve: null,
            onDone: null,
            rec: null,
            commentsToken: null,
            commentsTriggered: false,
            claimLinkedComment: false,
            claimComGen: commentsCacheGen,
            gvOrigins: new Set(),
            statusText: res.statusText || 'OK',
            contentType: res.headers?.get?.('Content-Type') || 'application/json',
          };
          entry.streamState = st;
          const canTriggerClaimedComments = () =>
            !st.claimLinkedComment &&
            commentsCacheGen === st.claimComGen &&
            canPrefetchCommentsForNav(st.videoId);
          const scanner = createGetWatchScanner(
            (origin) => {
              st.gvOrigins.add(origin);
              if (config.enabled && (entry.claimed || watchCacheGen === startGen)) {
                ctx.onPreconnectOrigin?.(origin);
              }
            },
            (token) => {
              st.commentsToken = token;
              if (
                entry.claimed &&
                !st.commentsTriggered &&
                canTriggerClaimedComments() &&
                prefetchComments(token, { priority: 'low' })
              ) {
                st.commentsTriggered = true;
              }
            },
            () =>
              Boolean(
                config.enabled &&
                config.warpCommentsPrefetch &&
                (!entry.claimed || canTriggerClaimedComments())
              )
          );
          const emitStreamChunk = (outChunk) => {
            if (!outChunk || !outChunk.byteLength) return true;
            if (st.controller) {
              try {
                st.controller.enqueue(outChunk);
                return true;
              } catch {
                st.controller = null;
                st.cancelled = true;
                return false;
              }
            }
            if (!st.oversized) {
              if (st.totalBytes + outChunk.byteLength <= MAX_GET_WATCH_CACHE_BYTES) {
                st.chunks.push(outChunk);
                st.totalBytes += outChunk.byteLength;
                return true;
              }
              st.oversized = true;
              st.chunks.length = 0;
              return false;
            }
            return true;
          };
          (async () => {
            try {
              while (true) {
                if (st.cancelled) {
                  cancelReader(reader);
                  return;
                }
                while (st.controller) {
                  const ds = st.controller.desiredSize;
                  if (ds === null) {
                    st.controller = null;
                    st.cancelled = true;
                    cancelReader(reader);
                    return;
                  }
                  if (ds > 0) break;
                  await new Promise((resolve) => {
                    st.pullResolve = resolve;
                  });
                  if (st.cancelled) {
                    cancelReader(reader);
                    return;
                  }
                }
                const { value, done } = await reader.read();
                if (done) break;
                if (st.cancelled) {
                  cancelReader(reader);
                  return;
                }
                if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || watchCacheGen !== startGen)) {
                  st.cancelled = true;
                  st.chunks.length = 0;
                  cancelReader(reader);
                  return;
                }
                if (!value || !value.byteLength) continue;
                const chunk = toUint8Array(value);
                if (!emitStreamChunk(chunk)) {
                  cancelReader(reader);
                  return;
                }
                if (!scanner.isDone()) scanner.feed(chunk);
              }
              scanner.finish();
              st.done = true;
              if (st.controller) {
                const ctrl = st.controller;
                st.controller = null;
                try {
                  ctrl.close();
                } catch {
                  // Ignore already-closed stream
                }
              } else if (
                !entry.claimed &&
                !st.cancelled &&
                !st.oversized &&
                config.enabled &&
                config.warpWatchPrefetch &&
                watchCacheGen === startGen
              ) {
                const bytes = concatUint8Chunks(st.chunks, st.totalBytes);
                st.chunks.length = 0;
                const rec = makeGetWatchRecord(
                  bytes,
                  st.statusText,
                  st.contentType,
                  st.commentsToken,
                  [...st.gvOrigins]
                );
                st.rec = rec;
                setBounded(getWatchCache, key, rec, 3);
                stats.getWatchPrefetched += 1;
              } else {
                st.chunks.length = 0;
              }
            } catch (err) {
              st.failed = true;
              st.error = err;
              st.chunks.length = 0;
              if (st.controller) {
                const ctrl = st.controller;
                st.controller = null;
                try {
                  ctrl.error(err);
                } catch {
                  // Ignore already-errored stream
                }
              }
            } finally {
              st.pullResolve = null;
              if (st.onDone) {
                const fn = st.onDone;
                st.onDone = null;
                fn();
              }
              releaseSlot();
            }
          })();
          return null;
        }
        entry.bodyPromise = res
          .arrayBuffer()
          .then((buf) => {
            if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || watchCacheGen !== startGen)) {
              return null;
            }
            let bytes = new Uint8Array(buf);
            const scanBytes =
              bytes.byteLength > MAX_GET_WATCH_SCAN_BYTES
                ? bytes.subarray(0, MAX_GET_WATCH_SCAN_BYTES)
                : bytes;
            let text = '';
            const decoder = getTextDecoder();
            if (decoder) {
              try {
                text = decoder.decode(scanBytes);
              } catch {
                text = '';
              }
            }
            const googlevideoOrigins = extractGooglevideoOrigins(text, 2);
            emitGooglevideoOrigins(googlevideoOrigins);
            let commentsToken = null;
            if (
              config.trimWatchPayload &&
              bytes.byteLength <= MAX_GET_WATCH_SCAN_BYTES &&
              text &&
              isJsonResponse(res)
            ) {
              const trimRes = trimGetWatchPayload(text, config);
              if (trimRes.commentsToken) commentsToken = trimRes.commentsToken;
              if (trimRes.trimmedItems > 0) {
                const encoder = getTextEncoder();
                if (encoder) {
                  bytes = encoder.encode(trimRes.text);
                  stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
                }
              }
            }
            if (!commentsToken && config.warpCommentsPrefetch) {
              commentsToken = extractCommentsContinuation(text);
            }
            const rec = makeGetWatchRecord(
              bytes,
              res.statusText || 'OK',
              res.headers?.get?.('Content-Type') || 'application/json',
              commentsToken,
              googlevideoOrigins
            );
            if (
              !entry.claimed &&
              bytes.byteLength <= MAX_GET_WATCH_CACHE_BYTES &&
              config.enabled &&
              config.warpWatchPrefetch &&
              watchCacheGen === startGen
            ) {
              setBounded(getWatchCache, key, rec, 3);
              stats.getWatchPrefetched += 1;
            }
            return rec;
          })
          .catch(() => null)
          .finally(releaseSlot);
        return null;
      })
      .catch(() => {
        releaseSlot();
        return null;
      });

    entry.promise = p;
    getWatchInFlight.set(key, entry);
  }

  function prefetchShorts(videoId) {
    if (!config.enabled || !config.warpWatchPrefetch || !videoId) return;
    if (!canStartPrefetch(3)) return;
    if (videoId === extractCurrentVideoId(win.location?.href)) return;

    if (getFreshCache(shortsCache, videoId)) return;
    if (shortsInFlight.has(videoId)) return;

    const url = captured.reelItemWatchUrl || getApiUrl('reel/reel_item_watch');
    if (!url) return;
    const context = getContext();
    if (!context) return;

    const headers = buildAuthHeaders();
    // Desktop YouTube sets disablePlayerResponse=true (metadata/overlay only, smaller & faster)
    const disablePlayerResponse = !isMobileYouTube();
    const body = JSON.stringify({
      context,
      playerRequest: { videoId },
      disablePlayerResponse,
    });
    const startGen = watchCacheGen;
    activePrefetches += 1;

    const entry = { promise: null, disablePlayerResponse };
    const p = nativeFetch
      .call(win, url, {
        method: 'POST',
        headers,
        body,
        credentials: 'include',
        priority: 'high',
      })
      .then((res) => {
        if (!res || res.status !== 200) return null;
        return res.text().then((bodyText) => {
          if (!config.enabled || !config.warpWatchPrefetch || watchCacheGen !== startGen) {
            return null;
          }
          const googlevideoOrigin = extractGooglevideoOrigin(bodyText);
          if (googlevideoOrigin) ctx.onPreconnectOrigin?.(googlevideoOrigin);
          const rec = makeTextRecord(res, bodyText, 60_000, {
            googlevideoOrigin,
            disablePlayerResponse,
          });
          setBounded(shortsCache, videoId, rec, 6);
          stats.getWatchPrefetched += 1;
          return rec;
        });
      })
      .catch(() => null)
      .finally(() => {
        activePrefetches = Math.max(0, activePrefetches - 1);
        if (shortsInFlight.get(videoId) === entry) {
          shortsInFlight.delete(videoId);
        }
      });

    entry.promise = p;
    shortsInFlight.set(videoId, entry);
  }

  function prefetchBrowse(target, anchorHref = null) {
    if (!config.enabled || !config.warpBrowsePrefetch || !target?.browseId) return;
    if (!canStartPrefetch(3)) return;

    const key = getBrowseCacheKey(target.browseId, target.params);
    if (!key) return;

    if (anchorHref && win.location?.href) {
      try {
        const dest = new URL(anchorHref, win.location.origin);
        const cur = new URL(win.location.href);
        if (dest.pathname === cur.pathname && dest.search === cur.search) return;
      } catch {
        // Fall through to browseId check
      }
    }
    if (!target.params) {
      const currentBrowse = extractBrowseTarget(win.location?.href, win.location?.origin);
      if (currentBrowse && currentBrowse.browseId === target.browseId) return;
    }

    if (getFreshCache(browseCache, key)) return;
    if (browseInFlight.has(key)) return;

    const startGen = browseCacheGen;
    const context = getContext();
    const bodyObj = target.params
      ? { context, browseId: target.browseId, params: target.params }
      : { context, browseId: target.browseId };
    activePrefetches += 1;
    const p = nativeFetch(getApiUrl('browse', captured.browseUrl), {
      method: 'POST',
      credentials: 'include',
      priority: 'high',
      headers: buildAuthHeaders(),
      body: JSON.stringify(bodyObj),
    })
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const rawText = await res.text();
        if (!config.enabled || !config.warpBrowsePrefetch || browseCacheGen !== startGen) {
          return null;
        }
        const { text: bodyText, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
        if (trimmedItems > 0) {
          stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
        }
        const rec = makeTextRecord(res, bodyText, 30_000);
        setBounded(browseCache, key, rec, 4);
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        activePrefetches = Math.max(0, activePrefetches - 1);
        if (browseInFlight.get(key) === p) browseInFlight.delete(key);
      });

    browseInFlight.set(key, p);
  }

  // 4. fetch() Interceptor for /get_watch, /browse, /next & Passive Auth Capture
  // Synchronous fast path: /player, /search, and cache misses pass straight through with zero async overhead.
  function hasBinaryInitBody(init) {
    const b = init && init.body;
    return Boolean(b && (b instanceof ArrayBuffer || ArrayBuffer.isView(b)));
  }

  function hasGzipEncodingHeader(headers) {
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

  async function decodeJsonBytes(bytes, headerIsGzip) {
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

  function captureContext(parsed) {
    const c = parsed?.context;
    if (c && typeof c === 'object' && !Array.isArray(c) && c.client?.clientScreen !== 'CHANNEL') {
      captured.context = c;
    }
  }

  function hasEmptyBody(input, init) {
    if (init && init.body !== undefined) {
      return init.body === null;
    }
    if (!input || typeof input === 'string' || input.body === null) return true;
    return typeof input.href === 'string' && !('url' in input);
  }

  async function readRequestBodyJson(input, init) {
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
          return await decodeJsonBytes(toUint8Array(init.body), hasGzipEncodingHeader(init.headers));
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
      return await decodeJsonBytes(new Uint8Array(buf), hasGzipEncodingHeader(hdrs));
    } catch {
      return null;
    }
  }

  function extractTargetFromGetWatchBody(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    captureContext(parsed);
    const vid = parsed.playerRequest?.videoId || parsed.watchNextRequest?.videoId;
    if (typeof vid !== 'string' || !vid) return null;
    return {
      videoId: vid,
      playlistId: parsed.playerRequest?.playlistId || parsed.watchNextRequest?.playlistId || null,
      playlistIndex:
        typeof parsed.watchNextRequest?.playlistIndex === 'number'
          ? parsed.watchNextRequest.playlistIndex
          : null,
      startTimeSecs: parsed.playerRequest?.startTimeSecs || null,
    };
  }

  function extractBrowseIdFromBody(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    captureContext(parsed);
    if (parsed.continuation) return null;
    return getBrowseCacheKey(parsed.browseId, parsed.params);
  }

  function extractShortsVideoId(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    captureContext(parsed);
    const vid = parsed.playerRequest?.videoId || parsed.input?.videoId;
    return typeof vid === 'string' && vid ? vid : null;
  }

  function resolveGetWatchTarget(input, init) {
    if (init && typeof init.body === 'string') {
      const target = extractTargetFromGetWatchBody(parseInitJsonBody(init));
      return target && !isLinkedCommentForTarget(target.videoId) ? target : null;
    }
    if (hasEmptyBody(input, init)) return null;
    if (activeNavWatch) {
      const nav = activeNavWatch;
      activeNavWatch = null;
      if (Date.now() - nav.ts < 2000 && !isLinkedCommentForTarget(nav.target?.videoId)) {
        return nav.target;
      }
    }
    return null;
  }

  function serveGetWatchRecord(rec, targetVideoId = null) {
    if (Array.isArray(rec.googlevideoOrigins) && rec.googlevideoOrigins.length > 0) {
      emitGooglevideoOrigins(rec.googlevideoOrigins);
    } else if (rec.googlevideoOrigin) {
      ctx.onPreconnectOrigin?.(rec.googlevideoOrigin);
    }
    if (rec.commentsToken && canPrefetchCommentsForNav(targetVideoId)) {
      prefetchComments(rec.commentsToken, { priority: 'low' });
    }
    return makeBytesResponse(win, rec);
  }

  function getRequestSignal(input, init) {
    if (init && 'signal' in init) return init.signal || null;
    if (input && typeof input !== 'string' && input.signal) return input.signal;
    return null;
  }

  function claimStreamState(st, inFlightKey, reqSignal, baseFetch, thisArg, args, targetVideoId = null) {
    if (reqSignal?.aborted) {
      if (!st.done) cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    const vid = targetVideoId || st.videoId || null;
    if (st.done) {
      if (st.rec) {
        getWatchCache.delete(inFlightKey);
        stats.getWatchHits += 1;
        return Promise.resolve(serveGetWatchRecord(st.rec, vid));
      }
      return baseFetch.apply(thisArg, args);
    }
    if (st.failed || st.cancelled || st.oversized) {
      return baseFetch.apply(thisArg, args);
    }
    const RS = win.ReadableStream || globalThis.ReadableStream;
    if (typeof RS !== 'function' || typeof win.Response !== 'function') {
      cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    st.claimComGen = commentsCacheGen;
    st.claimLinkedComment = isLinkedCommentForTarget(vid);
    if (
      st.commentsToken &&
      !st.commentsTriggered &&
      !st.claimLinkedComment &&
      canPrefetchCommentsForNav(vid) &&
      prefetchComments(st.commentsToken, { priority: 'low' })
    ) {
      st.commentsTriggered = true;
    }
    let onAbort = null;
    const detachAbort = () => {
      if (onAbort && reqSignal && typeof reqSignal.removeEventListener === 'function') {
        reqSignal.removeEventListener('abort', onAbort);
      }
      onAbort = null;
    };
    let response;
    try {
      const stream = new RS({
        start(ctrl) {
          for (let i = 0; i < st.chunks.length; i++) {
            ctrl.enqueue(st.chunks[i]);
          }
          st.chunks.length = 0;
          if (st.done) {
            ctrl.close();
          } else if (st.failed) {
            ctrl.error(st.error || new Error('Prefetch stream failed'));
          } else {
            st.controller = ctrl;
            if (reqSignal && typeof reqSignal.addEventListener === 'function') {
              onAbort = () => {
                onAbort = null;
                const activeCtrl = st.controller;
                cancelStreamState(st);
                if (activeCtrl) {
                  const reason =
                    reqSignal.reason !== undefined
                      ? reqSignal.reason
                      : typeof win.DOMException === 'function'
                        ? new win.DOMException('The operation was aborted.', 'AbortError')
                        : new Error('AbortError');
                  try {
                    activeCtrl.error(reason);
                  } catch {
                    // Ignore already-closed/errored stream
                  }
                }
              };
              st.onDone = detachAbort;
              reqSignal.addEventListener('abort', onAbort, { once: true });
            }
          }
        },
        pull() {
          wakeStreamPull(st);
        },
        cancel() {
          detachAbort();
          cancelStreamState(st);
        },
      });
      response = new win.Response(stream, {
        status: 200,
        statusText: st.statusText,
        headers: { 'Content-Type': st.contentType },
      });
    } catch {
      detachAbort();
      cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    stats.getWatchHits += 1;
    return Promise.resolve(response);
  }

  function lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args) {
    if (!target || !target.videoId || reqSignal?.aborted || isLinkedCommentForTarget(target.videoId)) {
      return baseFetch.apply(thisArg, args);
    }

    const exactKey = getWatchCacheKey(
      target.videoId,
      target.playlistId,
      target.playlistIndex,
      target.startTimeSecs
    );
    const fallbackKey =
      target.playlistIndex !== null && target.playlistIndex !== undefined
        ? getWatchCacheKey(target.videoId, target.playlistId, null, target.startTimeSecs)
        : null;

    const hitKey = findFreshKey(getWatchCache, exactKey, fallbackKey);
    if (hitKey) {
      const cached = getWatchCache.get(hitKey);
      getWatchCache.delete(hitKey);
      activeNavWatch = null;
      stats.getWatchHits += 1;
      activateBoost(2500);
      return Promise.resolve(serveGetWatchRecord(cached, target.videoId));
    }

    const inFlightKey = findPresentKey(getWatchInFlight, exactKey, fallbackKey);
    if (inFlightKey) {
      const entry = getWatchInFlight.get(inFlightKey);
      if (entry.startGen !== watchCacheGen) {
        getWatchInFlight.delete(inFlightKey);
        return baseFetch.apply(thisArg, args);
      }
      entry.claimed = true;
      entry.releaseSlot?.();
      getWatchInFlight.delete(inFlightKey);
      activeNavWatch = null;
      activateBoost(2500);
      const claimBody = () =>
        entry.bodyPromise.then((rec) => {
          if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
          if (rec) {
            getWatchCache.delete(inFlightKey);
            stats.getWatchHits += 1;
            return serveGetWatchRecord(rec, target.videoId);
          }
          return baseFetch.apply(thisArg, args);
        });
      if (entry.streamState) {
        return claimStreamState(
          entry.streamState,
          inFlightKey,
          reqSignal,
          baseFetch,
          thisArg,
          args,
          target.videoId
        );
      }
      if (entry.bodyPromise) {
        return claimBody();
      }
      return entry.promise.then((res) => {
        if (reqSignal?.aborted) {
          res?.body?.cancel?.().catch(() => {});
          if (entry.streamState && !entry.streamState.done) {
            cancelStreamState(entry.streamState);
          }
          return baseFetch.apply(thisArg, args);
        }
        if (res && res.status === 200) {
          stats.getWatchHits += 1;
          tapGetWatchClone(res, target.videoId);
          return res;
        }
        if (entry.streamState) {
          return claimStreamState(
            entry.streamState,
            inFlightKey,
            reqSignal,
            baseFetch,
            thisArg,
            args,
            target.videoId
          );
        }
        if (entry.bodyPromise) {
          return claimBody();
        }
        return baseFetch.apply(thisArg, args);
      });
    }

    return baseFetch.apply(thisArg, args);
  }

  function resolveBrowseId(input, init) {
    if (init && typeof init.body === 'string') {
      const parsed = parseInitJsonBody(init);
      return parsed ? extractBrowseIdFromBody(parsed) : null;
    }
    if (hasEmptyBody(input, init)) return null;
    if (activeNavBrowse) {
      const nav = activeNavBrowse;
      activeNavBrowse = null;
      if (Date.now() - nav.ts < 1500) {
        return nav.key;
      }
    }
    return null;
  }

  function lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, histKey = null) {
    const reqSignal = getRequestSignal(args[0], args[1]);
    if (!browseId || reqSignal?.aborted) {
      return baseFetch.apply(thisArg, args);
    }

    const cached = getFreshCache(browseCache, browseId);
    if (cached) {
      browseCache.delete(browseId);
      activeNavBrowse = null;
      stats.browseHits += 1;
      if (histKey) recordHistoryTextEntry(histKey, cached);
      return Promise.resolve(makeJsonResponse(win, cached));
    }

    if (browseInFlight.has(browseId)) {
      const p = browseInFlight.get(browseId);
      browseInFlight.delete(browseId);
      return p.then((rec) => {
        if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
        if (rec) {
          browseCache.delete(browseId);
          activeNavBrowse = null;
          stats.browseHits += 1;
          if (histKey) recordHistoryTextEntry(histKey, rec);
          return makeJsonResponse(win, rec);
        }
        if (histKey) {
          return baseFetch.apply(thisArg, args).then((res) => tapHistoryResponse(res, histKey));
        }
        return baseFetch.apply(thisArg, args);
      });
    }

    if (histKey) {
      return baseFetch.apply(thisArg, args).then((res) => tapHistoryResponse(res, histKey));
    }
    return baseFetch.apply(thisArg, args);
  }

  function serveShortsRecord(videoId, rec) {
    shortsCache.delete(videoId);
    activeNavShorts = null;
    stats.getWatchHits += 1;
    activateBoost(2500);
    if (rec.googlevideoOrigin) ctx.onPreconnectOrigin?.(rec.googlevideoOrigin);
    return makeJsonResponse(win, rec);
  }

  function lookupShortsCacheOrInFlight(videoId, baseFetch, thisArg, args, requirePlayerResponse = false) {
    const reqSignal = getRequestSignal(args[0], args[1]);
    if (!videoId || reqSignal?.aborted) {
      return baseFetch.apply(thisArg, args);
    }
    const cached = getFreshCache(shortsCache, videoId);
    if (cached) {
      if (requirePlayerResponse && cached.disablePlayerResponse) {
        return baseFetch.apply(thisArg, args);
      }
      return Promise.resolve(serveShortsRecord(videoId, cached));
    }
    const flightEntry = shortsInFlight.get(videoId);
    if (flightEntry) {
      if (requirePlayerResponse && flightEntry.disablePlayerResponse) {
        return baseFetch.apply(thisArg, args);
      }
      shortsInFlight.delete(videoId);
      return flightEntry.promise.then((rec) => {
        if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
        if (rec && !(requirePlayerResponse && rec.disablePlayerResponse)) {
          return serveShortsRecord(videoId, rec);
        }
        return baseFetch.apply(thisArg, args);
      });
    }
    return baseFetch.apply(thisArg, args);
  }

  function canInspectOpaqueBody(input, init) {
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

  function handleShortsFetch(input, init, urlStr, baseFetch, thisArg, args) {
    captured.reelItemWatchUrl = urlStr;
    let videoId = null;
    let requirePlayerResponse = false;
    if (init && typeof init.body === 'string') {
      const parsed = parseInitJsonBody(init);
      videoId = extractShortsVideoId(parsed);
      requirePlayerResponse = parsed?.disablePlayerResponse === false;
    } else if (!hasEmptyBody(input, init) && activeNavShorts) {
      const nav = activeNavShorts;
      activeNavShorts = null;
      if (Date.now() - nav.ts < 2000) {
        videoId = nav.videoId || null;
      }
    }
    if (videoId) {
      return lookupShortsCacheOrInFlight(videoId, baseFetch, thisArg, args, requirePlayerResponse);
    }
    if ((shortsCache.size > 0 || shortsInFlight.size > 0) && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(input, init).then((parsed) =>
        lookupShortsCacheOrInFlight(
          extractShortsVideoId(parsed),
          baseFetch,
          thisArg,
          args,
          parsed?.disablePlayerResponse === false
        )
      );
    }
    return baseFetch.apply(thisArg, args);
  }

  function isJsonResponse(res) {
    return isJsonContentType(res?.headers?.get?.('Content-Type') || '');
  }

  function tapHistoryResponse(res, histKey) {
    if (res && res.status === 200 && histKey) {
      recordHistoryEntry(histKey, res);
    }
    return res;
  }

  function lookupHistoryCache(histKey) {
    if (!histKey) return null;
    const rec = getFreshCache(historyCache, histKey);
    if (!rec) return null;
    const response =
      typeof rec.bodyText === 'string'
        ? makeJsonResponse(win, rec)
        : makeBytesResponse(win, rec);
    return { response, rec, isPopstate: Date.now() < popstateCacheUntil };
  }

  function revalidateHistoryCacheEntry(histKey, input, init, baseFetch, thisArg) {
    if (!histKey || historyRevalidating.has(histKey)) return;
    if (!config.enabled || !config.warpBrowsePrefetch) return;
    if (win.navigator?.connection?.saveData === true) return;
    let bgInput = input;
    if (typeof input !== 'string' && typeof input?.clone === 'function') {
      try {
        bgInput = input.clone();
      } catch {
        return;
      }
    }
    const bgInit = init && typeof init === 'object' ? { ...init, priority: 'low' } : { priority: 'low' };
    delete bgInit.signal;
    const startGen = browseCacheGen;
    historyRevalidating.add(histKey);
    Promise.resolve(baseFetch.call(thisArg, bgInput, bgInit))
      .then((res) => {
        if (!res || res.status !== 200 || !isJsonResponse(res)) return;
        if (typeof res.text === 'function') {
          return res.text().then((rawText) => {
            if (!config.enabled || !config.warpBrowsePrefetch || browseCacheGen !== startGen) return;
            const { text: bodyText, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
            if (trimmedItems > 0) {
              stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
            }
            recordHistoryTextEntry(histKey, makeTextRecord(res, bodyText, 45_000));
          });
        }
        recordHistoryEntry(histKey, res);
      })
      .catch(() => {})
      .finally(() => {
        historyRevalidating.delete(histKey);
      });
  }

  function recordHistoryTextEntry(histKey, rec) {
    if (!histKey || !rec || typeof rec.bodyText !== 'string') return;
    if (!config.enabled || !config.warpBrowsePrefetch) return;
    if (rec.bodyText.length === 0 || rec.bodyText.length > 2_097_152) return;
    const ct = rec.contentType || 'application/json';
    if (!isJsonContentType(ct)) return;
    setBounded(
      historyCache,
      histKey,
      {
        bodyText: rec.bodyText,
        status: rec.status || 200,
        statusText: rec.statusText || 'OK',
        contentType: ct,
        expiresAt: Date.now() + 45_000,
      },
      6
    );
  }

  function recordHistoryEntry(histKey, res) {
    if (!histKey || !res || res.status !== 200 || typeof res.clone !== 'function') return;
    const ct = res.headers?.get?.('Content-Type') || 'application/json';
    if (!isJsonContentType(ct)) return;
    const cl = Number(res.headers?.get?.('Content-Length'));
    if (Number.isFinite(cl) && cl > 2_097_152) return;
    const startGen = browseCacheGen;
    let cloned;
    try {
      cloned = res.clone();
    } catch {
      return;
    }
    cloned
      .arrayBuffer()
      .then((buf) => {
        if (!config.enabled || !config.warpBrowsePrefetch || browseCacheGen !== startGen) return;
        if (!buf || buf.byteLength === 0 || buf.byteLength > 2_097_152) return;
        const bytes = new Uint8Array(buf);
        setBounded(
          historyCache,
          histKey,
          {
            bytes,
            status: 200,
            statusText: res.statusText || 'OK',
            contentType: ct,
            expiresAt: Date.now() + 45_000,
          },
          6
        );
      })
      .catch(() => {});
  }

  function prefetchSearch(query) {
    const q = typeof query === 'string' ? query.trim() : '';
    if (!q || q.length > 256 || !config.enabled || !config.warpBrowsePrefetch) return;
    if (!canStartPrefetch(3)) return;
    const authKey = getAuthKey();
    const sKey = `${q}::${authKey}`;
    if (getFreshCache(searchPrefetchCache, sKey)) return;
    if (searchInFlight.has(sKey)) return;

    const startGen = browseCacheGen;
    const context = getContext();
    activePrefetches += 1;
    const entry = { promise: null };
    const p = nativeFetch(getApiUrl('search', captured.searchUrl), {
      method: 'POST',
      credentials: 'include',
      priority: 'high',
      headers: buildAuthHeaders(),
      body: JSON.stringify({ context, query: q }),
    })
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const rawText = await res.text();
        if (!config.enabled || !config.warpBrowsePrefetch || browseCacheGen !== startGen) {
          return null;
        }
        const { text: bodyText, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
        if (trimmedItems > 0) {
          stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
        }
        const rec = makeTextRecord(res, bodyText, 8_000);
        setBounded(searchPrefetchCache, sKey, rec, 4);
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        activePrefetches = Math.max(0, activePrefetches - 1);
        if (searchInFlight.get(sKey) === entry) {
          searchInFlight.delete(sKey);
        }
      });
    entry.promise = p;
    searchInFlight.set(sKey, entry);
  }

  function handleSearchFetch(input, init, urlStr, baseFetch, thisArg, args) {
    captured.searchUrl = urlStr;
    const parsed = parseInitJsonBody(init);
    if (!parsed || typeof parsed.query !== 'string' || parsed.continuation || parsed.params) {
      return baseFetch.apply(thisArg, args);
    }
    const q = parsed.query.trim();
    if (!q) return baseFetch.apply(thisArg, args);
    const authKey = getAuthKey();
    const sKey = `${q}::${authKey}`;
    const histKey = `search:${sKey}`;

    const cached = getFreshCache(searchPrefetchCache, sKey);
    if (cached) {
      searchPrefetchCache.delete(sKey);
      stats.browseHits += 1;
      recordHistoryTextEntry(histKey, cached);
      return Promise.resolve(makeJsonResponse(win, cached));
    }
    const flight = searchInFlight.get(sKey);
    if (flight) {
      searchInFlight.delete(sKey);
      return flight.promise.then((rec) => {
        if (rec) {
          searchPrefetchCache.delete(sKey);
          stats.browseHits += 1;
          recordHistoryTextEntry(histKey, rec);
          return makeJsonResponse(win, rec);
        }
        return baseFetch.apply(thisArg, args).then((res) => tapHistoryResponse(res, histKey));
      });
    }
    const histHit = lookupHistoryCache(histKey);
    if (histHit) {
      stats.browseHits += 1;
      if (!histHit.isPopstate) {
        revalidateHistoryCacheEntry(histKey, input, init, baseFetch, thisArg);
      }
      return Promise.resolve(histHit.response);
    }
    return baseFetch.apply(thisArg, args).then((res) => tapHistoryResponse(res, histKey));
  }

  function handleBrowseFetch(input, init, urlStr, baseFetch, thisArg, args) {
    captured.browseUrl = urlStr;
    const browseId = resolveBrowseId(input, init);
    if (browseId) {
      const histKey = `browse:${browseId}::${getAuthKey()}`;
      if (!getFreshCache(browseCache, browseId)) {
        const histHit = lookupHistoryCache(histKey);
        if (histHit) {
          stats.browseHits += 1;
          if (!histHit.isPopstate) {
            revalidateHistoryCacheEntry(histKey, input, init, baseFetch, thisArg);
          }
          return Promise.resolve(histHit.response);
        }
      }
      return lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, histKey);
    }
    if ((browseCache.size > 0 || browseInFlight.size > 0) && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(input, init).then((parsed) =>
        lookupBrowseCacheOrInFlight(extractBrowseIdFromBody(parsed), baseFetch, thisArg, args)
      );
    }
    return baseFetch.apply(thisArg, args);
  }

  function handleFetch(input, init, urlStr, baseFetch, thisArg, args, precomputedEndpoint = null) {
    const ep = precomputedEndpoint !== null ? precomputedEndpoint : getApiEndpoint(urlStr);
    if (!ep) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }
    const isStrInput = typeof input === 'string';

    if (!ctx.useUnifiedFetch) {
      captureFromFetch(input, init);
    }

    if (!config.enabled) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    const rawMethod = (init && init.method) || (!isStrInput && input && input.method) || 'GET';
    if (rawMethod !== 'POST' && rawMethod.toUpperCase() !== 'POST') {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    if (getRequestSignal(input, init)?.aborted) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    const c0 = ep.charCodeAt(0);
    if (c0 === 103 && ep === 'get_watch') {
      return config.warpWatchPrefetch
        ? handleGetWatchFetch(input, init, urlStr, baseFetch, thisArg, args || (init === undefined ? [input] : [input, init]))
        : callFetch(baseFetch, thisArg, input, init, args);
    }

    if (c0 === 114 && ep === 'reel/reel_item_watch') {
      return config.warpWatchPrefetch
        ? handleShortsFetch(input, init, urlStr, baseFetch, thisArg, args || (init === undefined ? [input] : [input, init]))
        : callFetch(baseFetch, thisArg, input, init, args);
    }

    if (c0 === 98 && ep === 'browse') {
      return config.warpBrowsePrefetch
        ? handleBrowseFetch(input, init, urlStr, baseFetch, thisArg, args || (init === undefined ? [input] : [input, init]))
        : callFetch(baseFetch, thisArg, input, init, args);
    }

    if (c0 === 115 && ep === 'search') {
      return config.warpBrowsePrefetch
        ? handleSearchFetch(input, init, urlStr, baseFetch, thisArg, args || (init === undefined ? [input] : [input, init]))
        : callFetch(baseFetch, thisArg, input, init, args);
    }

    if (c0 === 110 && ep === 'next') {
      return config.warpWatchPrefetch || config.warpCommentsPrefetch
        ? handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, args || (init === undefined ? [input] : [input, init]))
        : callFetch(baseFetch, thisArg, input, init, args);
    }

    if (historyCache.size > 0 && isHistoryMutationEndpoint(ep)) {
      historyCache.clear();
    }

    return callFetch(baseFetch, thisArg, input, init, args);
  }

  function serveWatchNextRecord(key, rec, targetVideoId = null) {
    nextCache.delete(key);
    stats.watchNextHits += 1;
    activateBoost(2500);
    if (rec.commentsToken && canPrefetchCommentsForNav(targetVideoId)) {
      prefetchComments(rec.commentsToken, { priority: 'low' });
    }
    prewarmImages(rec.bodyText);
    return makeJsonResponse(win, rec);
  }

  function processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args) {
    if (parsed && typeof parsed === 'object') {
      captureContext(parsed);
      captured.apiUrl = urlStr;
    }

    if (parsed && typeof parsed.videoId === 'string' && parsed.videoId && !parsed.continuation) {
      invalidateHistoryFeedCache();
      const isLinkedComment = isLinkedCommentForTarget(parsed.videoId);
      const canUseCache = config.warpWatchPrefetch && !isLinkedComment;
      const exactKey = getNextCacheKey(parsed.videoId, parsed.playlistId, parsed.playlistIndex);
      const fallbackKey =
        parsed.playlistIndex != null
          ? getNextCacheKey(parsed.videoId, parsed.playlistId, null)
          : null;
      if (canUseCache) {
        const hitKey = findFreshKey(nextCache, exactKey, fallbackKey);
        if (hitKey) {
          return Promise.resolve(serveWatchNextRecord(hitKey, nextCache.get(hitKey), parsed.videoId));
        }

        const inFlightKey = findPresentKey(nextInFlight, exactKey, fallbackKey);
        if (inFlightKey) {
          const inFlightPromise = nextInFlight.get(inFlightKey);
          nextInFlight.delete(inFlightKey);
          return inFlightPromise.then((rec) => {
            if (rec) {
              return serveWatchNextRecord(inFlightKey, rec, parsed.videoId);
            }
            return baseFetch.apply(thisArg, args);
          });
        }
      }

      return baseFetch.apply(thisArg, args).then((res) => {
        const needComments = !isLinkedComment && canPrefetchCommentsForNav(parsed.videoId);
        if (
          config.trimWatchPayload &&
          res &&
          res.status === 200 &&
          typeof res.text === 'function' &&
          typeof win.Response === 'function' &&
          isJsonResponse(res)
        ) {
          return res.text().then((rawText) => {
            const { text: bodyText, trimmedItems, commentsToken: trimmedToken } = trimWatchNextPayload(rawText, config);
            if (trimmedItems > 0) {
              stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
            }
            if (needComments && canPrefetchCommentsForNav(parsed.videoId)) {
              const token = trimmedToken || extractCommentsContinuation(rawText);
              if (token) prefetchComments(token);
            }
            if (config.warpImagePrewarm) {
              prewarmImages(bodyText);
            }
            return makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
          });
        }
        if (
          (needComments || config.warpImagePrewarm) &&
          res &&
          res.status === 200 &&
          typeof res.clone === 'function'
        ) {
          res
            .clone()
            .text()
            .then((bodyText) => {
              if (needComments && canPrefetchCommentsForNav(parsed.videoId)) {
                const token = extractCommentsContinuation(bodyText);
                if (token) prefetchComments(token);
              }
              if (config.warpImagePrewarm) {
                prewarmImages(bodyText);
              }
            })
            .catch(() => {});
        }
        return res;
      });
    }

    if (parsed && typeof parsed.continuation === 'string' && parsed.continuation && !parsed.videoId && config.warpCommentsPrefetch) {
      const token = parsed.continuation;
      trackWatchCommentToken(token);
      const cached = getFreshCache(contCache, token);
      if (cached) {
        contCache.delete(token);
        stats.commentsHits += 1;
        return Promise.resolve(makeJsonResponse(win, cached));
      }
      if (contInFlight.has(token)) {
        const p = contInFlight.get(token);
        contInFlight.delete(token);
        return p.then((rec) => {
          if (rec) {
            contCache.delete(token);
            stats.commentsHits += 1;
            return makeJsonResponse(win, rec);
          }
          return baseFetch.apply(thisArg, args);
        });
      }
    }

    return baseFetch.apply(thisArg, args);
  }

  function handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, args) {
    captured.apiUrl = urlStr;
    if (init && typeof init.body === 'string') {
      return processParsedWatchNext(parseInitJsonBody(init), urlStr, baseFetch, thisArg, args);
    }

    const hasPendingNext =
      nextCache.size > 0 || nextInFlight.size > 0 || contCache.size > 0 || contInFlight.size > 0;
    if (hasPendingNext && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(input, init).then((parsed) =>
        processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args)
      );
    }

    return baseFetch.apply(thisArg, args);
  }

  function handleGetWatchFetch(input, init, urlStr, baseFetch, thisArg, args) {
    captured.getWatchUrl = urlStr;
    invalidateHistoryFeedCache();
    const reqSignal = getRequestSignal(input, init);
    const target = resolveGetWatchTarget(input, init);
    if (target && target.videoId) {
      return lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args);
    }
    if (
      !isLinkedCommentForTarget(null) &&
      (getWatchCache.size > 0 || getWatchInFlight.size > 0) &&
      canInspectOpaqueBody(input, init)
    ) {
      return readRequestBodyJson(input, init).then((parsed) =>
        lookupGetWatchCacheOrInFlight(extractTargetFromGetWatchBody(parsed), reqSignal, baseFetch, thisArg, args)
      );
    }
    return baseFetch.apply(thisArg, args);
  }

  if (!ctx.useUnifiedFetch && nativeFetch) {
    win.fetch = function hyperWatchFetch(input, init) {
      const urlStr = getRequestUrl(input);
      return handleFetch(input, init, urlStr, nativeFetch, this, arguments);
    };
  }

  // 5. Hover (65ms / 75ms), pointerdown (0ms), and Safe FastClick Listeners
  function isFastClickEligible(ev, anchor) {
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
      p.startsWith('/shorts/') ||
      p === '/' ||
      p.startsWith('/feed/') ||
      p.startsWith('/channel/') ||
      p.startsWith('/@') ||
      (p === '/playlist' && url.searchParams.has('list'))
    );
  }

  if (doc && typeof doc.addEventListener === 'function') {
    onSharedEvent(doc, 'seeking', () => {
      if (config.enabled) triggerSeekBoost(1500);
    }, { passive: true, capture: true });

    onSharedEvent(doc, 'seeked', () => {
      seekYieldUntil = 0;
      if (pendingWatchComments && !pendingWatchComments.awaitingPlay) {
        flushPendingWatchComments();
      }
    }, { passive: true, capture: true });

    onSharedEvent(doc, 'playing', (ev) => {
      const target = ev?.target;
      if (!target || target.tagName !== 'VIDEO' || win.location?.pathname !== '/watch') return;
      if (target.closest?.('#inline-preview-player')) return;
      if (pendingWatchComments) {
        pendingWatchComments.awaitingPlay = false;
        flushPendingWatchComments();
        return;
      }
      if (coldWatchVid && win.ytInitialData && extractCurrentVideoId(win.location?.href) === coldWatchVid) {
        tryPrefetchWatchCommentsFromData(win.ytInitialData);
      }
    }, { passive: true, capture: true });

    const closestAnchor = (target) =>
      target && typeof target.closest === 'function' ? target.closest('a[href]') : null;

    const isPrimaryUnmodifiedClick = (ev) =>
      (ev.button === undefined || ev.button === 0) &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.shiftKey &&
      !ev.altKey;

    const handlePageDataEvent = (ev) => {
      const pd = ev?.detail?.pageData;
      if (pd?.response) {
        handleWatchPageData(pd.response, pd.url || null, pd.endpoint?.watchEndpoint?.videoId || null);
      }
    };

    const prefetchAnchorTarget = (anchor, eagerWatch) => {
      const origin = win.location?.origin;
      const watchTarget = extractWatchTarget(anchor.href, origin);
      if (watchTarget && config.warpWatchPrefetch) {
        if (isStreamingWatchEnabled()) prefetchGetWatch(watchTarget);
        else prefetchWatchNext(watchTarget, { eager: eagerWatch });
        return true;
      }
      const shortsId = extractShortsId(anchor.href, origin);
      if (shortsId && config.warpWatchPrefetch) {
        prefetchShorts(shortsId);
        return true;
      }
      const browseTarget = extractBrowseTargetFromAnchor(anchor, origin);
      if (browseTarget && config.warpBrowsePrefetch) {
        prefetchBrowse(browseTarget, anchor.href);
        return true;
      }
      return false;
    };

    const activateBrowseNav = (browseTarget, anchorHref = null) => {
      const browseKey = getBrowseCacheKey(browseTarget.browseId, browseTarget.params);
      clearActiveNav(true);
      activeNavBrowse = browseKey ? { key: browseKey, ts: Date.now() } : null;
      clearHoverTimers();
      if (config.warpBrowsePrefetch) {
        prefetchBrowse(browseTarget, anchorHref);
      }
    };

    onSharedEvent(win, 'yt-page-data-fetched', handlePageDataEvent, { passive: true });

    onSharedEvent(win, 'yt-page-data-updated', (ev) => {
      if (config.enabled) armStationaryHoverGuard();
      handlePageDataEvent(ev);
    }, { passive: true });

    attachFullscreenListeners(
      doc,
      config,
      () => triggerSeekBoost(600),
      () => triggerSeekBoost(1500),
      {
        skipPointer: true,
        keyMatch: (ev) => SEEK_KEY_CODES.has(ev.code) || SEEK_KEYS.has(ev.key),
      }
    );

    let interactiveAttached = false;
    const attachInteractiveListeners = () => {
      if (interactiveAttached) return;
      interactiveAttached = true;

      let focusTimer = null;
      doc.addEventListener(
        'focusin',
        (ev) => {
          if (!config.enabled) return;
          const t = ev.target;
          if (!t || typeof t.matches !== 'function') return;
          let isFocusVisible = false;
          try {
            isFocusVisible = t.matches(':focus-visible');
          } catch {
            isFocusVisible = false;
          }
          if (!isFocusVisible) return;
          if (focusTimer !== null) natives.clearTimeout(focusTimer);
          focusTimer = natives.setTimeout(() => {
            focusTimer = null;
            const anchor = closestAnchor(t);
            if (anchor && anchor.href && prefetchAnchorTarget(anchor, false)) return;
            if (config.warpBrowsePrefetch) {
              const interactiveTarget = extractBrowseTargetFromInteractive(t);
              if (interactiveTarget) prefetchBrowse(interactiveTarget);
            }
          }, 120);
        },
        { passive: true, capture: true }
      );
      doc.addEventListener(
        'focusout',
        () => {
          if (focusTimer !== null) {
            natives.clearTimeout(focusTimer);
            focusTimer = null;
          }
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'touchstart',
        (ev) => {
          if (!config.enabled || ev.touches?.length !== 1) return;
          const anchor = closestAnchor(ev.target);
          if (!anchor || !anchor.href) return;
          prefetchAnchorTarget(anchor, true);
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'submit',
        (ev) => {
          if (!config.enabled || !config.warpBrowsePrefetch) return;
          const form = ev.target?.closest?.(SEARCH_FORM_SELECTOR);
          if (!form) return;
          const inp = form.querySelector?.('input[name="search_query"]');
          if (inp && typeof inp.value === 'string') prefetchSearch(inp.value);
        },
        { passive: true, capture: true }
      );

      onSharedEvent(doc, 'keydown', (ev) => {
        if (!config.enabled || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey || ev.isComposing) return;
        if (ev.key === 'Enter') {
          const t = ev.target;
          if (t?.name === 'search_query' && typeof t.closest === 'function' && t.closest(SEARCH_FORM_SELECTOR)) {
            prefetchSearch(t.value);
          }
        }
      }, { passive: true, capture: true });

      doc.addEventListener(
        'scroll',
        () => {
          if (config.enabled) armStationaryHoverGuard();
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'pointermove',
        (ev) => {
          if (ev.isTrusted !== true || ev.pointerType === 'touch') return;
          const x = ev.clientX;
          const y = ev.clientY;
          if (!Number.isFinite(x) || !Number.isFinite(y)) return;
          if (stationaryGuardUntil !== 0) {
            if (Date.now() >= stationaryGuardUntil || hasPointerMoved(x, y)) {
              stationaryGuardUntil = 0;
            } else if (Number.isFinite(lastPointerX) && Number.isFinite(lastPointerY)) {
              return;
            }
          }
          lastPointerX = x;
          lastPointerY = y;
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'pointerover',
        (ev) => {
          if (!config.enabled) return;
          if (ev.isTrusted === true && ev.pointerType !== 'touch') {
            const hasCoords = hasFinitePointerCoords(ev);
            const x = ev.clientX;
            const y = ev.clientY;
            if (stationaryGuardUntil > 0) {
              if (Date.now() >= stationaryGuardUntil) {
                stationaryGuardUntil = 0;
                if (hasCoords) {
                  lastPointerX = x;
                  lastPointerY = y;
                }
              } else if (hasCoords && hasPointerMoved(x, y)) {
                stationaryGuardUntil = 0;
                lastPointerX = x;
                lastPointerY = y;
              } else {
                if (hasCoords && (!Number.isFinite(lastPointerX) || !Number.isFinite(lastPointerY))) {
                  lastPointerX = x;
                  lastPointerY = y;
                }
                clearHoverTimers();
                lastHoverHref = null;
                return;
              }
            } else if (hasCoords) {
              lastPointerX = x;
              lastPointerY = y;
            }
          }
          const anchor = closestAnchor(ev.target);
          if (!anchor || !anchor.href) {
            if (config.warpBrowsePrefetch) {
              const interactiveTarget = extractBrowseTargetFromInteractive(ev.target);
              if (interactiveTarget) {
                const key = getBrowseCacheKey(interactiveTarget.browseId, interactiveTarget.params);
                const hoverKey = key ? `interactive:${key}` : null;
                if (hoverKey && hoverKey === lastHoverHref) return;
                clearHoverTimers();
                lastHoverHref = hoverKey;
                hoverTimer = natives.setTimeout(() => {
                  hoverTimer = null;
                  prefetchBrowse(interactiveTarget);
                }, 75);
                return;
              }
            }
            clearHoverTimers();
            lastHoverHref = null;
            return;
          }
          if (anchor.href === lastHoverHref) return;
          clearHoverTimers();
          lastHoverHref = anchor.href;

          const target = extractWatchTarget(anchor.href, win.location?.origin);
          if (target && config.warpWatchPrefetch) {
            if (isStreamingWatchEnabled()) {
              hoverTimer = natives.setTimeout(() => {
                hoverTimer = null;
                prefetchGetWatch(target);
              }, 50);
            } else {
              hoverTimer = natives.setTimeout(() => {
                hoverTimer = null;
                prefetchWatchNext(target, { eager: false });
              }, 50);
              hoverSecondaryTimer = natives.setTimeout(() => {
                hoverSecondaryTimer = null;
                if (lastHoverHref === anchor.href) {
                  prefetchWatchNext(target, { eager: true });
                  ctx.onAnchorHover?.(anchor);
                }
              }, 160);
            }
            return;
          }

          const shortsId = extractShortsId(anchor.href, win.location?.origin);
          if (shortsId && config.warpWatchPrefetch) {
            hoverTimer = natives.setTimeout(() => {
              hoverTimer = null;
              prefetchShorts(shortsId);
            }, 50);
            return;
          }

          const browseTarget = extractBrowseTargetFromAnchor(anchor, win.location?.origin);
          if (browseTarget && config.warpBrowsePrefetch) {
            const hoverHref = anchor.href;
            hoverTimer = natives.setTimeout(() => {
              hoverTimer = null;
              prefetchBrowse(browseTarget, hoverHref);
            }, 60);
          }

          if (config.speculativePrefetch) {
            hoverSecondaryTimer = natives.setTimeout(() => {
              hoverSecondaryTimer = null;
              if (lastHoverHref === anchor.href) {
                ctx.onAnchorHover?.(anchor);
              }
            }, 180);
          }
        },
        { passive: true, capture: true }
      );

      onSharedEvent(
        doc,
        'pointerdown',
        (ev) => {
          if (!config.enabled) return;
          if (ev.isTrusted === true && ev.pointerType !== 'touch' && hasFinitePointerCoords(ev)) {
            if (
              stationaryGuardUntil > 0 &&
              (Date.now() >= stationaryGuardUntil || hasPointerMoved(ev.clientX, ev.clientY))
            ) {
              stationaryGuardUntil = 0;
            }
            lastPointerX = ev.clientX;
            lastPointerY = ev.clientY;
          }
          const anchor = closestAnchor(ev.target);
          if (!anchor) {
            if (
              ev.target?.closest?.(
                '.ytp-progress-bar-container, .ytp-progress-bar, .ytp-fullscreen-button, #fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape'
              )
            ) {
              triggerSeekBoost(1500);
              return;
            }
            if (isPrimaryUnmodifiedClick(ev)) {
              const interactiveTarget = extractBrowseTargetFromInteractive(ev.target);
              if (interactiveTarget) {
                activateBrowseNav(interactiveTarget);
              }
            }
            return;
          }
          ctx.onAnchorDown?.(anchor);
          const staysInTab =
            (!anchor.target || anchor.target === '_self') && !anchor.hasAttribute?.('download');
          if (!isPrimaryUnmodifiedClick(ev) || !staysInTab) return;

          const target = extractWatchTarget(anchor.href, win.location?.origin);
          const sbVid = target?.videoId || extractNavVideoId(anchor.href);
          if (target) {
            clearActiveNav();
            activeNavWatch = { target, ts: Date.now() };
            setPendingNav(anchor.href, target.videoId, 2500);
            clearHoverTimers();
            activateBoost(2500);
            tryWrapYtScheduler();
            if (config.warpWatchPrefetch) {
              if (isStreamingWatchEnabled()) {
                prefetchGetWatch(target);
              } else {
                prefetchWatchNext(target, { eager: true });
              }
            }
          } else if (isSameOriginWatchUrl(anchor.href) && hasLinkedCommentParam(anchor.href)) {
            clearActiveNav();
            setPendingNav(anchor.href, sbVid, 2500);
            clearHoverTimers();
          } else {
            const shortsId = extractShortsId(anchor.href, win.location?.origin);
            if (shortsId) {
              clearActiveNav(true);
              activeNavShorts = { videoId: shortsId, ts: Date.now() };
              clearHoverTimers();
              activateBoost(2500);
              tryWrapYtScheduler();
              if (config.warpWatchPrefetch) {
                prefetchShorts(shortsId);
              }
            } else {
              const browseTarget = extractBrowseTargetFromAnchor(anchor, win.location?.origin);
              if (browseTarget) {
                activateBrowseNav(browseTarget, anchor.href);
              }
            }
          }
          if (sbVid) ctx.onWatchTargetHint?.(sbVid);

          if (isFastClickEligible(ev, anchor)) {
            lastFastClick = { anchor, ts: Date.now() };
            stats.fastNavClicks += 1;
            anchor.click();
          }
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'click',
        (ev) => {
          if (!lastFastClick || ev.isTrusted === false) return;
          if (Date.now() - lastFastClick.ts > 600) {
            lastFastClick = null;
            return;
          }
          const anchor = closestAnchor(ev.target);
          if (anchor && anchor === lastFastClick.anchor) {
            lastFastClick = null;
            ev.preventDefault();
            ev.stopImmediatePropagation();
          }
        },
        { passive: false, capture: true }
      );
    };

    runWhenDomReady(ctx, attachInteractiveListeners);
  }

  function captureFromFetch(input, init) {
    const isStrInput = typeof input === 'string';
    if (init && init.headers) captureHeaders(init.headers);
    else if (!isStrInput && input && input.headers) captureHeaders(input.headers);
  }

  function updateConfig() {
    ensureIdleWrapper();
    if (!config.enabled) {
      clearHoverTimers();
      lastHoverHref = null;
    }
    if (!config.enabled || !config.warpWatchPrefetch) {
      watchCacheGen += 1;
      cancelUnclaimedGetWatchStreams();
      getWatchCache.clear();
      nextCache.clear();
      shortsCache.clear();
    }
    if (!config.enabled || !config.warpBrowsePrefetch) {
      browseCacheGen += 1;
      browseCache.clear();
      historyCache.clear();
      searchPrefetchCache.clear();
      searchInFlight.clear();
    }
    if (!config.enabled || !config.warpCommentsPrefetch) {
      commentsCacheGen += 1;
      pendingWatchComments = null;
      scheduledWatchCommentsKey = null;
      contCache.clear();
    }
  }

  onSharedEvent(doc, 'visibilitychange', () => {
    if (doc.hidden) pruneExpiredCaches(true);
  }, { passive: true });

  function isWatchNavActive() {
    if (activeNavWatch && Date.now() - activeNavWatch.ts < 15_000) return true;
    const pNav = getActivePendingNav();
    return Boolean(pNav && typeof pNav.url === 'string' && pNav.url.includes('/watch'));
  }

  return {
    activateBoost,
    tryWrapYtScheduler,
    handleFetch,
    captureFromFetch,
    captureHeaders,
    isWatchNavActive,
    updateConfig,
    pruneExpiredCaches,
  };
}
