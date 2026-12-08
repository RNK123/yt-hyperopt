import { getUrlHostname, hasApiEndpoint } from '../dom-helpers.js';
import {
  SHIELD_AD_KEYS,
  SHIELD_CHANNEL_SCREEN,
  SHIELD_DEFAULT_RATES,
  SHIELD_GENUINE_ERROR_LINK,
  SHIELD_INTERRUPTION_RE,
  SHIELD_PARAM_FIRST,
  SHIELD_PARAM_SECOND,
  SHIELD_PRESERVE_STATUSES,
  SHIELD_SKIP_PARAM_PREFIX,
  SHIELD_UBO_UA_TAG_RE,
  extractVideoIdFromPayload,
  hasOwn,
  readBackoffResult,
  stripUboUaTag,
} from './constants.js';

export const SHIELD_MODES = Object.freeze([
  'param_first',
  'param_second',
  'pyv',
  'client_screen',
  'ad_type',
  'none',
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
  if (client.clientScreen === 'SHORTS' || (typeof graftUrl === 'string' && graftUrl.includes('/shorts/'))) {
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
  const pt = pr.playbackTracking;
  if (pt && typeof pt === 'object') {
    try {
      delete pt.qoeUrl;
      delete pt.atrUrl;
      delete pt.ptrackingUrl;
      delete pt.videostatsDelayplayUrl;
      delete pt.youtubeRemarketingUrl;
      delete pt.googleRemarketingUrl;
    } catch {}
  }
  try {
    if ('adBreakHeartbeatParams' in pr) delete pr.adBreakHeartbeatParams;
    if ('adThrottlingParameters' in pr) delete pr.adThrottlingParameters;
    if (pr.responseContext && 'serviceTrackingParams' in pr.responseContext) {
      delete pr.responseContext.serviceTrackingParams;
    }
  } catch {}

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
    try {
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
    } catch {
      // Ignore frozen arrays/objects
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
