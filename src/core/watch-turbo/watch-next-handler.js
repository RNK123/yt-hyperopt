import { trimWatchNextPayload } from '../payload-trimmer.js';
import { extractCurrentVideoId, isFn, isObj, isStr, makeAbortError, makeJsonResponse, setBounded } from '../dom-helpers.js';
import { wcgExtractJsonContinuationToken, wcgWrapContinuationResponse } from '../watch-comment-guard.js';
import { wt2ReadJsonStr, wtMakeFastCachedResponse } from './constants.js';
import { canInspectOpaqueBody, findMatchingKey, findMatchingWatchKey, getRequestSignal, isJsonResponse, makeTextRecord, parseInitJsonBody, readRequestBodyJson, wtNextLookupKeys, wtTrimPayloadAndCount, wtSafeAbort, wtWaitFlightWithTimeoutAndAbort } from './body-utils.js';

export function createWatchNextHandler(ctx, rt, scannerApi, hist, boost) {
  const { win, config, stats } = ctx;
  function serveWatchNextRecord(key, rec) {
    rt.nextC.delete(key);
    stats.watchNextHits += 1;
    boost.boost(2500);
    return wtMakeFastCachedResponse(win, rec);
  }

  function serveSplitNextPayload(nPayload, statusText = 'OK', contentType = 'application/json; charset=UTF-8', parsedObj = null) {
    stats.watchNextHits += 1;
    boost.boost(2500);
    if (nPayload instanceof Uint8Array) {
      return wtMakeFastCachedResponse(win, { bytes: nPayload, parsedObj, statusText, contentType });
    }
    if (nPayload?.bodyBytes) {
      return wtMakeFastCachedResponse(win, {
        bytes: nPayload.bodyBytes,
        parsedObj: parsedObj || nPayload.parsedObj || null,
        statusText: nPayload.statusText || statusText,
        contentType: nPayload.contentType || contentType,
      });
    }
    return wtMakeFastCachedResponse(win, {
      bodyText: isStr(nPayload) ? nPayload : nPayload?.bodyText || '',
      parsedObj: parsedObj || nPayload?.parsedObj || null,
      statusText: nPayload?.statusText || statusText,
      contentType: nPayload?.contentType || contentType,
    });
  }

  function lookupSplitWatchNext(target, reqSignal, baseFetch, thisArg, args, hintStartTimeSecs = null) {
    if (!target || !target.videoId || reqSignal?.aborted) return null;
    const now = Date.now();
    const gwHitKey =
      rt.gwC.size > 0
        ? findMatchingWatchKey(
            rt.gwC,
            target,
            hintStartTimeSecs,
            true,
            now,
            (rec) => !rec.claimedNext && Boolean(rec.splitChunks?.nBytes)
          )
        : null;
    if (gwHitKey) {
      const rec = rt.gwC.get(gwHitKey);
      const { nBytes, nParsedObj = null } = rec.splitChunks;
      rec.claimedNext = true;
      if (rec.claimedPlayer) rt.gwC.delete(gwHitKey);
      else { rec.splitChunks.nBytes = null; rec.splitChunks.nParsedObj = null; }
      return Promise.resolve(serveSplitNextPayload(nBytes, rec.statusText || 'OK', rec.contentType || 'application/json; charset=UTF-8', nParsedObj));
    }

    const gwFlightKey =
      rt.gwF.size > 0
        ? findMatchingWatchKey(
            rt.gwF,
            target,
            hintStartTimeSecs,
            false,
            now,
            (entry) =>
              !entry.claimedNext &&
              Boolean(entry.splitState?.nextPromise) &&
              entry.startGen === rt.wGen &&
              !entry.splitState.cancelled
          )
        : null;
    if (gwFlightKey) {
      const entry = rt.gwF.get(gwFlightKey);
      const st = entry.splitState;
      entry.claimed = true;
      entry.claimedNext = true;
      if (entry.claimedPlayer) {
        entry.releaseSlot?.();
        rt.gwF.delete(gwFlightKey);
      }
      if (st.done && st.rec?.splitChunks?.nBytes) {
        const { nBytes, nParsedObj = null } = st.rec.splitChunks;
        st.rec.claimedNext = true;
        if (st.rec.claimedPlayer) rt.gwC.delete(gwFlightKey);
        else { st.rec.splitChunks.nBytes = null; st.rec.splitChunks.nParsedObj = null; }
        return Promise.resolve(serveSplitNextPayload(nBytes, st.rec.statusText || 'OK', st.rec.contentType || 'application/json; charset=UTF-8', nParsedObj));
      }
      return wtWaitFlightWithTimeoutAndAbort(
        Promise.resolve(st.nextPromise),
        reqSignal,
        st.abortController || entry.abortController || null,
        5000
      ).then(
        (nextRes) => {
          if (reqSignal?.aborted || !nextRes || (!nextRes.bodyBytes && !nextRes.bodyText)) {
            return baseFetch.apply(thisArg, args);
          }
          return serveSplitNextPayload(nextRes);
        },
        () => {
          if (reqSignal?.aborted) return Promise.reject(makeAbortError(win));
          return baseFetch.apply(thisArg, args);
        }
      );
    }
    return null;
  }

  function getExpectedWatchVid() {
    if (ctx.commentGuard) {
      return ctx.commentGuard.getExpectedVideoId();
    }
    return extractCurrentVideoId(win.location?.href);
  }

  function resolveContinuationOwnerVid(token, syncCurVid) {
    if (ctx.commentGuard) {
      return ctx.commentGuard.resolveOwnerVid(token, syncCurVid).ownerVid;
    }
    return syncCurVid || extractCurrentVideoId(win.location?.href) || null;
  }

  function processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args, syncCurVid = null, navigatingAway = false) {
    if (isObj(parsed)) {
      rt.capCtx(parsed);
      rt.cap.apiUrl = urlStr;
    }

    const reqSignal = getRequestSignal(args[0], args[1]);
    if (parsed && isStr(parsed.videoId) && parsed.videoId && !parsed.continuation) {
      hist.invFeed();
      const markNavNextClaimed = () => {
        if (rt.navW?.target?.videoId === parsed.videoId) {
          rt.navW.claimedNext = true;
          if (rt.navW.claimedPlayer) rt.navW = null;
        }
      };
      const canUseCache = config.warpWatchPrefetch && !scannerApi.isLcFor(parsed.videoId);
      if (canUseCache) {
        const nextTarget = {
          videoId: parsed.videoId,
          playlistId: parsed.playlistId || null,
          playlistIndex: parsed.playlistIndex ?? null,
          indexIsZeroBased: true,
        };
        const nextKeys = wtNextLookupKeys(nextTarget);
        const hitKey = findMatchingKey(rt.nextC, nextKeys, true);
        if (hitKey) {
          markNavNextClaimed();
          return Promise.resolve(serveWatchNextRecord(hitKey, rt.nextC.get(hitKey)));
        }

        const inFlightKey = findMatchingKey(rt.nextF, nextKeys, false);
        if (inFlightKey) {
          markNavNextClaimed();
          const inFlightPromise = rt.nextF.get(inFlightKey);
          const abortCtrl = rt.nextAbortControllers?.get?.(inFlightKey) || null;
          rt.nextF.delete(inFlightKey);
          rt.nextAbortControllers?.delete?.(inFlightKey);
          if (!inFlightPromise || typeof inFlightPromise.then !== 'function') {
            return baseFetch.apply(thisArg, args);
          }
          return wtWaitFlightWithTimeoutAndAbort(inFlightPromise, reqSignal, abortCtrl, 5000).then(
            (rec) => {
              if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
              if (rec) {
                return serveWatchNextRecord(inFlightKey, rec);
              }
              return baseFetch.apply(thisArg, args);
            },
            () => {
              if (reqSignal?.aborted) return Promise.reject(makeAbortError(win));
              return baseFetch.apply(thisArg, args);
            }
          );
        }

        const hintT =
          rt.navW && Date.now() - rt.navW.ts < 2000
            ? rt.navW.hintStartTimeSecs || rt.navW.target?.startTimeSecs || null
            : null;
        const splitNextHit = lookupSplitWatchNext(nextTarget, reqSignal, baseFetch, thisArg, args, hintT);
        if (splitNextHit) {
          markNavNextClaimed();
          return splitNextHit;
        }
      }

      if (!ctx.hasJsonParseHook && config.trimWatchPayload) {
        return baseFetch.apply(thisArg, args).then((res) => {
          if (res && res.status === 200 && isFn(res.text) && isFn(win.Response) && isJsonResponse(res)) {
            return res.text().then((rawText) => {
              const { text: bodyText } = wtTrimPayloadAndCount(trimWatchNextPayload, rawText, config, stats);
              return makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
            });
          }
          return res;
        });
      }
      return baseFetch.apply(thisArg, args);
    }

    if (parsed && parsed.continuation) {
      const ownerVid = resolveContinuationOwnerVid(parsed.continuation, syncCurVid);
      if (ownerVid) {
        return guardWatchNextContinuation(() => baseFetch.apply(thisArg, args), ownerVid, { isExplicitContinuation: true });
      }
    } else if (!parsed && syncCurVid && !navigatingAway) {
      return guardWatchNextContinuation(() => baseFetch.apply(thisArg, args), syncCurVid, { isExplicitContinuation: false });
    }

    return baseFetch.apply(thisArg, args);
  }

  function guardWatchNextContinuation(fetchThunkOrPromise, startVid, opts = null) {
    if (!startVid) {
      return isFn(fetchThunkOrPromise) ? fetchThunkOrPromise() : fetchThunkOrPromise;
    }
    if (ctx.commentGuard) {
      return ctx.commentGuard.guardContinuationFetch(fetchThunkOrPromise, startVid, {
        ...(opts || {}),
        externalAborters: rt.watchNextContAborters,
        getExpectedVid: getExpectedWatchVid,
      });
    }
    const aborters = rt.watchNextContAborters;
    let aborted = false;
    const isStale = () => aborted || getExpectedWatchVid() !== startVid;
    if (isStale()) {
      if (!isFn(fetchThunkOrPromise) && fetchThunkOrPromise && isFn(fetchThunkOrPromise.then)) {
        fetchThunkOrPromise.then((res) => { try { res?.body?.cancel?.().catch?.(() => {}); } catch {} }, () => {});
      }
      return Promise.reject(makeAbortError(win));
    }
    const fetchPromise = isFn(fetchThunkOrPromise) ? fetchThunkOrPromise() : fetchThunkOrPromise;
    if (!fetchPromise || !isFn(fetchPromise.then)) return fetchPromise;
    let settled = false;
    let entry = null;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (entry && aborters) aborters.delete(entry);
        entry = null;
      };
      entry = {
        startVid,
        abort: () => {
          aborted = true;
          if (settled) return;
          settled = true;
          cleanup();
          reject(makeAbortError(win));
        },
      };
      if (aborters) aborters.add(entry);
      fetchPromise.then(
        (res) => {
          if (settled) {
            try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
            return;
          }
          cleanup();
          if (isStale()) {
            settled = true;
            try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
            reject(makeAbortError(win));
            return;
          }
          settled = true;
          resolve(
            wcgWrapContinuationResponse(res, win, startVid, isStale, {
              ...(opts || {}),
              getExpectedVid: getExpectedWatchVid,
            })
          );
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  function handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.apiUrl = urlStr;
    const syncCurVid = extractCurrentVideoId(win.location?.href);
    if (init && isStr(init.body)) {
      const body = init.body;
      if (body.includes('"continuation"')) {
        let token = wt2ReadJsonStr(body, '"continuation"') || wcgExtractJsonContinuationToken(body);
        if (!rt.cap.context || !token) {
          const parsedBody = parseInitJsonBody(init);
          if (isObj(parsedBody)) {
            rt.capCtx(parsedBody);
            if (!token && isStr(parsedBody.continuation)) token = parsedBody.continuation;
          }
        }
        const ownerVid = resolveContinuationOwnerVid(token, syncCurVid);
        return ownerVid
          ? guardWatchNextContinuation(() => baseFetch.call(thisArg, input, init), ownerVid, { isExplicitContinuation: true })
          : baseFetch.call(thisArg, input, init);
      }
      if (rt.cap.context && !body.includes('"playlist')) {
        const videoId = wt2ReadJsonStr(body, '"videoId"');
        if (videoId) {
          if (rt.hiC.size > 0) hist.invFeed();
          if (config.warpWatchPrefetch && !scannerApi.isLcFor(videoId)) {
            if (rt.nextC.size > 0 || rt.nextF.size > 0 || rt.gwC.size > 0 || rt.gwF.size > 0) {
              return processParsedWatchNext({ videoId }, urlStr, baseFetch, thisArg, args, syncCurVid, false);
            }
          }
          if (!ctx.hasJsonParseHook && config.trimWatchPayload) {
            return processParsedWatchNext({ videoId }, urlStr, baseFetch, thisArg, args, syncCurVid, false);
          }
          return baseFetch.call(thisArg, input, init);
        }
      }
      if (rt.cap.context && rt.nextC.size === 0 && rt.nextF.size === 0 && rt.gwC.size === 0 && rt.gwF.size === 0 && (ctx.hasJsonParseHook || !config.trimWatchPayload)) {
        return baseFetch.call(thisArg, input, init);
      }
      return processParsedWatchNext(parseInitJsonBody(init), urlStr, baseFetch, thisArg, args, syncCurVid, false);
    }

    // Always inspect opaque /youtubei/v1/next request bodies before claiming watch-next caches
    // or while navigating/popstate so stale comments continuations never bypass guarding.
    const hasAnyNextCache =
      rt.nextC.size > 0 ||
      rt.nextF.size > 0 ||
      rt.gwC.size > 0 ||
      rt.gwF.size > 0;
    const hasNavWatchAway = Boolean(
      rt.navW && Date.now() - rt.navW.ts < 2000 && rt.navW.target?.videoId && rt.navW.target.videoId !== syncCurVid
    );
    const isPopWindow = Date.now() < rt.popUntil;
    const isCgNavPending = Boolean(ctx.commentGuard?.isNavPending?.());
    const navigatingAway = Boolean(rt.navPending || isCgNavPending || hasNavWatchAway || isPopWindow);
    const inspectOpaqueForGuard = Boolean(syncCurVid && (isCgNavPending || hasNavWatchAway || isPopWindow));

    if ((hasAnyNextCache || inspectOpaqueForGuard) && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) =>
        processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args, syncCurVid, navigatingAway)
      );
    }

    if (syncCurVid && !navigatingAway) {
      return guardWatchNextContinuation(() => baseFetch.apply(thisArg, args), syncCurVid, { isExplicitContinuation: false });
    }

    return baseFetch.apply(thisArg, args);
  }

  return { handleWatchNextFetch };
}
