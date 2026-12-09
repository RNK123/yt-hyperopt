import { trimWatchNextPayload } from '../payload-trimmer.js';
import { callFetch, extractCurrentVideoId, getApiEndpoint, isFn, isObj, isStr, makeAbortError, makeBytesResponse, makeJsonResponse, setBounded } from '../dom-helpers.js';
import { getBrowseCacheKey } from './constants.js';
import { extractCommentsContinuation } from './extractors.js';
import {
  canInspectOpaqueBody,
  cancelStreamState,
  emitRecordOrigins,
  findMatchingKey,
  findMatchingWatchKey,
  getFreshCache,
  getNextCacheKey,
  getRequestSignal,
  hasAnyKeyForVideoId,
  hasEmptyBody,
  isHistoryMutationEndpoint,
  isJsonResponse,
  isLightInteractionMutationEndpoint,
  makeTextRecord,
  parseInitJsonBody,
  readRequestBodyJson,
  tapResponseClone,
  wakeStreamPull,
} from './body-utils.js';
import {
  claimSplitWatch,
  shouldUseSplitWatch,
  synthesizeColdSplitWatch,
} from './split-watch.js';

export function createWatchTurboFetchHandlers(ctx, rt, com, hist, boost, shorts) {
  const { win, config, stats } = ctx;

  function extractTargetFromGetWatchBody(parsed) {
    if (!isObj(parsed)) return null;
    rt.capCtx(parsed);
    rt.capPoToken?.(parsed.playerRequest?.serviceIntegrityDimensions);
    const vid = parsed.playerRequest?.videoId || parsed.watchNextRequest?.videoId;
    if (!isStr(vid) || !vid) return null;
    return {
      videoId: vid,
      playlistId: parsed.playerRequest?.playlistId || parsed.watchNextRequest?.playlistId || null,
      playlistIndex:
        typeof parsed.watchNextRequest?.playlistIndex === 'number'
          ? parsed.watchNextRequest.playlistIndex
          : null,
      startTimeSecs: parsed.playerRequest?.startTimeSecs || null,
    };
  }

  function extractBrowseIdFromBody(parsed) {
    if (!isObj(parsed)) return null;
    rt.capCtx(parsed);
    if (parsed.browseId === 'FEsubscriptions') {
      rt.cap.subsSettingsState = isStr(parsed.subscriptionSettingsState)
        ? parsed.subscriptionSettingsState
        : null;
    }
    if (parsed.continuation) return null;
    return getBrowseCacheKey(parsed.browseId, parsed.params);
  }

  function resolveGetWatchTarget(input, init) {
    if (init && isStr(init.body)) {
      const target = extractTargetFromGetWatchBody(parseInitJsonBody(init));
      return target && !com.isLcFor(target.videoId) ? target : null;
    }
    if (hasEmptyBody(input, init)) return null;
    if (rt.navW) {
      const nav = rt.navW;
      rt.navW = null;
      if (Date.now() - nav.ts < 2000 && !com.isLcFor(nav.target?.videoId)) {
        return nav.target;
      }
    }
    return null;
  }

  function serveGetWatchRecord(rec, targetVideoId = null) {
    if (rec.shieldPatched && targetVideoId) {
      ctx.onShieldPrefetchClaimed?.(targetVideoId);
    }
    emitRecordOrigins(ctx, com, rec);
    if (rec.commentsToken && com.canFor(targetVideoId)) {
      if (rt.isVideoLoading?.()) {
        com.defer(targetVideoId, rec.commentsToken);
      } else {
        com.prefetch(rec.commentsToken, { priority: 'low' });
      }
    }
    if (rec.chunk1Bytes && rec.chunk2Bytes && isFn(win.ReadableStream) && isFn(win.Response)) {
      const stream = new win.ReadableStream({
        start(controller) {
          controller.enqueue(rec.chunk1Bytes);
          (ctx.natives?.setTimeout || setTimeout)(() => {
            try {
              controller.enqueue(rec.chunk2Bytes);
              controller.close();
            } catch {}
          }, 0);
        },
      });
      return new win.Response(stream, {
        status: 200,
        statusText: rec.statusText || 'OK',
        headers: { 'Content-Type': rec.contentType || 'application/json; charset=UTF-8' },
      });
    }
    return makeBytesResponse(win, rec);
  }

  function claimStreamState(st, inFlightKey, reqSignal, baseFetch, thisArg, args, targetVideoId = null) {
    if (reqSignal?.aborted) {
      if (!st.done) cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    const vid = targetVideoId || st.videoId || null;
    if (st.done) {
      if (st.rec) {
        rt.gwC.delete(inFlightKey);
        stats.getWatchHits += 1;
        return Promise.resolve(serveGetWatchRecord(st.rec, vid));
      }
      return baseFetch.apply(thisArg, args);
    }
    if (st.failed || st.cancelled || st.oversized) {
      return baseFetch.apply(thisArg, args);
    }
    const RS = win.ReadableStream || globalThis.ReadableStream;
    if (typeof RS !== 'function' || !isFn(win.Response)) {
      cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    st.claimComGen = rt.cGen;
    st.claimLinkedComment = com.isLcFor(vid);
    if (st.shieldPatched && vid) {
      ctx.onShieldPrefetchClaimed?.(vid);
    }
    if (st.commentsToken && !st.commentsTriggered && !st.claimLinkedComment && com.canFor(vid)) {
      if (rt.isVideoLoading?.()) {
        com.defer(vid, st.commentsToken);
        st.commentsTriggered = true;
      } else if (com.prefetch(st.commentsToken, { priority: 'low' })) {
        st.commentsTriggered = true;
      }
    }
    let onAbort = null;
    const detachAbort = () => {
      if (onAbort && reqSignal && isFn(reqSignal.removeEventListener)) {
        reqSignal.removeEventListener('abort', onAbort);
      }
      onAbort = null;
    };
    let response;
    try {
      const stream = new RS({
        start(ctrl) {
          for (let i = 0; i < st.chunks.length; i++) {
            ctrl.enqueue(st.chunks[i]);
          }
          st.chunks.length = 0;
          if (st.done) {
            ctrl.close();
          } else if (st.failed) {
            ctrl.error(st.error || new Error('Prefetch stream failed'));
          } else {
            st.controller = ctrl;
            if (reqSignal && isFn(reqSignal.addEventListener)) {
              onAbort = () => {
                onAbort = null;
                const activeCtrl = st.controller;
                cancelStreamState(st);
                if (activeCtrl) {
                  const reason = reqSignal.reason !== undefined ? reqSignal.reason : makeAbortError(win);
                  try {
                    activeCtrl.error(reason);
                  } catch {
                    // Ignore already-closed/errored stream
                  }
                }
              };
              st.onDone = detachAbort;
              reqSignal.addEventListener('abort', onAbort, { once: true });
            }
          }
        },
        pull() {
          wakeStreamPull(st);
        },
        cancel() {
          detachAbort();
          cancelStreamState(st);
        },
      });
      response = new win.Response(stream, {
        status: 200,
        statusText: st.statusText,
        headers: { 'Content-Type': st.contentType },
      });
    } catch {
      detachAbort();
      cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    stats.getWatchHits += 1;
    return Promise.resolve(response);
  }

  function lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, opts = null) {
    if (!target || !target.videoId || reqSignal?.aborted || com.isLcFor(target.videoId)) {
      return baseFetch.apply(thisArg, args);
    }

    const hintT = opts?.hintStartTimeSecs || null;
    const isSpeculative = Boolean(opts?.isSpeculative);
    if (isSpeculative && target.videoId && rt.ytSpecGw) {
      setBounded(rt.ytSpecGw, target.videoId, Date.now() + 30_000, 12);
      if (reqSignal && isFn(reqSignal.addEventListener)) {
        const specVid = target.videoId;
        reqSignal.addEventListener('abort', () => {
          rt.ytSpecGw?.delete(specVid);
        }, { once: true });
      }
    }

    const hitKey = findMatchingWatchKey(rt.gwC, target, hintT, true);
    if (hitKey) {
      const cached = rt.gwC.get(hitKey);
      if (isSpeculative) {
        // Speculative PrefetchCoordinator hover hit: serve WITHOUT evicting rt.gwC so click still hits 0ms!
        if (!cached._specReused) {
          cached._specReused = true;
          stats.getWatchHits += 1;
        }
        return Promise.resolve(makeBytesResponse(win, cached));
      }
      rt.gwC.delete(hitKey);
      rt.navW = null;
      stats.getWatchHits += 1;
      stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
      boost.boost(2500);
      return Promise.resolve(serveGetWatchRecord(cached, target.videoId));
    }

    const inFlightKey = findMatchingWatchKey(rt.gwF, target, hintT, false);
    if (inFlightKey) {
      const entry = rt.gwF.get(inFlightKey);
      if (entry.startGen !== rt.wGen) {
        rt.gwF.delete(inFlightKey);
        return baseFetch.apply(thisArg, args);
      }
      if (isSpeculative) {
        // Never let YouTube's speculative hover PrefetchCoordinator steal/abort our in-flight stream
        return baseFetch.apply(thisArg, args);
      }
      entry.claimed = true;
      entry.releaseSlot?.();
      rt.gwF.delete(inFlightKey);
      rt.navW = null;
      boost.boost(2500);
      const claimBody = () =>
        entry.bodyPromise.then((rec) => {
          if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
          if (rec) {
            rt.gwC.delete(inFlightKey);
            stats.getWatchHits += 1;
            return serveGetWatchRecord(rec, target.videoId);
          }
          return baseFetch.apply(thisArg, args);
        });
      const claimActiveEntry = () => {
        if (entry.splitState) {
          return claimSplitWatch(
            ctx, rt, com, entry, inFlightKey, reqSignal, baseFetch, thisArg, args, target.videoId, serveGetWatchRecord
          );
        }
        if (entry.streamState) {
          return claimStreamState(
            entry.streamState, inFlightKey, reqSignal, baseFetch, thisArg, args, target.videoId
          );
        }
        return entry.bodyPromise ? claimBody() : null;
      };
      const immediateClaim = claimActiveEntry();
      if (immediateClaim) return immediateClaim;
      return entry.promise.then((res) => {
        if (reqSignal?.aborted) {
          res?.body?.cancel?.().catch(() => {});
          if (entry.streamState && !entry.streamState.done) {
            cancelStreamState(entry.streamState);
          }
          return baseFetch.apply(thisArg, args);
        }
        if (res && res.status === 200) {
          if (entry.shieldPatched && target.videoId) {
            ctx.onShieldPrefetchClaimed?.(target.videoId);
          }
          stats.getWatchHits += 1;
          com.tapClone(res, target.videoId);
          return res;
        }
        return claimActiveEntry() || baseFetch.apply(thisArg, args);
      });
    }

    if (opts?.parsedBody && shouldUseSplitWatch(win, rt)) {
      return synthesizeColdSplitWatch(
        ctx,
        rt,
        com,
        boost,
        opts.parsedBody,
        args[0],
        args[1],
        reqSignal,
        baseFetch,
        thisArg,
        args,
        isSpeculative
      );
    }

    stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), target.videoId, reqSignal, true);
  }

  function resolveBrowseId(input, init) {
    if (init && isStr(init.body)) {
      const parsed = parseInitJsonBody(init);
      return parsed ? extractBrowseIdFromBody(parsed) : null;
    }
    if (hasEmptyBody(input, init)) return null;
    if (rt.navB) {
      const nav = rt.navB;
      rt.navB = null;
      if (Date.now() - nav.ts < 1500) {
        return nav.key;
      }
    }
    return null;
  }

  function hasFreshHomeRec(authKey) {
    return Boolean(
      rt.homeRec &&
        rt.homeRec.expiresAt > Date.now() &&
        rt.homeWarmedAuth === authKey
    );
  }

  function lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, histKey = null) {
    const reqSignal = getRequestSignal(args[0], args[1]);
    if (!browseId || reqSignal?.aborted) {
      return baseFetch.apply(thisArg, args);
    }

    const authKey = rt.authKey();
    const toBrowseResp = (rec) => (rec.bytes ? makeBytesResponse(win, rec) : makeJsonResponse(win, rec));
    if (browseId === 'FEwhat_to_watch' && hasFreshHomeRec(authKey)) {
      const homeRec = rt.homeRec;
      rt.homeRec = null;
      rt.brC.delete(browseId);
      rt.navB = null;
      stats.browseHits += 1;
      if (histKey) hist.recText(histKey, homeRec);
      return Promise.resolve(toBrowseResp(homeRec));
    }

    const cached = getFreshCache(rt.brC, browseId);
    if (cached) {
      rt.brC.delete(browseId);
      if (browseId === 'FEwhat_to_watch') rt.homeRec = null;
      rt.navB = null;
      stats.browseHits += 1;
      if (histKey) hist.recText(histKey, cached);
      return Promise.resolve(toBrowseResp(cached));
    }

    if (rt.brF.has(browseId)) {
      const flight = rt.brF.get(browseId);
      rt.brF.delete(browseId);
      const p = isFn(flight?.then) ? flight : flight?.promise;
      if (flight && !isFn(flight.then)) flight.claimed = true;
      if (!p) {
        return histKey
          ? baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey))
          : baseFetch.apply(thisArg, args);
      }
      let onReqAbort = null;
      const detachAbort = () => {
        if (onReqAbort && reqSignal && isFn(reqSignal.removeEventListener)) {
          reqSignal.removeEventListener('abort', onReqAbort);
        }
        onReqAbort = null;
      };
      const waitFlight =
        reqSignal && isFn(reqSignal.addEventListener)
          ? new Promise((resolve) => {
              let settled = false;
              const finish = (val) => {
                if (settled) return;
                settled = true;
                detachAbort();
                resolve(val);
              };
              onReqAbort = () => {
                try { flight?.abortController?.abort?.(); } catch {}
                finish({ aborted: true });
              };
              reqSignal.addEventListener('abort', onReqAbort, { once: true });
              p.then(
                (rec) => finish({ aborted: false, rec }),
                () => finish({ aborted: false, rec: null })
              );
            })
          : p.then((rec) => ({ aborted: false, rec }));
      return waitFlight.then(({ aborted, rec }) => {
        if (aborted || reqSignal?.aborted) {
          rec?.rawRes?.body?.cancel?.().catch?.(() => {});
          return baseFetch.apply(thisArg, args);
        }
        if (rec) {
          rt.brC.delete(browseId);
          if (browseId === 'FEwhat_to_watch') rt.homeRec = null;
          rt.navB = null;
          stats.browseHits += 1;
          if (rec.rawRes) {
            return hist.tap(rec.rawRes, histKey);
          }
          if (histKey) hist.recText(histKey, rec);
          return toBrowseResp(rec);
        }
        if (histKey) {
          return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
        }
        return baseFetch.apply(thisArg, args);
      });
    }

    if (histKey) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
    }
    return baseFetch.apply(thisArg, args);
  }

  function handleSearchFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.searchUrl = urlStr;
    if (!config.warpBrowsePrefetch) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    const parsed = parseInitJsonBody(init);
    if (!parsed || !isStr(parsed.query) || parsed.continuation || parsed.params) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    const q = parsed.query.trim();
    if (!q) return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    const reqSignal = getRequestSignal(args[0], args[1]);
    const authKey = rt.authKey();
    const sKey = `${q}::${authKey}`;
    const histKey = `search:${sKey}`;

    const cached = getFreshCache(rt.srC, sKey);
    if (cached) {
      rt.srC.delete(sKey);
      stats.browseHits += 1;
      hist.recText(histKey, cached);
      return Promise.resolve(makeJsonResponse(win, cached));
    }
    const flight = rt.srF.get(sKey);
    if (flight) {
      rt.srF.delete(sKey);
      return flight.promise.then((rec) => {
        if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
        if (rec) {
          rt.srC.delete(sKey);
          stats.browseHits += 1;
          hist.recText(histKey, rec);
          return makeJsonResponse(win, rec);
        }
        return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
      });
    }
    if (Date.now() < rt.popUntil) {
      const histHit = hist.lookup(histKey);
      if (histHit) {
        stats.browseHits += 1;
        return Promise.resolve(histHit.response);
      }
    }
    return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
  }

  function serveOrLookupBrowse(browseId, input, init, baseFetch, thisArg, args) {
    if (!browseId) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    const curPath = win.location?.pathname || '';
    const isHomeSelfRefresh =
      browseId === 'FEwhat_to_watch' &&
      (curPath === '/' || curPath === '') &&
      Date.now() >= rt.popUntil;
    const authKey = rt.authKey();
    const histKey = `browse:${browseId}::${authKey}`;
    if (isHomeSelfRefresh) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
    }
    if (
      Date.now() < rt.popUntil &&
      !(browseId === 'FEwhat_to_watch' && hasFreshHomeRec(authKey)) &&
      !getFreshCache(rt.brC, browseId) &&
      !rt.brF.has(browseId)
    ) {
      const histHit = hist.lookup(histKey);
      if (histHit) {
        stats.browseHits += 1;
        return Promise.resolve(histHit.response);
      }
    }
    return lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, histKey);
  }

  function handleBrowseFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.browseUrl = urlStr;
    if (!config.warpBrowsePrefetch) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    if (init && isStr(init.body)) {
      const parsed = parseInitJsonBody(init);
      const browseId = parsed ? extractBrowseIdFromBody(parsed) : null;
      return serveOrLookupBrowse(browseId, input, init, baseFetch, thisArg, args);
    }
    if (hasEmptyBody(input, init)) {
      return baseFetch.apply(thisArg, args);
    }
    const canUseHist = rt.hiC.size > 0 && Date.now() < rt.popUntil;
    if ((rt.brC.size > 0 || rt.brF.size > 0 || canUseHist || rt.homeRec || rt.navB) && canInspectOpaqueBody(input, init)) {
      const freshNavB = rt.navB && Date.now() - rt.navB.ts < 1500 ? rt.navB : null;
      if (
        freshNavB &&
        freshNavB.key &&
        (getFreshCache(rt.brC, freshNavB.key) ||
          rt.brF.has(freshNavB.key) ||
          (freshNavB.key === 'FEwhat_to_watch' && hasFreshHomeRec(rt.authKey())) ||
          (canUseHist && getFreshCache(rt.hiC, `browse:${freshNavB.key}::${rt.authKey()}`)))
      ) {
        rt.navB = null;
        return serveOrLookupBrowse(freshNavB.key, input, init, baseFetch, thisArg, args);
      }
      const fallbackNav = rt.navB;
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
        if (parsed) {
          return serveOrLookupBrowse(extractBrowseIdFromBody(parsed), input, init, baseFetch, thisArg, args);
        }
        if (fallbackNav && rt.navB === fallbackNav) {
          rt.navB = null;
          if (Date.now() - fallbackNav.ts < 1500 && fallbackNav.key) {
            return serveOrLookupBrowse(fallbackNav.key, input, init, baseFetch, thisArg, args);
          }
        }
        return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
      });
    }
    const browseId = resolveBrowseId(input, init);
    if (browseId) {
      return serveOrLookupBrowse(browseId, input, init, baseFetch, thisArg, args);
    }
    return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
  }

  function serveWatchNextRecord(key, rec, targetVideoId = null) {
    rt.nextC.delete(key);
    stats.watchNextHits += 1;
    boost.boost(2500);
    if (rec.commentsToken && com.canFor(targetVideoId)) {
      com.prefetch(rec.commentsToken, { priority: 'low' });
    }
    com.prewarm(rec.bodyText);
    return makeJsonResponse(win, rec);
  }

  function processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args) {
    if (isObj(parsed)) {
      rt.capCtx(parsed);
      rt.cap.apiUrl = urlStr;
    }

    const reqSignal = getRequestSignal(args[0], args[1]);
    if (parsed && isStr(parsed.videoId) && parsed.videoId && !parsed.continuation) {
      hist.invFeed();
      const isLinkedComment = com.isLcFor(parsed.videoId);
      const canUseCache = config.warpWatchPrefetch && !isLinkedComment;
      const exactKey = getNextCacheKey(parsed.videoId, parsed.playlistId, parsed.playlistIndex);
      const fallbackKey =
        parsed.playlistIndex != null
          ? getNextCacheKey(parsed.videoId, parsed.playlistId, null)
          : null;
      if (canUseCache) {
        const hitKey = findMatchingKey(rt.nextC, [exactKey, fallbackKey], true);
        if (hitKey) {
          return Promise.resolve(serveWatchNextRecord(hitKey, rt.nextC.get(hitKey), parsed.videoId));
        }

        const inFlightKey = findMatchingKey(rt.nextF, [exactKey, fallbackKey], false);
        if (inFlightKey) {
          const inFlightPromise = rt.nextF.get(inFlightKey);
          rt.nextF.delete(inFlightKey);
          return inFlightPromise.then((rec) => {
            if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
            if (rec) {
              return serveWatchNextRecord(inFlightKey, rec, parsed.videoId);
            }
            return baseFetch.apply(thisArg, args);
          });
        }
      }

      return baseFetch.apply(thisArg, args).then((res) => {
        const needComments = !isLinkedComment && com.canFor(parsed.videoId);
        if (
          !ctx.hasJsonParseHook &&
          config.trimWatchPayload &&
          res &&
          res.status === 200 &&
          isFn(res.text) &&
          isFn(win.Response) &&
          isJsonResponse(res)
        ) {
          return res.text().then((rawText) => {
            const { text: bodyText, trimmedItems, commentsToken: trimmedToken } = trimWatchNextPayload(rawText, config);
            if (trimmedItems > 0) {
              stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
            }
            if (needComments && com.canFor(parsed.videoId)) {
              const token = trimmedToken || extractCommentsContinuation(rawText);
              if (token) com.prefetch(token);
            }
            if (config.warpImagePrewarm) {
              com.prewarm(bodyText);
            }
            return makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
          });
        }
        if (
          (needComments || config.warpImagePrewarm) &&
          res &&
          res.status === 200 &&
          isFn(res.clone)
        ) {
          res
            .clone()
            .text()
            .then((bodyText) => {
              if (needComments && com.canFor(parsed.videoId)) {
                const token = extractCommentsContinuation(bodyText);
                if (token) com.prefetch(token);
              }
              if (config.warpImagePrewarm) {
                com.prewarm(bodyText);
              }
            })
            .catch(() => {});
        }
        return res;
      });
    }

    if (parsed && isStr(parsed.continuation) && parsed.continuation && !parsed.videoId && config.warpCommentsPrefetch) {
      const token = parsed.continuation;
      com.trackTok(token);
      const cached = getFreshCache(rt.ctC, token);
      if (cached) {
        rt.ctC.delete(token);
        stats.commentsHits += 1;
        return Promise.resolve(makeJsonResponse(win, cached));
      }
      if (rt.ctF.has(token)) {
        const p = rt.ctF.get(token);
        rt.ctF.delete(token);
        return p.then((rec) => {
          if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
          if (rec) {
            rt.ctC.delete(token);
            stats.commentsHits += 1;
            return makeJsonResponse(win, rec);
          }
          return baseFetch.apply(thisArg, args);
        });
      }
    }

    return baseFetch.apply(thisArg, args);
  }

  function handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.apiUrl = urlStr;
    if (init && isStr(init.body)) {
      return processParsedWatchNext(parseInitJsonBody(init), urlStr, baseFetch, thisArg, args);
    }

    const hasPendingNext =
      rt.nextC.size > 0 || rt.nextF.size > 0 || rt.ctC.size > 0 || rt.ctF.size > 0;
    if (hasPendingNext && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) =>
        processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args)
      );
    }

    return baseFetch.apply(thisArg, args);
  }

  function handleGetWatchFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.getWatchUrl = urlStr;
    hist.invFeed();
    const reqSignal = getRequestSignal(input, init);
    const now = Date.now();
    const freshNav = rt.navW && now - rt.navW.ts < 2000 ? rt.navW : null;
    const hintStartTimeSecs = freshNav?.hintStartTimeSecs || freshNav?.target?.startTimeSecs || null;
    const isRealNav = Boolean(
      freshNav?.confirmed ||
      (rt.navPending && rt.lastNavStartAt && now - rt.lastNavStartAt < 2500) ||
      now < rt.popUntil
    );
    const isSpecReq = (vid) =>
      Boolean(
        !isRealNav &&
        !freshNav &&
        init === undefined &&
        !isStr(input) &&
        vid &&
        extractCurrentVideoId(win.location?.href) !== vid
      );
    if (init && isStr(init.body)) {
      const parsed = parseInitJsonBody(init);
      const target = extractTargetFromGetWatchBody(parsed);
      if (target && target.videoId && !com.isLcFor(target.videoId)) {
        return lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, {
          hintStartTimeSecs,
          parsedBody: parsed,
        });
      }
      return baseFetch.apply(thisArg, args);
    }
    if (hasEmptyBody(input, init)) return baseFetch.apply(thisArg, args);
    const useSplit = shouldUseSplitWatch(win, rt);
    const hasWatchCacheOrFlight = rt.gwC.size > 0 || rt.gwF.size > 0;
    if ((hasWatchCacheOrFlight || useSplit) && canInspectOpaqueBody(input, init)) {
      if (freshNav && freshNav.confirmed && freshNav.target?.videoId && !com.isLcFor(freshNav.target.videoId)) {
        if (
          findMatchingWatchKey(rt.gwC, freshNav.target, hintStartTimeSecs, true) ||
          findMatchingWatchKey(rt.gwF, freshNav.target, hintStartTimeSecs, false)
        ) {
          if (rt.isPoTokenAging?.()) {
            readRequestBodyJson(win, rt.dec, input, init)
              .then((parsed) => {
                if (parsed) extractTargetFromGetWatchBody(parsed);
              })
              .catch(() => {});
          }
          rt.navW = null;
          return lookupGetWatchCacheOrInFlight(freshNav.target, reqSignal, baseFetch, thisArg, args, {
            hintStartTimeSecs,
          });
        }
        if (
          !useSplit &&
          !hasAnyKeyForVideoId(rt.gwC, freshNav.target.videoId) &&
          !hasAnyKeyForVideoId(rt.gwF, freshNav.target.videoId)
        ) {
          rt.navW = null;
          return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), freshNav.target.videoId, reqSignal, true);
        }
      }
      const fallbackNav = rt.navW;
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
        if (parsed) {
          const target = extractTargetFromGetWatchBody(parsed);
          if (target && target.videoId && !com.isLcFor(target.videoId)) {
            return lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, {
              hintStartTimeSecs,
              isSpeculative: isSpecReq(target.videoId),
              parsedBody: parsed,
            });
          }
          return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), target?.videoId || null, reqSignal, true);
        }
        if (fallbackNav && rt.navW === fallbackNav) {
          rt.navW = null;
          if (Date.now() - fallbackNav.ts < 2000 && fallbackNav.target?.videoId && !com.isLcFor(fallbackNav.target.videoId)) {
            return lookupGetWatchCacheOrInFlight(fallbackNav.target, reqSignal, baseFetch, thisArg, args);
          }
        }
        return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), null, reqSignal, true);
      });
    }
    const target = resolveGetWatchTarget(input, init);
    return target && target.videoId
      ? lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, { hintStartTimeSecs })
      : tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), null, reqSignal, true);
  }

  function handleFetch(input, init, urlStr, baseFetch, thisArg, args, precomputedEndpoint = null) {
    const ep = precomputedEndpoint !== null ? precomputedEndpoint : getApiEndpoint(urlStr);
    if (!ep) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }
    const isStrInput = isStr(input);

    if (!ctx.useUnifiedFetch) {
      rt.capFetch(input, init);
    }

    if (!config.enabled) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    const rawMethod = (init && init.method) || (!isStrInput && input && input.method) || 'GET';
    if (rawMethod !== 'POST' && rawMethod.toUpperCase() !== 'POST') {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    if (getRequestSignal(input, init)?.aborted) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    const getArgs = () => args || (init === undefined ? [input] : [input, init]);
    const c0 = ep.charCodeAt(0);
    if (c0 === 112 && ep === 'player') {
      return shorts.handlePlayer(input, init, urlStr, baseFetch, thisArg, getArgs());
    }
    if (c0 === 103 && ep === 'get_watch') {
      return config.warpWatchPrefetch
        ? handleGetWatchFetch(input, init, urlStr, baseFetch, thisArg, getArgs())
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 114 && ep === 'reel/reel_item_watch') {
      return config.warpWatchPrefetch
        ? shorts.handleReel(input, init, urlStr, baseFetch, thisArg, getArgs())
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 114 && ep === 'reel/reel_watch_sequence') {
      return config.warpWatchPrefetch || config.instantWatchPaint || config.warpHydrationBoost
        ? shorts.handleSequence(input, init, urlStr, baseFetch, thisArg, getArgs())
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 98 && ep === 'browse') {
      return config.warpBrowsePrefetch || config.trimWatchPayload
        ? handleBrowseFetch(input, init, urlStr, baseFetch, thisArg, getArgs())
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 115 && ep === 'search') {
      return config.warpBrowsePrefetch || config.trimWatchPayload
        ? handleSearchFetch(input, init, urlStr, baseFetch, thisArg, getArgs())
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 110 && ep === 'next') {
      return config.warpWatchPrefetch || config.warpCommentsPrefetch || config.trimWatchPayload
        ? handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, getArgs())
        : callFetch(baseFetch, thisArg, input, init, args);
    }

    if (isHistoryMutationEndpoint(ep)) {
      rt.bGen += 1;
      rt.homeRec = null;
      rt.hiC.clear();
      rt.brC.clear();
      rt.brF.clear();
      rt.srC.clear();
      rt.srF.clear();
    } else if (isLightInteractionMutationEndpoint(ep)) {
      hist.invLikedOnly?.();
    }

    return callFetch(baseFetch, thisArg, input, init, args);
  }

  return handleFetch;
}
