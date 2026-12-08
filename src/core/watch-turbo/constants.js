export const COMMENT_CMD_G_RE = /"continuationCommand"\s*:\s*\{[^{}]*"token"\s*:\s*"([^"]+)"/g;
export const COMMENT_CMD_RE = /"continuationCommand"\s*:\s*\{[^{}]*"token"\s*:\s*"([^"]+)"/;
export const TOKEN_FALLBACK_RE = /"token"\s*:\s*"([^"]+)"/;
export const AVATAR_RE = /https:\/\/yt3\.ggpht\.com\/[^"]+/;
export const THUMB_RE = /https:\/\/i\.ytimg\.com\/vi(?:_webp)?\/[^"]+/g;

export const GOOGLEVIDEO_SUFFIX = '.googlevideo.com';
export const GOOGLEVIDEO_SUFFIX_LEN = GOOGLEVIDEO_SUFFIX.length;
export const GOOGLEVIDEO_CI_RE = /\.googlevideo\.com/gi;
export const MAX_GET_WATCH_CACHE_BYTES = 8 * 1024 * 1024;
export const MAX_GET_WATCH_TOTAL_CACHE_BYTES = 12 * 1024 * 1024;
export const MAX_GET_WATCH_CACHE_ENTRIES = 10;
export const GET_WATCH_CACHE_TTL_MS = 180_000;
export const MAX_GET_WATCH_SCAN_BYTES = 4 * 1024 * 1024;
export const STARTUP_CLONE_SCAN_BYTES = 65_536;
export const STATIONARY_HOVER_GUARD_MS = 200;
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
export const FASTCLICK_BLOCK_SELECTOR =
  'button, [role="button"], [role="menu"], [role="menuitem"], input, textarea, select, tp-yt-paper-dialog, ytd-popup-container, #menu, #action-menu, #reorder, .ytp-chrome-bottom, .ytp-popup, .ytp-videowall-still, .ytp-modern-videowall-still, .ytp-ce-element, .ytp-autonav-endscreen-link-container, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, .yt-core-attributed-string__link';
export const SEARCH_FORM_SELECTOR = 'yt-searchbox form, ytd-searchbox form, form[action="/results"]';

export const SAFE_HEADERS = new Set([
  'authorization',
  'x-goog-authuser',
  'x-goog-pageid',
  'x-goog-visitor-id',
  'x-youtube-client-name',
  'x-youtube-client-version',
  'x-youtube-bootstrap-logged-in',
  'x-origin',
]);

export function parseOriginUrl(rawHref, origin) {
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

export function isValidBrowseEndpoint(ep) {
  return Boolean(
    ep && typeof ep.browseId === 'string' && ep.browseId && !LOCAL_ONLY_BROWSE_IDS.has(ep.browseId)
  );
}

export function getBrowseCacheKey(browseId, params) {
  if (!browseId || typeof browseId !== 'string') return null;
  if (params === undefined || params === null || params === '') return browseId;
  if (typeof params !== 'string') return null;
  return `${browseId}::${params}`;
}
