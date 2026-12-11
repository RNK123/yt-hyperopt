import { attachFullscreenListeners, bumpDeadline, clearTimer, isDocumentFullscreen, isFn, onSharedEvent } from './dom-helpers.js';

const DWD_FS_POLISH_WINDOW_MS = 32;
const DWD_PAGE_CONTAINER_TAGS = new Set([
  'HTML',
  'BODY',
  'YTD-APP',
  'YTD-WATCH-FLEXY',
  'YTD-WATCH-GRID',
]);
const DWD_PLAYER_IDS = new Set([
  'movie_player',
  'shorts-player',
  'player-container-outer',
  'player-container-inner',
  'full-bleed-container',
  'player-full-bleed-container',
]);
const DWD_PLAYER_TAGS = new Set([
  'YTD-WATCH-FLEXY',
  'YTD-WATCH-GRID',
  'YTD-PLAYER',
  'YTD-SHORTS',
  'VIDEO',
]);
const DWD_PLAYER_ANCESTOR_SEL =
  '#movie_player, #shorts-player, .html5-video-player, #player-container-outer, #player-container-inner, #full-bleed-container, #player-full-bleed-container';

function dwdHasElementInfo(target) {
  return Boolean(target && (target.tagName || target.id || isFn(target.closest)));
}

function dwdIsPlayerTarget(target, doc) {
  if (!target) return false;
  const fsEl = doc && (doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement);
  if (fsEl) {
    if (target === fsEl) return true;
    if (!DWD_PAGE_CONTAINER_TAGS.has(fsEl.tagName) && fsEl.contains?.(target)) return true;
  }
  if (target.id && DWD_PLAYER_IDS.has(target.id)) return true;
  if (target.tagName && DWD_PLAYER_TAGS.has(target.tagName)) return true;
  if (target.classList?.contains?.('html5-video-player')) return true;
  if (isFn(target.closest) && target.closest(DWD_PLAYER_ANCESTOR_SEL)) return true;
  return false;
}

function dwdIsTargetListNonPlayer(targets, doc) {
  let sawElement = false;
  for (const t of targets) {
    if (!dwdHasElementInfo(t)) continue;
    sawElement = true;
    if (dwdIsPlayerTarget(t, doc)) return false;
  }
  return sawElement;
}

function dwdIsBatchNonPlayer(entries, doc) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  let sawElement = false;
  for (let i = 0; i < entries.length; i++) {
    const t = entries[i]?.target;
    if (!dwdHasElementInfo(t)) continue;
    sawElement = true;
    if (dwdIsPlayerTarget(t, doc)) return false;
  }
  return sawElement;
}

function dwdBatchHasPlayerTarget(entries, doc) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  for (let i = 0; i < entries.length; i++) {
    const t = entries[i]?.target;
    if (dwdHasElementInfo(t) && dwdIsPlayerTarget(t, doc)) return true;
  }
  return false;
}

export function installDomWriteDedup(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  let navBypassUntil = Date.now() + 3000;
  let fsPolishUntil = 0;
  let fullscreenEpoch = 0;
  let isDocFs = isDocumentFullscreen(doc);
  const setNavBypass = (ms) => { navBypassUntil = bumpDeadline(navBypassUntil, ms); };
  const setFsPolishWindow = () => { fsPolishUntil = bumpDeadline(fsPolishUntil, DWD_FS_POLISH_WINDOW_MS); };
  const onFullscreenChange = () => {
    isDocFs = isDocumentFullscreen(doc);
    fullscreenEpoch += 1;
    setFsPolishWindow();
  };
  const onNavBypass = () => setNavBypass(1500);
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
        let lastFullscreen = isDocumentFullscreen(doc);

        this._disconnected = false;
        this._debounceTimer = null;
        this._pendingEntries = null;
        this._pendingFallback = null;

        const queueEntries = (entries) => {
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
                this._pendingFallback = entries;
              }
            }
          } else {
            this._pendingFallback = entries;
          }
        };

        this._flushDebounce = () => {
          this._debounceTimer = null;
          if (this._disconnected) return;
          const now = Date.now();
          if (fsPolishUntil > 0 && now >= fsPolishUntil) fsPolishUntil = 0;
          if (
            config.enabled &&
            config.resizeLoopGuard &&
            fsPolishUntil > 0 &&
            this._pendingEntries &&
            this._pendingEntries.size > 0 &&
            dwdIsTargetListNonPlayer(this._pendingEntries.keys(), doc)
          ) {
            this._debounceTimer = natives.setTimeout(this._flushDebounce, Math.max(16, fsPolishUntil - now));
            return;
          }
          const map = this._pendingEntries;
          const fb = this._pendingFallback;
          this._pendingFallback = null;
          let pending = fb;
          if (map && map.size > 0) {
            pending = Array.from(map.values());
            map.clear();
          }
          if (pending) callback.call(this, pending, this);
        };

        // Immediate delivery: fold in the latest pending size of targets missing from this batch,
        // otherwise _clearDebounce would silently drop their final resize.
        const deliverNow = (entries) => {
          const pendingMap = this._pendingEntries;
          if (pendingMap !== null && pendingMap.size > 0 && Array.isArray(entries)) {
            for (let i = 0; i < entries.length; i++) {
              if (entries[i]?.target) pendingMap.delete(entries[i].target);
            }
            if (pendingMap.size > 0) entries = Array.from(pendingMap.values()).concat(entries);
          }
          this._clearDebounce();
          callback.call(this, entries, this);
        };

        this._native = new NativeRO((entries) => {
          if (this._disconnected) return;
          // O(1) fast-path outside fullscreen polish window: zero C++ DOM bindings or tree walks
          if (fsPolishUntil === 0 && seenFsEpoch === fullscreenEpoch && !lastFullscreen && !isDocFs) {
            if (!config.enabled || !config.resizeLoopGuard || Date.now() < navBypassUntil) {
              if (this._debounceTimer === null && (this._pendingEntries === null || this._pendingEntries.size === 0)) {
                callback.call(this, entries, this);
                return;
              }
            }
          }
          const now = Date.now();
          const curFullscreen = isDocumentFullscreen(doc);
          isDocFs = curFullscreen;
          const fsFlipped = curFullscreen !== lastFullscreen;
          const fsEpochChanged = seenFsEpoch !== fullscreenEpoch;
          if (fsEpochChanged || fsFlipped) {
            seenFsEpoch = fullscreenEpoch;
            lastFullscreen = curFullscreen;
            if (fsFlipped) {
              fsPolishUntil = bumpDeadline(fsPolishUntil, DWD_FS_POLISH_WINDOW_MS, now);
            }
          }
          if (fsPolishUntil > 0 && now >= fsPolishUntil) fsPolishUntil = 0;
          if (!config.enabled || !config.resizeLoopGuard) {
            deliverNow(entries);
            return;
          }
          if (fsPolishUntil > 0) {
            if (dwdIsBatchNonPlayer(entries, doc)) {
              queueEntries(entries);
              if (this._debounceTimer === null) {
                const delay = Math.max(16, fsPolishUntil - now);
                this._debounceTimer = natives.setTimeout(this._flushDebounce, delay);
              }
              return;
            }
            dampenedUntil = 0;
            callCount = 0;
            windowStart = 0;
            deliverNow(entries);
            return;
          }
          if (now < navBypassUntil) {
            deliverNow(entries);
            return;
          }
          if (dwdBatchHasPlayerTarget(entries, doc)) {
            deliverNow(entries);
            return;
          }
          if (now - windowStart > 500) {
            windowStart = now;
            callCount = 0;
          }
          callCount += 1;

          if (callCount >= 12) {
            dampenedUntil = now + 1500;
          }

          if (now < dampenedUntil) {
            queueEntries(entries);
            stats.dampenedResizeLoops += 1;
            if (this._debounceTimer === null) {
              this._debounceTimer = natives.setTimeout(this._flushDebounce, 120);
            }
            return;
          }

          deliverNow(entries);
        });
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
