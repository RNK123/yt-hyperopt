import { isFn, isObj } from './primitives.js';

export function isDocumentFullscreen(doc) {
  return Boolean(doc && (doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement));
}

export function isEditableTarget(target) {
  const tag = target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const ice = target?.isContentEditable;
  if (ice !== undefined) return Boolean(ice);
  return Boolean(target?.closest?.('[contenteditable="true"]'));
}

const sharedEventHubs = new WeakMap();

export function onSharedEvent(target, type, fn, opts) {
  if (!target || !isFn(target.addEventListener) || !isFn(fn)) {
    return () => {};
  }
  const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
  const passive = typeof opts === 'object' && opts !== null && opts.passive !== undefined ? Boolean(opts.passive) : true;
  const key = `${type}\0${capture ? 1 : 0}\0${passive ? 1 : 0}`;

  let map = sharedEventHubs.get(target);
  if (!map) {
    map = new Map();
    sharedEventHubs.set(target, map);
  }
  let entry = map.get(key);
  if (!entry) {
    const entryObj = {
      listeners: [],
      dispatching: 0,
      dispatcher: null,
      nativeOpts: typeof opts === 'boolean' ? opts : { capture, passive },
    };
    const dispatcher = (ev) => {
      const list = entryObj.listeners;
      const len = list.length;
      if (len === 1) {
        try { list[0](ev); } catch {}
        return;
      }
      entryObj.dispatching += 1;
      try {
        for (let i = 0; i < len; i++) {
          try { list[i](ev); } catch {}
        }
      } finally {
        entryObj.dispatching -= 1;
      }
    };
    entryObj.dispatcher = dispatcher;
    target.addEventListener(type, dispatcher, entryObj.nativeOpts);
    entry = entryObj;
    map.set(key, entry);
  }
  if (!entry.listeners.includes(fn)) {
    if (entry.dispatching > 0) entry.listeners = entry.listeners.slice();
    entry.listeners.push(fn);
  }

  let disposed = false;
  return function disposeSharedEvent() {
    if (disposed) return;
    disposed = true;
    const idx = entry.listeners.indexOf(fn);
    if (idx !== -1) {
      if (entry.dispatching > 0) {
        const next = entry.listeners.slice();
        next.splice(idx, 1);
        entry.listeners = next;
      } else {
        entry.listeners.splice(idx, 1);
      }
    }
    if (entry.listeners.length === 0 && map.get(key) === entry) {
      map.delete(key);
      target.removeEventListener?.(type, entry.dispatcher, entry.nativeOpts);
    }
  };
}

export function runWhenDomReady(ctx, fn) {
  if (!isFn(fn)) return;
  if (isFn(ctx?.onDomReady)) {
    ctx.onDomReady(fn);
  } else if (ctx?.doc?.readyState === 'loading' && isFn(ctx.doc.addEventListener)) {
    ctx.doc.addEventListener('DOMContentLoaded', fn, { once: true });
  } else {
    fn();
  }
}

export function hookWindowObjectProp(win, prop, callback, options = {}) {
  if (!win || !prop || !isFn(callback)) return;
  const {
    onExisting = true,
    isReady = (v) => Boolean(isObj(v)),
  } = options || {};

  let existing;
  try { existing = win[prop]; } catch { return; }

  if (isReady(existing)) {
    if (onExisting) {
      try { callback(existing); } catch {}
    }
    return;
  }

  try {
    const desc = Object.getOwnPropertyDescriptor(win, prop);
    if (desc) {
      if (desc.set && Array.isArray(desc.set.__ythoCallbacks)) {
        desc.set.__ythoCallbacks.push(callback);
        return;
      }
      if (!desc.configurable) return;
    }
    const callbacks = [callback];
    const prevGet = desc?.get;
    const prevSet = desc?.set;
    let currentVal = existing;
    const setter = function ythoWindowPropSet(val) {
      currentVal = val;
      if (!isReady(val)) {
        if (prevSet) prevSet.call(win, val);
        return;
      }
      if (prevSet) {
        prevSet.call(win, val);
        try {
          if (Object.getOwnPropertyDescriptor(win, prop)?.set === setter) {
            Object.defineProperty(win, prop, { get: prevGet, set: prevSet, configurable: true, enumerable: desc.enumerable });
          }
        } catch {}
      } else {
        try {
          Object.defineProperty(win, prop, { value: val, writable: true, configurable: true, enumerable: true });
        } catch {}
      }
      const list = callbacks.splice(0, callbacks.length);
      for (let i = 0; i < list.length; i++) {
        try { list[i](val); } catch {}
      }
    };
    setter.__ythoCallbacks = callbacks;
    Object.defineProperty(win, prop, {
      configurable: true,
      enumerable: true,
      get() { return prevGet ? prevGet.call(win) : currentVal; },
      set: setter,
    });
  } catch {}
}

const fullscreenHubs = new WeakMap();
const BASE_FS_POINTER_SELECTOR =
  '.ytp-fullscreen-button, #fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape';

function evIsFsRoutePath(p) {
  return p === '/watch' || p.startsWith('/shorts/') || p.startsWith('/live/');
}

function evCanTriggerFullscreen(doc) {
  if (isDocumentFullscreen(doc)) return true;
  const pathname = doc?.defaultView?.location?.pathname ?? doc?.location?.pathname;
  return typeof pathname !== 'string' || evIsFsRoutePath(pathname);
}

export function attachFullscreenListeners(doc, config, onChange, onIntent = null, extra = null) {
  if (!doc?.addEventListener) return () => {};
  const sub = {
    config,
    onChange,
    onIntent,
    skipPointer: Boolean(extra?.skipPointer || !isFn(onIntent)),
    extraPointerSelector: extra?.pointerSelector || null,
    extraKeyMatch: extra?.keyMatch || null,
  };

  let hub = fullscreenHubs.get(doc);
  if (!hub) {
    const opts = { capture: true, passive: true };
    const subscribers = new Set();
    let cachedMoviePlayer = null;

    const getCachedMoviePlayer = () => {
      if (cachedMoviePlayer && cachedMoviePlayer.isConnected !== false) return cachedMoviePlayer;
      cachedMoviePlayer = doc?.getElementById?.('movie_player') || null;
      return cachedMoviePlayer;
    };

    const isShortsPathname = () => {
      const p = doc?.defaultView?.location?.pathname ?? doc?.location?.pathname;
      return typeof p === 'string' && p.startsWith('/shorts/');
    };

    const rebuildPointerSelector = () => {
      const parts = [BASE_FS_POINTER_SELECTOR];
      for (const s of subscribers) {
        if (!s.skipPointer && s.extraPointerSelector && !parts.includes(s.extraPointerSelector)) {
          parts.push(s.extraPointerSelector);
        }
      }
      hub.hasExtraPointerSelector = parts.length > 1;
      hub.combinedPointerSelector = parts.join(', ');
    };

    const handleFsChange = () => {
      for (const s of subscribers) {
        if (s.config.enabled) s.onChange?.(1000);
      }
    };

    const handlePointerDown = (ev) => {
      if (!evCanTriggerFullscreen(doc)) return;
      const target = ev?.target;
      if (!target?.closest) return;
      let hasPointerSub = false;
      for (const s of subscribers) {
        if (s.config.enabled && !s.skipPointer) {
          hasPointerSub = true;
          break;
        }
      }
      if (!hasPointerSub) return;
      if (!hub.hasExtraPointerSelector && !isShortsPathname()) {
        const mp = getCachedMoviePlayer();
        if (mp && isFn(mp.contains) && !mp.contains(target)) return;
      }
      if (!target.closest(hub.combinedPointerSelector)) return;
      let fsMatch = hub.hasExtraPointerSelector ? undefined : true;
      let lastExtraSel = null;
      let lastExtraMatch = false;
      for (const s of subscribers) {
        if (!s.config.enabled || s.skipPointer) continue;
        if (fsMatch === undefined) {
          fsMatch = Boolean(target.closest(BASE_FS_POINTER_SELECTOR));
        }
        if (fsMatch) {
          s.onIntent?.(1500);
          continue;
        }
        const extraSel = s.extraPointerSelector;
        if (extraSel) {
          if (extraSel !== lastExtraSel) {
            lastExtraSel = extraSel;
            lastExtraMatch = Boolean(target.closest(extraSel));
          }
          if (lastExtraMatch) s.onIntent?.(1500);
        }
      }
    };

    const handleKeyDown = (ev) => {
      if (!ev || ev.ctrlKey || ev.altKey || ev.metaKey) return;
      let isBaseFsKey;
      let editable;
      for (const s of subscribers) {
        if (!s.config.enabled || !s.onIntent) continue;
        if (isBaseFsKey === undefined) {
          isBaseFsKey =
            ev.code === 'KeyF' ||
            ev.key === 'f' ||
            ev.key === 'F' ||
            ((ev.code === 'Escape' || ev.key === 'Escape') && isDocumentFullscreen(doc));
        }
        if (isBaseFsKey || s.extraKeyMatch?.(ev)) {
          if (editable === undefined) editable = isEditableTarget(ev.target);
          if (editable) return;
          s.onIntent(1500);
        }
      }
    };

    const handleDblClick = (ev) => {
      if (!evCanTriggerFullscreen(doc)) return;
      const t = ev?.target;
      if (!t?.closest) return;
      if (!isShortsPathname()) {
        const mp = getCachedMoviePlayer();
        if (mp && isFn(mp.contains) && !mp.contains(t)) return;
      }
      let matched;
      for (const s of subscribers) {
        if (!s.config.enabled || !s.onIntent) continue;
        if (matched === undefined) {
          matched = Boolean(
            t.closest('.html5-video-player') &&
            !t.closest('.ytp-chrome-bottom, .ytp-chrome-top, .ytp-popup')
          );
        }
        if (matched) s.onIntent(1500);
      }
    };

    const disposers = [
      onSharedEvent(doc, 'fullscreenchange', handleFsChange, opts),
      onSharedEvent(doc, 'webkitfullscreenchange', handleFsChange, opts),
      onSharedEvent(doc, 'mozfullscreenchange', handleFsChange, opts),
      onSharedEvent(doc, 'pointerdown', handlePointerDown, opts),
      onSharedEvent(doc, 'keydown', handleKeyDown, opts),
      onSharedEvent(doc, 'dblclick', handleDblClick, opts),
    ];

    hub = {
      subscribers,
      disposers,
      hasExtraPointerSelector: false,
      combinedPointerSelector: BASE_FS_POINTER_SELECTOR,
      rebuildPointerSelector,
    };
    fullscreenHubs.set(doc, hub);
  }

  hub.subscribers.add(sub);
  hub.rebuildPointerSelector();

  let disposed = false;
  return function disposeFullscreenListeners() {
    if (disposed) return;
    disposed = true;
    hub.subscribers.delete(sub);
    if (hub.subscribers.size === 0 && fullscreenHubs.get(doc) === hub) {
      fullscreenHubs.delete(doc);
      for (let i = 0; i < hub.disposers.length; i++) {
        hub.disposers[i]();
      }
    } else if (hub.subscribers.size > 0) {
      hub.rebuildPointerSelector();
    }
  };
}

const docRootWaiters = new WeakMap();

export function whenDocRootReady(doc, win, cb) {
  if (!doc || !isFn(cb)) return;
  if (doc.head || doc.documentElement) {
    cb();
    return;
  }
  let state = docRootWaiters.get(doc);
  if (state) {
    if (!state.callbacks.includes(cb)) state.callbacks.push(cb);
    return;
  }
  state = { callbacks: [cb], observer: null, flushed: false };
  docRootWaiters.set(doc, state);

  const cleanup = () => {
    state.flushed = true;
    docRootWaiters.delete(doc);
    if (state.observer) {
      try { state.observer.disconnect(); } catch {}
      state.observer = null;
    }
    doc.removeEventListener?.('readystatechange', flush);
    doc.removeEventListener?.('DOMContentLoaded', onDomContentLoaded);
  };

  const flush = () => {
    if (state.flushed || !(doc.head || doc.documentElement)) return;
    cleanup();
    const list = state.callbacks.splice(0, state.callbacks.length);
    for (let i = 0; i < list.length; i++) {
      try { list[i](); } catch {}
    }
  };

  const onDomContentLoaded = () => {
    if (state.flushed) return;
    if (doc.head || doc.documentElement) flush();
    else { state.callbacks.length = 0; cleanup(); }
  };

  if (isFn(win?.MutationObserver)) {
    try {
      const obs = new win.MutationObserver(flush);
      obs.observe(doc, { childList: true });
      state.observer = obs;
    } catch {}
  }
  doc.addEventListener?.('readystatechange', flush, { passive: true });
  doc.addEventListener?.('DOMContentLoaded', onDomContentLoaded, { passive: true, once: true });
}

const YTHO_CSS_ATTR_FLAGS = [
  ['data-ytho-enabled', 'enabled'], ['data-ytho-contain', 'cssContainment'],
  ['data-ytho-instant', 'instantWatchPaint'], ['data-ytho-notrans', 'disableHeavyTransitions'],
  ['data-ytho-noripples', 'disableRipples'], ['data-ytho-noblur', 'reduceBlurFilters'],
  ['data-ytho-noambient', 'disableAmbientMode'], ['data-ytho-cleanmenus', 'cleanMenus'],
  ['data-ytho-trim', 'trimWatchPayload'],
];

export function syncYthoCssAttributes(ctx) {
  const { win, doc, config } = ctx;
  const root = doc?.documentElement;
  if (!root) {
    if (doc && !doc.head) {
      if (!ctx.__ythoCssRetry) ctx.__ythoCssRetry = () => syncYthoCssAttributes(ctx);
      whenDocRootReady(doc, win, ctx.__ythoCssRetry);
    }
    return;
  }
  let mask = 0;
  if (config.enabled) {
    for (let i = 0; i < YTHO_CSS_ATTR_FLAGS.length; i++) {
      if (config[YTHO_CSS_ATTR_FLAGS[i][1]]) mask |= 1 << i;
    }
  }
  const prevMask = ctx.__ythoCssAttrMask;
  if (mask === prevMask) return;
  ctx.__ythoCssAttrMask = mask;
  for (let i = 0; i < YTHO_CSS_ATTR_FLAGS.length; i++) {
    const bit = 1 << i;
    if (prevMask === undefined ? (mask & bit) === 0 : ((mask ^ prevMask) & bit) === 0) continue;
    const attr = YTHO_CSS_ATTR_FLAGS[i][0];
    if ((mask & bit) !== 0) root.setAttribute?.(attr, '1');
    else root.removeAttribute?.(attr);
  }
}
