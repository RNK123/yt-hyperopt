import { clearTimer, dispatchJsonEvent, isFn, isObj, isStr } from '../dom-helpers.js';

let sbReqSeq = 0;

export function requestSegmentsViaBridge(win, doc, natives, videoId, categories) {
  if (!isFn(win.CustomEvent) || !isFn(win.dispatchEvent) || !isFn(win.addEventListener) || !isFn(win.removeEventListener)) {
    return null;
  }

  const id = `sb_${++sbReqSeq}`;
  const parseDetail = (d) => (isStr(d) ? JSON.parse(d) : d);
  let acked = false;
  let timer = null;
  let settled = false;
  let resolvePromise = null;

  const onAck = (ev) => {
    if (ev?.detail != null) {
      try {
        const msg = parseDetail(ev.detail);
        if (msg?.id && msg.id !== id) return;
      } catch {
        return;
      }
    }
    acked = true;
  };

  const finish = (payload) => {
    if (settled) return;
    settled = true;
    timer = clearTimer(natives, timer);
    win.removeEventListener('yt-hyperopt:sb-res', onRes);
    resolvePromise?.(payload);
  };

  const onRes = (ev) => {
    let msg;
    try { msg = parseDetail(ev.detail); } catch { return; }
    if (!msg || msg.id !== id) return;
    const payload = isObj(msg.result) ? msg.result : msg;
    finish({ ok: Boolean(payload.ok), segments: Array.isArray(payload.segments) ? payload.segments : [] });
  };

  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  win.addEventListener('yt-hyperopt:sb-ack', onAck);
  win.addEventListener('yt-hyperopt:sb-res', onRes);
  // Arm 250 ms ack timer unconditionally before dispatch so slow/missing acks cannot hang.
  timer = natives.setTimeout(() => {
    if (!acked) {
      win.removeEventListener('yt-hyperopt:sb-ack', onAck);
      finish({ ok: false, segments: [] });
    }
  }, 250);
  // dispatchJsonEvent serializes ev.detail as a JSON string for Firefox Xray safety.
  if (!dispatchJsonEvent(win, 'yt-hyperopt:sb-req', { id, videoId, categories })) acked = false;
  win.removeEventListener('yt-hyperopt:sb-ack', onAck);

  if (!acked) {
    timer = clearTimer(natives, timer);
    win.removeEventListener('yt-hyperopt:sb-res', onRes);
    return null;
  }
  timer = clearTimer(natives, timer);
  if (!settled) timer = natives.setTimeout(() => finish({ ok: false, segments: [] }), 4000);
  return promise;
}