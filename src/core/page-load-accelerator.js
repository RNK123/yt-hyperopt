import {
  callFetch,
  getApiEndpoint,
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
  } else {
    for (let i = 0; i < CDN_ORIGINS.length; i++) {
      const c = CDN_ORIGINS[i];
      attachPreconnect(c.origin, c.anonymous, false, c.key);
    }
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

    return callFetch(nativeFetch, thisArg, input, init, args).then((res) => {
      if (!res || res.status !== 200) return res;
      const contentType = res.headers?.get?.('Content-Type') || 'application/json';
      if (!isJsonContentType(contentType)) return res;

      if (ctx.hasJsonParseHook && isFn(res.json)) {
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
        return res.text().then((bodyText) =>
          makeJsonResponse(win, {
            bodyText: getMenuHeights(true).trim(menuKey, bodyText),
            status: res.status,
            statusText: res.statusText || 'OK',
            contentType,
          })
        );
      }

      return res;
    });
  }

  if (!ctx.useUnifiedFetch && isFn(win.fetch)) {
    const nativeFetch = win.fetch;
    win.fetch = function hyperMenuFetch(input, init) {
      if (!config.enabled) return nativeFetch.apply(this, arguments);
      const urlStr = getRequestUrl(input);
      const handled = urlStr ? handleFetch(input, init, urlStr, nativeFetch, this, arguments) : null;
      return handled || nativeFetch.apply(this, arguments);
    };
  }

  // 3. Active Media Origin Preconnect & ytInitialData SSR Trimmer
  warmups.hookPr();
  warmups.hookData();

  if (win && isFn(win.addEventListener)) {
    runWhenDomReady(ctx, () => {
      stopSharedHeadObserver();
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
      warmups.warmAvatar();
      getMenuHeights().restore();
    }, { passive: true });
  }

  warmups.warmAvatar();

  return {
    handleFetch,
    injectPreconnect,
    warmMediaOrigin,
    warmPlayerAssetsForIntent: () => getDeferredWarmups().warmAssetsForIntent(),
    onPlayerAssetsDiscovered: warmups.onAssetsDiscovered,
    warmInitialMediaOrigin: warmups.warmMedia,
    warmMediaFromResp: warmups.warmMediaFromResp,
    deferWatchCommentsHint: warmups.deferCommentsHint,
    preloadSpaThumbs: () => 0,
    preloadWatchHero: () => 0,
    preloadWatchPoster: (pr) => getColdPreload().preloadWatchPoster(pr),
    trimMenuObject: (obj, key) => getMenuHeights(true).trimObj(obj, key),
    attachMenuHeightManager,
    attachDeferredWarmups,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('cleanMenus')) {
        if (!config.enabled || !config.cleanMenus) menuHeightsInst?.clear();
        else getMenuHeights().restore();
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
