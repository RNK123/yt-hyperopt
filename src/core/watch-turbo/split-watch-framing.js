import { SAFE_YTI_HEADERS, forEachHeader, isFn, isStr, makeAbortError } from '../dom-helpers.js';
import { extractGooglevideoOrigins } from './extractors.js';
import { concatUint8Chunks, wtBindAbortSignal, wtCreateAbortController, wtSafeAbort, wtIsJsonObjectBytes, wtIsJsonObjectText, wtTrimPayloadAndCount } from './body-utils.js';
import { bytesIncludesAscii, extractGooglevideoOriginsFromBytes } from './stream-scanner.js';
import { trimWatchNextPayload } from '../payload-trimmer.js';

const SPLIT_BYTES_UNPLAYABLE = [34, 85, 78, 80, 76, 65, 89, 65, 66, 76, 69, 34]; // "UNPLAYABLE"
const SPLIT_BYTES_LOGIN_REQUIRED = [34, 76, 79, 71, 73, 78, 95, 82, 69, 81, 85, 73, 82, 69, 68, 34]; // "LOGIN_REQUIRED"
const SPLIT_BYTES_STATUS_OK = [34, 115, 116, 97, 116, 117, 115, 34, 58, 34, 79, 75, 34]; // "status":"OK"
const SPLIT_BYTES_STATUS_OK_SP = [34, 115, 116, 97, 116, 117, 115, 34, 58, 32, 34, 79, 75, 34]; // "status": "OK"
const SPLIT_BYTES_STATUS_ERROR = [34, 115, 116, 97, 116, 117, 115, 34, 58, 34, 69, 82, 82, 79, 82, 34]; // "status":"ERROR"
const SPLIT_BYTES_STATUS_ERROR_SP = [34, 115, 116, 97, 116, 117, 115, 34, 58, 32, 34, 69, 82, 82, 79, 82, 34]; // "status": "ERROR"
const SPLIT_BYTES_BKA_ENF = [34, 98, 107, 97, 69, 110, 102, 111, 114, 99, 101, 109, 101, 110, 116, 77, 101, 115, 115, 97, 103, 101, 86, 105, 101, 119, 77, 111, 100, 101, 108, 34]; // "bkaEnforcementMessageViewModel"
const SPLIT_BYTES_ENF_VM = [34, 101, 110, 102, 111, 114, 99, 101, 109, 101, 110, 116, 77, 101, 115, 115, 97, 103, 101, 86, 105, 101, 119, 77, 111, 100, 101, 108, 34]; // "enforcementMessageViewModel"

const SPLIT_NEXT_TIMEOUT_MS = 3500;

const SPLIT_PLAYER_PREFIX = '[{"responseContext":{},"playerResponse":';
const SPLIT_PLAYER_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE","subStreamResponseCompleted":true}';
const SPLIT_NEXT_PREFIX = ',{"responseContext":{},"watchNextResponse":';
const SPLIT_NEXT_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE","subStreamResponseCompleted":true}]';

const firefoxEnvCache = new WeakMap();
function isFirefoxEnv(win) {
  if (!win || typeof win !== 'object') return false;
  let cached = firefoxEnvCache.get(win);
  if (cached === undefined) {
    cached = /Firefox\//i.test(String(win.navigator?.userAgent || ''));
    firefoxEnvCache.set(win, cached);
  }
  return cached;
}

export function canUseSplitWatch(win, rt) {
  if (!rt || !isFn(win?.ReadableStream) || !isFn(win?.Response)) return false;
  return Boolean(rt.enc?.());
}

export function shouldUseSplitWatch(win, rt) {
  if (!rt || (!rt.bufferedGw && !isFirefoxEnv(win))) return false;
  if (rt.splitNextBackoffUntil && Date.now() < rt.splitNextBackoffUntil) return false;
  return canUseSplitWatch(win, rt);
}

const SPLIT_FRAMING_STRS = [
  [SPLIT_PLAYER_PREFIX, SPLIT_PLAYER_SUFFIX],
  [SPLIT_NEXT_PREFIX, SPLIT_NEXT_SUFFIX],
];
const cachedSplitFraming = [null, null];
export function getSplitFramingBytes(encoder, isNext) {
  const idx = isNext ? 1 : 0;
  return (
    cachedSplitFraming[idx] ||
    (cachedSplitFraming[idx] = {
      prefix: encoder.encode(SPLIT_FRAMING_STRS[idx][0]),
      suffix: encoder.encode(SPLIT_FRAMING_STRS[idx][1]),
    })
  );
}

export async function readSplitPlayerResponse(res, shouldCancel = null, rejectUnplayable = false) {
  if (isFn(res.arrayBuffer)) {
    const playerBytes = new Uint8Array(await res.arrayBuffer());
    if (!wtIsJsonObjectBytes(playerBytes)) return { invalid: true };
    if (
      rejectUnplayable &&
      (bytesIncludesAscii(playerBytes, SPLIT_BYTES_UNPLAYABLE) ||
        bytesIncludesAscii(playerBytes, SPLIT_BYTES_LOGIN_REQUIRED) ||
        ((bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_ERROR) ||
          bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_ERROR_SP) ||
          bytesIncludesAscii(playerBytes, SPLIT_BYTES_BKA_ENF) ||
          bytesIncludesAscii(playerBytes, SPLIT_BYTES_ENF_VM)) &&
          !bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_OK) &&
          !bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_OK_SP)))
    ) {
      return { invalid: true };
    }
    if (shouldCancel?.()) return { cancelled: true };
    return { playerRes: playerBytes, gvOrigins: extractGooglevideoOriginsFromBytes(playerBytes, 2) };
  }
  const playerText = await res.text();
  if (!wtIsJsonObjectText(playerText)) return { invalid: true };
  if (
    rejectUnplayable &&
    (playerText.includes('"UNPLAYABLE"') ||
      playerText.includes('"LOGIN_REQUIRED"') ||
      ((playerText.includes('"status":"ERROR"') ||
        playerText.includes('"status": "ERROR"') ||
        playerText.includes('"bkaEnforcementMessageViewModel"') ||
        playerText.includes('"enforcementMessageViewModel"')) &&
        !playerText.includes('"status":"OK"') &&
        !playerText.includes('"status": "OK"')))
  ) {
    return { invalid: true };
  }
  if (shouldCancel?.()) return { cancelled: true };
  return { playerRes: playerText, gvOrigins: extractGooglevideoOrigins(playerText, 2) };
}

export function extractCleanSplitHeaders(input, init, rt) {
  const out = {};
  const accept = (k, v) => {
    if (v == null) return;
    const lower = String(k).toLowerCase();
    if (!SAFE_YTI_HEADERS.has(lower)) return;
    const val = String(v).trim();
    if (val) out[lower] = val;
  };
  const src = init?.headers || (!isStr(input) && input?.headers) || null;
  if (src && !isFn(src.next)) forEachHeader(src, accept);
  const fallback = rt.authHdr();
  for (const [k, v] of Object.entries(fallback)) {
    if (!out[k] && v != null) out[k] = v;
  }
  out['content-type'] = 'application/json';
  return out;
}

export function splitWatchPreparePlayer(ctx, context, playerRequest, speculative, headers, priority, signal) {
  const rawPlayerBody = { context, ...playerRequest };
  const patchedPlayerBody = ctx.patchPlaybackPayload
    ? ctx.patchPlaybackPayload(rawPlayerBody, { speculative })
    : rawPlayerBody;
  const playerOpts = {
    method: 'POST',
    credentials: 'include',
    priority,
    headers,
    body: JSON.stringify(patchedPlayerBody),
  };
  if (signal) playerOpts.signal = signal;
  return { playerOpts, shieldPatched: patchedPlayerBody !== rawPlayerBody };
}

export function splitWatchFrameChunk(encoder, payload, isNext) {
  const bodyBytes = payload instanceof Uint8Array ? payload : payload?.bodyBytes || null;
  if (bodyBytes) {
    const { prefix, suffix } = getSplitFramingBytes(encoder, isNext);
    return concatUint8Chunks([prefix, bodyBytes, suffix], prefix.byteLength + bodyBytes.byteLength + suffix.byteLength);
  }
  const [prefixStr, suffixStr] = SPLIT_FRAMING_STRS[isNext ? 1 : 0];
  const text = isStr(payload) ? payload : payload?.bodyText || '';
  return encoder.encode(`${prefixStr}${text}${suffixStr}`);
}

const WT_SPLIT_MAX_SCAN_BYTES = 16 * 1024 * 1024;

function extractRawWatchNextSlice(rawText) {
  const len = rawText.length;
  if (len > WT_SPLIT_MAX_SCAN_BYTES) return undefined;
  let i = 0;
  while (i < len && rawText.charCodeAt(i) <= 32) i++;
  if (i >= len) return undefined;
  const rootCode = rawText.charCodeAt(i);
  const isRootArray = rootCode === 91; // '['
  if (!isRootArray && rootCode !== 123) return undefined; // '{'
  const targetDepth = isRootArray ? 2 : 1;
  const key = '"watchNextResponse"';
  const keyLen = key.length;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  while (i < len) {
    const ch = rawText.charCodeAt(i);
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === 92) escaped = true; // '\'
      else if (ch === 34) inStr = false; // '"'
      i++;
      continue;
    }
    if (ch === 34) {
      if (depth === targetDepth && rawText.startsWith(key, i)) {
        let j = i + keyLen;
        while (j < len && rawText.charCodeAt(j) <= 32) j++;
        if (rawText.charCodeAt(j) === 58) { // ':'
          j++;
          while (j < len && rawText.charCodeAt(j) <= 32) j++;
          if (rawText.charCodeAt(j) === 123) { // '{'
            const objStart = j;
            let subDepth = 1;
            let subInStr = false;
            let subEsc = false;
            j++;
            while (j < len && subDepth > 0) {
              const sc = rawText.charCodeAt(j);
              if (subInStr) {
                if (subEsc) subEsc = false;
                else if (sc === 92) subEsc = true;
                else if (sc === 34) subInStr = false;
              } else if (sc === 34) {
                subInStr = true;
              } else if (sc === 123) {
                subDepth++;
              } else if (sc === 125) {
                subDepth--;
              }
              j++;
            }
            if (subDepth === 0 && !subInStr) {
              return rawText.slice(objStart, j);
            }
            return undefined;
          }
        }
      }
      inStr = true;
      i++;
      continue;
    }
    if (ch === 123 || ch === 91) depth++;
    else if (ch === 125 || ch === 93) {
      depth--;
      if (depth < 0) return undefined;
    }
    i++;
  }
  return depth === 0 && !inStr ? null : undefined;
}

export function extractWatchNextFromGetWatchText(rawText, config, stats, ctx) {
  if (!isStr(rawText) || rawText.length < 2) return null;
  let bodyText = extractRawWatchNextSlice(rawText);
  if (bodyText === null) return null;
  if (bodyText === undefined) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return null;
    }
    let wnObj = null;
    if (Array.isArray(parsed)) {
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        if (item && typeof item === 'object' && item.watchNextResponse && typeof item.watchNextResponse === 'object') {
          wnObj = item.watchNextResponse;
          break;
        }
      }
    } else if (parsed && typeof parsed === 'object' && parsed.watchNextResponse && typeof parsed.watchNextResponse === 'object') {
      wnObj = parsed.watchNextResponse;
    }
    if (!wnObj) return null;
    try {
      bodyText = JSON.stringify(wnObj);
    } catch {
      return null;
    }
  }
  if (!wtIsJsonObjectText(bodyText)) return null;
  const needStringTrim = Boolean(config?.trimWatchPayload && !ctx?.hasJsonParseHook);
  if (needStringTrim) {
    bodyText = wtTrimPayloadAndCount(trimWatchNextPayload, bodyText, config, stats).text;
  }
  return { bodyText, bodyBytes: null };
}

export function splitWatchFallbackGetWatch(ctx, config, stats, baseFetch, thisArg, args, reqSignal, externalSignal = null) {
  if (reqSignal?.aborted || externalSignal?.aborted || !isFn(baseFetch)) return Promise.resolve(null);
  const win = ctx?.win || null;
  const timeoutMs = 4500;
  const setTimer = win?.setTimeout || setTimeout;
  const clearTimer = win?.clearTimeout || clearTimeout;
  const fbCtrl = wtCreateAbortController(win);
  let timerId = null;
  let activeRes = null;
  let cleanupDone = false;
  let detachReq = () => {};
  let detachExt = () => {};
  const cancelActiveBody = () => {
    if (!activeRes) return;
    const r = activeRes;
    activeRes = null;
    const body = r?.body;
    if (!body || body.locked) return;
    try {
      const p = body.cancel?.();
      if (p && isFn(p.catch)) p.catch(() => {});
    } catch {}
  };
  const cleanup = () => {
    if (cleanupDone) return;
    cleanupDone = true;
    if (timerId !== null && isFn(clearTimer)) {
      try { clearTimer(timerId); } catch {}
    }
    timerId = null;
    try { detachReq(); } catch {}
    try { detachExt(); } catch {}
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (ok) resolve(value);
      else {
        cancelActiveBody();
        resolve(null);
      }
    };
    const abortWith = (reason) => {
      const err = reason instanceof Error && reason.name === 'AbortError' ? reason : makeAbortError(win || globalThis);
      wtSafeAbort(fbCtrl, err);
      finish(false, err);
    };
    const onTimeout = () => {
      const err = new Error('Fallback get_watch timed out');
      err.name = 'TimeoutError';
      wtSafeAbort(fbCtrl, err);
      finish(false, err);
    };
    if (reqSignal?.aborted) {
      abortWith(reqSignal.reason);
      return;
    }
    if (externalSignal?.aborted) {
      abortWith(externalSignal.reason);
      return;
    }
    detachExt = wtBindAbortSignal(externalSignal, () => abortWith(externalSignal?.reason || makeAbortError(win || globalThis)));
    detachReq = wtBindAbortSignal(reqSignal, () => abortWith(reqSignal?.reason || makeAbortError(win || globalThis)));
    timerId = isFn(setTimer) ? setTimer(onTimeout, timeoutMs) : null;
    Promise.resolve()
      .then(() => baseFetch.apply(thisArg, args))
      .then(
        (res) => {
          if (settled) {
            try {
              const p = res?.body?.cancel?.();
              if (p && isFn(p.catch)) p.catch(() => {});
            } catch {}
            return;
          }
          if (reqSignal?.aborted || externalSignal?.aborted) {
            activeRes = res;
            abortWith(reqSignal?.reason || externalSignal?.reason || makeAbortError(win || globalThis));
            return;
          }
          if (!res || res.status !== 200 || !isFn(res.text)) {
            try {
              const p = res?.body?.cancel?.();
              if (p && isFn(p.catch)) p.catch(() => {});
            } catch {}
            finish(true, null);
            return;
          }
          activeRes = res;
          Promise.resolve()
            .then(() => res.text())
            .then(
              (txt) => {
                if (settled) return;
                if (reqSignal?.aborted || externalSignal?.aborted) {
                  abortWith(reqSignal?.reason || externalSignal?.reason || makeAbortError(win || globalThis));
                  return;
                }
                const out = extractWatchNextFromGetWatchText(txt, config, stats, ctx);
                finish(true, out);
              },
              () => {
                activeRes = null;
                finish(true, null);
              }
            );
        },
        () => {
          activeRes = null;
          finish(true, null);
        }
      );
  });
}

export function splitWatchBuildStreamResponse(
  win,
  ctx,
  rt,
  com,
  videoId,
  playerRes,
  nextPromise,
  retryNextFn,
  opts
) {
  const RS = win.ReadableStream || globalThis.ReadableStream;
  const encoder = rt.enc();
  if (opts.shieldPatched && videoId && !opts.isSpeculative) {
    ctx.onShieldPrefetchClaimed?.(videoId);
  }
  if (Array.isArray(opts.gvOrigins) && opts.gvOrigins.length > 0) {
    com.emitGv(opts.gvOrigins);
  }
  const reqSignal = opts.reqSignal || null;
  const abortController = opts.abortController || null;

  const SPLIT_STREAM_NEXT_CAP_MS = 6000;
  const SPLIT_STREAM_FALLBACK_CAP_MS = 4500;
  const setTimer = win.setTimeout || setTimeout;
  const clearTimer = win.clearTimeout || clearTimeout;

  let cancelled = false;
  let detachAbort = () => {};
  let cleanupStream = () => {};
  const enqueueNextMicrotask =
    typeof win.queueMicrotask === 'function'
      ? (fn) => win.queueMicrotask(fn)
      : typeof globalThis.queueMicrotask === 'function'
        ? (fn) => globalThis.queueMicrotask(fn)
        : (fn) => Promise.resolve().then(fn);

  const stream = new RS({
    start(ctrl) {
      let finished = false;
      let nextCapTimer = null;
      let abortCapTimer = () => {};
      const clearNextCap = () => {
        if (nextCapTimer !== null && isFn(clearTimer)) {
          try { clearTimer(nextCapTimer); } catch {}
        }
        nextCapTimer = null;
      };
      cleanupStream = () => {
        clearNextCap();
        abortCapTimer();
        try {
          detachAbort();
        } catch {}
      };
      try {
        if (playerRes instanceof Uint8Array) {
          const { prefix, suffix } = getSplitFramingBytes(encoder, false);
          ctrl.enqueue(prefix);
          ctrl.enqueue(playerRes);
          ctrl.enqueue(suffix);
        } else {
          ctrl.enqueue(splitWatchFrameChunk(encoder, playerRes, false));
        }
        playerRes = null;
      } catch (err) {
        detachAbort();
        ctrl.error(err);
        return;
      }

      detachAbort = wtBindAbortSignal(reqSignal, () => {
        cancelled = true;
        cleanupStream();
        wtSafeAbort(abortController);
        try {
          ctrl.error(reqSignal.reason !== undefined ? reqSignal.reason : makeAbortError(win));
        } catch {}
      });

      const isValidNext = (res) =>
        Boolean(res && (wtIsJsonObjectBytes(res.bodyBytes) || wtIsJsonObjectText(res.bodyText)));
      const nextMeta = opts.nextMeta || null;
      const fallbackGetWatchFn = opts.fallbackGetWatchFn || null;
      const resolveNext = () =>
        Promise.resolve(nextPromise)
          .catch(() => null)
          .then(async (res) => {
            if (isValidNext(res) || cancelled || reqSignal?.aborted) return res;
            const skipHangingRetry = Boolean(nextMeta?.timedOut && isFn(fallbackGetWatchFn));
            if (!skipHangingRetry && isFn(retryNextFn)) {
              if (nextMeta?.authRefreshPromise) {
                try { await nextMeta.authRefreshPromise; } catch {}
              }
              if (cancelled || reqSignal?.aborted) return null;
              const retried = await Promise.resolve(retryNextFn()).catch(() => null);
              if (isValidNext(retried) || cancelled || reqSignal?.aborted) return retried;
            }
            if (cancelled || reqSignal?.aborted) return null;
            if (!opts.isSpeculative) rt?.markSplitNextFailed?.();
            if (isFn(fallbackGetWatchFn)) {
              return Promise.resolve(fallbackGetWatchFn()).catch(() => null);
            }
            return null;
          });

      const failStream = (err) => {
        if (finished) return;
        finished = true;
        cleanupStream();
        if (opts.isSpeculative && videoId) rt.ytSpecGw?.delete(videoId);
        if (cancelled || reqSignal?.aborted) return;
        try {
          ctrl.error(err || new Error('Split watch next failed'));
        } catch {
          // Ignore already-errored stream
        }
      };

      const finishWithNext = (nextRes) => {
        if (finished) return;
        const hasNextBytes = Boolean(nextRes && wtIsJsonObjectBytes(nextRes.bodyBytes));
        const hasNextText = Boolean(nextRes && wtIsJsonObjectText(nextRes.bodyText));
        if (!hasNextBytes && !hasNextText) {
          failStream(new Error('Split watch next failed'));
          return;
        }
        finished = true;
        enqueueNextMicrotask(() => {
          cleanupStream();
          if (cancelled || reqSignal?.aborted) return;
          try {
            if (hasNextBytes) {
              const { prefix, suffix } = getSplitFramingBytes(encoder, true);
              ctrl.enqueue(prefix);
              ctrl.enqueue(nextRes.bodyBytes);
              ctrl.enqueue(suffix);
            } else {
              ctrl.enqueue(splitWatchFrameChunk(encoder, nextRes.bodyText, true));
            }
            ctrl.close();
          } catch (err) {
            if (!cancelled && !reqSignal?.aborted) {
              try { ctrl.error(err); } catch {}
            }
          }
        });
      };

      const resolveNextBounded = () =>
        new Promise((resolve) => {
          let settled = false;
          const settle = (val) => {
            if (settled) return;
            settled = true;
            clearNextCap();
            resolve(val);
          };
          nextCapTimer = isFn(setTimer)
            ? setTimer(() => {
                nextCapTimer = null;
                settle({ splitWatchCapTimedOut: true });
              }, SPLIT_STREAM_NEXT_CAP_MS)
            : null;
          resolveNext().then(settle, () => settle(null));
        });

      const runFallbackBounded = () => {
        if (!isFn(fallbackGetWatchFn)) return Promise.resolve(null);
        const fbCtrl = wtCreateAbortController(win);
        return new Promise((resolve) => {
          let settled = false;
          let fbTimer = null;
          const clearFbTimer = () => {
            if (fbTimer !== null && isFn(clearTimer)) {
              try { clearTimer(fbTimer); } catch {}
            }
            fbTimer = null;
          };
          const settle = (val) => {
            if (settled) return;
            settled = true;
            clearFbTimer();
            resolve(val);
          };
          const abortFb = (err) => {
            wtSafeAbort(fbCtrl, err || makeAbortError(win));
            settle(null);
          };
          abortCapTimer = () => abortFb();
          fbTimer = isFn(setTimer)
            ? setTimer(() => {
                const err = new Error('Split watch fallback timed out');
                err.name = 'TimeoutError';
                abortFb(err);
              }, SPLIT_STREAM_FALLBACK_CAP_MS)
            : null;
          Promise.resolve()
            .then(() => fallbackGetWatchFn(fbCtrl?.signal || null))
            .then(settle, () => settle(null))
            .finally(() => {
              clearFbTimer();
            });
        });
      };

      resolveNextBounded()
        .then((nextRes) => {
          if (finished || cancelled || reqSignal?.aborted) return;
          if (nextRes && nextRes.splitWatchCapTimedOut) {
            abortCapTimer();
            wtSafeAbort(abortController);
            return runFallbackBounded().then((fb) => {
              if (finished || cancelled || reqSignal?.aborted) return;
              if (fb && isValidNext(fb)) finishWithNext(fb);
              else failStream(makeAbortError(win));
            });
          }
          finishWithNext(nextRes);
        })
        .catch((err) => failStream(err || new Error('Split watch next failed')));
    },
    cancel() {
      cancelled = true;
      cleanupStream();
      detachAbort();
      wtSafeAbort(abortController);
    },
  });

  return new win.Response(stream, {
    status: 200,
    statusText: 'OK',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
  });
}

export function splitWatchFetchNext(ctx, rt, config, stats, nextUrl, headers, nextBodyStr, priority, signal, startGen, isClaimedFn, meta = null) {
  const timeoutMs = typeof ctx?.splitNextTimeoutMs === 'number' && ctx.splitNextTimeoutMs > 0
    ? ctx.splitNextTimeoutMs
    : SPLIT_NEXT_TIMEOUT_MS;
  const reqCtrl = wtCreateAbortController(ctx?.win);
  const detachSignal = reqCtrl && signal ? wtBindAbortSignal(signal, () => wtSafeAbort(reqCtrl, signal.reason)) : () => {};
  const setTimer = ctx?.win?.setTimeout || setTimeout;
  const clearTimer = ctx?.win?.clearTimeout || clearTimeout;
  let timedOut = false;
  const timerId = reqCtrl && isFn(setTimer)
    ? setTimer(() => {
        timedOut = true;
        if (meta) meta.timedOut = true;
        wtSafeAbort(reqCtrl);
      }, timeoutMs)
    : null;
  const cleanup = () => {
    if (timerId !== null && isFn(clearTimer)) clearTimer(timerId);
    detachSignal();
  };
  const opts = {
    method: 'POST',
    credentials: 'include',
    priority,
    headers,
    body: nextBodyStr,
  };
  const activeSignal = reqCtrl?.signal || signal;
  if (activeSignal) opts.signal = activeSignal;
  const cancelBodySafe = (res) => {
    try {
      if (res && res.body && isFn(res.body.cancel)) {
        const p = res.body.cancel();
        if (p && isFn(p.catch)) p.catch(() => {});
      }
    } catch {}
  };
  let activeRes = null;
  const detachBodyAbort = activeSignal
    ? wtBindAbortSignal(activeSignal, () => cancelBodySafe(activeRes))
    : () => {};
  const fullCleanup = () => {
    cleanup();
    try { detachBodyAbort(); } catch {}
    if (timedOut || activeSignal?.aborted) cancelBodySafe(activeRes);
    activeRes = null;
  };
  return rt
    .nf(nextUrl, opts)
    .then(async (res) => {
      activeRes = res || null;
      if (timedOut || activeSignal?.aborted || !res || res.status !== 200) {
        if (res) cancelBodySafe(res);
        activeRes = null;
        if (!timedOut && res && (res.status === 401 || res.status === 403)) {
          const refreshP = rt.onAuthRejected?.(res.status);
          if (meta) {
            meta.authRejected = res.status;
            if (refreshP && isFn(refreshP.then)) meta.authRefreshPromise = refreshP;
          }
        }
        return null;
      }
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        cancelBodySafe(res);
        activeRes = null;
        return null;
      }
      const needStringTrim = Boolean(config.trimWatchPayload && !ctx.hasJsonParseHook);
      if (!needStringTrim && isFn(res.arrayBuffer)) {
        const buf = await res.arrayBuffer();
        const bodyBytes = new Uint8Array(buf);
        if (!wtIsJsonObjectBytes(bodyBytes)) return null;
        if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
          return null;
        }
        return { bodyText: null, bodyBytes };
      }
      const rawNextText = await res.text();
      if (!wtIsJsonObjectText(rawNextText)) return null;
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        return null;
      }
      const bodyText = needStringTrim
        ? wtTrimPayloadAndCount(trimWatchNextPayload, rawNextText, config, stats).text
        : rawNextText;
      return { bodyText, bodyBytes: null };
    })
    .catch(() => null)
    .finally(fullCleanup);
}
