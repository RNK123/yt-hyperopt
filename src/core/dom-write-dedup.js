import { attachFullscreenListeners, clearTimer, isFn, onSharedEvent } from './dom-helpers.js';

export function installDomWriteDedup(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  let fullscreenBypassUntil = Date.now() + 3000;
  const setFullscreenBypass = (ms) => {
    const until = Date.now() + ms;
    if (until > fullscreenBypassUntil) fullscreenBypassUntil = until;
  };
  const onNavBypass = () => setFullscreenBypass(1500);
  onSharedEvent(win, 'yt-navigate-start', onNavBypass, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', onNavBypass, { passive: true });
  onSharedEvent(win, 'popstate', onNavBypass, { passive: true });
  attachFullscreenListeners(doc, config, setFullscreenBypass, setFullscreenBypass);

  if (isFn(win.ResizeObserver)) {
    const NativeRO = win.ResizeObserver;

    win.ResizeObserver = class HyperResizeObserver {
      constructor(callback) {
        let windowStart = 0;
        let callCount = 0;
        let dampenedUntil = 0;

        this._disconnected = false;
        this._debounceTimer = null;
        this._pendingEntries = null;
        this._pendingFallback = null;

        this._native = new NativeRO((entries) => {
          if (this._disconnected) return;
          const now = Date.now();
          if (!config.enabled || !config.resizeLoopGuard || now < fullscreenBypassUntil) {
            this._clearDebounce();
            return callback.call(this, entries, this);
          }
          if (now - windowStart > 500) {
            windowStart = now;
            callCount = 0;
          }
          callCount += 1;

          if (callCount >= 20) {
            dampenedUntil = now + 1500;
          }

          if (now < dampenedUntil) {
            if (Array.isArray(entries)) {
              for (let i = 0; i < entries.length; i++) {
                const entry = entries[i];
                if (entry && entry.target) {
                  if (!this._pendingEntries) this._pendingEntries = new Map();
                  this._pendingEntries.set(entry.target, entry);
                } else {
                  this._pendingFallback = entries;
                }
              }
            } else {
              this._pendingFallback = entries;
            }
            stats.dampenedResizeLoops += 1;
            if (this._debounceTimer === null) {
              this._debounceTimer = natives.setTimeout(() => {
                this._debounceTimer = null;
                if (this._disconnected) return;
                const map = this._pendingEntries;
                const fb = this._pendingFallback;
                this._pendingEntries = null;
                this._pendingFallback = null;
                const pending = map && map.size > 0 ? Array.from(map.values()) : fb;
                if (pending) callback.call(this, pending, this);
              }, 120);
            }
            return;
          }

          this._clearDebounce();
          return callback.call(this, entries, this);
        });
      }

      _clearDebounce() {
        this._debounceTimer = clearTimer(natives, this._debounceTimer);
        this._pendingEntries = null;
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

  return {};
}
