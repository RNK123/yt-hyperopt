import {
  callFetch,
  clearTimer,
  getApiEndpoint,
  getRequestUrl,
  getSafeStorage,
  getYtcfgValue,
  isFn,
  isJsonContentType,
  isObj,
  isStr,
  makeJsonResponse,
  onSharedEvent,
  readJsonStorage,
  runWhenDomReady,
  whenDocRootReady,
  writeJsonStorage,
} from './dom-helpers.js';
import { trimAccountMenuObject, trimAccountMenuPayload, trimGuideObject, trimGuidePayload } from './payload-trimmer.js';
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
  { origin: 'https://i.ytimg.com', anonymous: false, key: 'https://i.ytimg.com|0' },
  { origin: 'https://yt3.ggpht.com', anonymous: false, key: 'https://yt3.ggpht.com|0' },
  { origin: 'https://www.gstatic.com', anonymous: false, key: 'https://www.gstatic.com|0' },
  { origin: 'https://fonts.gstatic.com', anonymous: true, key: 'https://fonts.gstatic.com|1' },
];
const MAX_PRECONNECT_ENTRIES = 10;

const MENU_HEIGHT_STORAGE_KEY = 'ytho_menu_h_v1';
const MENU_HEIGHT_SWR_PREFIX = 'ytho_menu_h_v1:';
const MENU_STYLE_VARS = { account: '--ytho-account-menu-h', system: '--ytho-system-menu-h' };
const MENU_STYLE_ATTRS = {
  account: 'multi-page-menu-style-type-account',
  system: 'multi-page-menu-style-type-system',
};

function plaClampMenuHeight(raw) {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 200 && n <= 900 ? n : null;
}

const plaElementHeight = (el) => el.offsetHeight || el.getBoundingClientRect?.().height || 0;

function plaCreateMenuHeightManager(ctx) {
  const { win, doc, config, stats, natives } = ctx;
  const pendingMenuHeights = new Map();
  const appliedMenuHeights = new Map();
  const trimmedMenuObjs = new WeakSet();
  let lastRestoredSessionSig = null;
  let menuMeasureTimer = null;

  function setRootMenuVar(rootStyle, cssVar, heightPx) {
    try { rootStyle.setProperty(cssVar, `${heightPx}px`); } catch {}
  }

  function getMenuHeightSessionKey(styleKey) {
    const loggedIn = getYtcfgValue(win, 'LOGGED_IN');
    if (loggedIn === undefined) return null;
    const sessionIdx = getYtcfgValue(win, 'SESSION_INDEX') ?? '';
    const delegatedId = getYtcfgValue(win, 'DELEGATED_SESSION_ID') ?? '';
    return `${MENU_HEIGHT_SWR_PREFIX}${styleKey}:${Boolean(loggedIn)}:${sessionIdx}:${delegatedId}`;
  }

  function flushPendingMenuHeights() {
    const rootStyle = doc?.documentElement?.style;
    if (!rootStyle || !isFn(rootStyle.setProperty)) return;
    if (config.enabled && config.cleanMenus) {
      for (const [styleKey, heightPx] of pendingMenuHeights.entries()) {
        const cssVar = MENU_STYLE_VARS[styleKey];
        if (cssVar) setRootMenuVar(rootStyle, cssVar, heightPx);
      }
    }
    pendingMenuHeights.clear();
  }

  function applyMenuHeightVar(styleKey, heightPx) {
    const cssVar = MENU_STYLE_VARS[styleKey];
    const h = plaClampMenuHeight(heightPx);
    if (!cssVar || !h || !config.enabled || !config.cleanMenus) return;
    if (appliedMenuHeights.get(styleKey) === h && doc?.documentElement?.style) return;
    appliedMenuHeights.set(styleKey, h);
    const rootStyle = doc?.documentElement?.style;
    if (rootStyle && isFn(rootStyle.setProperty)) {
      setRootMenuVar(rootStyle, cssVar, h);
      return;
    }
    if (doc && !doc.documentElement) {
      pendingMenuHeights.set(styleKey, h);
      whenDocRootReady(doc, win, flushPendingMenuHeights);
    }
  }

  function clearMenuHeightVars() {
    pendingMenuHeights.clear();
    appliedMenuHeights.clear();
    lastRestoredSessionSig = null;
    menuMeasureTimer = clearTimer(natives, menuMeasureTimer);
    const rootStyle = doc?.documentElement?.style;
    if (rootStyle && isFn(rootStyle.removeProperty)) {
      try {
        rootStyle.removeProperty(MENU_STYLE_VARS.account);
        rootStyle.removeProperty(MENU_STYLE_VARS.system);
      } catch {}
    }
  }

  function readLocalMenuHeightMap() {
    const ls = getSafeStorage(win, 'localStorage');
    const parsed = ls ? readJsonStorage(ls, MENU_HEIGHT_STORAGE_KEY) : null;
    return isObj(parsed) ? parsed : null;
  }

  function persistMenuHeight(styleKey, heightPx) {
    const h = plaClampMenuHeight(heightPx);
    if (!h || !MENU_STYLE_VARS[styleKey]) return;
    const sKey = getMenuHeightSessionKey(styleKey);
    const ss = getSafeStorage(win, 'sessionStorage');
    if (sKey && ss) {
      try { ss.setItem(sKey, String(h)); } catch {}
    }
    const ls = getSafeStorage(win, 'localStorage');
    if (ls) {
      const map = readLocalMenuHeightMap() || {};
      if (map[styleKey] !== h) {
        map[styleKey] = h;
        writeJsonStorage(ls, MENU_HEIGHT_STORAGE_KEY, map);
      }
    }
  }

  function restoreMenuHeightVars() {
    if (!config.enabled || !config.cleanMenus) return;
    const acctSKey = getMenuHeightSessionKey('account');
    const sysSKey = getMenuHeightSessionKey('system');
    const sig = `${acctSKey || ''}|${sysSKey || ''}|${doc?.documentElement ? 1 : 0}`;
    if (sig === lastRestoredSessionSig && appliedMenuHeights.size > 0) return;
    lastRestoredSessionSig = sig;
    let storedMap;
    const ss = getSafeStorage(win, 'sessionStorage');
    for (const styleKey of ['account', 'system']) {
      let h = null;
      const sKey = styleKey === 'account' ? acctSKey : sysSKey;
      if (sKey && ss) {
        try { h = plaClampMenuHeight(ss.getItem(sKey)); } catch {}
      }
      if (!h) {
        if (storedMap === undefined) storedMap = readLocalMenuHeightMap();
        if (storedMap) h = plaClampMenuHeight(storedMap[styleKey]);
      }
      if (h) applyMenuHeightVar(styleKey, h);
    }
  }

  function measureRenderedAccountMenu(styleKey, attempt) {
    menuMeasureTimer = null;
    if (!config.enabled || !config.cleanMenus) return;
    const expectedAttr = MENU_STYLE_ATTRS[styleKey];
    if (!expectedAttr || !isFn(doc?.querySelector)) return;
    const menu = doc.querySelector(`ytd-multi-page-menu-renderer[menu-style="${expectedAttr}"]`);
    if (!menu) return;
    const spinner = menu.querySelector?.('#spinner');
    const submenu = menu.querySelector?.('#submenu');
    const container = menu.querySelector?.('#container');
    const retryIfFirst = () => {
      if (attempt === 0 && isFn(natives.setTimeout)) {
        menuMeasureTimer = natives.setTimeout(() => measureRenderedAccountMenu(styleKey, 1), 220);
      }
    };
    if (menu.covered || menu.data?.showLoadingSpinner) { retryIfFirst(); return; }
    if ((spinner && !spinner.hidden) || (submenu && !submenu.hidden) || (container && container.hidden)) {
      if (spinner && !spinner.hidden) retryIfFirst();
      return;
    }
    const header = menu.querySelector?.('#header');
    let measured = Math.round(plaElementHeight(menu));
    if (container && (container.scrollHeight || 0) > (container.clientHeight || 0) + 2) {
      const headerH = header && !header.hidden ? plaElementHeight(header) : 0;
      measured = Math.round(headerH + container.scrollHeight);
    }
    const clamped = plaClampMenuHeight(measured);
    if (clamped) {
      applyMenuHeightVar(styleKey, clamped);
      persistMenuHeight(styleKey, clamped);
    }
  }

  function scheduleMenuHeightMeasure(styleKey) {
    if (!config.enabled || !config.cleanMenus || !MENU_STYLE_ATTRS[styleKey]) return;
    if (!isFn(doc?.querySelector) || !isFn(natives.setTimeout)) return;
    menuMeasureTimer = clearTimer(natives, menuMeasureTimer);
    menuMeasureTimer = natives.setTimeout(() => measureRenderedAccountMenu(styleKey, 0), 80);
  }

  function recordMenuTrimResult(policyKey, res) {
    if (!res) return;
    if (policyKey === 'account_menu' && res.menuStyle) {
      if (res.estimatedHeight && !appliedMenuHeights.has(res.menuStyle)) {
        applyMenuHeightVar(res.menuStyle, res.estimatedHeight);
        persistMenuHeight(res.menuStyle, res.estimatedHeight);
      }
      scheduleMenuHeightMeasure(res.menuStyle);
    }
    if (res.trimmedItems > 0) {
      stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    }
  }

  function trimMenuPayload(policyKey, bodyText) {
    if (!config.enabled || !config.cleanMenus) return bodyText;
    const trimmed =
      policyKey === 'account_menu'
        ? trimAccountMenuPayload(bodyText, config)
        : policyKey === 'guide'
          ? trimGuidePayload(bodyText, config)
          : null;
    recordMenuTrimResult(policyKey, trimmed);
    return trimmed && trimmed.trimmedItems > 0 ? trimmed.text : bodyText;
  }

  function trimMenuObject(data, policyKey = null) {
    if (!config.enabled || !config.cleanMenus || !isObj(data) || trimmedMenuObjs.has(data)) return;
    let key = policyKey;
    if (!key) {
      if (Array.isArray(data.actions) && data.actions.length > 0 && (
        data.actions[0]?.openPopupAction?.popup?.multiPageMenuRenderer ||
        data.actions[0]?.updateMultiPageMenuAction?.menu?.multiPageMenuRenderer
      )) {
        key = 'account_menu';
      } else if (Array.isArray(data.items) && data.items.length > 0 && data.items[0]?.guideSectionRenderer) {
        key = 'guide';
      } else {
        return;
      }
    }
    trimmedMenuObjs.add(data);
    const res =
      key === 'account_menu'
        ? trimAccountMenuObject(data, config)
        : key === 'guide'
          ? trimGuideObject(data, config)
          : null;
    recordMenuTrimResult(key, res);
  }

  return { restore: restoreMenuHeightVars, clear: clearMenuHeightVars, trim: trimMenuPayload, trimObj: trimMenuObject };
}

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
      attachPreconnect(items[i].origin, items[i].anonymous, items[i].dynamic);
    }
  }

  const injectPreconnect = (origin, anonymous = true) => attachPreconnect(origin, anonymous, true);

  const isColdWatchBoot =
    win.location?.pathname === '/watch' && (!doc?.readyState || doc.readyState === 'loading');
  if (isColdWatchBoot) {
    const primaryCdn = CDN_ORIGINS[0];
    attachPreconnect(primaryCdn.origin, primaryCdn.anonymous, false, primaryCdn.key);
    runWhenDomReady(ctx, () => {
      for (let i = 1; i < CDN_ORIGINS.length; i++) {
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

  let menuHeightsInst = null;
  const getMenuHeights = () => menuHeightsInst || (menuHeightsInst = plaCreateMenuHeightManager(ctx));
  let coldPreloadInst = null;
  const getColdPreload = () => coldPreloadInst || (coldPreloadInst = createColdLoadPreloader(ctx));
  const fonts = createGoogleFontDeferrer(ctx);
  const stopSharedHeadObserver = () => { coldPreloadInst?.stop(); fonts.stop(); };
  if (config.enabled && config.instantWatchPaint) fonts.init();

  const warmups = createPageLoadWarmups(
    ctx,
    attachPreconnect,
    (data) => getColdPreload().preloadThumbs(data),
    (data, isSpa) => getColdPreload().preloadWatch(data, isSpa)
  );

  let mediaWarmedOnFetch = false;

  // 2. Menu Payload Trimming (/guide & /account/account_menu)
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
              if (isObj(obj)) getMenuHeights().trimObj(obj, menuKey);
              return obj;
            });
          };
          return res;
        } catch {}
      }

      if (isFn(res.text) && isFn(win.Response)) {
        return res.text().then((bodyText) =>
          makeJsonResponse(win, {
            bodyText: getMenuHeights().trim(menuKey, bodyText),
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
      const handled = handleFetch(input, init, getRequestUrl(input), nativeFetch, this, arguments);
      return handled || nativeFetch.apply(this, arguments);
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
      getMenuHeights().restore();
    });
    onSharedEvent(win, 'yt-navigate-start', () => coldPreloadInst?.clearSpaPreloads(), { passive: true });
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
          const c = isObj(pd.response) ? pd.response.contents : null;
          if (c?.twoColumnWatchNextResults || c?.singleColumnWatchNextResults) {
            getColdPreload().preloadWatch(pd.response, true);
          } else if (c?.twoColumnBrowseResultsRenderer || c?.singleColumnBrowseResultsRenderer || c?.twoColumnSearchResultsRenderer) {
            getColdPreload().preloadSpaThumbs(pd.response);
          }
        }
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
    warmPlayerAssetsForIntent: warmups.warmAssetsForIntent,
    onPlayerAssetsDiscovered: warmups.onAssetsDiscovered,
    warmInitialMediaOrigin: warmups.warmMedia,
    preloadSpaThumbs: (data) => getColdPreload().preloadSpaThumbs(data),
    preloadWatchHero: (data, isSpa) => getColdPreload().preloadWatch(data, isSpa),
    trimMenuObject: (obj, key) => getMenuHeights().trimObj(obj, key),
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
