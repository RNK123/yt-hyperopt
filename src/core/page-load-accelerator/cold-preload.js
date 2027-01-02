import { isFn, isObj, isStr, whenDocRootReady } from '../dom-helpers.js';

const plaIsYtimg = (u) => u.startsWith('https://i.ytimg.com/');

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

const plaActivePreloadCleanups = new WeakMap();

const NAV_CLEANUP_EVENTS = ['yt-navigate-start', 'popstate', 'pagehide'];

function plaEnsureSharedNavCleanup(win) {
  let set = plaActivePreloadCleanups.get(win);
  if (set) return set;
  set = new Set();
  plaActivePreloadCleanups.set(win, set);
  const detach = () => {
    plaActivePreloadCleanups.delete(win);
    for (const ev of NAV_CLEANUP_EVENTS) {
      try { win.removeEventListener?.(ev, flush); } catch {}
    }
  };
  const flush = () => {
    if (set.size === 0) {
      detach();
      return;
    }
    const fns = [...set];
    set.clear();
    detach();
    for (let i = 0; i < fns.length; i++) {
      try { fns[i](); } catch {}
    }
  };
  set._detachIfEmpty = () => {
    if (set.size === 0) detach();
  };
  for (const ev of NAV_CLEANUP_EVENTS) {
    try { win.addEventListener?.(ev, flush, { passive: true }); } catch {}
  }
  return set;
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

  // Lifetime hardening: a retained <link rel=preload> can keep Gecko's load group
  // (spinner / black player) busy if it never finishes. Detach it shortly after
  // injection, and immediately on load/error/abort/SPA navigation. Removing the
  // element after consumption (or after the short delay) is harmless: the
  // fetched resource stays in the HTTP/cache and is reused.
  try {
    const w =
      (doc && doc.defaultView) ||
      (typeof window !== 'undefined' ? window : null) ||
      globalThis;
    const setTimeoutFn = isFn(w?.setTimeout)
      ? w.setTimeout.bind(w)
      : isFn(globalThis.setTimeout)
        ? globalThis.setTimeout.bind(globalThis)
        : null;
    if (setTimeoutFn) {
      const clearTimeoutFn = isFn(w?.clearTimeout)
        ? w.clearTimeout.bind(w)
        : isFn(globalThis.clearTimeout)
          ? globalThis.clearTimeout.bind(globalThis)
          : null;
      let removed = false;
      let timer = null;
      const linkListeners = [];
      const navCleanups = w ? plaEnsureSharedNavCleanup(w) : null;
      const clearTimer = () => {
        if (timer !== null) {
          try {
            clearTimeoutFn?.(timer);
          } catch {}
          timer = null;
        }
      };
      const removeLink = () => {
        if (removed) return;
        removed = true;
        clearTimer();
        navCleanups?.delete(removeLink);
        navCleanups?._detachIfEmpty?.();
        for (let i = 0; i < linkListeners.length; i++) {
          const [target, ev, fn] = linkListeners[i];
          try {
            target.removeEventListener?.(ev, fn);
          } catch {}
        }
        linkListeners.length = 0;
        try {
          if (isFn(link.remove)) link.remove();
          else if (head && isFn(head.removeChild)) head.removeChild(link);
        } catch {}
      };
      const addLinkEvent = (ev, fn) => {
        linkListeners.push([link, ev, fn]);
        try {
          link.addEventListener?.(ev, fn, { once: true });
        } catch {}
      };

      addLinkEvent('load', removeLink);
      addLinkEvent('error', removeLink);
      addLinkEvent('abort', removeLink);
      navCleanups?.add(removeLink);
      timer = setTimeoutFn(removeLink, 3500);
      try {
        timer?.unref?.();
      } catch {}
    }
  } catch {}

  return link;
}

function plaPickBestUrl(list, wantW, match) {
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

  const domScriptAssetSet = new Set();
  let domScriptAssetLen = 0;
  const domHeadAssetSet = new Set();
  let domHeadAssetLen = 0;

  function extractAssetPathSuffix(stripped) {
    if (stripped.startsWith('http://') || stripped.startsWith('https://')) {
      const pathIdx = stripped.indexOf('/', stripped.indexOf('://') + 3);
      return pathIdx !== -1 ? stripped.slice(pathIdx) : '';
    }
    if (stripped.startsWith('//')) {
      const pathIdx = stripped.indexOf('/', 2);
      return pathIdx !== -1 ? stripped.slice(pathIdx) : '';
    }
    return '';
  }

  function addNormalizedAsset(set, raw) {
    if (!raw) return;
    const stripped = plaStripQuery(raw);
    if (!stripped) return;
    set.add(stripped);
    const suffix = extractAssetPathSuffix(stripped);
    if (suffix) set.add(suffix);
  }

  function hasDomStaticAsset(href, asType) {
    const pathOnly = plaStripQuery(href);
    if (!pathOnly) return false;
    const pathSuffix = extractAssetPathSuffix(pathOnly);

    if (asType === 'script') {
      const scripts = doc?.scripts;
      const scriptsLen = scripts && typeof scripts.length === 'number' ? scripts.length : 0;
      if (scriptsLen < domScriptAssetLen) {
        domScriptAssetSet.clear();
        domScriptAssetLen = 0;
      }
      if (scripts && scriptsLen > domScriptAssetLen) {
        try {
          for (let i = domScriptAssetLen; i < scriptsLen; i++) {
            const s = scripts[i];
            const src = s?.getAttribute?.('src') || s?.src || '';
            if (src) addNormalizedAsset(domScriptAssetSet, src);
          }
        } catch {}
        domScriptAssetLen = scriptsLen;
      }
      if (domScriptAssetSet.has(pathOnly) || (pathSuffix && domScriptAssetSet.has(pathSuffix))) return true;
    }

    const children = doc?.head?.children || doc?.head?.childNodes;
    const headLen = children && typeof children.length === 'number' ? children.length : 0;
    if (headLen < domHeadAssetLen) {
      domHeadAssetSet.clear();
      domHeadAssetLen = 0;
    }
    if (children && headLen > domHeadAssetLen) {
      for (let i = domHeadAssetLen; i < headLen; i++) {
        const el = children[i];
        if (!el) continue;
        const raw = el.getAttribute?.('href') || el.getAttribute?.('src') || el.href || el.src || '';
        if (raw) addNormalizedAsset(domHeadAssetSet, raw);
      }
      domHeadAssetLen = headLen;
    }
    return domHeadAssetSet.has(pathOnly) || Boolean(pathSuffix && domHeadAssetSet.has(pathSuffix));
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
      if (vidNeedle ? href.includes(vidNeedle) : href.includes('i.ytimg.com/vi/')) {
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
