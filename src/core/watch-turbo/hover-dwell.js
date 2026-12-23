import { isFn, isStr } from '../dom-helpers.js';
import { WT_VIDEO_PREVIEW_SELECTOR } from './constants.js';

const WT_CARD_TAGS = new Set([
  'YT-LOCKUP-VIEW-MODEL',
  'YTD-COMPACT-VIDEO-RENDERER',
  'YTD-RICH-ITEM-RENDERER',
  'YTD-RICH-GRID-MEDIA',
  'YTD-VIDEO-RENDERER',
  'YTD-GRID-VIDEO-RENDERER',
  'YTD-PLAYLIST-PANEL-VIDEO-RENDERER',
  'YTD-REEL-ITEM-RENDERER',
  'YTM-SHORTS-LOCKUP-VIEW-MODEL',
  'YTM-SHORTS-LOCKUP-VIEW-MODEL-V2',
]);

function wtHasCardClass(el) {
  const cl = el.classList;
  if (!cl || cl.length === 0) return false;
  return (
    cl.contains('ytLockupViewModel') ||
    cl.contains('ytLockupViewModelHost') ||
    cl.contains('yt-lockup-view-model') ||
    cl.contains('yt-lockup-view-model-wiz')
  );
}

function wtIsPlayerControlNode(el) {
  const id = el.id;
  if (id === 'fullscreen-button-shape' || id === 'ytho-shorts-fs-btn' || id === 'ytho-shorts-fs-wrap') return true;
  const cl = el.classList;
  if (!cl || cl.length === 0) return false;
  return (
    cl.contains('ytp-progress-bar-container') ||
    cl.contains('ytp-progress-bar') ||
    cl.contains('ytp-fullscreen-button') ||
    cl.contains('ytdShortsPlayerControlsFullscreenButtonShape')
  );
}

export function wtWalkAncestors(target) {
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el) return null;
  const hasTag = typeof el.tagName === 'string';
  const hasClosest = isFn(el.closest);
  if (!hasTag && !hasClosest) return null;

  let directAnchor = null;
  let preview = null;
  let previewHost = null;
  let logoHost = null;
  let guideHost = null;
  let card = null;
  let cardActionBlocked = false;
  let playerControl = false;
  let reachedDocRoot = false;

  if (hasTag) {
    let cur = el;
    while (cur) {
      const tag = cur.tagName;
      if (tag === 'HTML' || tag === 'BODY') {
        if (tag === 'HTML') reachedDocRoot = true;
      } else {
        if (!directAnchor && tag === 'A' && (isFn(cur.hasAttribute) ? cur.hasAttribute('href') : Boolean(cur.href))) {
          directAnchor = cur;
        }
        if (tag === 'YTD-VIDEO-PREVIEW') {
          if (!preview) preview = cur;
          if (!previewHost) previewHost = cur;
        } else if (!preview && cur.id === 'inline-preview-player') {
          preview = cur;
        }
        if (!logoHost && tag === 'YTD-TOPBAR-LOGO-RENDERER') {
          logoHost = cur;
          break;
        }
        if (!guideHost && (tag === 'YTD-GUIDE-ENTRY-RENDERER' || tag === 'YTD-MINI-GUIDE-ENTRY-RENDERER')) {
          guideHost = cur;
          break;
        }
        if (
          !cardActionBlocked &&
          (tag === 'BUTTON' ||
            tag === 'YT-ICON-BUTTON' ||
            tag === 'YTD-MENU-RENDERER' ||
            tag === 'YTD-THUMBNAIL-OVERLAY-TOGGLE-BUTTON-RENDERER' ||
            (isFn(cur.hasAttribute)
              ? cur.hasAttribute('role') && cur.getAttribute('role') === 'button'
              : isFn(cur.getAttribute) && cur.getAttribute('role') === 'button'))
        ) {
          cardActionBlocked = true;
        }
        if (!card && (WT_CARD_TAGS.has(tag) || wtHasCardClass(cur))) {
          card = cur;
        }
        if (!playerControl && !card && wtIsPlayerControlNode(cur)) {
          playerControl = true;
        }
        if (tag === 'YTD-APP') {
          reachedDocRoot = true;
          break;
        }
      }
      cur = cur.parentElement || null;
    }
  }

  return {
    el,
    directAnchor,
    preview,
    previewHost,
    logoHost,
    guideHost,
    card,
    cardActionBlocked,
    playerControl,
    usedFallback: !reachedDocRoot && hasClosest,
  };
}

export function wtResolveAnchorFromWalk(walk, includePreview = false, preResolvedDirect = undefined) {
  if (!walk) return null;
  const direct = preResolvedDirect !== undefined ? preResolvedDirect : walk.directAnchor;
  if (direct) return direct;

  if (includePreview && walk.preview) {
    const host = walk.previewHost || walk.preview;
    if (isFn(host.querySelector)) {
      const a = host.querySelector('a#media-container-link[href], a[href*="/watch?v="], a[href]');
      if (a) return a;
    }
  }
  if (walk.logoHost && isFn(walk.logoHost.querySelector)) {
    const a = walk.logoHost.querySelector('a#logo[href], a[href="/"]');
    if (a) return a;
  }
  if (walk.guideHost && isFn(walk.guideHost.querySelector)) {
    const a = walk.guideHost.querySelector('a#endpoint[href], a[href]');
    if (a) return a;
  }
  if (!walk.usedFallback) return null;

  const el = walk.el;
  const fallbackDirect = preResolvedDirect !== undefined ? preResolvedDirect : el.closest('a[href]');
  if (fallbackDirect) return fallbackDirect;
  if (includePreview) {
    const preview = el.closest(WT_VIDEO_PREVIEW_SELECTOR);
    if (preview) {
      const host = preview.closest?.('ytd-video-preview') || preview;
      if (isFn(host.querySelector)) {
        const a = host.querySelector('a#media-container-link[href], a[href*="/watch?v="], a[href]');
        if (a) return a;
      }
    }
  }
  const logoHost = el.closest('ytd-topbar-logo-renderer');
  if (logoHost && isFn(logoHost.querySelector)) {
    return logoHost.querySelector('a#logo[href], a[href="/"]');
  }
  const guideHost = el.closest('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer');
  if (guideHost && isFn(guideHost.querySelector)) {
    return guideHost.querySelector('a#endpoint[href], a[href]');
  }
  return null;
}

export function wtClosestAnchor(target, includePreview = false, preResolvedDirect = undefined) {
  const walk = wtWalkAncestors(target);
  return wtResolveAnchorFromWalk(walk, includePreview, preResolvedDirect);
}

export function wtExtractPreviewWatchTargetFromWalk(walk, lastHover = null) {
  if (!walk) return null;
  let preview = walk.preview;
  let host = walk.previewHost || preview;
  if (!preview && walk.usedFallback) {
    preview = walk.el.closest(WT_VIDEO_PREVIEW_SELECTOR);
    if (preview) host = preview.closest?.('ytd-video-preview') || preview;
  }
  if (!preview) return null;
  const data = host.data || host.__data?.data || preview.data || preview.__data?.data || null;
  const we =
    data?.navigationEndpoint?.watchEndpoint ||
    data?.videoPreview?.navigationEndpoint?.watchEndpoint ||
    null;
  const vid = (isStr(we?.videoId) && we.videoId) || (isStr(data?.videoId) && data.videoId) || null;
  if (vid) {
    return {
      videoId: vid,
      playlistId: (isStr(we?.playlistId) && we.playlistId) || null,
      playlistIndex: typeof we?.index === 'number' && Number.isFinite(we.index) ? we.index : null,
      startTimeSecs: typeof we?.startTimeSeconds === 'number' && we.startTimeSeconds > 0 ? Math.floor(we.startTimeSeconds) : null,
      indexIsZeroBased: typeof we?.index === 'number',
    };
  }
  if (lastHover && lastHover.target?.videoId && Date.now() - lastHover.ts < 10_000) {
    return lastHover.target;
  }
  return null;
}

export function wtExtractPreviewWatchTarget(target, lastHover = null) {
  const walk = wtWalkAncestors(target);
  return wtExtractPreviewWatchTargetFromWalk(walk, lastHover);
}
