import { attachFullscreenListeners, bumpDeadline, clearTimer, isDocumentFullscreen, isFn, onSharedEvent } from './dom-helpers.js';

export function installDomWriteDedup(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  let fullscreenBypassUntil = Date.now() + 3000;
  let fullscreenEpoch = 0;
  const setFullscreenBypass = (ms) => { fullscreenBypassUntil = bumpDeadline(fullscreenBypassUntil, ms); };
  const onFullscreenChange = (ms) => {
    fullscreenEpoch += 1;
    setFullscreenBypass(ms);
  };
  const onNavBypass = () => setFullscreenBypass(1500);
  onSharedEvent(win, 'yt-navigate-start', onNavBypass, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', onNavBypass, { passive: true });
  onSharedEvent(win, 'popstate', onNavBypass, { passive: true });
  attachFullscreenListeners(doc, config, onFullscreenChange, setFullscreenBypass);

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
        this._flushDebounce = () => {
          this._debounceTimer = null;
          if (this._disconnected) return;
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
          const now = Date.now();
          const curFullscreen = isDocumentFullscreen(doc);
          const fsFlipped = curFullscreen !== lastFullscreen;
          if (seenFsEpoch !== fullscreenEpoch || fsFlipped) {
            seenFsEpoch = fullscreenEpoch;
            lastFullscreen = curFullscreen;
            dampenedUntil = 0;
            callCount = 0;
            windowStart = 0;
            if (fsFlipped) {
              setFullscreenBypass(1500);
            }
            deliverNow(entries);
            return;
          }
          if (!config.enabled || !config.resizeLoopGuard || now < fullscreenBypassUntil) {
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
