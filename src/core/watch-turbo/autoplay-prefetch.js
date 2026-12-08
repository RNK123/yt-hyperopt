import { extractCurrentVideoId, onSharedEvent } from '../dom-helpers.js';
import { extractWatchTargetFromAnchor } from './extractors.js';

function isEditableTarget(el) {
  if (!el || typeof el !== 'object') return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return Boolean(typeof el.closest === 'function' && el.closest('[contenteditable="true"]'));
}

const AUTOPLAY_PREFETCH_LEAD_SECS = 18;
const AUTOPLAY_MIN_DURATION_SECS = 15;
const AUTOPLAY_CHECK_INTERVAL_MS = 2000;

function findNextPlaylistAnchor(doc) {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const selected = doc.querySelector('ytd-playlist-panel-video-renderer[selected]');
  if (!selected) return null;
  let sibling = selected.nextElementSibling;
  while (sibling) {
    if (sibling.tagName === 'YTD-PLAYLIST-PANEL-VIDEO-RENDERER') {
      const a = sibling.querySelector?.('a[href*="/watch?v="]');
      if (a && a.href) return a;
    }
    sibling = sibling.nextElementSibling;
  }
  return null;
}

export function findNextWatchTarget(win, doc) {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const origin = win?.location?.origin || 'https://www.youtube.com';
  const curVid = extractCurrentVideoId(win?.location?.href);
  const hasList = Boolean(win?.location?.search && win.location.search.includes('list='));

  const candidates = [];
  if (hasList) {
    const plAnchor = findNextPlaylistAnchor(doc);
    if (plAnchor) candidates.push(plAnchor);
  }
  const endscreen = doc.querySelector('.ytp-autonav-endscreen-link-container[href*="/watch?v="]');
  if (endscreen) candidates.push(endscreen);
  const nextBtn = doc.querySelector('.ytp-next-button[href*="/watch?v="]');
  if (nextBtn) candidates.push(nextBtn);

  for (let i = 0; i < candidates.length; i++) {
    const target = extractWatchTargetFromAnchor(candidates[i], origin);
    if (target && target.videoId && target.videoId !== curVid) {
      return target;
    }
  }
  return null;
}

export function attachAutoplayPrefetch(ctx, rt, pf) {
  const { win, doc, config } = ctx;
  if (!doc || typeof doc.addEventListener !== 'function') {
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
