import { extractCurrentVideoId, isFn, isObj, isStr, onSharedEvent, setBounded } from './dom-helpers.js';

export const YTHO_COMMENT_VID_SYM = Symbol.for('ytho.commentVid.v1');

const WCG_MAX_TOKENS = 96;
const WCG_MAX_RECENT_TEXTS = 4;
const WCG_RECENT_TEXT_TTL_MS = 3000;
const WCG_NAV_PENDING_TTL_MS = 10_000;
const WCG_DEFAULT_ORIGIN = 'https://www.youtube.com';

export function wcgMakeAbortError(win) {
  return isFn(win?.DOMException)
    ? new win.DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

export function wcgIsCommentTargetId(targetId) {
  return isStr(targetId) && (
    targetId === 'comments-section' ||
    targetId === 'engagement-panel-comments-section' ||
    targetId === 'shorts-engagement-panel-comments-section' ||
    targetId.includes('comments')
  );
}

export function wcgIsCommentContinuationCommand(cmd) {
  if (!isObj(cmd)) return false;
  if (wcgIsCommentTargetId(cmd.targetId)) return true;
  const items = cmd.continuationItems;
  if (!Array.isArray(items) || items.length === 0) return false;
  const lim = items.length < 4 ? items.length : 4;
  for (let i = 0; i < lim; i++) {
    const it = items[i];
    if (!isObj(it)) continue;
    if (
      it.commentThreadRenderer !== undefined ||
      it.commentsHeaderRenderer !== undefined ||
      it.commentViewModel !== undefined ||
      it.commentRepliesRenderer !== undefined
    ) {
      return true;
    }
  }
  return false;
}

export function wcgExtractJsonContinuationToken(body) {
  if (!isStr(body)) return null;
  const key = '"continuation"';
  const idx = body.indexOf(key);
  if (idx === -1) return null;
  let i = idx + key.length;
  const len = body.length;
  while (i < len && body.charCodeAt(i) <= 32) i++;
  if (i >= len || body.charCodeAt(i) !== 58) return null; // ':'
  i++;
  while (i < len && body.charCodeAt(i) <= 32) i++;
  if (i >= len || body.charCodeAt(i) !== 34) return null; // '"'
  const start = ++i;
  while (i < len) {
    const c = body.charCodeAt(i);
    if (c === 34) return i > start ? body.slice(start, i) : null;
    if (c === 92) return null; // escaped -> caller falls back to JSON.parse
    i++;
  }
  return null;
}

function wcgStampHiddenVid(obj, ownerVid) {
  if (!isObj(obj) || !ownerVid) return;
  try {
    Object.defineProperty(obj, YTHO_COMMENT_VID_SYM, {
      value: ownerVid,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  } catch {}
}

function wcgCollectEndpointTokens(ep, registerToken, ownerVid) {
  if (!isObj(ep)) return;
  const tok = ep.continuationCommand?.token;
  if (isStr(tok) && tok) registerToken(tok, ownerVid);
  const execCmds = ep.commandExecutorCommand?.commands;
  if (Array.isArray(execCmds)) {
    for (let i = 0; i < execCmds.length; i++) {
      const subTok = execCmds[i]?.continuationCommand?.token;
      if (isStr(subTok) && subTok) registerToken(subTok, ownerVid);
    }
  }
}

function wcgCollectItemsTokens(items, registerToken, ownerVid) {
  if (!Array.isArray(items) || !isFn(registerToken) || !ownerVid) return;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!isObj(it)) continue;
    const cir = it.continuationItemRenderer;
    if (isObj(cir)) {
      wcgCollectEndpointTokens(cir.continuationEndpoint, registerToken, ownerVid);
      wcgCollectEndpointTokens(cir.button?.buttonRenderer?.command, registerToken, ownerVid);
      wcgCollectEndpointTokens(cir.button?.buttonRenderer?.serviceEndpoint, registerToken, ownerVid);
    }
    const sortItems = it.commentsHeaderRenderer?.sortMenu?.sortFilterSubMenuRenderer?.subMenuItems;
    if (Array.isArray(sortItems)) {
      for (let j = 0; j < sortItems.length; j++) {
        wcgCollectEndpointTokens(sortItems[j]?.serviceEndpoint, registerToken, ownerVid);
        wcgCollectEndpointTokens(sortItems[j]?.continuation?.reloadContinuationData && { continuationCommand: { token: sortItems[j].continuation.reloadContinuationData.continuation } }, registerToken, ownerVid);
      }
    }
    const replies = it.commentThreadRenderer?.replies?.commentRepliesRenderer;
    if (isObj(replies) && Array.isArray(replies.contents)) {
      for (let j = 0; j < replies.contents.length; j++) {
        const rCir = replies.contents[j]?.continuationItemRenderer;
        if (isObj(rCir)) wcgCollectEndpointTokens(rCir.continuationEndpoint, registerToken, ownerVid);
      }
    }
  }
}

export function wcgStampCommentResponse(data, ownerVid, registerToken = null) {
  if (!isObj(data) || !ownerVid) return false;
  let stamped = false;
  const lists = [
    data.onResponseReceivedEndpoints,
    data.onResponseReceivedActions,
    data.onResponseReceivedCommands,
  ];
  for (let l = 0; l < lists.length; l++) {
    const actions = lists[l];
    if (!Array.isArray(actions)) continue;
    for (let i = 0; i < actions.length; i++) {
      const act = actions[i];
      if (!isObj(act)) continue;
      const cmd = act.reloadContinuationItemsCommand || act.appendContinuationItemsAction;
      if (!wcgIsCommentContinuationCommand(cmd)) continue;
      wcgStampHiddenVid(cmd, ownerVid);
      wcgStampHiddenVid(act, ownerVid);
      stamped = true;
      if (registerToken) wcgCollectItemsTokens(cmd.continuationItems, registerToken, ownerVid);
    }
  }
  return stamped;
}

export function wcgIsStaleCommentCommand(arg, win, ctx) {
  if (!isObj(arg)) return false;
  const inner = arg.reloadContinuationItemsCommand || arg.appendContinuationItemsAction || arg;
  const ownerVid = (isObj(inner) && inner[YTHO_COMMENT_VID_SYM]) || arg[YTHO_COMMENT_VID_SYM] || null;
  if (!isStr(ownerVid) || !ownerVid) return false;
  const expectedVid = ctx?.commentGuard
    ? ctx.commentGuard.getExpectedVideoId()
    : extractCurrentVideoId(win?.location?.href);
  return ownerVid !== expectedVid;
}

function wcgCancelBodySafe(res) {
  try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
}

function wcgIsWatchNextForExpectedVid(data, getExpectedVid) {
  if (!isObj(data)) return false;
  const c = data.contents;
  if (!isObj(c) || (!c.twoColumnWatchNextResults && !c.singleColumnWatchNextResults)) return false;
  const dataVid = data.currentVideoEndpoint?.watchEndpoint?.videoId;
  const expVid = isFn(getExpectedVid) ? getExpectedVid() : null;
  return Boolean(dataVid && expVid && dataVid === expVid);
}

export function wcgWrapContinuationResponse(res, win, ownerVid, isStaleFn, opts = null) {
  if (!isObj(res) || res.__ythoContGuarded) return res;
  const isExplicit = Boolean(opts?.isExplicitContinuation);
  const commentGuard = opts?.commentGuard || null;
  const getExpectedVid = opts?.getExpectedVid || (() => (commentGuard ? commentGuard.getExpectedVideoId() : extractCurrentVideoId(win?.location?.href)));

  try {
    Object.defineProperty(res, '__ythoContGuarded', { value: true, configurable: true });
  } catch {}

  if (isFn(res.clone)) {
    const origClone = res.clone.bind(res);
    try {
      Object.defineProperty(res, 'clone', {
        configurable: true,
        writable: true,
        value: function hyperGuardedContClone() {
          return wcgWrapContinuationResponse(origClone(), win, ownerVid, isStaleFn, opts);
        },
      });
    } catch {}
  }

  if (isFn(res.json)) {
    const origJson = res.json.bind(res);
    try {
      Object.defineProperty(res, 'json', {
        configurable: true,
        writable: true,
        value: function hyperGuardedContJson() {
          if (isStaleFn()) {
            wcgCancelBodySafe(res);
            return Promise.reject(wcgMakeAbortError(win));
          }
          return origJson().then((data) => {
            if (isStaleFn()) {
              if (!isExplicit && wcgIsWatchNextForExpectedVid(data, getExpectedVid)) {
                commentGuard?.ingestWatchNext?.(data);
                return data;
              }
              throw wcgMakeAbortError(win);
            }
            if (commentGuard) {
              if (data?.contents?.twoColumnWatchNextResults || data?.contents?.singleColumnWatchNextResults) {
                commentGuard.ingestWatchNext(data);
              }
              commentGuard.ingestAndStampResponse(data, ownerVid);
            } else {
              wcgStampCommentResponse(data, ownerVid);
            }
            return data;
          });
        },
      });
    } catch {}
  }

  if (isFn(res.text)) {
    const origText = res.text.bind(res);
    try {
      Object.defineProperty(res, 'text', {
        configurable: true,
        writable: true,
        value: function hyperGuardedContText() {
          if (isStaleFn()) {
            wcgCancelBodySafe(res);
            return Promise.reject(wcgMakeAbortError(win));
          }
          return origText().then((txt) => {
            if (isStaleFn()) {
              if (
                !isExplicit &&
                isStr(txt) &&
                (txt.includes('"twoColumnWatchNextResults"') || txt.includes('"singleColumnWatchNextResults"'))
              ) {
                return txt;
              }
              throw wcgMakeAbortError(win);
            }
            if (commentGuard && isStr(txt) && txt.length >= 24) {
              commentGuard.noteRecentTextOwner(txt, ownerVid);
            }
            return txt;
          });
        },
      });
    } catch {}
  }

  if (isFn(res.arrayBuffer)) {
    const origAb = res.arrayBuffer.bind(res);
    try {
      Object.defineProperty(res, 'arrayBuffer', {
        configurable: true,
        writable: true,
        value: function hyperGuardedContArrayBuffer() {
          if (isStaleFn()) {
            wcgCancelBodySafe(res);
            return Promise.reject(wcgMakeAbortError(win));
          }
          return origAb().then((buf) => {
            if (isStaleFn()) throw wcgMakeAbortError(win);
            return buf;
          });
        },
      });
    } catch {}
  }

  return res;
}

function wcgHashText(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function createWatchCommentGuard(ctx) {
  const { win } = ctx || {};
  const tokenToVid = new Map();
  const aborters = new Set();
  const recentTexts = [];
  const unsubs = [];
  const state = {
    navPending: false,
    navPendingAt: 0,
    navDestVid: null,
    navDestIsNonWatch: false,
    epoch: 0,
    lastKnownVid: extractCurrentVideoId(win?.location?.href),
  };

  function registerToken(token, videoId) {
    if (!isStr(token) || !token || !isStr(videoId) || !videoId) return;
    setBounded(tokenToVid, token, { videoId, epoch: state.epoch }, WCG_MAX_TOKENS);
  }

  function pruneStaleTokens() {
    if (tokenToVid.size === 0) return;
    for (const [tok, entry] of tokenToVid) {
      if (!entry || state.epoch - entry.epoch > 1) tokenToVid.delete(tok);
    }
  }

  function ingestWatchNext(data) {
    if (!isObj(data)) return false;
    const vid = data.currentVideoEndpoint?.watchEndpoint?.videoId;
    if (!isStr(vid) || !vid) return false;
    let found = false;
    const wn = data.contents?.twoColumnWatchNextResults || data.contents?.singleColumnWatchNextResults;
    const primary = wn?.results?.results?.contents;
    if (Array.isArray(primary)) {
      for (let i = 0; i < primary.length; i++) {
        const isr = primary[i]?.itemSectionRenderer;
        if (isr && (wcgIsCommentTargetId(isr.targetId) || isr.sectionIdentifier === 'comment-item-section')) {
          wcgCollectItemsTokens(isr.contents, registerToken, vid);
          found = true;
        }
      }
    }
    const panels = data.engagementPanels;
    if (Array.isArray(panels)) {
      for (let i = 0; i < panels.length; i++) {
        const ep = panels[i]?.engagementPanelSectionListRenderer;
        if (!ep) continue;
        const pid = ep.panelIdentifier || ep.targetId || '';
        if (!wcgIsCommentTargetId(pid)) continue;
        const slr = ep.content?.sectionListRenderer?.contents;
        if (Array.isArray(slr)) {
          for (let j = 0; j < slr.length; j++) {
            const isr = slr[j]?.itemSectionRenderer;
            if (isr && Array.isArray(isr.contents)) {
              wcgCollectItemsTokens(isr.contents, registerToken, vid);
              found = true;
            }
          }
        }
        const directIsr = ep.content?.itemSectionRenderer;
        if (directIsr && Array.isArray(directIsr.contents)) {
          wcgCollectItemsTokens(directIsr.contents, registerToken, vid);
          found = true;
        }
      }
    }
    return found;
  }

  function ingestAndStampResponse(data, ownerVid) {
    return wcgStampCommentResponse(data, ownerVid, registerToken);
  }

  function pruneRecentTexts(now = Date.now()) {
    for (let i = recentTexts.length - 1; i >= 0; i--) {
      if (now - recentTexts[i].ts > WCG_RECENT_TEXT_TTL_MS) recentTexts.splice(i, 1);
    }
  }

  function noteRecentTextOwner(text, ownerVid) {
    if (!isStr(text) || !ownerVid) return;
    const now = Date.now();
    pruneRecentTexts(now);
    if (recentTexts.length >= WCG_MAX_RECENT_TEXTS) recentTexts.shift();
    recentTexts.push({ key: wcgHashText(text), ownerVid, ts: now });
  }

  function hasRecentText(text) {
    if (recentTexts.length === 0 || !isStr(text)) return false;
    const key = wcgHashText(text);
    for (let i = recentTexts.length - 1; i >= 0; i--) {
      if (recentTexts[i].key === key) return true;
    }
    return false;
  }

  function consumeRecentTextOwner(text) {
    if (recentTexts.length === 0 || !isStr(text)) return null;
    const now = Date.now();
    const key = wcgHashText(text);
    for (let i = recentTexts.length - 1; i >= 0; i--) {
      const rec = recentTexts[i];
      if (now - rec.ts > WCG_RECENT_TEXT_TTL_MS) {
        recentTexts.splice(i, 1);
        continue;
      }
      if (rec.key === key) {
        recentTexts.splice(i, 1);
        return rec.ownerVid;
      }
    }
    return null;
  }

  function abortInFlight(keepVid = null) {
    if (aborters.size === 0) return;
    const entries = Array.from(aborters);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (keepVid && entry.startVid === keepVid) continue;
      aborters.delete(entry);
      try { entry.abort(); } catch {}
    }
  }

  function clearNavPendingIfExpired(now = Date.now()) {
    if (state.navPending && state.navPendingAt > 0 && now - state.navPendingAt > WCG_NAV_PENDING_TTL_MS) {
      state.navPending = false;
      state.navPendingAt = 0;
      state.navDestVid = null;
      state.navDestIsNonWatch = false;
    }
  }

  function getExpectedVideoId() {
    clearNavPendingIfExpired();
    if (state.navPending) {
      if (state.navDestVid) return state.navDestVid;
      if (state.navDestIsNonWatch) return null;
    }
    return extractCurrentVideoId(win?.location?.href);
  }

  function resolveOwnerVid(token, syncLocationVid = null) {
    const locVid = syncLocationVid || extractCurrentVideoId(win?.location?.href) || null;
    if (isStr(token) && token && tokenToVid.has(token)) {
      const entry = tokenToVid.get(token);
      if (entry && state.epoch - entry.epoch <= 1) {
        return { ownerVid: entry.videoId, fromToken: true };
      }
      tokenToVid.delete(token);
    }
    return { ownerVid: locVid, fromToken: false };
  }

  function guardContinuationFetch(fetchThunkOrPromise, ownerVid, opts = null) {
    if (!ownerVid) {
      try {
        return isFn(fetchThunkOrPromise) ? fetchThunkOrPromise() : fetchThunkOrPromise;
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const getExpectedVid = opts?.getExpectedVid || getExpectedVideoId;
    const externalAborters = opts?.externalAborters || null;
    const startEpoch = state.epoch;
    let aborted = false;
    const isStale = () => aborted || state.epoch !== startEpoch || getExpectedVid() !== ownerVid;
    if (isStale()) {
      if (!isFn(fetchThunkOrPromise) && fetchThunkOrPromise && isFn(fetchThunkOrPromise.then)) {
        fetchThunkOrPromise.then((res) => wcgCancelBodySafe(res), () => {});
      }
      return Promise.reject(wcgMakeAbortError(win));
    }
    let fetchPromise;
    try {
      fetchPromise = isFn(fetchThunkOrPromise) ? fetchThunkOrPromise() : fetchThunkOrPromise;
    } catch (err) {
      return Promise.reject(err);
    }
    if (!fetchPromise || !isFn(fetchPromise.then)) return fetchPromise;

    let settled = false;
    let entry = null;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (entry) {
          aborters.delete(entry);
          if (externalAborters) externalAborters.delete(entry);
          entry = null;
        }
      };
      entry = {
        startVid: ownerVid,
        abort: () => {
          aborted = true;
          if (settled) return;
          settled = true;
          cleanup();
          reject(wcgMakeAbortError(win));
        },
      };
      aborters.add(entry);
      if (externalAborters) externalAborters.add(entry);
      fetchPromise.then(
        (res) => {
          if (settled) {
            wcgCancelBodySafe(res);
            return;
          }
          cleanup();
          if (isStale()) {
            settled = true;
            wcgCancelBodySafe(res);
            reject(wcgMakeAbortError(win));
            return;
          }
          settled = true;
          resolve(wcgWrapContinuationResponse(res, win, ownerVid, isStale, { ...opts, commentGuard: api, getExpectedVid }));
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

  function guardColdNextFetch(input, init, baseFetch, thisArg, args) {
    const rawMethod = (init && init.method) || (!isStr(input) && input && input.method) || 'GET';
    if (rawMethod !== 'POST' && rawMethod.toUpperCase() !== 'POST') {
      return args ? baseFetch.apply(thisArg, args) : (init === undefined ? baseFetch.call(thisArg, input) : baseFetch.call(thisArg, input, init));
    }
    const syncCurVid = extractCurrentVideoId(win?.location?.href);
    const callBase = () =>
      args ? baseFetch.apply(thisArg, args) : (init === undefined ? baseFetch.call(thisArg, input) : baseFetch.call(thisArg, input, init));
    if (init && isStr(init.body)) {
      if (init.body.includes('"continuation"')) {
        const tok = wcgExtractJsonContinuationToken(init.body);
        const { ownerVid } = resolveOwnerVid(tok, syncCurVid);
        if (ownerVid) return guardContinuationFetch(callBase, ownerVid, { isExplicitContinuation: true });
      }
      return callBase();
    }
    clearNavPendingIfExpired();
    if (syncCurVid && !state.navPending) {
      return guardContinuationFetch(callBase, syncCurVid, { isExplicitContinuation: false });
    }
    if (state.navPending && input && !isStr(input) && input.body !== null && isFn(input.clone)) {
      let cloned = null;
      try {
        cloned = input.clone();
      } catch {
        cloned = null;
      }
      if (cloned && isFn(cloned.text)) {
        const reqSignal = input.signal || init?.signal || null;
        const setT = win?.setTimeout || setTimeout;
        const clearT = win?.clearTimeout || clearTimeout;
        return new Promise((resolve) => {
          let settled = false;
          let timerId = null;
          let detach = () => {};
          const cleanup = () => {
            if (timerId !== null && isFn(clearT)) {
              try { clearT(timerId); } catch {}
            }
            timerId = null;
            try { detach(); } catch {}
            detach = () => {};
          };
          const resolveSafe = (producer) => {
            let out;
            try {
              out = producer();
            } catch (err) {
              resolve(Promise.reject(err));
              return;
            }
            resolve(out);
          };
          const finish = (producer) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolveSafe(producer);
          };
          const failToBase = () => {
            if (settled) return;
            settled = true;
            cleanup();
            wcgCancelBodySafe(cloned);
            resolveSafe(callBase);
          };
          if (reqSignal?.aborted) {
            failToBase();
            return;
          }
          if (reqSignal && isFn(reqSignal.addEventListener)) {
            const onAbort = () => failToBase();
            try {
              reqSignal.addEventListener('abort', onAbort, { once: true });
              detach = () => {
                try { reqSignal.removeEventListener?.('abort', onAbort); } catch {}
              };
            } catch {}
          }
          if (isFn(setT)) {
            timerId = setT(() => failToBase(), 450);
          }
          let textPromise;
          try {
            textPromise = cloned.text();
          } catch {
            failToBase();
            return;
          }
          Promise.resolve(textPromise).then(
            (txt) => {
              if (settled) return;
              finish(() => {
                if (isStr(txt) && txt.includes('"continuation"')) {
                  const tok = wcgExtractJsonContinuationToken(txt);
                  const { ownerVid } = resolveOwnerVid(tok, syncCurVid);
                  if (ownerVid) return guardContinuationFetch(callBase, ownerVid, { isExplicitContinuation: true });
                }
                return callBase();
              });
            },
            () => failToBase()
          );
        });
      }
    }
    return callBase();
  }

  if (win && isFn(win.addEventListener)) {
    unsubs.push(onSharedEvent(win, 'yt-navigate-start', (ev) => {
      const origin = win.location?.origin || WCG_DEFAULT_ORIGIN;
      const curVid = extractCurrentVideoId(win.location?.href);
      const detail = ev?.detail;
      const ep = detail?.endpoint;
      const rawDestUrl =
        (isStr(detail?.url) && detail.url) ||
        (isStr(ep?.commandMetadata?.webCommandMetadata?.url) ? ep.commandMetadata.webCommandMetadata.url : '');
      const destVid =
        (isStr(ep?.watchEndpoint?.videoId) && ep.watchEndpoint.videoId) ||
        (isStr(ep?.reelWatchEndpoint?.videoId) && ep.reelWatchEndpoint.videoId) ||
        extractCurrentVideoId(rawDestUrl, origin) ||
        null;
      const isNonWatchDest = Boolean(
        !destVid &&
          ((rawDestUrl && !rawDestUrl.includes('/watch') && !rawDestUrl.includes('/live/') && !rawDestUrl.includes('/shorts/')) ||
            ep?.browseEndpoint ||
            ep?.searchEndpoint)
      );
      state.navPending = true;
      state.navPendingAt = Date.now();
      state.navDestVid = destVid;
      state.navDestIsNonWatch = isNonWatchDest;
      if (!curVid || !destVid || destVid !== curVid) {
        state.epoch += 1;
        pruneStaleTokens();
        abortInFlight(destVid || null);
      }
      state.lastKnownVid = destVid || (isNonWatchDest ? null : curVid);
    }, { passive: true }));

    const onNavSettled = () => {
      state.navPending = false;
      state.navPendingAt = 0;
      state.navDestVid = null;
      state.navDestIsNonWatch = false;
      const curVid = extractCurrentVideoId(win.location?.href);
      if (curVid !== state.lastKnownVid) {
        state.epoch += 1;
        pruneStaleTokens();
      }
      state.lastKnownVid = curVid;
      abortInFlight(curVid || null);
    };
    unsubs.push(onSharedEvent(win, 'yt-navigate-finish', onNavSettled, { passive: true }));
    unsubs.push(onSharedEvent(win, 'popstate', onNavSettled, { passive: true }));
  }

  function destroy() {
    abortInFlight(null);
    tokenToVid.clear();
    recentTexts.length = 0;
    for (let i = 0; i < unsubs.length; i++) {
      try { unsubs[i]?.(); } catch {}
    }
    unsubs.length = 0;
  }

  const api = {
    registerToken,
    ingestWatchNext,
    ingestAndStampResponse,
    resolveOwnerVid,
    getExpectedVideoId,
    isNavPending: () => {
      clearNavPendingIfExpired();
      return state.navPending;
    },
    getEpoch: () => state.epoch,
    noteRecentTextOwner,
    hasRecentText,
    consumeRecentTextOwner,
    abortInFlight,
    guardContinuationFetch,
    guardColdNextFetch,
    destroy,
  };
  return api;
}
