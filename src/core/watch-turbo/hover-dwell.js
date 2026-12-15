import { isFn, isStr } from '../dom-helpers.js';
/* @ytho-strip-start */
import { clearTimer, onSharedEvent, runWhenDomReady } from '../dom-helpers.js';
/* @ytho-strip-end */
import { WT_VIDEO_PREVIEW_SELECTOR } from './constants.js';

export function wtClosestAnchor(target, includePreview = false, preResolvedDirect = undefined) {
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  const direct = preResolvedDirect !== undefined ? preResolvedDirect : el.closest('a[href]');
  if (direct) return direct;
  if (includePreview) {
    const preview = el.closest(WT_VIDEO_PREVIEW_SELECTOR);
    if (preview) {
      const host = preview.closest?.('ytd-video-preview') || preview;
      if (isFn(host.querySelector)) {
        const a = host.querySelector('a#media-container-link[href], a[href*="/watch?v="], a[href]');
        if (a) return a;
      }
    }
  }
  const logoHost = el.closest('ytd-topbar-logo-renderer');
  if (logoHost && isFn(logoHost.querySelector)) {
    return logoHost.querySelector('a#logo[href], a[href="/"]');
  }
  const guideHost = el.closest('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer');
  if (guideHost && isFn(guideHost.querySelector)) {
    return guideHost.querySelector('a#endpoint[href], a[href]');
  }
  return null;
}

export function wtExtractPreviewWatchTarget(target, lastHover = null) {
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  const preview = el.closest(WT_VIDEO_PREVIEW_SELECTOR);
  if (!preview) return null;
  const host = preview.closest?.('ytd-video-preview') || preview;
  const data = host.data || host.__data?.data || preview.data || preview.__data?.data || null;
  const we =
    data?.navigationEndpoint?.watchEndpoint ||
    data?.videoPreview?.navigationEndpoint?.watchEndpoint ||
    null;
  const vid = (isStr(we?.videoId) && we.videoId) || (isStr(data?.videoId) && data.videoId) || null;
  if (vid) {
    return {
      videoId: vid,
      playlistId: (isStr(we?.playlistId) && we.playlistId) || null,
      playlistIndex: typeof we?.index === 'number' && Number.isFinite(we.index) ? we.index : null,
      startTimeSecs: typeof we?.startTimeSeconds === 'number' && we.startTimeSeconds > 0 ? Math.floor(we.startTimeSeconds) : null,
      indexIsZeroBased: typeof we?.index === 'number',
    };
  }
  if (lastHover && lastHover.target?.videoId && Date.now() - lastHover.ts < 10_000) {
    return lastHover.target;
  }
  return null;
}

/* @ytho-strip-start */
const wtHoverDispatchers = new WeakMap();

function getSharedHoverDispatcher(doc) {
  let state = wtHoverDispatchers.get(doc);
  if (state) return state;
  state = { entries: [], lastTarget: null };
  wtHoverDispatchers.set(doc, state);

  doc.addEventListener(
    'pointerover',
    (ev) => {
      if (doc.hidden === true) return;
      const target = ev.target;
      if (target && target === state.lastTarget) return;
      const entries = state.entries;
      const now = Date.now();
      let anyEligible = false;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].isEligible(ev, now)) {
          anyEligible = true;
          break;
        }
      }
      if (!anyEligible) return;
      state.lastTarget = target || null;
      const el = target && target.nodeType === 3 ? target.parentElement : target;
      const directAnchor = el && isFn(el.closest) ? el.closest('a[href]') : null;
      for (let i = 0; i < entries.length; i++) {
        entries[i].onOver(ev, now, el, directAnchor);
      }
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'pointerout',
    (ev) => {
      state.lastTarget = null;
      const entries = state.entries;
      for (let i = 0; i < entries.length; i++) {
        entries[i].onOut(ev);
      }
    },
    { passive: true, capture: true }
  );

  return state;
}

export function wtCreateHoverDwell(ctx, opts) {
  const { win, doc, natives } = ctx;
  const schedTimeout = natives?.setTimeout || setTimeout;
  const dwellMs = opts.dwellMs ?? 135;
  const cooldownMs = Math.max(200, opts.cooldownMs ?? 250);

  let hoverTimer = null;
  let hoveredKey = null;
  let hoveredHost = null;
  let scrollCooldownUntil = 0;
  let dispatcher = null;

  function clearHoverState() {
    hoverTimer = clearTimer(natives, hoverTimer);
    hoveredKey = null;
    hoveredHost = null;
  }

  function clear() {
    clearHoverState();
    if (dispatcher) dispatcher.lastTarget = null;
  }

  function bumpCooldown(ms = cooldownMs) {
    scrollCooldownUntil = Math.max(scrollCooldownUntil, Date.now() + ms);
    clear();
  }

  let attached = false;
  function attach() {
    if (attached || !doc || !isFn(doc.addEventListener)) return;
    attached = true;

    const onScrollOrWheel = () => {
      scrollCooldownUntil = Date.now() + cooldownMs;
      clear();
    };
    onSharedEvent(doc, 'scroll', onScrollOrWheel, { passive: true, capture: true });
    onSharedEvent(doc, 'wheel', onScrollOrWheel, { passive: true, capture: true });
    if (win && win !== doc && isFn(win.addEventListener)) {
      onSharedEvent(win, 'scroll', onScrollOrWheel, { passive: true });
      onSharedEvent(win, 'wheel', onScrollOrWheel, { passive: true });
    }

    dispatcher = getSharedHoverDispatcher(doc);
    dispatcher.entries.push({
      isEligible(ev, now) {
        return now >= scrollCooldownUntil && opts.isEnabled() && opts.allowPointer(ev);
      },
      onOver(ev, now, el, directAnchor) {
        if (now < scrollCooldownUntil || !opts.isEnabled() || !opts.allowPointer(ev)) return;
        const resolved = opts.resolve(ev, el, directAnchor);
        if (!resolved || !resolved.key) return;
        if (resolved.key === hoveredKey) return;
        clearHoverState();
        hoveredKey = resolved.key;
        hoveredHost = resolved.host;
        hoverTimer = schedTimeout(() => {
          hoverTimer = null;
          if (hoveredKey !== resolved.key || Date.now() < scrollCooldownUntil) return;
          opts.onDwell(resolved);
        }, dwellMs);
      },
      onOut(ev) {
        if (hoveredKey === null && hoverTimer === null) return;
        const rel = ev.relatedTarget;
        if (rel && hoveredHost && isFn(hoveredHost.contains) && hoveredHost.contains(rel)) return;
        if (rel && opts.keepOnRelated?.(rel, hoveredHost, hoveredKey)) return;
        const prevKey = hoveredKey;
        clear();
        if (prevKey !== null) opts.onLeave?.(prevKey);
      },
    });
  }

  runWhenDomReady(ctx, attach);
  return { clear, bumpCooldown };
}
/* @ytho-strip-end */
