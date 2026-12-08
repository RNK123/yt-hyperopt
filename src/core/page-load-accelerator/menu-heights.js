import { getYtcfgValue, whenDocRootReady } from '../dom-helpers.js';
import { trimAccountMenuPayload, trimGuidePayload } from '../payload-trimmer.js';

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
    if (appliedMenuHeights.get(styleKey) === h && doc?.documentElement?.style) return;
    appliedMenuHeights.set(styleKey, h);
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
    lastRestoredSessionSig = null;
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
    const acctSKey = getMenuHeightSessionKey('account');
    const sysSKey = getMenuHeightSessionKey('system');
    const sig = `${acctSKey || ''}|${sysSKey || ''}|${doc?.documentElement ? 1 : 0}`;
    if (sig === lastRestoredSessionSig && appliedMenuHeights.size > 0) return;
    lastRestoredSessionSig = sig;
    let storedMap = undefined;
    for (const styleKey of ['account', 'system']) {
      let h = null;
      const sKey = styleKey === 'account' ? acctSKey : sysSKey;
      if (sKey && win.sessionStorage) {
        try {
          h = clampMenuHeight(win.sessionStorage.getItem(sKey));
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

  return {
    restore: restoreMenuHeightVars,
    clear: clearMenuHeightVars,
    applyMeta: applyMenuHeightMeta,
    trim: trimMenuPayload,
  };
}
