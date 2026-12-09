import { callFetch, clearTimer, extractOriginFast, getApiEndpoint, getRequestUrl, getYtcfgValue, isFn, isGooglevideoHost, isJsonContentType, isMediaPath, isObj, isStr, makeJsonResponse, onSharedEvent, parseNavigableSameOriginUrl, readJsonStorage, runWhenDomReady, scheduleIdle, setBounded, whenDocRootReady, writeJsonStorage } from './dom-helpers.js';
import { createMenuHeightManager } from './page-load-accelerator/menu-heights.js';
import { createColdLoadPreloader } from './page-load-accelerator/cold-preload.js';
import { createPageLoadWarmups } from './page-load-accelerator/warmups.js';
import { createGoogleFontDeferrer } from './page-load-accelerator/font-defer.js';

const CACHE_POLICIES = [
  { endpoint: 'guide', key: 'guide', group: 'guide', ttlMs: 300_000 },
  { endpoint: 'account/account_menu', key: 'account_menu', group: 'account', ttlMs: 300_000 },
  { endpoint: 'notification/get_unseen_count', key: 'unseen_count', group: 'notif', ttlMs: 60_000 },
];

const CACHE_POLICY_BY_ENDPOINT = new Map(CACHE_POLICIES.map((p) => [p.endpoint, p]));

// i.ytimg.com, yt3.ggpht.com, yt3.googleusercontent.com & www.gstatic.com assets load without crossorigin;
// fonts.gstatic.com serves WOFF2 fonts + SVG icon fetch() calls over CORS (anonymous pool).
const CDN_ORIGINS = [
  { origin: 'https://i.ytimg.com', anonymous: false },
  { origin: 'https://yt3.ggpht.com', anonymous: false },
  { origin: 'https://yt3.googleusercontent.com', anonymous: false },
  { origin: 'https://www.gstatic.com', anonymous: false },
  { origin: 'https://fonts.gstatic.com', anonymous: true },
  { origin: 'https://fonts.googleapis.com', anonymous: false },
];
const DYNAMIC_PRECONNECT_TTL_MS = 30_000;
const MAX_PRECONNECT_ENTRIES = 10;

function getInvalidationGroupFromEndpoint(ep) {
  if (!ep) return null;
  const c0 = ep.charCodeAt(0);
  if (c0 === 115 && ep.startsWith('subscription/')) return 'guide';
  if (c0 === 112 && ep.startsWith('playlist/')) return 'guide';
  if (c0 === 98 && ep === 'browse/edit_playlist') return 'guide';
  if (c0 === 97 && ep === 'account/set_setting') return 'account';
  if (
    c0 === 110 &&
    (ep.startsWith('notification/modify_') ||
      ep.startsWith('notification/record_') ||
      ep === 'notification/get_notification_menu' ||
      ep === 'notification/opt_out')
  ) {
    return 'notif';
  }
  return null;
}

export function getCachePolicy(rawUrl) {
  const ep = getApiEndpoint(rawUrl);
  return ep ? CACHE_POLICY_BY_ENDPOINT.get(ep) || null : null;
}

export function getInvalidationGroup(rawUrl) {
  return getInvalidationGroupFromEndpoint(getApiEndpoint(rawUrl));
}

export function installPageLoadAccelerator(ctx, getSpaGuard) {
  const { win, doc, config, stats, natives } = ctx;

  // 1. Early CDN Preconnect Warmup (deferred via one-shot root observer if head/html not yet parsed at document-start)
  const preconnected = new Map(); // key -> { el, ts, dynamic }
  const pendingPreconnects = new Map(); // key -> { origin, anonymous, dynamic }

  function attachPreconnect(origin, anonymous, dynamic) {
    if (!config.enabled || !config.cdnPreconnect || !origin) return;
    if (win.location?.origin && origin === win.location.origin) return;
    const target = doc.head || doc.documentElement;
    const key = `${origin}|${anonymous ? '1' : '0'}`;
    if (!target) {
      if (!pendingPreconnects.has(key)) {
        pendingPreconnects.set(key, { origin, anonymous, dynamic });
        whenDocRootReady(doc, win, flushPendingPreconnects);
      }
      return;
    }
    const prev = preconnected.get(key);
    if (prev) return;
    if (preconnected.size >= MAX_PRECONNECT_ENTRIES) {
      for (const [oldKey, rec] of preconnected.entries()) {
        if (rec.dynamic) {
          rec.el?.remove?.();
          preconnected.delete(oldKey);
          break;
        }
      }
    }
    const link = doc.createElement('link');
    link.rel = 'preconnect';
    link.href = origin;
    if (anonymous) {
      link.crossOrigin = 'anonymous';
    }
    target.appendChild(link);
    preconnected.set(key, { el: link, ts: Date.now(), dynamic });
    stats.preconnectsInjected += 1;
  }

  function flushPendingPreconnects() {
    if (pendingPreconnects.size === 0) return;
    const items = [...pendingPreconnects.values()];
    pendingPreconnects.clear();
    for (let i = 0; i < items.length; i++) {
      attachPreconnect(items[i].origin, items[i].anonymous, items[i].dynamic);
    }
  }

  function injectPreconnect(origin, anonymous = true) {
    attachPreconnect(origin, anonymous, true);
  }

  function warmLastMediaOrigin() {
    // Removed speculative localStorage-guessed googlevideo /generate_204 warming.
  }

  for (let i = 0; i < CDN_ORIGINS.length; i++) {
    attachPreconnect(CDN_ORIGINS[i].origin, CDN_ORIGINS[i].anonymous, false);
  }

  // 2. Read-Only API Short-TTL Cache & Non-Blocking In-Flight Deduplication
  const apiCache = new Map();
  const inFlight = new Map();
  const groupGen = new Map();
  const swrRevalidating = new Set();
  const SWR_PREFIX = 'ytho_swr_v1:';
  const SWR_L2_PREFIX = 'ytho_swr_l2_v1:';
  const SWR_MAX_BYTES = 256 * 1024;
  const SWR_REVALIDATE_AGE_MS = 30_000;

  function getL2SwrKey(policy) {
    return policy && (policy.key === 'guide' || policy.key === 'account_menu')
      ? `${SWR_L2_PREFIX}${policy.group}:${policy.key}`
      : null;
  }

  function getSwrStorageKey(policy) {
    if (!policy || (policy.key !== 'guide' && policy.key !== 'account_menu')) return null;
    const loggedIn = getYtcfgValue(win, 'LOGGED_IN');
    if (loggedIn === undefined) return null;
    const sessionIdx = getYtcfgValue(win, 'SESSION_INDEX') ?? '';
    const delegatedId = getYtcfgValue(win, 'DELEGATED_SESSION_ID') ?? '';
    const hl = getYtcfgValue(win, 'HL') ?? '';
    const gl = getYtcfgValue(win, 'GL') ?? '';
    return `${SWR_PREFIX}${policy.group}:${policy.key}:${Boolean(loggedIn)}:${sessionIdx}:${delegatedId}:${hl}:${gl}:${config.cleanMenus ? '1' : '0'}`;
  }

  function readSwrCache(swrKey, policy = null) {
    if (!swrKey) return null;
    const rec = readJsonStorage(win.sessionStorage, swrKey);
    if (rec && isStr(rec.bodyText) && rec.expiresAt) return rec;
    const l2Key = getL2SwrKey(policy);
    const wrap = l2Key ? readJsonStorage(win.localStorage, l2Key) : null;
    const l2Rec = wrap?.rec;
    if (wrap?.swrKey !== swrKey || !l2Rec || !isStr(l2Rec.bodyText) || !l2Rec.expiresAt) return null;
    if (l2Rec.expiresAt <= Date.now()) {
      try { win.localStorage?.removeItem?.(l2Key); } catch {}
      return null;
    }
    writeJsonStorage(win.sessionStorage, swrKey, l2Rec);
    return l2Rec;
  }

  function writeSwrCache(swrKey, rec, startGen = null, policy = null) {
    if (!swrKey || !rec || !isStr(rec.bodyText)) return;
    if (rec.bodyText.length > SWR_MAX_BYTES) return;
    const l2Key = getL2SwrKey(policy);
    const doWrite = () => {
      if (startGen !== null && (groupGen.get(rec.group) || 0) !== startGen) return;
      writeJsonStorage(win.sessionStorage, swrKey, rec);
      if (l2Key) writeJsonStorage(win.localStorage, l2Key, { swrKey, rec });
    };
    if (isFn(win.requestIdleCallback)) {
      try {
        win.requestIdleCallback(doWrite, { timeout: 1500 });
        return;
      } catch {
        // Fall through to synchronous write
      }
    }
    doWrite();
  }

  function purgeSwrStorage(store, prefix) {
    if (!store) return;
    try {
      for (let i = store.length - 1; i >= 0; i--) {
        const k = store.key(i);
        if (k && k.startsWith(prefix)) store.removeItem(k);
      }
    } catch {
      // Ignore
    }
  }

  function purgeSwrGroup(group) {
    purgeSwrStorage(win.sessionStorage, group ? `${SWR_PREFIX}${group}:` : SWR_PREFIX);
    purgeSwrStorage(win.localStorage, group ? `${SWR_L2_PREFIX}${group}:` : SWR_L2_PREFIX);
  }

  function invalidateGroup(group) {
    groupGen.set(group, (groupGen.get(group) || 0) + 1);
    for (const [k, rec] of apiCache.entries()) {
      if (rec.group === group) apiCache.delete(k);
    }
    purgeSwrGroup(group);
    for (const [k, flight] of inFlight.entries()) {
      if (flight && flight.group === group) inFlight.delete(k);
    }
  }

  const menuHeights = createMenuHeightManager(ctx);

  const coldPreload = createColdLoadPreloader(ctx);
  const fonts = createGoogleFontDeferrer(ctx);
  const stopSharedHeadObserver = () => {
    coldPreload.stop();
    fonts.stop();
  };
  if (config.enabled && config.instantWatchPaint) {
    coldPreload.initHead((node) => {
      if (config.enabled && config.instantWatchPaint) fonts.inspectNode(node);
    });
  }

  const warmups = createPageLoadWarmups(ctx, attachPreconnect, coldPreload.preloadThumbs);

  function storeApiCacheEntry(cacheKey, swrKey, policy, startGen, res, contentType, bodyText, meta = null) {
    if (!config.enabled || !config.apiResponseCache) return;
    if ((groupGen.get(policy.group) || 0) !== startGen) return;
    const now = Date.now();
    const rec = {
      bodyText,
      status: res.status,
      statusText: res.statusText || 'OK',
      contentType,
      ts: now,
      expiresAt: now + policy.ttlMs,
      group: policy.group,
    };
    if (meta) {
      if (meta.trimmed) rec.trimmed = true;
      if (meta.menuStyle) rec.menuStyle = meta.menuStyle;
      if (meta.estimatedHeight) rec.estimatedHeight = meta.estimatedHeight;
    }
    setBounded(apiCache, cacheKey, rec, 8);
    writeSwrCache(swrKey, rec, startGen, policy);
  }

  function awaitSharedFlight(flight) {
    return flight.promise.then((res) => {
      flight.waiters -= 1;
      if (!res || !isFn(res.clone)) return res;
      return flight.waiters > 0 ? res.clone() : res;
    });
  }

  function handleFetch(input, init, urlStr, nativeFetch, thisArg, args, precomputedEndpoint = null) {
    if (!config.enabled) return null;
    if (win.ytInitialPlayerResponse) {
      warmups.warmMediaIfChanged();
    }
    const cacheEnabled = Boolean(config.apiResponseCache);
    const cleanMenusEnabled = Boolean(config.cleanMenus);
    if (!cacheEnabled && !cleanMenusEnabled) return null;
    if ((init && init.signal && init.signal.aborted) || (input && input.signal && input.signal.aborted)) {
      return null;
    }

    const ep = precomputedEndpoint !== null ? precomputedEndpoint : getApiEndpoint(urlStr);
    if (!ep) return null;

    if (cacheEnabled) {
      const invGroup = getInvalidationGroupFromEndpoint(ep);
      if (invGroup) {
        invalidateGroup(invGroup);
        return null;
      }
    }

    const policy = CACHE_POLICY_BY_ENDPOINT.get(ep);
    if (!policy) return null;

    const isStrInput = isStr(input);

    const shouldTrimMenu =
      cleanMenusEnabled && (policy.key === 'account_menu' || policy.key === 'guide');
    if (!cacheEnabled && !shouldTrimMenu) return null;

    const rawMethod = (init && init.method) || (!isStrInput && input && input.method) || 'GET';
    const method = rawMethod === 'POST' || rawMethod === 'GET' ? rawMethod : rawMethod.toUpperCase();
    if (method !== 'GET' && method !== 'POST') return null;

    const canCache =
      cacheEnabled && !(init && init.body !== undefined && !isStr(init.body));
    if (!canCache && !shouldTrimMenu) return null;

    const swrKey = getSwrStorageKey(policy);
    const trimKey =
      policy.key === 'guide' || policy.key === 'account_menu'
        ? cleanMenusEnabled
          ? ':t1'
          : ':t0'
        : '';
    const cacheKey = swrKey ? `${swrKey}:${method}` : `${policy.key}${trimKey}:${method}`;
    if (canCache) {
      const now = Date.now();
      let cached = apiCache.get(cacheKey);
      let fromSwr = false;
      if (!cached && swrKey) {
        cached = readSwrCache(swrKey, policy);
        if (cached) {
          if (cached.expiresAt > now) {
            setBounded(apiCache, cacheKey, cached, 8);
            fromSwr = true;
          } else {
            try {
              win.sessionStorage.removeItem(swrKey);
            } catch {
              // Ignore storage errors
            }
            cached = null;
          }
        }
      }
      if (cached) {
        if (cached.expiresAt > now) {
          stats.apiCacheHits += 1;
          if (fromSwr && now - (cached.ts || 0) > SWR_REVALIDATE_AGE_MS && !swrRevalidating.has(swrKey)) {
            const startGen = groupGen.get(policy.group) || 0;
            let bgInput = input;
            if (!isStr(input) && isFn(input?.clone)) {
              try {
                bgInput = input.clone();
              } catch {
                bgInput = null;
              }
            }
            if (bgInput) {
              swrRevalidating.add(swrKey);
              const bgInit = isObj(init) ? { ...init, priority: 'low' } : { priority: 'low' };
              Promise.resolve(nativeFetch.call(thisArg, bgInput, bgInit))
                .then((res) => {
                  if (!res || res.status !== 200 || !isFn(res.text)) return;
                  const ct = res.headers?.get?.('Content-Type') || 'application/json';
                  return res.text().then((bodyText) => {
                    if (shouldTrimMenu && isJsonContentType(ct)) {
                      const trimmedRes = menuHeights.trim(policy.key, bodyText, false);
                      storeApiCacheEntry(cacheKey, swrKey, policy, startGen, res, ct, trimmedRes.bodyText, trimmedRes);
                    } else {
                      storeApiCacheEntry(cacheKey, swrKey, policy, startGen, res, ct, bodyText);
                    }
                  });
                })
                .catch(() => {})
                .finally(() => {
                  swrRevalidating.delete(swrKey);
                });
            }
          }
          let outBodyText = cached.bodyText;
          if (shouldTrimMenu && isJsonContentType(cached.contentType)) {
            if (cached.trimmed) {
              if (cached.menuStyle) {
                menuHeights.applyMeta(policy.key, cached.menuStyle, cached.estimatedHeight);
              }
            } else {
              const trimmedRes = menuHeights.trim(policy.key, cached.bodyText, true);
              outBodyText = trimmedRes.bodyText;
            }
          }
          return Promise.resolve(
            outBodyText === cached.bodyText
              ? makeJsonResponse(win, cached)
              : makeJsonResponse(win, { ...cached, bodyText: outBodyText })
          );
        }
        apiCache.delete(cacheKey);
      }
    }

    const reqSignal = (init && init.signal) || (!isStrInput && input && input.signal) || null;
    const canShareFlight = canCache && !reqSignal;

    const existingFlight = canShareFlight ? inFlight.get(cacheKey) : null;
    if (existingFlight) {
      stats.apiDeduplicated += 1;
      existingFlight.waiters += 1;
      return awaitSharedFlight(existingFlight);
    }

    const startGen = groupGen.get(policy.group) || 0;
    const entry = { promise: null, waiters: 1, group: policy.group };
    const clearFlight = () => {
      if (canShareFlight && inFlight.get(cacheKey) === entry) {
        inFlight.delete(cacheKey);
      }
    };
    entry.promise = callFetch(nativeFetch, thisArg, input, init, args).then(
      (res) => {
        clearFlight();
        if (!res || res.status !== 200) return res;
        const contentType = res.headers?.get?.('Content-Type') || 'application/json';
        if (
          shouldTrimMenu &&
          !canCache &&
          ctx.hasJsonParseHook &&
          isFn(res.json) &&
          isJsonContentType(contentType)
        ) {
          const origJson = res.json.bind(res);
          try {
            res.json = function hyperTrimmedMenuJson() {
              return origJson().then((obj) => {
                if (isObj(obj)) menuHeights.trimObj(obj, policy.key, true);
                return obj;
              });
            };
            return res;
          } catch {
            // Fall through to text rewrite if Response.json is non-writable
          }
        }
        if (
          shouldTrimMenu &&
          isFn(res.text) &&
          isFn(win.Response) &&
          isJsonContentType(contentType)
        ) {
          return res.text().then((bodyText) => {
            const trimmedRes = menuHeights.trim(policy.key, bodyText, true);
            if (canCache) {
              storeApiCacheEntry(
                cacheKey,
                getSwrStorageKey(policy),
                policy,
                startGen,
                res,
                contentType,
                trimmedRes.bodyText,
                trimmedRes
              );
            }
            return makeJsonResponse(win, {
              bodyText: trimmedRes.bodyText,
              status: res.status,
              statusText: res.statusText || 'OK',
              contentType,
            });
          });
        }
        if (canCache && isFn(res.clone)) {
          res
            .clone()
            .text()
            .then((bodyText) => {
              storeApiCacheEntry(
                cacheKey,
                getSwrStorageKey(policy),
                policy,
                startGen,
                res,
                contentType,
                bodyText
              );
            })
            .catch(() => {});
        }
        return res;
      },
      (err) => {
        clearFlight();
        throw err;
      }
    );
    if (canShareFlight) {
      inFlight.set(cacheKey, entry);
    }

    return awaitSharedFlight(entry);
  }

  if (!ctx.useUnifiedFetch && isFn(win.fetch)) {
    const nativeFetch = win.fetch;
    win.fetch = function hyperCachedFetch(input, init) {
      const urlStr = getRequestUrl(input);
      const handled = handleFetch(input, init, urlStr, nativeFetch, this, arguments);
      if (handled) return handled;
      return nativeFetch.apply(this, arguments);
    };
  }

  // 3. Speculative Document Prefetch for Armed Heap Resets
  let prefetchLink = null;
  let hoverTimer = null;

  function triggerPrefetchForAnchor(anchor) {
    if (!config.enabled || !config.speculativePrefetch) return;
    const spaGuard = isFn(getSpaGuard) ? getSpaGuard() : null;
    if (!spaGuard || !isFn(spaGuard.isResetArmed) || !spaGuard.isResetArmed()) {
      return;
    }
    const url = parseNavigableSameOriginUrl(anchor, win);
    if (!url) return;

    if (!prefetchLink) {
      prefetchLink = doc.createElement('link');
      prefetchLink.id = 'yt-hyperopt-prefetch';
      prefetchLink.rel = 'prefetch';
      prefetchLink.as = 'document';
      const head = doc.head || doc.documentElement;
      if (head) head.appendChild(prefetchLink);
    }
    if (prefetchLink.href !== url.href) {
      prefetchLink.href = url.href;
      stats.speculativePrefetches += 1;
    }
  }

  function triggerPrefetch(target) {
    const anchor = target && isFn(target.closest) ? target.closest('a[href]') : null;
    if (anchor) triggerPrefetchForAnchor(anchor);
  }

  if (!ctx.useUnifiedPointer && doc && isFn(doc.addEventListener)) {
    doc.addEventListener(
      'pointerover',
      (ev) => {
        if (hoverTimer !== null) natives.clearTimeout(hoverTimer);
        hoverTimer = natives.setTimeout(() => {
          hoverTimer = null;
          triggerPrefetch(ev.target);
        }, 180);
      },
      { passive: true, capture: true }
    );
    doc.addEventListener(
      'pointerdown',
      (ev) => {
        hoverTimer = clearTimer(natives, hoverTimer);
        triggerPrefetch(ev.target);
      },
      { passive: true, capture: true }
    );
  }

  onSharedEvent(doc, 'visibilitychange', () => {
    if (!doc.hidden || apiCache.size === 0) return;
    const now = Date.now();
    for (const [k, rec] of apiCache.entries()) {
      if (!rec || rec.expiresAt <= now) apiCache.delete(k);
    }
  }, { passive: true });

  // 4. Player Asset Warmup, Initial Media Origin & ytInitialData SSR Trimmer
  warmups.hookPr();
  warmups.hookData();

  if (win && isFn(win.addEventListener)) {
    warmups.scheduleAssets();
    runWhenDomReady(ctx, () => {
      stopSharedHeadObserver();
      warmups.warmMedia();
      menuHeights.restore();
    });
    onSharedEvent(win, 'yt-navigate-start', () => {
      warmups.resetGrid();
      coldPreload.clearSpaPreloads();
    }, { passive: true });
    onSharedEvent(
      win,
      'yt-page-data-fetched',
      (ev) => {
        const pd = ev?.detail?.pageData;
        const spaPr = pd?.playerResponse;
        if (isObj(spaPr)) warmups.warmMediaFromResp(spaPr, true);
        else warmups.warmMedia();
        if (pd) warmups.stageSpaHome(pd);
      },
      { passive: true }
    );
    onSharedEvent(win, 'yt-navigate-finish', () => {
      warmups.flushAfterNav();
      scheduleIdle(natives, warmups.warmAssets, 2000, 500);
      warmups.warmAvatar();
      menuHeights.restore();
    }, { passive: true });
  }

  warmups.warmAvatar();

  // 5. Non-render-blocking Google Fonts CSS upgrade (observed via shared head observer)

  function clearMemoryCache() {
    apiCache.clear();
  }

  return {
    handleFetch,
    triggerPrefetchForAnchor,
    injectPreconnect,
    warmLastMediaOrigin,
    warmPlayerAssets: warmups.warmAssets,
    warmPlayerAssetsForIntent: warmups.warmAssetsForIntent,
    onPlayerAssetsDiscovered: warmups.onAssetsDiscovered,
    warmInitialMediaOrigin: warmups.warmMedia,
    preloadSpaThumbs: coldPreload.preloadSpaThumbs,
    trimMenuObject: menuHeights.trimObj,
    clearMemoryCache,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('cleanMenus')) {
        if (!config.enabled || !config.cleanMenus) {
          menuHeights.clear();
        } else {
          menuHeights.restore();
        }
        if (!changedKeys || changedKeys.has('cleanMenus')) {
          invalidateGroup('guide');
          invalidateGroup('account');
        }
      }
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('instantWatchPaint')) {
        if (!config.enabled || !config.instantWatchPaint) {
          fonts.stop();
          fonts.restore();
        }
      }
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('cdnPreconnect')) {
        if (!config.enabled || !config.cdnPreconnect) {
          stopSharedHeadObserver();
        } else {
          for (let i = 0; i < CDN_ORIGINS.length; i++) {
            attachPreconnect(CDN_ORIGINS[i].origin, CDN_ORIGINS[i].anonymous, false);
          }
          warmups.warmAvatar();
          warmups.warmAssets();
        }
      }
      if (changedKeys && !changedKeys.has('enabled') && !changedKeys.has('apiResponseCache')) {
        return;
      }
      if (!config.enabled || !config.apiResponseCache) {
        for (let i = 0; i < CACHE_POLICIES.length; i++) {
          const grp = CACHE_POLICIES[i].group;
          groupGen.set(grp, (groupGen.get(grp) || 0) + 1);
        }
        apiCache.clear();
        inFlight.clear();
        purgeSwrGroup(null);
      }
    },
  };
}
