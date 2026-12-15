import { isFn, isStr } from './primitives.js';
import { extractCurrentVideoId } from '../dom-helpers.js';

export const SEEK_KEY_CODES = new Set([
  'ArrowLeft', 'ArrowRight', 'KeyJ', 'KeyL', 'Home', 'End',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
]);

export const SEEK_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'j', 'J', 'l', 'L', 'Home', 'End',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

export function isShortsHref(href) {
  return isStr(href) && href.includes('/shorts/');
}

export function unwrapTextNode(n) {
  return n && n.nodeType === 3 ? n.parentElement : n;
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
