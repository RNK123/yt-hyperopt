import { isChannelPath, isFn, isMediaPath, isObj } from '../dom-helpers.js';

export const COLD_PAGES_INITIAL_ITEMS = 6;
export const COLD_PAGES_INITIAL_SECTIONS = 3;
export const COLD_PAGES_INITIAL_PLAYLIST_ITEMS = 8;

const COLD_PAGES_NON_APP_PREFIXES = ['/embed', '/redirect', '/signin', '/logout'];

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

export function cpIsSearchPath(pathname) {
  return pathname === '/results' || pathname.startsWith('/results/');
}

export function cpIsPlaylistPath(pathname) {
  return pathname === '/playlist' || pathname.startsWith('/playlist/');
}

export function cpIsShortsPath(pathname) {
  return pathname === '/shorts' || pathname.startsWith('/shorts/');
}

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
        'player', 'reelPlayerOverlay', 'overlay', 'video', 'shortsPlayer',
        'navigationOverlay', 'playerContainer', 'metapanel', 'actions',
      ]),
      shortsPromoteCids: new Set(['player-container', 'overlay', 'shorts-player', 'metapanel', 'actions']),
      shortsDeferSlots: new Set(['engagementPanels', 'anchoredPanel', 'cinematicContainer']),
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
  const { win, config } = ctx || {};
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
      if (isColdChromeDeferActive() && s.shortsDeferSlots.has(prop)) {
        return deferColdChromeSlot(this, prop, cid, rec, origApply);
      }
      if (config?.enabled && config.instantWatchPaint && (s.shortsPromoteSlots.has(prop) || s.shortsPromoteCids.has(cid))) {
        const slot = poEnsureWritableSlot(this, prop);
        if (slot) { slot.initialRenderPriority = 4; slot.renderPriority = 4; }
        const res = runShortsUiBoost(() => origApply.apply(this, arguments));
        ctx?.onWatchHeroUiPainted?.();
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

  // Shorts cold hero boost (/shorts/*)
  const deferShorts = !isShortsBoot;
  patchWatchComponent('ytd-shorts', applyShortsColdProto, primeShortsColdInstance, deferShorts);
  patchWatchComponent('ytd-reel-video-renderer', applyShortsColdProto, primeShortsColdInstance, deferShorts);
  patchWatchComponent('ytd-reel-video-renderer-cow', applyShortsColdProto, primeShortsColdInstance, deferShorts);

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
