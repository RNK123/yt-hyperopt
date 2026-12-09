import { clearTimer, isStr, readJsonStorage, writeJsonStorage } from '../dom-helpers.js';
import { createHeadNodeObserver } from './cold-preload.js';

const FONTS_WARM_KEY = 'ytho:fonts_warm';

export function createGoogleFontDeferrer(ctx) {
  const { win, doc, config, natives } = ctx;
  const pendingFontRestores = new Set();

  let warmFonts = null;
  function getSafeSessionStorage() {
    try { return win?.sessionStorage || null; } catch { return null; }
  }
  function getWarmFonts() {
    if (!warmFonts) {
      const ss = getSafeSessionStorage();
      const arr = ss ? readJsonStorage(ss, FONTS_WARM_KEY) : null;
      warmFonts = Array.isArray(arr) ? new Set(arr.filter(isStr).slice(-8)) : new Set();
    }
    return warmFonts;
  }

  function markFontWarm(normUrl) {
    if (!normUrl) return;
    const set = getWarmFonts();
    set.add(normUrl);
    const ss = getSafeSessionStorage();
    if (ss) writeJsonStorage(ss, FONTS_WARM_KEY, [...set].slice(-8));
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
    if (!href || !href.includes('fonts.googleapis.com')) return;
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
    if (getWarmFonts().has(normUrl)) return;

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
  }

  let obs = null;

  return {
    init() {
      if (!config.enabled || !config.instantWatchPaint) return;
      if (!obs) {
        obs = createHeadNodeObserver(win, doc, (node) => {
          if (config.enabled && config.instantWatchPaint) deferGoogleFontLink(node);
        }, { stopOnDcl: true });
      }
      obs.init();
    },
    inspectNode: deferGoogleFontLink,
    stop: () => obs?.stop(),
    restore: restoreAllPendingFonts,
  };
}
