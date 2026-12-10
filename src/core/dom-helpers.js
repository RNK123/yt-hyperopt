import { isFn, isObj, isStr } from './dom-helpers/primitives.js';

export * from './dom-helpers/primitives.js';
export * from './dom-helpers/events.js';
export * from './dom-helpers/deferred-utils.js';

export const isMediaPath = (p) => p === '/watch' || p.startsWith('/shorts/') || p.startsWith('/live/');
export const isChannelPath = (p) => p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/');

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

export const PLAYER_EXCLUDE_SELECTOR =
  '#movie_player, #shorts-player, .html5-video-player, .ytp-tooltip-bg, .ytp-cued-thumbnail-overlay-image, ytd-reel-video-renderer .player-wrapper, ytd-reel-video-renderer-cow .player-wrapper, .reel-video-in-sequence-new';
