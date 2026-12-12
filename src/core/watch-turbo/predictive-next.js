import { trimWatchNextPayload } from '../payload-trimmer.js';
import { clearTimer, extractCurrentVideoId, isFn, makeAbortError } from '../dom-helpers.js';
import {
  WT_CARD_ACTION_BLOCK_SELECTOR,
  WT_VIDEO_CARD_SELECTOR,
  WT_VIDEO_PREVIEW_SELECTOR,
  wt2FastPlainWatchTarget,
  wtCancelRecordPreparse,
  wtScheduleIdlePreparse,
} from './constants.js';
import {
  findMatchingWatchKey,
  getNextCacheKey,
  hasLinkedCommentParam,
  wtBindAbortSignal,
  wtBuildWatchContext,
  wtCreateAbortController,
  wtCreateHoverDwell,
  wtExtractPreviewWatchTarget,
  wtIsJsonObjectBytes,
  wtIsJsonObjectText,
  wtNextLookupKeys,
  wtSafeAbort,
  wtTrimPayloadAndCount,
  wtZeroBasedPlaylistIndex,
} from './body-utils.js';
import { extractWatchTargetFromAnchor } from './extractors.js';
import { canUseSplitWatch } from './split-watch.js';

const SPEC_NEXT_MAX_ENTRIES = 3;
const SPEC_NEXT_MAX_TOTAL_BYTES = 1.75 * 1024 * 1024;
const SPEC_NEXT_MAX_ENTRY_BYTES = 1.25 * 1024 * 1024;
const SPEC_NEXT_TTL_MS = 60_000;
const SPEC_NEXT_HOVER_DWELL_MS = 20;
const SPEC_NEXT_SCROLL_COOLDOWN_MS = 250;
const SPEC_NEXT_SIDEBAR_SETTLE_MS = 110;
const SPEC_NEXT_SIDEBAR_COLD_SETTLE_MS = 400;
const SPEC_NEXT_FEED_SETTLE_MS = 260;
const SPEC_NEXT_FEED_HERO_POLL_MS = 80;
const SPEC_NEXT_FEED_HERO_CAP_MS = 1400;
const SPEC_NEXT_FEED_RETRY_MS = 120;
const SPEC_NEXT_FEED_MAX_RETRIES = 3;
const SPEC_NEXT_SIDEBAR_GAP_MS = 150;
const SPEC_NEXT_SIDEBAR_TOP_N = 3;
const SPEC_NEXT_FEED_TOP_N = 4;
const SPEC_NEXT_FEED_SELECTOR =
  'ytd-video-renderer a[href*="/watch?v="], ytd-rich-item-renderer a[href*="/watch?v="], yt-lockup-view-model a[href*="/watch?v="], .ytLockupViewModelHost a[href*="/watch?v="], .yt-lockup-view-model a[href*="/watch?v="], a.ytLockupViewModelContentImage[href*="/watch?v="], a.ytLockupMetadataViewModelTitle[href*="/watch?v="]';

function isFeedPrewarmPath(p) {
  return (
    p === '/' ||
    p === '/results' ||
    p === '/feed/subscriptions' ||
    p.startsWith('/@') ||
    p.startsWith('/channel/')
  );
}

function specNextFindWatchAnchor(target, preEl = undefined, preDirect = undefined) {
  const el = preEl !== undefined ? preEl : target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  const direct = preDirect !== undefined ? preDirect : el.closest('a[href]');
  if (direct) return direct;
  if (el.closest(WT_CARD_ACTION_BLOCK_SELECTOR)) return null;
  const card = el.closest(WT_VIDEO_CARD_SELECTOR);
  if (card && isFn(card.querySelector)) {
    return card.querySelector('a[href*="/watch?v="]');
  }
  const preview = el.closest(WT_VIDEO_PREVIEW_SELECTOR);
  if (preview) {
    const host = preview.closest?.('ytd-video-preview') || preview;
    if (isFn(host.querySelector)) {
      return host.querySelector('a#media-container-link[href], a[href*="/watch?v="]');
    }
  }
  return null;
}

export function createPredictiveNextPrefetcher(ctx, rt, scannerApi, pf = null) {
  const { win, doc, config, stats, natives } = ctx;
  const specNextC = new Map();
  const specNextF = new Map();
  let totalCachedBytes = 0;

  let sidebarTimer = null;
  let sidebarSeqGen = 0;
  let videoPlayedForNav = false;
  let pageDataUpdatedForNav = win.location?.pathname === '/watch';
  let isColdWatchLoad = win.location?.pathname === '/watch';
  let coldPageLoaded = !isColdWatchLoad || !doc?.readyState || doc.readyState === 'complete';
  let lastCurHref = '';
  let lastCurVid = null;

  function isWatchVideoReadyForSidebar() {
    const v = doc?.querySelector?.('#movie_player video');
    return Boolean(v && v.readyState >= 3 && (!v.paused || (Number(v.currentTime) || 0) > 0));
  }

  if (isColdWatchLoad && !coldPageLoaded && isFn(win.addEventListener)) {
    win.addEventListener(
      'load',
      () => {
        coldPageLoaded = true;
        if (!videoPlayedForNav && isWatchVideoReadyForSidebar()) {
          videoPlayedForNav = true;
        }
        maybeScheduleSidebarPrefetch();
      },
      { once: true, passive: true }
    );
  }

  function getCachedCurVid() {
    const href = win.location?.href || '';
    if (href !== lastCurHref) {
      lastCurHref = href;
      lastCurVid = extractCurrentVideoId(href);
    }
    return lastCurVid;
  }

  const schedTimeout = natives?.setTimeout || setTimeout;
  const clearSchedTimeout = natives?.clearTimeout || clearTimeout;

  function deleteCacheKey(key, release = true) {
    const rec = specNextC.get(key);
    if (!rec) return;
    totalCachedBytes = Math.max(0, totalCachedBytes - (rec.byteLength || 0));
    specNextC.delete(key);
    if (release) wtCancelRecordPreparse(rec);
  }

  function pruneExpired() {
    if (specNextC.size === 0) return;
    const now = Date.now();
    for (const [k, rec] of specNextC.entries()) {
      if (!rec || rec.expiresAt <= now) deleteCacheKey(k);
    }
  }

  function storeBoundedSpecNext(key, rec) {
    if (!rec || rec.byteLength > SPEC_NEXT_MAX_ENTRY_BYTES) return false;
    deleteCacheKey(key);
    pruneExpired();
    while (
      specNextC.size >= SPEC_NEXT_MAX_ENTRIES ||
      (totalCachedBytes + rec.byteLength > SPEC_NEXT_MAX_TOTAL_BYTES && specNextC.size > 0)
    ) {
      const oldestKey = specNextC.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCacheKey(oldestKey);
    }
    if (totalCachedBytes + rec.byteLength > SPEC_NEXT_MAX_TOTAL_BYTES) return false;
    specNextC.set(key, rec);
    totalCachedBytes += rec.byteLength;
    return true;
  }

  // Keys use the 0-based playlistIndex that YouTube's own /next request will carry.
  const getLookupKeys = wtNextLookupKeys;

  function findFreshCacheKey(target) {
    if (specNextC.size === 0) return null;
    const now = Date.now();
    const keys = getLookupKeys(target);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const rec = specNextC.get(k);
      if (rec) {
        if (rec.expiresAt > now) return k;
        deleteCacheKey(k);
      }
    }
    return null;
  }

  function findInFlightKey(target) {
    if (specNextF.size === 0) return null;
    const keys = getLookupKeys(target);
    for (let i = 0; i < keys.length; i++) {
      const entry = specNextF.get(keys[i]);
      if (entry && entry.startGen === rt.wGen) return keys[i];
    }
    return null;
  }

  function abortUnclaimedInFlight(keepKey = null) {
    if (specNextF.size === 0) return;
    for (const [k, entry] of specNextF.entries()) {
      if (!entry || entry.claimed || (keepKey && k === keepKey)) continue;
      entry.cancelled = true;
      wtSafeAbort(entry.abortController);
      specNextF.delete(k);
    }
  }

  function clearAll() {
    hover.clear();
    sidebarTimer = clearTimer(natives, sidebarTimer);
    sidebarSeqGen += 1;
    abortUnclaimedInFlight(null);
    for (const rec of specNextC.values()) wtCancelRecordPreparse(rec);
    specNextC.clear();
    totalCachedBytes = 0;
  }

  function canRunSpeculative(isUserHover = false) {
    if (!config.enabled || !config.warpWatchPrefetch || !config.predictiveWatchUi) return false;
    if (!rt.nf || doc?.hidden === true || win.navigator?.connection?.saveData === true) return false;
    if (rt.navPending || (!isUserHover && rt.isVideoLoading?.())) return false;
    if (!rt.canPf?.(false)) return false;
    return true;
  }

  function prefetchSpeculativeNext(target, { source = 'hover' } = {}) {
    if (!target || !target.videoId || !canRunSpeculative(source === 'hover')) return null;
    if (target.videoId === getCachedCurVid()) return null;
    if (scannerApi.isLcFor(target.videoId)) return null;

    const keys = getLookupKeys(target);
    const key = keys[0];
    if (!key) return null;
    if (findFreshCacheKey(target)) return null;
    if (findInFlightKey(target)) return null;
    if (rt.nextC?.has(key) || rt.nextF?.has(key)) return null;
    const now = Date.now();
    if (
      (rt.gwC?.size > 0 && findMatchingWatchKey(rt.gwC, target, null, true, now, (r) => !r.claimedNext)) ||
      (rt.gwF?.size > 0 && findMatchingWatchKey(rt.gwF, target, null, false, now, (e) => !e.claimedNext))
    ) {
      return null;
    }

    // Strict concurrency = 1 for speculative /next
    if (source === 'sidebar') {
      if (specNextF.size > 0 || rt.gwF.size > 0 || rt.actPf > 0) return null;
    } else {
      abortUnclaimedInFlight(key);
      if (specNextF.size > 0) return null;
    }

    const baseCtx = rt.ctx();
    if (!baseCtx) return null;
    const context = wtBuildWatchContext(baseCtx, target.videoId);
    const payload = {
      context,
      videoId: target.videoId,
      autonavState: 'STATE_NONE',
      racyCheckOk: false,
      contentCheckOk: false,
    };
    if (target.playlistId) payload.playlistId = target.playlistId;
    const zeroIdx = wtZeroBasedPlaylistIndex(target);
    if (zeroIdx !== null) payload.playlistIndex = zeroIdx;

    const abortController = wtCreateAbortController(win);
    const startGen = rt.wGen;
    const entry = {
      key,
      videoId: target.videoId,
      source,
      startGen,
      claimed: false,
      cancelled: false,
      abortController,
      promise: null,
    };

    const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);
    const opts = {
      method: 'POST',
      credentials: 'include',
      priority: source === 'sidebar' ? 'low' : 'auto',
      headers: rt.authHdr(),
      body: JSON.stringify(payload),
    };
    if (abortController) opts.signal = abortController.signal;

    const p = rt
      .nf(nextUrl, opts)
      .then(async (res) => {
        if (!res || res.status !== 200) {
          if (res && (res.status === 401 || res.status === 403)) {
            rt.onAuthRejected?.(res.status);
          }
          return null;
        }
        if (
          entry.cancelled ||
          (!entry.claimed &&
            (!config.enabled || !config.warpWatchPrefetch || !config.predictiveWatchUi || rt.wGen !== startGen))
        ) {
          return null;
        }
        const statusText = res.statusText || 'OK';
        const contentType = res.headers?.get?.('Content-Type') || 'application/json; charset=UTF-8';
        const needStringTrim = Boolean(config.trimWatchPayload && !ctx.hasJsonParseHook);

        let rec = null;
        if (!needStringTrim && isFn(res.arrayBuffer)) {
          const buf = await res.arrayBuffer();
          const bodyBytes = new Uint8Array(buf);
          if (!wtIsJsonObjectBytes(bodyBytes)) return null;
          rec = {
            bodyBytes,
            bodyText: null,
            parsedObj: !entry.claimed ? wtScheduleIdlePreparse(ctx, rt, bodyBytes) : null,
            byteLength: bodyBytes.byteLength,
            statusText,
            contentType,
            expiresAt: Date.now() + SPEC_NEXT_TTL_MS,
          };
        } else {
          const rawText = await res.text();
          if (!wtIsJsonObjectText(rawText)) return null;
          const bodyText = needStringTrim
            ? wtTrimPayloadAndCount(trimWatchNextPayload, rawText, config, stats).text
            : rawText;
          rec = {
            bodyBytes: null,
            bodyText,
            parsedObj: !entry.claimed ? wtScheduleIdlePreparse(ctx, rt, bodyText) : null,
            byteLength: bodyText.length * 2,
            statusText,
            contentType,
            expiresAt: Date.now() + SPEC_NEXT_TTL_MS,
          };
        }

        if (entry.cancelled) return null;
        if (!entry.claimed) {
          if (
            !config.enabled ||
            !config.warpWatchPrefetch ||
            !config.predictiveWatchUi ||
            rt.wGen !== startGen
          ) {
            return null;
          }
          if (storeBoundedSpecNext(key, rec)) {
            stats.watchNextPrefetched += 1;
          }
        }
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        if (specNextF.get(key) === entry) specNextF.delete(key);
      });

    entry.promise = p;
    specNextF.set(key, entry);
    return p;
  }

  function hasSpecNext(target = null) {
    if (!config.enabled || !config.warpWatchPrefetch || !config.predictiveWatchUi) return false;
    if (!target) return specNextC.size > 0 || specNextF.size > 0;
    return Boolean(findFreshCacheKey(target) || findInFlightKey(target));
  }

  function claimSpecNext(target, reqSignal = null, { countHit = true } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !config.predictiveWatchUi) return null;
    if (!target || !target.videoId || scannerApi.isLcFor(target.videoId)) return null;

    const hitKey = findFreshCacheKey(target);
    if (hitKey) {
      const rec = specNextC.get(hitKey);
      deleteCacheKey(hitKey, false);
      if (countHit) stats.watchNextHits += 1;
      return Promise.resolve(rec);
    }

    const inFlightKey = findInFlightKey(target);
    if (inFlightKey) {
      const entry = specNextF.get(inFlightKey);
      if (!entry || entry.cancelled) return null;
      entry.claimed = true;
      specNextF.delete(inFlightKey);
      if (entry.abortController) {
        wtBindAbortSignal(reqSignal, () => {
          entry.cancelled = true;
          wtSafeAbort(
            entry.abortController,
            reqSignal.reason !== undefined ? reqSignal.reason : makeAbortError(win)
          );
        });
      }
      return entry.promise.then((rec) => {
        if (rec && !reqSignal?.aborted) {
          if (countHit) stats.watchNextHits += 1;
          return rec;
        }
        return null;
      });
    }

    return null;
  }

  // Option 2: Sequential Top-2 sidebar /next-only prefetch after video.playing + page update
  function collectTopSidebarTargets(maxCount = SPEC_NEXT_SIDEBAR_TOP_N) {
    if (!doc || !isFn(doc.querySelectorAll)) return [];
    const origin = win.location?.origin || 'https://www.youtube.com';
    const curVid = getCachedCurVid();
    const links = doc.querySelectorAll(
      '#secondary yt-lockup-view-model a[href*="/watch?v="], #secondary .ytLockupViewModelHost a[href*="/watch?v="], #secondary .yt-lockup-view-model a[href*="/watch?v="], #secondary a.ytLockupViewModelContentImage[href*="/watch?v="], #secondary a.ytLockupMetadataViewModelTitle[href*="/watch?v="], #secondary ytd-compact-video-renderer a[href*="/watch?v="]'
    );
    const out = [];
    const seen = new Set();
    for (let i = 0; i < links.length && out.length < maxCount; i++) {
      const a = links[i];
      if (!a?.href || hasLinkedCommentParam(win, a.href)) continue;
      const target = extractWatchTargetFromAnchor(a, origin);
      if (!target || !target.videoId || target.videoId === curVid || seen.has(target.videoId)) {
        continue;
      }
      seen.add(target.videoId);
      out.push(target);
    }
    return out;
  }

  function canSplitWarmTarget() {
    return Boolean(pf && (rt.isStream?.() || (!rt.isMob?.() && canUseSplitWatch(win, rt))));
  }

  function collectTopFeedTargets(maxCount = SPEC_NEXT_SIDEBAR_TOP_N) {
    if (!doc || !isFn(doc.querySelectorAll)) return [];
    const origin = win.location?.origin || 'https://www.youtube.com';
    const curVid = getCachedCurVid();
    const vh = win.innerHeight || 900;
    const links = doc.querySelectorAll(SPEC_NEXT_FEED_SELECTOR);
    const out = [];
    const seen = new Set();
    for (let i = 0; i < links.length && out.length < maxCount; i++) {
      const a = links[i];
      if (!a?.href || hasLinkedCommentParam(win, a.href)) continue;
      if (isFn(a.getBoundingClientRect)) {
        const r = a.getBoundingClientRect();
        if (!r || r.width < 40 || r.top < 0 || r.top >= vh) continue;
      }
      const target = extractWatchTargetFromAnchor(a, origin);
      if (!target || !target.videoId || target.videoId === curVid || seen.has(target.videoId)) {
        continue;
      }
      seen.add(target.videoId);
      out.push(target);
    }
    return out;
  }

  function runFeedSequence(seqId, targets, idx) {
    if (seqId !== sidebarSeqGen || idx >= targets.length) return;
    if (!isFeedPrewarmPath(win.location?.pathname || '') || !canRunSpeculative(false)) return;

    const target = targets[idx];
    const nextStep = () => {
      if (seqId !== sidebarSeqGen || idx + 1 >= targets.length) return;
      sidebarTimer = schedTimeout(() => {
        sidebarTimer = null;
        runFeedSequence(seqId, targets, idx + 1);
      }, SPEC_NEXT_SIDEBAR_GAP_MS);
    };

    if (idx < 2 && canSplitWarmTarget()) {
      scannerApi.warmKnownGv?.();
      const started = pf.getWatch(target, { lowPriority: true, preferSplit: true, nextPriority: 'low' });
      if (started) {
        const gwKey = rt.gwF?.size > 0 ? findMatchingWatchKey(rt.gwF, target, null, false) : null;
        const gwEntry = gwKey ? rt.gwF.get(gwKey) : null;
        if (gwEntry?.promise && isFn(gwEntry.promise.finally)) {
          gwEntry.promise.finally(nextStep);
        } else {
          nextStep();
        }
        return;
      }
    }
    if (findFreshCacheKey(target)) {
      nextStep();
      return;
    }
    const p = prefetchSpeculativeNext(target, { source: 'sidebar' });
    if (p) {
      p.finally(nextStep);
    } else {
      nextStep();
    }
  }

  let feedDclWaitBound = false;

  function isFeedHeroImgReady() {
    if (!doc || !isFn(doc.querySelector)) return true;
    try {
      const img = doc.querySelector('ytd-rich-item-renderer img, ytd-video-renderer img');
      if (!img) {
        return Boolean(
          doc.readyState === 'complete' &&
          (!isFn(doc.querySelectorAll) || doc.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer').length === 0)
        );
      }
      return Boolean(img.complete && (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0));
    } catch {
      return true;
    }
  }

  function maybeScheduleFeedPrefetch(retriesLeft = SPEC_NEXT_FEED_MAX_RETRIES, delayMs = SPEC_NEXT_FEED_SETTLE_MS, heroElapsed = SPEC_NEXT_FEED_SETTLE_MS) {
    if (!config.enabled || !config.warpWatchPrefetch || !config.predictiveWatchUi) return;
    const p = win.location?.pathname || '';
    if (!isFeedPrewarmPath(p) || doc?.hidden === true) return;
    if (doc?.readyState === 'loading' && isFn(doc.addEventListener)) {
      if (!feedDclWaitBound) {
        feedDclWaitBound = true;
        doc.addEventListener(
          'DOMContentLoaded',
          () => {
            feedDclWaitBound = false;
            maybeScheduleFeedPrefetch(SPEC_NEXT_FEED_MAX_RETRIES, SPEC_NEXT_FEED_SETTLE_MS, SPEC_NEXT_FEED_SETTLE_MS);
          },
          { once: true, passive: true }
        );
      }
      return;
    }
    if (sidebarTimer !== null) clearSchedTimeout(sidebarTimer);
    const seqId = ++sidebarSeqGen;
    sidebarTimer = schedTimeout(() => {
      sidebarTimer = null;
      if (seqId !== sidebarSeqGen || !isFeedPrewarmPath(win.location?.pathname || '')) return;
      if (!isFeedHeroImgReady() && heroElapsed < SPEC_NEXT_FEED_HERO_CAP_MS) {
        maybeScheduleFeedPrefetch(retriesLeft, SPEC_NEXT_FEED_HERO_POLL_MS, heroElapsed + SPEC_NEXT_FEED_HERO_POLL_MS);
        return;
      }
      const runStart = () => {
        if (
          seqId !== sidebarSeqGen ||
          !isFeedPrewarmPath(win.location?.pathname || '') ||
          !canRunSpeculative(false)
        ) {
          return;
        }
        const targets = collectTopFeedTargets(SPEC_NEXT_FEED_TOP_N);
        if (targets.length > 0) {
          runFeedSequence(seqId, targets, 0);
        } else if (retriesLeft > 0) {
          maybeScheduleFeedPrefetch(retriesLeft - 1, SPEC_NEXT_FEED_RETRY_MS, SPEC_NEXT_FEED_HERO_CAP_MS);
        }
      };
      const ric = natives?.requestIdleCallback || win.requestIdleCallback;
      if (isFn(ric)) {
        ric(runStart, { timeout: 400 });
      } else {
        runStart();
      }
    }, delayMs);
  }

  function runSidebarSequence(seqId, targets, idx) {
    if (seqId !== sidebarSeqGen || idx >= targets.length) return;
    if (win.location?.pathname !== '/watch' || !canRunSpeculative(false)) return;

    const target = targets[idx];
    const nextStep = () => {
      if (seqId !== sidebarSeqGen || idx + 1 >= targets.length) return;
      sidebarTimer = schedTimeout(() => {
        sidebarTimer = null;
        runSidebarSequence(seqId, targets, idx + 1);
      }, SPEC_NEXT_SIDEBAR_GAP_MS);
    };

    if (idx < 2 && canSplitWarmTarget() && !rt.gwF?.size) {
      scannerApi.warmKnownGv?.();
      const started = pf.getWatch(target, { lowPriority: true, preferSplit: true, nextPriority: 'low' });
      if (started) {
        const gwKey = rt.gwF?.size > 0 ? findMatchingWatchKey(rt.gwF, target, null, false) : null;
        const gwEntry = gwKey ? rt.gwF.get(gwKey) : null;
        if (gwEntry?.promise && isFn(gwEntry.promise.finally)) {
          gwEntry.promise.finally(nextStep);
        } else {
          nextStep();
        }
        return;
      }
    }
    if (findFreshCacheKey(target)) {
      nextStep();
      return;
    }
    const p = prefetchSpeculativeNext(target, { source: 'sidebar' });
    if (p) {
      p.finally(nextStep);
    } else {
      nextStep();
    }
  }

  function maybeScheduleSidebarPrefetch() {
    if (!videoPlayedForNav || !pageDataUpdatedForNav) return;
    if (!config.enabled || !config.warpWatchPrefetch || !config.predictiveWatchUi) return;
    if (win.location?.pathname !== '/watch' || doc?.hidden === true) return;
    if (isColdWatchLoad && !coldPageLoaded && doc?.readyState && doc.readyState !== 'complete') return;
    if (sidebarTimer !== null) clearSchedTimeout(sidebarTimer);
    const seqId = ++sidebarSeqGen;
    const settleMs = isColdWatchLoad ? SPEC_NEXT_SIDEBAR_COLD_SETTLE_MS : SPEC_NEXT_SIDEBAR_SETTLE_MS;
    sidebarTimer = schedTimeout(() => {
      sidebarTimer = null;
      const runStart = () => {
        if (seqId !== sidebarSeqGen || win.location?.pathname !== '/watch' || !canRunSpeculative()) return;
        const targets = collectTopSidebarTargets(SPEC_NEXT_SIDEBAR_TOP_N);
        if (targets.length > 0) runSidebarSequence(seqId, targets, 0);
      };
      const ric = natives?.requestIdleCallback || win.requestIdleCallback;
      if (isColdWatchLoad && isFn(ric)) {
        ric(runStart, { timeout: 1500 });
      } else {
        runStart();
      }
    }, settleMs);
  }

  // Option 1: Stabilized mouse hover /next-only prefetch (zero pointermove overhead)
  const hover = wtCreateHoverDwell(ctx, {
    dwellMs: SPEC_NEXT_HOVER_DWELL_MS,
    cooldownMs: SPEC_NEXT_SCROLL_COOLDOWN_MS,
    isEnabled: () => Boolean(config.enabled && config.warpWatchPrefetch && config.predictiveWatchUi),
    allowPointer: (ev) => !ev.pointerType || ev.pointerType === 'mouse' || ev.pointerType === 'pen',
    resolve(ev, el, directAnchor) {
      const anchor = specNextFindWatchAnchor(ev.target, el, directAnchor);
      if (!anchor) {
        const prevTarget = wtExtractPreviewWatchTarget(el || ev.target, rt.lastHoverW);
        if (!prevTarget || !prevTarget.videoId || prevTarget.videoId === getCachedCurVid()) return null;
        const previewHost = (el || ev.target)?.closest?.(WT_VIDEO_PREVIEW_SELECTOR) || el || ev.target;
        rt.lastHoverW = { target: prevTarget, anchor: null, ts: Date.now() };
        return { key: prevTarget.videoId, host: previewHost, target: prevTarget, anchor: null };
      }
      const href = anchor.href;
      if (!href) return null;
      if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute?.('download')) return null;
      const origin = win.location?.origin;
      let target = wt2FastPlainWatchTarget(href, origin);
      if (!target) {
        if (!href.includes('/watch') && !href.includes('/live/')) return null;
        if ((href.includes('lc') || href.includes('%')) && hasLinkedCommentParam(win, href)) return null;
        target = extractWatchTargetFromAnchor(anchor, origin);
        if (!target || !target.videoId) return null;
      }
      if (target.videoId === getCachedCurVid()) return null;
      const host = isFn(anchor.closest)
        ? anchor.closest(WT_VIDEO_CARD_SELECTOR) || anchor.closest(WT_VIDEO_PREVIEW_SELECTOR) || anchor
        : anchor;
      rt.lastHoverW = { target, anchor, ts: Date.now() };
      return { key: target.videoId, host, target, anchor };
    },
    keepOnRelated(rel) {
      const relEl = rel && rel.nodeType === 3 ? rel.parentElement : rel;
      return Boolean(relEl && isFn(relEl.closest) && relEl.closest(WT_VIDEO_PREVIEW_SELECTOR));
    },
    onDwell({ target, anchor }) {
      const enriched = anchor ? extractWatchTargetFromAnchor(anchor, win.location?.origin) || target : target;
      rt.lastHoverW = { target: enriched, anchor, ts: Date.now() };
      ctx.onWarmPlayerAssets?.();
      scannerApi.warmKnownGv?.();
      if (canRunSpeculative(true) && canSplitWarmTarget()) {
        const started = pf.getWatch(enriched, { lowPriority: true, preferSplit: true });
        if (!started) prefetchSpeculativeNext(enriched, { source: 'hover' });
      } else {
        prefetchSpeculativeNext(enriched, { source: 'hover' });
      }
    },
    onLeave() {
      abortUnclaimedInFlight(null);
      rt.abortHover?.(null, { includeUrgent: false, lowPriorityOnly: true });
    },
  });

  if (isFeedPrewarmPath(win.location?.pathname || '')) {
    maybeScheduleFeedPrefetch();
  }

  return {
    hasSpecNext,
    claimSpecNext,
    getStatsSnapshot() {
      return { entries: specNextC.size, bytes: totalCachedBytes, inFlight: specNextF.size };
    },
    onPointerDown(target) {
      hover.clear();
      sidebarTimer = clearTimer(natives, sidebarTimer);
      sidebarSeqGen += 1;
      if (specNextF.size > 0) {
        const keepKey = target?.videoId
          ? getNextCacheKey(target.videoId, target.playlistId, wtZeroBasedPlaylistIndex(target))
          : null;
        abortUnclaimedInFlight(keepKey);
      }
    },
    onNavStart(keepTarget = null) {
      hover.bumpCooldown();
      sidebarTimer = clearTimer(natives, sidebarTimer);
      sidebarSeqGen += 1;
      videoPlayedForNav = false;
      pageDataUpdatedForNav = false;
      isColdWatchLoad = false;
      coldPageLoaded = true;
      if (specNextF.size > 0) {
        const keepKey = keepTarget?.videoId
          ? getNextCacheKey(keepTarget.videoId, keepTarget.playlistId, wtZeroBasedPlaylistIndex(keepTarget))
          : null;
        abortUnclaimedInFlight(keepKey);
      }
    },
    onPageDataUpdated() {
      hover.bumpCooldown(80);
      const p = win.location?.pathname || '';
      if (isFeedPrewarmPath(p)) {
        maybeScheduleFeedPrefetch();
        return;
      }
      if (p !== '/watch') return;
      pageDataUpdatedForNav = true;
      if (isWatchVideoReadyForSidebar()) {
        videoPlayedForNav = true;
      }
      maybeScheduleSidebarPrefetch();
    },
    onVideoPlaying() {
      if (win.location?.pathname !== '/watch') return;
      videoPlayedForNav = true;
      if (doc?.querySelector?.('#secondary a[href*="/watch?v="]')) {
        maybeScheduleSidebarPrefetch();
      }
    },
    pruneExpired,
    clearAll,
  };
}
