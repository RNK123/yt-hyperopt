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
  const cancelBody = () => {
    if (!res || bodyConsumed) return;
    bodyConsumed = true;
    sbCancelBodySafe(res);
  };
  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });
  timeoutPromise.catch(() => {});
  try {
    const opts = { priority: 'low' };
    if (AC && setTimeoutFn) {
      ctrl = new AC();
      opts.signal = ctrl.signal;
      timeoutId = setTimeoutFn(() => {
        timeoutId = null;
        timedOut = true;
        try {
          ctrl.abort();
        } catch {}
        cancelBody();
        try {
          rejectTimeout?.(new Error('sb-direct-timeout'));
        } catch {}
      }, SB_DIRECT_FETCH_TIMEOUT_MS);
    }
    const fetchPromise = nativeFetch(url, opts);
    fetchPromise.then((lateRes) => {
      if (timedOut) sbCancelBodySafe(lateRes);
    }, () => {});
    res = timeoutId !== null ? await Promise.race([fetchPromise, timeoutPromise]) : await fetchPromise;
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
    // The JSON parse consumes the body; bound it too in case a hanging
    // stream never rejects on abort, and cancel the body if it fails.
    bodyConsumed = true;
    let json;
    try {
      json = timeoutId !== null ? await Promise.race([res.json(), timeoutPromise]) : await res.json();
    } catch {
      sbCancelBodySafe(res);
      return { status: 'failed', segments: [] };
    }
    const match = Array.isArray(json) ? json.find((x) => x && x.videoID === videoId) : null;
    const segments = filterValidSegments(match && Array.isArray(match.segments) ? match.segments : []);
    return { status: 'ok', segments };
  } catch {
    cancelBody();
    return { status: 'failed', segments: [] };
  } finally {
    if (timeoutId !== null) {
      try {
        if (clearTimeoutFn) clearTimeoutFn(timeoutId);
      } catch {}
      timeoutId = null;
    }
  }
}
