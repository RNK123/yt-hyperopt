import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, extractCurrentVideoId, getYtcfgValue, isFn, isStr } from '../dom-helpers.js';
import { isShortsAdEntry } from '../payload-trimmer/feed-ads.js';
import { wt2ReadJsonStr, wtMakeFastCachedResponse } from './constants.js';
import { makeAbortError } from '../dom-helpers/deferred-utils.js';
import {
  canInspectOpaqueBody,
  getFreshCache,
  getRequestSignal,
  makeTextRecord,
  readRequestBodyJson,
  wtBindAbortSignal,
  wtCancelBodySafe,
  wtCreateAbortController,
  wtIsJsonObjectBytes,
  wtIsJsonObjectText,
  wtMakeBytesRecord,
  wtSafeAbort,
  wtWaitFlightWithTimeoutAndAbort,
} from './body-utils.js';

const SHORTS_SEQ_CACHE_TTL_MS = 15_000;
const SHORTS_SEEDED_SEQ_TTL_MS = 20_000;
const SHORTS_SEQ_LOOKAHEAD_MAX = 2;
const SHORTS_SEQ_POST_NAV_DEFER_MS = 180;
const SHORTS_OPAQUE_RACE_WINDOW_MS = 120;

export function createShortsSequenceManager(ctx, rt, boost, deps) {
  const { win, config, stats } = ctx;
  const {
    buildShortsContext,
    extractShortsPathVideoId,
    prefetchShorts,
  } = deps;

  const seededSeqCache = rt.shSeqC || (rt.shSeqC = new Map());
  const seededSeqFlight = rt.shSeqF || (rt.shSeqF = new Map());

  let seqCache = null;
  let seqFlight = null;
  let seqGen = 0;
  let seedlessNavTs = 0;
  let lastOpaqueNavTs = 0;
  let lastOpaqueNavVid = null;

  function extractUpcomingShortsFromSeq(parsed, curVid, maxCount = SHORTS_SEQ_LOOKAHEAD_MAX) {
    const entries = parsed?.entries;
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < entries.length && out.length < maxCount; i++) {
      if (isShortsAdEntry(entries[i])) continue;
      const ep = entries[i]?.command?.reelWatchEndpoint || entries[i]?.reelWatchEndpoint;
      const vid = isStr(ep?.videoId) && ep.videoId ? ep.videoId : null;
      if (!vid || vid === curVid || seen.has(vid)) continue;
      seen.add(vid);
      out.push({
        videoId: vid,
        params: isStr(ep.params) && ep.params ? ep.params : null,
        playerParams: isStr(ep.playerParams) && ep.playerParams ? ep.playerParams : null,
      });
    }
    return out;
  }

  function prefetchUpcomingFromSequence(parsed, startGen, startSeqGen, allowNonShortsPath = false) {
    if (!parsed || !config.enabled || !config.warpWatchPrefetch) return;
    if (rt.wGen !== startGen || seqGen !== startSeqGen) return;
    const onShorts = Boolean(
      win.location?.pathname?.startsWith('/shorts') ||
      (rt.navS && Date.now() - rt.navS.ts < 3000)
    );
    if (!allowNonShortsPath && !onShorts) return;
    const curVid = extractCurrentVideoId(win.location?.href);
    const upcoming = extractUpcomingShortsFromSeq(parsed, curVid, SHORTS_SEQ_LOOKAHEAD_MAX);
    for (let i = 0; i < upcoming.length; i++) {
      if (rt.wGen !== startGen || seqGen !== startSeqGen) break;
      prefetchShorts(upcoming[i], null, { lowPriority: true });
    }
  }

  function isSeedlessSequenceRequest(input, init) {
    if (init && isStr(init.body)) {
      const b = init.body;
      if (b.includes('REEL_WATCH_INPUT_TYPE_SEEDLESS')) return true;
      return !b.includes('sequenceParams') && !b.includes('"videoId"');
    }
    if (rt.navS?.videoId || extractShortsPathVideoId(win.location?.pathname)) return false;
    return Boolean(seedlessNavTs && Date.now() - seedlessNavTs < 3000);
  }

  function clearSeedlessNavTs() {
    seedlessNavTs = 0;
  }

  function prefetchSeededSequence({ videoId, cleanSeqParams, context, urgent, launchChannel, buildShortsRecord }) {
    if (!cleanSeqParams) return;
    seedlessNavTs = 0;
    const cachedSeq = getFreshCache(seededSeqCache, videoId);
    const flightSeq = seededSeqFlight.get(videoId);
    const seqHit =
      (cachedSeq && cachedSeq.sequenceParams === cleanSeqParams) ||
      (flightSeq && flightSeq.sequenceParams === cleanSeqParams);
    if (seqHit) return;
    const seqUrl = rt.cap.reelSequenceUrl || rt.apiUrl('reel/reel_watch_sequence');
    if (!seqUrl) return;
    const rawSts = getYtcfgValue(win, 'STS');
    const sts = rawSts !== undefined && rawSts !== null ? rawSts : rt.getSts?.();
    const origin = win.location?.origin || 'https://www.youtube.com';
    const cpc = {
      currentUrl: `/shorts/${videoId}`,
      html5Preference: 'HTML5_PREF_WANTS',
      referer: win.location?.href || `${origin}/`,
    };
    if (sts !== undefined && sts !== null) cpc.signatureTimestamp = sts;
    launchChannel(
      seqUrl,
      {
        context,
        sequenceParams: cleanSeqParams,
        playbackContext: { contentPlaybackContext: cpc },
      },
      seededSeqCache,
      seededSeqFlight,
      { promise: null, sequenceParams: cleanSeqParams, videoId },
      (res, bytes, bodyText, preparse) => {
        if (bytes ? !wtIsJsonObjectBytes(bytes) : !wtIsJsonObjectText(bodyText)) return null;
        stats.getWatchPrefetched += 1;
        return buildShortsRecord(
          res,
          bytes,
          bodyText,
          { sequenceParams: cleanSeqParams, videoId },
          preparse,
          SHORTS_SEEDED_SEQ_TTL_MS
        );
      },
      urgent ? 'high' : 'auto'
    );
  }

  function prefetchShortsSequence(opts = {}) {
    if (!config.enabled || !config.warpWatchPrefetch) return false;
    const urgent = Boolean(opts?.urgent);
    const lowPriority = Boolean(opts?.lowPriority);
    if (!opts?.force && win.location?.pathname?.startsWith('/shorts')) return false;
    if (!lowPriority) seedlessNavTs = 0;
    if (urgent) seedlessNavTs = Date.now();
    const now = Date.now();
    if (seqCache && seqCache.gen === rt.wGen && now - seqCache.ts < SHORTS_SEQ_CACHE_TTL_MS) return false;
    if (seqFlight && seqFlight.gen === rt.wGen) return false;
    if (!rt.canStart(lowPriority ? 4 : 3, urgent)) return false;

    const baseCtx = rt.ctx();
    if (!baseCtx) return false;
    const seqUrl = rt.cap.reelSequenceUrl || rt.apiUrl('reel/reel_watch_sequence');
    if (!seqUrl) return false;

    const startGen = rt.wGen;
    const startSeqGen = seqGen;
    const abortController = wtCreateAbortController(win);
    let abortTimer = null;
    let inflightRes = null;
    const cancelInflight = () => { wtCancelBodySafe(inflightRes); };
    if (abortController) {
      const st = win.setTimeout || globalThis.setTimeout;
      if (isFn(st)) {
        let timerArmed = false;
        abortTimer = st(() => {
          if (!timerArmed) return;
          try { abortController.abort(); } catch {}
          cancelInflight();
        }, 6000);
        timerArmed = true;
      }
      try {
        abortController.signal?.addEventListener?.('abort', cancelInflight, { once: true });
      } catch {}
    }
    const flightEntry = {
      promise: null,
      abortController,
      claimed: false,
      gen: startGen,
      lowPriority,
    };
    const fetchOpts = {
      method: 'POST',
      headers: rt.authHdr(),
      body: NATIVE_JSON_STRINGIFY({
        context: buildShortsContext(baseCtx, null),
        inputType: 'REEL_WATCH_INPUT_TYPE_SEEDLESS',
      }),
      credentials: 'include',
      priority: lowPriority ? 'low' : 'high',
    };
    if (abortController) fetchOpts.signal = abortController.signal;
    const readBodyWithAbort = (res) => {
      const isBin = isFn(res.arrayBuffer);
      const bodyPromise = isBin ? res.arrayBuffer() : res.text();
      const signal = abortController?.signal;
      if (!signal) return bodyPromise.then((raw) => ({ isBin, raw }));
      if (signal.aborted) {
        wtCancelBodySafe(res);
        return Promise.reject(makeAbortError(win));
      }
      return new Promise((resolve, reject) => {
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          wtCancelBodySafe(res);
          reject(makeAbortError(win));
        };
        try { signal.addEventListener('abort', onAbort, { once: true }); } catch {
          // If we can't listen, fall back to the body promise.
        }
        Promise.resolve(bodyPromise).then(
          (raw) => {
            if (done) return;
            done = true;
            try { signal.removeEventListener?.('abort', onAbort); } catch {}
            resolve({ isBin, raw });
          },
          (err) => {
            if (done) return;
            done = true;
            try { signal.removeEventListener?.('abort', onAbort); } catch {}
            reject(err);
          }
        );
      });
    };

    rt.actPf += 1;
    flightEntry.promise = rt.nf
      .call(win, seqUrl, fetchOpts)
      .then((res) => {
        inflightRes = res;
        if (abortController?.signal?.aborted) {
          wtCancelBodySafe(res);
          return null;
        }
        if (!res || res.status !== 200) {
          if (res && (res.status === 401 || res.status === 403)) rt.onAuthRejected?.(res.status);
          wtCancelBodySafe(res);
          return null;
        }
        return readBodyWithAbort(res).then(({ isBin, raw }) => {
          if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen || seqGen !== startSeqGen) return null;
          const bytes = isBin ? (raw ? new Uint8Array(raw) : null) : null;
          const bodyText = isBin ? null : raw;
          if (bytes ? !wtIsJsonObjectBytes(bytes) : !wtIsJsonObjectText(bodyText)) return null;
          const rec = bytes
            ? wtMakeBytesRecord(res, bytes, SHORTS_SEQ_CACHE_TTL_MS, null)
            : makeTextRecord(res, bodyText, SHORTS_SEQ_CACHE_TTL_MS, null);
          if (!rec) return null;
          stats.getWatchPrefetched += 1;
          if (!flightEntry.claimed) {
            seqCache = { rec, gen: startGen, ts: Date.now() };
          }
          try {
            const parsed = decodeJsonPayload(bytes, bodyText);
            if (parsed) {
              if ((config.trimWatchPayload || config.hideLowViewRecs) && isFn(ctx.onFeedParsed)) {
                const trimmedFeeds = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());
                if (!trimmedFeeds.has(parsed)) {
                  trimmedFeeds.add(parsed);
                  try { ctx.onFeedParsed(parsed); } catch {}
                }
              }
              rec.parsedObj = parsed;
              prefetchUpcomingFromSequence(parsed, startGen, startSeqGen, true);
            }
          } catch {}
          return rec;
        });
      })
      .catch(() => null)
      .finally(() => {
        if (abortTimer !== null) {
          try { (win.clearTimeout || globalThis.clearTimeout)(abortTimer); } catch {}
          abortTimer = null;
        }
        if (abortController?.signal) {
          try { abortController.signal.removeEventListener?.('abort', cancelInflight); } catch {}
        }
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (seqFlight === flightEntry) seqFlight = null;
      });
    seqFlight = flightEntry;
    return true;
  }

  function schedulePostSeqUpcomingPrefetch(runFn, startGen, startSeqGen) {
    if (!rt.canStart(4, false)) return;
    const st = ctx.natives?.setTimeout || win?.setTimeout || setTimeout;
    const fire = () => {
      if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen || seqGen !== startSeqGen) return;
      runFn();
    };
    if (isFn(st)) {
      st(fire, SHORTS_SEQ_POST_NAV_DEFER_MS);
    } else {
      fire();
    }
  }

  function decodeJsonPayload(bytes, bodyText) {
    const dec = isFn(rt.dec) ? rt.dec() : rt.dec;
    const text = isStr(bodyText) ? bodyText : (bytes && dec ? dec.decode(bytes) : '');
    return text ? NATIVE_JSON_PARSE(text) : null;
  }

  function scheduleRecordUpcomingPrefetch(rec, startGen, startSeqGen) {
    if (!rec) return;
    schedulePostSeqUpcomingPrefetch(() => {
      try {
        const parsed = rec.parsedObj || decodeJsonPayload(rec.bytes, rec.bodyText);
        if (parsed) prefetchUpcomingFromSequence(parsed, startGen, startSeqGen, false);
      } catch {}
    }, startGen, startSeqGen);
  }

  function findSeededSeqKeyByParams(map, reqSeqParams, freshOnly = false) {
    if (!reqSeqParams || map.size === 0) return null;
    const now = freshOnly ? Date.now() : 0;
    for (const [vid, entry] of map.entries()) {
      const val = freshOnly ? getFreshCache(map, vid, now) : entry;
      if (val && val.sequenceParams === reqSeqParams) return vid;
    }
    return null;
  }

  function serveSeededSequence(videoId, rec, startGen, startSeqGen) {
    seededSeqCache.delete(videoId);
    stats.getWatchHits += 1;
    boost.boost(2500);
    scheduleRecordUpcomingPrefetch(rec, startGen, startSeqGen);
    return wtMakeFastCachedResponse(win, rec);
  }

  function lookupSeededSequence(videoId, reqSeqParams, reqSignal, baseFetch, thisArg, args, startGen, startSeqGen) {
    if (reqSignal?.aborted) return null;
    const directCached = videoId ? getFreshCache(seededSeqCache, videoId) : null;
    const cachedKey =
      directCached && (!reqSeqParams || directCached.sequenceParams === reqSeqParams)
        ? videoId
        : findSeededSeqKeyByParams(seededSeqCache, reqSeqParams, true);
    if (cachedKey) {
      const cached = cachedKey === videoId ? directCached : seededSeqCache.get(cachedKey);
      if (cached && (!reqSeqParams || cached.sequenceParams === reqSeqParams)) {
        seedlessNavTs = 0;
        return Promise.resolve(serveSeededSequence(cachedKey, cached, startGen, startSeqGen));
      }
    }
    const directFlight = videoId ? seededSeqFlight.get(videoId) : null;
    const flightKey =
      directFlight && (!reqSeqParams || directFlight.sequenceParams === reqSeqParams)
        ? videoId
        : findSeededSeqKeyByParams(seededSeqFlight, reqSeqParams, false);
    if (flightKey) {
      const flight = flightKey === videoId ? directFlight : seededSeqFlight.get(flightKey);
      if (flight && (!reqSeqParams || flight.sequenceParams === reqSeqParams)) {
        seedlessNavTs = 0;
        flight.claimed = true;
        seededSeqFlight.delete(flightKey);
        let fellBack = false;
        const fallbackOnce = () => {
          if (fellBack) return Promise.reject(makeAbortError(win));
          fellBack = true;
          return baseFetch.apply(thisArg, args);
        };
        return wtWaitFlightWithTimeoutAndAbort(flight.promise, reqSignal, flight.abortController, 5000).then(
          (rec) => {
            if (reqSignal?.aborted || rt.wGen !== startGen || seqGen !== startSeqGen) {
              if (reqSignal?.aborted) return Promise.reject(makeAbortError(win));
              return fallbackOnce();
            }
            if (rec && (!reqSeqParams || rec.sequenceParams === reqSeqParams)) {
              return serveSeededSequence(flightKey, rec, startGen, startSeqGen);
            }
            return fallbackOnce();
          },
          () => {
            if (reqSignal?.aborted) return Promise.reject(makeAbortError(win));
            return fallbackOnce();
          }
        );
      }
    }
    return null;
  }

  function handleSequenceFetch(input, init, baseFetch, thisArg, args) {
    const urlStr = isStr(input) ? input : (input?.url || '');
    if (urlStr) rt.cap.reelSequenceUrl = urlStr;
    const reqSignal = getRequestSignal(input, init);
    const startGen = rt.wGen;
    const startSeqGen = seqGen;

    if (
      config.enabled &&
      config.warpWatchPrefetch &&
      !reqSignal?.aborted &&
      (seqCache || seqFlight) &&
      isSeedlessSequenceRequest(input, init)
    ) {
      if (seqCache && seqCache.gen === rt.wGen && Date.now() - seqCache.ts < SHORTS_SEQ_CACHE_TTL_MS) {
        const hit = seqCache;
        seqCache = null;
        seedlessNavTs = 0;
        stats.getWatchHits += 1;
        boost.boost(2500);
        return Promise.resolve(wtMakeFastCachedResponse(win, hit.rec));
      }
      if (seqFlight && seqFlight.gen === rt.wGen) {
        const flight = seqFlight;
        flight.claimed = true;
        seqFlight = null;
        seedlessNavTs = 0;
        let fellBack = false;
        const fallbackOnce = () => {
          if (fellBack) return Promise.reject(makeAbortError(win));
          fellBack = true;
          return baseFetch.apply(thisArg, args);
        };
        return wtWaitFlightWithTimeoutAndAbort(flight.promise, reqSignal, flight.abortController, 5000).then(
          (rec) => {
            if (reqSignal?.aborted) return Promise.reject(makeAbortError(win));
            if (rec) {
              stats.getWatchHits += 1;
              boost.boost(2500);
              return wtMakeFastCachedResponse(win, rec);
            }
            return fallbackOnce();
          },
          () => {
            if (reqSignal?.aborted) return Promise.reject(makeAbortError(win));
            return fallbackOnce();
          }
        );
      }
    }

    if (
      config.enabled &&
      config.warpWatchPrefetch &&
      !reqSignal?.aborted &&
      (seededSeqCache.size > 0 || seededSeqFlight.size > 0)
    ) {
      if (init && isStr(init.body)) {
        const reqSeqParams = wt2ReadJsonStr(init.body, '"sequenceParams"') || null;
        if (reqSeqParams) {
          const hit = lookupSeededSequence(null, reqSeqParams, reqSignal, baseFetch, thisArg, args, startGen, startSeqGen);
          if (hit) return hit;
        }
      } else {
        // 0ms fast path for opaque/gzipped Request bodies when rt.navS identifies the clicked Short
        const nowTs = Date.now();
        const navS = rt.navS && nowTs - rt.navS.ts < 2500 ? rt.navS : null;
        const pathVid = extractShortsPathVideoId(win.location?.pathname);
        const navSGenValid = navS && (navS.gen === undefined || navS.gen === startGen);
        const pathMatchesNavS = !pathVid || (navS && pathVid === navS.videoId);
        const activeChainRace = Boolean(
          navS &&
          !pathVid &&
          lastOpaqueNavVid &&
          lastOpaqueNavVid !== navS.videoId &&
          nowTs - lastOpaqueNavTs < SHORTS_OPAQUE_RACE_WINDOW_MS
        );
        if (navS && navS.videoId && navS.sequenceParams && navSGenValid && pathMatchesNavS && !activeChainRace) {
          lastOpaqueNavVid = navS.videoId;
          lastOpaqueNavTs = nowTs;
          const hit = lookupSeededSequence(
            navS.videoId,
            navS.sequenceParams,
            reqSignal,
            baseFetch,
            thisArg,
            args,
            startGen,
            startSeqGen
          );
          if (hit) return hit;
        }
        if (canInspectOpaqueBody(input, init)) {
          const targetVid = navS?.videoId || extractShortsPathVideoId(win.location?.pathname);
          const likelySeededHit =
            !targetVid || seededSeqCache.has(targetVid) || seededSeqFlight.has(targetVid);
          if (likelySeededHit) {
            return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
              const reqSeqParams = isStr(parsed?.sequenceParams) && parsed.sequenceParams ? parsed.sequenceParams : null;
              if (reqSeqParams) {
                const hit = lookupSeededSequence(
                  targetVid,
                  reqSeqParams,
                  reqSignal,
                  baseFetch,
                  thisArg,
                  args,
                  startGen,
                  startSeqGen
                );
                if (hit) return hit;
              }
              return baseFetch.apply(thisArg, args);
            });
          }
        }
      }
    }

    const resPromise = baseFetch.apply(thisArg, args);
    if (config.enabled && config.warpWatchPrefetch && resPromise && isFn(resPromise.then)) {
      const onShorts = Boolean(
        win.location?.pathname?.startsWith('/shorts') ||
        (rt.navS && Date.now() - rt.navS.ts < 3000)
      );
      if (onShorts && rt.canStart(4, false)) {
        resPromise
          .then((res) => {
            if (!res || res.status !== 200 || !isFn(res.clone)) return;
            if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen || seqGen !== startSeqGen) return;
            const cloned = res.clone();
            schedulePostSeqUpcomingPrefetch(() => {
              let settled = false;
              let timerId = null;
              const detach = wtBindAbortSignal(reqSignal, () => {
                if (settled) return;
                settled = true;
                if (timerId !== null) {
                  try { (win.clearTimeout || globalThis.clearTimeout)(timerId); } catch {}
                  timerId = null;
                }
                wtCancelBodySafe(cloned);
              });
              const finish = () => {
                if (settled) return false;
                settled = true;
                if (timerId !== null) {
                  try { (win.clearTimeout || globalThis.clearTimeout)(timerId); } catch {}
                  timerId = null;
                }
                try { detach(); } catch {}
                return true;
              };
              const st = win.setTimeout || globalThis.setTimeout;
              if (isFn(st)) {
                timerId = st(() => {
                  if (!finish()) return;
                  wtCancelBodySafe(cloned);
                }, 3000);
              }
              if (reqSignal?.aborted) {
                if (finish()) wtCancelBodySafe(cloned);
                return;
              }
              Promise.resolve()
                .then(() => cloned.json())
                .then((parsed) => {
                  if (!finish()) return;
                  prefetchUpcomingFromSequence(parsed, startGen, startSeqGen, false);
                })
                .catch(() => {
                  if (!finish()) return;
                  wtCancelBodySafe(cloned);
                });
            }, startGen, startSeqGen);
          })
          .catch(() => {});
      }
    }
    return resPromise;
  }

  function abortSeedlessFlight() {
    if (seqFlight && !seqFlight.claimed) {
      wtSafeAbort(seqFlight.abortController);
      seqFlight = null;
    }
  }

  function reset(clearSeeded = true) {
    seqGen += 1;
    seqCache = null;
    abortSeedlessFlight();
    if (clearSeeded) {
      seededSeqCache.clear();
      for (const f of seededSeqFlight.values()) wtSafeAbort(f?.abortController);
      seededSeqFlight.clear();
    }
    seedlessNavTs = 0;
    lastOpaqueNavTs = 0;
    lastOpaqueNavVid = null;
  }

  return {
    seededSeqFlight,
    clearSeedlessNavTs,
    prefetchSeededSequence,
    prefetchSequence: prefetchShortsSequence,
    handleSequence: handleSequenceFetch,
    abortSeedlessFlight,
    reset,
  };
}
