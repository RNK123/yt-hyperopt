import { isStr } from '../dom-helpers.js';

export const GOOGLEVIDEO_SUFFIX = '.googlevideo.com';
export const GOOGLEVIDEO_SUFFIX_LEN = GOOGLEVIDEO_SUFFIX.length;
export const GOOGLEVIDEO_CI_RE = /\.googlevideo\.com/gi;
export const MAX_GET_WATCH_CACHE_BYTES = 8 * 1024 * 1024;
export const MAX_GET_WATCH_TOTAL_CACHE_BYTES = 6 * 1024 * 1024;
export const MAX_GET_WATCH_CACHE_ENTRIES = 6;
export const GET_WATCH_CACHE_TTL_MS = 180_000;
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
  'yt-lockup-view-model, ytd-compact-video-renderer, ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-playlist-panel-video-renderer';
export const WT_CARD_ACTION_BLOCK_SELECTOR =
  'button, yt-icon-button, ytd-menu-renderer, ytd-thumbnail-overlay-toggle-button-renderer, [role="button"]';
export const WT_EXPLICIT_HOME_TTL_MS = 150_000;
export const WT_EXPLICIT_SUBS_TTL_MS = 75_000;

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
