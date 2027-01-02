import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, enqueueMicrotask, extractCurrentVideoId, isFn, isObj, isStr } from './primitives.js';
import { isDocumentFullscreen, isEditableTarget, onSharedEvent } from './events.js';

export function forEachHeader(headers, fn) {
  if (!headers) return;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) if (headers[i]) fn(headers[i][0], headers[i][1]);
  } else if (isFn(headers.forEach)) {
    headers.forEach((v, k) => fn(k, v));
  } else if (isObj(headers)) {
    for (const k in headers) {
      if (Object.hasOwn(headers, k)) fn(k, headers[k]);
    }
  }
}

export function scheduleIdle(natives, fn, timeout = 1000, fallbackMs = 0, win = null) {
  if (isFn(natives?.requestIdleCallback)) return natives.requestIdleCallback(fn, { timeout });
  if (fallbackMs === null) { fn(); return null; }
  return win ? natives.setTimeout.call(win, fn, fallbackMs) : natives.setTimeout(fn, fallbackMs);
}

export function addBoundedSet(set, val, max) {
  if (max <= 0) return;
  if (set.has(val)) return;
  if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(val);
}

export function getSafeStorage(win, prop) {
  try { return win?.[prop] || null; } catch { return null; }
}

export function readJsonStorage(storage, key) {
  try { const raw = storage?.getItem?.(key); return raw ? NATIVE_JSON_PARSE(raw) : null; } catch { return null; }
}

export function writeJsonStorage(storage, key, val) {
  try { storage?.setItem?.(key, NATIVE_JSON_STRINGIFY(val)); } catch {}
}

export function makeAbortError(win) {
  return isFn(win?.DOMException)
    ? new win.DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

export function bumpDeadline(currentUntil, ms, now = Date.now()) {
  const until = now + ms;
  return until > currentUntil ? until : currentUntil;
}

const fullscreenHubs = new WeakMap();
const BASE_FS_POINTER_SELECTOR =
  '.ytp-fullscreen-button, #fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape, #ytho-shorts-fs-btn';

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
      let pointerSubCount = 0;
      for (const s of subscribers) {
        if (!s.skipPointer) {
          pointerSubCount += 1;
          if (s.extraPointerSelector && !parts.includes(s.extraPointerSelector)) {
            parts.push(s.extraPointerSelector);
          }
        }
      }
      hub.pointerSubCount = pointerSubCount;
      hub.hasExtraPointerSelector = parts.length > 1;
      hub.combinedPointerSelector = parts.join(', ');
    };

    const handleFsChange = () => {
      for (const s of subscribers) {
        if (s.config.enabled) s.onChange?.(1000);
      }
    };

    const handlePointerDown = (ev) => {
      if (!hub.pointerSubCount || !evCanTriggerFullscreen(doc)) return;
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
      onSharedEvent(doc, 'pointerdown', handlePointerDown, opts),
      onSharedEvent(doc, 'keydown', handleKeyDown, opts),
      onSharedEvent(doc, 'dblclick', handleDblClick, opts),
    ];

    hub = {
      subscribers,
      disposers,
      pointerSubCount: 0,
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

export const SEEK_KEY_CODES = new Set([
  'ArrowLeft', 'ArrowRight', 'KeyJ', 'KeyL', 'Home', 'End',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
]);

export const SEEK_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'j', 'J', 'l', 'L', 'Home', 'End',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

export function isShortsHref(href) {
  return isStr(href) && href.includes('/shorts/');
}

export function unwrapTextNode(n) {
  return n && n.nodeType === 3 ? n.parentElement : n;
}

export function isNonNavigableRawHref(rawHref) {
  if (rawHref === null || rawHref === undefined) return false;
  if (isStr(rawHref) && rawHref.length > 0) {
    const c0 = rawHref.charCodeAt(0);
    if (c0 > 32 && c0 < 127 && c0 !== 35 && c0 !== 106 && c0 !== 74) return false;
  }
  const trimmed = String(rawHref).trim();
  return !trimmed || trimmed.charCodeAt(0) === 35 || /^javascript:/i.test(trimmed);
}

export function parseNavigableSameOriginUrl(anchor, win) {
  if (!anchor || anchor.target === '_blank' || anchor.hasAttribute?.('download')) return null;
  if (anchor.getAttribute?.('role') === 'button') return null;
  if (isNonNavigableRawHref(anchor.getAttribute?.('href'))) return null;

  let targetUrl;
  try { targetUrl = new URL(anchor.href, win.location.href); } catch { return null; }

  if (targetUrl.origin !== win.location.origin) return null;
  if (targetUrl.pathname === win.location.pathname && targetUrl.search === win.location.search) return null;

  if (targetUrl.pathname === '/watch' && win.location.pathname === '/watch') {
    const curUrl = new URL(win.location.href);
    const targetVid = extractCurrentVideoId(targetUrl.href);
    if (
      targetVid &&
      targetVid === extractCurrentVideoId(curUrl.href) &&
      targetUrl.searchParams.get('list') === curUrl.searchParams.get('list')
    ) {
      return null;
    }
  }
  return targetUrl;
}

const SHORTS_PLAYER_SELECTORS = [
  '#shorts-player',
  'ytd-reel-video-renderer[is-active] .html5-video-player',
  'ytd-shorts .html5-video-player',
  'ytd-reel-video-renderer .html5-video-player',
  'ytd-reel-video-renderer-cow .html5-video-player',
  'ytd-reel-video-renderer[is-active]',
  'ytd-reel-video-renderer',
  'ytd-reel-video-renderer-cow',
  '#movie_player',
  '.html5-video-player',
];

const SHORTS_VIDEO_SELECTORS = [
  '#shorts-player video.html5-main-video',
  '#shorts-player video',
  'ytd-reel-video-renderer[is-active] video',
  'ytd-shorts video.html5-main-video',
  'ytd-shorts video',
];

function dhQueryFirst(doc, selectors) {
  if (!isFn(doc?.querySelector)) return null;
  for (let i = 0; i < selectors.length; i++) {
    const el = doc.querySelector(selectors[i]);
    if (el) return el;
  }
  return null;
}

function dhQueryScopedVideo(doc, id, sel) {
  const el = doc?.getElementById?.(id);
  return el ? el.querySelector?.(sel) : doc?.querySelector?.(`#${id} ${sel}`);
}

let dhPlayerCacheDoc = null;
let dhPlayerCacheHref = null;
let dhPlayerCacheEl = null;
let dhPlayingVideoCacheDoc = null;
let dhPlayingVideoCacheHref = null;
let dhPlayingVideoCacheEl = null;
const dhNavBoundTargets = new WeakSet();

function dhBindNavCacheClear(doc) {
  const target = doc?.defaultView || doc;
  if (!target || typeof target !== 'object' || dhNavBoundTargets.has(target)) return;
  if (!isFn(target.addEventListener)) return;
  dhNavBoundTargets.add(target);
  onSharedEvent(target, 'yt-navigate-start', () => {
    dhPlayerCacheDoc = null;
    dhPlayerCacheHref = null;
    dhPlayerCacheEl = null;
    dhPlayingVideoCacheDoc = null;
    dhPlayingVideoCacheHref = null;
    dhPlayingVideoCacheEl = null;
  }, { passive: true });
}

export function getPrimaryPlayer(doc, href) {
  if (!doc) return null;
  const normHref = href !== undefined ? href : (doc.location?.href ?? null);
  const shorts = isShortsHref(normHref);
  if (
    dhPlayerCacheEl &&
    dhPlayerCacheDoc === doc &&
    dhPlayerCacheHref === normHref &&
    dhPlayerCacheEl.isConnected !== false &&
    (shorts ? dhPlayerCacheEl.id === 'shorts-player' : dhPlayerCacheEl.id === 'movie_player')
  ) {
    return dhPlayerCacheEl;
  }
  let found = null;
  if (shorts) {
    found = dhQueryFirst(doc, SHORTS_PLAYER_SELECTORS);
  } else {
    found = doc.getElementById?.('movie_player') || doc.querySelector?.('#movie_player') || null;
    if (!found && isFn(doc.querySelectorAll)) {
      const players = doc.querySelectorAll('.html5-video-player');
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (!p || p.id === 'inline-preview-player' || p.id === 'shorts-player') continue;
        if (p.closest?.('#inline-preview-player, #shorts-player')) continue;
        found = p;
        break;
      }
    }
    if (!found) found = doc.querySelector?.('.html5-video-player') || null;
  }
  const cacheable =
    found &&
    (shorts ? found.id === 'shorts-player' : found.id === 'movie_player');
  dhPlayerCacheDoc = cacheable ? doc : null;
  dhPlayerCacheHref = cacheable ? normHref : null;
  dhPlayerCacheEl = cacheable ? found : null;
  if (cacheable) dhBindNavCacheClear(doc);
  return found;
}

const isActiveVideo = (v) =>
  Boolean(v && !v.paused && !v.ended && v.readyState >= 2 && (v.videoWidth === undefined || v.videoWidth > 0));

export function findPlayingVideo(doc) {
  if (!doc) return null;
  const normHref = doc.location?.href ?? null;
  if (
    dhPlayingVideoCacheEl &&
    dhPlayingVideoCacheDoc === doc &&
    dhPlayingVideoCacheHref === normHref &&
    dhPlayingVideoCacheEl.isConnected !== false &&
    isActiveVideo(dhPlayingVideoCacheEl)
  ) {
    return dhPlayingVideoCacheEl;
  }
  let found = null;
  if (isFn(doc.querySelector) || isFn(doc.getElementById)) {
    const main = dhQueryScopedVideo(doc, 'movie_player', 'video.html5-main-video');
    if (isActiveVideo(main)) found = main;
    if (!found) {
      const shorts = dhQueryScopedVideo(doc, 'shorts-player', 'video');
      if (isActiveVideo(shorts)) found = shorts;
    }
  }
  if (!found) {
    const videos = isFn(doc.querySelectorAll) ? doc.querySelectorAll('video') : null;
    if (!videos || videos.length === 0) {
      const single = doc.querySelector?.('video.html5-main-video');
      found = single && !single.paused && !single.ended && single.readyState >= 2 ? single : null;
    } else {
      let best = null;
      let previewFallback = null;
      for (let i = 0; i < videos.length; i++) {
        const v = videos[i];
        if (!isActiveVideo(v)) continue;
        const pid = v.parentElement?.id;
        if (pid === 'inline-preview-player' || v.id === 'inline-preview-player') {
          if (!previewFallback) previewFallback = v;
          continue;
        }
        if (pid === 'movie_player' || pid === 'shorts-player' || v.id === 'movie_player' || v.id === 'shorts-player') {
          found = v;
          break;
        }
        if (v.classList?.contains?.('html5-main-video') && !v.closest?.('#inline-preview-player')) {
          found = v;
          break;
        }
        if (v.closest?.('#inline-preview-player')) {
          if (!previewFallback) previewFallback = v;
          continue;
        }
        if (v.closest?.('#movie_player, #shorts-player, ytd-reel-video-renderer[is-active], ytd-shorts')) {
          found = v;
          break;
        }
        if (!best || (v.videoWidth || 0) > (best.videoWidth || 0)) best = v;
      }
      if (!found) found = best || previewFallback;
    }
  }
  const cacheable = Boolean(found && found.isConnected !== false);
  dhPlayingVideoCacheDoc = cacheable ? doc : null;
  dhPlayingVideoCacheHref = cacheable ? normHref : null;
  dhPlayingVideoCacheEl = cacheable ? found : null;
  if (cacheable) dhBindNavCacheClear(doc);
  return found;
}

export function findActiveOrPrimaryVideo(doc, href) {
  if (isShortsHref(href)) {
    const shortsVideo = dhQueryFirst(doc, SHORTS_VIDEO_SELECTORS);
    if (shortsVideo) return shortsVideo;
  } else {
    const movieVideo = dhQueryScopedVideo(doc, 'movie_player', 'video.html5-main-video');
    if (movieVideo) return movieVideo;
  }
  return (
    findPlayingVideo(doc) ||
    doc?.querySelector?.('video.html5-main-video') ||
    doc?.querySelector?.('video') ||
    null
  );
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
