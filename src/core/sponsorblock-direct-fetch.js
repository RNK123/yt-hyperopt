import { isFn } from './dom-helpers.js';
import { computeHashPrefix, filterValidSegments } from './sponsorblock/segment-utils.js';

export const SB_DIRECT_FETCH_TIMEOUT_MS = 4500;

export function sbCancelBodySafe(res) {
  if (!res) return;
  try {
    const maybePromise = res.body?.cancel?.();
    if (maybePromise && isFn(maybePromise.catch)) maybePromise.catch(() => {});
  } catch {}
}

export async function sbFetchDirectSegments({ videoId, catsArr, nativeFetch, win, natives }) {
  const prefix = await computeHashPrefix(videoId, win.crypto?.subtle);
  if (!prefix) return { status: 'failed', segments: [] };
  const cats = encodeURIComponent(JSON.stringify(catsArr));
  const url = `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${cats}`;
  const AC = isFn(win.AbortController)
    ? win.AbortController
    : typeof AbortController === 'function'
      ? AbortController
      : null;
  const setTimeoutFn = isFn(natives.setTimeout)
    ? natives.setTimeout
    : typeof setTimeout === 'function'
      ? setTimeout
      : null;
  const clearTimeoutFn = isFn(natives.clearTimeout)
    ? natives.clearTimeout
    : typeof clearTimeout === 'function'
      ? clearTimeout
      : null;
  let ctrl = null;
  let timeoutId = null;
  let rejectTimeout = null;
  let res = null;
  let bodyConsumed = false;
  let timedOut = false;

  const clearPendingTimeout = () => {
    if (timeoutId !== null) {
      try {
        if (clearTimeoutFn) clearTimeoutFn(timeoutId);
      } catch {}
      timeoutId = null;
    }
  };
  const cancelBody = () => {
    if (!res || bodyConsumed) return;
    bodyConsumed = true;
    sbCancelBodySafe(res);
  };
  const createTimeoutPromise = () => {
    if (!setTimeoutFn) return null;
    const p = new Promise((_, reject) => {
      rejectTimeout = reject;
    });
    p.catch(() => {});
    timeoutId = setTimeoutFn(() => {
      timeoutId = null;
      timedOut = true;
      if (ctrl) {
        try { ctrl.abort(); } catch {}
      }
      cancelBody();
      try { rejectTimeout?.(new Error('sb-direct-timeout')); } catch {}
    }, SB_DIRECT_FETCH_TIMEOUT_MS);
    return p;
  };

  try {
    const opts = { priority: 'low' };
    if (AC) {
      ctrl = new AC();
      opts.signal = ctrl.signal;
    }
    // Always arm 5s timeout even when AbortController is unavailable.
    const fetchTimeoutPromise = createTimeoutPromise();
    const fetchPromise = nativeFetch(url, opts);
    fetchPromise.then((lateRes) => {
      if (timedOut) sbCancelBodySafe(lateRes);
    }, () => {});
    res = fetchTimeoutPromise ? await Promise.race([fetchPromise, fetchTimeoutPromise]) : await fetchPromise;
    clearPendingTimeout();
    if (!res) return { status: 'failed', segments: [] };
    if (res.status === 404) {
      cancelBody();
      return { status: 'notFound', segments: [] };
    }
    if (!res.ok) {
      cancelBody();
      return { status: 'failed', segments: [] };
    }
    if (!isFn(res.json)) {
      cancelBody();
      return { status: 'failed', segments: [] };
    }
    // Keep bodyConsumed = false until await res.json() resolves so error/timeout
    // catches still cancel an unconsumed/hung response body.
    const jsonTimeoutPromise = createTimeoutPromise();
    let json;
    try {
      json = jsonTimeoutPromise ? await Promise.race([res.json(), jsonTimeoutPromise]) : await res.json();
      bodyConsumed = true;
    } catch {
      cancelBody();
      return { status: 'failed', segments: [] };
    } finally {
      clearPendingTimeout();
    }
    const match = Array.isArray(json) ? json.find((x) => x && x.videoID === videoId) : null;
    const segments = filterValidSegments(match && Array.isArray(match.segments) ? match.segments : []);
    return { status: 'ok', segments };
  } catch {
    cancelBody();
    return { status: 'failed', segments: [] };
  } finally {
    clearPendingTimeout();
  }
}
