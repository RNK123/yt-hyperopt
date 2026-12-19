import { extractQueryParamFast, isFn, isObj, isStr, parseTimeParamSeconds } from '../dom-helpers.js';
import {
  BROWSE_CHANNEL_RE,
  BROWSE_STATIC_MAP,
  GOOGLEVIDEO_CI_RE,
  GOOGLEVIDEO_SUFFIX,
  GOOGLEVIDEO_SUFFIX_LEN,
  SHORTS_PATH_RE,
  isValidBrowseEndpoint,
  parseOriginUrl,
  wt2FastPlainWatchTarget,
  wtFindSameOriginPathStart,
  wtIsAsciiHostByte,
} from './constants.js';

// Reusable scratch bounds (sync single-threaded only; zero heap allocation per call)
const wtPathBounds = { pathStart: 0, pathEnd: 0, q: -1, h: -1, len: 0 };

function parseWatchPathBounds(rawHref, origin) {
  const pathStart = wtFindSameOriginPathStart(rawHref, origin);
  if (pathStart === -1) return null;
  const len = rawHref.length;
  const q = rawHref.indexOf('?', pathStart);
  const h = rawHref.indexOf('#', pathStart);
  const pathEnd = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : len;
  const dotIdx = rawHref.indexOf('/.', pathStart);
  if (dotIdx !== -1 && dotIdx < pathEnd) return null;
  wtPathBounds.pathStart = pathStart;
  wtPathBounds.pathEnd = pathEnd;
  wtPathBounds.q = q;
  wtPathBounds.h = h;
  wtPathBounds.len = len;
  return wtPathBounds;
}

function wtIsShortsIdByte(c) {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 95
  );
}

function buildWatchTarget(videoId, playlistId, idxRaw, tRaw) {
  if (!videoId) return null;
  const playlistIndex =
    idxRaw !== null && idxRaw.trim() !== '' && Number.isFinite(Number(idxRaw)) ? Number(idxRaw) : null;
  return {
    videoId,
    playlistId: playlistId || null,
    playlistIndex,
    startTimeSecs: parseTimeParamSeconds(tRaw),
  };
}

export function extractWatchTarget(rawHref, origin = 'https://www.youtube.com') {
  if (!isStr(rawHref)) return null;
  const fast = wt2FastPlainWatchTarget(rawHref, origin);
  if (fast) return fast;
  if (!rawHref.includes('/watch')) return null;
  const bounds = parseWatchPathBounds(rawHref, origin);
  if (bounds) {
    const { pathStart, pathEnd, q, h, len } = bounds;
    if (pathEnd - pathStart !== 6 || !rawHref.startsWith('/watch', pathStart)) return null;
    if (q === -1 || (h !== -1 && h < q)) return null;

    // Single-pass query scan for v, list, index, t, lc (fallback to URL only on % or +)
    const sEnd = h !== -1 ? h : len;
    const pctIdx = rawHref.indexOf('%', q + 1);
    const plusIdx = rawHref.indexOf('+', q + 1);
    const hasEncoded = (pctIdx !== -1 && pctIdx < sEnd) || (plusIdx !== -1 && plusIdx < sEnd);
    if (!hasEncoded) {
      let videoId = null;
      let playlistId = null;
      let idxRaw = null;
      let tRaw = null;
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
              videoId = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
            } else if (kc === 116 && tRaw === null) {
              tRaw = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
            }
          } else if (kLen === 2 && rawHref.charCodeAt(pos) === 108 && rawHref.charCodeAt(pos + 1) === 99) {
            return null; // ?lc=
          } else if (kLen === 4 && playlistId === null && rawHref.startsWith('list', pos)) {
            playlistId = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
          } else if (kLen === 5 && idxRaw === null && rawHref.startsWith('index', pos)) {
            idxRaw = eq !== -1 && eq < amp ? rawHref.slice(eq + 1, amp) : '';
          }
        }
        pos = amp + 1;
      }
      return buildWatchTarget(videoId, playlistId, idxRaw, tRaw);
    }
  }

  const url = parseOriginUrl(rawHref, origin);
  if (!url || url.pathname !== '/watch' || url.searchParams.has('lc')) return null;
  return buildWatchTarget(
    url.searchParams.get('v'),
    url.searchParams.get('list'),
    url.searchParams.get('index'),
    url.searchParams.get('t')
  );
}

function readAnchorWatchEndpoint(anchor) {
  if (!isObj(anchor)) return null;
  const direct =
    anchor.data?.navigationEndpoint?.watchEndpoint ||
    anchor.__data?.data?.navigationEndpoint?.watchEndpoint ||
    anchor._data?.watchEndpoint;
  if (isObj(direct)) return direct;
  if (isFn(anchor.closest)) {
    const host = anchor.closest(
      'ytd-video-preview, ytd-rich-item-renderer, ytd-rich-grid-media, ytd-compact-video-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-playlist-panel-video-renderer, yt-lockup-view-model'
    );
    const hostData = host?.data || host?.__data?.data || null;
    const hostEp =
      hostData?.navigationEndpoint?.watchEndpoint ||
      hostData?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint ||
      hostData?.content?.videoRenderer?.navigationEndpoint?.watchEndpoint ||
      hostData?.content?.lockupViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint;
    if (isObj(hostEp)) return hostEp;
  }
  return null;
}

export function extractWatchTargetFromAnchor(anchor, origin = 'https://www.youtube.com') {
  if (!isObj(anchor)) return null;
  const base = extractWatchTarget(anchor.href, origin);
  if (!base) return null;
  const ep = readAnchorWatchEndpoint(anchor);
  if (!ep || (ep.videoId && ep.videoId !== base.videoId)) {
    return base;
  }
  let { playlistId, playlistIndex, startTimeSecs } = base;
  let indexIsZeroBased = false;
  if (!playlistId && isStr(ep.playlistId) && ep.playlistId) {
    playlistId = ep.playlistId;
  }
  if (typeof ep.index === 'number' && Number.isFinite(ep.index)) {
    playlistIndex = ep.index;
    indexIsZeroBased = true;
  }
  if (!startTimeSecs && typeof ep.startTimeSeconds === 'number' && ep.startTimeSeconds > 0) {
    startTimeSecs = Math.floor(ep.startTimeSeconds);
  }
  const params = isStr(ep.params) && ep.params ? ep.params : null;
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
  if (!isStr(rawHref) || !rawHref.includes('/shorts/')) return null;
  const bounds = parseWatchPathBounds(rawHref, origin);
  if (bounds) {
    const { pathStart, pathEnd } = bounds;
    if (pathEnd - pathStart >= 19 && rawHref.startsWith('/shorts/', pathStart)) {
      const idStart = pathStart + 8;
      let idEnd = idStart;
      while (idEnd < pathEnd && wtIsShortsIdByte(rawHref.charCodeAt(idEnd))) idEnd += 1;
      const idLen = idEnd - idStart;
      if (idLen === 11 && (idEnd === pathEnd || rawHref.charCodeAt(idEnd) === 47)) {
        return rawHref.slice(idStart, idEnd);
      }
    }
    return null;
  }
  const url = parseOriginUrl(rawHref, origin);
  const m = url && SHORTS_PATH_RE.exec(url.pathname);
  return m ? m[1] : null;
}

function readAnchorShortsEndpoint(anchor) {
  if (!isObj(anchor)) return null;
  const pickEp = (obj) =>
    obj?.reelWatchEndpoint ||
    obj?.navigationEndpoint?.reelWatchEndpoint ||
    obj?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.entity?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.content?.shortsLockupViewModel?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.content?.reelItemRenderer?.navigationEndpoint?.reelWatchEndpoint ||
    obj?.shortsLockupViewModel?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    obj?.rendererContext?.commandContext?.onTap?.innertubeCommand?.reelWatchEndpoint ||
    null;

  const pickElEp = (el) => {
    if (!isObj(el)) return null;
    return (
      pickEp(el.data) ||
      pickEp(el.__data?.data) ||
      pickEp(el.polymerController?.data) ||
      pickEp(el.inst?.data) ||
      el._data?.reelWatchEndpoint ||
      null
    );
  };

  const direct = pickElEp(anchor);
  if (isObj(direct)) return direct;

  if (isFn(anchor.closest)) {
    const host = anchor.closest(
      'ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer, ytd-rich-item-renderer, yt-lockup-view-model, ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer'
    );
    const hostEp = pickElEp(host);
    if (isObj(hostEp)) return hostEp;
    if (host) {
      let cur = host.parentElement;
      for (let d = 0; d < 3 && cur; d++, cur = cur.parentElement) {
        const upEp = pickElEp(cur);
        if (isObj(upEp)) return upEp;
      }
      const nested = isFn(host.querySelector) ? host.querySelector('ytm-shorts-lockup-view-model, ytd-reel-item-renderer') : null;
      const nestedEp = pickElEp(nested);
      if (isObj(nestedEp)) return nestedEp;
    }
  }
  return null;
}

export function extractShortsTargetFromAnchor(anchor, origin = 'https://www.youtube.com') {
  if (!isObj(anchor)) return null;
  const urlVid = extractShortsId(anchor.href, origin);
  const ep = readAnchorShortsEndpoint(anchor);
  let videoId = urlVid;
  if (!videoId && isStr(anchor.href)) {
    const u = parseOriginUrl(anchor.href, origin);
    if (u && (u.pathname === '/shorts' || u.pathname === '/shorts/')) {
      if (isStr(ep?.videoId) && ep.videoId) {
        videoId = ep.videoId;
      }
    }
  }
  if (!videoId) return null;
  if (!ep || (ep.videoId && ep.videoId !== videoId)) {
    return { videoId, params: null, playerParams: null };
  }
  const sequenceParams = isStr(ep.sequenceParams) && ep.sequenceParams ? ep.sequenceParams : null;
  const out = {
    videoId,
    params: isStr(ep.params) && ep.params ? ep.params : null,
    playerParams: isStr(ep.playerParams) && ep.playerParams ? ep.playerParams : null,
  };
  if (sequenceParams) out.sequenceParams = sequenceParams;
  return out;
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
  const pn = url.pathname;
  if (pn.startsWith('/channel/')) {
    const chMatch = pn.match(BROWSE_CHANNEL_RE);
    if (chMatch) return { browseId: chMatch[1] };
  }
  return null;
}

export function extractBrowseTarget(rawHref, origin = 'https://www.youtube.com') {
  if (!isStr(rawHref)) return null;
  const bounds = parseWatchPathBounds(rawHref, origin);
  if (bounds) {
    const { pathStart, pathEnd, q, h, len } = bounds;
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

function scanGooglevideoOriginAt(rawText, suffixIdx) {
  let start = suffixIdx;
  const minStart = suffixIdx > 80 ? suffixIdx - 80 : 0;
  let hasUpper = false;
  while (start > minStart) {
    const c = rawText.charCodeAt(start - 1);
    if (!wtIsAsciiHostByte(c)) break;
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
  if (rawText.slice(p - 6, p - 1).toLowerCase() !== 'https') return null;
  const host = rawText.slice(start, suffixIdx + GOOGLEVIDEO_SUFFIX_LEN);
  return { host, hasUpper };
}

export function extractGooglevideoOrigins(rawText, limit = 2) {
  if (!rawText || !isStr(rawText) || limit <= 0) return [];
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
  if (targetSearch === '' && rawUrl === targetPath) return true;
  if (targetSearch !== '' && rawUrl.length === targetPath.length + targetSearch.length && rawUrl.startsWith(targetPath) && rawUrl.endsWith(targetSearch)) {
    return true;
  }
  try {
    const epUrl = new URL(rawUrl, origin);
    return normalizePathname(epUrl.pathname) === targetPath && epUrl.search === targetSearch;
  } catch {
    return false;
  }
}

function formatBrowseTarget(ep) {
  if (!isValidBrowseEndpoint(ep) || (ep.params != null && !isStr(ep.params))) return null;
  return ep.params ? { browseId: ep.browseId, params: ep.params } : { browseId: ep.browseId };
}

export function extractBrowseTargetFromInteractive(targetEl) {
  if (!targetEl || !isFn(targetEl.closest)) return null;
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
    return formatBrowseTarget(ep);
  }

  if (el.getAttribute?.('aria-selected') === 'true' || el.hasAttribute?.('selected') || el.selected === true) {
    return null;
  }
  const ep =
    el.data?.navigationEndpoint?.browseEndpoint ||
    el.__data?.data?.navigationEndpoint?.browseEndpoint;
  if (!isValidBrowseEndpoint(ep)) return null;
  if (!isStr(ep.params) || ep.params.length === 0) return null;
  return { browseId: ep.browseId, params: ep.params };
}

export function extractBrowseTargetFromAnchor(anchor, origin = 'https://www.youtube.com') {
  const rawHref = anchor?.href;
  if (!isStr(rawHref) || !rawHref) return null;

  let url = null;
  let targetPath = '';
  let targetSearch = '';
  const bounds = parseWatchPathBounds(rawHref, origin);
  if (bounds) {
    const { pathStart, pathEnd, q, h, len } = bounds;
    const pLen = pathEnd - pathStart;
    if (
      (pLen === 6 && rawHref.startsWith('/watch', pathStart)) ||
      (pLen >= 8 && rawHref.startsWith('/shorts/', pathStart))
    ) {
      return null;
    }
    const rawPath = pLen === 0 ? '/' : rawHref.slice(pathStart, pathEnd);
    targetPath = rawPath.includes('%')
      ? normalizePathname(rawPath)
      : rawPath.length > 1 && rawPath.charCodeAt(rawPath.length - 1) === 47
        ? rawPath.replace(/\/+$/, '') || '/'
        : rawPath;
    const sEnd = h !== -1 ? h : len;
    targetSearch = q !== -1 && (h === -1 || q < h) && sEnd > q + 1 ? rawHref.slice(q, sEnd) : '';
  } else {
    url = parseOriginUrl(rawHref, origin);
    if (!url) return null;
    if (url.pathname === '/watch' || url.pathname.startsWith('/shorts/')) return null;
    targetPath = normalizePathname(url.pathname);
    targetSearch = url.search;
  }

  const acceptEp = (ep, requireCanonicalMatch, navEp = null) => {
    const target = formatBrowseTarget(ep);
    if (!target) return null;
    const metaUrl = navEp?.commandMetadata?.webCommandMetadata?.url;
    if (isStr(metaUrl) && metaUrl && !urlMatchesTarget(metaUrl, targetPath, targetSearch, origin)) {
      return null;
    }
    if (isStr(ep.canonicalBaseUrl) && ep.canonicalBaseUrl) {
      if (!urlMatchesTarget(ep.canonicalBaseUrl, targetPath, targetSearch, origin)) {
        return null;
      }
    } else if (requireCanonicalMatch) {
      return null;
    }
    return target;
  };

  const directNav = anchor.data?.navigationEndpoint;
  const polyNav = anchor.__data?.data?.navigationEndpoint;
  const wizNav = anchor._data;
  const direct =
    acceptEp(directNav?.browseEndpoint, false, directNav) ||
    acceptEp(polyNav?.browseEndpoint, false, polyNav) ||
    acceptEp(wizNav?.browseEndpoint, true, wizNav);
  if (direct) return direct;

  if (isFn(anchor.closest)) {
    const guideHost = anchor.closest('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer');
    const guideNav = guideHost?.data?.navigationEndpoint || guideHost?.__data?.data?.navigationEndpoint;
    const guideTarget = acceptEp(guideNav?.browseEndpoint, false, guideNav);
    if (guideTarget) return guideTarget;

    const chanHost = anchor.closest('ytd-video-owner-renderer, ytd-channel-name, ytd-channel-renderer');
    const chanData = chanHost?.data || chanHost?.__data?.data || null;
    const chanNav =
      chanData?.navigationEndpoint ||
      chanData?.channelName?.runs?.[0]?.navigationEndpoint ||
      chanData?.title?.runs?.[0]?.navigationEndpoint ||
      anchor.__dataHost?.data?.navigationEndpoint ||
      null;
    const chanTarget = acceptEp(chanNav?.browseEndpoint, true, chanNav);
    if (chanTarget) return chanTarget;

    const lockupHost = anchor.closest('yt-lockup-metadata-view-model, yt-lockup-view-model');
    const lockupData = lockupHost?.data || lockupHost?.__data?.data || null;
    const lockupNav =
      lockupData?.image?.decoratedAvatarViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand ||
      lockupData?.metadata?.lockupMetadataViewModel?.image?.decoratedAvatarViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand ||
      lockupData?.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[0]?.text?.commandRuns?.[0]?.onTap?.innertubeCommand ||
      lockupData?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[0]?.text?.commandRuns?.[0]?.onTap?.innertubeCommand ||
      null;
    const lockupTarget = acceptEp(lockupNav?.browseEndpoint, true, lockupNav);
    if (lockupTarget) return lockupTarget;
  }

  return url ? extractBrowseTargetFromUrl(url) : extractBrowseTarget(rawHref, origin);
}
