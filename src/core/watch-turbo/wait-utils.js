import { isFn } from '../dom-helpers.js';

export function wtCreateAbortController(win) {
  const AC = win?.AbortController || globalThis.AbortController;
  return isFn(AC) ? new AC() : null;
}

export function wtSafeAbort(ac, reason) {
  try {
    reason !== undefined ? ac?.abort?.(reason) : ac?.abort?.();
  } catch {}
}

export function wtBindAbortSignal(reqSignal, onAbort) {
  if (!reqSignal) return () => {};
  if (reqSignal.aborted) {
    onAbort();
    return () => {};
  }
  if (!isFn(reqSignal.addEventListener)) return () => {};
  let active = true;
  const handler = () => {
    if (!active) return;
    active = false;
    onAbort();
  };
  reqSignal.addEventListener('abort', handler, { once: true });
  return () => {
    if (active && isFn(reqSignal.removeEventListener)) reqSignal.removeEventListener('abort', handler);
    active = false;
  };
}

export function wtWaitFlightWithAbort(promise, reqSignal, abortController) {
  if (!reqSignal || (!reqSignal.aborted && !isFn(reqSignal.addEventListener))) {
    return promise.then((rec) => ({ aborted: false, rec }));
  }
  return new Promise((resolve) => {
    let settled = false;
    let detach = () => {};
    const finish = (val) => {
      if (settled) return;
      settled = true;
      detach();
      resolve(val);
    };
    detach = wtBindAbortSignal(reqSignal, () => {
      wtSafeAbort(abortController);
      finish({ aborted: true });
    });
    promise.then(
      (rec) => finish({ aborted: false, rec }),
      () => finish({ aborted: false, rec: null })
    );
  });
}

export function wtWaitFlightWithTimeoutAndAbort(promise, reqSignal, abortController, timeoutMs) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timerId = null;
    let detach = () => {};
    const cleanup = () => {
      if (timerId !== null) {
        try {
          clearTimeout(timerId);
        } catch {}
        timerId = null;
      }
      try {
        detach();
      } catch {}
    };
    const fail = (err, doAbort) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (doAbort) wtSafeAbort(abortController);
      reject(err);
    };
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    if (promise && isFn(promise.then)) {
      promise.then(
        (rec) => {
          if (abortController?.signal?.aborted) {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            fail(err, false);
            return;
          }
          succeed(rec);
        },
        (err) => fail(err instanceof Error ? err : new Error(String(err)), false)
      );
    } else {
      succeed(promise);
    }
    if (reqSignal) {
      const onAbort = () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        fail(err, true);
      };
      if (reqSignal.aborted) {
        onAbort();
      } else if (isFn(reqSignal.addEventListener)) {
        const handler = onAbort;
        detach = () => {
          if (isFn(reqSignal.removeEventListener)) {
            try {
              reqSignal.removeEventListener('abort', handler);
            } catch {}
          }
        };
        try {
          reqSignal.addEventListener('abort', handler, { once: true });
        } catch {}
      }
    }
    if (!settled) {
      timerId = setTimeout(() => {
        const err = new Error('Timed out.');
        err.name = 'TimeoutError';
        fail(err, true);
      }, ms);
    }
  });
}

export function wtCancelBodySafe(res) {
  try {
    const p = res?.body?.cancel?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}
}

export function wtMakeTimeoutError(msg) {
  const err = new Error(msg);
  err.name = 'TimeoutError';
  return err;
}

export function wtReadWithIdleTimeout(win, reader, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const clear = () => {
      if (timer !== null) {
        try { (win.clearTimeout || globalThis.clearTimeout)(timer); } catch {}
        timer = null;
      }
    };
    const st = win.setTimeout || globalThis.setTimeout;
    if (isFn(st)) {
      timer = st(() => {
        if (settled) return;
        settled = true;
        timer = null;
        resolve({ timedOut: true });
      }, ms);
    }
    Promise.resolve(reader.read()).then(
      (out) => {
        if (settled) return;
        settled = true;
        clear();
        resolve(out);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clear();
        reject(err);
      }
    );
  });
}
