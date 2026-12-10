import { clearTimer, getSafeStorage, getYtcfgValue, isStr, readJsonStorage, writeJsonStorage } from '../dom-helpers.js';
import { createHeadNodeObserver } from './cold-preload.js';

const FONTS_WARM_KEY = 'ytho:fonts_warm';
const FONTS_WARM_LS_KEY = 'ytho:fonts_warm_v2';
const FONTS_WARM_TTL_MS = 24 * 60 * 60 * 1000;

export function createGoogleFontDeferrer(ctx) {
  const { win, doc, config, natives } = ctx;
  const pendingFontRestores = new Set();

  let warmFonts = null;
  let cachedLs;
  let cachedSs;
  function getLocalStorage() {
    if (cachedLs === undefined) {
      cachedLs = getSafeStorage(win, 'localStorage');
    }
    return cachedLs;
  }
  function getSessionStorage() {
    if (cachedSs === undefined) {
      cachedSs = getSafeStorage(win, 'sessionStorage');
    }
    return cachedSs;
  }

  function getWarmFonts() {
    if (!warmFonts) {
      const merged = new Set();
      const ls = getLocalStorage();
      const lsData = ls ? readJsonStorage(ls, FONTS_WARM_LS_KEY) : null;
      if (lsData && typeof lsData === 'object' && Array.isArray(lsData.urls)) {
        const ts = Number(lsData.ts) || 0;
        if (ts > 0 && Date.now() - ts < FONTS_WARM_TTL_MS) {
          const urls = lsData.urls.filter(isStr).slice(-8);
          for (let i = 0; i < urls.length; i++) merged.add(urls[i]);
        }
      }
      const ss = getSessionStorage();
      const arr = ss ? readJsonStorage(ss, FONTS_WARM_KEY) : null;
      if (Array.isArray(arr)) {
        const urls = arr.filter(isStr).slice(-8);
        for (let i = 0; i < urls.length; i++) merged.add(urls[i]);
      }
      warmFonts = merged;
    }
    return warmFonts;
  }

  function markFontWarm(normUrl) {
    if (!normUrl) return;
    const set = getWarmFonts();
    set.add(normUrl);
    const list = [...set].slice(-8);
    const ls = getLocalStorage();
    if (ls) writeJsonStorage(ls, FONTS_WARM_LS_KEY, { ts: Date.now(), urls: list });
    const ss = getSessionStorage();
    if (ss) writeJsonStorage(ss, FONTS_WARM_KEY, list);
  }

  function restoreAllPendingFonts() {
    for (const restore of pendingFontRestores) {
      restore();
    }
    pendingFontRestores.clear();
  }

  function deferGoogleFontLink(link) {
    if (!config.enabled || !config.instantWatchPaint) return false;
    if (!link || link.tagName !== 'LINK') return false;
    if (String(link.rel || '').toLowerCase() !== 'stylesheet') return false;
    if (link.getAttribute?.('data-ytho-font-async')) return true;
    const origMedia = link.media || '';
    if (origMedia && origMedia !== 'all' && origMedia !== 'screen') return false;
    const href = link.getAttribute?.('href');
    if (!href || !href.includes('fonts.googleapis.com')) return false;
    let url;
    try {
      url = new URL(href, win.location?.href || 'https://www.youtube.com/');
    } catch {
      return false;
    }
    if (url.hostname.toLowerCase() !== 'fonts.googleapis.com') return false;
    if (url.pathname !== '/css' && url.pathname !== '/css2') return false;

    const normUrl = `${url.origin}${url.pathname}${url.search}`;
    if (link.sheet) {
      markFontWarm(normUrl);
      return true;
    }
    if (getWarmFonts().has(normUrl)) return true;

    link.setAttribute?.('data-ytho-font-async', '1');
    link.media = 'print';
    let restored = false;
    let timer = null;
    const onFail = () => restore(false);
    const restore = (fromLoad) => {
      if (restored) return;
      restored = true;
      pendingFontRestores.delete(onFail);
      timer = clearTimer(natives, timer);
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
    return true;
  }

  function scanExistingHeadLinks() {
    const children = doc?.head?.children || doc?.head?.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i++) deferGoogleFontLink(children[i]);
  }

  let obs = null;

  return {
    init() {
      if (!config.enabled || !config.instantWatchPaint) return;
      const dynamicFontsDisabled = Boolean(
        getYtcfgValue(win, 'EXPERIMENT_FLAGS')?.kevlar_prevent_polymer_dynamic_font_load === true
      );
      if (dynamicFontsDisabled || getWarmFonts().size > 0) {
        if (!doc?.readyState || doc.readyState === 'loading') scanExistingHeadLinks();
        return;
      }
      if (!obs) {
        obs = createHeadNodeObserver(win, doc, (node) => {
          if (config.enabled && config.instantWatchPaint) return deferGoogleFontLink(node);
          return false;
        }, { stopOnDcl: true });
      }
      obs.init();
    },
    inspectNode: deferGoogleFontLink,
    stop: () => obs?.stop(),
    restore: restoreAllPendingFonts,
  };
}
