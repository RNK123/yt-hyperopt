const WT_IDLE_SCROLL_PAUSE_MS = 220;
const WT_IDLE_MAX_UI_SLICE_JOBS = 256;
const WT_IDLE_UI_SLICE_BUDGET_MS = 6;
const WT_IDLE_MAX_TRACKED_IDS = 512;

export function wtIdleCreateUiSliceQueue({ ctx, win, enqueueMicrotask, nowMs, hasMicroJobs }) {
  const highIds = [];
  const highFns = [];
  const sliceIds = [];
  const sliceFns = [];
  let highHead = 0;
  let sliceHead = 0;
  let scheduled = false;
  let scrollTimer = null;
  let port1 = null;
  let port2 = null;
  let nativeAdd = null;
  let nativeInst = null;
  let scrollActiveUntil = 0;
  const cancelled = new Set();
  const rehomed = new Map();

  const hasPending = () => highHead < highFns.length || sliceHead < sliceFns.length;
  const pendingCount = () => (highFns.length - highHead) + (sliceFns.length - sliceHead);

  function clear() {
    highIds.length = 0; highFns.length = 0; highHead = 0;
    sliceIds.length = 0; sliceFns.length = 0; sliceHead = 0;
    scheduled = false;
    if (scrollTimer !== null) {
      try { (ctx.natives?.clearTimeout || win?.clearTimeout || clearTimeout)(scrollTimer); } catch {}
      scrollTimer = null;
    }
    if (!hasMicroJobs()) cancelled.clear();
  }

  function rehome() {
    if (typeof nativeAdd === 'function' && nativeInst && hasPending()) {
      const move = (ids, fns, head, priority) => {
        for (let i = head; i < fns.length; i++) {
          const cb = fns[i], id = ids[i]; fns[i] = null; ids[i] = 0;
          if (!cb || (id < 0 && cancelled.delete(id))) continue;
          try {
            const wrapped = () => { rehomed.delete(id); cb(); };
            const nativeId = nativeAdd.call(nativeInst, wrapped, priority, 0);
            if (id < 0 && nativeId != null) {
              if (rehomed.size >= WT_IDLE_MAX_TRACKED_IDS) rehomed.delete(rehomed.keys().next().value);
              rehomed.set(id, nativeId);
            }
          } catch {}
        }
      };
      move(highIds, highFns, highHead, 3);
      move(sliceIds, sliceFns, sliceHead, 1);
    }
    clear();
  }

  function flush() {
    scheduled = false;
    if (!hasPending()) { clear(); return; }
    const paintedAt = ctx.__wtIdleUiPaintedAt?.() || 0;
    if (paintedAt > 0 && scrollActiveUntil > 0) {
      const remaining = scrollActiveUntil - Date.now();
      if (remaining > 0) {
        const st = ctx.natives?.setTimeout || win?.setTimeout;
        if (typeof st === 'function') {
          scheduled = true;
          scrollTimer = st(() => { scrollTimer = null; scheduled = false; if (hasPending()) flush(); }, Math.min(WT_IDLE_SCROLL_PAUSE_MS, remaining));
          return;
        }
      } else scrollActiveUntil = 0;
    }
    const start = nowMs(); let ran = 0;
    try {
      while (hasPending()) {
        let cb, id;
        if (highHead < highFns.length) { const i = highHead++; id = highIds[i]; cb = highFns[i]; highIds[i] = 0; highFns[i] = null; }
        else { const i = sliceHead++; id = sliceIds[i]; cb = sliceFns[i]; sliceIds[i] = 0; sliceFns[i] = null; }
        if (!cb || (id < 0 && cancelled.delete(id))) continue;
        try { cb(); } catch (err) { win.yt?.logging?.errors?.log?.(err); }
        ran++;
        if (hasPending() && ran >= 1 && nowMs() - start >= WT_IDLE_UI_SLICE_BUDGET_MS) break;
      }
    } finally {
      if (highHead >= highFns.length) { highIds.length = 0; highFns.length = 0; highHead = 0; }
      if (sliceHead >= sliceFns.length) { sliceIds.length = 0; sliceFns.length = 0; sliceHead = 0; }
      if (!hasPending() && !hasMicroJobs() && cancelled.size) cancelled.clear();
      if (hasPending()) schedule();
    }
  }

  function schedule() {
    if (scheduled || !hasPending()) return;
    scheduled = true;
    if (!port2 && typeof win?.MessageChannel === 'function') {
      try { const mc = new win.MessageChannel(); port1 = mc.port1; port2 = mc.port2; port1.onmessage = flush; port1.unref?.(); port2.unref?.(); } catch { port1 = null; port2 = null; }
    }
    if (port2) { try { port2.postMessage(0); return; } catch {} }
    const st = ctx.natives?.setTimeout || win?.setTimeout;
    if (typeof st === 'function') st(flush, 0); else enqueueMicrotask(flush);
  }

  function enqueue(fn, high, id) { (high ? highIds : sliceIds).push(id); (high ? highFns : sliceFns).push(fn); schedule(); }
  function cancel(id) {
    if (id < 0 && (hasMicroJobs() || hasPending())) {
      if (cancelled.size >= WT_IDLE_MAX_TRACKED_IDS) {
        const oldest = cancelled.values().next().value;
        if (oldest !== undefined) cancelled.delete(oldest);
      }
      cancelled.add(id);
      return true;
    }
    return false;
  }
  function setNativeScheduler(add, inst) { nativeAdd = add; nativeInst = inst; }
  function setScrollActiveUntil(until) { scrollActiveUntil = until; }
  function isPending(id) { return cancelled.has(id) || hasPending(); }
  function isScrollActive() { return scrollActiveUntil > 0; }

  return { hasPending, pendingCount, clear, rehome, flush, schedule, enqueue, cancel, setNativeScheduler, setScrollActiveUntil, isPending, isScrollActive, rehomed, cancelled };
}
