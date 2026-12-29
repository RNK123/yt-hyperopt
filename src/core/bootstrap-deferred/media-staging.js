import { isFn, isMediaPath, isShortsPath, onSharedEvent } from '../dom-helpers.js';
export const BOOT_DEF_WATCH_TURBO_KEYS = new Set(['enabled', 'warpWatchPrefetch', 'warpBrowsePrefetch', 'predictiveWatchUi']);
export const HOVER_WAKEUP_EVENTS_DEFAULT = ['pointerover', 'mouseover'];
export const INTERACTION_WAKEUP_EVENTS = ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'wheel', 'click', 'submit', 'fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange'];
export const PHASE_B_WAKEUP_EVENTS = ['scroll', 'wheel', 'click', 'keydown', 'touchstart'];
export const isMediaPathname = (p) => isMediaPath(p) || isShortsPath(p) || (typeof p === 'string' && p.startsWith('/embed'));
export function bdStageColdMedia({ doc, natives, ensureMediaOptimizer }) {
  let done = false; let timer = null;
  const run = () => { if (done) return; done = true; if (timer !== null && isFn(natives.clearTimeout)) { try { natives.clearTimeout(timer); } catch {} timer = null; } try { doc?.removeEventListener?.('playing', onReady, true); } catch {} try { doc?.removeEventListener?.('loadeddata', onReady, true); } catch {} ensureMediaOptimizer(); };
  const onReady = (ev) => { const target = ev?.target; if (target?.tagName && target.tagName !== 'VIDEO') return; if (isFn(target?.closest) && target.closest('#inline-preview-player')) return; run(); };
  if (doc && isFn(doc.addEventListener)) { doc.addEventListener('playing', onReady, { capture: true, passive: true }); doc.addEventListener('loadeddata', onReady, { capture: true, passive: true }); }
  if (isFn(natives.setTimeout)) timer = natives.setTimeout(run, 2500); else run();
}
export function bdInstallInteractionWakeups({ win, natives, ctx, ensureInteractionPhaseA, isInstalled, getScrollUntil, setScrollUntil, getLastHoverScrollY, setLastHoverScrollY }) {
  const captureOpts = { capture: true, passive: true }; let hoverWakeTimer = null; let asyncPhaseATimer = null;
  const isNavOrPlaybackIntent = (ev) => { if (!ev || ev.type === 'yt-navigate-start') return true; if (ev.type === 'keydown' && !['Enter', ' ', 'Spacebar', 'k', 'K', 'j', 'J', 'l', 'L', 'ArrowLeft', 'ArrowRight'].includes(ev.key)) return false; const target = ev.target; if (!target || !isFn(target.closest)) return true; if (target.closest('#guide-button, .ytp-size-button, .ytp-miniplayer-button, .ytp-settings-button, .ytp-subtitles-button, .ytp-autonav-toggle-button, .ytp-fullscreen-button, .ytp-mute-button, ytd-searchbox, #search-icon-legacy, ytd-topbar-menu-button-renderer, ytd-notification-topbar-button-renderer, ytd-menu-renderer')) return false; if (ev.type === 'keydown') return true; return Boolean(target.closest('a[href], ytd-thumbnail, yt-thumbnail-view-model, ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, yt-lockup-view-model, ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer, ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer, #logo, ytd-topbar-logo-renderer, video, .html5-video-container, .ytp-play-button, .ytp-progress-bar-container, .ytp-cued-thumbnail-overlay, .ytp-large-play-button, .ytp-next-button, .ytp-prev-button')); };
  const onFirstInteraction = (ev) => { if (hoverWakeTimer !== null && isFn(natives.clearTimeout)) { try { natives.clearTimeout(hoverWakeTimer); } catch {} hoverWakeTimer = null; } const type = ev?.type; const guide = (type === 'click' || type === 'pointerdown' || type === 'mousedown' || type === 'touchstart' || (type === 'keydown' && ['Enter', ' ', 'Spacebar'].includes(ev?.key))) && Boolean(isFn(ev?.target?.closest) && ev.target.closest('#guide-button')); if (guide) ctx.notifySidebarTransition?.(600); if (isNavOrPlaybackIntent(ev)) { if (asyncPhaseATimer !== null && isFn(natives.clearTimeout)) { try { natives.clearTimeout(asyncPhaseATimer); } catch {} asyncPhaseATimer = null; } ensureInteractionPhaseA({ sync: true }); return; } if (isInstalled() || asyncPhaseATimer !== null) return; if (isFn(natives.setTimeout)) asyncPhaseATimer = natives.setTimeout(() => { asyncPhaseATimer = null; ensureInteractionPhaseA({ sync: false }); }, guide ? 300 : 0); else ensureInteractionPhaseA({ sync: false }); };
  const onHoverInteraction = () => { if (isInstalled()) return; const y = win?.scrollY || 0; if (y !== getLastHoverScrollY()) { setLastHoverScrollY(y); setScrollUntil(Math.max(getScrollUntil(), Date.now() + 260)); } const rem = getScrollUntil() - Date.now(); if (rem > 0 && isFn(natives.setTimeout)) { if (hoverWakeTimer !== null) return; const wait = () => { hoverWakeTimer = null; if (isInstalled()) return; const next = getScrollUntil() - Date.now(); if (next > 0) { hoverWakeTimer = natives.setTimeout(wait, next); return; } ensureInteractionPhaseA({ hover: true }); }; hoverWakeTimer = natives.setTimeout(wait, rem); return; } ensureInteractionPhaseA({ hover: true }); };
  for (let i = 0; i < INTERACTION_WAKEUP_EVENTS.length; i++) win.addEventListener(INTERACTION_WAKEUP_EVENTS[i], onFirstInteraction, captureOpts); const hoverEvents = isFn(win?.PointerEvent) ? ['pointerover'] : HOVER_WAKEUP_EVENTS_DEFAULT; for (let i = 0; i < hoverEvents.length; i++) win.addEventListener(hoverEvents[i], onHoverInteraction, captureOpts); onSharedEvent(win, 'yt-navigate-start', onFirstInteraction, captureOpts);
  return () => { if (hoverWakeTimer !== null && isFn(natives.clearTimeout)) { try { natives.clearTimeout(hoverWakeTimer); } catch {} hoverWakeTimer = null; } for (let i = 0; i < INTERACTION_WAKEUP_EVENTS.length; i++) { try { win.removeEventListener?.(INTERACTION_WAKEUP_EVENTS[i], onFirstInteraction, captureOpts); } catch {} } for (let i = 0; i < hoverEvents.length; i++) { try { win.removeEventListener?.(hoverEvents[i], onHoverInteraction, captureOpts); } catch {} } };
}
export function bdInstallPhaseBWakeups({ win, natives, ensurePhaseB, scheduleIdleTask, getScrollUntil, isInstalled }) {
  const opts = { capture: true, passive: true };
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (let i = 0; i < PHASE_B_WAKEUP_EVENTS.length; i++) {
      try { win.removeEventListener?.(PHASE_B_WAKEUP_EVENTS[i], onWake, opts); } catch {}
    }
  };
  const onWake = () => {
    dispose();
    if (isFn(natives.setTimeout)) {
      const wait = () => {
        if (isInstalled()) return;
        const rem = getScrollUntil() - Date.now();
        if (rem > 0) { natives.setTimeout(wait, rem); return; }
        scheduleIdleTask(ensurePhaseB, 1200);
      };
      natives.setTimeout(wait, 60);
    } else {
      ensurePhaseB();
    }
  };
  for (let i = 0; i < PHASE_B_WAKEUP_EVENTS.length; i++) win.addEventListener(PHASE_B_WAKEUP_EVENTS[i], onWake, opts);
  return dispose;
}
