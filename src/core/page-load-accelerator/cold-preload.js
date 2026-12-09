import { isChannelPath, isFn, isMediaPath, isObj, isStr, whenDocRootReady } from '../dom-helpers.js';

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
    if (!isStr(url) || !url.startsWith('https://i.ytimg.com/')) continue;
    fallback = url;
    if ((Number(item.width) || 0) >= wantW) {
      return url;
    }
  }
  return fallback;
}

function extractThumbListFromItem(item) {
  if (!isObj(item)) return null;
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
  if (!isObj(initialData) || maxCount <= 0) return out;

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
      for (let j = 0; j < items.length && out.length < maxCount; j++) {
        const entry = items[j];
        const shelfContent = entry?.shelfRenderer?.content;
        const shelfItems =
          shelfContent?.expandedShelfContentsRenderer?.items ||
          shelfContent?.gridRenderer?.items ||
          null;
        if (Array.isArray(shelfItems)) {
          for (let k = 0; k < shelfItems.length && out.length < maxCount; k++) {
            pushFromItem(shelfItems[k]);
          }
        } else {
          pushFromItem(entry);
        }
      }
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
      if (!isObj(c)) continue;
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
      let handled = false;
      for (let i = 0; i < children.length; i++) {
        if (onNode(children[i]) === true) handled = true;
      }
      if (stopped || handled || doc.body || (doc.readyState && doc.readyState !== 'loading')) {
        stop();
        return;
      }
      if (!headObserver && isFn(win.MutationObserver)) {
        headObserver = new win.MutationObserver((mutations) => {
          let batchHandled = false;
          for (let i = 0; i < mutations.length; i++) {
            const added = mutations[i].addedNodes || [];
            for (let j = 0; j < added.length; j++) {
              if (onNode(added[j]) === true) batchHandled = true;
            }
          }
          if (stopped || batchHandled || doc.body || (doc.readyState && doc.readyState !== 'loading')) {
            stop();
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
  const spaPreloadLinks = [];
  let stopped = false;
  let extraNodeCb = null;

  const obs = createHeadNodeObserver(win, doc, (node) => {
    if (stopped || !config.enabled) return;
    if (isFn(extraNodeCb)) extraNodeCb(node);
  });

  function stopHeadPreloads() {
    stopped = true;
    obs.stop();
  }

  function clearSpaPreloads() {
    for (let i = 0; i < spaPreloadLinks.length; i++) {
      const el = spaPreloadLinks[i];
      if (el?.href) preloadedUrls.delete(el.href);
      try { el?.remove?.(); } catch {}
    }
    spaPreloadLinks.length = 0;
  }

  function injectPreloadLink(href, trackSpa = false) {
    if (!config.enabled || !config.cdnPreconnect || !href || preloadedUrls.has(href)) return false;
    if (win.navigator?.connection?.saveData === true) return false;
    const head = doc?.head || doc?.documentElement;
    if (!head || !isFn(doc.createElement)) return false;
    preloadedUrls.add(href);
    const link = doc.createElement('link');
    link.rel = 'preload';
    link.as = 'image';
    link.href = href;
    link.fetchPriority = 'high';
    link.setAttribute?.('fetchpriority', 'high');
    head.appendChild(link);
    if (trackSpa) spaPreloadLinks.push(link);
    return true;
  }

  function initHeadPreloads(onExtraNode = null) {
    if (!config.enabled || !isFn(onExtraNode)) return;
    extraNodeCb = onExtraNode;
    obs.init();
  }

  function preloadThumbsFromData(feedData, isSearch, trackSpa) {
    const maxCount = isSearch ? 2 : 4;
    const wantW = Math.round((isSearch ? 500 : 380) * Math.max(1, Number(win.devicePixelRatio) || 1));
    const lists = collectHeroThumbLists(feedData, maxCount);
    let count = 0;
    for (let i = 0; i < lists.length; i++) {
      const url = pickBestColdThumbUrl(lists[i], wantW);
      if (url && injectPreloadLink(url, trackSpa)) {
        count += 1;
      }
    }
    return count;
  }

  function preloadHeroThumbnails(initialData) {
    if (!config.enabled || !config.cdnPreconnect) return 0;
    if (win.navigator?.connection?.saveData === true) return 0;
    const p = win.location?.pathname || '';
    if (!isColdNonMediaFeedRoute(p)) return 0;
    return preloadThumbsFromData(initialData, p === '/results', false);
  }

  function preloadSpaFeedThumbnails(feedData) {
    if (!config.enabled || !config.cdnPreconnect || !isObj(feedData)) return 0;
    if (win.navigator?.connection?.saveData === true) return 0;
    const c = feedData.contents;
    if (!isObj(c)) return 0;
    const isSearch = Boolean(c.twoColumnSearchResultsRenderer);
    if (!isSearch && !c.twoColumnBrowseResultsRenderer && !c.singleColumnBrowseResultsRenderer) {
      return 0;
    }
    clearSpaPreloads();
    return preloadThumbsFromData(feedData, isSearch, true);
  }

  return {
    initHead: initHeadPreloads,
    stop: stopHeadPreloads,
    preloadThumbs: preloadHeroThumbnails,
    preloadSpaThumbs: preloadSpaFeedThumbnails,
    clearSpaPreloads,
  };
}
