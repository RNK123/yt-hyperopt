import { isFn, isObj, onSharedEvent } from '../dom-helpers.js';
import { extractDeferredHomeRichGridItems } from '../payload-trimmer/feed-ads.js';

const COLD_FEED_INITIAL_ITEMS = 6;
const COLD_FEED_SLICE_SIZE = 8;
const COLD_FEED_SCROLL_DEFER_MS = 120;
const COLD_FEED_HERO_POLL_MS = 25;
const COLD_FEED_HERO_CAP_MS = 280;
const COLD_CHROME_POST_DCL_CAP_MS = 350;
const COLD_FEED_ORPHAN_GUARD_MS = 2500;
const COLD_FEED_HIDDEN_DRAIN_MS = 1000;
const isColdFeedPath = (p) => p === '/' || p === '/feed/subscriptions';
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
const COLD_HERO_IMG_SELECTOR =
  'ytd-rich-item-renderer a#thumbnail img, ytd-rich-item-renderer yt-thumbnail-view-model img, ytd-rich-item-renderer img.ytCoreImageHost, ytd-rich-item-renderer img';
const COLD_CHROME_WAKE_EVENTS = ['pointerdown', 'click', 'keydown'];

function coldFeedHasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

function coldFeedEnsureWritableSlot(ctrl, prop) {
  const sd = ctrl?.stampDom;
  if (!isObj(sd) || !isObj(sd[prop])) return null;
  if (!coldFeedHasOwn(ctrl, 'stampDom')) {
    try { ctrl.stampDom = { ...sd }; } catch { return sd[prop]; }
  }
  if (!ctrl.__ythoColdClonedSlots) ctrl.__ythoColdClonedSlots = Object.create(null);
  if (!ctrl.__ythoColdClonedSlots[prop]) {
    ctrl.stampDom[prop] = { ...ctrl.stampDom[prop] };
    ctrl.__ythoColdClonedSlots[prop] = true;
  }
  return ctrl.stampDom[prop];
}

function coldFeedSaveOrigSlot(ctrl, prop, slot) {
  if (!ctrl || !slot) return;
  if (!ctrl.__ythoColdOrigSlots) ctrl.__ythoColdOrigSlots = Object.create(null);
  if (ctrl.__ythoColdOrigSlots[prop]) return;
  ctrl.__ythoColdOrigSlots[prop] = {
    hasInit: coldFeedHasOwn(slot, 'initialRenderPriority'),
    init: slot.initialRenderPriority,
    hasPrio: coldFeedHasOwn(slot, 'renderPriority'),
    prio: slot.renderPriority,
  };
}

function coldFeedResetRenderJob(ctrl, cid) {
  const map = ctrl?.renderJobsMap_;
  if (!map || !cid || !map[cid]) return;
  try { map[cid].cancel?.(); } catch {}
  delete map[cid];
}

function coldFeedDeferSlotPriority(ctrl, prop, saveOrig = false) {
  const slot = coldFeedEnsureWritableSlot(ctrl, prop);
  if (!slot) return null;
  if (saveOrig) coldFeedSaveOrigSlot(ctrl, prop, slot);
  slot.initialRenderPriority = 0;
  slot.renderPriority = 0;
  return slot;
}

function coldFeedPromoteSlotPriority(ctrl, prop, promotedList = null) {
  const slot = coldFeedEnsureWritableSlot(ctrl, prop);
  if (!slot) return null;
  coldFeedSaveOrigSlot(ctrl, prop, slot);
  if (promotedList && !ctrl.__ythoColdPromoted?.[prop]) {
    if (!ctrl.__ythoColdPromoted) ctrl.__ythoColdPromoted = Object.create(null);
    ctrl.__ythoColdPromoted[prop] = true;
    promotedList.push({ ctrl, prop });
  }
  slot.initialRenderPriority = 4;
  slot.renderPriority = 4;
  return slot;
}

function coldFeedRestoreSlotPriority(ctrl, prop, cid = null) {
  const slot = coldFeedEnsureWritableSlot(ctrl, prop);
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
  if (cid) coldFeedResetRenderJob(ctrl, cid);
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

export function registerColdFeedPatches(ctx, patchWatchComponent, wrapMethod, watchUiApplyAppProto = null) {
  const { win, doc, config } = ctx || {};
  const initPath = win?.location?.pathname || '';
  const isColdFeedRouteAtBoot = isColdFeedPath(initPath);
  const isColdWatchRouteAtBoot = initPath === '/watch' || initPath.startsWith('/live/');
  const isColdChromeRouteAtBoot = isColdFeedRouteAtBoot || isColdWatchRouteAtBoot;
  const isColdChromePath = (p) => isColdFeedPath(p) || p === '/watch' || p.startsWith('/live/');
  let coldFeedSliceGen = 0;
  let coldFeedSliceRaf = null;
  let coldFeedSliceTimer = null;
  let coldFeedScrollActiveUntil = 0;
  let coldFeedNavigated = false;
  let coldHeroBoostActive = isColdFeedRouteAtBoot && doc?.readyState === 'loading';
  let coldChromeDeferActive = isColdChromeRouteAtBoot && doc?.readyState === 'loading';
  let coldChromeSafetyTimer = null;
  let coldChromeRestoreRaf = null;
  let heroImgCleanup = null;
  const preSlicedRichGrids = new WeakMap();
  let pendingColdHomeTail = null;
  let lastRichGrid = null;
  let activePump = null;
  const promotedHeroSlots = [];
  const primedDeferredChrome = [];
  const deferredChromeMap = new Map();

  const isColdHeroStampActive = () =>
    Boolean(
      coldHeroBoostActive &&
      !coldFeedNavigated &&
      config.enabled &&
      (config.instantWatchPaint || config.warpHydrationBoost) &&
      isColdFeedPath(win?.location?.pathname || '') &&
      (!isFn(ctx?.isColdFeedBoostActive) || ctx.isColdFeedBoostActive())
    );

  const isColdChromeDeferActive = () =>
    Boolean(
      coldChromeDeferActive &&
      !coldFeedNavigated &&
      config.enabled &&
      config.instantWatchPaint &&
      isColdChromePath(win?.location?.pathname || '')
    );

  const runWithColdHeroBoost = (fn) => {
    if (isColdHeroStampActive() && isFn(ctx?.runWithWatchPageDataUpdate)) {
      return ctx.runWithWatchPageDataUpdate(fn);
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
    coldFeedResetRenderJob(ctrl, resolvedCid);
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
    if (cid) coldFeedResetRenderJob(ctrl, cid);
    primedDeferredChrome.push({ ctrl, prop, cid });
  };

  const cancelColdFeedSlice = () => {
    coldFeedSliceGen += 1;
    if (heroImgCleanup) {
      heroImgCleanup();
      heroImgCleanup = null;
    }
    if (coldFeedSliceRaf !== null) {
      try { (ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame)?.(coldFeedSliceRaf); } catch {}
      coldFeedSliceRaf = null;
    }
    if (coldFeedSliceTimer !== null) {
      try { (ctx?.natives?.clearTimeout || clearTimeout)(coldFeedSliceTimer); } catch {}
      coldFeedSliceTimer = null;
    }
  };

  const onColdFeedScroll = () => {
    coldFeedScrollActiveUntil = Date.now() + COLD_FEED_SCROLL_DEFER_MS;
  };

  if (isFn(win?.addEventListener)) {
    onSharedEvent(win, 'yt-navigate-start', () => {
      coldFeedNavigated = true;
      restoreOrphanTail(pendingColdHomeTail);
      pendingColdHomeTail = null;
      if (activePump && activePump.queue.length > 0) {
        // Keep cached/back-nav data lossless: write unpumped tail straight into the data array.
        const arr = activePump.self?.data?.contents;
        if (Array.isArray(arr)) arr.push(...activePump.queue);
        activePump.queue.length = 0;
      }
      activePump = null;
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

  // Safety net: if the grid never consumed the pre-sliced tail, re-pump it or restore the array.
  function armOrphanTailGuard(entry) {
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    if (!isFn(st)) return;
    st(() => {
      if (entry.consumed || coldFeedNavigated || entry.deferred.length === 0) return;
      const g = lastRichGrid;
      if (g && isObj(g.data) && g.data.contents === entry.contents && (isFn(g.push) || isFn(g.handleAppendContinuationItemsAction))) {
        entry.consumed = true;
        if (pendingColdHomeTail === entry) pendingColdHomeTail = null;
        scheduleColdFeedPump(g, g.hostElement || g, entry.deferred, g.data?.targetId || entry.targetId || null, coldFeedSliceGen);
        return;
      }
      restoreOrphanTail(entry);
      if (pendingColdHomeTail === entry) pendingColdHomeTail = null;
    }, COLD_FEED_ORPHAN_GUARD_MS);
  }

  if (isObj(ctx)) {
    ctx.onColdHomeInitialData = (initialData) => {
      if (
        coldFeedNavigated ||
        !config.enabled ||
        !config.instantWatchPaint ||
        !isColdFeedPath(win?.location?.pathname || '')
      ) {
        return null;
      }
      const plan = extractDeferredHomeRichGridItems(initialData, COLD_FEED_INITIAL_ITEMS);
      if (!plan || !plan.deferred.length) return null;
      const movedConts = [];
      while (
        plan.contents.length > 0 &&
        plan.contents[plan.contents.length - 1]?.continuationItemRenderer !== undefined
      ) {
        movedConts.unshift(plan.contents.pop());
      }
      if (movedConts.length > 0) plan.deferred.push(...movedConts);
      const entry = {
        deferred: plan.deferred,
        contents: plan.contents,
        targetId: plan.richGrid?.targetId || null,
        consumed: false,
      };
      preSlicedRichGrids.set(plan.richGrid, entry);
      pendingColdHomeTail = entry;
      armOrphanTailGuard(entry);
      return plan;
    };
  }

  function scheduleColdFeedPump(self, host, queue, targetId, myGen) {
    const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
    if (!isFn(raf)) return;
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;
    const ct = ctx?.natives?.clearTimeout || clearTimeout;

    const onHeroDone = () => {
      disarmColdHeroBoost();
      ctx?.releaseColdHomeGate?.();
      scheduleDeferredChromeRestore();
    };

    activePump = { self, queue };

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
                  args: [{ appendContinuationItemsAction: appendCmd }, host],
                },
              }));
            }
          } catch {}
        }
      }
    };

    const pumpNext = () => {
      coldFeedSliceRaf = null;
      if (myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
      if (host && host.isConnected === false) return;
      const scrollRem = coldFeedScrollActiveUntil - Date.now();
      if (scrollRem > 0 && isFn(st)) {
        coldFeedSliceTimer = st(() => {
          coldFeedSliceTimer = null;
          if (myGen === coldFeedSliceGen && queue.length > 0) coldFeedSliceRaf = raf(pumpNext);
        }, Math.min(COLD_FEED_SCROLL_DEFER_MS, scrollRem));
        return;
      }
      appendChunk();
      if (queue.length > 0 && myGen === coldFeedSliceGen) {
        coldFeedSliceRaf = raf(pumpNext);
      }
    };

    // Background tabs throttle rAF: drain via timer so cards 7+ and the continuation are never lost.
    if (doc?.hidden === true && isFn(st)) {
      st(() => {
        if (doc.hidden !== true) return;
        while (myGen === coldFeedSliceGen && config.enabled && queue.length > 0 && (!host || host.isConnected !== false)) {
          appendChunk();
        }
      }, COLD_FEED_HIDDEN_DRAIN_MS);
    }

    const hasHeroQuery = Boolean(isFn(host?.querySelector) && isFn(host?.querySelectorAll) && isFn(st));
    if (!hasHeroQuery) {
      // Wait two animation frames so initial 6-card cold paint completes first.
      coldFeedSliceRaf = raf(() => {
        coldFeedSliceRaf = null;
        if (myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
        if (host && host.isConnected === false) return;
        onHeroDone();
        coldFeedSliceRaf = raf(pumpNext);
      });
      return;
    }

    let pumpStarted = false;
    let boundHeroImg = null;
    const clearHeroImgListener = () => {
      if (heroImgCleanup) {
        heroImgCleanup();
        heroImgCleanup = null;
      }
      boundHeroImg = null;
    };

    const startPump = () => {
      if (pumpStarted || myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
      if (host && host.isConnected === false) return;
      pumpStarted = true;
      clearHeroImgListener();
      if (coldFeedSliceTimer !== null) {
        try { ct(coldFeedSliceTimer); } catch {}
        coldFeedSliceTimer = null;
      }
      onHeroDone();
      coldFeedSliceRaf = raf(pumpNext);
    };

    const bindHeroImgListener = () => {
      if (pumpStarted) return;
      try {
        const img = host.querySelector(COLD_HERO_IMG_SELECTOR);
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
    const isHeroReady = () => {
      if ((Number(win?.scrollY) || 0) > 40) return true;
      if (Date.now() - startedAt >= COLD_FEED_HERO_CAP_MS) return true;
      try {
        if (host.querySelectorAll('ytd-rich-item-renderer').length < COLD_FEED_INITIAL_ITEMS) return false;
        const img = host.querySelector(COLD_HERO_IMG_SELECTOR);
        return Boolean(img && img.complete && (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0));
      } catch {
        return true;
      }
    };
    const waitHeroOrCap = () => {
      coldFeedSliceTimer = null;
      if (pumpStarted || myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
      if (host && host.isConnected === false) return;
      if (isHeroReady()) {
        startPump();
        return;
      }
      bindHeroImgListener();
      if (pumpStarted) return;
      const rem = COLD_FEED_HERO_CAP_MS - (Date.now() - startedAt);
      coldFeedSliceTimer = st(waitHeroOrCap, Math.max(16, Math.min(COLD_FEED_HERO_POLL_MS, rem)));
    };
    coldFeedSliceRaf = raf(() => {
      coldFeedSliceRaf = null;
      if (pumpStarted || myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
      if (host && host.isConnected === false) return;
      if (isHeroReady()) {
        startPump();
      } else {
        bindHeroImgListener();
        if (!pumpStarted) coldFeedSliceTimer = st(waitHeroOrCap, COLD_FEED_HERO_POLL_MS);
      }
    });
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

  function applyBrowseProto(target) {
    wrapMethod(target, 'dataChanged', (orig) => function hyperColdBrowseDataChanged() {
      return runWithColdHeroBoost(() => orig.apply(this, arguments));
    });
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperBrowseStamper(prop, cid, rec) {
      if (isTrimPayloadEnabled() && prop === 'data.survey') {
        coldFeedDeferSlotPriority(this, prop);
        return origApply.apply(this, arguments);
      }
      const s = getColdFeedSets();
      if (isColdChromeDeferActive() && s.browseDeferSlots.has(prop)) {
        return deferColdChromeSlot(this, prop, cid, rec, origApply);
      }
      if (isColdHeroStampActive() && (s.heroPromoteSlots.has(prop) || s.heroPromoteCids.has(cid))) {
        coldFeedPromoteSlotPriority(this, prop, promotedHeroSlots);
        return runWithColdHeroBoost(() => origApply.apply(this, arguments));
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
    wrapMethod(target, 'dataChanged', (orig) => function hyperColdTwoColDataChanged() {
      return runWithColdHeroBoost(() => orig.apply(this, arguments));
    });
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdTwoColStamper(prop, cid) {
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
    wrapMethod(target, 'dataChanged', (orig) => function hyperColdHeroCardDataChanged() {
      return runWithColdHeroBoost(() => orig.apply(this, arguments));
    });
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperColdHeroCardStamper(prop, cid, rec) {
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
      lastRichGrid = this;
      const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
      const canSlice =
        !this.__ythoColdSliced &&
        !coldFeedNavigated &&
        config.enabled &&
        config.instantWatchPaint &&
        isColdFeedPath(win?.location?.pathname || '') &&
        Array.isArray(this.data?.contents) &&
        (isFn(this.push) || isFn(this.handleAppendContinuationItemsAction)) &&
        isFn(raf);

      if (canSlice) {
        let preEntry = (isObj(this.data) && preSlicedRichGrids.get(this.data)) || null;
        if (
          !preEntry &&
          pendingColdHomeTail &&
          !pendingColdHomeTail.consumed &&
          this.data.contents.length > 0 &&
          this.data.contents.length <= COLD_FEED_INITIAL_ITEMS + 2
        ) {
          preEntry = pendingColdHomeTail;
        }
        if (preEntry && !preEntry.consumed && preEntry.deferred.length > 0) {
          preEntry.consumed = true;
          if (pendingColdHomeTail === preEntry) pendingColdHomeTail = null;
          this.__ythoColdSliced = true;
          const res = runWithColdHeroBoost(() => orig.apply(this, arguments));
          const host = this.hostElement || this;
          scheduleColdFeedPump(this, host, preEntry.deferred, this.data?.targetId || preEntry.targetId || null, coldFeedSliceGen);
          return res;
        }

        if (this.data.contents.length > 10) {
          this.__ythoColdSliced = true;
          const origData = this.data;
          const { head, tail } = coldFeedSplitInitialContents(origData.contents);
          if (head.length > 0 && tail.length > 0) {
            const slicedData = { ...origData, contents: head };
            try {
              if (isObj(this.__data) && this.__data.data === origData) {
                this.__data.data = slicedData;
              } else {
                this.data = slicedData;
              }
            } catch {
              return runWithColdHeroBoost(() => orig.apply(this, arguments));
            }
            const args = Array.from(arguments);
            if (args.length > 0 && args[0] === origData) args[0] = slicedData;
            const res = runWithColdHeroBoost(() => orig.apply(this, args));
            const host = this.hostElement || this;
            scheduleColdFeedPump(this, host, tail, origData.targetId || null, coldFeedSliceGen);
            return res;
          }
        }
      }
      return runWithColdHeroBoost(() => orig.apply(this, arguments));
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
  patchWatchComponent('ytd-app', applyColdAppProto, primeColdAppInstance, deferAppTag);
  patchWatchComponent('ytd-browse', applyBrowseProto, primeBrowseInstance, deferFeedTags);
  patchWatchComponent('ytd-two-column-browse-results-renderer', applyTwoColBrowseProto, primeHeroContainerInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-grid-renderer', applyRichGridProto, primeRichGridInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-grid-row', applyHeroCardProto, primeHeroContainerInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-item-renderer', applyHeroCardProto, primeHeroCardInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-grid-media', applyHeroCardProto, primeHeroCardInstance, deferFeedTags);
  patchWatchComponent('yt-lockup-view-model', applyHeroCardProto, primeHeroCardInstance, deferFeedTags);
}
