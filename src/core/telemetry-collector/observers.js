import { isFn, isStr } from '../dom-helpers.js';

export function tcClassifyPath(pathname) {
  if (!isStr(pathname)) return 'other';
  if (pathname === '/watch' || pathname.startsWith('/watch?')) return 'watch';
  if (pathname.startsWith('/shorts/')) return 'shorts';
  return pathname === '/' || pathname === '' ? 'home' : 'other';
}

export function tcSampleLiveDomCount(doc) {
  try {
    const list = isFn(doc?.getElementsByTagName) ? doc.getElementsByTagName('*') : null;
    return list && Number.isFinite(list.length) ? list.length : null;
  } catch {
    return null;
  }
}

export function telemetryPushBounded(arr, value, maxLen) {
  if (!Number.isFinite(value) || value < 0) return;
  if (arr.length >= maxLen) arr.shift();
  arr.push(Math.round(value));
}

const tcSupportedEntryTypesCache = new WeakMap();

function tcGetSupportedEntryTypes(win) {
  const po = win?.PerformanceObserver;
  if (!po) return null;
  if (tcSupportedEntryTypesCache.has(po)) return tcSupportedEntryTypesCache.get(po);
  const raw = po.supportedEntryTypes;
  const cached = Array.isArray(raw) ? new Set(raw) : null;
  tcSupportedEntryTypesCache.set(po, cached);
  return cached;
}

export function tcAttachPerfObserver(win, type, opts, onEntries) {
  try {
    if (!isFn(win?.PerformanceObserver)) return null;
    const supported = tcGetSupportedEntryTypes(win);
    if (supported && !supported.has(type)) return null;
    const obs = new win.PerformanceObserver((list) => {
      const entries = list?.getEntries?.();
      if (entries) onEntries(entries, obs);
    });
    obs.observe(opts);
    return obs;
  } catch {
    return null;
  }
}

export function tcAttachEventTimingObserver(state) {
  return tcAttachPerfObserver(state.win, 'event', {
    type: 'event', durationThreshold: state.thresholdMs, buffered: true,
  }, (entries) => {
    if (state.getDestroyed()) return;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      const iid = Number(e?.interactionId) || 0;
      if (iid <= 0) continue;
      const dur = Number(e?.duration);
      if (!Number.isFinite(dur) || dur < state.thresholdMs || dur > state.maxInteractionMs) continue;
      const rounded = Math.round(dur);
      if (iid === state.getLastInteractionId()) {
        if (rounded > state.getLastInteractionDur()) {
          state.setLastInteractionDur(rounded);
          const arr = state.pendingTimings.interactionMs;
          if (arr.length > 0) arr[arr.length - 1] = rounded;
          if (!state.getLastInteractionCountedSlow() && rounded >= state.slowInteractionMs) {
            state.setLastInteractionCountedSlow(true);
            state.onSlowInteraction();
          }
        }
      } else {
        state.setLastInteractionId(iid);
        state.setLastInteractionDur(rounded);
        state.setLastInteractionCountedSlow(rounded >= state.slowInteractionMs);
        telemetryPushBounded(state.pendingTimings.interactionMs, rounded, state.maxSamples);
        if (state.getLastInteractionCountedSlow()) state.onSlowInteraction();
      }
      state.onMaxInteraction(rounded);
    }
  });
}

export function tcAttachLongTaskObserver(win, onTask) {
  const onEntries = (entries) => {
    for (let i = 0; i < entries.length; i += 1) {
      const dur = entries[i]?.duration;
      if (Number.isFinite(dur) && dur > 0) onTask(dur);
    }
  };
  return tcAttachPerfObserver(win, 'longtask', { type: 'longtask', buffered: true }, onEntries) ||
    tcAttachPerfObserver(win, 'longtask', { entryTypes: ['longtask'] }, onEntries);
}

export function tcAttachPaintAndLcpObservers(win, state) {
  let paintObserver = null;
  let lcpObserver = null;
  paintObserver = tcAttachPerfObserver(win, 'paint', { type: 'paint', buffered: true }, (entries, obs) => {
    if (state.isFcpDone()) {
      try { obs.disconnect(); } catch {}
      paintObserver = null;
      state.setPaintObserver(null);
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (e?.name === 'first-contentful-paint' && Number.isFinite(e.startTime) && e.startTime >= 0) {
        state.onFcp(e.startTime);
        try { obs.disconnect(); } catch {}
        paintObserver = null;
        state.setPaintObserver(null);
        break;
      }
    }
  });
  lcpObserver = tcAttachPerfObserver(win, 'largest-contentful-paint', { type: 'largest-contentful-paint', buffered: true }, (entries, obs) => {
    if (state.isLcpDone()) {
      try { obs.disconnect(); } catch {}
      lcpObserver = null;
      state.setLcpObserver(null);
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const t = entries[i]?.startTime;
      if (Number.isFinite(t) && t >= 0 && t <= state.maxColdLoadMs) state.onLcp(t);
    }
  });
  state.setPaintObserver(paintObserver);
  state.setLcpObserver(lcpObserver);
}

export function tcAttachEventTimingDeferred(doc, addTrackedListener, attachEventTimingObserver) {
  if (doc?.readyState === 'loading' && isFn(doc?.addEventListener)) {
    const onFirstTrigger = () => attachEventTimingObserver();
    addTrackedListener(doc, 'pointerdown', onFirstTrigger, { passive: true, capture: true, once: true });
    addTrackedListener(doc, 'keydown', onFirstTrigger, { passive: true, capture: true, once: true });
    addTrackedListener(doc, 'DOMContentLoaded', onFirstTrigger, { once: true });
  } else {
    attachEventTimingObserver();
  }
}
