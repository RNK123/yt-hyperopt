import { isFn, isObj, isStr, whenDocRootReady } from '../dom-helpers.js';

export const plaIsYtimg = (u) => u.startsWith('https://i.ytimg.com/');

const SAFE_STATIC_ASSET_RE = /^\/s\/(?:player|desktop)\/[A-Za-z0-9._/@~-]+(?:\?[A-Za-z0-9._=&%-]*)?$/;

export function plaStripQuery(raw) {
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

export function plaIsSafeStaticAssetUrl(rawUrl, expectedPrefix, expectedExt) {
  if (!isStr(rawUrl) || !rawUrl.startsWith(expectedPrefix)) return false;
  if (!SAFE_STATIC_ASSET_RE.test(rawUrl)) return false;
  return plaStripQuery(rawUrl).endsWith(expectedExt);
}

export function plaAppendPreloadLink(doc, head, asType, href, highPriority) {
  const link = doc.createElement('link');
  link.rel = 'preload';
  link.as = asType;
  link.href = href;
  if (highPriority) {
    link.fetchPriority = 'high';
    link.setAttribute?.('fetchpriority', 'high');
  }
  head.appendChild(link);
  return link;
}

export function plaPickBestUrl(list, wantW, match) {
  if (!Array.isArray(list) || list.length === 0) return null;
  let fallback = null;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const url = item?.url;
    if (!isStr(url) || !match(url)) continue;
    fallback = url;
    if ((Number(item.width) || 0) >= wantW) return url;
  }
  return fallback;
}

export function createHeadNodeObserver(win, doc, onNode, { stopOnDcl = false, tagName = null } = {}) {
  let headObserver = null;
  let rootObserver = null;
  let stopped = false;

  const disconnectObs = (obs) => { try { obs?.disconnect?.(); } catch {} };

  function stop() {
    stopped = true;
    disconnectObs(rootObserver);
    rootObserver = null;
    disconnectObs(headObserver);
    headObserver = null;
  }

  function dispatchNode(node) {
    if (!node) return;
    if (node.nodeType !== undefined && node.nodeType !== 1) return;
    if (tagName !== null && node.tagName !== tagName) return;
    onNode(node);
  }

  function init() {
    if (doc?.readyState && doc.readyState !== 'loading') return;
    const scanHead = () => {
      if (stopped) return;
      if (!doc?.head) {
        if (doc?.documentElement && !rootObserver && isFn(win.MutationObserver)) {
          rootObserver = new win.MutationObserver(() => {
            if (doc.head) {
              disconnectObs(rootObserver);
              rootObserver = null;
              scanHead();
            }
          });
          rootObserver.observe(doc.documentElement, { childList: true, subtree: false });
          if (stopOnDcl) doc.addEventListener?.('DOMContentLoaded', stop, { once: true, passive: true });
        }
        return;
      }
      const children = doc.head.children || doc.head.childNodes || [];
      for (let i = 0; i < children.length; i++) dispatchNode(children[i]);
      if (stopped || doc.body || (doc.readyState && doc.readyState !== 'loading')) {
        stop();
        return;
      }
      if (!headObserver && isFn(win.MutationObserver)) {
        headObserver = new win.MutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const added = mutations[i].addedNodes;
            if (!added || added.length === 0) continue;
            for (let j = 0; j < added.length; j++) dispatchNode(added[j]);
          }
          if (stopped || doc.body || (doc.readyState && doc.readyState !== 'loading')) stop();
        });
        headObserver.observe(doc.head, { childList: true, subtree: false });
        if (stopOnDcl) doc.addEventListener?.('DOMContentLoaded', stop, { once: true, passive: true });
      }
    };
    if (doc?.head) scanHead();
    else if (doc) whenDocRootReady(doc, win, scanHead);
  }

  return { init, stop };
}

export function createColdLoadPreloader(ctx) {
  const { win, doc, config } = ctx;
  const preloadedUrls = new Set();
  ctx.preloadedHeroUrls = preloadedUrls;
  let stopped = false;
  let extraNodeCb = null;

  const canPreload = () =>
    Boolean(config.enabled && config.cdnPreconnect && win.navigator?.connection?.saveData !== true);

  let obs = null;

  function stopHeadPreloads() {
    stopped = true;
    if (obs) obs.stop();
  }

  function injectPreloadLink(href, highPriority = true) {
    if (!canPreload() || !href || preloadedUrls.has(href)) return null;
    const head = doc?.head || doc?.documentElement;
    if (!head || !isFn(doc.createElement)) return null;
    preloadedUrls.add(href);
    return plaAppendPreloadLink(doc, head, 'image', href, highPriority);
  }

  let domAssetCache = null;
  let domAssetScriptsLen = -1;
  let domAssetHeadLen = -1;

  function hasDomStaticAsset(href, asType) {
    const pathOnly = plaStripQuery(href);
    const scripts = asType === 'script' ? doc?.scripts : null;
    const scriptsLen = scripts && typeof scripts.length === 'number' ? scripts.length : 0;
    const children = doc?.head?.children || doc?.head?.childNodes;
    const headLen = children && typeof children.length === 'number' ? children.length : 0;

    if (!domAssetCache || scriptsLen !== domAssetScriptsLen || headLen !== domAssetHeadLen) {
      domAssetCache = [];
      domAssetScriptsLen = scriptsLen;
      domAssetHeadLen = headLen;
      if (scripts && scriptsLen > 0) {
        try {
          for (let i = 0; i < scriptsLen; i++) {
            const s = scripts[i];
            const src = s?.getAttribute?.('src') || s?.src || '';
            if (src) domAssetCache.push(plaStripQuery(src));
          }
        } catch {}
      }
      if (children && headLen > 0) {
        for (let i = 0; i < headLen; i++) {
          const el = children[i];
          if (!el) continue;
          const raw = el.getAttribute?.('href') || el.getAttribute?.('src') || el.href || el.src || '';
          if (raw) domAssetCache.push(plaStripQuery(raw));
        }
      }
    }

    for (let i = 0; i < domAssetCache.length; i++) {
      if (domAssetCache[i].endsWith(pathOnly)) return true;
    }
    return false;
  }

  function injectAssetPreload(asType, href, highPriority = false) {
    if (!canPreload() || !href || preloadedUrls.has(href)) return null;
    const head = doc?.head || doc?.documentElement;
    if (!head || !isFn(doc.createElement)) return null;
    if (hasDomStaticAsset(href, asType)) return null;
    preloadedUrls.add(href);
    return plaAppendPreloadLink(doc, head, asType, href, highPriority);
  }

  function initHeadPreloads(onExtraNode = null) {
    if (!config.enabled || !isFn(onExtraNode)) return;
    extraNodeCb = onExtraNode;
    if (!obs) {
      obs = createHeadNodeObserver(win, doc, (node) => {
        if (!stopped && config.enabled && isFn(extraNodeCb)) extraNodeCb(node);
      });
    }
    obs.init();
  }

  function preloadHeroThumbnails() {
    return 0;
  }

  function hasHeadWatchPosterPreload(vid) {
    const children = doc?.head?.children || doc?.head?.childNodes;
    if (!children || typeof children.length !== 'number') return false;
    const vidNeedle = isStr(vid) && vid ? `/vi/${vid}/` : null;
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el) continue;
      const rel = String(el.rel || el.getAttribute?.('rel') || '').toLowerCase();
      if (rel !== 'preload') continue;
      const asAttr = String(el.as || el.getAttribute?.('as') || '').toLowerCase();
      if (asAttr !== 'image') continue;
      const href = el.getAttribute?.('href') || el.href || '';
      if (!isStr(href) || !href) continue;
      if ((vidNeedle && href.includes(vidNeedle)) || href.includes('i.ytimg.com/vi/')) {
        preloadedUrls.add(href);
        return true;
      }
    }
    return false;
  }

  function preloadWatchPoster(playerResp) {
    if (!canPreload() || !isObj(playerResp)) return false;
    if (doc?.readyState !== 'loading') {
      try {
        const video = doc?.querySelector?.('video');
        if (video && !video.paused && (video.readyState >= 2 || (Number(video.currentTime) || 0) > 0)) {
          return false;
        }
      } catch {}
    }
    if (hasHeadWatchPosterPreload(playerResp.videoDetails?.videoId)) return false;
    const thumbs = playerResp.videoDetails?.thumbnail?.thumbnails;
    if (!Array.isArray(thumbs) || thumbs.length === 0) return false;
    const dpr = Math.max(1, Number(win.devicePixelRatio) || 1);
    const viewportW = Number(win.innerWidth) || 0;
    const wantW = Math.min(1280, Math.round((viewportW > 0 ? Math.min(960, viewportW) : 640) * dpr));
    const url = plaPickBestUrl(thumbs, wantW, plaIsYtimg);
    if (!url) return false;
    return Boolean(injectPreloadLink(url, false));
  }

  return {
    initHead: initHeadPreloads,
    stop: stopHeadPreloads,
    preloadThumbs: preloadHeroThumbnails,
    preloadWatchPoster,
    canPreload,
    injectPreloadLink,
    injectAssetPreload,
    preloadedUrls,
  };
}
