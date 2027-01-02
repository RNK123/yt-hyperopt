import { isChannelPath, isFn, isMediaPath, isObj, isShortsPath, onSharedEvent } from '../dom-helpers.js';

export const COLD_PAGES_INITIAL_ITEMS = 6;
const COLD_PAGES_INITIAL_SECTIONS = 3;
const COLD_PAGES_INITIAL_PLAYLIST_ITEMS = 8;

const COLD_PAGES_NON_APP_PREFIXES = ['/embed', '/redirect', '/signin', '/logout'];
const SHORTS_OVERLAY_HERO_TAGS = [
  'yt-reel-player-overlay-view-model',
  'reel-action-bar-view-model',
  'yt-reel-metapanel-view-model',
  'yt-shorts-video-title-view-model',
  'shorts-video-title-view-model',
  'ytd-shorts-player-controls',
  'desktop-shorts-player-controls',
  'ytd-reel-player-overlay-renderer',
  'ytd-reel-player-overlay-renderer-cow',
  'reel-player-header-renderer',
  'ytd-reel-player-header-renderer',
  'yt-shorts-suggested-action-view-model',
];
const SHORTS_SPA_DEFER_SAFETY_MS = 1200;

export function cpIsAppRoutePath(pathname) {
  if (!pathname || typeof pathname !== 'string') return false;
  for (let i = 0; i < COLD_PAGES_NON_APP_PREFIXES.length; i++) {
    if (pathname.startsWith(COLD_PAGES_NON_APP_PREFIXES[i])) return false;
  }
  return true;
}

export function cpIsColdNonMediaPath(pathname) {
  return cpIsAppRoutePath(pathname) && !isMediaPath(pathname);
}

function cpIsSearchPath(pathname) {
  return pathname === '/results' || pathname.startsWith('/results/');
}

function cpIsPlaylistPath(pathname) {
  return pathname === '/playlist' || pathname.startsWith('/playlist/');
}

export const cpIsShortsPath = isShortsPath;

export function cpGetHeroMetaForKind(kind) {
  switch (kind) {
    case 'playlist':
      return {
        itemSelector: 'ytd-playlist-video-renderer',
        imgSelector: 'ytd-playlist-video-renderer a#thumbnail img, ytd-playlist-video-renderer yt-img-shadow img, ytd-playlist-video-renderer img',
        minItems: 6,
      };
    case 'itemSection':
      return {
        itemSelector: 'ytd-video-renderer, ytd-channel-renderer, ytd-playlist-renderer, yt-lockup-view-model, ytd-grid-video-renderer',
        imgSelector: 'ytd-video-renderer a#thumbnail img, yt-lockup-view-model img, ytd-channel-renderer img, ytd-playlist-renderer img, ytd-video-renderer img',
        minItems: COLD_PAGES_INITIAL_ITEMS,
      };
    case 'sectionList':
      return {
        itemSelector: 'ytd-item-section-renderer, ytd-shelf-renderer',
        imgSelector: 'ytd-video-renderer img, ytd-grid-video-renderer img, ytd-rich-item-renderer img, yt-lockup-view-model img, ytd-shelf-renderer img',
        minItems: COLD_PAGES_INITIAL_SECTIONS,
      };
    default:
      return {
        itemSelector: 'ytd-rich-item-renderer',
        imgSelector: 'ytd-rich-item-renderer a#thumbnail img, ytd-rich-item-renderer yt-thumbnail-view-model img, ytd-rich-item-renderer img.ytCoreImageHost, ytd-rich-item-renderer img',
        minItems: COLD_PAGES_INITIAL_ITEMS,
      };
  }
}

export function cpSplitGenericContents(contents, initialKeep) {
  const head = [];
  const tail = [];
  const contTail = [];
  for (let i = 0; i < contents.length; i++) {
    const it = contents[i];
    if (it?.continuationItemRenderer !== undefined) {
      contTail.push(it);
      continue;
    }
    if (head.length < initialKeep) head.push(it);
    else tail.push(it);
  }
  if (contTail.length > 0) tail.push(...contTail);
  return { head, tail };
}

let cpSetsCache = null;
function cpGetSets() {
  if (!cpSetsCache) {
    cpSetsCache = {
      searchPromoteSlots: new Set(['contents', 'primaryContents', 'data.contents', 'header']),
      searchDeferSlots: new Set(['secondaryContents', 'data.alerts', 'data.microformat', 'alerts', 'microformat', 'data.survey']),
      searchDeferCids: new Set(['secondary-contents']),
      shortsPromoteSlots: new Set([
        'player', 'reelPlayerOverlay', 'playerOverlay', 'overlay', 'video', 'shortsPlayer',
        'navigationOverlay', 'playerContainer', 'metapanel', 'actions', 'actionBar',
        'header', 'controls', 'videoTitle', 'suggestedAction',
      ]),
      shortsPromoteCids: new Set([
        'player-container', 'overlay', 'shorts-player', 'metapanel', 'actions',
        'action-bar', 'header', 'controls', 'video-title',
      ]),
      shortsDeferSlots: new Set(['engagementPanels', 'anchoredPanel', 'cinematicContainer']),
      shortsSpaDeferSlots: new Set(['cinematicContainer']),
      channelHeaderPromoteSlots: new Set(['header', 'banner', 'avatar', 'channelHeader', 'tabs', 'content']),
    };
  }
  return cpSetsCache;
}

/**
 * Registers cold-load Polymer patches for ALL non-Home YouTube pages:
 * - Search (/results): ytd-search, ytd-two-column-search-results-renderer, ytd-video-renderer, ytd-channel-renderer, ytd-playlist-renderer
 * - Channels (/@*, /channel/*, /c/*, /user/*): ytd-shelf-renderer, ytd-grid-video-renderer, ytd-c4-tabbed-header-renderer, yt-page-header-renderer
 * - Playlists (/playlist): ytd-playlist-video-list-renderer, ytd-playlist-video-renderer
 * - Section lists across Search/Channels/History/Library/You/Trending: ytd-section-list-renderer, ytd-item-section-renderer
 * - Shorts (/shorts/*): ytd-shorts, ytd-reel-video-renderer, ytd-reel-video-renderer-cow
 */
export function registerColdPagePatches(ctx, deps) {
  const { win, doc, config } = ctx || {};
  const {
    patchWatchComponent,
    wrapMethod,
    isColdHeroStampActive,
    isColdChromeDeferActive,
    runWithColdHeroBoost,
    deferColdChromeSlot,
    primeColdChromeSlot,
    promoteHeroSlot,
    primeHeroContainerInstance,
    applyHeroCardProto,
    primeHeroCardInstance,
    tryConsumePreSlicedOrLiveSlice,
    poEnsureWritableSlot,
    poPatchPolymerTarget,
  } = deps;

  const initPath = win?.location?.pathname || '';
  const isSearchBoot = cpIsSearchPath(initPath);
  const isPlaylistBoot = cpIsPlaylistPath(initPath);
  const isChannelBoot = isChannelPath(initPath);
  const isShortsBoot = cpIsShortsPath(initPath);
  const isNonMediaBoot = cpIsColdNonMediaPath(initPath);
  const isFeedListBoot = isNonMediaBoot && initPath !== '/';

  function applySearchProto(target) {
    wrapMethod(target, 'dataChanged', (orig) => function hyperColdSearchDataChanged() {
      return runWithColdHeroBoost(() => orig.apply(this, arguments));
    });
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdSearchStamper(prop, cid, rec) {
      const s = cpGetSets();
      if (isColdChromeDeferActive() && (s.searchDeferSlots.has(prop) || s.searchDeferCids.has(cid))) {
        return deferColdChromeSlot(this, prop, cid, rec, origApply);
      }
      if (isColdHeroStampActive() && s.searchPromoteSlots.has(prop)) {
        promoteHeroSlot(this, prop);
      }
      return runWithColdHeroBoost(() => origApply.apply(this, arguments));
    });
  }

  function primeSearchInstance(ctrl) {
    if (!ctrl || !config?.enabled || !isObj(ctrl.stampDom)) return;
    const s = cpGetSets();
    if (isColdChromeDeferActive()) {
      for (const prop of s.searchDeferSlots) {
        if (isObj(ctrl.stampDom[prop])) primeColdChromeSlot(ctrl, prop);
      }
    }
    primeHeroContainerInstance(ctrl);
  }

  function applySliceableListProto(kind, initialKeep, liveSliceThreshold) {
    return function applyListProto(target) {
      wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdListStamper(prop, cid) {
        if (isColdHeroStampActive() && (prop === 'contents' || prop === 'data.contents' || cid === 'contents')) {
          promoteHeroSlot(this, prop);
        }
        return runWithColdHeroBoost(() => origApply.apply(this, arguments));
      });
      wrapMethod(target, 'dataChanged', (orig) => function hyperColdListDataChanged() {
        return tryConsumePreSlicedOrLiveSlice(
          this,
          kind,
          initialKeep,
          liveSliceThreshold,
          orig,
          arguments
        );
      });
    };
  }

  function applyChannelHeaderProto(target) {
    wrapMethod(target, 'dataChanged', (orig) => function hyperColdChannelHeaderData() {
      return runWithColdHeroBoost(() => orig.apply(this, arguments));
    });
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdChannelHeaderStamper(prop) {
      if (isColdHeroStampActive() && cpGetSets().channelHeaderPromoteSlots.has(prop)) {
        promoteHeroSlot(this, prop);
      }
      return runWithColdHeroBoost(() => origApply.apply(this, arguments));
    });
  }

  function primeChannelHeaderInstance(ctrl) {
    if (!ctrl || !isColdHeroStampActive() || !isObj(ctrl.stampDom)) return;
    for (const prop of cpGetSets().channelHeaderPromoteSlots) {
      if (isObj(ctrl.stampDom[prop])) promoteHeroSlot(ctrl, prop);
    }
  }

  let spaShortsDeferActive = false;
  let spaShortsSafetyTimer = null;
  let spaShortsFlushRaf = null;
  let spaShortsDeferred = [];

  const flushSpaShortsDeferred = (reStamp = true) => {
    spaShortsDeferActive = false;
    if (spaShortsSafetyTimer !== null) {
      try { (ctx?.natives?.clearTimeout || clearTimeout)(spaShortsSafetyTimer); } catch {}
      spaShortsSafetyTimer = null;
    }
    if (spaShortsFlushRaf !== null) {
      try { (ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame)?.(spaShortsFlushRaf); } catch {}
      spaShortsFlushRaf = null;
    }
    if (spaShortsDeferred.length === 0) return;
    const entries = spaShortsDeferred;
    spaShortsDeferred = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (reStamp && isFn(e.origApply)) {
        const host = e.ctrl?.hostElement || e.ctrl;
        if (!host || host.isConnected !== false) {
          try { e.origApply.call(e.ctrl, e.prop, e.cid, e.rec); } catch {}
        }
      }
    }
  };

  const scheduleSpaShortsFlush = () => {
    if (!spaShortsDeferActive && spaShortsDeferred.length === 0) return;
    if (spaShortsDeferred.length === 0) {
      flushSpaShortsDeferred(false);
      return;
    }
    const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
    if (isFn(raf)) {
      if (spaShortsFlushRaf !== null) return;
      spaShortsFlushRaf = raf(() => {
        spaShortsFlushRaf = null;
        flushSpaShortsDeferred(true);
      });
    } else {
      flushSpaShortsDeferred(true);
    }
  };

  const armSpaShortsDefer = () => {
    if (!config?.enabled || !config.instantWatchPaint) return;
    flushSpaShortsDeferred(true);
    spaShortsDeferActive = true;
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    if (isFn(st)) {
      spaShortsSafetyTimer = st(() => {
        spaShortsSafetyTimer = null;
        flushSpaShortsDeferred(true);
      }, SHORTS_SPA_DEFER_SAFETY_MS);
    }
  };

  const deferSpaShortsSlot = (ctrl, prop, cid, rec, origApply) => {
    const keyCid = cid || '';
    for (let i = 0; i < spaShortsDeferred.length; i++) {
      const e = spaShortsDeferred[i];
      if (e.ctrl === ctrl && e.prop === prop && (e.cid || '') === keyCid) {
        e.rec = rec;
        e.origApply = origApply;
        return undefined;
      }
    }
    spaShortsDeferred.push({ ctrl, prop, cid, rec, origApply });
    return undefined;
  };

  if (win) {
    onSharedEvent(win, 'yt-navigate-start', (ev) => {
      const destUrl = typeof ev?.detail?.url === 'string' ? ev.detail.url : '';
      let destPath = '';
      if (destUrl) {
        try {
          destPath = new URL(destUrl, win.location?.origin || 'https://www.youtube.com').pathname;
        } catch {
          destPath = destUrl.split(/[?#]/, 1)[0];
        }
      }
      const isShortsDest = cpIsShortsPath(destPath);
      if (isShortsDest) armSpaShortsDefer();
      else flushSpaShortsDeferred(false);
    }, { passive: true });
    onSharedEvent(win, 'yt-navigate-finish', () => {
      if (cpIsShortsPath(win.location?.pathname || '')) {
        scheduleSpaShortsFlush();
      } else {
        flushSpaShortsDeferred(false);
      }
    }, { passive: true });
  }

  if (doc && isFn(doc.addEventListener)) {
    const spaFlushHandler = (ev) => {
      if (!Array.isArray(spaShortsDeferred) || spaShortsDeferred.length === 0) return;
      const t = ev?.target?.nodeType === 3 ? ev.target.parentElement : ev?.target;
      if (!t || !isFn(t.closest)) return;
      if (t.closest('#comments-button, #anchored-panel, ytd-engagement-panel-section-list-renderer, [aria-label*="comment" i]')) {
        flushSpaShortsDeferred(true);
      }
    };
    const offPtrDown = onSharedEvent(doc, 'pointerdown', spaFlushHandler, { passive: true });
    const offClick = onSharedEvent(doc, 'click', spaFlushHandler, { passive: true });
    const disposeColdPages = () => {
      offPtrDown?.();
      offClick?.();
      flushSpaShortsDeferred(false);
    };
    if (ctx) ctx.__ythoColdPagesDispose = disposeColdPages;
    if (win) onSharedEvent(win, 'pagehide', disposeColdPages, { passive: true });
  }

  const runShortsUiBoost = (fn) => {
    if (config?.enabled && (config.instantWatchPaint || config.warpHydrationBoost)) {
      if (isFn(ctx?.runWithWatchUiUpdate)) return ctx.runWithWatchUiUpdate(fn);
      if (isFn(ctx?.runWithWatchPageDataUpdate)) return ctx.runWithWatchPageDataUpdate(fn);
    }
    return fn();
  };

  function applyShortsColdProto(target) {
    for (const m of ['dataChanged', 'pageDataChanged', 'onReelDataChanged_']) {
      wrapMethod(target, m, (orig) => function hyperColdShortsData() {
        return runShortsUiBoost(() => orig.apply(this, arguments));
      });
    }
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdShortsStamper(prop, cid, rec) {
      const s = cpGetSets();
      if (s.shortsDeferSlots.has(prop)) {
        if (isColdChromeDeferActive()) return deferColdChromeSlot(this, prop, cid, rec, origApply);
        if (spaShortsDeferActive && config?.enabled && config.instantWatchPaint && s.shortsSpaDeferSlots.has(prop)) {
          return deferSpaShortsSlot(this, prop, cid, rec, origApply);
        }
      }
      if (config?.enabled && config.instantWatchPaint && (s.shortsPromoteSlots.has(prop) || s.shortsPromoteCids.has(cid))) {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { slot.initialRenderPriority = 4; slot.renderPriority = 4; }
        const res = runShortsUiBoost(() => origApply.apply(this, arguments));
        ctx?.onWatchHeroUiPainted?.();
        scheduleSpaShortsFlush();
        return res;
      }
      return runShortsUiBoost(() => origApply.apply(this, arguments));
    });
  }

  function primeShortsColdInstance(ctrl) {
    if (!ctrl || !config?.enabled || !config.instantWatchPaint || !isObj(ctrl.stampDom)) return;
    const s = cpGetSets();
    for (const prop of s.shortsPromoteSlots) {
      if (isObj(ctrl.stampDom[prop])) {
        const slot = poEnsureWritableSlot(ctrl, prop);
        if (slot) { slot.initialRenderPriority = 4; slot.renderPriority = 4; }
      }
    }
    if (isColdChromeDeferActive()) {
      for (const prop of s.shortsDeferSlots) {
        if (isObj(ctrl.stampDom[prop])) primeColdChromeSlot(ctrl, prop);
      }
    }
  }

  function applyShortsOverlayHeroProto(target) {
    for (const m of ['dataChanged', 'pageDataChanged', 'onReelDataChanged_']) {
      wrapMethod(target, m, (orig) => function hyperShortsOverlayData() {
        return runShortsUiBoost(() => orig.apply(this, arguments));
      });
    }
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperShortsOverlayStamper(prop, cid, rec) {
      const s = cpGetSets();
      if (s.shortsDeferSlots.has(prop)) {
        if (isColdChromeDeferActive()) return deferColdChromeSlot(this, prop, cid, rec, origApply);
        if (spaShortsDeferActive && config?.enabled && config.instantWatchPaint && s.shortsSpaDeferSlots.has(prop)) {
          return deferSpaShortsSlot(this, prop, cid, rec, origApply);
        }
      }
      if (config?.enabled && config.instantWatchPaint) {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { slot.initialRenderPriority = 4; slot.renderPriority = 4; }
        const res = runShortsUiBoost(() => origApply.apply(this, arguments));
        ctx?.onWatchHeroUiPainted?.();
        scheduleSpaShortsFlush();
        return res;
      }
      return runShortsUiBoost(() => origApply.apply(this, arguments));
    });
  }

  function primeShortsOverlayHeroInstance(ctrl) {
    if (!ctrl || !config?.enabled || !config.instantWatchPaint || !isObj(ctrl.stampDom)) return;
    const s = cpGetSets();
    for (const prop in ctrl.stampDom) {
      if (s.shortsDeferSlots.has(prop)) continue;
      if (isObj(ctrl.stampDom[prop])) {
        const slot = poEnsureWritableSlot(ctrl, prop);
        if (slot) { slot.initialRenderPriority = 4; slot.renderPriority = 4; }
      }
    }
  }

  // Search pages (/results)
  const deferSearch = !isSearchBoot;
  patchWatchComponent('ytd-search', applySearchProto, primeSearchInstance, deferSearch);
  patchWatchComponent('ytd-two-column-search-results-renderer', applySearchProto, primeSearchInstance, deferSearch);

  // Section lists across Search, Channels, Playlists, History, Library, You, Subscriptions list, Trending
  const deferSectionList = !isSearchBoot && !isChannelBoot && !isPlaylistBoot && !isFeedListBoot;
  patchWatchComponent(
    'ytd-section-list-renderer',
    applySliceableListProto('sectionList', COLD_PAGES_INITIAL_SECTIONS, 5),
    primeHeroContainerInstance,
    deferSectionList
  );

  // Playlist video list (/playlist)
  const deferPlaylist = !isPlaylistBoot;
  patchWatchComponent(
    'ytd-playlist-video-list-renderer',
    applySliceableListProto('playlist', COLD_PAGES_INITIAL_PLAYLIST_ITEMS, 10),
    primeHeroContainerInstance,
    deferPlaylist
  );
  patchWatchComponent('ytd-playlist-video-renderer', applyHeroCardProto, primeHeroCardInstance, deferPlaylist);

  // Search / Feed / Channel card & shelf renderers
  const deferSearchFeedCards = !isSearchBoot && !isFeedListBoot && !isChannelBoot;
  patchWatchComponent('ytd-video-renderer', applyHeroCardProto, primeHeroCardInstance, deferSearchFeedCards);
  patchWatchComponent('ytd-channel-renderer', applyHeroCardProto, primeHeroCardInstance, deferSearchFeedCards);
  patchWatchComponent('ytd-playlist-renderer', applyHeroCardProto, primeHeroCardInstance, deferSearchFeedCards);
  patchWatchComponent('ytd-grid-video-renderer', applyHeroCardProto, primeHeroCardInstance, !isChannelBoot && !isFeedListBoot);
  patchWatchComponent('ytd-shelf-renderer', applyHeroCardProto, primeHeroContainerInstance, !isChannelBoot && !isFeedListBoot);

  // Channel headers (/@*, /channel/*, /c/*, /user/*)
  const deferChannelHeader = !isChannelBoot;
  patchWatchComponent('ytd-c4-tabbed-header-renderer', applyChannelHeaderProto, primeChannelHeaderInstance, deferChannelHeader);
  patchWatchComponent('yt-page-header-renderer', applyChannelHeaderProto, primeChannelHeaderInstance, deferChannelHeader);

  // Shorts cold & SPA hero boost (/shorts/*)
  const deferShorts = !isShortsBoot;
  patchWatchComponent('ytd-shorts', applyShortsColdProto, primeShortsColdInstance, deferShorts);
  patchWatchComponent('ytd-reel-video-renderer', applyShortsColdProto, primeShortsColdInstance, deferShorts);
  patchWatchComponent('ytd-reel-video-renderer-cow', applyShortsColdProto, primeShortsColdInstance, deferShorts);
  for (let i = 0; i < SHORTS_OVERLAY_HERO_TAGS.length; i++) {
    patchWatchComponent(SHORTS_OVERLAY_HERO_TAGS[i], applyShortsOverlayHeroProto, primeShortsOverlayHeroInstance, deferShorts);
  }

  // Return item-section cold applier so watch-ui.js can combine it cleanly with watch-comments without marker collision
  const applyColdItemSectionProto = applySliceableListProto('itemSection', COLD_PAGES_INITIAL_ITEMS, 10);
  if (isSearchBoot || isFeedListBoot || isChannelBoot) {
    const syncMap = ctx.__ythoColdThumbSyncPatches || (ctx.__ythoColdThumbSyncPatches = new Map());
    if (!syncMap.has('ytd-item-section-renderer')) {
      syncMap.set('ytd-item-section-renderer', (ctor) => {
        poPatchPolymerTarget(ctor, applyColdItemSectionProto, '__ythoColdIsrPatched');
      });
    }
  }

  return {
    applyColdItemSectionProto,
    primeColdItemSectionInstance: primeHeroContainerInstance,
  };
}

export function cpCreateHeroGate(win, host, heroMeta, heroCapMs) {
  const startedAt = Date.now();
  const minItems = heroMeta.minItems;
  let cachedReady = false;
  let cachedImg = null;
  let cachedContents = null;
  let cachedHasMinItems = false;
  let runningItemCount = 0;

  const countNodeItems = (node, allowSubtree = true) => {
    if (!node || (node.nodeType !== undefined && node.nodeType !== 1)) return 0;
    if (isFn(node.matches) && node.matches(heroMeta.itemSelector)) return 1;
    if (allowSubtree && isFn(node.querySelectorAll)) return node.querySelectorAll(heroMeta.itemSelector).length;
    return 0;
  };

  const noteAddedNodes = (records) => {
    if (cachedHasMinItems || !Array.isArray(records) || records.length === 0) return cachedHasMinItems;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      const removed = rec?.removedNodes;
      if (removed) {
        for (let j = 0; j < removed.length; j++) {
          runningItemCount -= countNodeItems(removed[j], false);
        }
        if (runningItemCount < 0) runningItemCount = 0;
      }
      const added = rec?.addedNodes;
      if (added) {
        for (let j = 0; j < added.length; j++) {
          runningItemCount += countNodeItems(added[j], true);
        }
      }
    }
    if (runningItemCount >= minItems) {
      return hasMinHeroItems();
    }
    return false;
  };

  const hasMinHeroItems = () => {
    if (cachedHasMinItems) return true;
    if (minItems <= 1) {
      if (Boolean(host.querySelector(heroMeta.itemSelector))) {
        cachedHasMinItems = true;
        return true;
      }
      return false;
    }
    if (!cachedContents || cachedContents.isConnected === false) {
      cachedContents = host.querySelector('#contents') || null;
    }
    const kids = cachedContents?.children;
    if (kids && kids.length > 0 && isFn(kids[0]?.matches)) {
      let count = 0;
      for (let i = 0; i < kids.length; i++) {
        count += countNodeItems(kids[i]);
        if (count >= minItems) {
          runningItemCount = count;
          cachedHasMinItems = true;
          return true;
        }
      }
      runningItemCount = count;
      return false;
    }
    const total = host.querySelectorAll(heroMeta.itemSelector).length;
    runningItemCount = total;
    if (total >= minItems) {
      cachedHasMinItems = true;
      return true;
    }
    return false;
  };
  const isHeroReady = () => {
    if (cachedReady) return true;
    if ((Number(win?.scrollY) || 0) > 40) return true;
    if (Date.now() - startedAt >= heroCapMs) return true;
    try {
      if (!hasMinHeroItems()) { cachedImg = null; return false; }
      const img = (cachedImg && cachedImg.isConnected !== false) ? cachedImg : host.querySelector(heroMeta.imgSelector);
      cachedImg = img || null;
      if (img && img.complete && (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0)) {
        cachedReady = true;
        return true;
      }
      return false;
    } catch {
      return true;
    }
  };
  return {
    isHeroReady,
    hasMinHeroItems,
    noteAddedNodes,
    getCachedContents: () => {
      if (cachedContents && cachedContents.isConnected === false) {
        cachedContents = null;
        return null;
      }
      return cachedContents || null;
    },
    getCachedHeroImg: () => {
      if (cachedImg && cachedImg.isConnected === false) {
        cachedImg = null;
        return null;
      }
      return cachedImg;
    },
    getRemainingMs: () => heroCapMs - (Date.now() - startedAt),
  };
}
