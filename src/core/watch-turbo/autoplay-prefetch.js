import { extractCurrentVideoId, isEditableTarget, isFn, onSharedEvent } from '../dom-helpers.js';
import { extractWatchTargetFromAnchor } from './extractors.js';

const AUTOPLAY_PREFETCH_LEAD_SECS = 18;
const AUTOPLAY_MIN_DURATION_SECS = 15;
const AUTOPLAY_CHECK_INTERVAL_MS = 2000;

function findNextPlaylistAnchor(doc) {
  for (let s = doc.querySelector?.('ytd-playlist-panel-video-renderer[selected]')?.nextElementSibling; s; s = s.nextElementSibling) {
    if (s.tagName === 'YTD-PLAYLIST-PANEL-VIDEO-RENDERER') {
      const a = s.querySelector?.('a[href*="/watch?v="]');
      if (a?.href) return a;
    }
  }
  return null;
}

function isAutoplayEnabled(win, doc) {
  if (win?.location?.search?.includes('list=')) {
    if (findNextPlaylistAnchor(doc)) return true;
  }
  const toggle = doc?.querySelector?.('.ytp-autonav-toggle-button');
  if (!toggle) return false;
  return toggle.getAttribute?.('aria-checked') === 'true';
}

function findNextWatchTarget(win, doc) {
  if (!isFn(doc?.querySelector)) return null;
  const origin = win?.location?.origin || 'https://www.youtube.com';
  const curVid = extractCurrentVideoId(win?.location?.href);
  const candidates = [
    win?.location?.search?.includes('list=') ? findNextPlaylistAnchor(doc) : null,
    doc.querySelector('.ytp-autonav-endscreen-link-container[href*="/watch?v="]'),
    doc.querySelector('.ytp-next-button[href*="/watch?v="]'),
  ];
  for (let i = 0; i < candidates.length; i++) {
    const target = candidates[i] && extractWatchTargetFromAnchor(candidates[i], origin);
    if (target?.videoId && target.videoId !== curVid) return target;
  }
  return null;
}

export function attachAutoplayPrefetch(ctx, rt, pf) {
  const { win, doc, config } = ctx;
  if (!doc || !isFn(doc.addEventListener)) {
    return { reset() {} };
  }

  let lastCheckAt = 0;
  let lastPrefetchedPair = '';

  function prefetchNextWatch({ urgent = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch) return false;
    if (win.location?.pathname !== '/watch') return false;
    if (!urgent && (doc.hidden === true || win.navigator?.connection?.saveData === true)) {
      return false;
    }
    if (!urgent && !isAutoplayEnabled(win, doc)) {
      return false;
    }
    const curVid = extractCurrentVideoId(win.location?.href);
    const target = findNextWatchTarget(win, doc);
    if (!target || !target.videoId) return false;
    const pairKey = `${curVid || ''}>${target.videoId}:${target.playlistId || ''}:${target.playlistIndex ?? ''}`;
    if (!urgent && pairKey === lastPrefetchedPair) return false;
    lastPrefetchedPair = pairKey;
    ctx.onWarmMediaOrigin?.();
    ctx.onWatchTargetHint?.(target.videoId);
    if (rt.isStream()) {
      pf.getWatch(target, { urgent });
      rt.onAutoplayTarget?.(target);
    } else {
      pf.next(target, { eager: urgent, urgent });
    }
    return true;
  }

  onSharedEvent(
    doc,
    'timeupdate',
    (ev) => {
      if (!config.enabled || !config.warpWatchPrefetch) return;
      if (win.location?.pathname !== '/watch') return;
      if (rt.isVideoLoading?.()) return;
      const now = Date.now();
      if (now - lastCheckAt < AUTOPLAY_CHECK_INTERVAL_MS) return;
      lastCheckAt = now;
      if (rt.isAuthStale?.()) {
        rt.refreshAuth?.({ force: true });
      }
      const video = ev?.target;
      if (
        !video ||
        video.tagName !== 'VIDEO' ||
        video.paused ||
        video.ended ||
        (typeof video.readyState === 'number' && video.readyState < 3)
      ) {
        return;
      }
      if (video.closest?.('#inline-preview-player')) return;
      const dur = video.duration;
      const cur = video.currentTime;
      if (!Number.isFinite(dur) || !Number.isFinite(cur) || dur < AUTOPLAY_MIN_DURATION_SECS) return;
      const remaining = dur - cur;
      if (remaining > 0 && remaining <= AUTOPLAY_PREFETCH_LEAD_SECS) {
        prefetchNextWatch({ urgent: false });
      }
    },
    { passive: true, capture: true }
  );

  onSharedEvent(
    doc,
    'keydown',
    (ev) => {
      if (!config.enabled || !config.warpWatchPrefetch) return;
      if (!ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return;
      if (ev.code !== 'KeyN' && ev.key !== 'N' && ev.key !== 'n') return;
      if (isEditableTarget(ev.target)) return;
      prefetchNextWatch({ urgent: true });
    },
    { passive: true, capture: true }
  );

  return {
    reset() {
      lastCheckAt = 0;
      lastPrefetchedPair = '';
    },
  };
}
