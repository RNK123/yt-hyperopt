import { callFetch, getApiEndpoint, getRequestUrl, isFn, isJsonContentType, isObj, isStr, makeJsonResponse, onSharedEvent, runWhenDomReady, whenDocRootReady } from './dom-helpers.js';
import { createMenuHeightManager } from './page-load-accelerator/menu-heights.js';
import { createColdLoadPreloader } from './page-load-accelerator/cold-preload.js';
import { createPageLoadWarmups } from './page-load-accelerator/warmups.js';
import { createGoogleFontDeferrer } from './page-load-accelerator/font-defer.js';

const MENU_ENDPOINTS = new Map([
  ['guide', 'guide'],
  ['account/account_menu', 'account_menu'],
]);

// i.ytimg.com, yt3.ggpht.com & www.gstatic.com assets load without crossorigin;
// fonts.gstatic.com serves WOFF2 fonts + SVG icon fetch() calls over CORS (anonymous pool).
// yt3.googleusercontent.com is warmed on-demand for channel routes via warmChannelAvatarOrigin().
const CDN_ORIGINS = [
  { origin: 'https://i.ytimg.com', anonymous: false },
  { origin: 'https://yt3.ggpht.com', anonymous: false },
  { origin: 'https://www.gstatic.com', anonymous: false },
  { origin: 'https://fonts.gstatic.com', anonymous: true },
];
const MAX_PRECONNECT_ENTRIES = 10;

export function installPageLoadAccelerator(ctx) {
  const { win, doc, config, stats } = ctx;

  // 1. Early CDN Preconnect Warmup (deferred via one-shot root observer if head/html not yet parsed at document-start)
  const preconnected = new Map(); // key -> { el, dynamic }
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
    if (anonymous) {
      link.crossOrigin = 'anonymous';
    }
    target.appendChild(link);
    preconnected.set(key, { el: link, dynamic });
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

  for (let i = 0; i < CDN_ORIGINS.length; i++) {
    attachPreconnect(CDN_ORIGINS[i].origin, CDN_ORIGINS[i].anonymous, false);
  }

  const menuHeights = createMenuHeightManager(ctx);
  const coldPreload = createColdLoadPreloader(ctx);
  const fonts = createGoogleFontDeferrer(ctx);
  const stopSharedHeadObserver = () => {
    coldPreload.stop();
    fonts.stop();
  };
  if (config.enabled && config.instantWatchPaint) {
    fonts.init();
  }

  const warmups = createPageLoadWarmups(ctx, attachPreconnect, coldPreload.preloadThumbs, coldPreload.preloadWatch);

  // 2. Menu Payload Trimming (/guide & /account/account_menu)
  function handleFetch(input, init, urlStr, nativeFetch, thisArg, args, precomputedEndpoint = null) {
    if (!config.enabled) return null;
    if (win.ytInitialPlayerResponse) {
      warmups.warmMediaIfChanged();
    }
    if (!config.cleanMenus) return null;
    if ((init && init.signal && init.signal.aborted) || (input && input.signal && input.signal.aborted)) {
      return null;
    }

    const ep = precomputedEndpoint !== null ? precomputedEndpoint : getApiEndpoint(urlStr);
    const menuKey = ep ? MENU_ENDPOINTS.get(ep) : null;
    if (!menuKey) return null;

    const isStrInput = isStr(input);
    const rawMethod = (init && init.method) || (!isStrInput && input && input.method) || 'GET';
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
              if (isObj(obj)) menuHeights.trimObj(obj, menuKey);
              return obj;
            });
          };
          return res;
        } catch {
          // Fall through to text rewrite if Response.json is non-writable
        }
      }

      if (isFn(res.text) && isFn(win.Response)) {
        return res.text().then((bodyText) => {
          const trimmedBodyText = menuHeights.trim(menuKey, bodyText);
          return makeJsonResponse(win, {
            bodyText: trimmedBodyText,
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
      const urlStr = getRequestUrl(input);
      const handled = handleFetch(input, init, urlStr, nativeFetch, this, arguments);
      if (handled) return handled;
      return nativeFetch.apply(this, arguments);
    };
  }

  // 3. Player Asset Warmup, Initial Media Origin & ytInitialData SSR Trimmer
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
        if (pd) {
          warmups.trimSpaHome(pd);
          if (isObj(pd.response) && (pd.response.contents?.twoColumnWatchNextResults || pd.response.contents?.singleColumnWatchNextResults)) {
            coldPreload.preloadWatch(pd.response, true);
          } else if (isObj(pd.response) && (pd.response.contents?.twoColumnBrowseResultsRenderer || pd.response.contents?.singleColumnBrowseResultsRenderer || pd.response.contents?.twoColumnSearchResultsRenderer)) {
            coldPreload.preloadSpaThumbs(pd.response);
          }
        }
      },
      { passive: true }
    );
    onSharedEvent(win, 'yt-navigate-finish', () => {
      warmups.warmAvatar();
      menuHeights.restore();
    }, { passive: true });
  }

  warmups.warmAvatar();

  return {
    handleFetch,
    injectPreconnect,
    warmPlayerAssetsForIntent: warmups.warmAssetsForIntent,
    onPlayerAssetsDiscovered: warmups.onAssetsDiscovered,
    warmInitialMediaOrigin: warmups.warmMedia,
    preloadSpaThumbs: coldPreload.preloadSpaThumbs,
    preloadWatchHero: coldPreload.preloadWatch,
    trimMenuObject: menuHeights.trimObj,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('cleanMenus')) {
        if (!config.enabled || !config.cleanMenus) {
          menuHeights.clear();
        } else {
          menuHeights.restore();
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
        }
      }
    },
  };
}
