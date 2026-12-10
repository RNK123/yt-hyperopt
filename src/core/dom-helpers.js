import { isFn, isObj, isStr } from './dom-helpers/primitives.js';

export * from './dom-helpers/primitives.js';
export * from './dom-helpers/events.js';

export const isMediaPath = (p) => p === '/watch' || p.startsWith('/shorts/') || p.startsWith('/live/');
export const isChannelPath = (p) => p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/');

export function isShortsHref(href) {
  return isStr(href) && href.includes('/shorts/');
}

export function isGooglevideoHost(hostname) {
  return hostname === 'googlevideo.com' || hostname.endsWith('.googlevideo.com');
}

export function getRequestUrl(input) {
  if (isStr(input)) return input;
  if (isObj(input)) return input.url || input.href || '';
  return '';
}

export function getUrlHostname(urlStr) {
  if (!urlStr || !isStr(urlStr)) return '';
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
    if (c === 47 || c === 63 || c === 35 || c === 58) { end = i; break; }
    if (c === 64) { lastAt = i; hasUpper = false; }
    else if (c >= 65 && c <= 90) hasUpper = true;
  }
  if (lastAt >= start) start = lastAt + 1;
  const host = urlStr.slice(start, end);
  return hasUpper ? host.toLowerCase() : host;
}

export function isNonNavigableRawHref(rawHref) {
  if (rawHref === null || rawHref === undefined) return false;
  if (isStr(rawHref) && rawHref.length > 0) {
    const c0 = rawHref.charCodeAt(0);
    if (c0 > 32 && c0 < 127 && c0 !== 35 && c0 !== 106 && c0 !== 74) return false;
  }
  const trimmed = String(rawHref).trim();
  return !trimmed || trimmed.charCodeAt(0) === 35 || /^javascript:/i.test(trimmed);
}

const YTI_PREFIX = '/youtubei/v1/';
const YTI_PREFIX_LEN = YTI_PREFIX.length;

function dhFindUrlPathStart(urlStr, end) {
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
  if (!urlStr || !isStr(urlStr)) return null;
  const q = urlStr.indexOf('?');
  const h = urlStr.indexOf('#');
  const end = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : urlStr.length;
  const pathStart = dhFindUrlPathStart(urlStr, end);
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
  let pos = searchStr.charCodeAt(0) === 63 ? 1 : 0;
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
        if (raw.includes('%') || raw.includes('+')) return undefined;
        return raw;
      }
    }
    pos = amp + 1;
  }
  return null;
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

export function parseTimeParamSeconds(raw) {
  if (!raw || !isStr(raw)) return null;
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
      total += num * 3600; num = 0; hasDigits = false; stage = 1;
    } else if (hasDigits && (c === 109 || c === 77) && stage < 2) {
      total += num * 60; num = 0; hasDigits = false; stage = 2;
    } else if (hasDigits && (c === 115 || c === 83) && stage < 3 && i === len - 1) {
      total += num; num = 0; hasDigits = false; stage = 3;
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

export function parseNavigableSameOriginUrl(anchor, win) {
  if (!anchor || anchor.target === '_blank' || anchor.hasAttribute?.('download')) return null;
  if (anchor.getAttribute?.('role') === 'button') return null;
  if (isNonNavigableRawHref(anchor.getAttribute?.('href'))) return null;

  let targetUrl;
  try { targetUrl = new URL(anchor.href, win.location.href); } catch { return null; }

  if (targetUrl.origin !== win.location.origin) return null;
  if (targetUrl.pathname === win.location.pathname && targetUrl.search === win.location.search) return null;

  if (targetUrl.pathname === '/watch' && win.location.pathname === '/watch') {
    const curUrl = new URL(win.location.href);
    const targetVid = extractCurrentVideoId(targetUrl.href);
    if (
      targetVid &&
      targetVid === extractCurrentVideoId(curUrl.href) &&
      targetUrl.searchParams.get('list') === curUrl.searchParams.get('list')
    ) {
      return null;
    }
  }
  return targetUrl;
}

export const PLAYER_EXCLUDE_SELECTOR =
  '#movie_player, #shorts-player, .html5-video-player, .ytp-tooltip-bg, .ytp-cued-thumbnail-overlay-image, ytd-reel-video-renderer .player-wrapper, ytd-reel-video-renderer-cow .player-wrapper, .reel-video-in-sequence-new';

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

function dhQueryFirst(doc, selectors) {
  if (!isFn(doc?.querySelector)) return null;
  for (let i = 0; i < selectors.length; i++) {
    const el = doc.querySelector(selectors[i]);
    if (el) return el;
  }
  return null;
}

function dhQueryScopedVideo(doc, id, sel) {
  const el = doc?.getElementById?.(id);
  return el ? el.querySelector?.(sel) : doc?.querySelector?.(`#${id} ${sel}`);
}

export function getPrimaryPlayer(doc, href) {
  if (!doc) return null;
  if (isShortsHref(href)) return dhQueryFirst(doc, SHORTS_PLAYER_SELECTORS);

  const moviePlayer = doc.getElementById?.('movie_player') || doc.querySelector?.('#movie_player');
  if (moviePlayer) return moviePlayer;

  if (isFn(doc.querySelectorAll)) {
    const players = doc.querySelectorAll('.html5-video-player');
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p || p.id === 'inline-preview-player' || p.id === 'shorts-player') continue;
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
  if (isFn(doc.querySelector) || isFn(doc.getElementById)) {
    const main = dhQueryScopedVideo(doc, 'movie_player', 'video.html5-main-video');
    if (isActiveVideo(main)) return main;
    const shorts = dhQueryScopedVideo(doc, 'shorts-player', 'video');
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
    if (v.closest?.('#movie_player, #shorts-player, ytd-reel-video-renderer[is-active], ytd-shorts')) return v;
    if (v.classList?.contains?.('html5-main-video')) return v;
    if (!best || (v.videoWidth || 0) > (best.videoWidth || 0)) best = v;
  }
  return best || previewFallback;
}

export function findActiveOrPrimaryVideo(doc, href) {
  if (isShortsHref(href)) {
    const shortsVideo = dhQueryFirst(doc, SHORTS_VIDEO_SELECTORS);
    if (shortsVideo) return shortsVideo;
  } else {
    const movieVideo = dhQueryScopedVideo(doc, 'movie_player', 'video.html5-main-video');
    if (movieVideo) return movieVideo;
  }
  return (
    findPlayingVideo(doc) ||
    doc?.querySelector?.('video.html5-main-video') ||
    doc?.querySelector?.('video') ||
    null
  );
}
