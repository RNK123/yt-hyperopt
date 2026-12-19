import { clearTimer, getYtcfgValue } from '../dom-helpers.js';
import { createHeadNodeObserver } from './cold-preload.js';

export function createGoogleFontDeferrer(ctx) {
  const { win, doc, config, natives } = ctx;
  const pendingFontRestores = new Set();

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

    if (link.sheet) {
      return true;
    }

    link.setAttribute?.('data-ytho-font-async', '1');
    link.media = 'print';
    let restored = false;
    let timer = null;
    const restore = () => {
      if (restored) return;
      restored = true;
      pendingFontRestores.delete(restore);
      timer = clearTimer(natives, timer);
      link.media = origMedia || 'all';
    };
    pendingFontRestores.add(restore);
    link.addEventListener?.('load', restore, { once: true });
    link.addEventListener?.('error', restore, { once: true });
    timer = natives.setTimeout ? natives.setTimeout(restore, 2500) : null;
    if (link.sheet) restore();
    return true;
  }

  function scanExistingHeadLinks() {
    const children = doc?.head?.children || doc?.head?.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child && child.tagName === 'LINK') deferGoogleFontLink(child);
    }
  }

  let obs = null;

  return {
    init() {
      if (!config.enabled || !config.instantWatchPaint) return;
      const fontFlag = getYtcfgValue(win, 'EXPERIMENT_FLAGS')?.kevlar_prevent_polymer_dynamic_font_load;
      const nativeDisabled = fontFlag === true;
      const patchedDisabled = Boolean(
        config.patchYtcfg && (config.instantWatchPaint || config.warpHydrationBoost) && fontFlag !== false
      );
      if (nativeDisabled || patchedDisabled) {
        if (doc?.readyState && doc.readyState !== 'loading') return;
        scanExistingHeadLinks();
        return;
      }
      if (!obs) {
        obs = createHeadNodeObserver(win, doc, (node) => {
          if (config.enabled && config.instantWatchPaint) return deferGoogleFontLink(node);
          return false;
        }, { stopOnDcl: true, tagName: 'LINK' });
      }
      obs.init();
    },
    inspectNode: deferGoogleFontLink,
    stop: () => {
      obs?.stop();
      restoreAllPendingFonts();
    },
    restore: restoreAllPendingFonts,
  };
}
