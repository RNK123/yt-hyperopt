import { clearTimer, getYtcfgValue, isFn, isObj, readJsonStorage, whenDocRootReady, writeJsonStorage } from '../dom-helpers.js';
import { trimAccountMenuObject, trimAccountMenuPayload, trimGuideObject, trimGuidePayload } from '../payload-trimmer.js';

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

function clampMenuHeight(raw) {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 200 && n <= 900 ? n : null;
}

function getElementHeight(el) {
  return el.offsetHeight || el.getBoundingClientRect?.().height || 0;
}

export function createMenuHeightManager(ctx) {
  const { win, doc, config, stats, natives } = ctx;
  const pendingMenuHeights = new Map();
  const appliedMenuHeights = new Map();
  let lastRestoredSessionSig = null;
  let menuMeasureTimer = null;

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
    if (appliedMenuHeights.get(styleKey) === h && doc?.documentElement?.style) return;
    appliedMenuHeights.set(styleKey, h);
    const rootStyle = doc?.documentElement?.style;
    if (rootStyle && isFn(rootStyle.setProperty)) {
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
    lastRestoredSessionSig = null;
    menuMeasureTimer = clearTimer(natives, menuMeasureTimer);
    const rootStyle = doc?.documentElement?.style;
    if (rootStyle && isFn(rootStyle.removeProperty)) {
      try {
        rootStyle.removeProperty(MENU_STYLE_VARS.account);
        rootStyle.removeProperty(MENU_STYLE_VARS.system);
      } catch {
        // Ignore
      }
    }
  }

  const trimmedMenuObjs = new WeakSet();

  function getSafeStorage(prop) {
    try {
      return win?.[prop] || null;
    } catch {
      return null;
    }
  }

  function readLocalMenuHeightMap() {
    const ls = getSafeStorage('localStorage');
    const parsed = ls ? readJsonStorage(ls, MENU_HEIGHT_STORAGE_KEY) : null;
    return isObj(parsed) ? parsed : null;
  }

  function persistMenuHeight(styleKey, heightPx) {
    const h = clampMenuHeight(heightPx);
    if (!h || !MENU_STYLE_VARS[styleKey]) return;
    const sKey = getMenuHeightSessionKey(styleKey);
    const ss = getSafeStorage('sessionStorage');
    if (sKey && ss) {
      try { ss.setItem(sKey, String(h)); } catch {}
    }
    const ls = getSafeStorage('localStorage');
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
    let storedMap = undefined;
    const ss = getSafeStorage('sessionStorage');
    for (const styleKey of ['account', 'system']) {
      let h = null;
      const sKey = styleKey === 'account' ? acctSKey : sysSKey;
      if (sKey && ss) {
        try {
          h = clampMenuHeight(ss.getItem(sKey));
        } catch {
          // Ignore
        }
      }
      if (!h) {
        if (storedMap === undefined) storedMap = readLocalMenuHeightMap();
        if (storedMap) h = clampMenuHeight(storedMap[styleKey]);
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
    if (menu.covered || menu.data?.showLoadingSpinner) {
      retryIfFirst();
      return;
    }
    if ((spinner && !spinner.hidden) || (submenu && !submenu.hidden) || (container && container.hidden)) {
      if (spinner && !spinner.hidden) retryIfFirst();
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
    if (!isFn(doc?.querySelector) || !isFn(natives.setTimeout)) return;
    menuMeasureTimer = clearTimer(natives, menuMeasureTimer);
    menuMeasureTimer = natives.setTimeout(() => measureRenderedAccountMenu(styleKey, 0), 80);
  }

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

  function trimMenuObject(data, policyKey = null, applyHeight = true) {
    if (!config.enabled || !config.cleanMenus || !isObj(data) || trimmedMenuObjs.has(data)) {
      return false;
    }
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
        return false;
      }
    }
    trimmedMenuObjs.add(data);
    const res =
      key === 'account_menu'
        ? trimAccountMenuObject(data, config)
        : key === 'guide'
          ? trimGuideObject(data, config)
          : null;
    if (!res) return false;
    if (applyHeight && key === 'account_menu' && res.menuStyle) {
      applyMenuHeightMeta(key, res.menuStyle, res.estimatedHeight);
    }
    if (res.trimmedItems > 0) {
      stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    }
    return true;
  }

  return {
    restore: restoreMenuHeightVars,
    clear: clearMenuHeightVars,
    applyMeta: applyMenuHeightMeta,
    trim: trimMenuPayload,
    trimObj: trimMenuObject,
  };
}
