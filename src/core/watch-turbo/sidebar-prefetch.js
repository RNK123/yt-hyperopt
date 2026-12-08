import { extractCurrentVideoId, NATIVE_JSON_PARSE } from '../dom-helpers.js';
import { findMatchingWatchKey, getFreshCache } from './body-utils.js';
import { extractShortsTargetFromAnchor, extractWatchTargetFromAnchor } from './extractors.js';

const PRIMARY_SIDEBAR_CARD_SELECTOR =
  '#secondary yt-lockup-view-model, #secondary ytd-compact-video-renderer';
const FALLBACK_SIDEBAR_CARD_SELECTOR =
  'ytd-watch-next-secondary-results-renderer yt-lockup-view-model, ytd-watch-next-secondary-results-renderer ytd-compact-video-renderer';
const FEED_CARD_SELECTOR =
  'ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, yt-lockup-view-model';
const SHORTS_CARD_SELECTOR =
  'ytm-shorts-lockup-view-model-v2, ytm-shorts-lockup-view-model, ytd-reel-item-renderer';

const WATCH_IDLE_SETTLE_MS = 250;
const FEED_IDLE_SETTLE_MS = 300;
const WATCH_PAUSED_FALLBACK_MS = 900;
const HOME_PREWARM_WATCH_DELAY_MS = 900;
const HOME_PREWARM_SHORTS_DELAY_MS = 450;
const HOME_PREWARM_PAUSED_DELAY_MS = 1500;
const HOME_PREWARM_COOLDOWN_MS = 120_000;
const SIDEBAR_STEP_GAP_MS = 40;
const SIDEBAR_RESUME_GAP_MS = 300;
const BACKOFF_COOLDOWN_MS = 30_000;
const WATCH_MAX_PREFETCH = 4;
const FEED_MAX_PREFETCH = 4;
const FEED_MAX_SHORTS_PREFETCH = 2;
const SHORTS_TAB_MAX_PREFETCH = 4;
const SIDEBAR_DOM_SCAN_CAP = 40;
const FEED_DOM_SCAN_CAP = 48;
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
    const parsed = NATIVE_JSON_PARSE(text);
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
  const { win, doc, config, stats, natives } = ctx;

  let idleTimer = null;
  let stepTimer = null;
  let fallbackTimer = null;
  let homeWarmTimer = null;
  let queue = [];
  let warmedViewKey = null;
  let retryCount = 0;
  let lastPreloadedVideoId = null;
  let pendingPreloadTarget = null;
  let topPreloadVideoId = null;
  let queueGen = 0;
  let suspended = false;
  let backoffUntil = 0;
  const attemptedVids = new Set();

  function clearTimers() {
    if (idleTimer !== null) {
      natives.clearTimeout?.call(win, idleTimer);
      idleTimer = null;
    }
    if (stepTimer !== null) {
      natives.clearTimeout?.call(win, stepTimer);
      stepTimer = null;
    }
    if (fallbackTimer !== null) {
      natives.clearTimeout?.call(win, fallbackTimer);
      fallbackTimer = null;
    }
    if (homeWarmTimer !== null) {
      natives.clearTimeout?.call(win, homeWarmTimer);
      homeWarmTimer = null;
    }
  }

  function isWatchRoute() {
    return win.location?.pathname === '/watch';
  }

  function isFeedPrefetchRoute() {
    const p = win.location?.pathname || '';
    return (
      p === '/' ||
      p === '' ||
      p === '/results' ||
      p.startsWith('/feed/') ||
      p.startsWith('/@') ||
      p.startsWith('/channel/') ||
      p.startsWith('/c/') ||
      p.startsWith('/user/') ||
      p === '/playlist'
    );
  }

  function isMediaRoute() {
    const p = win.location?.pathname || '';
    return p === '/watch' || p.startsWith('/shorts/') || p.startsWith('/live/');
  }

  function hasHomeLogoAnchor() {
    const el = doc?.querySelector?.('a#logo[href="/"], ytd-topbar-logo-renderer a[href="/"]');
    return Boolean(el && (el.tagName === 'A' || typeof el.href === 'string'));
  }

  function scheduleHomePrewarm(delayMs) {
    if (!config.enabled || !config.warpBrowsePrefetch || !isMediaRoute() || !hasHomeLogoAnchor()) return;
    if (doc?.hidden === true || win.navigator?.connection?.saveData === true) return;
    if (Date.now() < backoffUntil || rt.navPending || rt.isVideoLoading?.()) return;
    const authKey = rt.authKey();
    if (
      (rt.homeRec && rt.homeRec.expiresAt > Date.now() && rt.homeWarmedAuth === authKey) ||
      getFreshCache(rt.brC, 'FEwhat_to_watch') ||
      rt.brF.has('FEwhat_to_watch')
    ) {
      return;
    }
    if (rt.homeWarmedAt && Date.now() - rt.homeWarmedAt < HOME_PREWARM_COOLDOWN_MS && rt.homeWarmedAuth === authKey) {
      return;
    }
    if (homeWarmTimer !== null) return;
    const gen = queueGen;
    homeWarmTimer = natives.setTimeout.call(win, () => {
      homeWarmTimer = null;
      if (gen !== queueGen || !config.enabled || !config.warpBrowsePrefetch || !isMediaRoute()) return;
      if (doc?.hidden === true || win.navigator?.connection?.saveData === true) return;
      if (Date.now() < backoffUntil || rt.navPending || rt.isVideoLoading?.()) return;
      const origin = win.location?.origin || 'https://www.youtube.com';
      pf.browse({ browseId: 'FEwhat_to_watch' }, `${origin}/`, {
        urgent: false,
        lowPriority: true,
        ttlMs: 300_000,
      });
    }, delayMs);
  }

  function getCurrentViewKey() {
    if (isWatchRoute()) {
      const vid = extractCurrentVideoId(win.location?.href);
      return vid ? `w:${vid}` : null;
    }
    if (isFeedPrefetchRoute()) {
      return `f:${win.location?.pathname || '/'}${win.location?.search || ''}`;
    }
    return null;
  }

  function isEnvironmentReadyForIdle() {
    if (!config.enabled || !config.warpWatchPrefetch || !rt.isStream?.()) return false;
    if (doc?.hidden === true) return false;
    if (win.navigator?.connection?.saveData === true) return false;
    if (Date.now() < backoffUntil) return false;
    const now = Date.now();
    if (rt.navPending || (rt.navB && now - rt.navB.ts < 5000) || (rt.navS && now - rt.navS.ts < 5000)) {
      return false;
    }
    if (rt.isVideoLoading?.() || ctx.isWatchNavActive?.()) return false;
    if (isWatchRoute()) {
      const mp = doc?.getElementById?.('movie_player');
      if (mp?.classList?.contains?.('ad-showing')) return false;
      return true;
    }
    return isFeedPrefetchRoute();
  }

  function isActiveVideoHealthy(allowPaused = false) {
    const v = doc?.querySelector?.('#movie_player video');
    if (!v) return false;
    if (v.seeking || v.readyState < 3) return false;
    return allowPaused || !v.paused;
  }

  function sortAndFilterViewportCards(cards, scanCap, skipHiddenHost) {
    const valid = [];
    const vh = Number.isFinite(win.innerHeight) && win.innerHeight > 0 ? win.innerHeight : 0;
    for (let i = 0; i < scanCap; i++) {
      const card = cards[i];
      if (!card || card.hidden) continue;
      if (skipHiddenHost && card.closest?.(skipHiddenHost)) continue;
      if (vh > 0 && typeof card.getBoundingClientRect === 'function') {
        const r = card.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) continue;
        const inView = r.bottom > -100 && r.top < vh + 350;
        valid.push({ card, inView, row: Math.floor(r.top / 40), left: r.left, idx: i });
      } else {
        valid.push({ card, inView: true, row: 0, left: 0, idx: i });
      }
    }
    if (vh > 0) {
      valid.sort((a, b) => {
        if (a.inView !== b.inView) return a.inView ? -1 : 1;
        if (a.inView && a.row !== b.row) return a.row - b.row;
        if (a.inView && a.left !== b.left) return a.left - b.left;
        return a.idx - b.idx;
      });
    }
    return valid;
  }

  function collectVisibleWatchTargets(limit = WATCH_MAX_PREFETCH, skipAttempted = false) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const origin = win.location?.origin || 'https://www.youtube.com';
    const curVid = isWatchRoute() ? extractCurrentVideoId(win.location?.href) : null;
    const out = [];
    const seen = new Set();
    if (curVid) seen.add(curVid);

    const tryAddAnchor = (anchor) => {
      if (!anchor || !anchor.href || out.length >= limit) return;
      const target = extractWatchTargetFromAnchor(anchor, origin);
      if (!target || !target.videoId || seen.has(target.videoId)) return;
      if (skipAttempted && attemptedVids.has(target.videoId)) return;
      seen.add(target.videoId);
      out.push(target);
    };

    if (isWatchRoute()) {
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

      // 2. Visible recommendations in #secondary sidebar first
      const scanSidebar = (selector) => {
        if (out.length >= limit) return;
        let cards;
        try {
          cards = doc.querySelectorAll(selector);
        } catch {
          cards = [];
        }
        const sorted = sortAndFilterViewportCards(cards, Math.min(cards.length, SIDEBAR_DOM_SCAN_CAP), '[hidden]');
        for (let i = 0; i < sorted.length && out.length < limit; i++) {
          const a = sorted[i].card.querySelector?.('a[href*="/watch?v="]');
          if (a) tryAddAnchor(a);
        }
      };
      scanSidebar(PRIMARY_SIDEBAR_CARD_SELECTOR);
      if (out.length < limit) {
        scanSidebar(FALLBACK_SIDEBAR_CARD_SELECTOR);
      }
      return out;
    }

    // Feed routes (Home, Subscriptions, Search, Channel, Playlist)
    const isShortsTab = (win.location?.pathname || '').endsWith('/shorts');
    let feedCards;
    if (!isShortsTab) {
      try {
        feedCards = doc.querySelectorAll(FEED_CARD_SELECTOR);
      } catch {
        feedCards = [];
      }
      const sorted = sortAndFilterViewportCards(
        feedCards,
        Math.min(feedCards.length, FEED_DOM_SCAN_CAP),
        '[hidden], #secondary, ytd-miniplayer'
      );
      for (let i = 0; i < sorted.length && out.length < limit; i++) {
        const a = sorted[i].card.querySelector?.('a[href*="/watch?v="]');
        if (a) tryAddAnchor(a);
      }
    }

    // Visible Shorts cards on Home, Subscriptions, Search, Channel /shorts tab
    let shortsCards;
    try {
      shortsCards = doc.querySelectorAll(SHORTS_CARD_SELECTOR);
    } catch {
      shortsCards = [];
    }
    if (shortsCards && shortsCards.length > 0) {
      const shortsCap = isShortsTab ? SHORTS_TAB_MAX_PREFETCH : FEED_MAX_SHORTS_PREFETCH;
      const sortedShorts = sortAndFilterViewportCards(
        shortsCards,
        Math.min(shortsCards.length, FEED_DOM_SCAN_CAP),
        '[hidden], #secondary, ytd-miniplayer'
      );
      let addedShorts = 0;
      for (let i = 0; i < sortedShorts.length && addedShorts < shortsCap && out.length < limit; i++) {
        if (!isShortsTab && !sortedShorts[i].inView) continue;
        const a = sortedShorts[i].card.querySelector?.('a[href*="/shorts/"]');
        if (!a || !a.href) continue;
        const st = extractShortsTargetFromAnchor(a, origin);
        if (!st || !st.videoId || seen.has(st.videoId)) continue;
        if (skipAttempted && attemptedVids.has(st.videoId)) continue;
        seen.add(st.videoId);
        out.push({ kind: 'shorts', target: st, videoId: st.videoId });
        addedShorts += 1;
      }
    }
    return out;
  }

  function recordAttempted(videoId) {
    if (attemptedVids.size >= 64) attemptedVids.clear();
    attemptedVids.add(videoId);
  }

  function runNextStep(gen) {
    stepTimer = null;
    if (gen !== queueGen || queue.length === 0) return;
    if (!isEnvironmentReadyForIdle()) {
      suspended = true;
      return;
    }
    suspended = false;
    let lowInFlight = 0;
    for (const ex of rt.gwF.values()) {
      if (!ex.lowPriority) {
        suspended = true;
        return;
      }
      lowInFlight += 1;
    }
    if (lowInFlight >= 2) {
      suspended = true;
      return;
    }
    while (queue.length > 0 && lowInFlight < 2) {
      const item = queue.shift();
      if (!item || !item.videoId) continue;
      if (item.kind === 'shorts') {
        if (getFreshCache(rt.shC, item.videoId) || rt.shF.has(item.videoId)) {
          recordAttempted(item.videoId);
          continue;
        }
        recordAttempted(item.videoId);
        if (pf.shorts(item.target, null, { urgent: false, lowPriority: true })) {
          lowInFlight += 1;
          break;
        }
        continue;
      }
      if (findMatchingWatchKey(rt.gwC, item, null, true) || findMatchingWatchKey(rt.gwF, item, null, false)) {
        recordAttempted(item.videoId);
        continue;
      }
      recordAttempted(item.videoId);
      if (pf.getWatch(item, { urgent: false, priority: 'low', lowPriority: true })) {
        lowInFlight += 1;
        break;
      }
    }
    if (queue.length > 0 && lowInFlight < 2) {
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_STEP_GAP_MS);
    }
  }

  function startIdleQueue(gen, allowPausedWatch = false) {
    idleTimer = null;
    if (gen !== queueGen || !isEnvironmentReadyForIdle()) return;
    if (isWatchRoute() && !isActiveVideoHealthy(allowPausedWatch)) {
      if (retryCount < 4) {
        retryCount += 1;
        idleTimer = natives.setTimeout.call(win, () => startIdleQueue(gen, allowPausedWatch), 700);
      }
      return;
    }
    const viewKey = getCurrentViewKey();
    if (!viewKey || viewKey === warmedViewKey) return;
    const limit = isWatchRoute() ? WATCH_MAX_PREFETCH : FEED_MAX_PREFETCH;
    const targets = collectVisibleWatchTargets(limit, false);
    if (targets.length === 0) {
      if (retryCount < 4) {
        retryCount += 1;
        idleTimer = natives.setTimeout.call(win, () => startIdleQueue(gen, allowPausedWatch), 700);
      }
      return;
    }
    warmedViewKey = viewKey;
    topPreloadVideoId = targets[0]?.videoId || null;
    queue = targets;
    runNextStep(gen);
  }

  function scheduleIdleStart(delayMs, allowPausedWatch = false) {
    if (!isEnvironmentReadyForIdle()) return;
    const viewKey = getCurrentViewKey();
    if (!viewKey || viewKey === warmedViewKey) return;
    if (idleTimer !== null || stepTimer !== null) return;
    retryCount = 0;
    const gen = queueGen;
    idleTimer = natives.setTimeout.call(win, () => startIdleQueue(gen, allowPausedWatch), delayMs);
  }

  function onVideoPlaying() {
    scheduleHomePrewarm(HOME_PREWARM_WATCH_DELAY_MS);
    if (suspended && queue.length > 0 && isEnvironmentReadyForIdle()) {
      suspended = false;
      const gen = queueGen;
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_STEP_GAP_MS);
      return;
    }
    if (fallbackTimer !== null) {
      natives.clearTimeout?.call(win, fallbackTimer);
      fallbackTimer = null;
    }
    scheduleIdleStart(WATCH_IDLE_SETTLE_MS, false);
  }

  function onShortsPlaying() {
    scheduleHomePrewarm(HOME_PREWARM_SHORTS_DELAY_MS);
  }

  function onRouteReady() {
    if (isMediaRoute()) {
      scheduleHomePrewarm(HOME_PREWARM_PAUSED_DELAY_MS);
    }
    if (!isEnvironmentReadyForIdle()) return;
    if (isWatchRoute()) {
      if (fallbackTimer === null && !warmedViewKey) {
        const gen = queueGen;
        fallbackTimer = natives.setTimeout.call(win, () => {
          fallbackTimer = null;
          if (gen === queueGen && !warmedViewKey && isWatchRoute()) {
            scheduleIdleStart(0, true);
          }
        }, WATCH_PAUSED_FALLBACK_MS);
      }
      return;
    }
    scheduleIdleStart(FEED_IDLE_SETTLE_MS, true);
  }

  function onNavFinish() {
    if (suspended && queue.length > 0 && isEnvironmentReadyForIdle()) {
      suspended = false;
      const gen = queueGen;
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_STEP_GAP_MS);
    }
    onRouteReady();
  }

  function onVisible() {
    if (suspended && queue.length > 0 && isEnvironmentReadyForIdle()) {
      suspended = false;
      const gen = queueGen;
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_STEP_GAP_MS);
      return;
    }
    if (!warmedViewKey) onRouteReady();
  }

  function onSlotFreed() {
    if (queue.length > 0 && stepTimer === null && idleTimer === null && isEnvironmentReadyForIdle()) {
      suspended = false;
      const gen = queueGen;
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_STEP_GAP_MS);
    }
  }

  function onScrollSettled() {
    if (!isEnvironmentReadyForIdle()) return;
    if (isWatchRoute() && !isActiveVideoHealthy(true)) return;
    const limit = isWatchRoute() ? WATCH_MAX_PREFETCH : FEED_MAX_PREFETCH;
    const freshTargets = collectVisibleWatchTargets(limit, true);
    if (freshTargets.length === 0) return;
    const existingVids = new Set(queue.map((t) => t.videoId));
    const additions = [];
    for (let i = 0; i < freshTargets.length; i++) {
      const t = freshTargets[i];
      if (!existingVids.has(t.videoId)) additions.push(t);
    }
    if (additions.length === 0) return;
    queue = additions.concat(queue).slice(0, limit);
    if (stepTimer === null && idleTimer === null) {
      const gen = queueGen;
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_STEP_GAP_MS);
    }
  }

  function tryPreloadPlayerBuffer(videoId, recOrPr) {
    if (!videoId || !recOrPr || !isEnvironmentReadyForIdle()) return false;
    if (videoId === lastPreloadedVideoId) return false;
    if (isWatchRoute() && videoId === extractCurrentVideoId(win.location?.href)) return false;
    if (isWatchRoute()) {
      const v = doc?.querySelector?.('#movie_player video');
      if (!v || v.seeking || v.readyState < 3) return false;
    } else if (doc?.querySelector?.('ytd-miniplayer[active]')) {
      return false;
    }
    const mp = doc?.getElementById?.('movie_player');
    if (!mp || typeof mp.preloadVideoByPlayerVars !== 'function' || mp.classList?.contains?.('ad-showing')) {
      return false;
    }
    let pr = null;
    if (typeof recOrPr === 'string') {
      if (recOrPr.length > MAX_PRELOAD_PARSE_BYTES) return false;
      try {
        pr = NATIVE_JSON_PARSE(recOrPr);
      } catch {
        return false;
      }
    } else if (recOrPr.bytes) {
      pr = extractPlayerResponseFromRecord(rt, recOrPr);
    } else if (typeof recOrPr === 'object') {
      pr = recOrPr;
    }
    if (!pr || pr.playabilityStatus?.status !== 'OK') return false;
    if (pr.videoDetails?.isLiveContent || pr.videoDetails?.isLive) return false;
    try {
      const vars = {
        video_id: videoId,
        raw_player_response: pr,
        enablejsapi: '1',
      };
      mp.preloadVideoByPlayerVars(vars);
      lastPreloadedVideoId = videoId;
      stats.playerPreloads = (stats.playerPreloads || 0) + 1;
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
    const flightKey = findMatchingWatchKey(rt.gwF, target, null, false);
    const flight = flightKey ? rt.gwF.get(flightKey) : null;
    if (flight?.splitState?.playerText) {
      pendingPreloadTarget = null;
      tryPreloadPlayerBuffer(target.videoId, flight.splitState.playerText);
      return;
    }
    pendingPreloadTarget = { videoId: target.videoId, ts: Date.now() };
  }

  function onPlayerReady(videoId, playerText) {
    if (!videoId || !playerText) return;
    if (pendingPreloadTarget && pendingPreloadTarget.videoId === videoId) {
      const age = Date.now() - pendingPreloadTarget.ts;
      pendingPreloadTarget = null;
      if (age <= 2500) {
        tryPreloadPlayerBuffer(videoId, playerText);
      }
      return;
    }
    if (topPreloadVideoId && topPreloadVideoId === videoId && !lastPreloadedVideoId) {
      topPreloadVideoId = null;
      tryPreloadPlayerBuffer(videoId, playerText);
    }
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

  function onBackoff() {
    backoffUntil = Date.now() + BACKOFF_COOLDOWN_MS;
    queueGen += 1;
    clearTimers();
    suspended = true;
  }

  function pause() {
    queueGen += 1;
    clearTimers();
    if (doc?.hidden === true) return;
    if (queue.length > 0) {
      const gen = queueGen;
      stepTimer = natives.setTimeout.call(win, () => runNextStep(gen), SIDEBAR_RESUME_GAP_MS);
    } else if (!warmedViewKey && (isWatchRoute() || isFeedPrefetchRoute())) {
      retryCount = 0;
      const gen = queueGen;
      idleTimer = natives.setTimeout.call(win, () => startIdleQueue(gen, true), SIDEBAR_RESUME_GAP_MS);
    }
  }

  function reset() {
    queueGen += 1;
    clearTimers();
    queue.length = 0;
    attemptedVids.clear();
    warmedViewKey = null;
    lastPreloadedVideoId = null;
    pendingPreloadTarget = null;
    topPreloadVideoId = null;
    retryCount = 0;
    suspended = false;
  }

  return {
    onVideoPlaying,
    onShortsPlaying,
    onRouteReady,
    onNavFinish,
    onVisible,
    onSlotFreed,
    onScrollSettled,
    onIntentionalHover: requestPlayerPreload,
    onAutoplayTarget: requestPlayerPreload,
    onPlayerReady,
    onGetWatchReady,
    onBackoff,
    pause,
    reset,
  };
}
