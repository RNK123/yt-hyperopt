import { extractCurrentVideoId } from '../dom-helpers.js';
import { findMatchingWatchKey } from './body-utils.js';
import { extractWatchTargetFromAnchor } from './extractors.js';

const PRIMARY_SIDEBAR_CARD_SELECTOR =
  '#secondary yt-lockup-view-model, #secondary ytd-compact-video-renderer';
const FALLBACK_SIDEBAR_CARD_SELECTOR =
  'ytd-watch-next-secondary-results-renderer yt-lockup-view-model, ytd-watch-next-secondary-results-renderer ytd-compact-video-renderer';
const SIDEBAR_IDLE_SETTLE_MS = 600;
const SIDEBAR_STEP_GAP_MS = 150;
const SIDEBAR_RESUME_GAP_MS = 1200;
const SIDEBAR_MAX_PREFETCH = 4;
const SIDEBAR_DOM_SCAN_CAP = 40;
const MAX_PRELOAD_PARSE_BYTES = 1_500_000;

function extractPlayerResponseFromRecord(rt, rec) {
  if (!rec || !rec.bytes || rec.bytes.byteLength === 0 || rec.bytes.byteLength > MAX_PRELOAD_PARSE_BYTES) {
    return null;
  }
  if (rec._parsedPr !== undefined) return rec._parsedPr;
  rec._parsedPr = null;
  const decoder = rt.dec?.();
  if (!decoder) return null;
  let text = '';
  try {
    text = decoder.decode(rec.bytes);
  } catch {
    return null;
  }
  if (!text || !text.includes('"playerResponse"')) return null;
  try {
    const parsed = JSON.parse(text);
    let pr = null;
    if (Array.isArray(parsed)) {
      for (let i = 0; i < parsed.length && i < 8; i++) {
        if (parsed[i]?.playerResponse && typeof parsed[i].playerResponse === 'object') {
          pr = parsed[i].playerResponse;
          break;
        }
      }
    } else if (parsed && typeof parsed.playerResponse === 'object') {
      pr = parsed.playerResponse;
    }
    rec._parsedPr = pr;
    return pr;
  } catch {
    return null;
  }
}

export function createWatchSidebarPrefetch(ctx, rt, pf) {
  const { win, doc, config, natives } = ctx;

  let idleTimer = null;
  let stepTimer = null;
  let queue = [];
  let warmedForVideoId = null;
  let retryCount = 0;
  let lastPreloadedVideoId = null;
  let pendingPreloadTarget = null;
  let topPreloadVideoId = null;
  let queueGen = 0;

  function clearTimers() {
    if (idleTimer !== null) {
      natives.clearTimeout?.call(win, idleTimer);
      idleTimer = null;
    }
    if (stepTimer !== null) {
      natives.clearTimeout?.call(win, stepTimer);
      stepTimer = null;
    }
  }

  function isEnvironmentReadyForIdle() {
    if (!config.enabled || !config.warpWatchPrefetch || !rt.isStream?.()) return false;
    if (win.location?.pathname !== '/watch') return false;
    if (doc?.hidden === true) return false;
    if (win.navigator?.connection?.saveData === true) return false;
    if (rt.isVideoLoading?.() || ctx.isWatchNavActive?.()) return false;
    const mp = doc?.getElementById?.('movie_player');
    if (mp?.classList?.contains?.('ad-showing')) return false;
    return true;
  }

  function isActiveVideoHealthy() {
    const v = doc?.querySelector?.('#movie_player video');
    if (!v) return false;
    return !v.seeking && v.readyState >= 3;
  }

  function collectTopWatchTargets(limit = SIDEBAR_MAX_PREFETCH) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const origin = win.location?.origin || 'https://www.youtube.com';
    const curVid = extractCurrentVideoId(win.location?.href);
    const out = [];
    const seen = new Set();
    if (curVid) seen.add(curVid);

    const tryAddAnchor = (anchor) => {
      if (!anchor || !anchor.href || out.length >= limit) return;
      const target = extractWatchTargetFromAnchor(anchor, origin);
      if (!target || !target.videoId || seen.has(target.videoId)) return;
      seen.add(target.videoId);
      out.push(target);
    };

    // 1. Highest priority: next 2 items in an active playlist panel
    if (win.location?.search && win.location.search.includes('list=')) {
      const selected = doc.querySelector?.('ytd-playlist-panel-video-renderer[selected]');
      let sib = selected?.nextElementSibling || null;
      let addedPl = 0;
      while (sib && addedPl < 2 && out.length < limit) {
        if (sib.tagName === 'YTD-PLAYLIST-PANEL-VIDEO-RENDERER') {
          const a = sib.querySelector?.('a[href*="/watch?v="]');
          if (a) {
            const before = out.length;
            tryAddAnchor(a);
            if (out.length > before) addedPl += 1;
          }
        }
        sib = sib.nextElementSibling;
      }
    }

    // 2. Top visible recommendations in #secondary sidebar first (avoids hidden #below #related cards exhausting scan)
    const scanSelector = (selector) => {
      if (out.length >= limit) return;
      let cards;
      try {
        cards = doc.querySelectorAll(selector);
      } catch {
        cards = [];
      }
      const scanCap = Math.min(cards.length, SIDEBAR_DOM_SCAN_CAP);
      for (let i = 0; i < scanCap && out.length < limit; i++) {
        const card = cards[i];
        if (!card || card.hidden || card.closest?.('[hidden]')) continue;
        const a = card.querySelector?.('a[href*="/watch?v="]');
        if (a) tryAddAnchor(a);
      }
    };
    scanSelector(PRIMARY_SIDEBAR_CARD_SELECTOR);
    if (out.length < limit) {
      scanSelector(FALLBACK_SIDEBAR_CARD_SELECTOR);
    }
    return out;
  }

  function runNextStep(gen) {
    stepTimer = null;
    if (gen !== queueGen || queue.length === 0) return;
    if (!isEnvironmentReadyForIdle()) {
      queue.length = 0;
      return;
    }
    if (rt.gwF.size > 0 || rt.actPf >= 1) {
      // Wait cleanly for active hover/in-flight stream to finish instead of competing
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), 600);
      return;
    }
    while (queue.length > 0) {
      const target = queue.shift();
      if (findMatchingWatchKey(rt.gwC, target, null, true) || findMatchingWatchKey(rt.gwF, target, null, false)) {
        continue;
      }
      pf.getWatch(target, { urgent: false, priority: 'low', lowPriority: true });
      break;
    }
    if (queue.length > 0) {
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_STEP_GAP_MS);
    }
  }

  function startIdleQueue(gen) {
    idleTimer = null;
    if (gen !== queueGen || !isEnvironmentReadyForIdle()) return;
    if (!isActiveVideoHealthy()) {
      if (retryCount < 4) {
        retryCount += 1;
        idleTimer = natives.setTimeout.call(win, () => startIdleQueue(gen), 700);
      }
      return;
    }
    const curVid = extractCurrentVideoId(win.location?.href);
    if (!curVid || curVid === warmedForVideoId) return;
    const targets = collectTopWatchTargets(SIDEBAR_MAX_PREFETCH);
    if (targets.length === 0) {
      if (retryCount < 4) {
        retryCount += 1;
        idleTimer = natives.setTimeout.call(win, () => startIdleQueue(gen), 700);
      }
      return;
    }
    warmedForVideoId = curVid;
    topPreloadVideoId = targets[0]?.videoId || null;
    queue = targets;
    runNextStep(gen);
  }

  function onVideoPlaying() {
    if (!isEnvironmentReadyForIdle()) return;
    const curVid = extractCurrentVideoId(win.location?.href);
    if (!curVid || curVid === warmedForVideoId) return;
    if (idleTimer !== null || stepTimer !== null) return;
    retryCount = 0;
    const gen = queueGen;
    idleTimer = natives.setTimeout.call(win, () => startIdleQueue(gen), SIDEBAR_IDLE_SETTLE_MS);
  }

  function tryPreloadPlayerBuffer(videoId, rec) {
    if (!videoId || !rec || !isEnvironmentReadyForIdle()) return false;
    if (videoId === lastPreloadedVideoId) return false;
    if (videoId === extractCurrentVideoId(win.location?.href)) return false;
    const v = doc?.querySelector?.('#movie_player video');
    if (!v || v.paused || v.seeking || v.readyState < 3) return false;
    const mp = doc?.getElementById?.('movie_player');
    if (!mp || typeof mp.preloadVideoByPlayerVars !== 'function') return false;
    const pr = extractPlayerResponseFromRecord(rt, rec);
    if (!pr || pr.playabilityStatus?.status !== 'OK') return false;
    if (pr.videoDetails?.isLiveContent || pr.videoDetails?.isLive) return false;
    try {
      mp.preloadVideoByPlayerVars({
        video_id: videoId,
        raw_player_response: pr,
        enablejsapi: '1',
      });
      lastPreloadedVideoId = videoId;
      return true;
    } catch {
      return false;
    }
  }

  function requestPlayerPreload(target) {
    if (!target || !target.videoId || !isEnvironmentReadyForIdle()) return;
    if (target.videoId === lastPreloadedVideoId) return;
    const hitKey = findMatchingWatchKey(rt.gwC, target, null, true);
    if (hitKey) {
      const rec = rt.gwC.get(hitKey);
      pendingPreloadTarget = null;
      tryPreloadPlayerBuffer(target.videoId, rec);
      return;
    }
    pendingPreloadTarget = { videoId: target.videoId, ts: Date.now() };
  }

  function onGetWatchReady(videoId, rec) {
    if (pendingPreloadTarget && pendingPreloadTarget.videoId === videoId) {
      const age = Date.now() - pendingPreloadTarget.ts;
      pendingPreloadTarget = null;
      if (age <= 2500) {
        tryPreloadPlayerBuffer(videoId, rec);
      }
      return;
    }
    if (topPreloadVideoId && topPreloadVideoId === videoId && !lastPreloadedVideoId) {
      topPreloadVideoId = null;
      tryPreloadPlayerBuffer(videoId, rec);
    }
  }

  function pause() {
    queueGen += 1;
    clearTimers();
    if (queue.length > 0 && win.location?.pathname === '/watch' && doc?.hidden !== true) {
      const gen = queueGen;
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_RESUME_GAP_MS);
    } else if (!warmedForVideoId) {
      // Allow re-arming if paused before the initial 600ms idle settle completed
      retryCount = 0;
    }
  }

  function reset() {
    queueGen += 1;
    clearTimers();
    queue.length = 0;
    warmedForVideoId = null;
    lastPreloadedVideoId = null;
    pendingPreloadTarget = null;
    topPreloadVideoId = null;
    retryCount = 0;
  }

  return {
    onVideoPlaying,
    onIntentionalHover: requestPlayerPreload,
    onAutoplayTarget: requestPlayerPreload,
    onGetWatchReady,
    pause,
    reset,
  };
}
