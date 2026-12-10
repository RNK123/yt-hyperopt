import { isFn, isMediaPath, isObj, onSharedEvent } from '../dom-helpers.js';

export const COLD_FEED_INITIAL_ITEMS = 8;
export const COLD_FEED_SLICE_SIZE = 8;
const COLD_FEED_SCROLL_DEFER_MS = 120;
const COLD_FEED_HERO_POLL_MS = 50;
const COLD_FEED_HERO_CAP_MS = 280;
const COLD_FEED_PATHS = new Set(['/', '/feed/subscriptions']);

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

function coldFeedDeferSlotPriority(ctrl, prop) {
  const slot = coldFeedEnsureWritableSlot(ctrl, prop);
  if (!slot) return;
  slot.initialRenderPriority = 0;
  slot.renderPriority = 0;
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

export function registerColdFeedPatches(ctx, patchWatchComponent, wrapMethod) {
  const { win, config } = ctx || {};
  let coldFeedSliceGen = 0;
  let coldFeedSliceRaf = null;
  let coldFeedSliceTimer = null;
  let coldFeedScrollActiveUntil = 0;
  let coldFeedNavigated = false;

  const cancelColdFeedSlice = () => {
    coldFeedSliceGen += 1;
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
      cancelColdFeedSlice();
    }, { passive: true });
    onSharedEvent(win, 'scroll', onColdFeedScroll, { passive: true });
    onSharedEvent(win, 'wheel', onColdFeedScroll, { passive: true });
  }

  function scheduleColdFeedPump(self, host, queue, targetId, myGen) {
    const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
    if (!isFn(raf)) return;
    const st = ctx?.natives?.setTimeout || win?.setTimeout || setTimeout;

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
      if (queue.length > 0 && myGen === coldFeedSliceGen) {
        coldFeedSliceRaf = raf(pumpNext);
      }
    };

    const hasHeroQuery = Boolean(isFn(host?.querySelector) && isFn(host?.querySelectorAll) && isFn(st));
    if (!hasHeroQuery) {
      // Wait two animation frames so initial 8-card cold paint completes first.
      coldFeedSliceRaf = raf(() => {
        coldFeedSliceRaf = null;
        if (myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
        if (host && host.isConnected === false) return;
        coldFeedSliceRaf = raf(pumpNext);
      });
      return;
    }

    const startedAt = Date.now();
    const isHeroReady = () => {
      if ((Number(win?.scrollY) || 0) > 40) return true;
      if (Date.now() - startedAt >= COLD_FEED_HERO_CAP_MS) return true;
      try {
        if (host.querySelectorAll('ytd-rich-item-renderer').length < 6) return false;
        const img = host.querySelector('ytd-rich-item-renderer img');
        return Boolean(img && img.complete && (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0));
      } catch {
        return true;
      }
    };
    const waitHeroOrCap = () => {
      coldFeedSliceTimer = null;
      if (myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
      if (host && host.isConnected === false) return;
      if (isHeroReady()) {
        coldFeedSliceRaf = raf(pumpNext);
        return;
      }
      const rem = COLD_FEED_HERO_CAP_MS - (Date.now() - startedAt);
      coldFeedSliceTimer = st(waitHeroOrCap, Math.max(16, Math.min(COLD_FEED_HERO_POLL_MS, rem)));
    };
    coldFeedSliceRaf = raf(() => {
      coldFeedSliceRaf = null;
      if (myGen !== coldFeedSliceGen || !config.enabled || queue.length === 0) return;
      if (host && host.isConnected === false) return;
      if (isHeroReady()) {
        coldFeedSliceRaf = raf(pumpNext);
      } else {
        coldFeedSliceTimer = st(waitHeroOrCap, COLD_FEED_HERO_POLL_MS);
      }
    });
  }

  function applyBrowseProto(target) {
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperBrowseStamper(prop) {
      if (config.enabled && config.trimPayloads && prop === 'data.survey') {
        coldFeedDeferSlotPriority(this, prop);
      }
      return origApply.apply(this, arguments);
    });
  }

  function primeBrowseInstance(ctrl) {
    if (!ctrl || !config.enabled || !config.trimPayloads || !isObj(ctrl.stampDom)) return;
    if (ctrl.stampDom['data.survey']) coldFeedDeferSlotPriority(ctrl, 'data.survey');
  }

  function applyRichGridProto(target) {
    wrapMethod(target, 'rendererStamperApplyChangeRecord_', (origApply) => function hyperRichGridStamper(prop, cid) {
      if (config.enabled && config.trimPayloads && (prop === 'mastheadData' || cid === 'masthead-ad')) {
        coldFeedDeferSlotPriority(this, prop);
      }
      return origApply.apply(this, arguments);
    });

    wrapMethod(target, 'dataChanged', (orig) => function hyperColdRichGridDataChanged() {
      const raf = ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame;
      if (
        !this.__ythoColdSliced &&
        !coldFeedNavigated &&
        config.enabled &&
        config.instantWatchPaint &&
        COLD_FEED_PATHS.has(win?.location?.pathname || '') &&
        Array.isArray(this.data?.contents) &&
        this.data.contents.length > 10 &&
        (isFn(this.push) || isFn(this.handleAppendContinuationItemsAction)) &&
        isFn(raf)
      ) {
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
            return orig.apply(this, arguments);
          }
          const args = Array.from(arguments);
          if (args.length > 0 && args[0] === origData) args[0] = slicedData;
          const res = orig.apply(this, args);
          const host = this.hostElement || this;
          scheduleColdFeedPump(this, host, tail, origData.targetId || null, coldFeedSliceGen);
          return res;
        }
      }
      return orig.apply(this, arguments);
    });
  }

  function primeRichGridInstance(ctrl) {
    if (!ctrl || !config.enabled || !config.trimPayloads || !isObj(ctrl.stampDom)) return;
    if (ctrl.stampDom.mastheadData) coldFeedDeferSlotPriority(ctrl, 'mastheadData');
  }

  const deferFeedTags = isMediaPath(win?.location?.pathname || '');
  patchWatchComponent('ytd-browse', applyBrowseProto, primeBrowseInstance, deferFeedTags);
  patchWatchComponent('ytd-rich-grid-renderer', applyRichGridProto, primeRichGridInstance, deferFeedTags);
}
