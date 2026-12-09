import { clearTimer, getSafeStorage, isStr, readJsonStorage, writeJsonStorage } from '../dom-helpers.js';
import { createHeadNodeObserver } from './cold-preload.js';

const FONTS_WARM_KEY = 'ytho:fonts_warm';

export function createGoogleFontDeferrer(ctx) {
  const { win, doc, config, natives } = ctx;
  const pendingFontRestores = new Set();

  let warmFonts = null;
  let cachedSs;
  function getSessionStorage() {
    if (cachedSs === undefined) {
      cachedSs = getSafeStorage(win, 'sessionStorage');
    }
    return cachedSs;
  }

  function getWarmFonts() {
    if (!warmFonts) {
      const ss = getSessionStorage();
      const arr = ss ? readJsonStorage(ss, FONTS_WARM_KEY) : null;
      warmFonts = Array.isArray(arr) ? new Set(arr.filter(isStr).slice(-8)) : new Set();
    }
    return warmFonts;
  }

  function markFontWarm(normUrl) {
    if (!normUrl) return;
    const persist = () => {
      const set = getWarmFonts();
      set.add(normUrl);
      const ss = getSessionStorage();
      if (ss) writeJsonStorage(ss, FONTS_WARM_KEY, [...set].slice(-8));
    };
    if (doc?.readyState === 'loading' && natives.setTimeout) {
      natives.setTimeout(persist, 0);
    } else {
      persist();
    }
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

  let obs = null;

  return {
    init() {
      if (!config.enabled || !config.instantWatchPaint) return;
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
