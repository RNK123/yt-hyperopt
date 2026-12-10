import { getYtcfgValue, isFn, isObj, isStr } from '../dom-helpers.js';
import { extractPlayerAssetsFromWpcc } from '../ytcfg-patcher.js';
import { getWatchNextCachedMeta, ptExtractThumbListFromItem } from '../payload-trimmer/feed-ads.js';
import {
  collectHeroThumbLists,
  plaAppendPreloadLink,
  plaIsAvatar,
  plaIsYtimg,
  plaPickBestUrl,
} from './cold-preload.js';

const PLAYER_BASE_JS_RE = /\/s\/player\/[^/]+\/.*base\.js/;
const PLAYER_CSS_RE = /www-player\.css/;
const SAFE_PLAYER_ASSET_RE = /^\/s\/player\/[A-Za-z0-9._/@~-]+(?:\?[A-Za-z0-9._=&%-]*)?$/;

function plaStripQuery(raw) {
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

function isSafePlayerAssetUrl(rawUrl, expectedExt) {
  if (!isStr(rawUrl) || !rawUrl.startsWith('/s/player/')) return false;
  if (!SAFE_PLAYER_ASSET_RE.test(rawUrl)) return false;
  return plaStripQuery(rawUrl).endsWith(expectedExt);
}

function collectWatchHeroImages(wnData, maxSidebarThumbs) {
  const cached = getWatchNextCachedMeta(wnData);
  if (cached) {
    return {
      avatarList: cached.avatarList,
      thumbLists: cached.thumbLists.length <= maxSidebarThumbs ? cached.thumbLists : cached.thumbLists.slice(0, maxSidebarThumbs),
    };
  }
  let avatarList = null;
  const thumbLists = [];
  const wn = wnData?.contents?.twoColumnWatchNextResults || wnData?.contents?.singleColumnWatchNextResults;
  if (!isObj(wn)) return { avatarList, thumbLists };

  const primary = wn.results?.results?.contents;
  if (Array.isArray(primary)) {
    for (let i = 0; i < primary.length; i++) {
      const thumbs = primary[i]?.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer?.thumbnail?.thumbnails;
      if (Array.isArray(thumbs) && thumbs.length > 0) {
        avatarList = thumbs;
        break;
      }
    }
  }

  const secResults = wn.secondaryResults?.secondaryResults?.results;
  if (Array.isArray(secResults)) {
    const pushItem = (entry) => {
      if (thumbLists.length >= maxSidebarThumbs) return;
      const list = ptExtractThumbListFromItem(entry);
      if (list) thumbLists.push(list);
    };
    for (let i = 0; i < secResults.length && thumbLists.length < maxSidebarThumbs; i++) {
      const entry = secResults[i];
      const nested = entry?.itemSectionRenderer?.contents;
      if (Array.isArray(nested)) {
        for (let j = 0; j < nested.length && thumbLists.length < maxSidebarThumbs; j++) pushItem(nested[j]);
      } else {
        pushItem(entry);
      }
    }
  }
  return { avatarList, thumbLists };
}

export function plaCreateDeferredWarmups(ctx, bootHelpers) {
  const { win, doc, config } = ctx;
  const { getDiscoveredAssets, setDiscoveredAssets, canPreload, injectPreloadLink, preloadedUrls } = bootHelpers;

  const preloadedAssets = new Set();
  const loadedAssetCache = new Set();
  const spaPreloadLinks = [];
  const preloadedSpaFeeds = new WeakSet();

  function clearSpaPreloads() {
    for (let i = 0; i < spaPreloadLinks.length; i++) {
      const el = spaPreloadLinks[i];
      if (el?.href) preloadedUrls.delete(el.href);
      try { el?.remove?.(); } catch {}
    }
    spaPreloadLinks.length = 0;
  }

  function injectSpaLink(href, trackSpa, highPriority) {
    const link = injectPreloadLink(href, highPriority);
    if (link && trackSpa) spaPreloadLinks.push(link);
    return Boolean(link);
  }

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
    if (!isSafePlayerAssetUrl(url, ext) || preloadedAssets.has(url)) return false;
    preloadedAssets.add(url);
    if (isAssetAlreadyLoaded(url, ext, sharedScan)) return false;
    plaAppendPreloadLink(doc, head, asType, url, highPriority);
    return true;
  }

  function warmPlayerAssetsForIntent() {
    if (!canPreload()) return;
    const discovered = getDiscoveredAssets();
    if (
      discovered.jsUrl &&
      discovered.cssUrl &&
      preloadedAssets.has(discovered.jsUrl) &&
      preloadedAssets.has(discovered.cssUrl)
    ) {
      return;
    }
    const wpccAssets = extractPlayerAssetsFromWpcc(getYtcfgValue(win, 'WEB_PLAYER_CONTEXT_CONFIGS'));
    const jsUrl = wpccAssets.jsUrl || getYtcfgValue(win, 'PLAYER_JS_URL') || discovered.jsUrl;
    const cssUrl = wpccAssets.cssUrl || getYtcfgValue(win, 'PLAYER_CSS_URL') || discovered.cssUrl;
    setDiscoveredAssets(jsUrl, cssUrl);
    const needJs = Boolean(jsUrl && !preloadedAssets.has(jsUrl));
    const needCss = Boolean(cssUrl && !preloadedAssets.has(cssUrl));
    if (!needJs && !needCss) return;
    const sharedScan = {};
    if (needJs) preloadPlayerAsset(jsUrl, '.js', 'script', true, sharedScan);
    if (needCss) preloadPlayerAsset(cssUrl, '.css', 'style', true, sharedScan);
  }

  function preloadSpaFeedThumbnails(feedData) {
    if (!canPreload() || !isObj(feedData)) return 0;
    const c = feedData.contents;
    if (!isObj(c)) return 0;
    const isSearch = Boolean(c.twoColumnSearchResultsRenderer);
    if (!isSearch && !c.twoColumnBrowseResultsRenderer && !c.singleColumnBrowseResultsRenderer) return 0;
    if (preloadedSpaFeeds.has(feedData)) return 0;
    preloadedSpaFeeds.add(feedData);
    clearSpaPreloads();
    const maxCount = isSearch ? 2 : 4;
    const wantW = Math.round((isSearch ? 500 : 380) * Math.max(1, Number(win.devicePixelRatio) || 1));
    const lists = collectHeroThumbLists(feedData, maxCount);
    let count = 0;
    for (let i = 0; i < lists.length; i++) {
      const url = plaPickBestUrl(lists[i], wantW, plaIsYtimg);
      if (url && injectSpaLink(url, true, true)) count += 1;
    }
    return count;
  }

  function preloadWatchHeroImages(wnData, trackSpa = false) {
    if (!canPreload() || !isObj(wnData)) return 0;
    const { avatarList, thumbLists } = collectWatchHeroImages(wnData, 4);
    if (!avatarList && thumbLists.length === 0) return 0;
    if (trackSpa) clearSpaPreloads();
    const dpr = Math.max(1, Number(win.devicePixelRatio) || 1);
    let count = 0;
    if (avatarList) {
      const avatarUrl = plaPickBestUrl(avatarList, Math.round(48 * dpr), plaIsAvatar);
      if (avatarUrl && injectSpaLink(avatarUrl, trackSpa, false)) count += 1;
    }
    const wantW = Math.round(168 * dpr);
    for (let i = 0; i < thumbLists.length; i++) {
      const url = plaPickBestUrl(thumbLists[i], wantW, plaIsYtimg);
      if (url && injectSpaLink(url, trackSpa, false)) count += 1;
    }
    return count;
  }

  return {
    warmAssetsForIntent: warmPlayerAssetsForIntent,
    preloadSpaThumbs: preloadSpaFeedThumbnails,
    preloadWatch: preloadWatchHeroImages,
    clearSpaPreloads,
  };
}
