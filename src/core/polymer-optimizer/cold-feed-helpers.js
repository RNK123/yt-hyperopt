import { isFn, isObj } from '../dom-helpers.js';
import { COLD_PAGES_INITIAL_ITEMS } from './cold-pages.js';

export const COLD_FEED_INITIAL_ITEMS = COLD_PAGES_INITIAL_ITEMS;
export const COLD_FEED_SLICE_SIZE = 8;
export const COLD_FEED_SCROLL_DEFER_MS = 120;
export const COLD_FEED_HERO_POLL_MS = 25;
export const COLD_FEED_HERO_CAP_MS = 280;
export const COLD_CHROME_POST_DCL_CAP_MS = 350;
export const COLD_FEED_ORPHAN_GUARD_MS = 2500;
export const COLD_FEED_HIDDEN_DRAIN_MS = 1000;

let coldFeedSetsCache = null;
export function getColdFeedSets() {
  if (!coldFeedSetsCache) {
    coldFeedSetsCache = {
      heroPromoteSlots: new Set([
        'contents', 'tabs', 'primary', 'content', 'data.contents', 'data.tabs',
        'contentImage', 'metadata', 'thumbnail', 'details', 'lockupViewModel',
      ]),
      heroPromoteCids: new Set(['contents', 'tabs', 'primary', 'content', 'thumbnail', 'details', 'meta']),
      appDeferSlots: new Set([
        'popup', 'popupContainer',
        'miniplayer', 'miniplayerData', 'hotkeyDialog', 'hotkey-dialog',
        'footer', 'snackbar', 'toast', 'thirdPartyManager', 'mdx', 'popup-container',
      ]),
      appDeferCids: new Set(['popup', 'miniplayer', 'hotkey-dialog', 'footer', 'popup-container']),
      mediaAppDeferSlots: new Set(['guide', 'mini-guide', 'miniGuide']),
      mediaAppDeferCids: new Set(['guide', 'mini-guide']),
      gridHeaderSlots: new Set(['header', 'data.header', 'subHeader', 'topBanner', 'nudge', 'reflowHeader']),
      gridHeaderCids: new Set(['header', 'chips-wrapper', 'sub-header', 'top-banner']),
      browseDeferSlots: new Set(['data.alerts', 'data.microformat', 'alerts', 'microformat']),
      cardDeferSlots: new Set(['menu', 'thumbnailOverlays', 'hoverOverlays', 'inlinePlayback', 'movingThumbnail']),
      cardDeferCids: new Set(['menu', 'mouseover-overlay', 'hover-overlays']),
    };
  }
  return coldFeedSetsCache;
}

export const COLD_CHROME_WAKE_EVENTS = ['pointerdown', 'click', 'keydown'];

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

export function coldFeedSaveOrigSlot(ctrl, prop, slot) {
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

export function coldFeedDeferSlotPriority(ctrl, prop, saveOrig = false) {
  const slot = poEnsureWritableSlot(ctrl, prop, '__ythoColdClonedSlots');
  if (!slot) return null;
  if (saveOrig) coldFeedSaveOrigSlot(ctrl, prop, slot);
  slot.initialRenderPriority = 0;
  slot.renderPriority = 0;
  return slot;
}

export function coldFeedPromoteSlotPriority(ctrl, prop, promotedList = null) {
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

export function coldFeedRestoreSlotPriority(ctrl, prop, cid = null) {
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

export function coldFeedIsRenderableCard(item) {
  return Boolean(item && (item.richItemRenderer !== undefined || item.richGridRow !== undefined));
}

export function coldFeedSplitInitialContents(contents) {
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