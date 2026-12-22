import { isObj, isStr } from './dom-helpers/primitives.js';

export * from './dom-helpers/primitives.js';
export * from './dom-helpers/events.js';
export * from './dom-helpers/deferred-utils.js';

export const isShortsPath = (p) => isStr(p) && (p === '/shorts' || p.startsWith('/shorts/'));
export const isMediaPath = (p) => p === '/watch' || p.startsWith('/shorts/') || p.startsWith('/live/');
export const isChannelPath = (p) => p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/');

export function isGooglevideoHost(hostname) {
  return hostname === 'googlevideo.com' || hostname.endsWith('.googlevideo.com');
}

export function isStaticCdnOrigin(url) {
  return (
    url.startsWith('https://i.ytimg.com/') ||
    url.startsWith('https://yt3.ggpht.com/') ||
    url.startsWith('https://fonts.gstatic.com/') ||
    url.startsWith('https://www.gstatic.com/')
  );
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
