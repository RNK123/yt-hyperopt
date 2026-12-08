import { extractQueryParamFast, parseTimeParamSeconds } from '../dom-helpers.js';
import {
  AVATAR_RE,
  BROWSE_CHANNEL_RE,
  BROWSE_STATIC_MAP,
  COMMENT_CMD_G_RE,
  COMMENT_CMD_RE,
  GOOGLEVIDEO_CI_RE,
  GOOGLEVIDEO_SUFFIX,
  GOOGLEVIDEO_SUFFIX_LEN,
  SHORTS_PATH_RE,
  THUMB_RE,
  TOKEN_FALLBACK_RE,
  isValidBrowseEndpoint,
  parseOriginUrl,
} from './constants.js';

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
      const playlistIndex =
        idxRaw !== null && idxRaw.trim() !== '' && Number.isFinite(Number(idxRaw))
          ? Number(idxRaw)
          : null;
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
  const playlistIndex =
    idxRaw !== null && idxRaw.trim() !== '' && Number.isFinite(Number(idxRaw))
      ? Number(idxRaw)
      : null;
  const startTimeSecs = parseTimeParamSeconds(url.searchParams.get('t'));
  return { videoId, playlistId, playlistIndex, startTimeSecs };
}

function readAnchorWatchEndpoint(anchor) {
  if (!anchor || typeof anchor !== 'object') return null;
  const direct =
    anchor.data?.navigationEndpoint?.watchEndpoint ||
    anchor.__data?.data?.navigationEndpoint?.watchEndpoint ||
    anchor._data?.watchEndpoint;
  if (direct && typeof direct === 'object') return direct;
  if (typeof anchor.closest === 'function') {
    const host = anchor.closest(
      'ytd-video-preview, ytd-rich-item-renderer, ytd-rich-grid-media, ytd-compact-video-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-playlist-panel-video-renderer, yt-lockup-view-model'
    );
    const hostData = host?.data || host?.__data?.data || null;
    const hostEp =
      hostData?.navigationEndpoint?.watchEndpoint ||
      hostData?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint ||
      hostData?.content?.videoRenderer?.navigationEndpoint?.watchEndpoint ||
      hostData?.content?.lockupViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint;
    if (hostEp && typeof hostEp === 'object') return hostEp;
  }
  return null;
}

export function extractWatchTargetFromAnchor(anchor, origin = 'https://www.youtube.com') {
  if (!anchor || typeof anchor !== 'object') return null;
  const base = extractWatchTarget(anchor.href, origin);
  if (!base) return null;
  const ep = readAnchorWatchEndpoint(anchor);
  if (!ep || (ep.videoId && ep.videoId !== base.videoId)) {
    return base;
  }
  let { playlistId, playlistIndex, startTimeSecs } = base;
  let indexIsZeroBased = false;
  if (!playlistId && typeof ep.playlistId === 'string' && ep.playlistId) {
    playlistId = ep.playlistId;
  }
  if (typeof ep.index === 'number' && Number.isFinite(ep.index)) {
    playlistIndex = ep.index;
    indexIsZeroBased = true;
  }
  if (!startTimeSecs && typeof ep.startTimeSeconds === 'number' && ep.startTimeSeconds > 0) {
    startTimeSecs = Math.floor(ep.startTimeSeconds);
  }
  const params = typeof ep.params === 'string' && ep.params ? ep.params : null;
  return {
    videoId: base.videoId,
    playlistId,
    playlistIndex,
    startTimeSecs,
    indexIsZeroBased,
    ...(params ? { params } : {}),
  };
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

function readAnchorShortsEndpoint(anchor) {
  if (!anchor || typeof anchor !== 'object') return null;
  const pickEp = (obj) =>
    obj?.navigationEndpoint?.reelWatchEndpoint ||
    obj?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.entity?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.content?.shortsLockupViewModel?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.content?.reelItemRenderer?.navigationEndpoint?.reelWatchEndpoint ||
    obj?.shortsLockupViewModel?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.rendererContext?.commandContext?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    null;

  const direct =
    pickEp(anchor.data) ||
    pickEp(anchor.__data?.data) ||
    anchor._data?.reelWatchEndpoint ||
    null;
  if (direct && typeof direct === 'object') return direct;

  if (typeof anchor.closest === 'function') {
    const host = anchor.closest(
      'ytm-shorts-lockup-view-model-v2, ytm-shorts-lockup-view-model, ytd-reel-item-renderer, ytd-rich-item-renderer, yt-lockup-view-model, ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer'
    );
    const hostEp = pickEp(host?.data) || pickEp(host?.__data?.data) || null;
    if (hostEp && typeof hostEp === 'object') return hostEp;
  }
  return null;
}

export function extractShortsTargetFromAnchor(anchor, origin = 'https://www.youtube.com') {
  if (!anchor || typeof anchor !== 'object') return null;
  const urlVid = extractShortsId(anchor.href, origin);
  const ep = readAnchorShortsEndpoint(anchor);
  let videoId = urlVid;
  if (!videoId && typeof anchor.href === 'string') {
    const u = parseOriginUrl(anchor.href, origin);
    if (u && (u.pathname === '/shorts' || u.pathname === '/shorts/')) {
      if (typeof ep?.videoId === 'string' && ep.videoId) {
        videoId = ep.videoId;
      }
    }
  }
  if (!videoId) return null;
  if (!ep || (ep.videoId && ep.videoId !== videoId)) {
    return { videoId, params: null, playerParams: null };
  }
  return {
    videoId,
    params: typeof ep.params === 'string' && ep.params ? ep.params : null,
    playerParams: typeof ep.playerParams === 'string' && ep.playerParams ? ep.playerParams : null,
  };
}

export function extractShortsParamsFromAnchor(anchor) {
  const ep = readAnchorShortsEndpoint(anchor);
  return typeof ep?.params === 'string' && ep.params ? ep.params : null;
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
