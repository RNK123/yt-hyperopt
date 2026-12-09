import { trimWatchNextPayload } from '../payload-trimmer.js';
import { SAFE_YTI_HEADERS, forEachHeader, isFn, isStr, makeAbortError } from '../dom-helpers.js';
import { MAX_GET_WATCH_CACHE_BYTES } from './constants.js';
import { extractCommentsContinuation, extractGooglevideoOrigins } from './extractors.js';
import { makeGetWatchRecord, storeBoundedGetWatch } from './body-utils.js';

const SPLIT_PLAYER_PREFIX = '[{"responseContext":{},"playerResponse":';
const SPLIT_PLAYER_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE","subStreamResponseCompleted":true}';
const SPLIT_NEXT_PREFIX = ',{"responseContext":{},"watchNextResponse":';
const SPLIT_NEXT_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE","subStreamResponseCompleted":true}]';

function isFirefoxEnv(win) {
  return /Firefox\//i.test(String(win?.navigator?.userAgent || ''));
}

export function shouldUseSplitWatch(win, rt) {
  if (!rt || (!rt.bufferedGw && !isFirefoxEnv(win))) return false;
  const RS = win?.ReadableStream || globalThis.ReadableStream;
  if (typeof RS !== 'function' || !isFn(win?.Response)) return false;
  return Boolean(rt.enc?.());
}

function splitWatchIsJsonObjectText(txt) {
  if (!isStr(txt) || txt.length < 2) return false;
  return txt.trimStart().charCodeAt(0) === 123; // '{'
}

function splitWatchIsJsonObjectBytes(bytes) {
  if (!bytes || bytes.byteLength < 2) return false;
  const lim = bytes.byteLength < 64 ? bytes.byteLength : 64;
  for (let i = 0; i < lim; i++) {
    const b = bytes[i];
    if (b === 32 || b === 9 || b === 10 || b === 13) continue;
    return b === 123; // '{'
  }
  return false;
}

let cachedNextPrefixBytes = null;
let cachedNextSuffixBytes = null;
function getSplitNextFramingBytes(encoder) {
  if (!cachedNextPrefixBytes) cachedNextPrefixBytes = encoder.encode(SPLIT_NEXT_PREFIX);
  if (!cachedNextSuffixBytes) cachedNextSuffixBytes = encoder.encode(SPLIT_NEXT_SUFFIX);
  return { prefix: cachedNextPrefixBytes, suffix: cachedNextSuffixBytes };
}

function extractCleanSplitHeaders(input, init, rt) {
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

function splitWatchSafeAbort(ac, reason) {
  try {
    reason !== undefined ? ac?.abort?.(reason) : ac?.abort?.();
  } catch {}
}

function splitWatchBindAbort(reqSignal, onAbort) {
  if (!isFn(reqSignal?.addEventListener)) return () => {};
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

function splitWatchPreparePlayer(ctx, context, playerRequest, speculative, headers, priority, signal) {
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

function splitWatchBuildChunk1(encoder, playerText) {
  return encoder.encode(`${SPLIT_PLAYER_PREFIX}${playerText}${SPLIT_PLAYER_SUFFIX}`);
}

function splitWatchBuildChunk2(encoder, nextRes) {
  if (nextRes && nextRes.bodyBytes) {
    const { prefix, suffix } = getSplitNextFramingBytes(encoder);
    const out = new Uint8Array(prefix.byteLength + nextRes.bodyBytes.byteLength + suffix.byteLength);
    out.set(prefix, 0);
    out.set(nextRes.bodyBytes, prefix.byteLength);
    out.set(suffix, prefix.byteLength + nextRes.bodyBytes.byteLength);
    return out;
  }
  const text = isStr(nextRes) ? nextRes : nextRes?.bodyText || '';
  return encoder.encode(`${SPLIT_NEXT_PREFIX}${text}${SPLIT_NEXT_SUFFIX}`);
}

function splitWatchBuildStreamResponse(
  win,
  ctx,
  rt,
  com,
  videoId,
  playerText,
  nextPromise,
  retryNextFn,
  opts
) {
  const RS = win.ReadableStream || globalThis.ReadableStream;
  const encoder = rt.enc();
  if (opts.shieldPatched && videoId) {
    ctx.onShieldPrefetchClaimed?.(videoId);
  }
  if (Array.isArray(opts.gvOrigins) && opts.gvOrigins.length > 0) {
    com.emitGv(opts.gvOrigins);
  }
  const reqSignal = opts.reqSignal || null;
  const abortController = opts.abortController || null;
  const isLinkedComment = com.isLcFor(videoId);
  const startComGen = rt.cGen;

  let cancelled = false;
  let detachAbort = () => {};

  const stream = new RS({
    start(ctrl) {
      try {
        ctrl.enqueue(splitWatchBuildChunk1(encoder, playerText));
        playerText = null;
      } catch (err) {
        detachAbort();
        ctrl.error(err);
        return;
      }

      detachAbort = splitWatchBindAbort(reqSignal, () => {
        cancelled = true;
        splitWatchSafeAbort(abortController);
        try {
          ctrl.error(reqSignal.reason !== undefined ? reqSignal.reason : makeAbortError(win));
        } catch {}
      });

      const resolveNext = () =>
        Promise.resolve(nextPromise).then((res) => {
          if (res || cancelled || reqSignal?.aborted || !isFn(retryNextFn)) {
            return res;
          }
          return retryNextFn();
        });

      resolveNext()
        .then((nextRes) => {
          detachAbort();
          if (cancelled || reqSignal?.aborted) return;
          const hasNextBytes = Boolean(nextRes && splitWatchIsJsonObjectBytes(nextRes.bodyBytes));
          const hasNextText = Boolean(nextRes && splitWatchIsJsonObjectText(nextRes.bodyText));
          if (!hasNextBytes && !hasNextText) {
            try {
              ctrl.error(new Error('Split watch next failed'));
            } catch {
              // Ignore already-errored stream
            }
            return;
          }
          if (
            nextRes.commentsToken &&
            !isLinkedComment &&
            rt.cGen === startComGen &&
            com.canFor(videoId)
          ) {
            if (rt.isVideoLoading?.()) {
              com.defer(videoId, nextRes.commentsToken);
            } else {
              com.prefetch(nextRes.commentsToken, { priority: 'low' });
            }
          }
          try {
            if (hasNextBytes) {
              const { prefix, suffix } = getSplitNextFramingBytes(encoder);
              ctrl.enqueue(prefix);
              ctrl.enqueue(nextRes.bodyBytes);
              ctrl.enqueue(suffix);
            } else {
              ctrl.enqueue(splitWatchBuildChunk2(encoder, nextRes.bodyText));
            }
            ctrl.close();
          } catch {
            // Ignore already-closed/errored stream
          }
        })
        .catch((err) => {
          detachAbort();
          if (cancelled || reqSignal?.aborted) return;
          try {
            ctrl.error(err || new Error('Split watch next failed'));
          } catch {
            // Ignore already-errored stream
          }
        });
    },
    cancel() {
      cancelled = true;
      detachAbort();
      splitWatchSafeAbort(abortController);
    },
  });

  return new win.Response(stream, {
    status: 200,
    statusText: 'OK',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
  });
}

function splitWatchFetchNext(ctx, rt, config, stats, nextUrl, headers, nextBodyStr, priority, signal, startGen, isClaimedFn) {
  const opts = {
    method: 'POST',
    credentials: 'include',
    priority,
    headers,
    body: nextBodyStr,
  };
  if (signal) opts.signal = signal;
  return rt
    .nf(nextUrl, opts)
    .then(async (res) => {
      if (!res || res.status !== 200) {
        if (res && (res.status === 401 || res.status === 403)) {
          rt.onAuthRejected?.(res.status);
        }
        if (res && (res.status === 429 || res.status === 403)) {
          rt.onPrefetchBackoff?.(res.status);
        }
        return null;
      }
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        return null;
      }
      const needStringTrim = Boolean(config.trimWatchPayload && !(isClaimedFn() && ctx.hasJsonParseHook));
      const needCommentsScan = Boolean(config.warpCommentsPrefetch);
      if (!needStringTrim && !needCommentsScan && isFn(res.arrayBuffer)) {
        const buf = await res.arrayBuffer();
        const bodyBytes = new Uint8Array(buf);
        if (!splitWatchIsJsonObjectBytes(bodyBytes)) return null;
        if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
          return null;
        }
        return { bodyText: null, bodyBytes, commentsToken: null };
      }
      const rawNextText = await res.text();
      if (!splitWatchIsJsonObjectText(rawNextText)) return null;
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        return null;
      }
      let bodyText = rawNextText;
      let commentsToken = null;
      if (needStringTrim) {
        const trimRes = trimWatchNextPayload(rawNextText, config);
        bodyText = trimRes.text;
        if (trimRes.commentsToken) commentsToken = trimRes.commentsToken;
        if (trimRes.trimmedItems > 0) {
          stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
        }
      }
      if (!commentsToken && needCommentsScan) {
        commentsToken = extractCommentsContinuation(rawNextText);
      }
      return { bodyText, bodyBytes: null, commentsToken };
    })
    .catch(() => null);
}

export function startSplitWatchPrefetch(ctx, rt, com, target, key, rawPayloads, opts) {
  const { config, stats } = ctx;
  const { urgent, priority, lowPriority, startGen, abortController, entry, releaseSlot } = opts;
  const { context, playerRequest, watchNextRequest } = rawPayloads;

  const headers = rt.authHdr();
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);
  const nextBodyStr = JSON.stringify({ context, ...watchNextRequest });
  const nextPriority = lowPriority ? 'low' : urgent ? 'high' : 'auto';
  const signal = abortController?.signal || null;
  const { playerOpts, shieldPatched } = splitWatchPreparePlayer(
    ctx,
    context,
    playerRequest,
    true,
    headers,
    priority || (lowPriority ? 'low' : 'high'),
    signal
  );
  entry.shieldPatched = shieldPatched;

  const splitState = {
    videoId: target.videoId,
    playerText: null,
    nextText: null,
    commentsToken: null,
    gvOrigins: [],
    shieldPatched,
    done: false,
    failed: false,
    cancelled: false,
    rec: null,
    playerPromise: null,
    nextPromise: null,
    retryNextFn: null,
    abortController,
  };
  entry.splitState = splitState;

  const playerPromise = rt
    .nf(playerUrl, playerOpts)
    .then(async (res) => {
      if (!res || res.status !== 200) {
        if (res && (res.status === 401 || res.status === 403)) rt.onAuthRejected?.(res.status);
        if (res && (res.status === 429 || res.status === 403)) rt.onPrefetchBackoff?.(res.status);
        splitState.failed = true;
        splitWatchSafeAbort(abortController);
        return null;
      }
      const rawPlayerText = await res.text();
      if (!splitWatchIsJsonObjectText(rawPlayerText)) {
        splitState.failed = true;
        return null;
      }
      if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        splitState.cancelled = true;
        splitWatchSafeAbort(abortController);
        return null;
      }
      const gvOrigins = extractGooglevideoOrigins(rawPlayerText, 2);
      splitState.gvOrigins = gvOrigins;
      com.emitGv(gvOrigins);
      splitState.playerText = rawPlayerText;
      rt.onPlayerReady?.(target.videoId, rawPlayerText);
      return rawPlayerText;
    })
    .catch(() => {
      splitState.failed = true;
      return null;
    });

  const fetchNext = (prio, freshHeaders = false) =>
    splitWatchFetchNext(
      ctx,
      rt,
      config,
      stats,
      nextUrl,
      freshHeaders ? rt.authHdr() : headers,
      nextBodyStr,
      prio,
      signal,
      startGen,
      () => entry.claimed
    );

  const nextPromise = fetchNext(nextPriority).then((res) => {
    if (res) {
      splitState.nextText = res.bodyText;
      splitState.commentsToken = res.commentsToken;
    }
    return res;
  });

  splitState.playerPromise = playerPromise;
  splitState.nextPromise = nextPromise;
  splitState.retryNextFn = () => fetchNext('high', true);

  const combinedPromise = Promise.all([playerPromise, nextPromise])
    .then(([pText, nRes]) => {
      if (
        pText &&
        nRes &&
        !entry.claimed &&
        !splitState.cancelled &&
        config.enabled &&
        config.warpWatchPrefetch &&
        rt.wGen === startGen
      ) {
        const encoder = rt.enc();
        if (encoder) {
          const c1 = splitWatchBuildChunk1(encoder, pText);
          const c2 = splitWatchBuildChunk2(encoder, nRes);
          const totalLen = c1.byteLength + c2.byteLength;
          if (totalLen <= MAX_GET_WATCH_CACHE_BYTES) {
            const c1Len = c1.byteLength;
            const bytes = new Uint8Array(totalLen);
            bytes.set(c1, 0);
            bytes.set(c2, c1Len);
            const rec = makeGetWatchRecord(
              bytes,
              'OK',
              'application/json; charset=UTF-8',
              splitState.commentsToken,
              splitState.gvOrigins,
              shieldPatched
            );
            rec.chunk1Bytes = bytes.subarray(0, c1Len);
            rec.chunk2Bytes = bytes.subarray(c1Len);
            splitState.playerText = null;
            splitState.nextText = null;
            splitState.rec = rec;
            splitState.done = true;
            storeBoundedGetWatch(rt.gwC, key, rec);
            stats.getWatchPrefetched += 1;
            rt.onGwReady?.(target.videoId, rec);
            return rec;
          }
        }
      }
      return null;
    })
    .catch(() => null)
    .finally(releaseSlot);

  entry.promise = combinedPromise;
  return combinedPromise;
}

export function claimSplitWatch(
  ctx,
  rt,
  com,
  entry,
  inFlightKey,
  reqSignal,
  baseFetch,
  thisArg,
  args,
  targetVideoId,
  serveRec
) {
  const { win, stats } = ctx;
  const st = entry.splitState;
  if (!st || reqSignal?.aborted) {
    if (st) st.cancelled = true;
    splitWatchSafeAbort(entry.abortController);
    return baseFetch.apply(thisArg, args);
  }
  const vid = targetVideoId || st.videoId || null;
  if (st.done && st.rec) {
    rt.gwC.delete(inFlightKey);
    stats.getWatchHits += 1;
    stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
    return Promise.resolve(serveRec(st.rec, vid));
  }
  if (st.failed || st.cancelled) return baseFetch.apply(thisArg, args);

  const serveSplit = (pText) => {
    stats.getWatchHits += 1;
    stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
    return splitWatchBuildStreamResponse(win, ctx, rt, com, vid, pText, st.nextPromise, st.retryNextFn, {
      reqSignal,
      abortController: st.abortController,
      shieldPatched: st.shieldPatched,
      gvOrigins: st.gvOrigins,
    });
  };
  if (st.playerText) {
    const pText = st.playerText;
    st.playerText = null;
    return Promise.resolve(serveSplit(pText));
  }
  return st.playerPromise.then((pText) => {
    if (!pText || reqSignal?.aborted || st.failed || st.cancelled) {
      st.cancelled = true;
      splitWatchSafeAbort(st.abortController);
      return baseFetch.apply(thisArg, args);
    }
    return serveSplit(pText);
  });
}

export function synthesizeColdSplitWatch(
  ctx,
  rt,
  com,
  boost,
  parsed,
  input,
  init,
  reqSignal,
  baseFetch,
  thisArg,
  args
) {
  const { win, config, stats } = ctx;
  if (
    !shouldUseSplitWatch(win, rt) ||
    !parsed ||
    !parsed.context ||
    !parsed.playerRequest?.videoId ||
    !parsed.watchNextRequest?.videoId ||
    reqSignal?.aborted ||
    com.isLcFor(parsed.playerRequest.videoId)
  ) {
    stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return baseFetch.apply(thisArg, args);
  }

  const videoId = parsed.playerRequest.videoId;
  const headers = extractCleanSplitHeaders(input, init, rt);
  const nextBodyStr = JSON.stringify({ context: parsed.context, ...parsed.watchNextRequest });
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);

  const AC = win.AbortController || globalThis.AbortController;
  const abortController = isFn(AC) ? new AC() : null;
  const signal = abortController?.signal || null;
  const detachReqAbort = abortController
    ? splitWatchBindAbort(reqSignal, () => splitWatchSafeAbort(abortController, reqSignal.reason))
    : () => {};

  const { playerOpts, shieldPatched } = splitWatchPreparePlayer(
    ctx,
    parsed.context,
    parsed.playerRequest,
    false,
    headers,
    'high',
    signal
  );

  const startGen = rt.wGen;
  const fetchNext = () =>
    splitWatchFetchNext(ctx, rt, config, stats, nextUrl, headers, nextBodyStr, 'high', signal, startGen, () => true);
  const nextPromise = fetchNext();

  const fallbackMiss = () => {
    detachReqAbort();
    splitWatchSafeAbort(abortController);
    stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return baseFetch.apply(thisArg, args);
  };

  return rt
    .nf(playerUrl, playerOpts)
    .then(async (pRes) => {
      if (!pRes || pRes.status !== 200 || reqSignal?.aborted) return fallbackMiss();
      const playerText = await pRes.text();
      if (!splitWatchIsJsonObjectText(playerText) || reqSignal?.aborted) return fallbackMiss();
      detachReqAbort();
      const gvOrigins = extractGooglevideoOrigins(playerText, 2);
      stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
      stats.getWatchColdSplitPaths = (stats.getWatchColdSplitPaths || 0) + 1;
      boost.boost(2500);
      return splitWatchBuildStreamResponse(
        win,
        ctx,
        rt,
        com,
        videoId,
        playerText,
        nextPromise,
        fetchNext,
        { reqSignal, abortController, shieldPatched, gvOrigins }
      );
    })
    .catch(fallbackMiss);
}
