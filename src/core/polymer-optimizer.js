import { PLAYER_EXCLUDE_SELECTOR, isFn, isMediaPath, isObj, isStr, onSharedEvent } from './dom-helpers.js';
import { installDeferredShortsSnap } from './polymer-optimizer/shorts-snap.js';

export * from './polymer-optimizer/watch-comments.js';
export * from './polymer-optimizer/cold-pages.js';
export * from './polymer-optimizer/cold-feed.js';
export { installDeferredWatchUi } from './polymer-optimizer/watch-ui.js';
export * from './polymer-optimizer/fullscreen.js';
export * from './polymer-optimizer/shorts-snap.js';

export function poMarkWrapped(fn) {
  try { fn.__ytHyperOptWrapped = true; } catch { try { Object.defineProperty(fn, '__ytHyperOptWrapped', { value: true }); } catch {} }
  return fn;
}

export function poMarkPatched(proto, markerKey = '__ytHyperOptPatched') {
  if (!proto || proto[markerKey]) return false;
  try { Object.defineProperty(proto, markerKey, { value: true, configurable: true }); } catch {}
  return true;
}

let poActiveWrapCollector = null;
export function poCollectWrappedMethods(fn) {
  const prev = poActiveWrapCollector;
  const collected = [];
  poActiveWrapCollector = collected;
  try { fn(); } finally { poActiveWrapCollector = prev; }
  return collected;
}

export function poWrapMethod(target, method, buildWrapper) {
  if (!isObj(target)) return;
  const orig = target[method];
  if (!isFn(orig)) return;
  if (orig.__ytHyperOptWrapped) { if (poActiveWrapCollector && !poActiveWrapCollector.includes(method)) poActiveWrapCollector.push(method); return; }
  const wrapped = poMarkWrapped(buildWrapper(orig));
  try { target[method] = wrapped; if (poActiveWrapCollector && !poActiveWrapCollector.includes(method)) poActiveWrapCollector.push(method); } catch {}
}

// Polymer.legacyOptimizations=true (watch.html) defers copying methods from ctor.generatedFrom onto ctor.prototype until _registered() runs on first instantiation.
export function poPatchPolymerTarget(ctor, applyToTarget, markerKey = '__ytHyperOptPatched') {
  const proto = ctor?.prototype;
  if (!poMarkPatched(proto, markerKey)) return;
  if (isObj(ctor.generatedFrom)) applyToTarget(ctor.generatedFrom);
  applyToTarget(proto);
  if (isFn(proto._registered)) {
    if (!Array.isArray(proto.__ythoRegCbs)) {
      const cbs = [applyToTarget];
      try { Object.defineProperty(proto, '__ythoRegCbs', { value: cbs, configurable: true }); } catch {}
      poWrapMethod(proto, '_registered', (origRegistered) => function hyperAfterRegistered() {
        const res = origRegistered.apply(this, arguments);
        for (let i = 0; i < cbs.length; i++) cbs[i](proto);
        return res;
      });
    } else proto.__ythoRegCbs.push(applyToTarget);
  }
}

export function poDeferAfterFsPolish(win, getUntil, instance, slotKey, invoke) {
  let state = instance[slotKey];
  if (!state) {
    state = { pending: false, invoke: null };
    try { Object.defineProperty(instance, slotKey, { value: state, configurable: true, writable: true }); } catch { instance[slotKey] = state; }
  }
  state.invoke = invoke;
  if (state.pending) return;
  state.pending = true;
  const scheduleTimer = isFn(win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
  const runAfterWindow = () => {
    const rem = getUntil() - Date.now();
    if (rem > 0) { scheduleTimer(runAfterWindow, rem); return; }
    const raf = isFn(win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : (cb) => scheduleTimer(cb, 0);
    raf(() => { state.pending = false; const fn = state.invoke; state.invoke = null; if (isFn(fn)) fn(); });
  };
  scheduleTimer(runAfterWindow, Math.max(0, getUntil() - Date.now()));
}

function dom2PoSetImgAttr(img, prop, attr, val) {
  img[prop] = val;
  if (!isFn(img.getAttribute) || img.getAttribute(attr) !== val) img.setAttribute?.(attr, val);
}

function poPickBestHeroThumbUrl(list, preloaded = null) {
  if (!Array.isArray(list) || list.length === 0) return '';
  let atLeast = '';
  let atLeastW = Infinity;
  let largest = '';
  let largestW = -1;
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const url = entry?.url;
    if (!isStr(url) || !url.startsWith('https://i.ytimg.com/')) continue;
    // Reuse the cold-preload URL so the preload is consumed instead of downloading a second size.
    if (preloaded && preloaded.has(url)) return url;
    const w = Number(entry.width) || 0;
    if (w >= 360 && w < atLeastW) { atLeastW = w; atLeast = url; }
    if (w > largestW) { largestW = w; largest = url; }
  }
  return atLeast || largest;
}

function poCollectPreloadedImages(doc) {
  const out = new Set();
  try {
    const links = isFn(doc?.querySelectorAll) ? doc.querySelectorAll('link[rel="preload"][as="image"]') : null;
    if (links) for (let i = 0; i < links.length; i++) if (links[i]?.href) out.add(links[i].href);
  } catch {}
  return out;
}

function poExtractThumbSources(hostEl) {
  if (!isObj(hostEl)) return null;
  const ctrl = hostEl.polymerController || hostEl.inst || null;
  const d = hostEl.data || ctrl?.data || null;
  if (isObj(d)) {
    const list =
      d.image?.sources ||
      d.sources ||
      d.thumbnails ||
      d.thumbnail?.thumbnails ||
      d.primaryThumbnail?.thumbnailViewModel?.image?.sources;
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const direct = hostEl.image?.sources || hostEl.sources || hostEl.thumbnail?.thumbnails || hostEl.thumbnails;
  if (Array.isArray(direct) && direct.length > 0) return direct;
  if (hostEl.tagName === 'YT-IMG-SHADOW') {
    const parent = hostEl.parentElement;
    const parentThumbs = parent?.data?.thumbnail?.thumbnails || parent?.parentElement?.data?.thumbnail?.thumbnails;
    if (Array.isArray(parentThumbs) && parentThumbs.length > 0) return parentThumbs;
  }
  return null;
}

function poIsThumbShadowHost(hostEl) {
  if (!hostEl || hostEl.tagName !== 'YT-IMG-SHADOW') return false;
  if (hostEl.parentElement !== undefined) {
    let el = hostEl.parentElement;
    for (let depth = 0; el && depth < 4; depth++) {
      if (el.tagName === 'YTD-THUMBNAIL' || el.id === 'thumbnail') return true;
      el = el.parentElement;
    }
    return false;
  }
  return Boolean(isFn(hostEl.closest) && hostEl.closest('ytd-thumbnail, a#thumbnail'));
}

const RIPPLE_METHODS = ['uiDownAction', 'downAction', 'simulateRipple', 'animate', 'addRipple', 'onDown_', 'onUp_', 'startAnimation', 'playAnimation'];
const LOTTIE_METHODS = ['play', 'load', 'loadAnimation', 'playSegments'];
const ROLLING_NUMBER_ANIM_METHODS = ['animate', 'animateTo', 'startAnimation', 'rollTo', 'animateRoll'];
const THUMB_IMAGE_METHODS = ['render', 'connectedCallback', 'attached', 'onDataChanged', 'updateImage_', 'loadImage', 'onComponentDataChanged'];
const THUMB_SECONDARY_SELECTOR = '#secondary, ytd-watch-next-secondary-results-renderer, ytd-comments, #comments';

export function installPolymerOptimizer(ctx) {
  const { win, doc, config, stats } = ctx;
  if (!win.customElements || !isFn(win.customElements.define)) return;

  let feedThumbCount = 0;
  let secondaryThumbCount = 0;
  let feedAvatarCount = 0;
  let secondaryAvatarCount = 0;
  let hasNavigated = false;
  const initPath = win.location?.pathname;
  let cachedIsMediaRoute = isMediaPath(initPath || '');

  onSharedEvent(win, 'yt-navigate-start', () => {
    hasNavigated = true;
    feedThumbCount = 0;
    secondaryThumbCount = 0;
    feedAvatarCount = 0;
    secondaryAvatarCount = 0;
    const p = win.location?.pathname;
    cachedIsMediaRoute = isMediaPath(p || '');
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', () => {
    const p = win.location?.pathname;
    cachedIsMediaRoute = isMediaPath(p || '');
  }, { passive: true });

  // Single-pass ancestor classification: 0 = feed, 1 = secondary, 2 = excluded (player)
  function classifyThumbContext(img, hostEl) {
    if (img.parentElement !== undefined || hostEl.parentElement !== undefined) {
      let el = img;
      let seenHost = el === hostEl;
      let sawPlayerWrapper = false;
      while (el) {
        if (el === hostEl) seenHost = true;
        const id = el.id;
        if (id) {
          if (id === 'movie_player' || id === 'shorts-player') return 2;
          if (id === 'secondary' || id === 'comments') return 1;
        }
        const tag = el.tagName;
        if (tag === 'YTD-WATCH-NEXT-SECONDARY-RESULTS-RENDERER' || tag === 'YTD-COMMENTS') {
          return 1;
        }
        if (
          tag === 'YTD-RICH-ITEM-RENDERER' ||
          tag === 'YTD-RICH-GRID-ROW' ||
          tag === 'YTD-RICH-GRID-RENDERER' ||
          tag === 'YTD-VIDEO-RENDERER' ||
          tag === 'YTD-GRID-VIDEO-RENDERER' ||
          tag === 'YTD-PLAYLIST-VIDEO-RENDERER' ||
          tag === 'YTD-CHANNEL-RENDERER' ||
          tag === 'YTD-PLAYLIST-RENDERER' ||
          tag === 'YTD-SHELF-RENDERER' ||
          tag === 'YTD-SEARCH' ||
          tag === 'YTD-CHANNEL-PAGE' ||
          tag === 'YTD-PLAYLIST-VIDEO-LIST-RENDERER' ||
          tag === 'YTD-WATCH-METADATA' ||
          tag === 'YTD-APP' ||
          tag === 'BODY' ||
          tag === 'HTML'
        ) {
          return 0;
        }
        if (
          sawPlayerWrapper &&
          (tag === 'YTD-REEL-VIDEO-RENDERER' || tag === 'YTD-REEL-VIDEO-RENDERER-COW')
        ) {
          return 2;
        }
        if (tag === 'DIV' || !tag) {
          const cls = el.className;
          if (isStr(cls) && cls.length > 0 && (cls.includes('player') || cls.includes('ytp-') || cls.includes('reel-video'))) {
            const cl = el.classList;
            if (cl) {
              if (
                cl.contains('html5-video-player') ||
                cl.contains('ytp-tooltip-bg') ||
                cl.contains('ytp-cued-thumbnail-overlay-image') ||
                cl.contains('reel-video-in-sequence-new')
              ) {
                return 2;
              }
              if (cl.contains('player-wrapper')) {
                sawPlayerWrapper = true;
              }
            }
          }
        }
        const next = el.parentElement;
        if (!next && !seenHost) {
          el = hostEl;
          seenHost = true;
          continue;
        }
        el = next;
      }
      return 0;
    }
    const excludeEl = isFn(img.closest) ? img : hostEl;
    if (isFn(excludeEl.closest) && excludeEl.closest(PLAYER_EXCLUDE_SELECTOR)) {
      return 2;
    }
    if (isFn(hostEl.closest) && hostEl.closest(THUMB_SECONDARY_SELECTOR)) {
      return 1;
    }
    return 0;
  }

  function eagerHydrateHeroThumb(hostEl, imgEl) {
    if (!config.enabled || !hostEl || hasNavigated || cachedIsMediaRoute || hostEl.__ythoHeroSrcHydrated || hostEl.__ythoHydrating) return;
    if (!hostEl.__ythoHeroFeedThumb) return;
    const img = imgEl || hostEl.img || hostEl.__ythoImgEl || hostEl.querySelector?.('img') || null;
    if (!img || img.isConnected === false) return;
    const curSrc = (isFn(img.getAttribute) ? img.getAttribute('src') : '') || img.src || '';
    if (curSrc && !curSrc.startsWith('data:')) {
      hostEl.__ythoHeroSrcHydrated = true;
      return;
    }
    if (isFn(hostEl.updateImage_)) {
      hostEl.__ythoHydrating = true;
      try {
        hostEl.updateImage_();
      } catch {} finally {
        hostEl.__ythoHydrating = false;
      }
      const afterSrc = (isFn(img.getAttribute) ? img.getAttribute('src') : '') || img.src || '';
      if (afterSrc && !afterSrc.startsWith('data:')) {
        hostEl.__ythoHeroSrcHydrated = true;
        return;
      }
    }
    const sources = poExtractThumbSources(hostEl);
    const preloaded =
      ctx.preloadedHeroUrls && ctx.preloadedHeroUrls.size > 0
        ? ctx.preloadedHeroUrls
        : poCollectPreloadedImages(doc);
    const url = poPickBestHeroThumbUrl(sources, preloaded);
    if (url) {
      dom2PoSetImgAttr(img, 'src', 'src', url);
      hostEl.__ythoHeroSrcHydrated = true;
    }
  }

  function applyThumbnailHints(hostEl, isAvatarHost = false) {
    if (!config.enabled || !hostEl) return false;
    if (hostEl.__ythoImgHinted) return true;
    if (hostEl.isConnected === false) return false;

    let img;
    if (hostEl.tagName === 'IMG') {
      img = hostEl;
    } else {
      img = hostEl.img || hostEl.__ythoImgEl || null;
      if (img && img.isConnected === false) {
        img = null;
        hostEl.__ythoImgEl = null;
      }
      if (!img) {
        const firstChild = hostEl.firstElementChild;
        if (firstChild && firstChild.tagName === 'IMG') {
          img = firstChild;
        } else {
          img = hostEl.querySelector?.('img') || null;
        }
        if (img) hostEl.__ythoImgEl = img;
      }
    }
    if (!img) return false;
    if (img.__ythoImgHinted) {
      hostEl.__ythoImgHinted = true;
      return true;
    }

    const ctxKind = classifyThumbContext(img, hostEl);
    img.__ythoImgHinted = true;
    hostEl.__ythoImgHinted = true;
    if (ctxKind === 2) return true;
    img.__ythoNonPlayer = true;

    if (!img.decoding || img.decoding === 'auto') {
      dom2PoSetImgAttr(img, 'decoding', 'decoding', 'async');
    }

    const effectiveAvatar = isAvatarHost && !poIsThumbShadowHost(hostEl);
    if (effectiveAvatar) {
      if (ctxKind === 1) {
        const idx = secondaryAvatarCount++;
        const lazyThreshold = cachedIsMediaRoute ? 2 : 4;
        if (idx >= lazyThreshold && (!img.loading || img.loading === 'auto')) {
          dom2PoSetImgAttr(img, 'loading', 'loading', 'lazy');
        }
        if (!img.complete) {
          dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'low');
        }
      } else {
        const idx = feedAvatarCount++;
        if (cachedIsMediaRoute && idx < 2) {
          if (!img.loading || img.loading === 'auto' || img.loading === 'lazy') {
            dom2PoSetImgAttr(img, 'loading', 'loading', 'eager');
          }
        } else if (idx >= (cachedIsMediaRoute ? 2 : 6)) {
          if (!img.loading || img.loading === 'auto') {
            dom2PoSetImgAttr(img, 'loading', 'loading', 'lazy');
          }
          if (!img.complete) {
            dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'low');
          }
        }
      }
    } else if (ctxKind === 1) {
      const idx = secondaryThumbCount++;
      if (cachedIsMediaRoute && idx < 4) {
        if (!img.loading || img.loading === 'auto' || img.loading === 'lazy') {
          dom2PoSetImgAttr(img, 'loading', 'loading', 'eager');
        }
      } else if (idx >= 6) {
        if (!img.loading || img.loading === 'auto') {
          dom2PoSetImgAttr(img, 'loading', 'loading', 'lazy');
        }
        if (!img.complete) {
          dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'low');
        }
      }
    } else {
      const idx = feedThumbCount++;
      if (idx < 6 && !cachedIsMediaRoute) {
        dom2PoSetImgAttr(img, 'loading', 'loading', 'eager');
        dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'high');
        hostEl.__ythoHeroFeedThumb = true;
        img.__ythoHeroFeedThumb = true;
      } else if (cachedIsMediaRoute && idx < 2) {
        if (!img.loading || img.loading === 'auto') {
          dom2PoSetImgAttr(img, 'loading', 'loading', 'eager');
        }
      } else if (idx >= 6) {
        if (!img.loading || img.loading === 'auto') {
          dom2PoSetImgAttr(img, 'loading', 'loading', 'lazy');
        }
        if (!img.complete) {
          dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'low');
        }
      }
    }
    ctx.onThumbnailImage?.(img);
    return true;
  }

  function buildImageMethodApplier(isAvatarHost) {
    return (target) => {
      for (let i = 0; i < THUMB_IMAGE_METHODS.length; i++) {
        poWrapMethod(target, THUMB_IMAGE_METHODS[i], (orig) => function hyperThumbHint() {
          if (this && this.__ythoImgHinted) {
            const res = orig.apply(this, arguments);
            if (this.__ythoHeroFeedThumb && !this.__ythoHeroSrcHydrated) {
              eagerHydrateHeroThumb(this, this.__ythoImgEl);
            }
            return res;
          }
          const hinted = applyThumbnailHints(this, isAvatarHost);
          const res = orig.apply(this, arguments);
          if (!hinted) applyThumbnailHints(this, isAvatarHost);
          if (this && this.__ythoHeroFeedThumb && !this.__ythoHeroSrcHydrated) {
            eagerHydrateHeroThumb(this, this.__ythoImgEl);
          }
          return res;
        });
      }
    };
  }
  const applyImageMethods = buildImageMethodApplier(false);
  const applyAvatarImageMethods = buildImageMethodApplier(true);

  function applyRippleMethods(target) {
    for (let i = 0; i < RIPPLE_METHODS.length; i++) {
      poWrapMethod(target, RIPPLE_METHODS[i], (orig) => function hyperRippleNoop() {
        if (config.enabled && config.disableRipples) {
          stats.ripplesNeutralized += 1;
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
  }

  function applyLottieMethods(target) {
    for (let i = 0; i < LOTTIE_METHODS.length; i++) {
      poWrapMethod(target, LOTTIE_METHODS[i], (orig) => function hyperLottieNoop() {
        if (config.enabled && config.disableHeavyTransitions) {
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
  }

  function applyRollingNumberMethods(target) {
    for (let i = 0; i < ROLLING_NUMBER_ANIM_METHODS.length; i++) {
      poWrapMethod(target, ROLLING_NUMBER_ANIM_METHODS[i], (orig) => function hyperRollingNoop(nextVal) {
        if (config.enabled && config.disableHeavyTransitions) {
          if (nextVal !== undefined && typeof nextVal !== 'object') {
            if (isFn(this?.setText)) {
              try { this.setText(String(nextVal)); } catch {}
            } else if (isFn(this?.updateText)) {
              try { this.updateText(String(nextVal)); } catch {}
            } else if (this && 'textContent' in this && !this.children?.length) {
              try { this.textContent = String(nextVal); } catch {}
            }
          }
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
    poWrapMethod(target, 'updateValue', (orig) => function hyperRollingInstantUpdate(val, animate) {
      if (config.enabled && config.disableHeavyTransitions) {
        if (typeof animate === 'boolean') return orig.call(this, val, false);
        if (isObj(this) && 'shouldAnimate' in this) {
          const prev = this.shouldAnimate;
          this.shouldAnimate = false;
          try { return orig.apply(this, arguments); } finally { this.shouldAnimate = prev; }
        }
      }
      return orig.apply(this, arguments);
    });
  }

  const ce = win.customElements;
  const hasWhenDefined = isFn(ce.whenDefined);

  const pendingTags = new Map();
  const extraTagPatches = new Map();

  if (hasWhenDefined) {
    // Patch via ce.get / ce.whenDefined directly — never wrap ce.define when whenDefined exists.
    const patchThumbCtor = (ctor) => poPatchPolymerTarget(ctor, applyImageMethods);
    const patchRippleCtor = (ctor) => poPatchPolymerTarget(ctor, applyRippleMethods);
    extraTagPatches.set('tp-yt-paper-ripple', patchRippleCtor);
    extraTagPatches.set('yt-touch-feedback-shape', patchRippleCtor);
    extraTagPatches.set('yt-interaction', patchRippleCtor);
    extraTagPatches.set('yt-image', patchThumbCtor);
    extraTagPatches.set('yt-thumbnail-view-model', patchThumbCtor);
    if (!cachedIsMediaRoute && doc?.readyState === 'loading') {
      const syncMap = ctx.__ythoColdThumbSyncPatches || (ctx.__ythoColdThumbSyncPatches = new Map());
      syncMap.set('yt-image', patchThumbCtor);
      syncMap.set('yt-thumbnail-view-model', patchThumbCtor);
      if (initPath && initPath !== '/') {
        syncMap.set('yt-img-shadow', (ctor) => poPatchPolymerTarget(ctor, applyAvatarImageMethods));
      }
    }
  } else {
    const patchRippleCtor = (ctor) => poPatchPolymerTarget(ctor, applyRippleMethods);
    pendingTags.set('tp-yt-paper-ripple', patchRippleCtor);
    extraTagPatches.set('yt-touch-feedback-shape', patchRippleCtor);
    extraTagPatches.set('yt-interaction', patchRippleCtor);
    pendingTags.set('yt-image', (ctor) => poPatchPolymerTarget(ctor, applyImageMethods));
    pendingTags.set('yt-thumbnail-view-model', (ctor) => poPatchPolymerTarget(ctor, applyImageMethods));
  }
  for (const tag of ['yt-img-shadow', 'yt-avatar-shape', 'yt-decorated-avatar-view-model']) {
    extraTagPatches.set(tag, (ctor) => poPatchPolymerTarget(ctor, applyAvatarImageMethods));
  }
  const patchLottieCtor = (ctor) => poPatchPolymerTarget(ctor, applyLottieMethods);
  extraTagPatches.set('yt-lottie-player', patchLottieCtor);
  extraTagPatches.set('lottie-player', patchLottieCtor);
  extraTagPatches.set('yt-animated-rolling-number', (ctor) => poPatchPolymerTarget(ctor, applyRollingNumberMethods));
  if (isFn(ce.get)) {
    for (const [tag, patch] of pendingTags) {
      const existing = ce.get(tag);
      if (existing) {
        patch(existing);
        pendingTags.delete(tag);
      }
    }
    for (const [tag, patch] of extraTagPatches) {
      const existing = ce.get(tag);
      if (existing) {
        patch(existing);
        extraTagPatches.delete(tag);
      }
    }
  }

  let extraFlushed = false;

  // Extra tags not yet defined when the define hook is removed are patched on
  // definition via whenDefined instead of keeping customElements.define hooked.
  function patchExtraTagsWhenDefined() {
    extraFlushed = true;
    if (extraTagPatches.size === 0 || !isFn(ce.whenDefined)) return;
    for (const [tag, patch] of extraTagPatches) {
      try {
        ce.whenDefined(tag).then(() => {
          const ctor = ce.get?.(tag);
          if (ctor) patch(ctor);
        }, () => {});
      } catch {}
    }
    extraTagPatches.clear();
  }

  ctx.__ythoRegPolyTag = (tag, patch, isPending = false) => {
    if (isFn(ce.get)) {
      const existing = ce.get(tag);
      if (existing) {
        patch(existing);
        return;
      }
    }
    if (!hasWhenDefined && isPending) {
      pendingTags.set(tag, patch);
      return;
    }
    if (extraFlushed && hasWhenDefined) {
      try {
        ce.whenDefined(tag).then(() => {
          const ctor = ce.get?.(tag);
          if (ctor) patch(ctor);
        }, () => {});
      } catch {}
      return;
    }
    extraTagPatches.set(tag, patch);
  };

  // In bundled core.js, shorts-snap.js lives in core-deferred.js so typeof is 'undefined';
  // in Node ESM unit tests, it is imported and registers onto the single pendingTags/extraTagPatches maps before hyperDefine installs.
  if (typeof installDeferredShortsSnap === 'function') {
    installDeferredShortsSnap(ctx);
  }

  if (pendingTags.size === 0) patchExtraTagsWhenDefined();

  if (pendingTags.size > 0) {
    const rawDefine = ce.define;
    const nativeDefine =
      isFn(rawDefine.bind)
        ? rawDefine.bind(ce)
        : (n, c, o) => (o !== undefined ? rawDefine.call(ce, n, c, o) : rawDefine.call(ce, n, c));
    const hadOwnDefine = Object.prototype.hasOwnProperty.call(ce, 'define');

    function maybeRestoreDefine() {
      if (pendingTags.size > 0 || ce.define !== hyperDefine) return;
      try {
        if (hadOwnDefine) {
          ce.define = rawDefine;
        } else {
          delete ce.define;
          if (ce.define !== rawDefine) {
            ce.define = rawDefine;
          }
        }
      } catch {
        // Ignore read-only define property
      }
      patchExtraTagsWhenDefined();
    }

    function hyperDefine(name, ctor, options) {
      const patch = pendingTags.get(name);
      if (patch !== undefined) {
        patch(ctor);
        pendingTags.delete(name);
        maybeRestoreDefine();
      } else if (extraTagPatches.has(name)) {
        const extraPatch = extraTagPatches.get(name);
        extraTagPatches.delete(name);
        extraPatch(ctor);
      }
      return options !== undefined ? nativeDefine(name, ctor, options) : nativeDefine(name, ctor);
    }

    ce.define = hyperDefine;
  }
}
