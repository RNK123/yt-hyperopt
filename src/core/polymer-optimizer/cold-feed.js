import { isFn, isObj, onSharedEvent } from '../dom-helpers.js';
import { extractDeferredColdPageItems } from '../payload-trimmer/feed-ads.js';
import {
  COLD_PAGES_INITIAL_ITEMS,
  cpGetHeroMetaForKind,
  cpIsAppRoutePath,
  cpIsColdNonMediaPath,
  cpSplitGenericContents,
  registerColdPagePatches,
} from './cold-pages.js';

const COLD_FEED_INITIAL_ITEMS = COLD_PAGES_INITIAL_ITEMS;
const COLD_FEED_SLICE_SIZE = 8;
const COLD_FEED_SCROLL_DEFER_MS = 120;
const COLD_FEED_HERO_POLL_MS = 25;
const COLD_FEED_HERO_CAP_MS = 280;
const COLD_CHROME_POST_DCL_CAP_MS = 350;
const COLD_FEED_ORPHAN_GUARD_MS = 2500;
const COLD_FEED_HIDDEN_DRAIN_MS = 1000;
let coldFeedSetsCache = null;
function getColdFeedSets() {
  if (!coldFeedSetsCache) {
    coldFeedSetsCache = {
      heroPromoteSlots: new Set([
        'contents', 'tabs', 'primary', 'content', 'data.contents', 'data.tabs',
        'contentImage', 'metadata', 'thumbnail', 'details', 'lockupViewModel',
      ]),
      heroPromoteCids: new Set(['contents', 'tabs', 'primary', 'content', 'thumbnail', 'details', 'meta']),
      appDeferSlots: new Set([
        'guide', 'mini-guide', 'miniGuide', 'popup', 'popupContainer',
        'miniplayer', 'miniplayerData', 'hotkeyDialog', 'hotkey-dialog',
        'footer', 'snackbar', 'toast', 'thirdPartyManager', 'mdx', 'popup-container',
      ]),
      appDeferCids: new Set(['guide', 'mini-guide', 'popup', 'miniplayer', 'hotkey-dialog', 'footer', 'popup-container']),
      gridHeaderSlots: new Set(['header', 'data.header', 'subHeader', 'topBanner', 'nudge', 'reflowHeader']),
      gridHeaderCids: new Set(['header', 'chips-wrapper', 'sub-header', 'top-banner']),
      browseDeferSlots: new Set(['data.alerts', 'data.microformat', 'alerts', 'microformat']),
      cardDeferSlots: new Set(['menu', 'thumbnailOverlays', 'hoverOverlays', 'inlinePlayback', 'movingThumbnail']),
      cardDeferCids: new Set(['menu', 'mouseover-overlay', 'hover-overlays']),
    };
  }
  return coldFeedSetsCache;
}
const COLD_CHROME_WAKE_EVENTS = ['pointerdown', 'click', 'keydown'];

export function poHasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

export function poEnsureWritableSlot(ctrl, prop, cacheKey = '__ythoClonedSlots') {
  const sd = ctrl?.stampDom;
  if (!isObj(sd) || !isObj(sd[prop])) return null;
  if (!poHasOwn(ctrl, 'stampDom')) {
    try { ctrl.stampDom = { ...sd }; } catch { return sd[prop]; }
  }
  if (!ctrl[cacheKey]) ctrl[cacheKey] = Object.create(null);
  if (!ctrl[cacheKey][prop]) {
    ctrl.stampDom[prop] = { ...ctrl.stampDom[prop] };
    ctrl[cacheKey][prop] = true;
  }
  return ctrl.stampDom[prop];
}

function coldFeedSaveOrigSlot(ctrl, prop, slot) {
  if (!ctrl || !slot) return;
  if (!ctrl.__ythoColdOrigSlots) ctrl.__ythoColdOrigSlots = Object.create(null);
  if (ctrl.__ythoColdOrigSlots[prop]) return;
  ctrl.__ythoColdOrigSlots[prop] = {
    hasInit: poHasOwn(slot, 'initialRenderPriority'),
    init: slot.initialRenderPriority,
    hasPrio: poHasOwn(slot, 'renderPriority'),
    prio: slot.renderPriority,
  };
}

export function poResetRenderJob(ctrl, cid) {
  const map = ctrl?.renderJobsMap_;
  if (!map || !cid || !map[cid]) return;
  try { map[cid].cancel?.(); } catch {}
  delete map[cid];
}

function coldFeedDeferSlotPriority(ctrl, prop, saveOrig = false) {
  const slot = poEnsureWritableSlot(ctrl, prop, '__ythoColdClonedSlots');
  if (!slot) return null;
  if (saveOrig) coldFeedSaveOrigSlot(ctrl, prop, slot);
  slot.initialRenderPriority = 0;
  slot.renderPriority = 0;
  return slot;
}

function coldFeedPromoteSlotPriority(ctrl, prop, promotedList = null) {
  const slot = poEnsureWritableSlot(ctrl, prop, '__ythoColdClonedSlots');
  if (!slot) return null;
  coldFeedSaveOrigSlot(ctrl, prop, slot);
  if (promotedList && !ctrl.__ythoColdPromoted?.[prop]) {
    if (!ctrl.__ythoColdPromoted) ctrl.__ythoColdPromoted = Object.create(null);
    ctrl.__ythoColdPromoted[prop] = true;
    promotedList.push({ ctrl, prop });
  }
  slot.initialRenderPriority = 3;
  slot.renderPriority = 3;
  return slot;
}

function coldFeedRestoreSlotPriority(ctrl, prop, cid = null) {
  const slot = poEnsureWritableSlot(ctrl, prop, '__ythoColdClonedSlots');
  if (slot) {
    const orig = ctrl?.__ythoColdOrigSlots?.[prop];
    if (orig) {
      if (orig.hasInit) slot.initialRenderPriority = orig.init;
      else delete slot.initialRenderPriority;
      if (orig.hasPrio) slot.renderPriority = orig.prio;
      else slot.renderPriority = undefined;
    } else {
      delete slot.initialRenderPriority;
      slot.renderPriority = undefined;
    }
  }
  if (cid) poResetRenderJob(ctrl, cid);
}

function coldFeedIsRenderableCard(item) {
  return Boolean(item && (item.richItemRenderer !== undefined || item.richGridRow !== undefined));
}

function coldFeedSplitInitialContents(contents) {
  const head = [];
  const tail = [];
  const contTail = [];
  let cardCount = 0;
  for (let i = 0; i < contents.length; i++) {
    const it = contents[i];
    if (it?.continuationItemRenderer !== undefined) {
      contTail.push(it);
      continue;
    }
    if (cardCount < COLD_FEED_INITIAL_ITEMS && coldFeedIsRenderableCard(it)) {
      head.push(it);
      cardCount += 1;
    } else {
      tail.push(it);
    }
  }
  if (contTail.length > 0) tail.push(...contTail);
  return { head, tail };
}

export function registerColdFeedPatches(ctx, patchWatchComponent, wrapMethod, watchUiApplyAppProto = null, poPatchPolymerTarget = null) {
  const { win, doc, config } = ctx || {};
  const initPath = win?.location?.pathname || '';
  const isColdFeedRouteAtBoot = cpIsColdNonMediaPath(initPath);
  const isColdWatchRouteAtBoot = initPath === '/watch' || initPath.startsWith('/live/');
  const isColdChromeRouteAtBoot = cpIsAppRoutePath(initPath);
  let coldFeedSliceGen = 0;
  let coldFeedScrollActiveUntil = 0;
  let coldFeedNavigated = false;
  let coldHeroBoostActive = isColdFeedRouteAtBoot && doc?.readyState === 'loading';
  let coldChromeDeferActive = isColdChromeRouteAtBoot && doc?.readyState === 'loading';
  let coldChromeSafetyTimer = null;
  let coldChromeRestoreRaf = null;
  const preSlicedContainers = new WeakMap();
  let pendingColdTail = null;
  const lastColdContainers = new Map();
  const activePumps = new Set();
  const activeCancelers = new Set();
  const promotedHeroSlots = [];
  const primedDeferredChrome = [];
  const deferredChromeMap = new Map();

  const isColdHeroStampActive = () =>
    Boolean(
      coldHeroBoostActive &&
      !coldFeedNavigated &&
      config.enabled &&
      (config.instantWatchPaint || config.warpHydrationBoost) &&
      cpIsColdNonMediaPath(win?.location?.pathname || '') &&
      (!isFn(ctx?.isColdFeedBoostActive) || ctx.isColdFeedBoostActive())
    );

  const isColdChromeDeferActive = () =>
    Boolean(
      coldChromeDeferActive &&
      !coldFeedNavigated &&
      config.enabled &&
      config.instantWatchPaint &&
      cpIsAppRoutePath(win?.location?.pathname || '')
    );

  const runWithColdHeroBoost = (fn) => {
    if (isColdHeroStampActive()) {
      if (isFn(ctx?.runWithWatchUiUpdate)) return ctx.runWithWatchUiUpdate(fn);
      if (isFn(ctx?.runWithWatchPageDataUpdate)) return ctx.runWithWatchPageDataUpdate(fn);
    }
    return fn();
  };

  const disarmColdHeroBoost = () => {
    if (coldHeroBoostActive) {
      coldHeroBoostActive = false;
      for (let i = 0; i < promotedHeroSlots.length; i++) {
        const entry = promotedHeroSlots[i];
        coldFeedRestoreSlotPriority(entry.ctrl, entry.prop);
      }
      promotedHeroSlots.length = 0;
    }
    ctx?.disarmColdFeedBoost?.();
  };

  const onChromeWakeInteraction = () => {
    flushDeferredChrome(true);
  };

  let chromeWakeBound = false;
  const unbindChromeWakeListeners = () => {
    if (!chromeWakeBound || !isFn(win?.removeEventListener)) return;
    chromeWakeBound = false;
    for (let i = 0; i < COLD_CHROME_WAKE_EVENTS.length; i++) {
      try { win.removeEventListener(COLD_CHROME_WAKE_EVENTS[i], onChromeWakeInteraction, true); } catch {}
    }
  };

  const bindChromeWakeListeners = () => {
    if (chromeWakeBound || !isFn(win?.addEventListener)) return;
    chromeWakeBound = true;
    for (let i = 0; i < COLD_CHROME_WAKE_EVENTS.length; i++) {
      try { win.addEventListener(COLD_CHROME_WAKE_EVENTS[i], onChromeWakeInteraction, { capture: true, passive: true }); } catch {}
    }
  };

  function flushDeferredChrome(reStamp = true) {
    const hadPending = coldChromeDeferActive || primedDeferredChrome.length > 0 || deferredChromeMap.size > 0;
    coldChromeDeferActive = false;
    unbindChromeWakeListeners();
    if (coldChromeSafetyTimer !== null) {
      try { (ctx?.natives?.clearTimeout || clearTimeout)(coldChromeSafetyTimer); } catch {}
      coldChromeSafetyTimer = null;
    }
    if (coldChromeRestoreRaf !== null) {
      try { (ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame)?.(coldChromeRestoreRaf); } catch {}
      coldChromeRestoreRaf = null;
    }
    if (!hadPending) return;
    for (let i = 0; i < primedDeferredChrome.length; i++) {
      const p = primedDeferredChrome[i];
      coldFeedRestoreSlotPriority(p.ctrl, p.prop, p.cid);
    }
    primedDeferredChrome.length = 0;
    if (deferredChromeMap.size > 0) {
      const entries = Array.from(deferredChromeMap.values());
      deferredChromeMap.clear();
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        coldFeedRestoreSlotPriority(e.ctrl, e.prop, e.cid);
        if (reStamp && isFn(e.origApply)) {
          const host = e.ctrl?.hostElement || e.ctrl;
          if (!host || host.isConnected !== false) {
            try { e.origApply.call(e.ctrl, e.prop, e.cid, e.rec); } catch {}
          }
        }
      }
    }
  }

  const scheduleDeferredChromeRestore = () => {
    if (!coldChromeDeferActive && deferredChromeMap.size === 0 && primedDeferredChrome.length === 0) return;
    if (deferredChromeMap.size === 0 && primedDeferredChrome.length === 0) {
      flushDeferredChrome(false);
      return;
    }
    const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
    if (isFn(raf)) {
      if (coldChromeRestoreRaf !== null) return;
      coldChromeRestoreRaf = raf(() => {
        coldChromeRestoreRaf = null;
        flushDeferredChrome(true);
      });
    } else {
      flushDeferredChrome(true);
    }
  };

  if (isObj(ctx)) {
    const prevOnWatchHero = ctx.onWatchHeroUiPainted;
    ctx.onWatchHeroUiPainted = isFn(prevOnWatchHero)
      ? () => { prevOnWatchHero(); scheduleDeferredChromeRestore(); }
      : scheduleDeferredChromeRestore;
  }

  if (coldChromeDeferActive) {
    bindChromeWakeListeners();
    const armChromeSafetyCap = () => {
      if (!coldChromeDeferActive || coldChromeSafetyTimer !== null) return;
      const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
      if (isFn(st)) {
        coldChromeSafetyTimer = st(() => {
          coldChromeSafetyTimer = null;
          flushDeferredChrome(true);
        }, COLD_CHROME_POST_DCL_CAP_MS);
      }
    };
    if (isFn(ctx?.onDomReady)) {
      ctx.onDomReady(armChromeSafetyCap);
    } else if (isFn(doc?.addEventListener)) {
      doc.addEventListener('DOMContentLoaded', armChromeSafetyCap, { once: true });
    }
  }

  const deferColdChromeSlot = (ctrl, prop, cid, rec, origApply) => {
    const slot = coldFeedDeferSlotPriority(ctrl, prop, true);
    if (!slot) return origApply.call(ctrl, prop, cid, rec);
    const resolvedCid = cid || slot.id || slot.container || prop;
    poResetRenderJob(ctrl, resolvedCid);
    if (!ctrl.__ythoColdChromeKey) ctrl.__ythoColdChromeKey = `${prop}:${resolvedCid}`;
    deferredChromeMap.set(`${ctrl.__ythoColdChromeKey}:${prop}:${resolvedCid}`, {
      ctrl,
      prop,
      cid: resolvedCid,
      rec,
      origApply,
    });
    return origApply.call(ctrl, prop, cid, rec);
  };

  const primeColdChromeSlot = (ctrl, prop) => {
    const slot = coldFeedDeferSlotPriority(ctrl, prop, true);
    if (!slot) return;
    const cid = slot.id || slot.container || null;
    if (cid) poResetRenderJob(ctrl, cid);
    primedDeferredChrome.push({ ctrl, prop, cid });
  };

  const cancelColdFeedSlice = () => {
    coldFeedSliceGen += 1;
    for (const cancel of activeCancelers) {
      try { cancel(); } catch {}
    }
    activeCancelers.clear();
  };

  const onColdFeedScroll = () => {
    coldFeedScrollActiveUntil = Date.now() + COLD_FEED_SCROLL_DEFER_MS;
  };

  if (isFn(win?.addEventListener)) {
    onSharedEvent(win, 'yt-navigate-start', () => {
      coldFeedNavigated = true;
      restoreOrphanTail(pendingColdTail);
      pendingColdTail = null;
      for (const pump of activePumps) {
        if (pump.queue.length > 0) {
          // Keep cached/back-nav data lossless: write unpumped tail straight into the data array.
          const arr = pump.self?.data?.contents;
          if (Array.isArray(arr)) arr.push(...pump.queue);
          pump.queue.length = 0;
        }
      }
      activePumps.clear();
      cancelColdFeedSlice();
      disarmColdHeroBoost();
      flushDeferredChrome(true);
    }, { passive: true });
    onSharedEvent(win, 'scroll', onColdFeedScroll, { passive: true });
    onSharedEvent(win, 'wheel', onColdFeedScroll, { passive: true });
  }

  function restoreOrphanTail(entry) {
    if (!entry || entry.consumed || entry.deferred.length === 0) return;
    entry.consumed = true;
    if (Array.isArray(entry.contents)) entry.contents.push(...entry.deferred);
    entry.deferred.length = 0;
  }

  // Safety net: if the container never consumed the pre-sliced tail, re-pump it or restore the array.
  function armOrphanTailGuard(entry) {
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    if (!isFn(st)) return;
    st(() => {
      if (entry.consumed || coldFeedNavigated || entry.deferred.length === 0) return;
      const g = lastColdContainers.get(entry.kind);
      if (g && isObj(g.data) && g.data.contents === entry.contents && (isFn(g.push) || isFn(g.handleAppendContinuationItemsAction))) {
        entry.consumed = true;
        if (pendingColdTail === entry) pendingColdTail = null;
        scheduleColdFeedPump(g, g.hostElement || g, entry.deferred, g.data?.targetId || entry.targetId || null, coldFeedSliceGen, entry.kind);
        return;
      }
      restoreOrphanTail(entry);
      if (pendingColdTail === entry) pendingColdTail = null;
    }, COLD_FEED_ORPHAN_GUARD_MS);
  }

  if (isObj(ctx)) {
    ctx.onColdHomeInitialData = (initialData) => {
      if (
        coldFeedNavigated ||
        !config.enabled ||
        !config.instantWatchPaint ||
        !cpIsColdNonMediaPath(win?.location?.pathname || '')
      ) {
        return null;
      }
      const plan = extractDeferredColdPageItems(initialData, COLD_FEED_INITIAL_ITEMS);
      if (!plan || !plan.deferred.length) return null;
      const entry = {
        kind: plan.kind || 'richGrid',
        deferred: plan.deferred,
        contents: plan.contents,
        targetId: plan.targetId || plan.container?.targetId || null,
        consumed: false,
      };
      preSlicedContainers.set(plan.container, entry);
      pendingColdTail = entry;
      armOrphanTailGuard(entry);
      return plan;
    };
  }

  function scheduleColdFeedPump(self, host, queue, targetId, myGen, kind = 'richGrid') {
    const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
    if (!isFn(raf)) return;
    const caf = ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame;
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    const ct = ctx?.natives?.clearTimeout || clearTimeout;
    const heroMeta = cpGetHeroMetaForKind(kind);

    let localRaf = null;
    let localTimer = null;
    let hiddenDrainTimer = null;
    let heroImgCleanup = null;
    const pumpRec = { self, queue };
    activePumps.add(pumpRec);

    const clearHeroImgListener = () => {
      if (heroImgCleanup) {
        heroImgCleanup();
        heroImgCleanup = null;
      }
    };
    const cleanupPump = () => {
      clearHeroImgListener();
      if (localRaf !== null) {
        try { caf?.(localRaf); } catch {}
        localRaf = null;
      }
      if (localTimer !== null) {
        try { ct(localTimer); } catch {}
        localTimer = null;
      }
      if (hiddenDrainTimer !== null) {
        try { ct(hiddenDrainTimer); } catch {}
        hiddenDrainTimer = null;
      }
      activeCancelers.delete(cleanupPump);
      activePumps.delete(pumpRec);
    };
    activeCancelers.add(cleanupPump);

    const onHeroDone = () => {
      disarmColdHeroBoost();
      ctx?.releaseColdHomeGate?.();
      scheduleDeferredChromeRestore();
    };

    const appendChunk = () => {
      const chunk = queue.splice(0, COLD_FEED_SLICE_SIZE);
      if (queue.length === 1 && queue[0]?.continuationItemRenderer !== undefined) {
        chunk.push(queue.shift());
      }
      let appended = false;
      if (isFn(self.push)) {
        try {
          self.push('data.contents', ...chunk);
          appended = true;
        } catch {}
      }
      if (!appended) {
        const appendCmd = targetId
          ? { targetId, continuationItems: chunk, __ythoSliced: true }
          : { continuationItems: chunk, __ythoSliced: true };
        try {
          self.handleAppendContinuationItemsAction(appendCmd);
        } catch {
          try {
            if (isFn(host?.dispatchEvent) && isFn(win?.CustomEvent)) {
              host.dispatchEvent(new win.CustomEvent('yt-action', {
                bubbles: true,
                composed: true,
                detail: {
                  actionName: 'yt-append-continuation-items-action',
                  optionalAction: false,
                  args: [{ appendContinuationItemsAction: appendCmd }, host, {}],
                  returnValue: [],
                },
              }));
            }
          } catch {}
        }
      }
      if (queue.length === 0) activePumps.delete(pumpRec);
    };

    const pumpNext = () => {
      localRaf = null;
      if (myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) {
        cleanupPump();
        return;
      }
      if (host && host.isConnected === false) {
        cleanupPump();
        return;
      }
      const scrollRem = coldFeedScrollActiveUntil - Date.now();
      if (scrollRem > 0 && isFn(st)) {
        localTimer = st(() => {
          localTimer = null;
          if (myGen === coldFeedSliceGen && queue.length > 0) localRaf = raf(pumpNext);
        }, Math.min(COLD_FEED_SCROLL_DEFER_MS, scrollRem));
        return;
      }
      appendChunk();
      if (queue.length > 0 && myGen === coldFeedSliceGen) {
        localRaf = raf(pumpNext);
      } else {
        cleanupPump();
      }
    };

    // Background tabs throttle rAF: drain via timer so tail items and continuations are never lost.
    if (doc?.hidden === true && isFn(st)) {
      hiddenDrainTimer = st(() => {
        hiddenDrainTimer = null;
        if (doc.hidden !== true) return;
        while (myGen === coldFeedSliceGen && config.enabled && queue.length > 0 && (!host || host.isConnected !== false)) {
          appendChunk();
        }
        cleanupPump();
      }, COLD_FEED_HIDDEN_DRAIN_MS);
    }

    const hasHeroQuery = Boolean(isFn(host?.querySelector) && isFn(host?.querySelectorAll) && isFn(st));
    if (!hasHeroQuery) {
      // Wait two animation frames so initial hero cold paint completes first.
      localRaf = raf(() => {
        localRaf = null;
        if (myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) { cleanupPump(); return; }
        if (host && host.isConnected === false) { cleanupPump(); return; }
        onHeroDone();
        localRaf = raf(pumpNext);
      });
      return;
    }

    let pumpStarted = false;
    let boundHeroImg = null;

    const startPump = () => {
      if (pumpStarted || myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
      if (host && host.isConnected === false) return;
      pumpStarted = true;
      clearHeroImgListener();
      boundHeroImg = null;
      if (localTimer !== null) {
        try { ct(localTimer); } catch {}
        localTimer = null;
      }
      onHeroDone();
      localRaf = raf(pumpNext);
    };

    let heroObserver = null;
    const clearHeroObserver = () => {
      if (heroObserver) {
        try { heroObserver.disconnect(); } catch {}
        heroObserver = null;
      }
    };
    const origClearHeroImg = clearHeroImgListener;
    const cleanupHeroWaits = () => {
      clearHeroObserver();
      origClearHeroImg();
    };

    const bindHeroImgListener = (knownImg = undefined) => {
      if (pumpStarted) return;
      try {
        const img = knownImg !== undefined ? knownImg : host.querySelector(heroMeta.imgSelector);
        if (!img || img === boundHeroImg) return;
        if (img.complete && (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0)) {
          startPump();
          return;
        }
        if (!isFn(img.addEventListener)) return;
        clearHeroImgListener();
        boundHeroImg = img;
        const onImgSettled = () => startPump();
        img.addEventListener('load', onImgSettled, { once: true, passive: true });
        img.addEventListener('error', onImgSettled, { once: true, passive: true });
        heroImgCleanup = () => {
          try { img.removeEventListener?.('load', onImgSettled); } catch {}
          try { img.removeEventListener?.('error', onImgSettled); } catch {}
        };
      } catch {}
    };

    const startedAt = Date.now();
    let cachedHeroReady = false;
    let cachedHeroImg = null;
    const hasMinHeroItems = () => {
      const minItems = heroMeta.minItems;
      if (minItems <= 1) return Boolean(host.querySelector(heroMeta.itemSelector));
      const contents = host.querySelector('#contents');
      const kids = contents?.children;
      if (kids && kids.length > 0 && isFn(kids[0]?.matches)) {
        let count = 0;
        for (let i = 0; i < kids.length; i++) {
          const child = kids[i];
          if (!child) continue;
          if (isFn(child.matches) && child.matches(heroMeta.itemSelector)) {
            count += 1;
          } else if (isFn(child.querySelectorAll)) {
            count += child.querySelectorAll(heroMeta.itemSelector).length;
          }
          if (count >= minItems) return true;
        }
        return false;
      }
      return host.querySelectorAll(heroMeta.itemSelector).length >= minItems;
    };
    const isHeroReady = () => {
      if (cachedHeroReady) return true;
      if ((Number(win?.scrollY) || 0) > 40) return true;
      if (Date.now() - startedAt >= COLD_FEED_HERO_CAP_MS) return true;
      try {
        if (!hasMinHeroItems()) { cachedHeroImg = null; return false; }
        const img = host.querySelector(heroMeta.imgSelector);
        cachedHeroImg = img || null;
        if (img && img.complete && (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0)) {
          cachedHeroReady = true;
          return true;
        }
        return false;
      } catch {
        return true;
      }
    };
    const tryStartOrObserve = () => {
      if (pumpStarted || myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) {
        cleanupHeroWaits();
        return;
      }
      if (host && host.isConnected === false) {
        cleanupHeroWaits();
        return;
      }
      if (isHeroReady()) {
        cleanupHeroWaits();
        startPump();
        return;
      }
      bindHeroImgListener(cachedHeroImg);
      if (pumpStarted) {
        cleanupHeroWaits();
        return;
      }
      if (!heroObserver && isFn(win?.MutationObserver)) {
        const obsTarget = host.querySelector?.('#contents') || host;
        if (obsTarget) {
          try {
            heroObserver = new win.MutationObserver(() => {
              if (pumpStarted || myGen !== coldFeedSliceGen) { cleanupHeroWaits(); return; }
              if (isHeroReady()) { cleanupHeroWaits(); startPump(); }
              else bindHeroImgListener(cachedHeroImg);
            });
            heroObserver.observe(obsTarget, { childList: true, subtree: true });
          } catch { heroObserver = null; }
        }
      }
      if (localTimer === null) {
        const rem = COLD_FEED_HERO_CAP_MS - (Date.now() - startedAt);
        localTimer = st(waitHeroOrCap, Math.max(16, heroObserver ? rem : Math.min(COLD_FEED_HERO_POLL_MS, rem)));
      }
    };
    const waitHeroOrCap = () => {
      localTimer = null;
      tryStartOrObserve();
    };
    localRaf = raf(() => {
      localRaf = null;
      tryStartOrObserve();
    });
  }

  function tryConsumePreSlicedOrLiveSlice(self, kind, initialKeep, liveSliceThreshold, orig, origArgs) {
    lastColdContainers.set(kind, self);
    const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
    const canSlice =
      !self.__ythoColdSliced &&
      !coldFeedNavigated &&
      config.enabled &&
      config.instantWatchPaint &&
      cpIsColdNonMediaPath(win?.location?.pathname || '') &&
      Array.isArray(self.data?.contents) &&
      (isFn(self.push) || isFn(self.handleAppendContinuationItemsAction)) &&
      isFn(raf);

    if (canSlice) {
      let preEntry = (isObj(self.data) && preSlicedContainers.get(self.data)) || null;
      if (
        !preEntry &&
        pendingColdTail &&
        !pendingColdTail.consumed &&
        pendingColdTail.kind === kind &&
        self.data.contents.length > 0 &&
        self.data.contents.length <= initialKeep + 2
      ) {
        preEntry = pendingColdTail;
      }
      if (preEntry && !preEntry.consumed && preEntry.deferred.length > 0) {
        preEntry.consumed = true;
        if (pendingColdTail === preEntry) pendingColdTail = null;
        self.__ythoColdSliced = true;
        const res = runWithColdHeroBoost(() => orig.apply(self, origArgs));
        const host = self.hostElement || self;
        scheduleColdFeedPump(self, host, preEntry.deferred, self.data?.targetId || preEntry.targetId || null, coldFeedSliceGen, kind);
        return res;
      }

      if (self.data.contents.length > liveSliceThreshold) {
        self.__ythoColdSliced = true;
        const origData = self.data;
        const { head, tail } =
          kind === 'richGrid'
            ? coldFeedSplitInitialContents(origData.contents)
            : cpSplitGenericContents(origData.contents, initialKeep);
        if (head.length > 0 && tail.length > 0) {
          const slicedData = { ...origData, contents: head };
          try {
            if (isObj(self.__data) && self.__data.data === origData) {
              self.__data.data = slicedData;
            } else {
              self.data = slicedData;
            }
          } catch {
            return runWithColdHeroBoost(() => orig.apply(self, origArgs));
          }
          const args = Array.from(origArgs);
          if (args.length > 0 && args[0] === origData) args[0] = slicedData;
          const res = runWithColdHeroBoost(() => orig.apply(self, args));
          const host = self.hostElement || self;
          scheduleColdFeedPump(self, host, tail, origData.targetId || null, coldFeedSliceGen, kind);
          return res;
        }
      }
    }
    return runWithColdHeroBoost(() => orig.apply(self, origArgs));
  }

  function applyColdAppProto(target) {
    if (isFn(watchUiApplyAppProto)) watchUiApplyAppProto(target);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdAppStamper(prop, cid, rec) {
      if (isColdChromeDeferActive()) {
        const s = getColdFeedSets();
        if (s.appDeferSlots.has(prop) || s.appDeferCids.has(cid)) {
          return deferColdChromeSlot(this, prop, cid, rec, origApply);
        }
      }
      return origApply.apply(this, arguments);
    });
  }

  function primeColdAppInstance(ctrl) {
    if (!ctrl || !isColdChromeDeferActive() || !isObj(ctrl.stampDom)) return;
    const sd = ctrl.stampDom;
    const s = getColdFeedSets();
    for (const prop of Object.keys(sd)) {
      const slot = sd[prop];
      if (!isObj(slot)) continue;
      if (s.appDeferSlots.has(prop) || s.appDeferCids.has(slot.id) || s.appDeferCids.has(slot.container)) {
        primeColdChromeSlot(ctrl, prop);
      }
    }
  }

  function primeHeroContainerInstance(ctrl) {
    if (!ctrl || !isColdHeroStampActive() || !isObj(ctrl.stampDom)) return;
    const sd = ctrl.stampDom;
    for (const prop of getColdFeedSets().heroPromoteSlots) {
      if (isObj(sd[prop])) coldFeedPromoteSlotPriority(ctrl, prop, promotedHeroSlots);
    }
  }

  const isTrimPayloadEnabled = () => Boolean(config.enabled && (config.trimWatchPayload || config.trimPayloads));

  const wrapColdHeroDataChanged = (target) => {
    wrapMethod(target, 'dataChanged', (orig) => function hyperColdHeroDataChanged() {
      if (!isColdHeroStampActive()) return orig.apply(this, arguments);
      return runWithColdHeroBoost(() => orig.apply(this, arguments));
    });
  };

  function applyBrowseProto(target) {
    wrapColdHeroDataChanged(target);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperBrowseStamper(prop, cid, rec) {
      if (isTrimPayloadEnabled() && prop === 'data.survey') {
        coldFeedDeferSlotPriority(this, prop);
        return origApply.apply(this, arguments);
      }
      if (!isColdChromeDeferActive() && !isColdHeroStampActive()) return origApply.apply(this, arguments);
      const s = getColdFeedSets();
      if (isColdChromeDeferActive() && s.browseDeferSlots.has(prop)) {
        return deferColdChromeSlot(this, prop, cid, rec, origApply);
      }
      if (isColdHeroStampActive() && (s.heroPromoteSlots.has(prop) || s.heroPromoteCids.has(cid))) {
        coldFeedPromoteSlotPriority(this, prop, promotedHeroSlots);
      }
      return runWithColdHeroBoost(() => origApply.apply(this, arguments));
    });
  }

  function primeBrowseInstance(ctrl) {
    if (!ctrl || !config.enabled || !isObj(ctrl.stampDom)) return;
    if (isTrimPayloadEnabled() && ctrl.stampDom['data.survey']) coldFeedDeferSlotPriority(ctrl, 'data.survey');
    if (isColdChromeDeferActive()) {
      for (const prop of getColdFeedSets().browseDeferSlots) {
        if (isObj(ctrl.stampDom[prop])) primeColdChromeSlot(ctrl, prop);
      }
    }
    primeHeroContainerInstance(ctrl);
  }

  function applyTwoColBrowseProto(target) {
    wrapColdHeroDataChanged(target);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdTwoColStamper(prop, cid) {
      if (!isColdChromeDeferActive() && !isColdHeroStampActive()) return origApply.apply(this, arguments);
      if (isColdHeroStampActive()) {
        const s = getColdFeedSets();
        if (s.heroPromoteSlots.has(prop) || s.heroPromoteCids.has(cid)) {
          coldFeedPromoteSlotPriority(this, prop, promotedHeroSlots);
        }
      }
      return runWithColdHeroBoost(() => origApply.apply(this, arguments));
    });
  }

  function applyHeroCardProto(target) {
    wrapColdHeroDataChanged(target);
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdHeroCardStamper(prop, cid, rec) {
      if (!isColdChromeDeferActive() && !isColdHeroStampActive()) return origApply.apply(this, arguments);
      const s = getColdFeedSets();
      if (isColdChromeDeferActive() && (s.cardDeferSlots.has(prop) || s.cardDeferCids.has(cid))) {
        return deferColdChromeSlot(this, prop, cid, rec, origApply);
      }
      if (isColdHeroStampActive() && (s.heroPromoteSlots.has(prop) || s.heroPromoteCids.has(cid))) {
        coldFeedPromoteSlotPriority(this, prop, promotedHeroSlots);
      }
      return runWithColdHeroBoost(() => origApply.apply(this, arguments));
    });
  }

  function primeHeroCardInstance(ctrl) {
    if (!ctrl || !config.enabled || !isObj(ctrl.stampDom)) return;
    if (isColdChromeDeferActive()) {
      for (const prop of getColdFeedSets().cardDeferSlots) {
        if (isObj(ctrl.stampDom[prop])) primeColdChromeSlot(ctrl, prop);
      }
    }
    primeHeroContainerInstance(ctrl);
  }

  function applyRichGridProto(target) {
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperRichGridStamper(prop, cid, rec) {
      if (isTrimPayloadEnabled() && (prop === 'mastheadData' || cid === 'masthead-ad')) {
        coldFeedDeferSlotPriority(this, prop);
        return origApply.apply(this, arguments);
      }
      if (!isColdChromeDeferActive() && !isColdHeroStampActive()) return origApply.apply(this, arguments);
      const s = getColdFeedSets();
      if (isColdChromeDeferActive() && (s.gridHeaderSlots.has(prop) || s.gridHeaderCids.has(cid))) {
        return deferColdChromeSlot(this, prop, cid, rec, origApply);
      }
      if (isColdHeroStampActive() && (s.heroPromoteSlots.has(prop) || s.heroPromoteCids.has(cid))) {
        coldFeedPromoteSlotPriority(this, prop, promotedHeroSlots);
      }
      return runWithColdHeroBoost(() => origApply.apply(this, arguments));
    });

    wrapMethod(target, 'dataChanged', (orig) => function hyperColdRichGridDataChanged() {
      return tryConsumePreSlicedOrLiveSlice(this, 'richGrid', COLD_FEED_INITIAL_ITEMS, 10, orig, arguments);
    });
  }

  function primeRichGridInstance(ctrl) {
    if (!ctrl || !config.enabled || !isObj(ctrl.stampDom)) return;
    if (isTrimPayloadEnabled() && ctrl.stampDom.mastheadData) coldFeedDeferSlotPriority(ctrl, 'mastheadData');
    if (isColdChromeDeferActive()) {
      for (const prop of getColdFeedSets().gridHeaderSlots) {
        if (isObj(ctrl.stampDom[prop])) primeColdChromeSlot(ctrl, prop);
      }
    }
    primeHeroContainerInstance(ctrl);
  }

  const deferFeedTags = !isColdFeedRouteAtBoot;
  const deferAppTag = !isColdChromeRouteAtBoot;
  const deferLockupTag = !isColdFeedRouteAtBoot && !isColdWatchRouteAtBoot;
  patchWatchComponent('ytd-app', applyColdAppProto, primeColdAppInstance, deferAppTag);
  patchWatchComponent('ytd-browse', applyBrowseProto, primeBrowseInstance, deferFeedTags);
  patchWatchComponent('ytd-two-column-browse-results-renderer', applyTwoColBrowseProto, primeHeroContainerInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-grid-renderer', applyRichGridProto, primeRichGridInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-grid-row', applyHeroCardProto, primeHeroContainerInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-item-renderer', applyHeroCardProto, primeHeroCardInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-grid-media', applyHeroCardProto, primeHeroCardInstance, deferFeedTags);
  patchWatchComponent('yt-lockup-view-model', applyHeroCardProto, primeHeroCardInstance, deferLockupTag);

  if (isFn(poPatchPolymerTarget)) {
    registerColdPagePatches(ctx, {
      patchWatchComponent,
      wrapMethod,
      isColdHeroStampActive,
      isColdChromeDeferActive,
      runWithColdHeroBoost,
      deferColdChromeSlot,
      primeColdChromeSlot,
      promoteHeroSlot: (ctrl, prop) => coldFeedPromoteSlotPriority(ctrl, prop, promotedHeroSlots),
      primeHeroContainerInstance,
      applyHeroCardProto,
      primeHeroCardInstance,
      tryConsumePreSlicedOrLiveSlice,
      poEnsureWritableSlot,
      poPatchPolymerTarget,
    });
  }
}
