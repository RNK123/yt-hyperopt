import { attachFullscreenListeners, bumpDeadline, clearTimer, isDocumentFullscreen, isFn, onSharedEvent } from './dom-helpers.js';

const DWD_FS_POLISH_WINDOW_MS = 32;
const DWD_MAX_PENDING_TARGETS = 256;
let dwdSetsCache = null;
function getDwdSets() {
  if (!dwdSetsCache) {
    dwdSetsCache = {
      pageTags: new Set(['HTML', 'BODY', 'YTD-APP', 'YTD-WATCH-FLEXY', 'YTD-WATCH-GRID']),
      playerIds: new Set([
        'movie_player',
        'shorts-player',
        'shorts-container',
        'shorts-inner-container',
        'anchored-panel',
        'player-container-outer',
        'player-container-inner',
        'full-bleed-container',
        'player-full-bleed-container',
      ]),
      playerTags: new Set([
        'YTD-WATCH-FLEXY',
        'YTD-WATCH-GRID',
        'YTD-PLAYER',
        'YTD-SHORTS',
        'YTD-SHORTS-CAROUSEL',
        'YTD-REEL-VIDEO-RENDERER',
        'YTD-REEL-VIDEO-RENDERER-COW',
        'YTD-REEL-PLAYER-OVERLAY-RENDERER',
        'YTD-REEL-PLAYER-OVERLAY-RENDERER-COW',
        'YT-REEL-PLAYER-OVERLAY-VIEW-MODEL',
        'REEL-ACTION-BAR-VIEW-MODEL',
        'DESKTOP-SHORTS-PLAYER-CONTROLS',
        'VIDEO',
      ]),
    };
  }
  return dwdSetsCache;
}
const DWD_PLAYER_ANCESTOR_SEL =
  '#movie_player, #shorts-player, #shorts-container, #shorts-inner-container, #anchored-panel, ytd-shorts, ytd-shorts-carousel, .reel-video-in-sequence-new, ytd-reel-video-renderer, ytd-reel-video-renderer-cow, ytd-reel-player-overlay-renderer, ytd-reel-player-overlay-renderer-cow, yt-reel-player-overlay-view-model, reel-action-bar-view-model, desktop-shorts-player-controls, .html5-video-player, #player-container-outer, #player-container-inner, #full-bleed-container, #player-full-bleed-container';

function dwdHasElementInfo(target) {
  return Boolean(target && (target.tagName || target.id || isFn(target.closest)));
}

function dwdIsPlayerTarget(target, doc, cache) {
  if (!target) return false;
  const isConnected = target.isConnected !== false;
  if (isConnected && cache && typeof target === 'object') {
    const cached = cache.get(target);
    if (cached !== undefined) return cached;
  }
  const sets = getDwdSets();
  let result = false;
  const fsEl = doc && (doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement);
  if (fsEl) {
    if (target === fsEl) result = true;
    else if (!sets.pageTags.has(fsEl.tagName) && fsEl.contains?.(target)) result = true;
  }
  if (!result) {
    if (target.id && sets.playerIds.has(target.id)) result = true;
    else if (target.tagName && sets.playerTags.has(target.tagName)) result = true;
    else if (
      target.classList?.contains?.('html5-video-player') ||
      target.classList?.contains?.('reel-video-in-sequence-new')
    ) result = true;
    else if (isFn(target.closest) && target.closest(DWD_PLAYER_ANCESTOR_SEL)) result = true;
  }
  if (isConnected && cache && typeof target === 'object') {
    cache.set(target, result);
  }
  return result;
}

function dwdScanEntries(entries, doc, cache, requireAllNonPlayer) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  let sawElement = false;
  for (let i = 0; i < entries.length; i++) {
    const t = entries[i]?.target;
    if (!dwdHasElementInfo(t)) continue;
    const isPlayer = dwdIsPlayerTarget(t, doc, cache);
    if (requireAllNonPlayer) {
      sawElement = true;
      if (isPlayer) return false;
    } else if (isPlayer) {
      return true;
    }
  }
  return requireAllNonPlayer ? sawElement : false;
}

function dwdMapKeysAllNonPlayer(map, doc, cache) {
  let sawElement = false;
  let hasPlayer = false;
  map.forEach((_entry, target) => {
    if (hasPlayer || !dwdHasElementInfo(target)) return;
    sawElement = true;
    if (dwdIsPlayerTarget(target, doc, cache)) hasPlayer = true;
  });
  return sawElement && !hasPlayer;
}

function dwdDrainMapValues(map) {
  const out = [];
  map.forEach((entry, target) => {
    if (target && target.isConnected === false) return;
    out.push(entry);
  });
  map.clear();
  return out;
}

function dwdMergeFallback(fallback, entries) {
  if (!fallback || fallback.length === 0) return entries;
  if (!entries || entries.length === 0) return fallback;
  let seen = null;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.target) {
      if (!seen) seen = new Set();
      seen.add(entries[i].target);
    }
  }
  const merged = [];
  for (let i = 0; i < fallback.length; i++) {
    const t = fallback[i]?.target;
    if (!t || !seen || !seen.has(t)) merged.push(fallback[i]);
  }
  return merged.length > 0 ? merged.concat(entries) : entries;
}

export function installDomWriteDedup(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  let navBypassUntil = Date.now() + 3000;
  let sidebarBypassUntil = 0;
  let lastDrawerProbeAt = 0;
  let fsPolishUntil = 0;
  let fullscreenEpoch = 0;
  let isDocFs = isDocumentFullscreen(doc);
  let playerTargetCache = new WeakMap();
  const setNavBypass = (ms) => { navBypassUntil = bumpDeadline(navBypassUntil, ms); };
  const setSidebarBypass = (ms = 600) => { sidebarBypassUntil = bumpDeadline(sidebarBypassUntil, ms); };
  const setFsPolishWindow = () => { fsPolishUntil = bumpDeadline(fsPolishUntil, DWD_FS_POLISH_WINDOW_MS); };
  const isFsPolishExpired = (now) =>
    fsPolishUntil > 0 && (now >= fsPolishUntil || fsPolishUntil - now > DWD_FS_POLISH_WINDOW_MS * 4);
  const onFullscreenChange = () => {
    isDocFs = isDocumentFullscreen(doc);
    fullscreenEpoch += 1;
    playerTargetCache = new WeakMap();
    setFsPolishWindow();
  };
  const onNavBypass = () => setNavBypass(1500);
  ctx.notifySidebarTransition = setSidebarBypass;
  onSharedEvent(win, 'yt-navigate-start', onNavBypass, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', onNavBypass, { passive: true });
  onSharedEvent(win, 'popstate', onNavBypass, { passive: true });
  attachFullscreenListeners(doc, config, onFullscreenChange, setFsPolishWindow, { skipPointer: true });

  if (isFn(win.ResizeObserver)) {
    const NativeRO = win.ResizeObserver;

    win.ResizeObserver = class HyperResizeObserver {
      constructor(callback) {
        let windowStart = 0;
        let callCount = 0;
        let dampenedUntil = 0;
        let seenFsEpoch = fullscreenEpoch;
        let lastFullscreen = isDocFs;

        this._callback = callback;
        this._disconnected = false;
        this._debounceTimer = null;
        this._flushBound = null;
        this._pendingEntries = null;
        this._pendingFallback = null;

        this._native = new NativeRO((entries) => {
          if (this._disconnected) return;
          const now = Date.now();
          if (isFsPolishExpired(now)) fsPolishUntil = 0;
          // O(1) fast-path outside fullscreen polish window: zero C++ DOM bindings or tree walks
          const isKnownNonFs = fsPolishUntil === 0 && seenFsEpoch === fullscreenEpoch && !lastFullscreen && !isDocFs;
          if (isKnownNonFs) {
            if (!config.enabled || !config.resizeLoopGuard || now < navBypassUntil || now < sidebarBypassUntil) {
              if (
                this._debounceTimer === null &&
                (this._pendingEntries === null || this._pendingEntries.size === 0) &&
                (this._pendingFallback === null || this._pendingFallback.length === 0)
              ) {
                callback.call(this, entries, this);
                return;
              }
              this._deliverNow(entries);
              return;
            }
          }
          const curFullscreen = isKnownNonFs ? false : isDocumentFullscreen(doc);
          isDocFs = curFullscreen;
          const fsFlipped = curFullscreen !== lastFullscreen;
          const fsEpochChanged = seenFsEpoch !== fullscreenEpoch;
          if (fsEpochChanged || fsFlipped) {
            seenFsEpoch = fullscreenEpoch;
            lastFullscreen = curFullscreen;
            if (fsFlipped) {
              playerTargetCache = new WeakMap();
              fsPolishUntil = bumpDeadline(fsPolishUntil, DWD_FS_POLISH_WINDOW_MS, now);
            }
          }
          if (isFsPolishExpired(now)) fsPolishUntil = 0;
          if (!config.enabled || !config.resizeLoopGuard) {
            this._deliverNow(entries);
            return;
          }
          if (fsPolishUntil > 0) {
            if (dwdScanEntries(entries, doc, playerTargetCache, true)) {
              this._queueEntries(entries);
              if (this._debounceTimer === null) {
                this._scheduleDebounce(Math.max(16, fsPolishUntil - now));
              }
              return;
            }
            dampenedUntil = 0;
            callCount = 0;
            windowStart = 0;
            this._deliverNow(entries);
            return;
          }
          if (now < navBypassUntil || now < sidebarBypassUntil) {
            dampenedUntil = 0;
            callCount = 0;
            windowStart = 0;
            this._deliverNow(entries);
            return;
          }
          if (now - windowStart > 500) {
            windowStart = now;
            callCount = 0;
          }
          callCount += 1;

          if (callCount >= 12 || now < dampenedUntil) {
            if (isKnownNonFs) {
              const liveFs = isDocumentFullscreen(doc);
              if (liveFs !== lastFullscreen) {
                isDocFs = liveFs;
                lastFullscreen = liveFs;
                playerTargetCache = new WeakMap();
                fsPolishUntil = bumpDeadline(fsPolishUntil, DWD_FS_POLISH_WINDOW_MS, now);
                dampenedUntil = 0;
                callCount = 0;
                windowStart = 0;
                this._deliverNow(entries);
                return;
              }
            }
            if (dwdScanEntries(entries, doc, playerTargetCache, false)) {
              if (callCount > 0) callCount -= 1;
              this._deliverNow(entries);
              return;
            }
            if (isFn(doc?.querySelector) && now - lastDrawerProbeAt >= 300) {
              lastDrawerProbeAt = now;
              if (doc.querySelector('tp-yt-app-drawer[mini-guide-transition]')) {
                sidebarBypassUntil = bumpDeadline(sidebarBypassUntil, 600, now);
                dampenedUntil = 0;
                callCount = 0;
                windowStart = 0;
                this._deliverNow(entries);
                return;
              }
            }
            if (callCount >= 12) {
              dampenedUntil = now + 1500;
            }
            if (now < dampenedUntil) {
              this._queueEntries(entries);
              stats.dampenedResizeLoops += 1;
              if (this._debounceTimer === null) {
                this._scheduleDebounce(120);
              }
              return;
            }
          }

          this._deliverNow(entries);
        });
      }

      _queueEntries(entries) {
        if (Array.isArray(entries)) {
          let map = this._pendingEntries;
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const target = entry?.target;
            if (target) {
              if (target.isConnected === false) continue;
              if (!map) {
                map = new Map();
                this._pendingEntries = map;
              } else if (!map.has(target) && map.size >= DWD_MAX_PENDING_TARGETS) {
                const oldest = map.keys().next().value;
                if (oldest !== undefined) map.delete(oldest);
              }
              map.set(target, entry);
            } else {
              if (!this._pendingFallback) this._pendingFallback = [];
              this._pendingFallback.push(entry);
            }
          }
        } else if (entries) {
          if (!this._pendingFallback) this._pendingFallback = [];
          this._pendingFallback.push(entries);
        }
      }

      _scheduleDebounce(delayMs) {
        const fn = this._flushBound || (this._flushBound = () => this._flushDebounce());
        this._debounceTimer = win
          ? natives.setTimeout.call(win, fn, delayMs)
          : natives.setTimeout(fn, delayMs);
      }

      _flushDebounce() {
        this._debounceTimer = null;
        if (this._disconnected) return;
        const now = Date.now();
        if (isFsPolishExpired(now)) fsPolishUntil = 0;
        if (
          config.enabled &&
          config.resizeLoopGuard &&
          fsPolishUntil > 0 &&
          this._pendingEntries &&
          this._pendingEntries.size > 0 &&
          dwdMapKeysAllNonPlayer(this._pendingEntries, doc, playerTargetCache)
        ) {
          this._scheduleDebounce(Math.max(16, fsPolishUntil - now));
          return;
        }
        const map = this._pendingEntries;
        const fb = this._pendingFallback;
        this._pendingFallback = null;
        let pending = map && map.size > 0 ? dwdDrainMapValues(map) : null;
        if (pending && pending.length === 0) pending = null;
        pending = dwdMergeFallback(fb, pending);
        if (pending) this._callback.call(this, pending, this);
      }

      // Immediate delivery: fold in the latest pending size of targets missing from this batch,
      // otherwise _clearDebounce would silently drop their final resize.
      _deliverNow(entries) {
        const pendingMap = this._pendingEntries;
        const pendingFallback = this._pendingFallback;
        if (pendingMap !== null && pendingMap.size > 0 && Array.isArray(entries)) {
          for (let i = 0; i < entries.length; i++) {
            if (entries[i]?.target) pendingMap.delete(entries[i].target);
          }
          if (pendingMap.size > 0) {
            const drained = dwdDrainMapValues(pendingMap);
            if (drained.length > 0) entries = drained.concat(entries);
          }
        }
        entries = dwdMergeFallback(pendingFallback, entries);
        this._clearDebounce();
        this._callback.call(this, entries, this);
      }

      _clearDebounce() {
        if (this._debounceTimer !== null) {
          this._debounceTimer = clearTimer(natives, this._debounceTimer, win);
        }
        if (this._pendingEntries !== null && this._pendingEntries.size > 0) {
          this._pendingEntries.clear();
        }
        this._pendingFallback = null;
      }

      observe(target, options) {
        this._disconnected = false;
        return this._native.observe(target, options);
      }

      unobserve(target) {
        if (this._pendingEntries && target) {
          this._pendingEntries.delete(target);
        }
        return this._native.unobserve(target);
      }

      disconnect() {
        this._disconnected = true;
        this._clearDebounce();
        return this._native.disconnect();
      }
    };
  }
}
