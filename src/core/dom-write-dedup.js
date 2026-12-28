import { attachFullscreenListeners, bumpDeadline, clearTimer, isDocumentFullscreen, isFn, onSharedEvent } from './dom-helpers.js';

const DWD_FS_POLISH_WINDOW_MS = 32;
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

function dwdIsTargetListNonPlayer(targets, doc, cache) {
  let sawElement = false;
  for (const t of targets) {
    if (!dwdHasElementInfo(t)) continue;
    sawElement = true;
    if (dwdIsPlayerTarget(t, doc, cache)) return false;
  }
  return sawElement;
}

function dwdIsBatchNonPlayer(entries, doc, cache) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  let sawElement = false;
  for (let i = 0; i < entries.length; i++) {
    const t = entries[i]?.target;
    if (!dwdHasElementInfo(t)) continue;
    sawElement = true;
    if (dwdIsPlayerTarget(t, doc, cache)) return false;
  }
  return sawElement;
}

function dwdBatchHasPlayerTarget(entries, doc, cache) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  for (let i = 0; i < entries.length; i++) {
    const t = entries[i]?.target;
    if (dwdHasElementInfo(t) && dwdIsPlayerTarget(t, doc, cache)) return true;
  }
  return false;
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
          if (fsPolishUntil === 0 && seenFsEpoch === fullscreenEpoch && !lastFullscreen && !isDocFs) {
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
          const curFullscreen = isDocumentFullscreen(doc);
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
            if (dwdIsBatchNonPlayer(entries, doc, playerTargetCache)) {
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
            if (dwdBatchHasPlayerTarget(entries, doc, playerTargetCache)) {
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
            if (entry && entry.target) {
              if (!map) {
                map = new Map();
                this._pendingEntries = map;
              }
              map.set(entry.target, entry);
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
        this._debounceTimer = natives.setTimeout(fn, delayMs);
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
          dwdIsTargetListNonPlayer(this._pendingEntries.keys(), doc, playerTargetCache)
        ) {
          this._scheduleDebounce(Math.max(16, fsPolishUntil - now));
          return;
        }
        const map = this._pendingEntries;
        const fb = this._pendingFallback;
        this._pendingFallback = null;
        let pending = null;
        if (map && map.size > 0) {
          pending = Array.from(map.values());
          map.clear();
        }
        if (fb) {
          if (pending) {
            const seen = new Set();
            for (let i = 0; i < pending.length; i++) {
              if (pending[i]?.target) seen.add(pending[i].target);
            }
            const merged = [];
            for (let i = 0; i < fb.length; i++) {
              const t = fb[i]?.target;
              if (!t || !seen.has(t)) merged.push(fb[i]);
            }
            pending = merged.length > 0 ? merged.concat(pending) : pending;
          } else {
            pending = fb;
          }
        }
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
          if (pendingMap.size > 0) entries = Array.from(pendingMap.values()).concat(entries);
        }
        if (pendingFallback && pendingFallback.length > 0) {
          if (Array.isArray(entries) && entries.length > 0) {
            const seen = new Set();
            for (let i = 0; i < entries.length; i++) {
              if (entries[i]?.target) seen.add(entries[i].target);
            }
            const merged = [];
            for (let i = 0; i < pendingFallback.length; i++) {
              const t = pendingFallback[i]?.target;
              if (!t || !seen.has(t)) merged.push(pendingFallback[i]);
            }
            if (merged.length > 0) entries = merged.concat(entries);
          } else {
            entries = pendingFallback;
          }
        }
        this._clearDebounce();
        this._callback.call(this, entries, this);
      }

      _clearDebounce() {
        if (this._debounceTimer !== null) {
          this._debounceTimer = clearTimer(natives, this._debounceTimer);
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
