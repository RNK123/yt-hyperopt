import { isObj, isStr } from './primitives.js';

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
    if (c === 47 || c === 63 || c === 35 || c === 58) {
      end = i;
      break;
    }
    if (c === 64) {
      lastAt = i;
      hasUpper = false;
    } else if (c >= 65 && c <= 90) {
      hasUpper = true;
    }
  }
  if (lastAt >= start) start = lastAt + 1;
  const host = urlStr.slice(start, end);
  return hasUpper ? host.toLowerCase() : host;
}

export function isNonNavigableRawHref(rawHref) {
  if (rawHref === null || rawHref === undefined) return false;
  const trimmed = String(rawHref).trim();
  return !trimmed || trimmed.charCodeAt(0) === 35 || /^javascript:/i.test(trimmed);
}

const YTI_PREFIX = '/youtubei/v1/';
const YTI_PREFIX_LEN = YTI_PREFIX.length;

function findUrlPathStart(urlStr, end) {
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
  const pathStart = findUrlPathStart(urlStr, end);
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
  const startOffset = searchStr.charCodeAt(0) === 63 ? 1 : 0;
  let pos = startOffset;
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

export function extractCurrentVideoId(href, baseOrigin) {
  if (!href || !isStr(href)) return null;
  const hasWatch = href.includes('/watch');
  const hasShorts = !hasWatch && href.includes('/shorts/');
  const hasLive = !hasWatch && !hasShorts && href.includes('/live/');
  if (!hasWatch && !hasShorts && !hasLive) return null;

  const c0 = href.charCodeAt(0);
  if ((c0 === 47 && href.charCodeAt(1) !== 47 && baseOrigin) || c0 === 104 || c0 === 72) {
    let pathStart = 0;
    if (c0 !== 47) {
      const sep = href.indexOf('://');
      pathStart = sep !== -1 ? href.indexOf('/', sep + 3) : -1;
    }
    if (pathStart !== -1 && !href.includes('/.', pathStart)) {
      const len = href.length;
      const q = href.indexOf('?', pathStart);
      const h = href.indexOf('#', pathStart);
      const pathEnd = q !== -1 ? (h !== -1 && h < q ? h : q) : h !== -1 ? h : len;
      const pathLen = pathEnd - pathStart;
      if (pathLen === 6 && href.startsWith('/watch', pathStart)) {
        if (q === -1 || (h !== -1 && h < q)) return null;
        const searchEnd = h !== -1 ? h : len;
        const fastV = extractQueryParamFast(href.slice(q, searchEnd), 'v');
        if (fastV !== undefined) return fastV;
      } else if (
        (pathLen > 8 && href.startsWith('/shorts/', pathStart)) ||
        (pathLen > 6 && href.startsWith('/live/', pathStart))
      ) {
        const idStart = pathStart + (href.charCodeAt(pathStart + 1) === 115 ? 8 : 6);
        const slash = href.indexOf('/', idStart);
        const idEnd = slash !== -1 && slash < pathEnd ? slash : pathEnd;
        const id = href.slice(idStart, idEnd);
        if (!id.includes('%')) return id || null;
      } else if (pathLen > 0) {
        return null;
      }
    }
  }

  let u;
  try {
    u = baseOrigin ? new URL(href, baseOrigin) : new URL(href);
  } catch {
    return null;
  }
  if (u.pathname === '/watch') {
    return u.searchParams.get('v');
  }
  if (u.pathname.startsWith('/shorts/')) {
    return u.pathname.slice('/shorts/'.length).split('/')[0] || null;
  }
  if (u.pathname.startsWith('/live/')) {
    return u.pathname.slice('/live/'.length).split('/')[0] || null;
  }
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
      total += num * 3600;
      num = 0;
      hasDigits = false;
      stage = 1;
    } else if (hasDigits && (c === 109 || c === 77) && stage < 2) {
      total += num * 60;
      num = 0;
      hasDigits = false;
      stage = 2;
    } else if (hasDigits && (c === 115 || c === 83) && stage < 3 && i === len - 1) {
      total += num;
      num = 0;
      hasDigits = false;
      stage = 3;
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

  const rawHref = anchor.getAttribute?.('href');
  if (isNonNavigableRawHref(rawHref)) {
    return null;
  }

  let targetUrl;
  try {
    targetUrl = new URL(anchor.href, win.location.href);
  } catch {
    return null;
  }

  if (targetUrl.origin !== win.location.origin) return null;
  if (targetUrl.pathname === win.location.pathname && targetUrl.search === win.location.search) {
    return null;
  }

  if (targetUrl.pathname === '/watch' && win.location.pathname === '/watch') {
    const curUrl = new URL(win.location.href);
    const targetVid = extractCurrentVideoId(targetUrl.href);
    const curVid = extractCurrentVideoId(curUrl.href);
    if (
      targetVid &&
      targetVid === curVid &&
      targetUrl.searchParams.get('list') === curUrl.searchParams.get('list')
    ) {
      return null;
    }
  }

  return targetUrl;
}
