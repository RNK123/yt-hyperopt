import { isChannelPath, isFn, isMediaPath, isObj, isStr, whenDocRootReady } from '../dom-helpers.js';

const COLD_MBASE_PRELOAD_RE =
  /^https:\/\/www\.youtube\.com\/s\/_\/ytmainappweb\/_\/js\/[^"'\\\s<>]+\/d=1\/br=1\/rs=[^"'\\\s<>]+\/m=base$/;
const COLD_DESKTOP_JSBIN_RE =
  /^(https:\/\/www\.youtube\.com\/s\/desktop\/[A-Za-z0-9_-]+\/jsbin\/)(?:scheduler|webcomponents-sd|www-i18n)/;

function isColdNonMediaFeedRoute(pathname) {
  const p = isStr(pathname) ? pathname : '';
  if (isMediaPath(p)) return false;
  return p === '/' || p === '' || p === '/feed/subscriptions' || p === '/results' || isChannelPath(p);
}

function pickBestColdThumbUrl(list, wantW) {
  if (!Array.isArray(list) || list.length === 0) return null;
  let fallback = null;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const url = item?.url;
    if (typeof url !== 'string' || !url.startsWith('https://i.ytimg.com/')) continue;
    fallback = url;
    if ((Number(item.width) || 0) >= wantW) {
      return url;
    }
  }
  return fallback;
}

function extractThumbListFromItem(item) {
  if (!item || typeof item !== 'object') return null;
  const vr = item.videoRenderer || item.gridVideoRenderer || item.richItemRenderer?.content?.videoRenderer;
  if (Array.isArray(vr?.thumbnail?.thumbnails)) {
    return vr.thumbnail.thumbnails;
  }
  const lvm = item.lockupViewModel || item.richItemRenderer?.content?.lockupViewModel;
  const sources = lvm?.contentImage?.thumbnailViewModel?.image?.sources;
  if (Array.isArray(sources)) {
    return sources;
  }
  return null;
}

function collectHeroThumbLists(initialData, maxCount) {
  const out = [];
  if (!initialData || typeof initialData !== 'object' || maxCount <= 0) return out;

  const pushFromItem = (item) => {
    if (out.length >= maxCount) return;
    const list = extractThumbListFromItem(item);
    if (list) out.push(list);
  };

  const pushFromSectionList = (slContents) => {
    if (!Array.isArray(slContents)) return;
    for (let i = 0; i < slContents.length && out.length < maxCount; i++) {
      const items = slContents[i]?.itemSectionRenderer?.contents;
      if (!Array.isArray(items)) continue;
      for (let j = 0; j < items.length && out.length < maxCount; j++) pushFromItem(items[j]);
    }
  };

  const tabs =
    initialData.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    initialData.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(tabs)) {
    let targetContent = null;
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i]?.tabRenderer;
      const c = tab?.content;
      if (!c || typeof c !== 'object') continue;
      if (tab.selected === true) {
        targetContent = c;
        break;
      }
      if (!targetContent && (c.richGridRenderer || c.sectionListRenderer)) {
        targetContent = c;
      }
    }
    const gridContents = targetContent?.richGridRenderer?.contents;
    if (Array.isArray(gridContents)) {
      for (let i = 0; i < gridContents.length && out.length < maxCount; i++) {
        const entry = gridContents[i];
        const rowContents = entry?.richGridRow?.contents;
        if (Array.isArray(rowContents)) {
          for (let j = 0; j < rowContents.length && out.length < maxCount; j++) {
            pushFromItem(rowContents[j]);
          }
        } else {
          pushFromItem(entry);
        }
      }
    }
    pushFromSectionList(targetContent?.sectionListRenderer?.contents);
    return out;
  }

  pushFromSectionList(initialData.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents);
  return out;
}

export function createHeadNodeObserver(win, doc, onNode, { stopOnDcl = false } = {}) {
  let headObserver = null;
  let rootObserver = null;
  let stopped = false;

  const disconnectObs = (obs) => {
    try { obs?.disconnect?.(); } catch {}
  };

  function stop() {
    stopped = true;
    disconnectObs(rootObserver);
    rootObserver = null;
    disconnectObs(headObserver);
    headObserver = null;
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
      for (let i = 0; i < children.length; i++) onNode(children[i]);
      if (doc.readyState && doc.readyState !== 'loading') {
        stop();
        return;
      }
      if (!headObserver && isFn(win.MutationObserver)) {
        headObserver = new win.MutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const added = mutations[i].addedNodes || [];
            for (let j = 0; j < added.length; j++) onNode(added[j]);
          }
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
  let stopped = false;
  let extraNodeCb = null;

  const obs = createHeadNodeObserver(win, doc, (node) => {
    if (stopped || !config.enabled) return;
    if (config.cdnPreconnect && win.navigator?.connection?.saveData !== true) inspectHeadNode(node);
    if (isFn(extraNodeCb)) extraNodeCb(node);
  });

  function stopHeadPreloads() {
    stopped = true;
    obs.stop();
  }

  function injectPreloadLink(href, asType, priority, nonce) {
    if (!config.enabled || !config.cdnPreconnect || !href || preloadedUrls.has(href)) return false;
    if (win.navigator?.connection?.saveData === true) return false;
    const head = doc?.head || doc?.documentElement;
    if (!head || typeof doc.createElement !== 'function') return false;
    preloadedUrls.add(href);
    const link = doc.createElement('link');
    link.rel = 'preload';
    link.as = asType;
    link.href = href;
    if (priority) {
      link.fetchPriority = priority;
      link.setAttribute?.('fetchpriority', priority);
    }
    if (nonce) {
      link.nonce = nonce;
      link.setAttribute?.('nonce', nonce);
    }
    head.appendChild(link);
    return true;
  }

  function headHasUrlSubstring(needle) {
    const children = doc?.head?.children || doc?.head?.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el) continue;
      const u = el.getAttribute?.('href') || el.getAttribute?.('src') || el.href || el.src || '';
      if (typeof u === 'string' && u.includes(needle)) return true;
    }
    return false;
  }

  function inspectHeadNode(node) {
    if (stopped || !config.enabled || !config.cdnPreconnect) return;
    if (!node || !node.tagName) return;
    const tag = node.tagName;
    if (tag === 'LINK') {
      if (String(node.rel || '').toLowerCase() !== 'preload') return;
      if (String(node.as || '').toLowerCase() !== 'script') return;
      const href = node.getAttribute?.('href') || node.href || '';
      if (typeof href !== 'string' || !COLD_MBASE_PRELOAD_RE.test(href)) return;
      const nonce = node.nonce || node.getAttribute?.('nonce') || '';
      const lateUrl = href
        .replace('/d=1/br=1/', '/d=1/exm=base/ed=1/br=1/')
        .replace(/\/m=base$/, '/m=late,app');
      if (preloadedUrls.has(lateUrl)) return;
      queueMicrotask(() => {
        if (stopped || !config.enabled || !config.cdnPreconnect) return;
        if (headHasUrlSubstring('/m=late')) return;
        injectPreloadLink(lateUrl, 'script', 'low', nonce);
      });
      return;
    }

    if (tag === 'SCRIPT' && win.location?.pathname === '/watch') {
      const src = node.getAttribute?.('src') || node.src || '';
      if (typeof src !== 'string') return;
      const m = src.match(COLD_DESKTOP_JSBIN_RE);
      if (!m) return;
      const prefix = m[1];
      const nonce = node.nonce || node.getAttribute?.('nonce') || '';
      const spfUrl = `${prefix}spf.vflset/spf.js`;
      const netUrl = `${prefix}network.vflset/network.js`;
      if (preloadedUrls.has(spfUrl) && preloadedUrls.has(netUrl)) return;
      queueMicrotask(() => {
        if (stopped || !config.enabled || !config.cdnPreconnect) return;
        if (!headHasUrlSubstring('spf.vflset/spf.js')) {
          injectPreloadLink(spfUrl, 'script', 'low', nonce);
        }
        if (!headHasUrlSubstring('network.vflset/network.js')) {
          injectPreloadLink(netUrl, 'script', 'low', nonce);
        }
      });
    }
  }

  function initHeadPreloads(onExtraNode = null) {
    if (!config.enabled || (!config.cdnPreconnect && !onExtraNode)) return;
    if (!onExtraNode && win.navigator?.connection?.saveData === true) return;
    extraNodeCb = onExtraNode;
    obs.init();
  }

  function preloadHeroThumbnails(initialData) {
    if (!config.enabled || !config.cdnPreconnect) return 0;
    if (win.navigator?.connection?.saveData === true) return 0;
    const p = win.location?.pathname || '';
    if (!isColdNonMediaFeedRoute(p)) return 0;

    const isSearch = p === '/results';
    const maxCount = isSearch ? 2 : 4;
    const wantW = Math.round((isSearch ? 500 : 380) * Math.max(1, Number(win.devicePixelRatio) || 1));
    const lists = collectHeroThumbLists(initialData, maxCount);
    let count = 0;
    for (let i = 0; i < lists.length; i++) {
      const url = pickBestColdThumbUrl(lists[i], wantW);
      if (url && injectPreloadLink(url, 'image', 'high', '')) {
        count += 1;
      }
    }
    return count;
  }

  return {
    initHead: initHeadPreloads,
    inspectNode: inspectHeadNode,
    stop: stopHeadPreloads,
    preloadThumbs: preloadHeroThumbnails,
  };
}
