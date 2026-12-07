import {
  extractCurrentVideoId,
  extractQueryParamFast,
  getRequestUrl,
  getUrlHostname,
  hasApiEndpoint,
  hookWindowObjectProp,
  onSharedEvent,
  parseTimeParamSeconds,
  setBounded,
} from './dom-helpers.js';

export const SHIELD_MODES = Object.freeze([
  'param_first',
  'param_second',
  'pyv',
  'client_screen',
  'ad_type',
  'none',
]);

const SHIELD_PARAM_FIRST = 'eAFgAQ';
const SHIELD_PARAM_SECOND = '8AUB';
const SHIELD_SKIP_PARAM_PREFIX = 'YAHI';
const SHIELD_CHANNEL_SCREEN = 'CHANNEL';
const SHIELD_GENUINE_ERROR_LINK = '//support.google.com/youtube/answer/2802245';
const SHIELD_UBO_UA_TAG_RE = /;\s*(?:channel|oaeb|eafg|yaf4)\b/i;
const SHIELD_UBO_UA_TAG_G_RE = /;\s*(?:channel|oaeb|eafg|yaf4)\b/gi;
const SHIELD_MAX_TRACKED_VIDEOS = 32;
const SHIELD_RELOAD_COOLDOWN_MS = 250;
const SHIELD_COLD_PROBE_TIMEOUT_MS = 4000;
const SHIELD_MAX_SABR_CHECKS = 12;
const SHIELD_PLAYER_WAIT_TIMEOUT_MS = 10000;
const SHIELD_PLAYER_POLL_FAST_MS = 16;
const SHIELD_PLAYER_POLL_FAST_WINDOW_MS = 500;
const SHIELD_PLAYER_POLL_MS = 50;
const SHIELD_STALL_UNPATCHED_MS = 2000;
const SHIELD_STALL_PATCHED_MS = 1500;
const SHIELD_SEEK_STALL_MS = 2000;
const SHIELD_POST_PATCH_SEEK_STALL_MS = 4000;

const SHIELD_AD_KEYS = ['adPlacements', 'adSlots', 'playerAds'];

const SHIELD_PRESERVE_STATUSES = new Set([
  'LOGIN_REQUIRED',
  'CONTENT_CHECK_REQUIRED',
  'LIVE_STREAM_OFFLINE',
]);

const SHIELD_INTERRUPTION_RE =
  /^(?:votre lecteur se bloque|des interruptions|experiencing interruptions|experiencing playback issues|having trouble playing|возникли неполадки|film nie odtwarza si[eę] p[łl]ynnie|wiedergabe unterbrochen|st[öo]rungen bei der wiedergabe|¿tienes interrupciones|interrupciones en la reproducci[oó]n|kesintiler mi ya[sş][ıi]yorsun|interruzioni nella riproduzione|está sofrendo interrupções|재생이 중단)/i;

const SHIELD_DEFAULT_RATES = Object.freeze([
  Object.freeze({ label: '1.0', value: 100, isPremiumUpsell: false, priority: 5 }),
  Object.freeze({ label: '1.25', value: 125, isPremiumUpsell: false, priority: 2 }),
  Object.freeze({ label: '1.5', value: 150, isPremiumUpsell: false, priority: 3 }),
  Object.freeze({ label: '1.75', value: 175, isPremiumUpsell: false, priority: 0 }),
  Object.freeze({ label: '2.0', value: 200, isPremiumUpsell: false, priority: 4 }),
]);

export function isShieldExcludedHref(href) {
  if (!href || typeof href !== 'string') return false;
  return (
    href.includes('/shorts/') ||
    href.includes('/embed/') ||
    href.includes('youtube.com/tv') ||
    href.includes('/live_chat')
  );
}

export function isMobileYoutubeHost(href) {
  return getUrlHostname(href) === 'm.youtube.com';
}

export function isPlayerApiUrl(urlStr) {
  return hasApiEndpoint(urlStr, 'player') || hasApiEndpoint(urlStr, 'get_watch');
}

export function isInterruptionSnackbarText(text) {
  if (!text || typeof text !== 'string') return false;
  return SHIELD_INTERRUPTION_RE.test(text.trim());
}

const hasOwn =
  typeof Object.hasOwn === 'function'
    ? Object.hasOwn
    : (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function readBackoffResult(obj) {
  let hasKey = false;
  try {
    hasKey = hasOwn(obj, 'backoffTimeMs');
  } catch {
    return null;
  }
  if (!hasKey) return null;
  let val;
  try {
    val = obj.backoffTimeMs;
  } catch {
    return { found: true, hasBackoff: false };
  }
  const active =
    val !== undefined &&
    val !== null &&
    val !== false &&
    (typeof val === 'number' ? val > 0 : Number(val) !== 0);
  return { found: true, hasBackoff: active };
}

export function hasSabrBackoff(root, maxDepth = 4, maxNodes = 40) {
  if (!root || typeof root !== 'object') {
    return { found: false, hasBackoff: false };
  }
  const direct = readBackoffResult(root);
  if (direct) return direct;

  let rootSnap = null;
  try {
    const s = root.snapshot;
    if (s && typeof s === 'object') {
      rootSnap = s;
      const snapDirect = readBackoffResult(s);
      if (snapDirect) return snapDirect;
    }
  } catch {
    // Ignore throwing snapshot getter
  }

  const stack = [{ obj: root, depth: 0 }];
  const seen = new WeakSet();
  let visited = 0;

  while (stack.length > 0 && visited < maxNodes) {
    const { obj, depth } = stack.pop();
    if (!obj || typeof obj !== 'object' || depth > maxDepth || seen.has(obj)) continue;
    seen.add(obj);
    visited += 1;

    if (obj !== root && obj !== rootSnap) {
      const hit = readBackoffResult(obj);
      if (hit) return hit;
    }

    if (depth === maxDepth) continue;
    let keys;
    try {
      keys = Object.keys(obj);
    } catch {
      continue;
    }
    for (let i = 0; i < keys.length; i++) {
      let child;
      try {
        child = obj[keys[i]];
      } catch {
        continue;
      }
      if (child && typeof child === 'object' && !seen.has(child) && stack.length < maxNodes) {
        stack.push({ obj: child, depth: depth + 1 });
      }
    }
  }

  return { found: false, hasBackoff: false };
}

function stripUboUaTag(ua) {
  if (typeof ua !== 'string' || !SHIELD_UBO_UA_TAG_RE.test(ua)) return ua;
  return ua.replace(SHIELD_UBO_UA_TAG_G_RE, '');
}

function cloneClientStrippingInstallData(client, overrideClientScreen, hasInstallData, hasUboUaTag) {
  const needsScreen = Boolean(overrideClientScreen && client.clientScreen !== overrideClientScreen);
  if (!hasInstallData && !needsScreen && !hasUboUaTag) return client;

  const nextClient = { ...client };
  if (hasInstallData) {
    const nextCfgInfo = { ...client.configInfo };
    delete nextCfgInfo.appInstallData;
    nextClient.configInfo = nextCfgInfo;
  }
  if (needsScreen) {
    nextClient.clientScreen = overrideClientScreen;
  }
  if (hasUboUaTag) {
    nextClient.userAgent = stripUboUaTag(client.userAgent);
  }
  return nextClient;
}

function isOwnAdPlaybackContext(adCtx) {
  if (!adCtx || typeof adCtx !== 'object') return false;
  const keys = Object.keys(adCtx);
  if (keys.length === 0) return true;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === 'pyv' && adCtx.pyv === true) continue;
    if (k === 'adType' && adCtx.adType === 'AD_TYPE_INSTREAM') continue;
    return false;
  }
  return true;
}

function errorRunsContainUrl(runs, needle) {
  if (!Array.isArray(runs)) return false;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const url =
      r?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
      r?.navigationEndpoint?.urlEndpoint?.url ||
      r?.onTap?.innertubeCommand?.urlEndpoint?.url ||
      r?.onTap?.innertubeCommand?.commandMetadata?.webCommandMetadata?.url;
    if (typeof url === 'string' && url.includes(needle)) return true;
  }
  return false;
}

function extractVideoIdFromPayload(payload) {
  const direct = payload?.videoId;
  if (typeof direct === 'string' && direct) return direct;
  const nested = payload?.playerRequest?.videoId;
  if (typeof nested === 'string' && nested) return nested;
  return null;
}

function isOwnShieldParam(val) {
  return val === SHIELD_PARAM_FIRST || val === SHIELD_PARAM_SECOND;
}

function makeNoChange(payload, videoId, usedMode) {
  return { payload, modified: false, videoId, usedMode };
}

function applyLact(pb, nowStr) {
  const cpc = pb.contentPlaybackContext;
  return {
    ...pb,
    contentPlaybackContext:
      cpc && typeof cpc === 'object'
        ? { ...cpc, lactMilliseconds: nowStr }
        : { lactMilliseconds: nowStr },
  };
}

function hasOnlyAdField(pb, key, val) {
  return pb.adPlaybackContext?.[key] === val && Object.keys(pb.adPlaybackContext).length === 1;
}

function applyShieldParams(target, setParams) {
  if (setParams !== null) {
    target.params = setParams;
  } else if (isOwnShieldParam(target.params)) {
    delete target.params;
  }
}

function updatePlaybackContext(pb, nowStr, setParams, setAdPlayback) {
  const out = applyLact(pb, nowStr);
  applyShieldParams(out, setParams);
  if (setAdPlayback !== null) {
    out.adPlaybackContext = { ...setAdPlayback };
  } else if (out.adPlaybackContext && isOwnAdPlaybackContext(out.adPlaybackContext)) {
    delete out.adPlaybackContext;
  }
  return out;
}

export function patchPlaybackPayload(payload, mode = 'param_first', options = {}) {
  if (!payload || typeof payload !== 'object') return makeNoChange(payload, null, mode);
  const client = payload.context?.client;
  if (!client || typeof client !== 'object') return makeNoChange(payload, null, mode);
  if (
    payload.createCommentParams !== undefined ||
    payload.settingItemIds !== undefined ||
    payload.captionsRequested !== undefined
  ) {
    return makeNoChange(payload, null, mode);
  }

  const graftUrl = client.mainAppWebInfo?.graftUrl;
  if (typeof graftUrl === 'string' && graftUrl.includes('/shorts/')) {
    return makeNoChange(payload, null, mode);
  }

  const hasTopPb = Boolean(payload.playbackContext && typeof payload.playbackContext === 'object');
  const hasPrPb = Boolean(
    payload.playerRequest &&
      typeof payload.playerRequest === 'object' &&
      payload.playerRequest.playbackContext &&
      typeof payload.playerRequest.playbackContext === 'object'
  );
  if (!hasTopPb && !hasPrPb) return makeNoChange(payload, null, mode);

  const videoId = extractVideoIdFromPayload(payload);
  const nowStr = String(typeof options.now === 'number' ? options.now : Date.now());
  const sourcePb = hasTopPb ? payload.playbackContext : payload.playerRequest.playbackContext;
  if ('vis' in sourcePb || 'lactMilliseconds' in sourcePb) {
    return makeNoChange(payload, videoId, mode);
  }
  if (sourcePb.adPlaybackContext !== undefined) {
    if (mode === 'param_first' || !isOwnAdPlaybackContext(sourcePb.adPlaybackContext)) {
      return makeNoChange(payload, videoId, mode);
    }
  }

  if (options.isMobile) {
    const next = { ...payload };
    if (hasTopPb) next.playbackContext = applyLact(payload.playbackContext, nowStr);
    if (hasPrPb) {
      next.playerRequest = {
        ...payload.playerRequest,
        playbackContext: applyLact(payload.playerRequest.playbackContext, nowStr),
      };
    }
    return { payload: next, modified: true, videoId, usedMode: 'mobile_lact' };
  }

  if (mode === 'none') return makeNoChange(payload, videoId, 'none');

  const existingParams = payload.params ?? payload.playerRequest?.params ?? sourcePb.params;
  const hasSkipPrefix =
    typeof existingParams === 'string' && existingParams.startsWith(SHIELD_SKIP_PARAM_PREFIX);
  const clientScreen = client.clientScreen;
  const clientName = client.clientName;
  const hasPlaylist = Boolean(payload.playlistId || payload.playerRequest?.playlistId);
  const hasUboUaTag = typeof client.userAgent === 'string' && SHIELD_UBO_UA_TAG_RE.test(client.userAgent);
  const forceRacy = Boolean(options.racyCheckOk);
  const hasLact = Boolean(sourcePb.contentPlaybackContext?.lactMilliseconds);
  const hasInstallData = Boolean(client.configInfo && 'appInstallData' in client.configInfo);
  const racyOk =
    !forceRacy || (payload.racyCheckOk === true && (!hasPrPb || payload.playerRequest.racyCheckOk === true));
  const baseClean = hasLact && !hasInstallData && !hasUboUaTag && racyOk;
  const hasNoOwnParams =
    !isOwnShieldParam(payload.params) &&
    (!hasPrPb || !isOwnShieldParam(payload.playerRequest.params)) &&
    !isOwnShieldParam(sourcePb.params);
  const prPb = hasPrPb ? payload.playerRequest.playbackContext : null;

  let setParams = null;
  let setAdPlayback = null;
  let overrideScreen = null;

  if (mode === 'param_first') {
    if (clientScreen === SHIELD_CHANNEL_SCREEN || hasSkipPrefix) return makeNoChange(payload, videoId, mode);
    // Idempotent if already patched (e.g. AdGuard or pre-patched prefetch)
    if (
      payload.params === SHIELD_PARAM_FIRST &&
      (!hasPrPb || payload.playerRequest.params === SHIELD_PARAM_FIRST) &&
      baseClean
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setParams = SHIELD_PARAM_FIRST;
  } else if (mode === 'param_second') {
    if (clientScreen === SHIELD_CHANNEL_SCREEN || hasSkipPrefix) return makeNoChange(payload, videoId, mode);
    if (
      payload.params === SHIELD_PARAM_SECOND &&
      (!hasPrPb || payload.playerRequest.params === SHIELD_PARAM_SECOND) &&
      (hasPlaylist || clientName !== 'WEB') &&
      baseClean
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setParams = SHIELD_PARAM_SECOND;
    if (!hasPlaylist && clientName === 'WEB') {
      overrideScreen = SHIELD_CHANNEL_SCREEN;
    }
  } else if (mode === 'pyv') {
    if (clientScreen === SHIELD_CHANNEL_SCREEN) return makeNoChange(payload, videoId, mode);
    if (
      hasOnlyAdField(sourcePb, 'pyv', true) &&
      (!prPb || hasOnlyAdField(prPb, 'pyv', true)) &&
      baseClean &&
      hasNoOwnParams
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setAdPlayback = { pyv: true };
  } else if (mode === 'client_screen') {
    if (clientName !== 'WEB') return makeNoChange(payload, videoId, mode);
    const hasOwnAdCtx =
      (sourcePb.adPlaybackContext && isOwnAdPlaybackContext(sourcePb.adPlaybackContext)) ||
      (prPb?.adPlaybackContext && isOwnAdPlaybackContext(prPb.adPlaybackContext));
    if (clientScreen === SHIELD_CHANNEL_SCREEN && !hasOwnAdCtx && baseClean && hasNoOwnParams) {
      return makeNoChange(payload, videoId, mode);
    }
    overrideScreen = SHIELD_CHANNEL_SCREEN;
  } else if (mode === 'ad_type') {
    if (
      hasOnlyAdField(sourcePb, 'adType', 'AD_TYPE_INSTREAM') &&
      (!prPb || hasOnlyAdField(prPb, 'adType', 'AD_TYPE_INSTREAM')) &&
      baseClean &&
      hasNoOwnParams
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setAdPlayback = { adType: 'AD_TYPE_INSTREAM' };
  } else {
    return makeNoChange(payload, videoId, mode);
  }

  const nextClient = cloneClientStrippingInstallData(
    client,
    overrideScreen,
    hasInstallData && hasOwn(client.configInfo, 'appInstallData'),
    hasUboUaTag
  );
  const next = {
    ...payload,
    context: nextClient === client ? payload.context : { ...payload.context, client: nextClient },
  };

  if (forceRacy) {
    next.racyCheckOk = true;
  }
  applyShieldParams(next, setParams);

  if (hasTopPb) {
    next.playbackContext = updatePlaybackContext(payload.playbackContext, nowStr, setParams, setAdPlayback);
  }
  if (hasPrPb) {
    const nextPr = {
      ...payload.playerRequest,
      playbackContext: updatePlaybackContext(payload.playerRequest.playbackContext, nowStr, setParams, setAdPlayback),
    };
    if (forceRacy) nextPr.racyCheckOk = true;
    applyShieldParams(nextPr, setParams);
    next.playerRequest = nextPr;
  }

  return { payload: next, modified: true, videoId, usedMode: mode };
}

function cleanSinglePlayerResponse(pr, mode, isWatchPage) {
  if (!pr || typeof pr !== 'object') {
    return { unplayable: false, preserve: false, cleaned: false, videoId: null };
  }

  const ps = pr.playabilityStatus;
  const videoId = typeof pr.videoDetails?.videoId === 'string' ? pr.videoDetails.videoId : null;

  if (ps && typeof ps === 'object') {
    const status = ps.status;
    if (SHIELD_PRESERVE_STATUSES.has(status)) {
      return { unplayable: false, preserve: true, cleaned: false, videoId };
    }
    const errScreen = ps.errorScreen;
    if (errScreen && typeof errScreen === 'object') {
      if (errScreen.playerCaptchaViewModel) {
        return { unplayable: false, preserve: true, cleaned: false, videoId };
      }
      const errRenderer = errScreen.playerErrorMessageRenderer;
      const runs =
        errRenderer?.subreason?.runs ||
        errScreen.playerInterstitialRenderer?.content?.interstitialViewModel?.description
          ?.commandRuns;
      if (errorRunsContainUrl(runs, SHIELD_GENUINE_ERROR_LINK)) {
        return { unplayable: false, preserve: true, cleaned: false, videoId };
      }
      if (status === 'UNPLAYABLE' || errRenderer) {
        return { unplayable: true, preserve: false, cleaned: false, videoId };
      }
    } else if (status === 'UNPLAYABLE') {
      return { unplayable: true, preserve: false, cleaned: false, videoId };
    }
  }

  let cleaned = false;

  // Strip ad containers O(1) — protects /get_watch prefetches (natives.fetch) and Chromium (no filterResponseData)
  for (let i = 0; i < SHIELD_AD_KEYS.length; i++) {
    const adKey = SHIELD_AD_KEYS[i];
    if (adKey in pr && pr[adKey] !== undefined) {
      try {
        delete pr[adKey];
        cleaned = true;
      } catch {
        // Ignore frozen objects
      }
    }
  }

  // Clean side effects introduced by params="eAFgAQ" (muted inline start + idle prompt)
  const audioCfg = pr.playerConfig?.audioConfig;
  if (
    audioCfg &&
    audioCfg.muteOnStart === true &&
    (isWatchPage || (pr.cards && !ps?.miniplayer))
  ) {
    try {
      delete audioCfg.muteOnStart;
      cleaned = true;
    } catch {
      // Ignore frozen objects
    }
  }

  if (Array.isArray(pr.messages) && pr.messages.length > 0 && mode === 'param_first') {
    let writeIdx = 0;
    let removed = false;
    for (let i = 0; i < pr.messages.length; i++) {
      const msg = pr.messages[i];
      if (msg && typeof msg === 'object' && 'youThereRenderer' in msg) {
        removed = true;
        continue;
      }
      pr.messages[writeIdx++] = msg;
    }
    if (removed) {
      pr.messages.length = writeIdx;
      cleaned = true;
    }
  }

  // Restore playback rate slider if locked to 1.0x (e.g. AD_TYPE_INSTREAM fallback)
  const gvsc = pr.playerConfig?.granularVariableSpeedConfig;
  if (
    gvsc &&
    typeof gvsc === 'object' &&
    (mode === 'ad_type' || (gvsc.minimumPlaybackRate === 100 && gvsc.maximumPlaybackRate === 100))
  ) {
    try {
      if (gvsc.minimumPlaybackRate !== 25 || gvsc.maximumPlaybackRate !== 200) {
        gvsc.minimumPlaybackRate = 25;
        gvsc.maximumPlaybackRate = 200;
        if (
          !Array.isArray(gvsc.defaultPlaybackRateOptions) ||
          gvsc.defaultPlaybackRateOptions.length <= 1
        ) {
          gvsc.defaultPlaybackRateOptions = SHIELD_DEFAULT_RATES.map((r) => ({ ...r }));
        }
        cleaned = true;
      }
    } catch {
      // Ignore frozen objects
    }
  }

  return { unplayable: false, preserve: false, cleaned, videoId };
}

export function cleanPlayerResponseObject(obj, mode = 'param_first', isWatchPage = false) {
  if (!obj || typeof obj !== 'object') {
    return { unplayable: false, preserve: false, cleaned: false, videoId: null };
  }

  if (Array.isArray(obj)) {
    let agg = { unplayable: false, preserve: false, cleaned: false, videoId: null };
    for (let i = 0; i < obj.length; i++) {
      const item = obj[i];
      const pr = item && typeof item === 'object' && item.playerResponse ? item.playerResponse : null;
      if (!pr) continue;
      const r = cleanSinglePlayerResponse(pr, mode, isWatchPage);
      if (r.cleaned) agg.cleaned = true;
      if (r.preserve) agg.preserve = true;
      if (r.unplayable) agg.unplayable = true;
      if (r.videoId && !agg.videoId) agg.videoId = r.videoId;
    }
    return agg;
  }

  if (obj.playerResponse && typeof obj.playerResponse === 'object') {
    return cleanSinglePlayerResponse(obj.playerResponse, mode, isWatchPage);
  }
  if (obj.playabilityStatus !== undefined || obj.playerConfig !== undefined) {
    return cleanSinglePlayerResponse(obj, mode, isWatchPage);
  }
  return { unplayable: false, preserve: false, cleaned: false, videoId: null };
}

export function installPlayerShield(ctx) {
  const { win, doc, config, stats, natives } = ctx;
  const videoModes = new Map(); // videoId -> { idx, retries, lastReloadTs, patchedOnce, exhausted }
  const patchedObjects = new WeakSet();

  let premiumDetected = false;
  let premiumChecked = false;
  let visibilityOverridden = false;
  let origVisibilityDesc = null;
  let snackbarObserver = null;
  let observedSnackbarHost = null;
  let popupObserver = null;
  let observedPopupHost = null;
  let flexyObserver = null;
  let observedFlexy = null;
  let sabrProbeActive = false;
  let sabrBackoffDetected = false;
  let coldLoadActive = false;
  let coldReloadScheduled = false;
  let coldReloadDone = false;
  let coldPollTimer = null;
  let stallTimer = null;
  let restoreFnCall = null;
  let pendingColdTimer = null;
  let recentPatchedJson0 = null;
  let recentPatchedJson1 = null;
  let recentPatchedU8_0 = null;
  let recentPatchedU8_1 = null;
  const handledInitialPlayerResps = new WeakSet();

  function rememberPatchedJson(str) {
    if (typeof str !== 'string') return str;
    if (str !== recentPatchedJson0) {
      recentPatchedJson1 = recentPatchedJson0;
      recentPatchedJson0 = str;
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

  function isPreservedPlayerResponse(pr) {
    const ps = pr?.playabilityStatus;
    return Boolean(
      ps && (SHIELD_PRESERVE_STATUSES.has(ps.status) || ps.errorScreen?.playerCaptchaViewModel)
    );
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

  function maybeRestorePlaylist(player) {
    const href = win.location?.href || '';
    if (!href.includes('&list=') && !href.includes('?list=')) return;
    if (!player || typeof player.getPlaylistId !== 'function') return;
    try {
      if (player.getPlaylistId() !== null) return;
      const mgr = doc?.querySelector?.('yt-playlist-manager');
      const data = mgr?.getPlaylistData?.();
      if (data) {
        mgr.setPlaylistData?.(data);
        mgr.setPlayerPlaybackControlData?.({ playlistPanelRenderer: data });
      }
    } catch {
      // Ignore
    }
  }

  function toggleErrorScreenVisibility(hide) {
    if (!doc) return;
    try {
      const errScreen = doc.querySelector?.(
        'yt-playability-error-supported-renderers#error-screen'
      );
      const miniErr = doc.querySelector?.(
        'yt-playability-error-supported-renderers.ytdMiniplayerPlayerContainerPlayabilityError'
      );
      const flexy = doc.querySelector?.('ytd-watch-flexy[player-unavailable]');
      if (hide) {
        errScreen?.style?.setProperty?.('display', 'none', 'important');
        miniErr?.style?.setProperty?.('display', 'none', 'important');
        flexy?.removeAttribute?.('player-unavailable');
      } else {
        errScreen?.style?.removeProperty?.('display');
        miniErr?.style?.removeProperty?.('display');
      }
    } catch {
      // Ignore
    }
  }

  function scrubStaleUboUaTag() {
    if (!isActiveForCurrentPage()) return;
    try {
      const client =
        win.ytcfg?.data_?.INNERTUBE_CONTEXT?.client ||
        win.ytcfg?.d?.()?.INNERTUBE_CONTEXT?.client;
      if (client && typeof client.userAgent === 'string' && SHIELD_UBO_UA_TAG_RE.test(client.userAgent)) {
        client.userAgent = stripUboUaTag(client.userAgent);
      }
    } catch {
      // Ignore frozen ytcfg
    }
  }

  function clearStallTimer() {
    if (stallTimer !== null) {
      natives.clearTimeout(stallTimer);
      stallTimer = null;
    }
  }

  function cancelColdReload() {
    coldReloadScheduled = false;
    if (coldPollTimer !== null) {
      natives.clearTimeout(coldPollTimer);
      coldPollTimer = null;
    }
  }

  function triggerPlayerReload(videoId, advance, reason) {
    if (!isActiveForCurrentPage()) return false;
    const info = getCurrentWatchParams();
    const targetId = videoId || info.videoId;
    const player = info.player;
    if (!targetId || !player || typeof player.loadVideoById !== 'function') return false;

    const st = getOrCreateVideoState(targetId);
    if (st.exhausted) {
      toggleErrorScreenVisibility(false);
      return false;
    }

    const now = Date.now();
    if (now - st.lastReloadTs < SHIELD_RELOAD_COOLDOWN_MS) return false;

    if (advance) {
      if (st.idx < SHIELD_MODES.length - 1) {
        st.idx += 1;
      } else {
        st.exhausted = true;
        setVisibilityVisible(false);
        toggleErrorScreenVisibility(false);
        return false;
      }
    }

    if (st.retries >= SHIELD_MODES.length) {
      st.exhausted = true;
      setVisibilityVisible(false);
      toggleErrorScreenVisibility(false);
      return false;
    }

    st.retries += 1;
    st.lastReloadTs = now;
    if (SHIELD_MODES[st.idx] === 'none') {
      setVisibilityVisible(false);
    } else {
      scrubStaleUboUaTag();
    }

    if (reason === 'error') {
      toggleErrorScreenVisibility(true);
    }

    clearStallTimer();

    try {
      const t = info.startSeconds || 0;
      const curTime = typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;
      const resumeAt = Number.isFinite(curTime) && curTime > 1 ? Math.floor(curTime) : t;
      player.loadVideoById(targetId, resumeAt);
      stats.playerShieldRecoveries += 1;
      natives.setTimeout(() => maybeRestorePlaylist(player), 400);
      return true;
    } catch {
      return false;
    }
  }

  function checkPlayerErrorState() {
    if (!isActiveForCurrentPage() || !getHrefState().watch) return;
    const player = doc?.getElementById?.('movie_player');
    if (!player) return;

    try {
      const genuineLink = doc?.querySelector?.(
        `yt-playability-error-supported-renderers#error-screen a[href^="${SHIELD_GENUINE_ERROR_LINK}"]`
      );
      if (genuineLink) {
        toggleErrorScreenVisibility(false);
        return;
      }

      const pr = player.getPlayerResponse?.();
      const status = pr?.playabilityStatus?.status;
      if (isPreservedPlayerResponse(pr)) {
        markVideoExhausted(pr?.videoDetails?.videoId || getCurrentWatchParams().videoId);
        setVisibilityVisible(false);
        toggleErrorScreenVisibility(false);
        return;
      }

      const flexyUnavailable = Boolean(doc?.querySelector?.('ytd-watch-flexy[player-unavailable]'));
      const playerErrEl = Boolean(doc?.querySelector?.('#movie_player > .ytp-error'));
      const errCode = player.getVideoData?.()?.errorCode;
      if (status === 'UNPLAYABLE' || ((flexyUnavailable || playerErrEl) && errCode != null)) {
        const vid = pr?.videoDetails?.videoId || getCurrentWatchParams().videoId;
        if (!vid) return;
        const st = getOrCreateVideoState(vid);
        // Only advance if our current mode already sent a patched request and response parser did not advance yet
        triggerPlayerReload(vid, st.patchedOnce && st.idx === st.lastPatchedIdx, 'error');
      }
    } catch {
      // Ignore
    }
  }

  function isPlayerStalledAtStart(player) {
    if (!player) return false;
    try {
      const isBuf = Boolean(player.getPlayerStateObject?.()?.isBuffering);
      const st = player.getStatsForNerds?.();
      return isBuf && st?.buffer_health_seconds === '0.00 s' && st?.resolution === '0x0';
    } catch {
      return false;
    }
  }

  function scanSnackbars(root) {
    if (!root || !isEnabled()) return;
    try {
      const titles =
        typeof root.querySelectorAll === 'function'
          ? root.querySelectorAll(
              '.snackbarViewModelTitle, yt-formatted-string#text.yt-notification-action-renderer'
            )
          : [];
      for (let i = 0; i < titles.length; i++) {
        const titleEl = titles[i];
        const text = titleEl?.textContent || '';
        if (!isInterruptionSnackbarText(text)) continue;

        const container =
          titleEl.closest?.('.ytSnackbarContainerOpened') ||
          titleEl.closest?.('snackbar-view-model') ||
          titleEl.closest?.('#toast') ||
          titleEl;
        if (container && container.style?.display !== 'none') {
          container.style?.setProperty?.('display', 'none', 'important');
          stats.playerShieldToastsHidden += 1;
        }

        // If player is actively stuck at 0.00s / 0x0, recover immediately
        const { player, videoId } = getCurrentWatchParams();
        if (videoId && isPlayerStalledAtStart(player)) {
          const st = getOrCreateVideoState(videoId);
          triggerPlayerReload(videoId, st.patchedOnce && st.idx === st.lastPatchedIdx, 'snackbar');
        }
      }
    } catch {
      // Ignore
    }
  }

  function observeToastContainer(host, prevObs, setObs) {
    prevObs?.disconnect?.();
    const obs = new win.MutationObserver(() => {
      if (!isEnabled()) return;
      scanSnackbars(host);
    });
    obs.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    setObs(obs);
    scanSnackbars(host);
  }

  function attachScopedObservers() {
    if (!doc || typeof win.MutationObserver !== 'function') return;
    if (!isEnabled()) return;

    try {
      const popupHost = doc.querySelector?.('ytd-popup-container') || null;
      if (popupHost && popupHost !== observedPopupHost) {
        observeToastContainer(popupHost, popupObserver, (o) => {
          popupObserver = o;
        });
        observedPopupHost = popupHost;
      }

      const snackHost = doc.querySelector?.('snackbar-container') || null;
      const insidePopup = Boolean(snackHost && popupHost && popupHost.contains?.(snackHost));
      if (snackHost && !insidePopup && snackHost !== observedSnackbarHost) {
        observeToastContainer(snackHost, snackbarObserver, (o) => {
          snackbarObserver = o;
        });
        observedSnackbarHost = snackHost;
      } else if ((!snackHost || insidePopup) && snackbarObserver) {
        snackbarObserver.disconnect?.();
        snackbarObserver = null;
        observedSnackbarHost = null;
      }

      const flexy = doc.querySelector?.('ytd-watch-flexy') || null;
      if (flexy && flexy !== observedFlexy) {
        flexyObserver?.disconnect?.();
        flexyObserver = new win.MutationObserver(() => {
          if (flexy.hasAttribute?.('player-unavailable')) {
            checkPlayerErrorState();
          }
        });
        flexyObserver.observe(flexy, {
          attributes: true,
          attributeFilter: ['player-unavailable'],
        });
        observedFlexy = flexy;
      }
    } catch {
      // Ignore in minimal sandboxes
    }
  }

  function detachScopedObservers() {
    try {
      snackbarObserver?.disconnect?.();
      popupObserver?.disconnect?.();
      flexyObserver?.disconnect?.();
    } catch {
      // Ignore
    }
    snackbarObserver = null;
    observedSnackbarHost = null;
    popupObserver = null;
    observedPopupHost = null;
    flexyObserver = null;
    observedFlexy = null;
  }

  function maybePatchObject(obj, options) {
    if (!obj || typeof obj !== 'object' || patchedObjects.has(obj)) return obj;
    if (!isActiveForCurrentPage()) return obj;

    const hs = getHrefState();
    const isMobile = hs.mobile;
    const isSpeculative = Boolean(options?.speculative);
    const vid = extractVideoIdFromPayload(obj);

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
        if (sabrProbeActive) stopSabrProbe();
      }
      if (mode !== 'none') scrubStaleUboUaTag();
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
    const mode = getCurrentMode(vid || '__default__');

    const res = cleanPlayerResponseObject(obj, mode, isWatchPage);
    const targetVid = res.videoId || vid;
    if (res.preserve && targetVid) {
      markVideoExhausted(targetVid);
      setVisibilityVisible(false);
    } else if (res.unplayable && targetVid) {
      const st = getOrCreateVideoState(targetVid);
      if (st.patchedOnce && st.idx === st.lastPatchedIdx) {
        if (st.idx < SHIELD_MODES.length - 1) {
          st.idx += 1;
        } else {
          st.exhausted = true;
          setVisibilityVisible(false);
        }
      }
    }
    return obj;
  }

  function patchJsonStringBody(rawBody) {
    if (typeof rawBody !== 'string' || rawBody.length < 20) return rawBody;
    // O(1) direct-equality fast-skip for the last 2 strings emitted by hyperShieldStringify/patchJsonStringBody
    if (rawBody === recentPatchedJson0 || rawBody === recentPatchedJson1) {
      return rawBody;
    }
    if (!rawBody.includes('"playbackContext"') && !rawBody.includes('"playerRequest"')) {
      return rawBody;
    }
    // Fast skip when already patched with param_first cleanly
    if (
      rawBody.includes('"eAFgAQ"') &&
      rawBody.includes('"lactMilliseconds"') &&
      !rawBody.includes('"appInstallData"') &&
      !SHIELD_UBO_UA_TAG_RE.test(rawBody)
    ) {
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
          value !== null &&
          typeof value === 'object' &&
          config.enabled &&
          config.proactiveAdShield &&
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

  try {
    const parseDesc = Object.getOwnPropertyDescriptor(jsonObj, 'parse');
    if (!parseDesc || parseDesc.writable) {
      jsonObj.parse = function hyperShieldParse(text, reviver) {
        const res = nativeParse(text, reviver);
        if (
          res !== null &&
          typeof res === 'object' &&
          (typeof text !== 'string' || text.length >= 20) &&
          config.enabled &&
          config.proactiveAdShield
        ) {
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
              if (input === recentPatchedJson0 || input === recentPatchedJson1) {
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
  function patchIframeWindow(node) {
    if (!node || node.tagName !== 'IFRAME') return;
    if (node.src && node.src !== 'about:blank') return;
    try {
      const cw = node.contentWindow;
      if (cw && cw !== win) {
        if (typeof win.fetch === 'function') cw.fetch = win.fetch;
        if (typeof win.XMLHttpRequest === 'function') cw.XMLHttpRequest = win.XMLHttpRequest;
        if (typeof win.Request === 'function') cw.Request = win.Request;
        if (cw.JSON && win.JSON) {
          cw.JSON.stringify = win.JSON.stringify;
          cw.JSON.parse = win.JSON.parse;
        }
        if (typeof win.TextEncoder === 'function') {
          cw.TextEncoder = win.TextEncoder;
        }
        if (cw.TextEncoder?.prototype && winTeProto?.encode) {
          cw.TextEncoder.prototype.encode = winTeProto.encode;
        }
      }
    } catch {
      // Cross-origin or sandboxed iframe
    }
  }

  function collectFragmentIframes(node, out) {
    if (!node || typeof node !== 'object' || node.nodeType !== 11) return out;
    const first = node.firstElementChild;
    if (first !== undefined) {
      if (!first) return out;
      const last = node.lastElementChild;
      if (first === last && !first.firstElementChild) {
        if (first.tagName === 'IFRAME') {
          if (!out) out = [];
          out.push(first);
        }
        return out;
      }
    }
    if (typeof node.querySelectorAll === 'function') {
      const list = node.querySelectorAll('iframe');
      if (list.length > 0) {
        if (!out) out = [];
        for (let i = 0; i < list.length; i++) out.push(list[i]);
      }
      return out;
    }
    const kids = node.childNodes || node.children;
    if (!kids) return out;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (k && k.tagName === 'IFRAME') {
        if (!out) out = [];
        out.push(k);
      }
    }
    return out;
  }

  function finishPotentialIframeInsert(node, nt, target, nativeFn, hasRef, ref) {
    if (nt !== 11 && nt !== 1 && (nt !== undefined || node.tagName !== 'IFRAME')) {
      return hasRef ? nativeFn.call(target, node, ref) : nativeFn.call(target, node);
    }
    if (!config.enabled || !config.proactiveAdShield) {
      return hasRef ? nativeFn.call(target, node, ref) : nativeFn.call(target, node);
    }
    const pending = nt === 11 ? collectFragmentIframes(node, null) : null;
    const res = hasRef ? nativeFn.call(target, node, ref) : nativeFn.call(target, node);
    if (nt === 11) {
      if (pending) {
        for (let i = 0; i < pending.length; i++) patchIframeWindow(pending[i]);
      }
    } else {
      patchIframeWindow(node);
    }
    return res;
  }

  function wrapSingleNodeInsert(proto, methodName) {
    if (!proto || typeof proto[methodName] !== 'function') return;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, methodName);
      if (desc && !desc.writable) return;
      const nativeFn = proto[methodName];
      const isInsertBefore = methodName === 'insertBefore';
      proto[methodName] = isInsertBefore
        ? function hyperShieldInsertBefore(node, ref) {
            if (!node) return nativeFn.call(this, node, ref);
            const nt = node.nodeType;
            if (nt === 1 && node.tagName !== 'IFRAME') return nativeFn.call(this, node, ref);
            return finishPotentialIframeInsert(node, nt, this, nativeFn, true, ref);
          }
        : function hyperShieldAppendChild(node) {
            if (!node) return nativeFn.call(this, node);
            const nt = node.nodeType;
            if (nt === 1 && node.tagName !== 'IFRAME') return nativeFn.call(this, node);
            return finishPotentialIframeInsert(node, nt, this, nativeFn, false, undefined);
          };
    } catch {
      // Ignore non-writable DOM prototype method
    }
  }

  function wrapMultiNodeInsert(proto, methodName) {
    if (!proto || typeof proto[methodName] !== 'function') return;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, methodName);
      if (desc && !desc.writable) return;
      const nativeFn = proto[methodName];
      proto[methodName] = function hyperShieldMultiInsert() {
        const len = arguments.length;
        if (len === 0) return nativeFn.apply(this, arguments);
        if (len === 1) {
          const arg = arguments[0];
          if (!arg || typeof arg !== 'object') return nativeFn.call(this, arg);
          const nt = arg.nodeType;
          if (nt === 1 && arg.tagName !== 'IFRAME') return nativeFn.call(this, arg);
          return finishPotentialIframeInsert(arg, nt, this, nativeFn, false, undefined);
        }
        let pending = null;
        if (config.enabled && config.proactiveAdShield) {
          for (let i = 0; i < len; i++) {
            const arg = arguments[i];
            if (!arg || typeof arg !== 'object') continue;
            const nt = arg.nodeType;
            if (nt === 11) {
              pending = collectFragmentIframes(arg, pending);
            } else if ((nt === 1 || nt === undefined) && arg.tagName === 'IFRAME') {
              if (!pending) pending = [];
              pending.push(arg);
            }
          }
        }
        const res = nativeFn.apply(this, arguments);
        if (pending) {
          for (let i = 0; i < pending.length; i++) patchIframeWindow(pending[i]);
        }
        return res;
      };
    } catch {
      // Ignore non-writable DOM prototype method
    }
  }

  if (win.Node?.prototype) {
    wrapSingleNodeInsert(win.Node.prototype, 'appendChild');
    wrapSingleNodeInsert(win.Node.prototype, 'insertBefore');
  }
  if (win.Element?.prototype) {
    wrapMultiNodeInsert(win.Element.prototype, 'append');
    wrapMultiNodeInsert(win.Element.prototype, 'prepend');
    wrapMultiNodeInsert(win.Element.prototype, 'replaceWith');
  }

  // 2. Cold-load SABR backoff detector (auto-detaches at DOMContentLoaded, first snapshot, or playback)
  function stopSabrProbe() {
    sabrProbeActive = false;
    if (pendingColdTimer !== null) {
      natives.clearTimeout(pendingColdTimer);
      pendingColdTimer = null;
    }
    if (restoreFnCall) {
      const fn = restoreFnCall;
      restoreFnCall = null;
      fn();
    }
  }

  function scheduleColdReload(reason) {
    if (coldReloadDone || coldReloadScheduled || !isActiveForCurrentPage()) return;
    coldReloadScheduled = true;
    const startedAt = Date.now();
    const deadline = startedAt + SHIELD_PLAYER_WAIT_TIMEOUT_MS;
    const tryRecover = () => {
      coldPollTimer = null;
      if (coldReloadDone || !coldReloadScheduled || !isActiveForCurrentPage()) return;
      if (!getHrefState().watch) {
        cancelColdReload();
        return;
      }
      const { player, videoId } = getCurrentWatchParams();
      if (!videoId) {
        cancelColdReload();
        return;
      }
      if (player && typeof player.loadVideoById === 'function') {
        const st = getOrCreateVideoState(videoId);
        if (st.patchedOnce || st.exhausted) {
          cancelColdReload();
          return;
        }
        try {
          if (isPreservedPlayerResponse(player.getPlayerResponse?.())) {
            markVideoExhausted(videoId);
            cancelColdReload();
            return;
          }
        } catch {
          // Ignore
        }
        cancelColdReload();
        if (triggerPlayerReload(videoId, false, reason)) {
          coldReloadDone = true;
        }
        return;
      }
      const now = Date.now();
      if (now < deadline) {
        const pollDelay =
          now - startedAt < SHIELD_PLAYER_POLL_FAST_WINDOW_MS
            ? SHIELD_PLAYER_POLL_FAST_MS
            : SHIELD_PLAYER_POLL_MS;
        coldPollTimer = natives.setTimeout(tryRecover, pollDelay);
      } else {
        cancelColdReload();
      }
    };
    tryRecover();
  }

  const initialHref = win.location?.href || '';
  coldLoadActive = Boolean(
    initialHref.includes('/watch') &&
      !isShieldExcludedHref(initialHref) &&
      !isMobileYoutubeHost(initialHref) &&
      doc?.readyState !== 'complete'
  );
  const initialVideoId = coldLoadActive ? getCurrentWatchParams().videoId : null;
  const initialState = initialVideoId ? videoModes.get(initialVideoId) : null;
  const shouldArmColdProbe =
    isEnabled() &&
    coldLoadActive &&
    !(initialState && initialState.patchedOnce) &&
    typeof win.Reflect?.apply === 'function' &&
    typeof win.Function?.prototype?.call === 'function';

  if (shouldArmColdProbe) {
    try {
      const fnProto = win.Function.prototype;
      const callDesc = Object.getOwnPropertyDescriptor(fnProto, 'call');
      if (!callDesc || callDesc.writable) {
        const nativeCall = fnProto.call;
        const reflectApply = win.Reflect.apply;
        const checkedSabrSnapshots = new WeakSet();
        const checkedSabrObjects = new WeakSet();
        let sabrSnapshotChecks = 0;
        let inSabrProbe = false;
        sabrProbeActive = true;

        const inspectSabrCandidate = (thisArg) => {
          inSabrProbe = true;
          try {
            const snap = thisArg.snapshot;
            const isSnapObj = snap !== null && typeof snap === 'object';
            if (isSnapObj) {
              if (checkedSabrSnapshots.has(snap)) return;
              checkedSabrSnapshots.add(snap);
            } else {
              if (checkedSabrObjects.has(thisArg)) return;
              checkedSabrObjects.add(thisArg);
            }
            sabrSnapshotChecks += 1;

            let check = readBackoffResult(thisArg);
            if (!check) {
              check = hasSabrBackoff(isSnapObj ? snap : thisArg, 4, 40);
            }
            if (check.hasBackoff) {
              sabrBackoffDetected = true;
              stopSabrProbe();
              natives.setTimeout(() => scheduleColdReload('cold_backoff'), 0);
              return;
            }
            if (check.found || sabrSnapshotChecks >= SHIELD_MAX_SABR_CHECKS) {
              stopSabrProbe();
              return;
            }
            const video = doc?.querySelector?.('video');
            if (video && video.readyState >= 2) {
              stopSabrProbe();
            }
          } finally {
            inSabrProbe = false;
          }
        };

        const hyperShieldFnCall = function hyperShieldFnCall(thisArg) {
          if (
            sabrProbeActive &&
            !inSabrProbe &&
            thisArg !== null &&
            typeof thisArg === 'object' &&
            thisArg.requestNumber &&
            thisArg.snapshot
          ) {
            inspectSabrCandidate(thisArg);
          }
          return reflectApply(nativeCall, this, arguments);
        };
        restoreFnCall = () => {
          try {
            if (fnProto.call === hyperShieldFnCall) {
              fnProto.call = nativeCall;
            }
          } catch {
            // Ignore
          }
        };
        fnProto.call = hyperShieldFnCall;
        pendingColdTimer = natives.setTimeout(stopSabrProbe, SHIELD_COLD_PROBE_TIMEOUT_MS);
      }
    } catch {
      stopSabrProbe();
    }
  }

  function isPlayerBufferingEmpty(player) {
    try {
      const isBuf = Boolean(player?.getPlayerStateObject?.()?.isBuffering);
      const statsNerds = player?.getStatsForNerds?.();
      return isBuf && statsNerds?.buffer_health_seconds === '0.00 s';
    } catch {
      return false;
    }
  }

  // 3. Lifecycle hooks (zero full-document MutationObserver)
  function armWaitingStallWatchdog(video) {
    if (!isActiveForCurrentPage() || stallTimer !== null) return;
    if (!getHrefState().watch || video.closest?.('#inline-preview-player')) return;
    const { player, videoId } = getCurrentWatchParams();
    if (!videoId) return;
    const st = getOrCreateVideoState(videoId);
    if (st.exhausted) return;

    const isSeeking = Boolean(video.seeking);
    let delayMs;
    if (st.patchedOnce) {
      if (isSeeking) {
        delayMs = SHIELD_POST_PATCH_SEEK_STALL_MS;
      } else if (isPlayerStalledAtStart(player)) {
        delayMs = SHIELD_STALL_PATCHED_MS;
      } else {
        return; // Avoid arming a dead timer on an already-patched playing video
      }
    } else {
      delayMs = isSeeking ? SHIELD_SEEK_STALL_MS : SHIELD_STALL_UNPATCHED_MS;
    }

    stallTimer = natives.setTimeout(() => {
      stallTimer = null;
      if (!isActiveForCurrentPage()) return;
      const cur = getCurrentWatchParams();
      if (!cur.videoId || cur.videoId !== videoId || !cur.player) return;
      const curSt = getOrCreateVideoState(videoId);
      if (isPlayerStalledAtStart(cur.player)) {
        triggerPlayerReload(videoId, curSt.patchedOnce && curSt.idx === curSt.lastPatchedIdx, 'stall');
        return;
      }
      if (!curSt.patchedOnce) {
        // Seek stall on an unpatched session: upgrade immediately to eAFgAQ at currentTime
        if (isPlayerBufferingEmpty(cur.player)) {
          triggerPlayerReload(videoId, false, 'seek_stall');
        }
      } else if (isSeeking && video.seeking && isPlayerBufferingEmpty(cur.player)) {
        // Conservative post-patch seek-stall recovery (>= 4000ms)
        triggerPlayerReload(videoId, curSt.idx === curSt.lastPatchedIdx, 'seek_stall');
      }
    }, delayMs);
  }

  function hookInitialPlayerResponseForShield() {
    const p = win.location?.pathname || '';
    if (p !== '/watch' && !p.startsWith('/shorts/') && !p.startsWith('/live/')) return;
    if (win.ytInitialPlayerResponse !== undefined) return;
    hookWindowObjectProp(
      win,
      'ytInitialPlayerResponse',
      (val) => {
        if (val && typeof val === 'object' && !handledInitialPlayerResps.has(val) && isActiveForCurrentPage()) {
          handledInitialPlayerResps.add(val);
          handleParsedResponse(val);
        }
      },
      { onExisting: false }
    );
  }

  hookInitialPlayerResponseForShield();

  function onDomReady() {
    stopSabrProbe();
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
    scrubStaleUboUaTag();
    attachScopedObservers();
    const hs = getHrefState();
    if (
      !coldReloadDone &&
      sabrBackoffDetected &&
      isActiveForCurrentPage() &&
      hs.watch &&
      !hs.mobile
    ) {
      scheduleColdReload('cold_backoff');
    }
    checkPlayerErrorState();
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
      attachScopedObservers();
    }
    const onPlaybackResumed = (ev) => {
      if (ev?.target?.tagName !== 'VIDEO') return;
      clearStallTimer();
      if (sabrProbeActive) stopSabrProbe();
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
        attachScopedObservers();
        const snack = doc.querySelector?.('snackbar-container');
        if (snack) scanSnackbars(snack);
        armWaitingStallWatchdog(ev.target);
      },
      { passive: true, capture: true }
    );
  }

  onSharedEvent(
    win,
    'yt-navigate-start',
    () => {
      coldLoadActive = false;
      stopSabrProbe();
      cancelColdReload();
      clearStallTimer();
      scrubStaleUboUaTag();
    },
    { passive: true }
  );

  onSharedEvent(
    win,
    'yt-navigate-finish',
    () => {
      sabrBackoffDetected = false;
      clearStallTimer();
      if (!isActiveForCurrentPage()) {
        setVisibilityVisible(false);
        return;
      }
      scrubStaleUboUaTag();
      attachScopedObservers();
      checkPlayerErrorState();
    },
    { passive: true }
  );

  onSharedEvent(
    win,
    'yt-page-data-updated',
    () => {
      if (isActiveForCurrentPage()) checkPlayerErrorState();
    },
    { passive: true }
  );

  onSharedEvent(
    win,
    'yt-player-updated',
    () => {
      if (coldReloadScheduled && coldPollTimer !== null) {
        natives.clearTimeout(coldPollTimer);
        coldPollTimer = null;
        coldReloadScheduled = false;
        scheduleColdReload('cold_backoff');
        return;
      }
      if (
        coldLoadActive &&
        sabrBackoffDetected &&
        !coldReloadDone &&
        !coldReloadScheduled &&
        isActiveForCurrentPage()
      ) {
        const hs = getHrefState();
        if (!hs.watch || hs.mobile) return;
        const { videoId } = getCurrentWatchParams();
        if (!videoId) return;
        const st = videoModes.get(videoId);
        if (!st || (!st.patchedOnce && !st.exhausted)) {
          scheduleColdReload('cold_backoff');
        }
      }
    },
    { passive: true }
  );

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
      stopSabrProbe();
      cancelColdReload();
      clearStallTimer();
      setVisibilityVisible(false);
      detachScopedObservers();
    } else {
      attachScopedObservers();
    }
  }

  return {
    patchPayload: maybePatchObject,
    handleOutboundFetch,
    handleFetchResponse,
    handleXhrSend,
    getMode: getCurrentMode,
    isExhausted,
    scanSnackbars,
    checkPlayerErrorState,
    updateConfig,
    stopSabrProbe,
  };
}
