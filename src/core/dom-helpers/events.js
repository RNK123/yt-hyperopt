import { enqueueMicrotask, isFn, isObj } from './primitives.js';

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
  const passive =
    typeof opts === 'boolean'
      ? false
      : typeof opts === 'object' && opts !== null && opts.passive !== undefined
        ? Boolean(opts.passive)
        : true;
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
      nativeOpts: { capture, passive },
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
  ['data-ytho-hide-info-panels', 'hideInfoPanels'],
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

const sharedMutationBuses = new WeakMap();
const MUT_MAX_PENDING_RECORDS = 512;

function dhNormalizeMutationOpts(opts) {
  const src = isObj(opts) ? opts : null;
  const hasFilter = Boolean(src && Array.isArray(src.attributeFilter) && src.attributeFilter.length > 0);
  const attributes = Boolean(src?.attributes || hasFilter || src?.attributeOldValue);
  const characterData = Boolean(src?.characterData || src?.characterDataOldValue);
  const subtree = Boolean(src?.subtree);
  const childList = src ? Boolean(src.childList || (!attributes && !characterData)) : true;
  const attributeOldValue = Boolean(src?.attributeOldValue);
  const characterDataOldValue = Boolean(src?.characterDataOldValue);
  const batch = src?.batch === 'raf' || src?.batch === 'sync' ? src.batch : 'microtask';

  const moOpts = { childList };
  if (subtree) moOpts.subtree = true;
  if (attributes) moOpts.attributes = true;
  if (characterData) moOpts.characterData = true;
  if (attributeOldValue) moOpts.attributeOldValue = true;
  if (characterDataOldValue) moOpts.characterDataOldValue = true;

  let filterKey = '';
  if (hasFilter) {
    const sorted = src.attributeFilter.slice().sort();
    moOpts.attributeFilter = sorted;
    filterKey = sorted.join(',');
  }

  const key =
    (childList ? '1' : '0') +
    (attributes ? '1' : '0') +
    (characterData ? '1' : '0') +
    (subtree ? '1' : '0') +
    (attributeOldValue ? '1' : '0') +
    (characterDataOldValue ? '1' : '0') +
    '\0' +
    filterKey;

  return { key, moOpts, batch };
}

function dhInvokeMutationSubs(list, records, entry) {
  const len = list.length;
  if (len === 1) {
    try { list[0](records); } catch {}
    return;
  }
  entry.dispatching += 1;
  try {
    for (let i = 0; i < len; i++) {
      try { list[i](records); } catch {}
    }
  } finally {
    entry.dispatching -= 1;
  }
}

export function createSharedMutationBus(win) {
  const byTarget = new WeakMap();
  const liveEntries = new Set();

  function disconnectEntry(entry) {
    if (entry.disconnected) return;
    entry.disconnected = true;
    liveEntries.delete(entry);
    if (entry.rafId !== null) {
      try { win?.cancelAnimationFrame?.call(win, entry.rafId); } catch {}
      entry.rafId = null;
    }
    entry.microPending = null;
    entry.rafPending = null;
    entry.microScheduled = false;
    entry.syncSubs.length = 0;
    entry.microSubs.length = 0;
    entry.rafSubs.length = 0;
    try { entry.observer?.disconnect?.(); } catch {}
    entry.observer = null;
    const map = byTarget.get(entry.target);
    if (map && map.get(entry.key) === entry) {
      map.delete(entry.key);
      if (map.size === 0) byTarget.delete(entry.target);
    }
  }

  function observe(target, cb, opts) {
    if (!win || !target || !isFn(cb) || !isFn(win.MutationObserver)) {
      return () => {};
    }
    const { key, moOpts, batch } = dhNormalizeMutationOpts(opts);
    let map = byTarget.get(target);
    if (!map) {
      map = new Map();
      byTarget.set(target, map);
    }
    let entry = map.get(key);
    if (!entry) {
      const entryObj = {
        target,
        key,
        observer: null,
        syncSubs: [],
        microSubs: [],
        rafSubs: [],
        dispatching: 0,
        microScheduled: false,
        rafId: null,
        microPending: null,
        rafPending: null,
        disconnected: false,
      };
      const flushMicro = () => {
        entryObj.microScheduled = false;
        const recs = entryObj.microPending;
        entryObj.microPending = null;
        if (entryObj.disconnected || !recs || recs.length === 0 || entryObj.microSubs.length === 0) return;
        dhInvokeMutationSubs(entryObj.microSubs, recs, entryObj);
      };
      const flushRaf = () => {
        entryObj.rafId = null;
        const recs = entryObj.rafPending;
        entryObj.rafPending = null;
        if (entryObj.disconnected || !recs || recs.length === 0 || entryObj.rafSubs.length === 0) return;
        dhInvokeMutationSubs(entryObj.rafSubs, recs, entryObj);
      };
      const onMutations = (records) => {
        if (entryObj.disconnected || !records || records.length === 0) return;
        if (entryObj.syncSubs.length > 0) {
          dhInvokeMutationSubs(entryObj.syncSubs, records, entryObj);
        }
        if (entryObj.microSubs.length > 0) {
          if (!entryObj.microPending) {
            entryObj.microPending = records.length > MUT_MAX_PENDING_RECORDS
              ? records.slice(records.length - MUT_MAX_PENDING_RECORDS)
              : records.slice();
          } else {
            for (let i = 0; i < records.length && entryObj.microPending.length < MUT_MAX_PENDING_RECORDS; i++) {
              entryObj.microPending.push(records[i]);
            }
          }
          if (!entryObj.microScheduled) {
            entryObj.microScheduled = true;
            enqueueMicrotask(win, flushMicro);
          }
        }
        if (entryObj.rafSubs.length > 0) {
          if (!entryObj.rafPending) {
            entryObj.rafPending = records.length > MUT_MAX_PENDING_RECORDS
              ? records.slice(records.length - MUT_MAX_PENDING_RECORDS)
              : records.slice();
          } else {
            for (let i = 0; i < records.length && entryObj.rafPending.length < MUT_MAX_PENDING_RECORDS; i++) {
              entryObj.rafPending.push(records[i]);
            }
          }
          if (entryObj.rafId === null) {
            if (isFn(win.requestAnimationFrame)) {
              entryObj.rafId = win.requestAnimationFrame.call(win, flushRaf);
            } else {
              enqueueMicrotask(win, flushRaf);
              entryObj.rafId = -1;
            }
          }
        }
      };
      let obs;
      try {
        obs = new win.MutationObserver(onMutations);
        obs.observe(target, moOpts);
      } catch {
        return () => {};
      }
      entryObj.observer = obs;
      entry = entryObj;
      map.set(key, entry);
      liveEntries.add(entry);
    }

    const bucketName = batch === 'sync' ? 'syncSubs' : batch === 'raf' ? 'rafSubs' : 'microSubs';
    const bucket = entry[bucketName];
    if (!bucket.includes(cb)) {
      if (entry.dispatching > 0) entry[bucketName] = bucket.slice();
      entry[bucketName].push(cb);
    }

    let disposed = false;
    return function disposeSharedMutation() {
      if (disposed) return;
      disposed = true;
      if (entry.disconnected) return;
      const cur = entry[bucketName];
      const idx = cur.indexOf(cb);
      if (idx !== -1) {
        if (entry.dispatching > 0) {
          const next = cur.slice();
          next.splice(idx, 1);
          entry[bucketName] = next;
        } else {
          cur.splice(idx, 1);
        }
      }
      if (entry.syncSubs.length === 0 && entry.microSubs.length === 0 && entry.rafSubs.length === 0) {
        disconnectEntry(entry);
      }
    };
  }

  return {
    observe,
    getActiveCount() {
      return liveEntries.size;
    },
    disconnectAll() {
      if (liveEntries.size === 0) return;
      const snapshot = Array.from(liveEntries);
      for (let i = 0; i < snapshot.length; i++) {
        disconnectEntry(snapshot[i]);
      }
    },
  };
}

export function observeSharedMutations(win, target, cb, opts) {
  if (!win || typeof win !== 'object' || !target || !isFn(cb)) {
    return () => {};
  }
  let bus = sharedMutationBuses.get(win);
  if (!bus) {
    bus = createSharedMutationBus(win);
    sharedMutationBuses.set(win, bus);
  }
  return bus.observe(target, cb, opts);
}
