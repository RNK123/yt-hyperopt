import { trimWatchNextPayload } from '../payload-trimmer.js';
import { MAX_GET_WATCH_CACHE_BYTES, SAFE_HEADERS } from './constants.js';
import { extractCommentsContinuation, extractGooglevideoOrigins } from './extractors.js';
import { makeGetWatchRecord, storeBoundedGetWatch } from './body-utils.js';

const SPLIT_PLAYER_PREFIX = '[{"responseContext":{},"playerResponse":';
const SPLIT_PLAYER_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE","subStreamResponseCompleted":true}';
const SPLIT_NEXT_PREFIX = ',{"responseContext":{},"watchNextResponse":';
const SPLIT_NEXT_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE","subStreamResponseCompleted":true}]';

export function isFirefoxEnv(win) {
  return /Firefox\//i.test(String(win?.navigator?.userAgent || ''));
}

export function shouldUseSplitWatch(win, rt) {
  if (!rt || (!rt.bufferedGw && !isFirefoxEnv(win))) return false;
  const RS = win?.ReadableStream || globalThis.ReadableStream;
  if (typeof RS !== 'function' || typeof win?.Response !== 'function') return false;
  return Boolean(rt.enc?.());
}

function splitWatchIsJsonObjectText(txt) {
  if (typeof txt !== 'string' || txt.length < 2) return false;
  return txt.trimStart().charCodeAt(0) === 123; // '{'
}

export function extractCleanSplitHeaders(input, init, rt) {
  const out = {};
  const accept = (k, v) => {
    if (v === undefined || v === null) return;
    const lower = String(k).toLowerCase();
    if (!SAFE_HEADERS.has(lower)) return;
    const val = String(v).trim();
    if (val) out[lower] = val;
  };
  const src = (init && init.headers) || (typeof input !== 'string' && input && input.headers) || null;
  if (src) {
    if (Array.isArray(src)) {
      for (let i = 0; i < src.length; i++) {
        const entry = src[i];
        if (Array.isArray(entry) && entry.length >= 2) accept(entry[0], entry[1]);
      }
    } else if (typeof src.next !== 'function') {
      if (typeof src.forEach === 'function') {
        src.forEach((v, k) => accept(k, v));
      } else if (typeof src === 'object') {
        for (const [k, v] of Object.entries(src)) {
          accept(k, v);
        }
      }
    }
  }
  const fallback = rt.authHdr();
  for (const [k, v] of Object.entries(fallback)) {
    if (!out[k] && v !== undefined && v !== null) out[k] = v;
  }
  out['content-type'] = 'application/json';
  return out;
}

function splitWatchBuildChunk1(encoder, playerText) {
  return encoder.encode(`${SPLIT_PLAYER_PREFIX}${playerText}${SPLIT_PLAYER_SUFFIX}`);
}

function splitWatchBuildChunk2(encoder, nextText) {
  return encoder.encode(`${SPLIT_NEXT_PREFIX}${nextText}${SPLIT_NEXT_SUFFIX}`);
}

function splitWatchMakeAbortError(win) {
  return typeof win?.DOMException === 'function'
    ? new win.DOMException('The operation was aborted.', 'AbortError')
    : new Error('AbortError');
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
  let onAbort = null;
  const detachAbort = () => {
    if (onAbort && reqSignal && typeof reqSignal.removeEventListener === 'function') {
      reqSignal.removeEventListener('abort', onAbort);
    }
    onAbort = null;
  };

  const stream = new RS({
    start(ctrl) {
      try {
        ctrl.enqueue(splitWatchBuildChunk1(encoder, playerText));
      } catch (err) {
        detachAbort();
        ctrl.error(err);
        return;
      }

      if (reqSignal && typeof reqSignal.addEventListener === 'function') {
        onAbort = () => {
          onAbort = null;
          cancelled = true;
          try {
            abortController?.abort?.();
          } catch {
            // Ignore abort errors
          }
          try {
            ctrl.error(reqSignal.reason !== undefined ? reqSignal.reason : splitWatchMakeAbortError(win));
          } catch {
            // Ignore already-closed/errored stream
          }
        };
        reqSignal.addEventListener('abort', onAbort, { once: true });
      }

      const resolveNext = () =>
        Promise.resolve(nextPromise).then((res) => {
          if (res || cancelled || reqSignal?.aborted || typeof retryNextFn !== 'function') {
            return res;
          }
          return retryNextFn();
        });

      resolveNext()
        .then((nextRes) => {
          detachAbort();
          if (cancelled || reqSignal?.aborted) return;
          if (!nextRes || !splitWatchIsJsonObjectText(nextRes.bodyText)) {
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
            ctrl.enqueue(splitWatchBuildChunk2(encoder, nextRes.bodyText));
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
      try {
        abortController?.abort?.();
      } catch {
        // Ignore abort errors
      }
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
        if (res && (res.status === 429 || res.status === 403)) {
          rt.onPrefetchBackoff?.(res.status);
        }
        return null;
      }
      const rawNextText = await res.text();
      if (!splitWatchIsJsonObjectText(rawNextText)) return null;
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        return null;
      }
      let bodyText = rawNextText;
      let commentsToken = null;
      if (config.trimWatchPayload && !(isClaimedFn() && ctx.hasJsonParseHook)) {
        const trimRes = trimWatchNextPayload(rawNextText, config);
        bodyText = trimRes.text;
        if (trimRes.commentsToken) commentsToken = trimRes.commentsToken;
        if (trimRes.trimmedItems > 0) {
          stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
        }
      }
      if (!commentsToken && config.warpCommentsPrefetch) {
        commentsToken = extractCommentsContinuation(rawNextText);
      }
      return { bodyText, commentsToken };
    })
    .catch(() => null);
}

export function startSplitWatchPrefetch(ctx, rt, com, target, key, rawPayloads, opts) {
  const { config, stats } = ctx;
  const { urgent, priority, lowPriority, startGen, abortController, entry, releaseSlot } = opts;
  const { context, playerRequest, watchNextRequest } = rawPayloads;

  const rawPlayerBody = { context, ...playerRequest };
  const patchedPlayerBody = ctx.patchPlaybackPayload
    ? ctx.patchPlaybackPayload(rawPlayerBody, { speculative: true })
    : rawPlayerBody;
  const shieldPatched = patchedPlayerBody !== rawPlayerBody;
  entry.shieldPatched = shieldPatched;

  const nextBody = { context, ...watchNextRequest };
  const headers = rt.authHdr();
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);
  const nextBodyStr = JSON.stringify(nextBody);
  const nextPriority = lowPriority ? 'low' : urgent ? 'high' : 'auto';
  const signal = abortController?.signal || null;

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

  const playerOpts = {
    method: 'POST',
    credentials: 'include',
    priority: priority || (lowPriority ? 'low' : 'high'),
    headers,
    body: JSON.stringify(patchedPlayerBody),
  };
  if (signal) playerOpts.signal = signal;

  const playerPromise = rt
    .nf(playerUrl, playerOpts)
    .then(async (res) => {
      if (!res || res.status !== 200) {
        if (res && (res.status === 429 || res.status === 403)) {
          rt.onPrefetchBackoff?.(res.status);
        }
        splitState.failed = true;
        try {
          abortController?.abort?.();
        } catch {
          // Ignore abort errors
        }
        return null;
      }
      const rawPlayerText = await res.text();
      if (!splitWatchIsJsonObjectText(rawPlayerText)) {
        splitState.failed = true;
        return null;
      }
      if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        splitState.cancelled = true;
        try {
          abortController?.abort?.();
        } catch {
          // Ignore abort errors
        }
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

  const nextPromise = splitWatchFetchNext(
    ctx,
    rt,
    config,
    stats,
    nextUrl,
    headers,
    nextBodyStr,
    nextPriority,
    signal,
    startGen,
    () => entry.claimed
  ).then((res) => {
    if (res) {
      splitState.nextText = res.bodyText;
      splitState.commentsToken = res.commentsToken;
    }
    return res;
  });

  splitState.playerPromise = playerPromise;
  splitState.nextPromise = nextPromise;
  splitState.retryNextFn = () =>
    splitWatchFetchNext(
      ctx,
      rt,
      config,
      stats,
      nextUrl,
      headers,
      nextBodyStr,
      'high',
      signal,
      startGen,
      () => entry.claimed
    );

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
          const c1 = encoder.encode(`${SPLIT_PLAYER_PREFIX}${pText}${SPLIT_PLAYER_SUFFIX}`);
          const c2 = encoder.encode(`${SPLIT_NEXT_PREFIX}${nRes.bodyText}${SPLIT_NEXT_SUFFIX}`);
          const totalLen = c1.byteLength + c2.byteLength;
          if (totalLen <= MAX_GET_WATCH_CACHE_BYTES) {
            const bytes = new Uint8Array(totalLen);
            bytes.set(c1, 0);
            bytes.set(c2, c1.byteLength);
            const rec = makeGetWatchRecord(
              bytes,
              'OK',
              'application/json; charset=UTF-8',
              splitState.commentsToken,
              splitState.gvOrigins,
              shieldPatched
            );
            rec.chunk1Bytes = c1;
            rec.chunk2Bytes = c2;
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
    try {
      entry.abortController?.abort?.();
    } catch {
      // Ignore abort errors
    }
    return baseFetch.apply(thisArg, args);
  }
  const vid = targetVideoId || st.videoId || null;
  if (st.done && st.rec) {
    rt.gwC.delete(inFlightKey);
    stats.getWatchHits += 1;
    stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
    return Promise.resolve(serveRec(st.rec, vid));
  }
  if (st.failed || st.cancelled) {
    return baseFetch.apply(thisArg, args);
  }
  const streamOpts = {
    reqSignal,
    abortController: st.abortController,
    shieldPatched: st.shieldPatched,
    gvOrigins: st.gvOrigins,
  };
  if (st.playerText) {
    stats.getWatchHits += 1;
    stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
    return Promise.resolve(
      splitWatchBuildStreamResponse(
        win,
        ctx,
        rt,
        com,
        vid,
        st.playerText,
        st.nextPromise,
        st.retryNextFn,
        streamOpts
      )
    );
  }
  return st.playerPromise.then((pText) => {
    if (!pText || reqSignal?.aborted || st.failed || st.cancelled) {
      st.cancelled = true;
      try {
        st.abortController?.abort?.();
      } catch {
        // Ignore abort errors
      }
      return baseFetch.apply(thisArg, args);
    }
    stats.getWatchHits += 1;
    stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
    return splitWatchBuildStreamResponse(
      win,
      ctx,
      rt,
      com,
      vid,
      pText,
      st.nextPromise,
      st.retryNextFn,
      { ...streamOpts, gvOrigins: st.gvOrigins }
    );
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
  const rawPlayerBody = { context: parsed.context, ...parsed.playerRequest };
  const patchedPlayerBody = ctx.patchPlaybackPayload
    ? ctx.patchPlaybackPayload(rawPlayerBody, { speculative: false })
    : rawPlayerBody;
  const shieldPatched = patchedPlayerBody !== rawPlayerBody;
  const nextBodyStr = JSON.stringify({ context: parsed.context, ...parsed.watchNextRequest });
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);

  const AC = win.AbortController || globalThis.AbortController;
  const abortController = typeof AC === 'function' ? new AC() : null;
  const signal = abortController?.signal || null;

  let onReqAbort = null;
  const detachReqAbort = () => {
    if (onReqAbort && reqSignal && typeof reqSignal.removeEventListener === 'function') {
      reqSignal.removeEventListener('abort', onReqAbort);
    }
    onReqAbort = null;
  };
  if (reqSignal && typeof reqSignal.addEventListener === 'function' && abortController) {
    onReqAbort = () => {
      onReqAbort = null;
      try {
        abortController.abort(reqSignal.reason);
      } catch {
        // Ignore abort errors
      }
    };
    reqSignal.addEventListener('abort', onReqAbort, { once: true });
  }

  const playerOpts = {
    method: 'POST',
    credentials: 'include',
    priority: 'high',
    headers,
    body: JSON.stringify(patchedPlayerBody),
  };
  if (signal) playerOpts.signal = signal;

  const startGen = rt.wGen;
  const nextPromise = splitWatchFetchNext(
    ctx,
    rt,
    config,
    stats,
    nextUrl,
    headers,
    nextBodyStr,
    'high',
    signal,
    startGen,
    () => true
  );

  return rt
    .nf(playerUrl, playerOpts)
    .then(async (pRes) => {
      if (!pRes || pRes.status !== 200 || reqSignal?.aborted) {
        detachReqAbort();
        try {
          abortController?.abort?.();
        } catch {
          // Ignore abort errors
        }
        stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
        return baseFetch.apply(thisArg, args);
      }
      const playerText = await pRes.text();
      if (!splitWatchIsJsonObjectText(playerText) || reqSignal?.aborted) {
        detachReqAbort();
        try {
          abortController?.abort?.();
        } catch {
          // Ignore abort errors
        }
        stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
        return baseFetch.apply(thisArg, args);
      }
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
        () =>
          splitWatchFetchNext(
            ctx,
            rt,
            config,
            stats,
            nextUrl,
            headers,
            nextBodyStr,
            'high',
            signal,
            startGen,
            () => true
          ),
        { reqSignal, abortController, shieldPatched, gvOrigins }
      );
    })
    .catch(() => {
      detachReqAbort();
      try {
        abortController?.abort?.();
      } catch {
        // Ignore abort errors
      }
      stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
      return baseFetch.apply(thisArg, args);
    });
}
