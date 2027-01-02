import { clearTimer, extractCurrentVideoId, hasAnyKey, isFn, isShortsPath, isStr, onSharedEvent, runWhenDomReady, setBounded } from './dom-helpers.js';
import {
  TAT_VIDEO_ID_RE,
  buildRestoredDocumentTitle,
  extractVideoIdFromHref,
  tatDedupOutermostNodes,
  tatFetchTitleDirect,
  tatFindTextTarget,
  tatIsActiveTitleMutation,
  tatIsDirectIgnoredMutationNode,
  tatIsIgnoredMutationTarget,
  tatNormalizeDocTitleWs,
  tatRequestTitleViaBridge,
  tatResolveCardVideoId,
  tatSafeQueryAll,
  tatSafeQueryOne,
  tatWriteText,
} from './title-antitranslate/dom-utils.js';
import { createApplyTitleToElement } from './title-antitranslate/apply-title.js';
import { queryActiveTitleNodes } from './title-antitranslate/query-active.js';
import {
  TAT_CONFIG_KEYS,
  TAT_CACHE_TTL_MS,
  TAT_NEG_TTL_MS,
  TAT_FAIL_TTL_MS,
  TAT_MAX_CACHE,
  TAT_MAX_FAIL_CACHE,
  TAT_MAX_CONCURRENT,
  TAT_SCAN_DEBOUNCE_MS,
  TAT_BRIDGE_TIMEOUT_MS,
  TAT_MAX_TRACKED,
  TAT_MAX_WAIT_QUEUE,
  TAT_MAX_PENDING_ROOTS,
  TAT_SCROLL_DEFER_MS,
  TAT_MAX_IN_FLIGHT,
  TAT_WATCH_TITLE_SELECTOR,
  TAT_SHORTS_SCOPED_TITLE_SELECTOR,
  TAT_SHORTS_TITLE_SELECTOR,
  TAT_FEED_CARD_SELECTOR_BASE,
  TAT_FEED_CARD_SELECTOR_DESKTOP,
  TAT_FEED_CARD_SELECTOR_MOBILE,
} from './title-antitranslate/constants.js';

export * from './title-antitranslate/dom-utils.js';
export * from './title-antitranslate/constants.js';

export function installTitleAntiTranslate(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const titleCache = new Map(); // videoId -> { title: string|null, expiresAt: number }
  const failCache = new Map(); // videoId -> expiresAt (short cooldown for transient fetch failures)
  const inFlight = new Map(); // videoId -> Promise<string|null>
  const waitQueue = []; // { videoId, priority, run }
  let activeFetches = 0;

  const elementState = new WeakMap(); // textEl -> { videoId, originalTitle, savedText, lastWrittenTitle, attrEl, savedAttrTitle, ariaEl, savedAriaLabel, countedKey }
  let rejectedNodes = new WeakSet();
  const trackedElements = new Set(); // Set<textEl>
  const pendingRoots = new Set();
  const docTitleState = {
    videoId: null,
    originalTitle: null,
    savedDocTitle: null,
    lastWrittenTitle: null,
    lastObservedAfterWrite: null,
  };

  const resetDocTitleState = () => {
    docTitleState.videoId = null;
    docTitleState.originalTitle = null;
    docTitleState.savedDocTitle = null;
    docTitleState.lastWrittenTitle = null;
    docTitleState.lastObservedAfterWrite = null;
  };

  const isDesktopHost = win.location?.hostname === 'www.youtube.com';
  const feedCardSelector = isDesktopHost ? TAT_FEED_CARD_SELECTOR_DESKTOP : TAT_FEED_CARD_SELECTOR_MOBILE;

  let observer = null;
  let observedTitleEl = null;
  let scanTimer = null;
  let watchNavTimer = null;
  let watchNavPending = false;
  let titleReqSeq = 0;
  let isApplying = false;
  let destroyed = false;
  let listenersAttached = false;
  let listenerUnsubs = [];
  let domReadyHooked = false;
  let fullScanNeeded = true;
  let activeVideoScanNeeded = true;
  let pendingHiddenScan = false;
  let observerBoundToPageManager = false;
  let scrollActiveUntil = 0;
  let trackedInsertsSincePrune = 0;
  const isActive = () => !destroyed && Boolean(config.enabled && config.disableAutoTranslateTitles);

  function pruneTrackedElements(force = false) {
    if (trackedElements.size === 0) { trackedInsertsSincePrune = 0; return; }
    if (!force && trackedElements.size < TAT_MAX_TRACKED && trackedInsertsSincePrune < 64) return;
    trackedInsertsSincePrune = 0;
    for (const el of trackedElements) { if (el.isConnected === false) trackedElements.delete(el); }
    if (trackedElements.size > TAT_MAX_TRACKED) {
      let remaining = trackedElements.size - TAT_MAX_TRACKED;
      for (const el of trackedElements) { if (remaining-- <= 0) break; trackedElements.delete(el); }
    }
  }

  function drainStaleWaitQueue() {
    if (waitQueue.length === 0) return;
    const kept = [];
    for (let i = 0; i < waitQueue.length; i++) {
      const task = waitQueue[i];
      if (task?.priority) kept.push(task);
      else if (isFn(task?.cancel)) task.cancel();
    }
    waitQueue.length = 0;
    for (let i = 0; i < kept.length; i++) waitQueue.push(kept[i]);
  }

  function getCachedTitle(videoId) {
    const entry = titleCache.get(videoId);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now()) return entry.title;
    titleCache.delete(videoId);
    return undefined;
  }

  function cacheTitle(videoId, title) {
    const ttl = title ? TAT_CACHE_TTL_MS : TAT_NEG_TTL_MS;
    setBounded(titleCache, videoId, { title: title || null, expiresAt: Date.now() + ttl }, TAT_MAX_CACHE);
  }

  function pumpQueue() {
    while (activeFetches < TAT_MAX_CONCURRENT && waitQueue.length > 0) {
      const task = waitQueue.shift();
      if (!task) break;
      activeFetches += 1;
      Promise.resolve().then(() => task.run()).finally(() => {
        activeFetches = Math.max(0, activeFetches - 1);
        pumpQueue();
      });
    }
  }

  function enqueueFetch(videoId, priority, fn) {
    return new Promise((resolve) => {
      if (!priority && waitQueue.length >= TAT_MAX_WAIT_QUEUE) { resolve(null); return; }
      const task = {
        videoId,
        priority,
        cancel: () => resolve(null),
        run: () => Promise.resolve().then(fn).then(resolve, () => resolve(null)),
      };
      if (priority) waitQueue.unshift(task);
      else waitQueue.push(task);
      pumpQueue();
    });
  }

  function fetchOriginalTitle(videoId, priority = false) {
    if (!isActive() || !isStr(videoId) || !TAT_VIDEO_ID_RE.test(videoId)) {
      return Promise.resolve(null);
    }
    const cached = getCachedTitle(videoId);
    if (cached !== undefined) return Promise.resolve(cached);
    const failUntil = failCache.get(videoId);
    if (failUntil !== undefined) {
      if (failUntil > Date.now()) return Promise.resolve(null);
      failCache.delete(videoId);
    }
    if (inFlight.has(videoId)) return inFlight.get(videoId);

    const p = enqueueFetch(videoId, priority, async () => {
      if (!isActive()) return null;
      const bridgePromise = tatRequestTitleViaBridge(win, natives, videoId, `tat_${++titleReqSeq}`, TAT_BRIDGE_TIMEOUT_MS);
      let result = null;
      if (bridgePromise) {
        result = await bridgePromise;
      }
      if (!result || (!result.ok && !result.notFound)) {
        result = await tatFetchTitleDirect(win, natives, videoId, navFetchCtrl?.signal || null);
      }
      if (result?.title) {
        failCache.delete(videoId);
        cacheTitle(videoId, result.title);
        return result.title;
      }
      if (result?.notFound) {
        failCache.delete(videoId);
        cacheTitle(videoId, null);
      } else {
        setBounded(failCache, videoId, Date.now() + TAT_FAIL_TTL_MS, TAT_MAX_FAIL_CACHE);
      }
      return null;
    }).finally(() => {
      if (inFlight.get(videoId) === p) inFlight.delete(videoId);
    });

    if (inFlight.size >= TAT_MAX_IN_FLIGHT) {
      const oldest = inFlight.keys().next().value;
      if (oldest !== undefined) inFlight.delete(oldest);
    }
    inFlight.set(videoId, p);
    return p;
  }

  const applyTitleToElement = createApplyTitleToElement({
    elementState,
    trackedElements,
    getTrackedInsertsSincePrune: () => trackedInsertsSincePrune,
    setTrackedInsertsSincePrune: (value) => { trackedInsertsSincePrune = value; },
    pruneTrackedElements,
    stats,
    getObserver: () => observer,
    setIsApplying: (value) => { isApplying = value; },
    tatFindTextTarget,
    tatWriteText,
    isStr,
    isFn,
  });

  function applyDocumentTitle(videoId, originalTitle) {
    if (!doc || !isStr(doc.title) || !isStr(originalTitle) || !originalTitle) return;
    const nextTitle = buildRestoredDocumentTitle(doc.title, originalTitle);
    const sameAsCurrent = tatNormalizeDocTitleWs(doc.title) === tatNormalizeDocTitleWs(nextTitle);
    if (
      docTitleState.videoId === videoId &&
      docTitleState.lastWrittenTitle === nextTitle &&
      docTitleState.lastObservedAfterWrite === doc.title
    ) {
      return;
    }
    if (docTitleState.videoId !== videoId) {
      docTitleState.videoId = videoId;
      docTitleState.originalTitle = originalTitle;
      docTitleState.savedDocTitle = doc.title;
      docTitleState.lastWrittenTitle = null;
      docTitleState.lastObservedAfterWrite = null;
    } else if (!sameAsCurrent) {
      docTitleState.savedDocTitle = doc.title;
      docTitleState.originalTitle = originalTitle;
    }
    if (!sameAsCurrent) {
      isApplying = true;
      try {
        doc.title = nextTitle;
        docTitleState.lastWrittenTitle = nextTitle;
        docTitleState.lastObservedAfterWrite = doc.title;
      } finally {
        try { observer?.takeRecords?.(); } catch {}
        isApplying = false;
      }
    }
  }

  function restoreElementIfReady(rawEl, videoId, priority, attrEl = null) {
    if (!rawEl || !videoId || !TAT_VIDEO_ID_RE.test(videoId)) return;
    const cached = getCachedTitle(videoId);
    if (cached !== undefined) {
      if (cached) applyTitleToElement(rawEl, videoId, cached, attrEl);
      return;
    }
    fetchOriginalTitle(videoId, priority).then((orig) => {
      if (!orig || !isActive()) return;
      if (rawEl.isConnected === false) return;
      // Re-verify videoId for recycled feed cards before writing
      if (!priority) {
        const currentCardId = tatResolveCardVideoId(rawEl);
        if (currentCardId && currentCardId !== videoId) return;
      } else {
        const activeId = extractCurrentVideoId(win.location?.href);
        if (activeId && activeId !== videoId) return;
      }
      applyTitleToElement(rawEl, videoId, orig, attrEl);
    });
  }

  function scanActiveVideo() {
    const pathname = win.location?.pathname || '';
    const isWatch = pathname === '/watch' || pathname.startsWith('/live/');
    const isShorts = isShortsPath(pathname);
    if (!isWatch && !isShorts) {
      resetDocTitleState();
      return;
    }

    const videoId = extractCurrentVideoId(win.location?.href);
    if (!videoId || !TAT_VIDEO_ID_RE.test(videoId)) return;

    // While a SPA navigation is in progress (between yt-navigate-start and yt-page-data-updated),
    // prefetch the new video's original title into cache without mutating the previous video's
    // still-mounted title DOM.
    if (watchNavPending) {
      if (getCachedTitle(videoId) === undefined) {
        fetchOriginalTitle(videoId, true);
      }
      return;
    }

    const initialTitleNodes = queryActiveTitleNodes(doc, isShorts);
    const initialPlayerTitleLink = isWatch ? tatSafeQueryOne(doc, '.ytp-title-link') : null;

    const applyActive = (orig, requery = false) => {
      if (!orig || !isActive() || watchNavPending) return;
      const curId = extractCurrentVideoId(win.location?.href);
      if (curId && curId !== videoId) return;
      const titleNodes =
        requery || initialTitleNodes.length === 0 ? queryActiveTitleNodes(doc, isShorts) : initialTitleNodes;
      for (let i = 0; i < titleNodes.length; i++) {
        const node = titleNodes[i];
        if (node?.isConnected !== false) {
          const ariaEl = isShorts && isFn(node.closest) ? node.closest('h1[aria-label], h2[aria-label]') : null;
          applyTitleToElement(node, videoId, orig, null, ariaEl);
        }
      }
      if (isWatch) {
        const playerTitleLink =
          requery || !initialPlayerTitleLink || initialPlayerTitleLink.isConnected === false
            ? tatSafeQueryOne(doc, '.ytp-title-link')
            : initialPlayerTitleLink;
        if (playerTitleLink && playerTitleLink.isConnected !== false) {
          applyTitleToElement(playerTitleLink, videoId, orig, playerTitleLink);
        }
      }
      applyDocumentTitle(videoId, orig);
    };

    const cached = getCachedTitle(videoId);
    if (cached !== undefined) {
      if (cached) applyActive(cached, false);
      return;
    }

    fetchOriginalTitle(videoId, true).then((orig) => {
      if (orig) applyActive(orig, true);
    });
  }

  function processFeedCard(el, seen) {
    if (!el || seen.has(el) || rejectedNodes.has(el)) return;
    seen.add(el);
    if (el.tagName === 'H3' && isFn(el.querySelector) && el.querySelector('a')) {
      rejectedNodes.add(el);
      return;
    }
    const existingSelf = elementState.get(el);
    if (existingSelf) {
      const href = isFn(el.getAttribute) ? el.getAttribute('href') : null;
      const curId = href ? extractVideoIdFromHref(href) : null;
      if (curId && curId === existingSelf.videoId && el.textContent === existingSelf.originalTitle) {
        return;
      }
    }
    const textTarget = tatFindTextTarget(el);
    if (!textTarget) {
      if (!(isFn(el.getAttribute) && el.getAttribute('aria-hidden') === 'true')) {
        rejectedNodes.add(el);
      }
      return;
    }
    if (textTarget !== el) {
      const existingTarget = elementState.get(textTarget);
      if (existingTarget) {
        const href = isFn(el.getAttribute) ? el.getAttribute('href') : null;
        const curId = href ? extractVideoIdFromHref(href) : null;
        if (curId && curId === existingTarget.videoId && textTarget.textContent === existingTarget.originalTitle) {
          return;
        }
      }
    }
    const videoId = tatResolveCardVideoId(el);
    if (!videoId) return;
    const attrEl =
      isFn(el.hasAttribute) && el.hasAttribute('title')
        ? el
        : isFn(el.closest)
          ? el.closest('a[title]') || el
          : el;
    restoreElementIfReady(el, videoId, false, attrEl);
  }

  let navFetchCtrl = null;
  function resetNavFetchController() {
    if (navFetchCtrl) {
      try { navFetchCtrl.abort(); } catch {}
    }
    navFetchCtrl = typeof win.AbortController === 'function' ? new win.AbortController() : null;
  }

  function scanFeedCards() {
    if (!fullScanNeeded && pendingRoots.size === 0) return;
    const seen = new Set();
    if (fullScanNeeded) {
      fullScanNeeded = false;
      pendingRoots.clear();
      const pageManager = isFn(doc.querySelector) ? doc.querySelector('ytd-page-manager') : null;
      const visiblePages = pageManager ? tatSafeQueryAll(pageManager, ':scope > :not([hidden])') : null;
      const scanTargets = visiblePages && visiblePages.length > 0 ? visiblePages : [doc];
      for (let p = 0; p < scanTargets.length; p++) {
        const cards = tatSafeQueryAll(scanTargets[p], feedCardSelector);
        if (!cards || cards.length === 0) continue;
        for (let i = 0; i < cards.length; i++) {
          processFeedCard(cards[i], seen);
        }
      }
      return;
    }

    const roots = tatDedupOutermostNodes(Array.from(pendingRoots));
    pendingRoots.clear();
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r];
      if (!root || root.isConnected === false) continue;
      if (isFn(root.matches)) {
        try {
          if (root.matches(feedCardSelector)) processFeedCard(root, seen);
        } catch {}
      }
      const cards = tatSafeQueryAll(root, feedCardSelector);
      for (let i = 0; i < cards.length; i++) {
        processFeedCard(cards[i], seen);
      }
    }
  }

  function scanNow(includeActive = true) {
    scanTimer = clearTimer(natives, scanTimer);
    if (!isActive() || !doc) return;
    if (doc.hidden) {
      pendingHiddenScan = true;
      return;
    }
    const scrollRemaining = scrollActiveUntil - Date.now();
    if (scrollRemaining > 0 && isFn(natives.setTimeout)) {
      if (includeActive) activeVideoScanNeeded = true;
      scanTimer = natives.setTimeout(() => {
        scanTimer = null;
        scanNow(false);
      }, scrollRemaining + 20);
      return;
    }
    if (includeActive || activeVideoScanNeeded) {
      activeVideoScanNeeded = false;
      scanActiveVideo();
    }
    if (watchNavPending) {
      fullScanNeeded = true;
      pendingRoots.clear();
      return;
    }
    if (isShortsPath(win.location?.pathname)) {
      fullScanNeeded = false;
      pendingRoots.clear();
      return;
    }
    if (includeActive && pendingRoots.size === 0) {
      fullScanNeeded = true;
    }
    if (fullScanNeeded || pendingRoots.size > 0) {
      scanFeedCards();
    }
  }

  function scheduleScan(delayMs = TAT_SCAN_DEBOUNCE_MS) {
    if (!isActive()) return;
    if (doc?.hidden) {
      pendingHiddenScan = true;
      return;
    }
    if (scanTimer !== null) return;
    if (isFn(natives.setTimeout)) {
      const scrollRemaining = scrollActiveUntil - Date.now();
      const effectiveDelay = scrollRemaining > 0 ? Math.max(delayMs, scrollRemaining + 20) : delayMs;
      scanTimer = natives.setTimeout(() => {
        scanTimer = null;
        scanNow(false);
      }, effectiveDelay);
    } else {
      scanNow(false);
    }
  }

  function stopObservers() {
    scanTimer = clearTimer(natives, scanTimer);
    watchNavTimer = clearTimer(natives, watchNavTimer);
    watchNavPending = false;
    observerBoundToPageManager = false;
    observedTitleEl = null;
    if (observer) {
      try { observer.disconnect(); } catch {}
      observer = null;
    }
  }

  function revertAll() {
    stopObservers();
    waitQueue.length = 0;

    isApplying = true;
    try {
      for (const textEl of trackedElements) {
        const state = elementState.get(textEl);
        if (!state) continue;
        if (textEl.isConnected !== false && isStr(state.savedText)) {
          tatWriteText(textEl, state.savedText);
        }
        if (
          state.attrEl &&
          state.attrEl.isConnected !== false &&
          state.savedAttrTitle !== null &&
          isFn(state.attrEl.setAttribute)
        ) {
          state.attrEl.setAttribute('title', state.savedAttrTitle);
        }
        if (
          state.ariaEl &&
          state.ariaEl.isConnected !== false &&
          state.savedAriaLabel !== null &&
          isFn(state.ariaEl.setAttribute)
        ) {
          state.ariaEl.setAttribute('aria-label', state.savedAriaLabel);
        }
        elementState.delete(textEl);
      }
      trackedElements.clear();

      if (doc && docTitleState.savedDocTitle !== null && docTitleState.originalTitle) {
        const expected = buildRestoredDocumentTitle(docTitleState.savedDocTitle, docTitleState.originalTitle);
        if (doc.title === expected) {
          doc.title = docTitleState.savedDocTitle;
        }
      }
      resetDocTitleState();
    } finally {
      isApplying = false;
    }
  }

  function observeTitleEl() {
    if (!observer || !doc) return;
    const titleEl = tatSafeQueryOne(doc, 'title');
    if (!titleEl || titleEl === observedTitleEl) return;
    try {
      observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
      observedTitleEl = titleEl;
    } catch {}
  }

  function attachObservers() {
    if (!isActive() || !doc || !isFn(win.MutationObserver)) return;
    const pageManager = tatSafeQueryOne(doc, 'ytd-page-manager');
    const root = pageManager || tatSafeQueryOne(doc, 'ytd-app') || doc.body || doc.documentElement;
    if (root && !observer) {
      observerBoundToPageManager = Boolean(pageManager);
      observer = new win.MutationObserver((mutations) => {
        if (isApplying || !isActive()) return;
        if (observedTitleEl) {
          for (let i = 0; i < mutations.length; i++) {
            const mt = mutations[i]?.target;
            if (mt === observedTitleEl || mt?.parentNode === observedTitleEl) {
              if (!watchNavPending) {
                const videoId = extractCurrentVideoId(win.location?.href);
                if (videoId) {
                  const cached = getCachedTitle(videoId);
                  if (cached) applyDocumentTitle(videoId, cached);
                }
              }
              break;
            }
          }
        }
        if (!observerBoundToPageManager) {
          const pm = tatSafeQueryOne(doc, 'ytd-page-manager');
          if (pm) {
            try {
              observer.disconnect();
              observer.observe(pm, { childList: true, subtree: true });
              observerBoundToPageManager = true;
              observedTitleEl = null;
              observeTitleEl();
            } catch {}
          }
        }
        if (doc.hidden) {
          pendingHiddenScan = true;
          fullScanNeeded = true;
          activeVideoScanNeeded = true;
          pendingRoots.clear();
          return;
        }
        if (watchNavPending) {
          fullScanNeeded = true;
          activeVideoScanNeeded = true;
          pendingRoots.clear();
          return;
        }
        const onShorts = isShortsPath(win.location?.pathname);
        let sawAdded = false;
        let ignoredTargets = null;
        let nonIgnoredTargets = null;
        let checkedActiveTargets = null;
        for (let i = 0; i < mutations.length; i++) {
          if (activeVideoScanNeeded && (onShorts || fullScanNeeded)) break;
          const m = mutations[i];
          const target = m.target;
          if (observedTitleEl && (target === observedTitleEl || target?.parentNode === observedTitleEl)) continue;
          const added = m.addedNodes;
          if (!added || added.length === 0) continue;
          let targetIgnored;
          if (ignoredTargets && ignoredTargets.has(target)) {
            targetIgnored = true;
          } else if (nonIgnoredTargets && nonIgnoredTargets.has(target)) {
            targetIgnored = false;
          } else {
            targetIgnored = tatIsIgnoredMutationTarget(target);
            if (targetIgnored) {
              if (!ignoredTargets) ignoredTargets = new Set();
              ignoredTargets.add(target);
            } else {
              if (!nonIgnoredTargets) nonIgnoredTargets = new Set();
              nonIgnoredTargets.add(target);
            }
          }
          if (targetIgnored) continue;
          if (!activeVideoScanNeeded) {
            const targetForActive = checkedActiveTargets && checkedActiveTargets.has(target) ? null : target;
            if (targetForActive) {
              if (!checkedActiveTargets) checkedActiveTargets = new Set();
              checkedActiveTargets.add(targetForActive);
            }
            if (tatIsActiveTitleMutation(targetForActive, added)) {
              activeVideoScanNeeded = true;
            }
          }
          if (onShorts) continue;
          let hasElementAdded = false;
          for (let j = 0; j < added.length; j++) {
            if (added[j] && added[j].nodeType === 1) {
              hasElementAdded = true;
              break;
            }
          }
          if (!hasElementAdded) continue;
          for (let j = 0; j < added.length; j++) {
            const node = added[j];
            if (node && node.nodeType === 1) {
              if (tatIsDirectIgnoredMutationNode(node)) continue;
              sawAdded = true;
              if (fullScanNeeded) break;
              if (pendingRoots.size >= TAT_MAX_PENDING_ROOTS) {
                fullScanNeeded = true;
                pendingRoots.clear();
                break;
              }
              let containedByQueued = false;
              for (const queued of pendingRoots) {
                if (queued && queued !== node && isFn(queued.contains) && queued.contains(node)) {
                  containedByQueued = true;
                  break;
                }
              }
              if (!containedByQueued) pendingRoots.add(node);
            }
          }
        }
        if (sawAdded || activeVideoScanNeeded) scheduleScan();
      });
      try {
        observer.observe(root, { childList: true, subtree: true });
      } catch {
        observer = null;
        observerBoundToPageManager = false;
      }
    }
    observeTitleEl();
  }

  function start() {
    if (!isActive()) return;
    if (!listenersAttached && isFn(win?.addEventListener)) {
      listenersAttached = true;
      const clearWatchNavPending = () => {
        watchNavTimer = clearTimer(natives, watchNavTimer);
        watchNavPending = false;
      };
      const armWatchNavFallback = (delayMs) => {
        watchNavTimer = clearTimer(natives, watchNavTimer);
        if (isFn(natives.setTimeout)) {
          watchNavTimer = natives.setTimeout(() => {
            watchNavTimer = null;
            watchNavPending = false;
            activeVideoScanNeeded = true;
            if (isActive()) scheduleScan(40);
          }, delayMs);
        } else {
          watchNavPending = false;
        }
      };
      const onNavStart = () => {
        resetNavFetchController();
        drainStaleWaitQueue();
        if (isActive()) {
          watchNavPending = true;
          armWatchNavFallback(4000);
        }
      };
      const onNav = (isDataUpdated = false) => {
        if (!isDataUpdated) resetNavFetchController();
        if (isDataUpdated) {
          clearWatchNavPending();
        } else if (watchNavPending) {
          armWatchNavFallback(600);
        }
        pruneTrackedElements(true);
        drainStaleWaitQueue();
        rejectedNodes = new WeakSet();
        fullScanNeeded = true;
        activeVideoScanNeeded = true;
        pendingRoots.clear();
        if (isActive()) {
          if (doc?.hidden) pendingHiddenScan = true;
          else scheduleScan(40);
        }
      };
      listenerUnsubs.push(onSharedEvent(win, 'scroll', () => {
        scrollActiveUntil = Date.now() + TAT_SCROLL_DEFER_MS;
      }, { passive: true, capture: true }));
      listenerUnsubs.push(onSharedEvent(win, 'yt-navigate-start', onNavStart, { passive: true }));
      listenerUnsubs.push(onSharedEvent(win, 'yt-navigate-finish', () => onNav(false), { passive: true }));
      listenerUnsubs.push(onSharedEvent(win, 'yt-page-data-updated', () => onNav(true), { passive: true }));
      listenerUnsubs.push(onSharedEvent(win, 'popstate', () => onNav(true), { passive: true }));
      listenerUnsubs.push(onSharedEvent(doc, 'visibilitychange', () => {
        if (isActive() && !doc.hidden && pendingHiddenScan) {
          pendingHiddenScan = false;
          fullScanNeeded = true;
          activeVideoScanNeeded = true;
          pendingRoots.clear();
          scheduleScan(40);
        }
      }, { passive: true }));
    }
    const bootDom = () => {
      if (!isActive()) return;
      attachObservers();
      scanNow();
    };
    if (doc?.readyState && doc.readyState !== 'loading') {
      bootDom();
    } else if (!domReadyHooked) {
      domReadyHooked = true;
      runWhenDomReady(ctx, bootDom);
    } else {
      bootDom();
    }
  }

  function updateConfig(changedKeys) {
    if (changedKeys && !hasAnyKey(changedKeys, TAT_CONFIG_KEYS)) return;
    if (isActive()) {
      start();
    } else {
      revertAll();
    }
  }

  function destroy() {
    destroyed = true;
    revertAll();
    for (let i = 0; i < listenerUnsubs.length; i++) {
      try { listenerUnsubs[i]?.(); } catch {}
    }
    listenerUnsubs = [];
    listenersAttached = false;
  }

  if (isActive()) {
    start();
  }

  return {
    updateConfig,
    scanNow,
    revertAll,
    destroy,
    fetchOriginalTitle,
    getCacheSize: () => titleCache.size,
  };
}
