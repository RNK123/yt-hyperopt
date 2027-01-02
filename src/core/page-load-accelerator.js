import {
  callFetch,
  getApiEndpoint,
  getYtcfgValue,
  getRequestUrl,
  isChannelPath,
  isFn,
  isJsonContentType,
  isMediaPath,
  isObj,
  isStr,
  makeJsonResponse,
  onSharedEvent,
  runWhenDomReady,
  whenDocRootReady,
} from './dom-helpers.js';
import { plaCreateMenuHeightManager } from './page-load-accelerator/menu-height.js';
import { plaCreateDeferredWarmups } from './page-load-accelerator/deferred-warmups.js';
import { createColdLoadPreloader } from './page-load-accelerator/cold-preload.js';
import { createPageLoadWarmups } from './page-load-accelerator/warmups.js';
import { createGoogleFontDeferrer } from './page-load-accelerator/font-defer.js';

const MENU_ENDPOINTS = new Map([
  ['guide', 'guide'],
  ['account/account_menu', 'account_menu'],
]);

// Static CDN preconnects (DNS/TCP/TLS handshake only — zero speculative asset or /generate_204 downloads).
const CDN_ORIGINS = [
  { origin: 'https://i.ytimg.com', anonymous: false, key: 'https://i.ytimg.com|0' },
  { origin: 'https://fonts.gstatic.com', anonymous: true, key: 'https://fonts.gstatic.com|1' },
  { origin: 'https://yt3.ggpht.com', anonymous: false, key: 'https://yt3.ggpht.com|0' },
  { origin: 'https://www.gstatic.com', anonymous: false, key: 'https://www.gstatic.com|0' },
];
const MAX_PRECONNECT_ENTRIES = 10;
const PLA_ACCOUNT_MENU_CACHE_TTL_MS = 60000;
const PLA_ACCOUNT_MENU_CACHE_MAX = 4;

const PLA_NOOP_MENUS = { restore() {}, clear() {}, trim: (_k, t) => t, trimObj() {} };
const PLA_NOOP_DEFERRED_WARMUPS = {
  warmAssetsForIntent() {},
  preloadSpaThumbs: () => 0,
  preloadWatch: () => 0,
  clearSpaPreloads() {},
};

export function installPageLoadAccelerator(ctx) {
  const { win, doc, config, stats } = ctx;

  // 1. Early CDN Preconnect Warmup (deferred via one-shot root observer if head/html not yet parsed at document-start)
  const preconnected = new Map();
  const pendingPreconnects = new Map();

  function attachPreconnect(origin, anonymous, dynamic, preKey = null) {
    if (!config.enabled || !config.cdnPreconnect || !origin) return;
    if (win.location?.origin && origin === win.location.origin) return;
    const target = doc.head || doc.documentElement;
    const key = preKey || `${origin}|${anonymous ? '1' : '0'}`;
    if (!target) {
      if (!pendingPreconnects.has(key)) {
        pendingPreconnects.set(key, { origin, anonymous, dynamic, preKey: key });
        whenDocRootReady(doc, win, flushPendingPreconnects);
      }
      return;
    }
    if (preconnected.has(key)) return;
    if (preconnected.size >= MAX_PRECONNECT_ENTRIES) {
      for (const [oldKey, rec] of preconnected.entries()) {
        if (rec.dynamic) {
          rec.el?.remove?.();
          preconnected.delete(oldKey);
          break;
        }
      }
      if (preconnected.size >= MAX_PRECONNECT_ENTRIES) return;
    }
    const link = doc.createElement('link');
    link.rel = 'preconnect';
    link.href = origin;
    if (anonymous) link.crossOrigin = 'anonymous';
    target.appendChild(link);
    preconnected.set(key, { el: link, dynamic });
    stats.preconnectsInjected += 1;
  }

  function flushPendingPreconnects() {
    if (pendingPreconnects.size === 0) return;
    const items = [...pendingPreconnects.values()];
    pendingPreconnects.clear();
    for (let i = 0; i < items.length; i++) {
      attachPreconnect(items[i].origin, items[i].anonymous, items[i].dynamic, items[i].preKey);
    }
  }

  const injectPreconnect = (origin, anonymous = true) => attachPreconnect(origin, anonymous, true);

  function warmMediaOrigin(origin) {
    if (!config.enabled || !config.cdnPreconnect || !isStr(origin) || !origin) return;
    attachPreconnect(origin, true, true);
  }

  ctx.onWarmMediaOrigin = warmMediaOrigin;

  const bootPath = win.location?.pathname || '';
  const isColdLoading = doc?.readyState === 'loading';
  const isColdHomeBoot = bootPath === '/' && (!doc?.readyState || isColdLoading);
  const isColdWatchBoot = bootPath === '/watch' && (!doc?.readyState || isColdLoading);
  const isColdMediaBoot = isColdWatchBoot || (isColdLoading && isMediaPath(bootPath));
  const isColdChannelBoot = isColdLoading && isChannelPath(bootPath);

  if (isColdMediaBoot) {
    for (const idx of [0, 3]) {
      const c = CDN_ORIGINS[idx];
      attachPreconnect(c.origin, c.anonymous, false, c.key);
    }
    runWhenDomReady(ctx, () => {
      for (const idx of [1, 2]) {
        const c = CDN_ORIGINS[idx];
        attachPreconnect(c.origin, c.anonymous, false, c.key);
      }
    });
  } else if (isColdHomeBoot || (isColdLoading && !isColdChannelBoot)) {
    for (let i = 0; i < 2; i++) {
      const c = CDN_ORIGINS[i];
      attachPreconnect(c.origin, c.anonymous, false, c.key);
    }
    runWhenDomReady(ctx, () => {
      for (let i = 2; i < CDN_ORIGINS.length; i++) {
        const c = CDN_ORIGINS[i];
        attachPreconnect(c.origin, c.anonymous, false, c.key);
      }
    });
  } else if (isColdChannelBoot) {
    for (const idx of [0, 2]) {
      const c = CDN_ORIGINS[idx];
      attachPreconnect(c.origin, c.anonymous, false, c.key);
    }
    runWhenDomReady(ctx, () => {
      for (const idx of [1, 3]) {
        const c = CDN_ORIGINS[idx];
        attachPreconnect(c.origin, c.anonymous, false, c.key);
      }
    });
  } else {
    for (const idx of [0, 3]) {
      const c = CDN_ORIGINS[idx];
      attachPreconnect(c.origin, c.anonymous, false, c.key);
    }
    runWhenDomReady(ctx, () => {
      for (const idx of [1, 2]) {
        const c = CDN_ORIGINS[idx];
        attachPreconnect(c.origin, c.anonymous, false, c.key);
      }
    });
  }

  let menuHeightFactory = typeof plaCreateMenuHeightManager === 'function' ? plaCreateMenuHeightManager : null;
  let menuHeightsInst = null;
  const getMenuHeights = (required = false) => {
    if (required && !menuHeightFactory) ctx.onMenuRequired?.();
    return menuHeightsInst || (menuHeightFactory ? (menuHeightsInst = menuHeightFactory(ctx)) : PLA_NOOP_MENUS);
  };
  function attachMenuHeightManager(factory) {
    if (menuHeightFactory || !isFn(factory)) return;
    menuHeightFactory = factory;
    if (config.enabled && config.cleanMenus) getMenuHeights().restore();
  }

  let coldPreloadInst = null;
  const getColdPreload = () => coldPreloadInst || (coldPreloadInst = createColdLoadPreloader(ctx));
  const fonts = createGoogleFontDeferrer(ctx);
  const stopSharedHeadObserver = () => { coldPreloadInst?.stop(); fonts.stop(); };
  if (config.enabled && config.instantWatchPaint) fonts.init();

  const warmups = createPageLoadWarmups(
    ctx,
    attachPreconnect,
    null,
    (pr) => getColdPreload().preloadWatchPoster(pr),
    (asType, href, highPriority) => getColdPreload().injectAssetPreload(asType, href, highPriority),
    warmMediaOrigin
  );

  let deferredWarmupsFactory = typeof plaCreateDeferredWarmups === 'function' ? plaCreateDeferredWarmups : null;
  let deferredWarmupsInst = null;
  const getDeferredWarmups = () => {
    if (deferredWarmupsInst) return deferredWarmupsInst;
    if (!deferredWarmupsFactory) return PLA_NOOP_DEFERRED_WARMUPS;
    const cp = getColdPreload();
    deferredWarmupsInst = deferredWarmupsFactory(ctx, {
      getDiscoveredAssets: warmups.getDiscoveredAssets,
      setDiscoveredAssets: warmups.onAssetsDiscovered,
      canPreload: cp.canPreload,
      injectPreloadLink: cp.injectPreloadLink,
      preloadedUrls: cp.preloadedUrls,
    });
    return deferredWarmupsInst;
  };
  function attachDeferredWarmups(factory) {
    if (deferredWarmupsFactory || !isFn(factory)) return;
    deferredWarmupsFactory = factory;
  }

  let mediaWarmedOnFetch = false;

  const accountMenuCache = new Map();
  function clearAccountMenuCache() {
    if (accountMenuCache.size > 0) accountMenuCache.clear();
  }
  function buildAccountMenuCacheKey(urlStr, input, init) {
    if (init && init.body != null && !isStr(init.body)) return null;
    const darkFlag = doc?.documentElement?.hasAttribute?.('dark') ? 1 : 0;
    const sessionSig = `${Boolean(getYtcfgValue(win, 'LOGGED_IN'))}:${getYtcfgValue(win, 'SESSION_INDEX') ?? ''}:${getYtcfgValue(win, 'DELEGATED_SESSION_ID') ?? ''}:${getYtcfgValue(win, 'HL') ?? ''}:${getYtcfgValue(win, 'GL') ?? ''}:${darkFlag}`;
    let bodyTag = '';
    if (isStr(init?.body)) {
      const raw = init.body;
      if (raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw);
          if (isObj(parsed)) {
            const stable = {};
            for (const k of Object.keys(parsed)) {
              if (k !== 'context') stable[k] = parsed[k];
            }
            if (isObj(parsed?.context?.user)) stable.__u = parsed.context.user;
            bodyTag = JSON.stringify(stable);
          } else {
            bodyTag = raw;
          }
        } catch {
          bodyTag = raw;
        }
      } else {
        bodyTag = raw;
      }
    } else if (input && !isStr(input)) {
      bodyTag = `req:${input?.headers?.get?.('content-type') || ''}:${input?.headers?.get?.('content-encoding') || ''}`;
    } else {
      bodyTag = '';
    }
    return `${urlStr}\0${sessionSig}\0${bodyTag}`;
  }
  function storeAccountMenuCache(cacheKey, bodyText, contentType) {
    if (!cacheKey || !bodyText) return;
    if (accountMenuCache.size >= PLA_ACCOUNT_MENU_CACHE_MAX && !accountMenuCache.has(cacheKey)) {
      const firstKey = accountMenuCache.keys().next().value;
      if (firstKey !== undefined) accountMenuCache.delete(firstKey);
    }
    accountMenuCache.set(cacheKey, { bodyText, contentType, ts: Date.now() });
  }
  function invalidateIfInsideMenu(ev) {
    if (accountMenuCache.size === 0) return;
    if (ev?.type === 'keydown' && !(ev.key === 'Enter' || ev.key === ' ')) return;
    if (ev?.target?.closest?.('ytd-multi-page-menu-renderer')) clearAccountMenuCache();
  }

  // 2. Menu Payload Trimming (/guide & /account/account_menu) — zero artificial request stalling
  function handleFetch(input, init, urlStr, nativeFetch, thisArg, args, precomputedEndpoint = null) {
    if (!config.enabled) return null;
    if (!mediaWarmedOnFetch && (!doc.readyState || doc.readyState === 'loading') && win.ytInitialPlayerResponse) {
      mediaWarmedOnFetch = true;
      warmups.warmMediaIfChanged();
    }
    if (!config.cleanMenus) return null;
    if ((init?.signal?.aborted) || (input?.signal?.aborted)) return null;

    const ep = precomputedEndpoint !== null ? precomputedEndpoint : getApiEndpoint(urlStr);
    const menuKey = ep ? MENU_ENDPOINTS.get(ep) : null;
    if (!menuKey) return null;

    const rawMethod = init?.method || (!isStr(input) && input?.method) || 'GET';
    const method = rawMethod === 'POST' || rawMethod === 'GET' ? rawMethod : rawMethod.toUpperCase();
    if (method !== 'GET' && method !== 'POST') return null;

    const menuCacheKey = menuKey === 'account_menu' && method === 'POST' && isFn(win.Response)
      ? buildAccountMenuCacheKey(urlStr, input, init)
      : null;

    if (menuCacheKey) {
      const hit = accountMenuCache.get(menuCacheKey);
      if (hit && Date.now() - hit.ts < PLA_ACCOUNT_MENU_CACHE_TTL_MS) {
        return Promise.resolve(makeJsonResponse(win, {
          bodyText: hit.bodyText,
          status: 200,
          statusText: 'OK',
          contentType: hit.contentType,
        }));
      }
      if (hit) accountMenuCache.delete(menuCacheKey);
    }

    return callFetch(nativeFetch, thisArg, input, init, args).then((res) => {
      if (!res || res.status !== 200) return res;
      const contentType = res.headers?.get?.('Content-Type') || 'application/json';
      if (!isJsonContentType(contentType)) return res;

      if (!menuCacheKey && isFn(res.json)) {
        const origJson = res.json.bind(res);
        try {
          res.json = function hyperTrimmedMenuJson() {
            return origJson().then((obj) => {
              if (isObj(obj)) getMenuHeights(true).trimObj(obj, menuKey);
              return obj;
            });
          };
          return res;
        } catch {}
      }

      if (isFn(res.text) && isFn(win.Response)) {
        return res.text().then((bodyText) => {
          const trimmedBody = getMenuHeights(true).trim(menuKey, bodyText);
          if (menuCacheKey && config.enabled && config.cleanMenus) {
            storeAccountMenuCache(menuCacheKey, trimmedBody, contentType);
          }
          return makeJsonResponse(win, {
            bodyText: trimmedBody,
            status: res.status,
            statusText: res.statusText || 'OK',
            contentType,
          });
        });
      }

      return res;
    });
  }

  if (!ctx.useUnifiedFetch && isFn(win.fetch)) {
    const nativeFetch = win.fetch;
    win.fetch = function hyperMenuFetch(input, init) {
      if (!config.enabled || !config.cleanMenus) {
        if (!mediaWarmedOnFetch && config.enabled && (!doc.readyState || doc.readyState === 'loading') && win.ytInitialPlayerResponse) {
          mediaWarmedOnFetch = true;
          warmups.warmMediaIfChanged();
        }
        return nativeFetch.apply(this, arguments);
      }
      const urlStr = getRequestUrl(input);
      const handled = urlStr ? handleFetch(input, init, urlStr, nativeFetch, this, arguments) : null;
      return handled || nativeFetch.apply(this, arguments);
    };
  }

  // 2b. Watch Skeleton Player Box Guard attribute (replaces body-wide :has() selectors in content.css)
  let watchSkeletonObs = null;
  let watchSkeletonTarget = null;
  let lastWatchSkeletonAttr = '';
  const setWatchSkeletonAttr = (val) => {
    if (val === lastWatchSkeletonAttr) return;
    lastWatchSkeletonAttr = val;
    const root = doc?.documentElement;
    if (!root) return;
    if (val) root.setAttribute?.('data-ytho-watch-skeleton', val);
    else root.removeAttribute?.('data-ytho-watch-skeleton');
  };
  const stopWatchSkeletonGuard = () => {
    if (watchSkeletonObs) {
      try { watchSkeletonObs.disconnect(); } catch {}
      watchSkeletonObs = null;
    }
    watchSkeletonTarget = null;
  };
  const observeWatchSkeleton = () => {
    if (!watchSkeletonObs || !doc?.documentElement) return;
    const nextTarget = doc.body || doc.documentElement;
    if (watchSkeletonTarget === nextTarget) return;
    try { watchSkeletonObs.disconnect(); } catch {}
    watchSkeletonTarget = nextTarget;
    watchSkeletonObs.observe(nextTarget, { childList: true, subtree: false });
  };
  const syncWatchSkeletonAttr = () => {
    if (!config.enabled || (win.location?.pathname || '') !== '/watch') {
      setWatchSkeletonAttr('');
      stopWatchSkeletonGuard();
      return;
    }
    const skel = doc?.getElementById?.('watch-page-skeleton');
    if (!skel) {
      setWatchSkeletonAttr('');
      return;
    }
    const playerSkel = doc?.getElementById?.('player');
    const hasVisiblePlayerSkel = Boolean(
      playerSkel &&
      playerSkel.classList?.contains?.('skeleton') &&
      !playerSkel.hasAttribute?.('hidden')
    );
    if (hasVisiblePlayerSkel) {
      const hasPlaceholder = Boolean(playerSkel.querySelector?.('#player-placeholder'));
      setWatchSkeletonAttr(hasPlaceholder ? '' : '2');
    } else {
      setWatchSkeletonAttr('1');
    }
  };
  if (isColdWatchBoot && doc?.documentElement) {
    syncWatchSkeletonAttr();
    if (isFn(win.MutationObserver)) {
      watchSkeletonObs = new win.MutationObserver(() => {
        if (doc.body && watchSkeletonTarget !== doc.body) observeWatchSkeleton();
        syncWatchSkeletonAttr();
        if (doc.readyState !== 'loading' && !doc.getElementById?.('watch-page-skeleton')) {
          setWatchSkeletonAttr('');
          stopWatchSkeletonGuard();
        }
      });
      observeWatchSkeleton();
    }
  }

  // 3. Active Media Origin Preconnect & ytInitialData SSR Trimmer
  warmups.hookPr();
  warmups.hookData();

  if (win && isFn(win.addEventListener)) {
    runWhenDomReady(ctx, () => {
      stopSharedHeadObserver();
      if (doc.body && watchSkeletonTarget && watchSkeletonTarget !== doc.body) observeWatchSkeleton();
      syncWatchSkeletonAttr();
      if (!doc.getElementById?.('watch-page-skeleton')) {
        setWatchSkeletonAttr('');
        stopWatchSkeletonGuard();
      }
      warmups.warmMedia();
      getMenuHeights().restore();
    });
    onSharedEvent(
      win,
      'yt-page-data-fetched',
      (ev) => {
        const pd = ev?.detail?.pageData;
        const spaPr = pd?.playerResponse;
        if (isObj(spaPr)) warmups.warmMediaFromResp(spaPr, true);
        else warmups.warmMedia();
        if (pd) warmups.trimSpaHome(pd);
      },
      { passive: true }
    );
    onSharedEvent(win, 'yt-navigate-finish', () => {
      setWatchSkeletonAttr('');
      stopWatchSkeletonGuard();
      warmups.warmAvatar();
      getMenuHeights().restore();
      clearAccountMenuCache();
    }, { passive: true });
    onSharedEvent(win, 'pagehide', clearAccountMenuCache, { passive: true });
    if (doc && isFn(doc.addEventListener)) {
      onSharedEvent(doc, 'click', invalidateIfInsideMenu, { capture: true, passive: true });
      onSharedEvent(doc, 'keydown', invalidateIfInsideMenu, { capture: true, passive: true });
    }
  }

  if (isChannelPath(bootPath)) warmups.warmAvatar();

  return {
    handleFetch,
    clearAccountMenuCache,
    invalidateIfInsideMenu,
    injectPreconnect,
    warmMediaOrigin,
    warmPlayerAssetsForIntent: () => getDeferredWarmups().warmAssetsForIntent(),
    onPlayerAssetsDiscovered: warmups.onAssetsDiscovered,
    warmInitialMediaOrigin: warmups.warmMedia,
    warmMediaFromResp: warmups.warmMediaFromResp,
    deferWatchCommentsHint: warmups.deferCommentsHint,
    preloadSpaThumbs: () => 0,
    preloadWatchPoster: (pr) => getColdPreload().preloadWatchPoster(pr),
    trimMenuObject: (obj, key) => getMenuHeights(true).trimObj(obj, key),
    attachMenuHeightManager,
    attachDeferredWarmups,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled')) {
        syncWatchSkeletonAttr();
      }
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('cleanMenus')) {
        if (!config.enabled || !config.cleanMenus) menuHeightsInst?.clear();
        else getMenuHeights().restore();
        clearAccountMenuCache();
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
          warmups.cancelPostLoadWarmup();
        } else {
          for (let i = 0; i < CDN_ORIGINS.length; i++) {
            attachPreconnect(CDN_ORIGINS[i].origin, CDN_ORIGINS[i].anonymous, false, CDN_ORIGINS[i].key);
          }
          warmups.warmAvatar();
        }
      }
    },
  };
}
