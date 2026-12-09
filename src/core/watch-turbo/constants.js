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
