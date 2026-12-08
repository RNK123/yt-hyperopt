import {
  extractCurrentVideoId,
  extractQueryParamFast,
  getRequestUrl,
  hookWindowObjectProp,
  onSharedEvent,
  parseTimeParamSeconds,
  setBounded,
} from './dom-helpers.js';
import {
  SHIELD_MAX_TRACKED_VIDEOS,
  SHIELD_PRESERVE_STATUSES,
  SHIELD_UBO_UA_TAG_RE,
  extractVideoIdFromPayload,
} from './player-shield/constants.js';
import {
  SHIELD_MODES,
  cleanPlayerResponseObject,
  isMobileYoutubeHost,
  isPlayerApiUrl,
  isShieldExcludedHref,
  patchPlaybackPayload,
} from './player-shield/payload.js';
import { installShieldIframeGuard } from './player-shield/iframe-guard.js';
import { createShieldDomRecovery } from './player-shield/dom-recovery.js';
import { createShieldSabrProbe } from './player-shield/sabr-probe.js';

export * from './player-shield/payload.js';

export function installPlayerShield(ctx) {
  const { win, doc, config, stats } = ctx;
  const videoModes = new Map(); // videoId -> { idx, retries, lastReloadTs, patchedOnce, exhausted }
  const patchedObjects = new WeakSet();

  let premiumDetected = false;
  let premiumChecked = false;
  let visibilityOverridden = false;
  let origVisibilityDesc = null;
  const recentPatchedJsons = [];
  let recentPatchedJsonPos = 0;
  let recentPatchedU8_0 = null;
  let recentPatchedU8_1 = null;
  const handledInitialPlayerResps = new WeakSet();

  function rememberPatchedJson(str) {
    if (typeof str !== 'string') return str;
    if (!recentPatchedJsons.includes(str)) {
      recentPatchedJsons[recentPatchedJsonPos] = str;
      recentPatchedJsonPos = (recentPatchedJsonPos + 1) % 6;
    }
    return str;
  }

  function rememberPatchedU8(u8) {
    if (!u8) return u8;
    if (u8 !== recentPatchedU8_0) {
      recentPatchedU8_1 = recentPatchedU8_0;
      recentPatchedU8_0 = u8;
    }
    return u8;
  }

  try {
    const docProto = win.Document?.prototype;
    if (docProto) {
      origVisibilityDesc = Object.getOwnPropertyDescriptor(docProto, 'visibilityState') || null;
    }
  } catch {
    origVisibilityDesc = null;
  }

  function isPremiumUser() {
    if (premiumDetected) return true;
    if (premiumChecked) return false;
    try {
      const logo = win.ytInitialData?.topbar?.desktopTopbarRenderer?.logo;
      const iconType = logo?.topbarLogoRenderer?.iconImage?.iconType;
      if (iconType === 'YOUTUBE_PREMIUM_LOGO') {
        premiumDetected = true;
        premiumChecked = true;
        return true;
      }
      const masthead = doc?.getElementById?.('masthead');
      const mastheadLogoType = masthead?.getAttribute?.('logo-type');
      if (mastheadLogoType === 'YOUTUBE_PREMIUM_LOGO') {
        premiumDetected = true;
        premiumChecked = true;
        return true;
      }
      if (logo || mastheadLogoType) {
        premiumChecked = true;
      }
    } catch {
      // Ignore
    }
    return false;
  }

  let cachedHref = null;
  let cachedHrefState = {
    excluded: false,
    mobile: false,
    watch: false,
    rco: false,
    videoId: null,
    startSeconds: 0,
  };

  function getHrefState() {
    const href = win.location?.href || '';
    if (href === cachedHref) return cachedHrefState;
    cachedHref = href;
    const excluded = isShieldExcludedHref(href);
    const mobile = isMobileYoutubeHost(href);
    const watch = href.includes('/watch');
    const rco = !mobile && href.includes('rco=1');
    let videoId = null;
    let startSeconds = 0;
    const qIdx = href.indexOf('?');
    if (qIdx !== -1) {
      const hIdx = href.indexOf('#', qIdx);
      const search = hIdx !== -1 ? href.slice(qIdx, hIdx) : href.slice(qIdx);
      const fastV = extractQueryParamFast(search, 'v');
      const fastT = extractQueryParamFast(search, 't');
      if (fastV !== undefined && fastT !== undefined) {
        videoId = fastV;
        if (fastT) {
          const parsed = parseTimeParamSeconds(fastT);
          if (parsed) startSeconds = parsed;
        }
      } else {
        try {
          const u = new URL(href, win.location?.origin || 'https://www.youtube.com');
          videoId = u.searchParams.get('v');
          const rawT = u.searchParams.get('t');
          if (rawT) {
            const parsed = parseTimeParamSeconds(rawT);
            if (parsed) startSeconds = parsed;
          }
        } catch {
          videoId = extractCurrentVideoId(href, win.location?.origin);
        }
      }
    }
    cachedHrefState = { excluded, mobile, watch, rco, videoId, startSeconds };
    return cachedHrefState;
  }

  function isEnabled() {
    return Boolean(config.enabled && config.proactiveAdShield);
  }

  function isActiveForCurrentPage() {
    if (!config.enabled || !config.proactiveAdShield) return false;
    if (getHrefState().excluded) return false;
    if (isPremiumUser()) return false;
    return true;
  }

  function setVisibilityVisible(shouldOverride) {
    if (!doc) return;
    if (shouldOverride && !visibilityOverridden) {
      try {
        Object.defineProperty(doc, 'visibilityState', {
          get: () => 'visible',
          configurable: true,
        });
        visibilityOverridden = true;
      } catch {
        // Ignore if non-configurable
      }
    } else if (!shouldOverride && visibilityOverridden) {
      try {
        if (origVisibilityDesc) {
          Object.defineProperty(doc, 'visibilityState', origVisibilityDesc);
        } else {
          delete doc.visibilityState;
        }
      } catch {
        // Ignore
      }
      visibilityOverridden = false;
    }
  }

  function getOrCreateVideoState(videoId) {
    const key = videoId || '__default__';
    let st = videoModes.get(key);
    if (!st) {
      st = {
        idx: 0,
        lastPatchedIdx: -1,
        retries: 0,
        lastReloadTs: 0,
        patchedOnce: false,
        exhausted: false,
      };
      setBounded(videoModes, key, st, SHIELD_MAX_TRACKED_VIDEOS);
    }
    return st;
  }

  function markVideoExhausted(videoId) {
    if (!videoId) return;
    const st = getOrCreateVideoState(videoId);
    st.idx = SHIELD_MODES.length - 1;
    st.exhausted = true;
  }

  function getModeForVideoKey(key) {
    const st = key ? videoModes.get(key) : null;
    return st ? SHIELD_MODES[Math.min(st.idx, SHIELD_MODES.length - 1)] : SHIELD_MODES[0];
  }

  function getCurrentMode(videoId) {
    if (videoId !== undefined) {
      return getModeForVideoKey(videoId || '__default__');
    }
    if (!isEnabled()) return null;
    const hs = getHrefState();
    if (hs.excluded) return 'excluded';
    if (isPremiumUser()) return 'premium';
    if (hs.mobile) return 'mobile_lact';
    return getModeForVideoKey(getCurrentWatchParams().videoId);
  }

  function isExhausted(videoId) {
    const targetId = videoId || getCurrentWatchParams().videoId;
    if (!targetId) return false;
    const st = videoModes.get(targetId);
    return Boolean(st && st.exhausted);
  }

  function getCurrentWatchParams() {
    const hs = getHrefState();
    let videoId = hs.videoId;
    let startSeconds = hs.startSeconds;
    const player = doc?.getElementById?.('movie_player') || null;
    if (!videoId) {
      try {
        videoId =
          player?.getPlayerResponse?.()?.videoDetails?.videoId ||
          player?.getVideoData?.()?.video_id ||
          null;
      } catch {
        videoId = null;
      }
    }
    if (!startSeconds && player) {
      try {
        const cfgStart =
          player.getPlayerResponse?.()?.playerConfig?.playbackStartConfig?.startSeconds;
        if (typeof cfgStart === 'number' && cfgStart > 0) startSeconds = Math.floor(cfgStart);
      } catch {
        // Ignore
      }
    }
    return { player, videoId, startSeconds };
  }

  let probe = null;
  const sharedEnv = {
    isOn: isEnabled,
    isActive: isActiveForCurrentPage,
    href: getHrefState,
    watch: getCurrentWatchParams,
    vidState: getOrCreateVideoState,
    exhaust: markVideoExhausted,
    setVis: setVisibilityVisible,
    clearStall: () => probe.clearStall(),
    reload: null,
  };
  const recovery = createShieldDomRecovery(ctx, sharedEnv);
  sharedEnv.reload = recovery.reload;
  probe = createShieldSabrProbe(ctx, sharedEnv, videoModes);

  function maybePatchObject(obj, options) {
    if (!obj || typeof obj !== 'object' || patchedObjects.has(obj)) return obj;
    const isSpeculative = Boolean(options?.speculative);
    if (isSpeculative) {
      if (!isEnabled() || isPremiumUser()) return obj;
      const href = win.location?.href || '';
      if (href.includes('/embed/') || href.includes('youtube.com/tv') || href.includes('/live_chat')) {
        return obj;
      }
    } else if (!isActiveForCurrentPage()) {
      return obj;
    }

    const hs = getHrefState();
    const isMobile = hs.mobile;
    const vid = extractVideoIdFromPayload(obj);
    if (
      (vid && ctx.isShortsNavActive?.(vid)) ||
      (!isSpeculative && !vid && ctx.isShortsNavActive?.(null) && !ctx.isWatchNavActive?.())
    ) {
      return obj;
    }

    // Respect current player's login/content-check status for the same video
    if (vid && !isMobile) {
      const curPlayer = doc?.getElementById?.('movie_player');
      try {
        const curPr = curPlayer?.getPlayerResponse?.();
        if (
          curPr?.videoDetails?.videoId === vid &&
          SHIELD_PRESERVE_STATUSES.has(curPr?.playabilityStatus?.status)
        ) {
          markVideoExhausted(vid);
          setVisibilityVisible(false);
          return obj;
        }
      } catch {
        // Ignore
      }
    }

    const mode = isMobile ? 'mobile_lact' : getCurrentMode(vid || '__default__');
    const res = patchPlaybackPayload(obj, mode, { isMobile, racyCheckOk: hs.rco });
    if (!res.modified) return obj;

    patchedObjects.add(res.payload);
    stats.playerShieldPatched += 1;

    if (!isMobile && res.videoId) {
      if (!isSpeculative) {
        const st = getOrCreateVideoState(res.videoId);
        st.patchedOnce = true;
        st.lastPatchedIdx = st.idx;
        probe.stopIfActive();
      }
      if (mode !== 'none') recovery.scrubUa();
    }
    if (!isMobile && !isSpeculative && mode !== 'none') {
      setVisibilityVisible(true);
    }
    return res.payload;
  }

  function extractVideoIdFromParsedResponse(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (typeof obj.videoDetails?.videoId === 'string') return obj.videoDetails.videoId;
    if (typeof obj.playerResponse?.videoDetails?.videoId === 'string') {
      return obj.playerResponse.videoDetails.videoId;
    }
    if (Array.isArray(obj)) {
      const lim = Math.min(obj.length, 8);
      for (let i = 0; i < lim; i++) {
        const id = obj[i]?.playerResponse?.videoDetails?.videoId;
        if (typeof id === 'string' && id) return id;
      }
    }
    return null;
  }

  function handleParsedResponse(obj) {
    if (!obj || typeof obj !== 'object' || !isActiveForCurrentPage()) return obj;
    const isWatchPage = getHrefState().watch || Boolean(ctx.isWatchNavActive?.());
    const vid = extractVideoIdFromParsedResponse(obj) || getCurrentWatchParams().videoId;
    if (vid && ctx.isShortsNavActive?.(vid)) return obj;
    const mode = getCurrentMode(vid || '__default__');

    const res = cleanPlayerResponseObject(obj, mode, isWatchPage);
    const targetVid = res.videoId || vid;
    const curWatchVid = getCurrentWatchParams().videoId;
    const isActiveWatchTarget = !targetVid || !curWatchVid || targetVid === curWatchVid;
    if (res.preserve && targetVid) {
      markVideoExhausted(targetVid);
      if (isActiveWatchTarget) {
        setVisibilityVisible(false);
        recovery.showErr();
      }
    } else if (res.unplayable && targetVid) {
      const st = getOrCreateVideoState(targetVid);
      if (st.idx >= SHIELD_MODES.length - 1) {
        st.exhausted = true;
        if (isActiveWatchTarget) {
          setVisibilityVisible(false);
          recovery.showErr();
        }
      } else if (st.patchedOnce && st.idx === st.lastPatchedIdx) {
        st.idx += 1;
      }
    }
    return obj;
  }

  function patchJsonStringBody(rawBody) {
    if (typeof rawBody !== 'string' || rawBody.length < 20) return rawBody;
    // O(1) direct-equality fast-skip for recently emitted strings from hyperShieldStringify/patchJsonStringBody
    if (recentPatchedJsons.includes(rawBody)) {
      return rawBody;
    }
    if (!rawBody.includes('"playbackContext"') && !rawBody.includes('"playerRequest"')) {
      return rawBody;
    }
    if (!isActiveForCurrentPage()) return rawBody;
    let parsed;
    try {
      parsed = nativeParse(rawBody);
    } catch {
      return rawBody;
    }
    const patched = maybePatchObject(parsed);
    if (patched === parsed) return rawBody;
    try {
      return rememberPatchedJson(nativeStringify(patched));
    } catch {
      return rawBody;
    }
  }

  // 1. Thin direct wrappers: JSON.stringify, JSON.parse, TextEncoder.encode, Request, about:blank iframe
  const jsonObj = win.JSON || globalThis.JSON;
  const nativeStringify = jsonObj.stringify;
  const nativeParse = jsonObj.parse;

  const TextEncoderCtor = win.TextEncoder || globalThis.TextEncoder;
  const TextDecoderCtor = win.TextDecoder || globalThis.TextDecoder;
  const winTeProto = win.TextEncoder?.prototype || null;
  const nativeTextEncode =
    typeof TextEncoderCtor?.prototype?.encode === 'function'
      ? TextEncoderCtor.prototype.encode
      : null;
  const nativeWinTextEncode =
    typeof winTeProto?.encode === 'function' ? winTeProto.encode : null;
  let sharedEncoder = null;
  let sharedDecoder = null;

  function encodeUtf8Native(str) {
    if (!nativeTextEncode || typeof TextEncoderCtor !== 'function') return null;
    if (!sharedEncoder) sharedEncoder = new TextEncoderCtor();
    return nativeTextEncode.call(sharedEncoder, str);
  }

  function decodeUtf8Native(bytes) {
    if (typeof TextDecoderCtor !== 'function') return null;
    if (!sharedDecoder) sharedDecoder = new TextDecoderCtor();
    return sharedDecoder.decode(bytes);
  }

  function patchRequestBody(body) {
    if (typeof body === 'string') {
      return patchJsonStringBody(body);
    }
    if (body && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) {
      if (body === recentPatchedU8_0 || body === recentPatchedU8_1) {
        return body;
      }
      const u8 =
        body instanceof Uint8Array
          ? body
          : body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      if (
        (recentPatchedU8_0 &&
          u8.buffer === recentPatchedU8_0.buffer &&
          u8.byteOffset === recentPatchedU8_0.byteOffset &&
          u8.byteLength === recentPatchedU8_0.byteLength) ||
        (recentPatchedU8_1 &&
          u8.buffer === recentPatchedU8_1.buffer &&
          u8.byteOffset === recentPatchedU8_1.byteOffset &&
          u8.byteLength === recentPatchedU8_1.byteLength)
      ) {
        return body;
      }
      if (u8.byteLength < 20 || (u8[0] === 0x1f && u8[1] === 0x8b)) {
        return body;
      }
      const text = decodeUtf8Native(u8);
      if (!text) return body;
      const next = patchJsonStringBody(text);
      if (next === text) return body;
      const encoded = encodeUtf8Native(next);
      return encoded ? rememberPatchedU8(encoded) : body;
    }
    return body;
  }

  try {
    const strDesc = Object.getOwnPropertyDescriptor(jsonObj, 'stringify');
    if (!strDesc || strDesc.writable) {
      jsonObj.stringify = function hyperShieldStringify(value, replacer, space) {
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value) &&
          config.enabled &&
          config.proactiveAdShield &&
          value.context !== undefined &&
          (value.playbackContext !== undefined || value.playerRequest !== undefined) &&
          value.context?.client !== undefined &&
          !patchedObjects.has(value)
        ) {
          const patched = maybePatchObject(value);
          if (patched !== value) {
            return rememberPatchedJson(nativeStringify(patched, replacer, space));
          }
        }
        return nativeStringify(value, replacer, space);
      };
    }
  } catch {
    // Non-writable JSON.stringify: fallback hooks in TextEncoder/Request/fetch/XHR still apply
  }

  const trimmedWatchNextObjs = new WeakSet();
  const trimmedFeedObjs = new WeakSet();

  function maybeTrimFeedInPlace(res) {
    if (!res || typeof res !== 'object' || trimmedFeedObjs.has(res)) return;
    if (
      res.contents?.twoColumnBrowseResultsRenderer !== undefined ||
      res.contents?.twoColumnSearchResultsRenderer !== undefined ||
      res.onResponseReceivedActions !== undefined
    ) {
      trimmedFeedObjs.add(res);
      ctx.onFeedParsed(res);
    }
  }

  function maybeTrimWatchNextInPlace(res) {
    if (!config.enabled || !config.trimWatchPayload || !ctx.onWatchNextParsed) return;
    if (res.contents?.twoColumnWatchNextResults) {
      if (!trimmedWatchNextObjs.has(res)) {
        trimmedWatchNextObjs.add(res);
        ctx.onWatchNextParsed(res);
      }
      return;
    }
    if (res.watchNextResponse?.contents?.twoColumnWatchNextResults) {
      if (!trimmedWatchNextObjs.has(res.watchNextResponse)) {
        trimmedWatchNextObjs.add(res.watchNextResponse);
        ctx.onWatchNextParsed(res.watchNextResponse);
      }
      return;
    }
    if (Array.isArray(res) && res.length > 0) {
      const lim = res.length < 8 ? res.length : 8;
      for (let i = 0; i < lim; i++) {
        const wn = res[i]?.watchNextResponse;
        if (wn && wn.contents?.twoColumnWatchNextResults && !trimmedWatchNextObjs.has(wn)) {
          trimmedWatchNextObjs.add(wn);
          ctx.onWatchNextParsed(wn);
        }
      }
    }
  }

  try {
    const parseDesc = Object.getOwnPropertyDescriptor(jsonObj, 'parse');
    if (!parseDesc || parseDesc.writable) {
      ctx.hasJsonParseHook = true;
      jsonObj.parse = function hyperShieldParse(text, reviver) {
        const res = nativeParse(text, reviver);
        if (
          res !== null &&
          typeof res === 'object' &&
          (typeof text !== 'string' || text.length >= 20) &&
          config.enabled
        ) {
          if (config.proactiveAdShield) {
            let hasPlayer = res.playabilityStatus !== undefined || res.playerResponse !== undefined;
            if (!hasPlayer && Array.isArray(res) && res.length > 0) {
              const lim = res.length < 8 ? res.length : 8;
              for (let i = 0; i < lim; i++) {
                const item = res[i];
                if (item && typeof item === 'object' && item.playerResponse !== undefined) {
                  hasPlayer = true;
                  break;
                }
              }
            }
            if (hasPlayer) {
              handleParsedResponse(res);
            }
          }
          if (config.trimWatchPayload) {
            if (
              ctx.onWatchNextParsed &&
              (res.watchNextResponse !== undefined ||
                res.contents?.twoColumnWatchNextResults !== undefined ||
                (Array.isArray(res) &&
                  res.length > 0 &&
                  (res[0]?.watchNextResponse !== undefined || res[1]?.watchNextResponse !== undefined)))
            ) {
              maybeTrimWatchNextInPlace(res);
            } else if (ctx.onFeedParsed) {
              maybeTrimFeedInPlace(res);
            }
          }
        }
        return res;
      };
    }
  } catch {
    // Non-writable JSON.parse: per-response .json() hook still applies
  }

  // 1b. Thin direct TextEncoder.prototype.encode wrapper (catches binary-encoded /player & /get_watch)
  if (winTeProto && nativeWinTextEncode) {
    try {
      const encDesc = Object.getOwnPropertyDescriptor(winTeProto, 'encode');
      if (!encDesc || encDesc.writable) {
        winTeProto.encode = function hyperShieldTextEncode(input) {
          if (typeof input === 'string') {
            if (
              config.enabled &&
              config.proactiveAdShield &&
              input.length >= 20 &&
              input.charCodeAt(0) === 123
            ) {
              if (recentPatchedJsons.includes(input)) {
                return rememberPatchedU8(nativeWinTextEncode.call(this, input));
              }
              if (
                (input.includes('"contentPlaybackContext"') || input.includes('"adSignalsInfo"')) &&
                isActiveForCurrentPage()
              ) {
                const next = patchJsonStringBody(input);
                if (next !== input) {
                  return rememberPatchedU8(nativeWinTextEncode.call(this, next));
                }
              }
            }
            return nativeWinTextEncode.call(this, input);
          }
          return nativeWinTextEncode.apply(this, arguments);
        };
      }
    } catch {
      // Ignore non-writable TextEncoder.prototype.encode
    }
  }

  // 1c. Thin direct window.Request subclass (catches new Request('/youtubei/v1/player|get_watch', { body }))
  if (typeof win.Request === 'function') {
    try {
      const reqDesc = Object.getOwnPropertyDescriptor(win, 'Request');
      if (!reqDesc || reqDesc.writable || reqDesc.configurable) {
        const NativeRequest = win.Request;
        win.Request = class HyperShieldRequest extends NativeRequest {
          constructor(input, init) {
            if (arguments.length <= 1) {
              super(input);
              return;
            }
            if (init && init.body != null && isActiveForCurrentPage()) {
              const urlStr = getRequestUrl(input);
              if (isPlayerApiUrl(urlStr)) {
                const nextBody = patchRequestBody(init.body);
                if (nextBody !== init.body) {
                  super(input, { ...init, body: nextBody });
                  return;
                }
              }
            }
            super(input, init);
          }
        };
      }
    } catch {
      // Ignore non-writable Request constructor
    }
  }

  // 1d. Thin direct about:blank iframe bypass guard (O(1) tagName check + DocumentFragment support)
  installShieldIframeGuard(win, config, winTeProto);

  function maybeArmColdSabrProbe(pr) {
    if (!pr || !pr.streamingData?.serverAbrStreamingUrl) return;
    const v = doc?.querySelector?.('#movie_player video');
    if (v && v.readyState >= 2) return;
    probe.armCold();
  }

  // 2. Lifecycle hooks (zero full-document MutationObserver; cold SABR probe arms lazily on playerResponse)
  function hookInitialPlayerResponseForShield() {
    const p = win.location?.pathname || '';
    if (p !== '/watch' && !p.startsWith('/shorts/') && !p.startsWith('/live/')) return;
    if (win.ytInitialPlayerResponse !== undefined) {
      maybeArmColdSabrProbe(win.ytInitialPlayerResponse);
      return;
    }
    hookWindowObjectProp(
      win,
      'ytInitialPlayerResponse',
      (val) => {
        if (val && typeof val === 'object' && !handledInitialPlayerResps.has(val) && isActiveForCurrentPage()) {
          handledInitialPlayerResps.add(val);
          handleParsedResponse(val);
          maybeArmColdSabrProbe(val);
        }
      },
      { onExisting: false }
    );
  }

  hookInitialPlayerResponseForShield();

  function onDomReady() {
    probe.stop();
    const initialPr = win.ytInitialPlayerResponse;
    if (
      isActiveForCurrentPage() &&
      initialPr &&
      typeof initialPr === 'object' &&
      !handledInitialPlayerResps.has(initialPr)
    ) {
      handledInitialPlayerResps.add(initialPr);
      handleParsedResponse(initialPr);
    }
    recovery.scrubUa();
    recovery.attachObs();
    probe.onDomCheck();
    recovery.checkErr();
  }

  if (doc) {
    if (doc.readyState === 'loading') {
      if (typeof ctx.onDomReady === 'function') {
        ctx.onDomReady(onDomReady);
      } else {
        doc.addEventListener?.('DOMContentLoaded', onDomReady, { once: true, passive: true });
      }
    } else if (doc.readyState === 'interactive') {
      onDomReady();
    } else {
      recovery.attachObs();
    }
    const onPlaybackResumed = (ev) => {
      if (ev?.target?.tagName !== 'VIDEO') return;
      probe.clearStall();
      probe.stopIfActive();
      recovery.showErr();
    };
    onSharedEvent(doc, 'playing', onPlaybackResumed, { passive: true, capture: true });
    onSharedEvent(doc, 'canplay', onPlaybackResumed, { passive: true, capture: true });
    onSharedEvent(doc, 'pause', onPlaybackResumed, { passive: true, capture: true });
    onSharedEvent(doc, 'ended', onPlaybackResumed, { passive: true, capture: true });
    onSharedEvent(
      doc,
      'waiting',
      (ev) => {
        if (!isActiveForCurrentPage() || ev?.target?.tagName !== 'VIDEO') return;
        recovery.attachObs();
        const snack = doc.querySelector?.('snackbar-container');
        if (snack) recovery.scanSnack(snack);
        probe.armWait(ev.target);
      },
      { passive: true, capture: true }
    );
  }

  onSharedEvent(
    win,
    'yt-navigate-start',
    () => {
      probe.onNavStart();
      recovery.scrubUa();
      recovery.showErr();
    },
    { passive: true }
  );

  onSharedEvent(
    win,
    'yt-navigate-finish',
    () => {
      probe.onNavFinish();
      if (!isActiveForCurrentPage()) {
        setVisibilityVisible(false);
        return;
      }
      recovery.scrubUa();
      recovery.attachObs();
      recovery.checkErr();
    },
    { passive: true }
  );

  onSharedEvent(
    win,
    'yt-page-data-updated',
    () => {
      if (isActiveForCurrentPage()) recovery.checkErr();
    },
    { passive: true }
  );

  onSharedEvent(win, 'yt-player-updated', probe.onUpdated, { passive: true });

  // 4. Hooks reused directly by net-pipeline.js, telemetry-silencer.js, and watch-turbo.js
  function handleOutboundFetch(input, init, urlStr, endpoint = null) {
    const isPlayerEp = endpoint !== null ? endpoint === 'player' || endpoint === 'get_watch' : isPlayerApiUrl(urlStr);
    if (!isPlayerEp || !isActiveForCurrentPage()) return null;
    if (init && init.body != null) {
      const nextBody = patchRequestBody(init.body);
      if (nextBody !== init.body) {
        return { input, init: { ...init, body: nextBody } };
      }
    }
    return null;
  }

  function handleFetchResponse(urlStr, promise, endpoint = null) {
    if (!promise || typeof promise.then !== 'function') return promise;
    const isPlayerEp = endpoint !== null ? endpoint === 'player' || endpoint === 'get_watch' : isPlayerApiUrl(urlStr);
    if (!isPlayerEp || !isActiveForCurrentPage()) return promise;
    return promise.then((res) => {
      if (!res || typeof res.json !== 'function' || res.__ytHyperOptShielded) return res;
      const origJson = res.json.bind(res);
      try {
        Object.defineProperty(res, '__ytHyperOptShielded', { value: true });
        res.json = function hyperShieldResponseJson() {
          return origJson().then((data) => handleParsedResponse(data));
        };
      } catch {
        // Ignore frozen Response instances
      }
      return res;
    });
  }

  function handleXhrSend(urlStr, body) {
    if (!isPlayerApiUrl(urlStr) || !isActiveForCurrentPage()) return body;
    if (Array.isArray(body) && typeof body[0] === 'string') {
      const next = patchJsonStringBody(body[0]);
      if (next !== body[0]) {
        const clone = body.slice();
        clone[0] = next;
        return clone;
      }
      return body;
    }
    return patchRequestBody(body);
  }

  function updateConfig() {
    if (!isEnabled()) {
      probe.stop();
      probe.cancelCold();
      probe.clearStall();
      setVisibilityVisible(false);
      recovery.detachObs();
    } else {
      recovery.attachObs();
    }
  }

  function markPrefetchClaimed(videoId) {
    if (!videoId || !isActiveForCurrentPage()) return;
    const hs = getHrefState();
    if (hs.mobile) return;
    const st = getOrCreateVideoState(videoId);
    st.patchedOnce = true;
    st.lastPatchedIdx = st.idx;
    probe.stopIfActive();
    const mode = getCurrentMode(videoId);
    if (mode !== 'none') {
      recovery.scrubUa();
      setVisibilityVisible(true);
    }
  }

  return {
    patchPayload: maybePatchObject,
    markPrefetchClaimed,
    handleOutboundFetch,
    handleFetchResponse,
    handleXhrSend,
    getMode: getCurrentMode,
    isExhausted,
    scanSnackbars: recovery.scanSnack,
    checkPlayerErrorState: recovery.checkErr,
    updateConfig,
    stopSabrProbe: probe.stop,
  };
}
