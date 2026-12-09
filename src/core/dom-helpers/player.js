import { isFn } from './primitives.js';
import { isShortsHref } from './url.js';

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

function queryFirstSelector(doc, selectors) {
  if (!isFn(doc?.querySelector)) return null;
  for (let i = 0; i < selectors.length; i++) {
    const el = doc.querySelector(selectors[i]);
    if (el) return el;
  }
  return null;
}

export function getPrimaryPlayer(doc, href) {
  if (!doc) return null;
  if (isShortsHref(href)) {
    return queryFirstSelector(doc, SHORTS_PLAYER_SELECTORS);
  }

  const moviePlayer = doc.getElementById?.('movie_player') || doc.querySelector?.('#movie_player');
  if (moviePlayer) return moviePlayer;

  if (isFn(doc.querySelectorAll)) {
    const players = doc.querySelectorAll('.html5-video-player');
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p) continue;
      if (p.id === 'inline-preview-player' || p.id === 'shorts-player') continue;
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
    const mp = doc.getElementById?.('movie_player');
    const main = mp ? mp.querySelector?.('video.html5-main-video') : doc.querySelector?.('#movie_player video.html5-main-video');
    if (isActiveVideo(main)) return main;
    const sp = doc.getElementById?.('shorts-player');
    const shorts = sp ? sp.querySelector?.('video') : doc.querySelector?.('#shorts-player video');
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
    if (v.closest?.('#movie_player, #shorts-player, ytd-reel-video-renderer[is-active], ytd-shorts')) {
      return v;
    }
    if (v.classList?.contains?.('html5-main-video')) return v;
    if (!best || (v.videoWidth || 0) > (best.videoWidth || 0)) {
      best = v;
    }
  }
  return best || previewFallback;
}

export function findActiveOrPrimaryVideo(doc, href) {
  if (isShortsHref(href)) {
    const shortsVideo = queryFirstSelector(doc, SHORTS_VIDEO_SELECTORS);
    if (shortsVideo) return shortsVideo;
  } else {
    const mp = doc?.getElementById?.('movie_player');
    const movieVideo = mp
      ? mp.querySelector?.('video.html5-main-video')
      : doc?.querySelector?.('#movie_player video.html5-main-video');
    if (movieVideo) return movieVideo;
  }
  return (
    findPlayingVideo(doc) ||
    doc?.querySelector?.('video.html5-main-video') ||
    doc?.querySelector?.('video') ||
    null
  );
}
