import {
  callFetch,
  getApiEndpoint,
  getRequestUrl,
  getYtcfgValue,
  hookWindowObjectProp,
  isGooglevideoHost,
  isJsonContentType,
  makeJsonResponse,
  onSharedEvent,
  parseNavigableSameOriginUrl,
  setBounded,
  whenDocRootReady,
} from './dom-helpers.js';
import {
  restoreStagedGrid,
  trimAccountMenuPayload,
  trimGuidePayload,
  trimInitialDataObject,
} from './payload-trimmer.js';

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
const DYNAMIC_PRECONNECT_TTL_MS = 45_000;
const MAX_PRECONNECT_ENTRIES = 19;

function isEndpointTerminator(str, idx) {
  if (idx >= str.length) return true;
  const c = str.charCodeAt(idx);
  return c === 63 || c === 35; // '?' or '#'
}

function getInvalidationGroupFromEndpoint(ep) {
  if (!ep) return null;
  const c0 = ep.charCodeAt(0);
  // 's'(115)=subscription/, 'p'(112)=playlist/, 'b'(98)=browse/edit_playlist, 'a'(97)=account/set_setting, 'n'(110)=notification/...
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
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const idx = rawUrl.indexOf('/youtubei/v1/');
  if (idx === -1) return null;
  const q = rawUrl.indexOf('?');
  if (q !== -1 && idx > q) return null;
  const h = rawUrl.indexOf('#');
  if (h !== -1 && idx > h) return null;
  const epStart = idx + 13;
  const c0 = rawUrl.charCodeAt(epStart);
  if (c0 === 103 && rawUrl.startsWith('guide', epStart) && isEndpointTerminator(rawUrl, epStart + 5)) {
    return CACHE_POLICIES[0];
  }
  if (
    c0 === 97 &&
    rawUrl.startsWith('account/account_menu', epStart) &&
    isEndpointTerminator(rawUrl, epStart + 20)
  ) {
    return CACHE_POLICIES[1];
  }
  if (
    c0 === 110 &&
    rawUrl.startsWith('notification/get_unseen_count', epStart) &&
    isEndpointTerminator(rawUrl, epStart + 29)
  ) {
    return CACHE_POLICIES[2];
  }
  return null;
}

export function getInvalidationGroup(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const idx = rawUrl.indexOf('/youtubei/v1/');
  if (idx === -1) return null;
  const q = rawUrl.indexOf('?');
  if (q !== -1 && idx > q) return null;
  const h = rawUrl.indexOf('#');
  if (h !== -1 && idx > h) return null;
  const epStart = idx + 13;
  const c0 = rawUrl.charCodeAt(epStart);
  if (c0 === 115 && rawUrl.startsWith('subscription/', epStart)) return 'guide';
  if (c0 === 112 && rawUrl.startsWith('playlist/', epStart)) return 'guide';
  if (c0 === 98 && rawUrl.startsWith('browse/edit_playlist', epStart)) return 'guide';
  if (c0 === 97 && rawUrl.startsWith('account/set_setting', epStart)) return 'account';
  if (
    c0 === 110 &&
    (rawUrl.startsWith('notification/modify_', epStart) ||
      rawUrl.startsWith('notification/record_', epStart) ||
      rawUrl.startsWith('notification/get_notification_menu', epStart) ||
      rawUrl.startsWith('notification/opt_out', epStart))
  ) {
    return 'notif';
  }
  return null;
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
    const now = Date.now();
    const prev = preconnected.get(key);
    if (prev) {
      if (!dynamic || now - prev.ts < DYNAMIC_PRECONNECT_TTL_MS) return;
      prev.el?.remove?.();
      preconnected.delete(key);
    } else if (preconnected.size >= MAX_PRECONNECT_ENTRIES) {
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
    preconnected.set(key, { el: link, ts: now, dynamic });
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

  if (typeof win.PerformanceObserver === 'function' && config.cdnPreconnect) {
    try {
      const po = new win.PerformanceObserver((list) => {
        const entries = list.getEntries();
        for (let i = 0; i < entries.length; i++) {
          const name = entries[i] && entries[i].name;
          if (!name || !name.includes('googlevideo.com')) continue;
          try {
            const u = new URL(name);
            if (!isGooglevideoHost(u.hostname)) continue;
            injectPreconnect(u.origin);
            po.disconnect();
            break;
          } catch {
            // Ignore malformed URL
          }
        }
      });
      po.observe({ type: 'resource', buffered: true });
    } catch {
      // Ignore unsupported PerformanceObserver options
    }
  }

  // 2. Read-Only API Short-TTL Cache & Non-Blocking In-Flight Deduplication
  const apiCache = new Map();
  const inFlight = new Map();
  const groupGen = new Map();
  const swrRevalidating = new Set();
  const SWR_PREFIX = 'ytho_swr_v1:';
  const SWR_MAX_BYTES = 256 * 1024;
  const SWR_REVALIDATE_AGE_MS = 30_000;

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

  function readSwrCache(swrKey) {
    if (!swrKey || !win.sessionStorage) return null;
    try {
      const raw = win.sessionStorage.getItem(swrKey);
      if (!raw) return null;
      const rec = JSON.parse(raw);
      if (!rec || typeof rec.bodyText !== 'string' || !rec.expiresAt) return null;
      return rec;
    } catch {
      return null;
    }
  }

  function writeSwrCache(swrKey, rec) {
    if (!swrKey || !win.sessionStorage || !rec || typeof rec.bodyText !== 'string') return;
    if (rec.bodyText.length > SWR_MAX_BYTES) return;
    try {
      win.sessionStorage.setItem(swrKey, JSON.stringify(rec));
    } catch {
      // Ignore quota / disabled sessionStorage
    }
  }

  function purgeSwrGroup(group) {
    if (!win.sessionStorage) return;
    try {
      const prefix = group ? `${SWR_PREFIX}${group}:` : SWR_PREFIX;
      for (let i = win.sessionStorage.length - 1; i >= 0; i--) {
        const k = win.sessionStorage.key(i);
        if (k && k.startsWith(prefix)) {
          win.sessionStorage.removeItem(k);
        }
      }
    } catch {
      // Ignore
    }
  }

  function invalidateGroup(group) {
    groupGen.set(group, (groupGen.get(group) || 0) + 1);
    for (const [k, rec] of apiCache.entries()) {
      if (rec.group === group) apiCache.delete(k);
    }
    purgeSwrGroup(group);
    for (const k of inFlight.keys()) {
      const pol = CACHE_POLICIES.find((p) => k.startsWith(`${p.key}:`));
      if (pol && pol.group === group) inFlight.delete(k);
    }
  }

  const MENU_HEIGHT_STORAGE_KEY = 'ytho_menu_h_v1';
  const MENU_HEIGHT_SWR_PREFIX = 'ytho_menu_h_v1:';
  const MENU_STYLE_VARS = {
    account: '--ytho-account-menu-h',
    system: '--ytho-system-menu-h',
  };
  const MENU_STYLE_ATTRS = {
    account: 'multi-page-menu-style-type-account',
    system: 'multi-page-menu-style-type-system',
  };
  const pendingMenuHeights = new Map();
  const appliedMenuHeights = new Set();
  let menuMeasureTimer = null;

  function clampMenuHeight(raw) {
    const n = Math.round(Number(raw));
    return Number.isFinite(n) && n >= 200 && n <= 900 ? n : null;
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
    if (!rootStyle || typeof rootStyle.setProperty !== 'function') return;
    if (!config.enabled || !config.cleanMenus) {
      pendingMenuHeights.clear();
      return;
    }
    for (const [styleKey, heightPx] of pendingMenuHeights.entries()) {
      const cssVar = MENU_STYLE_VARS[styleKey];
      if (cssVar) {
        try {
          rootStyle.setProperty(cssVar, `${heightPx}px`);
        } catch {
          // Ignore read-only style mocks
        }
      }
    }
    pendingMenuHeights.clear();
  }

  function applyMenuHeightVar(styleKey, heightPx) {
    const cssVar = MENU_STYLE_VARS[styleKey];
    const h = clampMenuHeight(heightPx);
    if (!cssVar || !h) return;
    if (!config.enabled || !config.cleanMenus) return;
    appliedMenuHeights.add(styleKey);
    const rootStyle = doc?.documentElement?.style;
    if (rootStyle && typeof rootStyle.setProperty === 'function') {
      try {
        rootStyle.setProperty(cssVar, `${h}px`);
      } catch {
        // Ignore read-only style mocks
      }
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
    if (menuMeasureTimer !== null) {
      natives.clearTimeout?.(menuMeasureTimer);
      menuMeasureTimer = null;
    }
    const rootStyle = doc?.documentElement?.style;
    if (rootStyle && typeof rootStyle.removeProperty === 'function') {
      try {
        rootStyle.removeProperty(MENU_STYLE_VARS.account);
        rootStyle.removeProperty(MENU_STYLE_VARS.system);
      } catch {
        // Ignore
      }
    }
  }

  function readLocalMenuHeightMap() {
    if (!win.localStorage) return null;
    try {
      const raw = win.localStorage.getItem(MENU_HEIGHT_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function persistMenuHeight(styleKey, heightPx) {
    const h = clampMenuHeight(heightPx);
    if (!h || !MENU_STYLE_VARS[styleKey]) return;
    const sKey = getMenuHeightSessionKey(styleKey);
    if (sKey && win.sessionStorage) {
      try {
        win.sessionStorage.setItem(sKey, String(h));
      } catch {
        // Ignore quota / disabled sessionStorage
      }
    }
    if (win.localStorage) {
      try {
        const map = readLocalMenuHeightMap() || {};
        if (map[styleKey] !== h) {
          map[styleKey] = h;
          win.localStorage.setItem(MENU_HEIGHT_STORAGE_KEY, JSON.stringify(map));
        }
      } catch {
        // Ignore quota / disabled localStorage
      }
    }
  }

  function restoreMenuHeightVars() {
    if (!config.enabled || !config.cleanMenus) return;
    const storedMap = readLocalMenuHeightMap();
    for (const styleKey of ['account', 'system']) {
      let h = null;
      const sKey = getMenuHeightSessionKey(styleKey);
      if (sKey && win.sessionStorage) {
        try {
          h = clampMenuHeight(win.sessionStorage.getItem(sKey));
        } catch {
          // Ignore
        }
      }
      if (!h && storedMap) {
        h = clampMenuHeight(storedMap[styleKey]);
      }
      if (h) applyMenuHeightVar(styleKey, h);
    }
  }

  function getElementHeight(el) {
    return el.offsetHeight || el.getBoundingClientRect?.().height || 0;
  }

  function measureRenderedAccountMenu(styleKey, attempt) {
    menuMeasureTimer = null;
    if (!config.enabled || !config.cleanMenus) return;
    const expectedAttr = MENU_STYLE_ATTRS[styleKey];
    if (!expectedAttr || typeof doc?.querySelector !== 'function') return;
    const menu = doc.querySelector(`ytd-multi-page-menu-renderer[menu-style="${expectedAttr}"]`);
    if (!menu) return;
    if (menu.covered || menu.data?.showLoadingSpinner) {
      if (attempt === 0 && typeof natives.setTimeout === 'function') {
        menuMeasureTimer = natives.setTimeout(() => measureRenderedAccountMenu(styleKey, 1), 220);
      }
      return;
    }
    const spinner = menu.querySelector?.('#spinner');
    const submenu = menu.querySelector?.('#submenu');
    const container = menu.querySelector?.('#container');
    if ((spinner && !spinner.hidden) || (submenu && !submenu.hidden) || (container && container.hidden)) {
      if (spinner && !spinner.hidden && attempt === 0 && typeof natives.setTimeout === 'function') {
        menuMeasureTimer = natives.setTimeout(() => measureRenderedAccountMenu(styleKey, 1), 220);
      }
      return;
    }
    const header = menu.querySelector?.('#header');
    let measured = Math.round(getElementHeight(menu));
    if (container && (container.scrollHeight || 0) > (container.clientHeight || 0) + 2) {
      const headerH = header && !header.hidden ? getElementHeight(header) : 0;
      measured = Math.round(headerH + container.scrollHeight);
    }
    const clamped = clampMenuHeight(measured);
    if (clamped) {
      applyMenuHeightVar(styleKey, clamped);
      persistMenuHeight(styleKey, clamped);
    }
  }

  function scheduleMenuHeightMeasure(styleKey) {
    if (!config.enabled || !config.cleanMenus || !MENU_STYLE_ATTRS[styleKey]) return;
    if (typeof doc?.querySelector !== 'function' || typeof natives.setTimeout !== 'function') return;
    if (menuMeasureTimer !== null) {
      natives.clearTimeout?.(menuMeasureTimer);
      menuMeasureTimer = null;
    }
    menuMeasureTimer = natives.setTimeout(() => measureRenderedAccountMenu(styleKey, 0), 80);
  }

  restoreMenuHeightVars();

  function applyMenuHeightMeta(policyKey, menuStyle, estimatedHeight) {
    if (policyKey !== 'account_menu' || !menuStyle || !config.enabled || !config.cleanMenus) return;
    if (estimatedHeight && !appliedMenuHeights.has(menuStyle)) {
      applyMenuHeightVar(menuStyle, estimatedHeight);
      persistMenuHeight(menuStyle, estimatedHeight);
    }
    scheduleMenuHeightMeasure(menuStyle);
  }

  function trimMenuPayload(policyKey, bodyText, applyHeight = true) {
    if (!config.enabled || !config.cleanMenus) {
      return { bodyText, trimmed: false, menuStyle: null, estimatedHeight: null };
    }
    const trimmed =
      policyKey === 'account_menu'
        ? trimAccountMenuPayload(bodyText, config)
        : policyKey === 'guide'
          ? trimGuidePayload(bodyText, config)
          : null;
    const menuStyle = policyKey === 'account_menu' ? trimmed?.menuStyle || null : null;
    const estimatedHeight = policyKey === 'account_menu' ? trimmed?.estimatedHeight || null : null;
    if (applyHeight && menuStyle) {
      applyMenuHeightMeta(policyKey, menuStyle, estimatedHeight);
    }
    if (trimmed && trimmed.trimmedItems > 0) {
      stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmed.trimmedItems;
      return { bodyText: trimmed.text, trimmed: true, menuStyle, estimatedHeight };
    }
    return { bodyText, trimmed: true, menuStyle, estimatedHeight };
  }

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
    writeSwrCache(swrKey, rec);
  }

  function awaitSharedFlight(flight) {
    return flight.promise.then((res) => {
      flight.waiters -= 1;
      if (!res || typeof res.clone !== 'function') return res;
      return flight.waiters > 0 ? res.clone() : res;
    });
  }

  function handleFetch(input, init, urlStr, nativeFetch, thisArg, args, precomputedEndpoint = null) {
    if (!config.enabled) return null;
    if (win.ytInitialPlayerResponse && win.ytInitialPlayerResponse !== lastWarmedInitialPr) {
      warmInitialMediaOrigin();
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

    const isStrInput = typeof input === 'string';

    const shouldTrimMenu =
      cleanMenusEnabled && (policy.key === 'account_menu' || policy.key === 'guide');
    if (!cacheEnabled && !shouldTrimMenu) return null;

    const rawMethod = (init && init.method) || (!isStrInput && input && input.method) || 'GET';
    const method = rawMethod === 'POST' || rawMethod === 'GET' ? rawMethod : rawMethod.toUpperCase();
    if (method !== 'GET' && method !== 'POST') return null;

    const canCache =
      cacheEnabled && !(init && init.body !== undefined && typeof init.body !== 'string');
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
        cached = readSwrCache(swrKey);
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
            if (typeof input !== 'string' && typeof input?.clone === 'function') {
              try {
                bgInput = input.clone();
              } catch {
                bgInput = null;
              }
            }
            if (bgInput) {
              swrRevalidating.add(swrKey);
              const bgInit = init && typeof init === 'object' ? { ...init, priority: 'low' } : { priority: 'low' };
              Promise.resolve(nativeFetch.call(thisArg, bgInput, bgInit))
                .then((res) => {
                  if (!res || res.status !== 200 || typeof res.text !== 'function') return;
                  const ct = res.headers?.get?.('Content-Type') || 'application/json';
                  return res.text().then((bodyText) => {
                    if (shouldTrimMenu && isJsonContentType(ct)) {
                      const trimmedRes = trimMenuPayload(policy.key, bodyText, false);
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
                applyMenuHeightMeta(policy.key, cached.menuStyle, cached.estimatedHeight);
              }
            } else {
              const trimmedRes = trimMenuPayload(policy.key, cached.bodyText, true);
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
    const entry = { promise: null, waiters: 1 };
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
          typeof res.text === 'function' &&
          typeof win.Response === 'function' &&
          isJsonContentType(contentType)
        ) {
          return res.text().then((bodyText) => {
            const trimmedRes = trimMenuPayload(policy.key, bodyText, true);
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
        if (canCache && typeof res.clone === 'function') {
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

  if (!ctx.useUnifiedFetch && typeof win.fetch === 'function') {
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
    const spaGuard = typeof getSpaGuard === 'function' ? getSpaGuard() : null;
    if (!spaGuard || typeof spaGuard.isResetArmed !== 'function' || !spaGuard.isResetArmed()) {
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
    const anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
    if (anchor) triggerPrefetchForAnchor(anchor);
  }

  if (!ctx.useUnifiedPointer && doc && typeof doc.addEventListener === 'function') {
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
        if (hoverTimer !== null) {
          natives.clearTimeout(hoverTimer);
          hoverTimer = null;
        }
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

  // 4. Safe Player Bundle Warmup (base.js + www-player.css) on non-/watch pages
  const prefetchedAssets = new Set();
  let playerWarmupScheduled = false;

  function isSafePlayerAssetUrl(rawUrl, expectedExt) {
    if (typeof rawUrl !== 'string') return false;
    if (!/^\/s\/player\/[A-Za-z0-9._/@~-]+(?:\?[A-Za-z0-9._=&%-]*)?$/.test(rawUrl)) return false;
    const pathOnly = rawUrl.split('?', 1)[0];
    return pathOnly.endsWith(expectedExt);
  }

  const PLAYER_BASE_JS_RE = /\/s\/player\/[^/]+\/.*base\.js/;
  const PLAYER_CSS_RE = /www-player\.css/;

  function isAssetAlreadyLoaded(url, ext) {
    const pathOnly = url.split('?', 1)[0];
    const matchesAssetPath = (raw) => {
      if (typeof raw !== 'string' || !raw) return false;
      const rawPath = raw.split('?', 1)[0];
      if (rawPath === pathOnly || rawPath.endsWith(pathOnly)) return true;
      if (ext === '.js' && PLAYER_BASE_JS_RE.test(rawPath)) return true;
      if (ext === '.css' && PLAYER_CSS_RE.test(rawPath)) return true;
      return false;
    };

    if (ext === '.js' && doc.scripts && typeof doc.scripts.length === 'number') {
      try {
        for (let i = 0; i < doc.scripts.length; i++) {
          const s = doc.scripts[i];
          const raw = s?.getAttribute?.('src') || s?.src || '';
          if (matchesAssetPath(raw)) return true;
        }
      } catch {
        // Ignore document.scripts edge cases
      }
    }

    if (typeof doc.querySelectorAll === 'function') {
      try {
        const nodes = doc.querySelectorAll('script[src], link[href]');
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const raw = el.getAttribute?.('src') || el.getAttribute?.('href') || el.src || el.href || '';
          if (matchesAssetPath(raw)) return true;
        }
      } catch {
        // Ignore selector edge cases
      }
    } else if (typeof doc.querySelector === 'function') {
      try {
        if (ext === '.js' && matchesAssetPath(doc.querySelector('script[src*="/s/player/"]')?.src)) {
          return true;
        }
        if (ext === '.css' && matchesAssetPath(doc.querySelector('link[href*="/s/player/"]')?.href)) {
          return true;
        }
        if (doc.querySelector(`script[src="${url}"], link[href="${url}"]`)) {
          return true;
        }
      } catch {
        // Ignore selector edge cases
      }
    }

    if (typeof win.performance?.getEntriesByType === 'function') {
      try {
        const entries = win.performance.getEntriesByType('resource');
        if (Array.isArray(entries)) {
          for (let i = 0; i < entries.length; i++) {
            if (matchesAssetPath(entries[i]?.name)) return true;
          }
        }
      } catch {
        // Ignore performance API edge cases
      }
    }
    return false;
  }

  function warmPlayerAssets() {
    if (!config.enabled || !config.cdnPreconnect) return;
    const p = win.location?.pathname;
    if (p === '/watch' || (typeof p === 'string' && p.startsWith('/live/'))) return;
    if (win.navigator?.connection?.saveData === true) return;
    const head = doc.head || doc.documentElement;
    if (!head || typeof doc.createElement !== 'function') return;

    const wpcc = getYtcfgValue(win, 'WEB_PLAYER_CONTEXT_CONFIGS');
    const watchCfg = wpcc?.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH || wpcc?.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH;
    const jsUrl = watchCfg?.jsUrl || getYtcfgValue(win, 'PLAYER_JS_URL');
    const cssUrl = watchCfg?.cssUrl;

    const candidates = [
      [jsUrl, 'script', '.js'],
      [cssUrl, 'style', '.css'],
    ];
    for (let i = 0; i < candidates.length; i++) {
      const [url, asType, ext] = candidates[i];
      if (!isSafePlayerAssetUrl(url, ext) || prefetchedAssets.has(url)) continue;
      if (isAssetAlreadyLoaded(url, ext)) {
        prefetchedAssets.add(url);
        continue;
      }
      prefetchedAssets.add(url);
      const link = doc.createElement('link');
      link.rel = 'prefetch';
      link.as = asType;
      link.href = url;
      head.appendChild(link);
    }
  }

  function schedulePlayerWarmup() {
    if (playerWarmupScheduled) return;
    playerWarmupScheduled = true;
    const armIdle = () => {
      if (typeof natives.requestIdleCallback === 'function') {
        natives.requestIdleCallback(warmPlayerAssets, { timeout: 2000 });
      } else if (typeof natives.setTimeout === 'function') {
        natives.setTimeout(warmPlayerAssets, 2000);
      }
    };
    if (doc?.readyState === 'complete') {
      armIdle();
    } else if (typeof win.addEventListener === 'function') {
      win.addEventListener('load', armIdle, { once: true, passive: true });
    } else {
      armIdle();
    }
  }

  const warmedPlayerResps = new WeakSet();
  let lastWarmedInitialPr = null;

  function warmMediaOriginFromResp(playerResp) {
    if (!config.enabled || !config.cdnPreconnect) return;
    if (!playerResp || typeof playerResp !== 'object' || warmedPlayerResps.has(playerResp)) return;
    warmedPlayerResps.add(playerResp);
    if (playerResp === win.ytInitialPlayerResponse) {
      lastWarmedInitialPr = playerResp;
    }
    const p = win.location?.pathname;
    if (p !== '/watch' && !(typeof p === 'string' && (p.startsWith('/shorts/') || p.startsWith('/live/')))) {
      return;
    }
    const sd = playerResp.streamingData;
    if (!sd || typeof sd !== 'object') return;
    const rawUrls = [];
    if (typeof sd.serverAbrStreamingUrl === 'string' && sd.serverAbrStreamingUrl) {
      rawUrls.push(sd.serverAbrStreamingUrl);
    }
    if (Array.isArray(sd.adaptiveFormats) && sd.adaptiveFormats.length > 0) {
      const firstUrl = sd.adaptiveFormats[0]?.url;
      if (typeof firstUrl === 'string' && firstUrl) rawUrls.push(firstUrl);
      let lastAudioUrl = null;
      for (let i = sd.adaptiveFormats.length - 1; i >= 0; i--) {
        const fmt = sd.adaptiveFormats[i];
        if (typeof fmt?.url === 'string' && fmt.url && typeof fmt.mimeType === 'string' && fmt.mimeType.startsWith('audio/')) {
          lastAudioUrl = fmt.url;
          break;
        }
      }
      if (!lastAudioUrl) {
        const tailUrl = sd.adaptiveFormats[sd.adaptiveFormats.length - 1]?.url;
        if (typeof tailUrl === 'string' && tailUrl) lastAudioUrl = tailUrl;
      }
      if (lastAudioUrl) rawUrls.push(lastAudioUrl);
    }
    const warmedOrigins = new Set();
    for (let i = 0; i < rawUrls.length && warmedOrigins.size < 2; i++) {
      try {
        const u = new URL(rawUrls[i]);
        if (u.protocol !== 'https:') continue;
        if (isGooglevideoHost(u.hostname) && !warmedOrigins.has(u.origin)) {
          warmedOrigins.add(u.origin);
          attachPreconnect(u.origin, true, true);
        }
      } catch {
        // Ignore malformed URL
      }
    }
  }

  function warmInitialMediaOrigin() {
    warmMediaOriginFromResp(win.ytInitialPlayerResponse);
  }

  function hookInitialPlayerResponseForWarmup() {
    const p = win.location?.pathname || '';
    if (p !== '/watch' && !p.startsWith('/shorts/') && !p.startsWith('/live/')) return;
    if (win.ytInitialPlayerResponse !== undefined) return;
    hookWindowObjectProp(
      win,
      'ytInitialPlayerResponse',
      (val) => {
        warmMediaOriginFromResp(val);
      },
      { onExisting: false }
    );
  }

  hookInitialPlayerResponseForWarmup();

  // 4b. One-Shot window.ytInitialData SSR Trimmer + Guarded Staged Grid Hydration + Early Comments Hook
  const trimmedInitialData = new WeakSet();
  let activeStagedGrid = null;
  let stagedIdleId = null;
  let stagedTimerId = null;
  let stagedListenersAttached = false;
  let stagedLoadHandler = null;
  const STAGED_INTENT_EVENTS = ['scroll', 'wheel', 'touchstart', 'keydown'];

  function clearStagedRestoreTriggers() {
    if (stagedIdleId !== null) {
      natives.cancelIdleCallback?.(stagedIdleId);
      stagedIdleId = null;
    }
    if (stagedTimerId !== null) {
      natives.clearTimeout?.(stagedTimerId);
      stagedTimerId = null;
    }
    if (stagedLoadHandler) {
      win.removeEventListener?.('load', stagedLoadHandler, false);
      stagedLoadHandler = null;
    }
    if (stagedListenersAttached) {
      stagedListenersAttached = false;
      for (let i = 0; i < STAGED_INTENT_EVENTS.length; i++) {
        win.removeEventListener?.(STAGED_INTENT_EVENTS[i], flushStagedGrid, true);
      }
    }
  }

  function flushStagedGrid() {
    clearStagedRestoreTriggers();
    if (!activeStagedGrid) return;
    const sg = activeStagedGrid;
    activeStagedGrid = null;
    restoreStagedGrid(sg, doc);
  }

  function scheduleStagedGridRestore(stashedGrid) {
    clearStagedRestoreTriggers();
    activeStagedGrid = stashedGrid;
    if (typeof win.addEventListener === 'function') {
      stagedListenersAttached = true;
      for (let i = 0; i < STAGED_INTENT_EVENTS.length; i++) {
        win.addEventListener(STAGED_INTENT_EVENTS[i], flushStagedGrid, {
          once: true,
          passive: true,
          capture: true,
        });
      }
    }
    const armIdle = () => {
      stagedLoadHandler = null;
      if (!activeStagedGrid) return;
      if (typeof natives.requestIdleCallback === 'function') {
        stagedIdleId = natives.requestIdleCallback(flushStagedGrid, { timeout: 1500 });
      } else if (typeof natives.setTimeout === 'function') {
        stagedTimerId = natives.setTimeout(flushStagedGrid, 1500);
      } else {
        flushStagedGrid();
      }
    };
    if (doc?.readyState === 'complete') {
      armIdle();
    } else if (typeof win.addEventListener === 'function') {
      stagedLoadHandler = armIdle;
      win.addEventListener('load', armIdle, { once: true, passive: true });
    } else {
      armIdle();
    }
  }

  function processInitialData(val) {
    if (!config.enabled || !val || typeof val !== 'object' || trimmedInitialData.has(val)) return;
    trimmedInitialData.add(val);
    const p = win.location?.pathname || '';
    const isGridRoute =
      p === '/' ||
      ((p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/')) &&
        !p.endsWith('/playlists'));
    const canScheduleRestore = Boolean(
      doc && (typeof natives.requestIdleCallback === 'function' || typeof natives.setTimeout === 'function')
    );
    const res = trimInitialDataObject(val, config, { stageGrid: isGridRoute && canScheduleRestore });
    if (res.trimmedItems > 0) {
      stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    }
    if (res.stashedGrid) {
      scheduleStagedGridRestore(res.stashedGrid);
    }
    if (res.commentsToken) {
      ctx.onInitialCommentsToken?.(res.commentsToken);
    }
  }

  function hookInitialDataForTrimming() {
    hookWindowObjectProp(win, 'ytInitialData', processInitialData, { onExisting: true });
  }

  hookInitialDataForTrimming();

  if (win && typeof win.addEventListener === 'function') {
    schedulePlayerWarmup();
    if (doc?.readyState && doc.readyState !== 'loading') {
      warmInitialMediaOrigin();
      restoreMenuHeightVars();
    } else if (typeof ctx.onDomReady === 'function') {
      ctx.onDomReady(() => {
        warmInitialMediaOrigin();
        restoreMenuHeightVars();
      });
    } else {
      doc?.addEventListener?.('DOMContentLoaded', () => {
        warmInitialMediaOrigin();
        restoreMenuHeightVars();
      }, { once: true, passive: true });
    }
    onSharedEvent(win, 'yt-navigate-start', () => {
      clearStagedRestoreTriggers();
      activeStagedGrid = null;
    }, { passive: true });
    onSharedEvent(win, 'yt-page-data-fetched', warmInitialMediaOrigin, { passive: true });
    onSharedEvent(win, 'yt-navigate-finish', () => {
      if (typeof natives.requestIdleCallback === 'function') {
        natives.requestIdleCallback(warmPlayerAssets, { timeout: 2000 });
      } else if (typeof natives.setTimeout === 'function') {
        natives.setTimeout(warmPlayerAssets, 500);
      }
      warmChannelAvatarOrigin();
      restoreMenuHeightVars();
    }, { passive: true });
  }

  function warmChannelAvatarOrigin() {
    if (!config.enabled || !config.cdnPreconnect) return;
    const p = win.location?.pathname || '';
    if (p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/')) {
      attachPreconnect('https://yt3.googleusercontent.com', false, true);
    }
  }

  warmChannelAvatarOrigin();

  // Non-render-blocking Google Fonts CSS upgrade (fonts.googleapis.com/css|css2 only)
  const FONTS_WARM_KEY = 'ytho:fonts_warm';
  const pendingFontRestores = new Set();
  let fontHeadObserver = null;
  let fontRootObserver = null;

  function loadWarmFonts() {
    try {
      const raw = win.sessionStorage?.getItem?.(FONTS_WARM_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? new Set(arr.filter((s) => typeof s === 'string').slice(-8)) : new Set();
    } catch {
      return new Set();
    }
  }

  function markFontWarm(normUrl) {
    if (!normUrl) return;
    warmFonts.add(normUrl);
    try {
      const arr = [...warmFonts].slice(-8);
      win.sessionStorage?.setItem?.(FONTS_WARM_KEY, JSON.stringify(arr));
    } catch {
      // Ignore quota/disabled storage
    }
  }

  const warmFonts = loadWarmFonts();

  function disconnectObserverSafe(obs) {
    if (!obs) return;
    try {
      obs.disconnect();
    } catch {
      // Ignore
    }
  }

  function stopFontObserver() {
    disconnectObserverSafe(fontRootObserver);
    fontRootObserver = null;
    disconnectObserverSafe(fontHeadObserver);
    fontHeadObserver = null;
  }

  function restoreAllPendingFonts() {
    for (const restore of pendingFontRestores) {
      restore();
    }
    pendingFontRestores.clear();
  }

  function deferGoogleFontLink(link) {
    if (!config.enabled || !config.instantWatchPaint) return;
    if (!link || link.tagName !== 'LINK') return;
    if (String(link.rel || '').toLowerCase() !== 'stylesheet') return;
    if (link.getAttribute?.('data-ytho-font-async')) return;
    const origMedia = link.media || '';
    if (origMedia && origMedia !== 'all' && origMedia !== 'screen') return;
    const href = link.getAttribute?.('href');
    if (!href) return;
    let url;
    try {
      url = new URL(href, win.location?.href || 'https://www.youtube.com/');
    } catch {
      return;
    }
    if (url.hostname.toLowerCase() !== 'fonts.googleapis.com') return;
    if (url.pathname !== '/css' && url.pathname !== '/css2') return;

    const normUrl = `${url.origin}${url.pathname}${url.search}`;
    if (link.sheet) {
      markFontWarm(normUrl);
      return;
    }
    if (warmFonts.has(normUrl)) return;

    link.setAttribute?.('data-ytho-font-async', '1');
    link.media = 'print';
    let restored = false;
    let timer = null;
    const onFail = () => restore(false);
    const restore = (fromLoad) => {
      if (restored) return;
      restored = true;
      pendingFontRestores.delete(onFail);
      if (timer !== null) {
        natives.clearTimeout?.(timer);
        timer = null;
      }
      link.media = origMedia || 'all';
      if (fromLoad && link.sheet) {
        markFontWarm(normUrl);
      }
    };
    const onLoad = () => restore(true);
    pendingFontRestores.add(onFail);
    link.addEventListener?.('load', onLoad, { once: true });
    link.addEventListener?.('error', onFail, { once: true });
    timer = natives.setTimeout ? natives.setTimeout(onFail, 2500) : null;
    if (link.sheet) restore(true);
  }

  function initGoogleFontDeferral() {
    if (!config.enabled || !config.instantWatchPaint) return;
    if (doc?.readyState && doc.readyState !== 'loading') return;
    const scanHead = () => {
      if (!config.enabled || !config.instantWatchPaint) return;
      if (!doc?.head) {
        if (doc?.documentElement && !fontRootObserver && typeof win.MutationObserver === 'function') {
          fontRootObserver = new win.MutationObserver(() => {
            if (doc.head) {
              disconnectObserverSafe(fontRootObserver);
              fontRootObserver = null;
              scanHead();
            }
          });
          fontRootObserver.observe(doc.documentElement, { childList: true, subtree: false });
          doc.addEventListener?.('DOMContentLoaded', stopFontObserver, { once: true, passive: true });
        }
        return;
      }
      const children = doc.head.children || doc.head.childNodes || [];
      for (let i = 0; i < children.length; i++) {
        deferGoogleFontLink(children[i]);
      }
      if (doc.readyState && doc.readyState !== 'loading') {
        stopFontObserver();
        return;
      }
      if (!fontHeadObserver && typeof win.MutationObserver === 'function') {
        fontHeadObserver = new win.MutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const added = mutations[i].addedNodes || [];
            for (let j = 0; j < added.length; j++) {
              deferGoogleFontLink(added[j]);
            }
          }
        });
        fontHeadObserver.observe(doc.head, { childList: true, subtree: false });
        doc.addEventListener?.('DOMContentLoaded', stopFontObserver, { once: true, passive: true });
      }
    };
    if (doc?.head) {
      scanHead();
    } else if (doc) {
      whenDocRootReady(doc, win, scanHead);
    }
  }

  initGoogleFontDeferral();

  function clearMemoryCache() {
    apiCache.clear();
  }

  return {
    handleFetch,
    triggerPrefetchForAnchor,
    injectPreconnect,
    warmPlayerAssets,
    warmInitialMediaOrigin,
    clearMemoryCache,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('cleanMenus')) {
        if (!config.enabled || !config.cleanMenus) {
          clearMenuHeightVars();
        } else {
          restoreMenuHeightVars();
        }
        if (!changedKeys || changedKeys.has('cleanMenus')) {
          invalidateGroup('guide');
          invalidateGroup('account');
        }
      }
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('instantWatchPaint')) {
        if (!config.enabled || !config.instantWatchPaint) {
          stopFontObserver();
          restoreAllPendingFonts();
        }
      }
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('cdnPreconnect')) {
        if (config.enabled && config.cdnPreconnect) {
          for (let i = 0; i < CDN_ORIGINS.length; i++) {
            attachPreconnect(CDN_ORIGINS[i].origin, CDN_ORIGINS[i].anonymous, false);
          }
          warmChannelAvatarOrigin();
          warmPlayerAssets();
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
