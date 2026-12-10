import { isChannelPath, isFn, isMediaPath, isObj, isStr, whenDocRootReady } from '../dom-helpers.js';

const plaIsYtimg = (u) => u.startsWith('https://i.ytimg.com/');
const plaIsAvatar = (u) => u.startsWith('https://yt3.ggpht.com/') || u.startsWith('https://yt3.googleusercontent.com/');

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

function isColdNonMediaFeedRoute(pathname) {
  const p = isStr(pathname) ? pathname : '';
  if (isMediaPath(p)) return false;
  return p === '/' || p === '' || p === '/feed/subscriptions' || p === '/results' || isChannelPath(p);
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

function extractThumbListFromItem(item) {
  if (!isObj(item)) return null;
  const vr =
    item.videoRenderer ||
    item.compactVideoRenderer ||
    item.compactPlaylistRenderer ||
    item.gridVideoRenderer ||
    item.richItemRenderer?.content?.videoRenderer;
  if (Array.isArray(vr?.thumbnail?.thumbnails)) return vr.thumbnail.thumbnails;
  const lvm = item.lockupViewModel || item.richItemRenderer?.content?.lockupViewModel;
  const sources = lvm?.contentImage?.thumbnailViewModel?.image?.sources;
  return Array.isArray(sources) ? sources : null;
}

function collectWatchHeroImages(wnData, maxSidebarThumbs) {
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
      const list = extractThumbListFromItem(entry);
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
        const shelfItems = shelfContent?.expandedShelfContentsRenderer?.items || shelfContent?.gridRenderer?.items;
        if (Array.isArray(shelfItems)) {
          for (let k = 0; k < shelfItems.length && out.length < maxCount; k++) pushFromItem(shelfItems[k]);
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
      if (tab.selected === true) { targetContent = c; break; }
      if (!targetContent && (c.richGridRenderer || c.sectionListRenderer)) targetContent = c;
    }
    const gridContents = targetContent?.richGridRenderer?.contents;
    if (Array.isArray(gridContents)) {
      for (let i = 0; i < gridContents.length && out.length < maxCount; i++) {
        const entry = gridContents[i];
        const rowContents = entry?.richGridRow?.contents;
        if (Array.isArray(rowContents)) {
          for (let j = 0; j < rowContents.length && out.length < maxCount; j++) pushFromItem(rowContents[j]);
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

  const disconnectObs = (obs) => { try { obs?.disconnect?.(); } catch {} };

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
      if (stopped || doc.body || (doc.readyState && doc.readyState !== 'loading')) {
        stop();
        return;
      }
      if (!headObserver && isFn(win.MutationObserver)) {
        headObserver = new win.MutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const added = mutations[i].addedNodes || [];
            for (let j = 0; j < added.length; j++) onNode(added[j]);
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
  const spaPreloadLinks = [];
  const preloadedSpaFeeds = new WeakSet();
  let stopped = false;
  let extraNodeCb = null;

  const canPreload = () =>
    Boolean(config.enabled && config.cdnPreconnect && win.navigator?.connection?.saveData !== true);

  let obs = null;

  function stopHeadPreloads() {
    stopped = true;
    if (obs) obs.stop();
  }

  function clearSpaPreloads() {
    for (let i = 0; i < spaPreloadLinks.length; i++) {
      const el = spaPreloadLinks[i];
      if (el?.href) preloadedUrls.delete(el.href);
      try { el?.remove?.(); } catch {}
    }
    spaPreloadLinks.length = 0;
  }

  function injectPreloadLink(href, trackSpa = false, highPriority = true) {
    if (!canPreload() || !href || preloadedUrls.has(href)) return false;
    const head = doc?.head || doc?.documentElement;
    if (!head || !isFn(doc.createElement)) return false;
    preloadedUrls.add(href);
    const link = plaAppendPreloadLink(doc, head, 'image', href, highPriority);
    if (trackSpa) spaPreloadLinks.push(link);
    return true;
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

  function preloadThumbsFromData(feedData, isSearch, trackSpa) {
    const maxCount = isSearch ? 2 : 4;
    const wantW = Math.round((isSearch ? 500 : 380) * Math.max(1, Number(win.devicePixelRatio) || 1));
    const lists = collectHeroThumbLists(feedData, maxCount);
    let count = 0;
    for (let i = 0; i < lists.length; i++) {
      const url = plaPickBestUrl(lists[i], wantW, plaIsYtimg);
      if (url && injectPreloadLink(url, trackSpa)) count += 1;
    }
    return count;
  }

  function preloadHeroThumbnails(initialData) {
    if (!canPreload()) return 0;
    const p = win.location?.pathname || '';
    return isColdNonMediaFeedRoute(p) ? preloadThumbsFromData(initialData, p === '/results', false) : 0;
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
    return preloadThumbsFromData(feedData, isSearch, true);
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
      if (avatarUrl && injectPreloadLink(avatarUrl, trackSpa, false)) count += 1;
    }
    const wantW = Math.round(168 * dpr);
    for (let i = 0; i < thumbLists.length; i++) {
      const url = plaPickBestUrl(thumbLists[i], wantW, plaIsYtimg);
      if (url && injectPreloadLink(url, trackSpa, false)) count += 1;
    }
    return count;
  }

  function preloadWatchPoster(playerResp) {
    if (!canPreload() || !isObj(playerResp)) return false;
    try {
      const video = doc?.querySelector?.('video');
      if (video && !video.paused && (video.readyState >= 2 || (Number(video.currentTime) || 0) > 0)) {
        return false;
      }
    } catch {}
    const thumbs = playerResp.videoDetails?.thumbnail?.thumbnails;
    if (!Array.isArray(thumbs) || thumbs.length === 0) return false;
    const dpr = Math.max(1, Number(win.devicePixelRatio) || 1);
    const viewportW = Number(win.innerWidth) || 0;
    const wantW = Math.min(1280, Math.round((viewportW > 0 ? Math.min(960, viewportW) : 640) * dpr));
    const url = plaPickBestUrl(thumbs, wantW, plaIsYtimg);
    if (!url) return false;
    return injectPreloadLink(url, false, true);
  }

  return {
    initHead: initHeadPreloads,
    stop: stopHeadPreloads,
    preloadThumbs: preloadHeroThumbnails,
    preloadSpaThumbs: preloadSpaFeedThumbnails,
    preloadWatch: preloadWatchHeroImages,
    preloadWatchPoster,
    clearSpaPreloads,
  };
}
