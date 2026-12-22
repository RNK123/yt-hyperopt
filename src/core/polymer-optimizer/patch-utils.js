import { isFn, isObj } from '../dom-helpers/primitives.js';

export function poMarkWrapped(fn) {
  try { fn.__ytHyperOptWrapped = true; } catch { try { Object.defineProperty(fn, '__ytHyperOptWrapped', { value: true }); } catch {} }
  return fn;
}

export function poMarkPatched(proto, markerKey = '__ytHyperOptPatched') {
  if (!proto || proto[markerKey]) return false;
  try { Object.defineProperty(proto, markerKey, { value: true, configurable: true }); } catch {}
  return true;
}

let poActiveWrapCollector = null;
export function poCollectWrappedMethods(fn) {
  const prev = poActiveWrapCollector;
  const collected = [];
  poActiveWrapCollector = collected;
  try { fn(); } finally { poActiveWrapCollector = prev; }
  return collected;
}

export function poWrapMethod(target, method, buildWrapper) {
  if (!isObj(target)) return;
  const orig = target[method];
  if (!isFn(orig)) return;
  if (orig.__ytHyperOptWrapped) { if (poActiveWrapCollector && !poActiveWrapCollector.includes(method)) poActiveWrapCollector.push(method); return; }
  const wrapped = poMarkWrapped(buildWrapper(orig));
  try { target[method] = wrapped; if (poActiveWrapCollector && !poActiveWrapCollector.includes(method)) poActiveWrapCollector.push(method); } catch {}
}

// Polymer.legacyOptimizations=true (watch.html) defers copying methods from ctor.generatedFrom onto ctor.prototype until _registered() runs on first instantiation.
export function poPatchPolymerTarget(ctor, applyToTarget, markerKey = '__ytHyperOptPatched') {
  const proto = ctor?.prototype;
  if (!poMarkPatched(proto, markerKey)) return;
  if (isObj(ctor.generatedFrom)) applyToTarget(ctor.generatedFrom);
  applyToTarget(proto);
  if (isFn(proto._registered)) {
    if (!Object.hasOwn(proto, '__ythoRegCbs') || !Array.isArray(proto.__ythoRegCbs)) {
      const cbs = [applyToTarget];
      try { Object.defineProperty(proto, '__ythoRegCbs', { value: cbs, configurable: true }); } catch {}
      poWrapMethod(proto, '_registered', (origRegistered) => function hyperAfterRegistered() {
        const res = origRegistered.apply(this, arguments);
        if (!Object.hasOwn(proto, '__ythoRegDone') || !proto.__ythoRegDone) {
          try { Object.defineProperty(proto, '__ythoRegDone', { value: true, configurable: true }); } catch { proto.__ythoRegDone = true; }
          for (let i = 0; i < cbs.length; i++) cbs[i](proto);
        }
        return res;
      });
    } else proto.__ythoRegCbs.push(applyToTarget);
  }
}

export function poDeferAfterFsPolish(win, getUntil, instance, slotKey, invoke) {
  let state = instance[slotKey];
  if (!state) {
    state = { pending: false, invoke: null };
    try { Object.defineProperty(instance, slotKey, { value: state, configurable: true, writable: true }); } catch { instance[slotKey] = state; }
  }
  state.invoke = invoke;
  if (state.pending) return;
  state.pending = true;
  const scheduleTimer = isFn(win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
  const runAfterWindow = () => {
    const rem = getUntil() - Date.now();
    if (rem > 0) { scheduleTimer(runAfterWindow, rem); return; }
    const raf = isFn(win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : (cb) => scheduleTimer(cb, 0);
    raf(() => { state.pending = false; const fn = state.invoke; state.invoke = null; if (isFn(fn)) fn(); });
  };
  scheduleTimer(runAfterWindow, Math.max(0, getUntil() - Date.now()));
}
