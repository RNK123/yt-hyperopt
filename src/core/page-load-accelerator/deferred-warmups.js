import { getYtcfgValue, isFn, isStr } from '../dom-helpers.js';
import { extractPlayerAssetsFromWpcc } from '../ytcfg-patcher.js';
import {
  plaAppendPreloadLink,
  plaIsSafeStaticAssetUrl,
  plaStripQuery,
} from './cold-preload.js';

const PLAYER_BASE_JS_RE = /\/s\/player\/[^/]+\/.*base\.js/;
const PLAYER_CSS_RE = /www-player\.css/;

function isSafePlayerAssetUrl(rawUrl, expectedExt) {
  return plaIsSafeStaticAssetUrl(rawUrl, '/s/player/', expectedExt);
}

export function plaCreateDeferredWarmups(ctx, bootHelpers) {
  const { win, doc } = ctx;
  const { getDiscoveredAssets, setDiscoveredAssets, canPreload, preloadedUrls } = bootHelpers;

  const sharedPreloaded = preloadedUrls || new Set();
  const loadedAssetCache = new Set();

  function isAssetAlreadyLoaded(url, ext, sharedScan = null) {
    const pathOnly = plaStripQuery(url);
    if (loadedAssetCache.has(pathOnly)) return true;
    const isJs = ext === '.js';
    const matchesAssetPath = (raw) => {
      if (!isStr(raw) || !raw) return false;
      const rawPath = plaStripQuery(raw);
      return rawPath === pathOnly || rawPath.endsWith(pathOnly) || (isJs ? PLAYER_BASE_JS_RE : PLAYER_CSS_RE).test(rawPath);
    };

    let scannedScripts = false;
    if (isJs && doc.scripts && typeof doc.scripts.length === 'number') {
      scannedScripts = true;
      try {
        for (let i = 0; i < doc.scripts.length; i++) {
          const s = doc.scripts[i];
          if (matchesAssetPath(s?.getAttribute?.('src') || s?.src || '')) {
            loadedAssetCache.add(pathOnly);
            return true;
          }
        }
      } catch {
        scannedScripts = false;
      }
    }

    const qRoot = isJs ? doc : (doc.head && isFn(doc.head.querySelector) ? doc.head : doc);
    if ((!isJs || !scannedScripts) && isFn(qRoot.querySelector)) {
      const tag = isJs ? 'script' : 'link';
      const attr = isJs ? 'src' : 'href';
      try {
        if (
          matchesAssetPath(qRoot.querySelector(`${tag}[${attr}*="/s/player/"]`)?.[attr]) ||
          qRoot.querySelector(`${tag}[${attr}="${url}"]`)
        ) {
          loadedAssetCache.add(pathOnly);
          return true;
        }
      } catch {}
    }

    if (!doc.scripts && !isFn(doc.querySelector) && isFn(doc.querySelectorAll)) {
      try {
        let nodes = sharedScan?.domNodes;
        if (nodes === undefined) {
          nodes = doc.querySelectorAll('script[src], link[href]');
          if (sharedScan) sharedScan.domNodes = nodes;
        }
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const raw = el.getAttribute?.('src') || el.getAttribute?.('href') || el.src || el.href || '';
          if (matchesAssetPath(raw)) {
            loadedAssetCache.add(pathOnly);
            return true;
          }
        }
      } catch {}
    }

    if ((!doc.readyState || doc.readyState === 'complete') && isFn(win.performance?.getEntriesByType)) {
      try {
        let entries = sharedScan?.perfEntries;
        if (entries === undefined) {
          entries = win.performance.getEntriesByType('resource');
          if (sharedScan) sharedScan.perfEntries = entries;
        }
        if (Array.isArray(entries)) {
          for (let i = 0; i < entries.length; i++) {
            if (matchesAssetPath(entries[i]?.name)) {
              loadedAssetCache.add(pathOnly);
              return true;
            }
          }
        }
      } catch {}
    }
    return false;
  }

  function preloadPlayerAsset(url, ext, asType, highPriority = true, sharedScan = null) {
    if (!canPreload()) return false;
    const head = doc.head || doc.documentElement;
    if (!head || !isFn(doc.createElement)) return false;
    const pathOnly = plaStripQuery(url);
    if (!isSafePlayerAssetUrl(url, ext) || sharedPreloaded.has(url) || sharedPreloaded.has(pathOnly)) return false;
    if (isAssetAlreadyLoaded(url, ext, sharedScan)) return false;
    sharedPreloaded.add(url);
    sharedPreloaded.add(pathOnly);
    plaAppendPreloadLink(doc, head, asType, url, highPriority);
    return true;
  }

  function warmPlayerAssetsForIntent() {
    if (!canPreload()) return;
    const discovered = getDiscoveredAssets();
    const hasPreloaded = (u) => Boolean(u && (sharedPreloaded.has(u) || sharedPreloaded.has(plaStripQuery(u))));
    if (hasPreloaded(discovered.jsUrl) && hasPreloaded(discovered.cssUrl)) {
      return;
    }
    const wpccAssets = extractPlayerAssetsFromWpcc(getYtcfgValue(win, 'WEB_PLAYER_CONTEXT_CONFIGS'));
    const jsUrl = wpccAssets.jsUrl || getYtcfgValue(win, 'PLAYER_JS_URL') || discovered.jsUrl;
    const cssUrl = wpccAssets.cssUrl || getYtcfgValue(win, 'PLAYER_CSS_URL') || discovered.cssUrl;
    setDiscoveredAssets(jsUrl, cssUrl);
    const needJs = Boolean(jsUrl && !hasPreloaded(jsUrl));
    const needCss = Boolean(cssUrl && !hasPreloaded(cssUrl));
    if (!needJs && !needCss) return;
    const sharedScan = {};
    if (needJs) preloadPlayerAsset(jsUrl, '.js', 'script', true, sharedScan);
    if (needCss) preloadPlayerAsset(cssUrl, '.css', 'style', true, sharedScan);
  }

  return {
    warmAssetsForIntent: warmPlayerAssetsForIntent,
    preloadSpaThumbs: () => 0,
    preloadWatch: () => 0,
    clearSpaPreloads() {},
  };
}
