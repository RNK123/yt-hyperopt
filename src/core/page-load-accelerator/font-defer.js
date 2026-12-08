import { whenDocRootReady } from '../dom-helpers.js';

const FONTS_WARM_KEY = 'ytho:fonts_warm';

function disconnectFontObserverSafe(obs) {
  if (!obs) return;
  try {
    obs.disconnect();
  } catch {
    // Ignore
  }
}

export function createGoogleFontDeferrer(ctx) {
  const { win, doc, config, natives } = ctx;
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

  let warmFonts = null;
  function getWarmFonts() {
    if (!warmFonts) warmFonts = loadWarmFonts();
    return warmFonts;
  }

  function markFontWarm(normUrl) {
    if (!normUrl) return;
    const set = getWarmFonts();
    set.add(normUrl);
    try {
      const arr = [...set].slice(-8);
      win.sessionStorage?.setItem?.(FONTS_WARM_KEY, JSON.stringify(arr));
    } catch {
      // Ignore quota/disabled storage
    }
  }

  function stopFontObserver() {
    disconnectFontObserverSafe(fontRootObserver);
    fontRootObserver = null;
    disconnectFontObserverSafe(fontHeadObserver);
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
              disconnectFontObserverSafe(fontRootObserver);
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

  return {
    init: initGoogleFontDeferral,
    inspectNode: deferGoogleFontLink,
    stop: stopFontObserver,
    restore: restoreAllPendingFonts,
  };
}
