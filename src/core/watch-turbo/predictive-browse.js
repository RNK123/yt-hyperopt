import { clearTimer, isFn, onSharedEvent, runWhenDomReady } from '../dom-helpers.js';
import {
  LOCAL_ONLY_BROWSE_IDS,
  getBrowseCacheKey,
  parseOriginUrl,
} from './constants.js';
import {
  extractBrowseTarget,
  extractBrowseTargetFromAnchor,
  extractBrowseTargetFromInteractive,
} from './extractors.js';
import { getFreshCache } from './body-utils.js';
import { hasFreshHomeRec } from './browse-prefetch.js';

const PRED_BROWSE_EXPLICIT_HOME_TTL_MS = 150_000;
const PRED_BROWSE_EXPLICIT_SUBS_TTL_MS = 75_000;
const PRED_BROWSE_HOVER_DWELL_MS = 135;
const PRED_BROWSE_SCROLL_COOLDOWN_MS = 250;
const PRED_BROWSE_HOME_SETTLE_MS = 2500;
const PRED_BROWSE_HOME_RETRY_MS = 1500;
const PRED_BROWSE_HOME_COOLDOWN_MS = 240_000;
const PRED_BROWSE_HOME_TTL_MS = 180_000;

function predBrowseClosestAnchor(target) {
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  const direct = el.closest('a[href]');
  if (direct) return direct;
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

export function createPredictiveBrowsePrefetcher(ctx, rt, pf) {
  const { win, doc, config, natives } = ctx;
  const schedTimeout = natives?.setTimeout || setTimeout;

  let hoverTimer = null;
  let hoveredKey = null;
  let hoveredEl = null;
  let scrollCooldownUntil = 0;

  let activeSpecKey = null;

  let homeWarmTimer = null;
  let homeWarmGen = 0;
  let lastHomeWarmAt = 0;
  let videoPlayedForPage = false;
  let pageDataUpdatedForPage = isWatchOrLivePath();

  function isWatchOrLivePath() {
    const p = win.location?.pathname || '';
    return p === '/watch' || p.startsWith('/live/');
  }

  function hasFreshExplicitCache(browseKey) {
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) return false;
    if (!browseKey) return false;
    const authKey = rt.authKey();
    if (browseKey === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) return true;
    const explicitTtl =
      browseKey === 'FEwhat_to_watch'
        ? PRED_BROWSE_EXPLICIT_HOME_TTL_MS
        : browseKey === 'FEsubscriptions'
          ? PRED_BROWSE_EXPLICIT_SUBS_TTL_MS
          : 0;
    if (!explicitTtl) return false;
    const rec = rt.hiC.get(`browse:${browseKey}::${authKey}`);
    const now = Date.now();
    return Boolean(
      rec &&
        rec.expiresAt > now &&
        typeof rec.storedAt === 'number' &&
        now - rec.storedAt < explicitTtl
    );
  }

  function isSameCurrentRoute(target, anchorHref) {
    if (anchorHref && win.location?.href) {
      const dest = parseOriginUrl(anchorHref, win.location.origin);
      const cur = parseOriginUrl(win.location.href, win.location.origin);
      if (dest && cur && dest.pathname === cur.pathname && dest.search === cur.search) {
        return true;
      }
    }
    if (!target.params) {
      const curBrowse = extractBrowseTarget(win.location?.href, win.location?.origin);
      if (curBrowse && curBrowse.browseId === target.browseId) return true;
    }
    return false;
  }

  function canRunSpeculative() {
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) return false;
    if (doc?.hidden === true || win.navigator?.connection?.saveData === true) return false;
    if (rt.navPending || rt.isVideoLoading?.() || Date.now() < rt.seekUntil) return false;
    return true;
  }

  function clearHoverState() {
    hoverTimer = clearTimer(natives, hoverTimer);
    hoveredKey = null;
    hoveredEl = null;
  }

  function cancelHomeWarmTimer() {
    homeWarmTimer = clearTimer(natives, homeWarmTimer);
    homeWarmGen += 1;
  }

  function abortUnclaimedSpec(keepKey = null) {
    if (!activeSpecKey) return;
    if (keepKey && activeSpecKey === keepKey) return;
    const key = activeSpecKey;
    activeSpecKey = null;
    const entry = rt.brF.get(key);
    if (entry && !entry.claimed) {
      try {
        entry.abortController?.abort?.();
      } catch {}
      rt.brF.delete(key);
    }
  }

  function tryLaunchHomeWarmup(gen, allowRetry) {
    if (gen !== homeWarmGen) return;
    if (!isWatchOrLivePath() || !canRunSpeculative()) return;
    if (
      hasFreshExplicitCache('FEwhat_to_watch') ||
      getFreshCache(rt.brC, 'FEwhat_to_watch') ||
      rt.brF.has('FEwhat_to_watch')
    ) {
      return;
    }
    const now = Date.now();
    if (lastHomeWarmAt > 0 && now - lastHomeWarmAt < PRED_BROWSE_HOME_COOLDOWN_MS) return;

    if (rt.actPf > 0) {
      if (allowRetry) {
        homeWarmTimer = schedTimeout(() => {
          homeWarmTimer = null;
          tryLaunchHomeWarmup(gen, false);
        }, PRED_BROWSE_HOME_RETRY_MS);
      }
      return;
    }
    if (!rt.canStart(1, false)) return;

    abortUnclaimedSpec('FEwhat_to_watch');
    pf.browse(
      { browseId: 'FEwhat_to_watch' },
      '/',
      { urgent: false, lowPriority: true, ttlMs: PRED_BROWSE_HOME_TTL_MS }
    );
    if (rt.brF.has('FEwhat_to_watch')) {
      lastHomeWarmAt = Date.now();
      activeSpecKey = 'FEwhat_to_watch';
    }
  }

  function maybeScheduleHomeWarmup() {
    if (!videoPlayedForPage || (!pageDataUpdatedForPage && rt.navPending)) return;
    if (!isWatchOrLivePath()) return;
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) return;
    if (doc?.hidden === true || win.navigator?.connection?.saveData === true) return;
    if (
      hasFreshExplicitCache('FEwhat_to_watch') ||
      getFreshCache(rt.brC, 'FEwhat_to_watch') ||
      rt.brF.has('FEwhat_to_watch')
    ) {
      return;
    }
    if (lastHomeWarmAt > 0 && Date.now() - lastHomeWarmAt < PRED_BROWSE_HOME_COOLDOWN_MS) return;

    cancelHomeWarmTimer();
    const gen = homeWarmGen;
    homeWarmTimer = schedTimeout(() => {
      homeWarmTimer = null;
      tryLaunchHomeWarmup(gen, true);
    }, PRED_BROWSE_HOME_SETTLE_MS);
  }

  let hoverListenersAttached = false;
  function attachHoverListeners() {
    if (hoverListenersAttached || !doc || !isFn(doc.addEventListener)) return;
    hoverListenersAttached = true;

    const onScrollOrWheel = () => {
      scrollCooldownUntil = Date.now() + PRED_BROWSE_SCROLL_COOLDOWN_MS;
      clearHoverState();
    };
    onSharedEvent(doc, 'scroll', onScrollOrWheel, { passive: true, capture: true });
    onSharedEvent(doc, 'wheel', onScrollOrWheel, { passive: true, capture: true });

    doc.addEventListener(
      'pointerover',
      (ev) => {
        if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) return;
        if (ev.pointerType === 'touch') return;
        if (Date.now() < scrollCooldownUntil || doc.hidden === true) return;

        let target = null;
        let anchorHref = null;
        let hoverHost = null;

        const anchor = predBrowseClosestAnchor(ev.target);
        if (anchor) {
          if (!anchor.href) return;
          if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute?.('download')) return;
          target = extractBrowseTargetFromAnchor(anchor, win.location?.origin);
          anchorHref = anchor.href;
          hoverHost = isFn(anchor.closest)
            ? anchor.closest('ytd-topbar-logo-renderer, ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer') || anchor
            : anchor;
        } else {
          const el = ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
          target = extractBrowseTargetFromInteractive(el);
          hoverHost = isFn(el?.closest)
            ? el.closest('yt-tab-shape, yt-chip-cloud-chip-renderer') || el
            : el;
        }

        if (!target || !target.browseId || LOCAL_ONLY_BROWSE_IDS.has(target.browseId)) return;
        const key = getBrowseCacheKey(target.browseId, target.params);
        if (!key) return;
        if (isSameCurrentRoute(target, anchorHref)) return;
        if (hasFreshExplicitCache(key) || getFreshCache(rt.brC, key) || rt.brF.has(key)) return;
        if (key === hoveredKey && hoverTimer !== null) return;

        clearHoverState();
        hoveredKey = key;
        hoveredEl = hoverHost;
        const dwellTarget = target;
        const dwellHref = anchorHref;
        hoverTimer = schedTimeout(() => {
          hoverTimer = null;
          if (hoveredKey !== key || Date.now() < scrollCooldownUntil) return;
          if (!canRunSpeculative() || !rt.canStart(2, false)) return;
          if (isSameCurrentRoute(dwellTarget, dwellHref)) return;
          if (hasFreshExplicitCache(key) || getFreshCache(rt.brC, key) || rt.brF.has(key)) return;
          abortUnclaimedSpec(key);
          pf.browse(dwellTarget, dwellHref, { urgent: false, lowPriority: true });
          if (rt.brF.has(key)) {
            activeSpecKey = key;
          }
        }, PRED_BROWSE_HOVER_DWELL_MS);
      },
      { passive: true, capture: true }
    );

    doc.addEventListener(
      'pointerout',
      (ev) => {
        if (hoveredKey === null && hoverTimer === null) return;
        const rel = ev.relatedTarget;
        if (rel && hoveredEl && isFn(hoveredEl.contains) && hoveredEl.contains(rel)) {
          return;
        }
        clearHoverState();
      },
      { passive: true, capture: true }
    );
  }

  runWhenDomReady(ctx, attachHoverListeners);

  return {
    hasFreshExplicitCache,
    onPointerDown(browseKey = null) {
      clearHoverState();
      cancelHomeWarmTimer();
      abortUnclaimedSpec(browseKey);
    },
    onNavStart(destBrowseKey = null) {
      scrollCooldownUntil = Math.max(scrollCooldownUntil, Date.now() + PRED_BROWSE_SCROLL_COOLDOWN_MS);
      clearHoverState();
      cancelHomeWarmTimer();
      videoPlayedForPage = false;
      pageDataUpdatedForPage = false;
      abortUnclaimedSpec(destBrowseKey);
    },
    onPageDataUpdated() {
      scrollCooldownUntil = Math.max(scrollCooldownUntil, Date.now() + PRED_BROWSE_SCROLL_COOLDOWN_MS);
      clearHoverState();
      if (!isWatchOrLivePath()) {
        videoPlayedForPage = false;
        pageDataUpdatedForPage = false;
        return;
      }
      pageDataUpdatedForPage = true;
      const v = doc?.querySelector?.('#movie_player video');
      videoPlayedForPage = Boolean(v && v.readyState >= 2 && !v.paused);
      if (videoPlayedForPage) {
        maybeScheduleHomeWarmup();
      }
    },
    onVideoPlaying() {
      if (!isWatchOrLivePath()) return;
      videoPlayedForPage = true;
      if (pageDataUpdatedForPage || !rt.navPending) {
        maybeScheduleHomeWarmup();
      }
    },
    onHidden() {
      clearHoverState();
      cancelHomeWarmTimer();
      abortUnclaimedSpec(null);
    },
    clearAll() {
      clearHoverState();
      cancelHomeWarmTimer();
      abortUnclaimedSpec(null);
      lastHomeWarmAt = 0;
    },
  };
}
