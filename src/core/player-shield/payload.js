import { getRequestUrl, getUrlHostname, hasApiEndpoint, isFn, isObj, isStr } from '../dom-helpers.js';

const SHIELD_PARAM_FIRST = 'eAFgAQ';
const SHIELD_PARAM_OAEB = 'oAEBogYBLg';
const SHIELD_PARAM_SECOND = '8AUB';
const SHIELD_SKIP_PARAM_PREFIX = 'YAHI';
const SHIELD_CHANNEL_SCREEN = 'CHANNEL';
export const SHIELD_GENUINE_ERROR_LINK = '//support.google.com/youtube/answer/2802245';
export const SHIELD_NUMERIC_ERR_RE = /^\d{6,12}$/;
export const SHIELD_SUPPORT_HELP_RE = /(?:^|\/\/)support\.google\.com\/youtube(?:\/answer\/|\?p=)/i;
export const SHIELD_UBO_UA_TAG_RE = /;\s*(?:channel|oaeb|eafg|yaf4)\b/i;
const SHIELD_UBO_UA_TAG_G_RE = /;\s*(?:channel|oaeb|eafg|yaf4)\b/gi;
export const SHIELD_MAX_TRACKED_VIDEOS = 32;
export const SHIELD_RELOAD_COOLDOWN_MS = 450;
export function getShieldReloadCooldownMs(retries = 0) {
  const n = Number.isFinite(retries) && retries > 0 ? Math.min(retries, 3) : 0;
  return SHIELD_RELOAD_COOLDOWN_MS + n * 150;
}
export const SHIELD_STALL_UNPATCHED_MS = 5000;
export const SHIELD_STALL_PATCHED_MS = 1500;
export const SHIELD_POST_PATCH_EARLY_STALL_MS = 2500;
export const SHIELD_SEEK_STALL_MS = 4500;
export const SHIELD_POST_PATCH_SEEK_STALL_MS = 10000;

export const SHIELD_PRESERVE_STATUSES = new Set([
  'LOGIN_REQUIRED',
  'CONTENT_CHECK_REQUIRED',
  'LIVE_STREAM_OFFLINE',
]);

const SHIELD_INTERRUPTION_RE =
  /^(?:votre lecteur se bloque|(?:la|votre|cette) vid[eé]o se bloque|la lecture(?: de (?:la|votre|cette) vid[eé]o)? (?:se bloque|est interrompue)|interruption de la lecture|(?:vous rencontrez |rencontrez-vous )?des (?:interruptions|probl[eè]mes de lecture)|experiencing interruptions|experiencing playback issues|having trouble playing|возникли неполадки|film nie odtwarza si[eę] p[łl]ynnie|wiedergabe unterbrochen|st[öo]rungen bei der wiedergabe|¿tienes interrupciones|interrupciones en la reproducci[oó]n|kesintiler mi ya[sş][ıi]yorsun|interruzioni nella riproduzione|está sofrendo interrupções|재생이 중단)/i;

export const SHIELD_MODES = Object.freeze([
  'param_first',
  'param_second',
  'param_third',
  'none',
]);

const SHIELD_EXCLUDED_RE = /\/shorts\/|\/embed\/|youtube\.com\/tv|\/live_chat/;

export function stripUboUaTag(ua) {
  return isStr(ua) && SHIELD_UBO_UA_TAG_RE.test(ua) ? ua.replace(SHIELD_UBO_UA_TAG_G_RE, '') : ua;
}

export function extractVideoIdFromPayload(payload) {
  const id = payload?.videoId || payload?.playerRequest?.videoId;
  return isStr(id) && id ? id : null;
}

export function analyzePlayerResponse(obj) {
  if (!isObj(obj)) return { videoId: null, shape: 'none', pr: null, isArray: false };
  if (Array.isArray(obj)) {
    const lim = Math.min(obj.length, 8);
    for (let i = 0; i < lim; i++) {
      const item = obj[i];
      if (!isObj(item)) continue;
      const pr = isObj(item.playerResponse) ? item.playerResponse : null;
      const id = pr?.videoDetails?.videoId;
      if (isStr(id) && id) return { videoId: id, shape: 'array', pr, isArray: true };
    }
    return { videoId: null, shape: 'array', pr: null, isArray: true };
  }
  if (isStr(obj.videoDetails?.videoId) && obj.videoDetails.videoId) {
    return { videoId: obj.videoDetails.videoId, shape: 'direct', pr: obj, isArray: false };
  }
  if (isObj(obj.playerResponse)) {
    const id = obj.playerResponse.videoDetails?.videoId;
    return {
      videoId: isStr(id) && id ? id : null,
      shape: 'wrapped',
      pr: obj.playerResponse,
      isArray: false,
    };
  }
  return { videoId: null, shape: 'other', pr: null, isArray: false };
}

function extractButtonUrl(btn) {
  if (!isObj(btn)) return null;
  const url =
    btn.buttonViewModel?.onTap?.innertubeCommand?.urlEndpoint?.url ||
    btn.buttonViewModel?.onTap?.innertubeCommand?.commandMetadata?.webCommandMetadata?.url ||
    btn.buttonRenderer?.navigationEndpoint?.urlEndpoint?.url ||
    btn.buttonRenderer?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url;
  return isStr(url) && url ? url : null;
}

function hasErrorScreenCaptcha(errScreen) {
  return Boolean(
    isObj(errScreen) &&
      (errScreen.playerCaptchaViewModel ||
        errScreen.playerErrorMessageRenderer?.playerCaptchaViewModel ||
        errScreen.playerInterstitialRenderer?.content?.playerCaptchaViewModel)
  );
}

function hasEnforcementViewModel(errScreen) {
  if (!isObj(errScreen)) return false;
  if (errScreen.bkaEnforcementMessageViewModel !== undefined || errScreen.enforcementMessageViewModel !== undefined) {
    return true;
  }
  const errRenderer = errScreen.playerErrorMessageRenderer;
  return Boolean(
    isObj(errRenderer) &&
      (errRenderer.bkaEnforcementMessageViewModel !== undefined || errRenderer.enforcementMessageViewModel !== undefined)
  );
}

function collectErrorScreenUrls(errScreen) {
  if (!isObj(errScreen)) return [];
  const urls = [];
  const pushRuns = (runs) => {
    if (!Array.isArray(runs)) return;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      const url =
        r?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
        r?.navigationEndpoint?.urlEndpoint?.url ||
        r?.onTap?.innertubeCommand?.urlEndpoint?.url ||
        r?.onTap?.innertubeCommand?.commandMetadata?.webCommandMetadata?.url;
      if (isStr(url) && url) urls.push(url);
    }
  };
  const errRenderer = errScreen.playerErrorMessageRenderer;
  if (isObj(errRenderer)) {
    pushRuns(errRenderer.subreason?.runs);
    const lm = extractButtonUrl(errRenderer.learnMoreButton);
    if (lm) urls.push(lm);
    const pr = extractButtonUrl(errRenderer.proceedButton);
    if (pr) urls.push(pr);
  }
  const ivm = errScreen.playerInterstitialRenderer?.content?.interstitialViewModel;
  if (isObj(ivm)) {
    pushRuns(ivm.description?.commandRuns);
    const pb = extractButtonUrl(ivm.primaryButton);
    if (pb) urls.push(pb);
    const sb = extractButtonUrl(ivm.secondaryButton);
    if (sb) urls.push(sb);
  }
  return urls;
}

function extractTextContent(node) {
  if (!isObj(node)) return isStr(node) ? node : '';
  if (isStr(node.content)) return node.content;
  if (isStr(node.simpleText)) return node.simpleText;
  if (Array.isArray(node.runs)) {
    let out = '';
    for (let i = 0; i < node.runs.length; i++) {
      if (isStr(node.runs[i]?.text)) out += node.runs[i].text;
    }
    return out;
  }
  return '';
}

export function isPreservedPlayerResponse(pr) {
  const ps = pr?.playabilityStatus;
  if (!isObj(ps)) return false;
  if (SHIELD_PRESERVE_STATUSES.has(ps.status) || hasErrorScreenCaptcha(ps.errorScreen)) return true;
  const urls = collectErrorScreenUrls(ps.errorScreen);
  for (let i = 0; i < urls.length; i++) {
    if (urls[i].includes(SHIELD_GENUINE_ERROR_LINK)) return true;
  }
  return false;
}

export function isRecoverablePlayabilityError(pr) {
  const ps = pr?.playabilityStatus;
  if (!isObj(ps) || isPreservedPlayerResponse(pr)) return false;
  if (ps.__ythoRecoverableError === true) return true;
  if (ps.status === 'UNPLAYABLE') return true;
  if (ps.status !== 'ERROR') return false;
  const errScreen = ps.errorScreen;
  if (!isObj(errScreen)) return false;
  if (hasEnforcementViewModel(errScreen)) return true;
  const urls = collectErrorScreenUrls(errScreen);
  for (let i = 0; i < urls.length; i++) {
    if (SHIELD_SUPPORT_HELP_RE.test(urls[i])) return true;
  }
  const ivmDesc = extractTextContent(errScreen.playerInterstitialRenderer?.content?.interstitialViewModel?.description).trim();
  if (ivmDesc && SHIELD_NUMERIC_ERR_RE.test(ivmDesc)) return true;
  const subText = extractTextContent(errScreen.playerErrorMessageRenderer?.subreason).trim();
  if (subText && SHIELD_NUMERIC_ERR_RE.test(subText)) return true;
  return false;
}

export const isShieldExcludedHref = (href) => isStr(href) && SHIELD_EXCLUDED_RE.test(href);
export const isMobileYoutubeHost = (href) =>
  typeof href === 'string' && href.startsWith('https://www.youtube.com/')
    ? false
    : getUrlHostname(href) === 'm.youtube.com';
export const isPlayerApiUrl = (urlStr) => hasApiEndpoint(urlStr, 'player') || hasApiEndpoint(urlStr, 'get_watch');
export const isInterruptionSnackbarText = (text) => isStr(text) && SHIELD_INTERRUPTION_RE.test(text.trim());

// Shared per-realm hook helpers (used by both request-hooks.js and iframe-guard.js; never cross-taint realms)
export function psTryWrapProp(obj, prop, makeWrapped, allowConfigurable = false) {
  if (!obj || !isFn(obj[prop])) return false;
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, prop);
    if (desc && !desc.writable && !(allowConfigurable && desc.configurable)) return false;
    const wrapped = makeWrapped(obj[prop]);
    if (wrapped) obj[prop] = wrapped;
    return Boolean(wrapped);
  } catch {
    return false;
  }
}

export function psWrapRequestCtor(targetWin, isActive, patchRequestBody) {
  return psTryWrapProp(
    targetWin,
    'Request',
    (NativeReq) =>
      class HyperShieldRequest extends NativeReq {
        constructor(input, init) {
          if (arguments.length <= 1) { super(input); return; }
          if (init && init.body != null && isActive() && isPlayerApiUrl(getRequestUrl(input))) {
            const nextBody = patchRequestBody(init.body);
            if (nextBody !== init.body) { super(input, { ...init, body: nextBody }); return; }
          }
          super(input, init);
        }
      },
    true
  );
}

export function psWrapTextEncode(teProto, config, { isActive, patchJsonStringBody, hasRecentJson, onEncoded }) {
  return psTryWrapProp(teProto, 'encode', (nativeEncode) =>
    function hyperShieldTextEncode(input) {
      if (
        !config.enabled ||
        !config.proactiveAdShield ||
        typeof input !== 'string' ||
        input.length < 120 ||
        input.charCodeAt(0) !== 123
      ) {
        return nativeEncode.call(this, input);
      }
      const len = input.length;
      if (len <= 131_072 && input.charCodeAt(len - 1) === 125) {
        if (hasRecentJson?.(input)) {
          const out = nativeEncode.call(this, input);
          return onEncoded ? onEncoded(out) : out;
        }
        if (
          isActive() &&
          input.includes('"context"') &&
          (input.includes('"contentPlaybackContext"') || input.includes('"playbackContext"') || input.includes('"adSignalsInfo"'))
        ) {
          const next = patchJsonStringBody(input, true);
          if (next !== input) {
            const out = nativeEncode.call(this, next);
            return onEncoded ? onEncoded(out) : out;
          }
        }
      }
      return nativeEncode.call(this, input);
    }
  );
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
  if (needsScreen) nextClient.clientScreen = overrideClientScreen;
  if (hasUboUaTag) nextClient.userAgent = stripUboUaTag(client.userAgent);
  return nextClient;
}

function isOwnAdPlaybackContext(adCtx) {
  if (!isObj(adCtx)) return false;
  for (const k in adCtx) {
    if (!Object.hasOwn(adCtx, k)) continue;
    if ((k === 'pyv' && adCtx.pyv === true) || (k === 'adType' && adCtx.adType === 'AD_TYPE_INSTREAM')) continue;
    return false;
  }
  return true;
}

const isOwnShieldParam = (val) => val === SHIELD_PARAM_FIRST || val === SHIELD_PARAM_OAEB || val === SHIELD_PARAM_SECOND;
const makeNoChange = (payload, videoId, usedMode) => ({ payload, modified: false, videoId, usedMode });
function hasOnlyAdField(pb, key, val) {
  const adCtx = pb.adPlaybackContext;
  if (!adCtx || adCtx[key] !== val) return false;
  for (const k in adCtx) {
    if (k !== key && Object.hasOwn(adCtx, k)) return false;
  }
  return true;
}

function applyLact(pb, nowStr) {
  const cpc = pb.contentPlaybackContext;
  return { ...pb, contentPlaybackContext: isObj(cpc) ? { ...cpc, lactMilliseconds: nowStr } : { lactMilliseconds: nowStr } };
}

function applyShieldParams(target, setParams) {
  if (setParams !== null) target.params = setParams;
  else if (isOwnShieldParam(target.params)) delete target.params;
}

function updatePlaybackContext(pb, nowStr, setParams, setAdPlayback) {
  const out = applyLact(pb, nowStr);
  applyShieldParams(out, setParams);
  if (setAdPlayback !== null) out.adPlaybackContext = { ...setAdPlayback };
  else if (out.adPlaybackContext && isOwnAdPlaybackContext(out.adPlaybackContext)) delete out.adPlaybackContext;
  return out;
}

export function patchPlaybackPayload(payload, mode = 'param_first', options = {}) {
  if (!isObj(payload)) return makeNoChange(payload, null, mode);
  const client = payload.context?.client;
  if (!isObj(client)) return makeNoChange(payload, null, mode);
  if (
    payload.createCommentParams !== undefined ||
    payload.settingItemIds !== undefined ||
    payload.captionsRequested !== undefined ||
    payload.playerRequest?.captionsRequested !== undefined
  ) {
    return makeNoChange(payload, null, mode);
  }

  const graftUrl = client.mainAppWebInfo?.graftUrl;
  if (client.clientScreen === 'SHORTS' || (isStr(graftUrl) && graftUrl.includes('/shorts/'))) {
    return makeNoChange(payload, null, mode);
  }

  const hasTopPb = isObj(payload.playbackContext);
  const hasPrPb = isObj(payload.playerRequest) && isObj(payload.playerRequest.playbackContext);
  if (!hasTopPb && !hasPrPb) return makeNoChange(payload, null, mode);

  const videoId = extractVideoIdFromPayload(payload);
  const nowStr = String(typeof options.now === 'number' ? options.now : Date.now());
  const sourcePb = hasTopPb ? payload.playbackContext : payload.playerRequest.playbackContext;
  if ('vis' in sourcePb || 'lactMilliseconds' in sourcePb) return makeNoChange(payload, videoId, mode);
  if (sourcePb.adPlaybackContext !== undefined && (mode === 'param_first' || !isOwnAdPlaybackContext(sourcePb.adPlaybackContext))) {
    return makeNoChange(payload, videoId, mode);
  }

  if (options.isMobile) {
    const next = { ...payload };
    if (hasTopPb) next.playbackContext = applyLact(payload.playbackContext, nowStr);
    if (hasPrPb) next.playerRequest = { ...payload.playerRequest, playbackContext: applyLact(payload.playerRequest.playbackContext, nowStr) };
    return { payload: next, modified: true, videoId, usedMode: 'mobile_lact' };
  }

  if (mode === 'none') return makeNoChange(payload, videoId, 'none');

  const existingParams = payload.params ?? payload.playerRequest?.params ?? sourcePb.params;
  const hasSkipPrefix = isStr(existingParams) && existingParams.startsWith(SHIELD_SKIP_PARAM_PREFIX);
  const clientScreen = client.clientScreen;
  const clientName = client.clientName;
  const hasPlaylist = Boolean(payload.playlistId || payload.playerRequest?.playlistId);
  const hasUboUaTag = isStr(client.userAgent) && SHIELD_UBO_UA_TAG_RE.test(client.userAgent);
  const forceRacy = Boolean(options.racyCheckOk);
  const hasLact = Boolean(sourcePb.contentPlaybackContext?.lactMilliseconds);
  const hasInstallData = Boolean(client.configInfo && Object.hasOwn(client.configInfo, 'appInstallData'));
  const racyOk = !forceRacy || (payload.racyCheckOk === true && (!hasPrPb || payload.playerRequest.racyCheckOk === true));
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
    if (
      clientScreen === SHIELD_CHANNEL_SCREEN ||
      hasSkipPrefix ||
      (baseClean && payload.params === SHIELD_PARAM_FIRST && (!hasPrPb || payload.playerRequest.params === SHIELD_PARAM_FIRST))
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setParams = SHIELD_PARAM_FIRST;
  } else if (mode === 'param_second') {
    if (
      clientScreen === SHIELD_CHANNEL_SCREEN ||
      hasSkipPrefix ||
      (baseClean && payload.params === SHIELD_PARAM_OAEB && (!hasPrPb || payload.playerRequest.params === SHIELD_PARAM_OAEB))
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setParams = SHIELD_PARAM_OAEB;
  } else if (mode === 'param_third') {
    if (
      clientScreen === SHIELD_CHANNEL_SCREEN ||
      hasSkipPrefix ||
      (baseClean && payload.params === SHIELD_PARAM_SECOND && (!hasPrPb || payload.playerRequest.params === SHIELD_PARAM_SECOND))
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setParams = SHIELD_PARAM_SECOND;
  } else if (mode === 'pyv') {
    if (
      clientScreen === SHIELD_CHANNEL_SCREEN ||
      (baseClean && hasNoOwnParams && hasOnlyAdField(sourcePb, 'pyv', true) && (!prPb || hasOnlyAdField(prPb, 'pyv', true)))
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
      baseClean &&
      hasNoOwnParams &&
      hasOnlyAdField(sourcePb, 'adType', 'AD_TYPE_INSTREAM') &&
      (!prPb || hasOnlyAdField(prPb, 'adType', 'AD_TYPE_INSTREAM'))
    ) {
      return makeNoChange(payload, videoId, mode);
    }
    setAdPlayback = { adType: 'AD_TYPE_INSTREAM' };
  } else {
    return makeNoChange(payload, videoId, mode);
  }

  const nextClient = cloneClientStrippingInstallData(client, overrideScreen, hasInstallData, hasUboUaTag);
  const next = {
    ...payload,
    context: nextClient === client ? payload.context : { ...payload.context, client: nextClient },
  };
  if (forceRacy) next.racyCheckOk = true;
  applyShieldParams(next, setParams);

  if (hasTopPb) next.playbackContext = updatePlaybackContext(payload.playbackContext, nowStr, setParams, setAdPlayback);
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

const SHIELD_TIMEDTEXT_EXP_RE = /(?:^|[?&])exp=([^&]*)/;
const SHIELD_TIMEDTEXT_SPARAMS_RE = /(?:^|[?&])sparams=([^&]*)/;
const SHIELD_PCT_2C_G_RE = /%2[cC]/g;

export function restoreCaptionTrackPotExp(pr) {
  const tracks = pr.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks) || tracks.length === 0) return false;
  let modified = false;
  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    const url = tr?.baseUrl;
    if (!isStr(url) || !url.includes('/api/timedtext')) continue;
    const sparamsMatch = SHIELD_TIMEDTEXT_SPARAMS_RE.exec(url);
    if (sparamsMatch) {
      const signed = sparamsMatch[1].replace(SHIELD_PCT_2C_G_RE, ',').split(',');
      if (signed.includes('exp')) continue;
    }
    const expMatch = SHIELD_TIMEDTEXT_EXP_RE.exec(url);
    if (!expMatch) {
      tr.baseUrl = `${url}${url.includes('?') ? '&' : '?'}exp=xpe`;
      modified = true;
    } else if (!expMatch[1].replace(SHIELD_PCT_2C_G_RE, ',').split(',').includes('xpe')) {
      const prefix = expMatch[0];
      const nextVal = expMatch[1] ? `${expMatch[1]},xpe` : 'xpe';
      tr.baseUrl = url.replace(prefix, `${prefix.slice(0, prefix.indexOf('=') + 1)}${nextVal}`);
      modified = true;
    }
  }
  return modified;
}


export function restoreCaptionTracksInResponse(obj) {
  let modified = false;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const item = obj[i];
      if (isObj(item?.playerResponse)) {
        if (restoreCaptionTrackPotExp(item.playerResponse)) modified = true;
      } else if (isObj(item) && item.captions !== undefined) {
        if (restoreCaptionTrackPotExp(item)) modified = true;
      }
    }
    return modified;
  }
  if (isObj(obj)) {
    if (isObj(obj.playerResponse)) {
      if (restoreCaptionTrackPotExp(obj.playerResponse)) modified = true;
    }
    if (obj.captions !== undefined) {
      if (restoreCaptionTrackPotExp(obj)) modified = true;
    }
  }
  return modified;
}


function cleanSinglePlayerResponse(pr, mode, isWatchPage) {
  if (!isObj(pr)) return { unplayable: false, preserve: false, cleaned: false, videoId: null };

  const ps = pr.playabilityStatus;
  const videoId = isStr(pr.videoDetails?.videoId) ? pr.videoDetails.videoId : null;

  let cleaned = false;

  if (isObj(ps)) {
    const status = ps.status;
    if (isPreservedPlayerResponse(pr)) return { unplayable: false, preserve: true, cleaned: false, videoId };
    const errScreen = ps.errorScreen;
    if (isObj(errScreen)) {
      const errRenderer = errScreen.playerErrorMessageRenderer;
      const hadEnforcement = hasEnforcementViewModel(errScreen);
      const recoverable = hadEnforcement || isRecoverablePlayabilityError(pr);
      try {
        if (errScreen.bkaEnforcementMessageViewModel !== undefined) { delete errScreen.bkaEnforcementMessageViewModel; cleaned = true; }
        if (errScreen.enforcementMessageViewModel !== undefined) { delete errScreen.enforcementMessageViewModel; cleaned = true; }
        if (isObj(errRenderer)) {
          if (errRenderer.bkaEnforcementMessageViewModel !== undefined) { delete errRenderer.bkaEnforcementMessageViewModel; cleaned = true; }
          if (errRenderer.enforcementMessageViewModel !== undefined) { delete errRenderer.enforcementMessageViewModel; cleaned = true; }
        }
        if (hadEnforcement) {
          Object.defineProperty(ps, '__ythoRecoverableError', { value: true, configurable: true });
        }
      } catch {}
      if (status === 'UNPLAYABLE' || recoverable) return { unplayable: true, preserve: false, cleaned, videoId };
    } else if (status === 'UNPLAYABLE') {
      return { unplayable: true, preserve: false, cleaned: false, videoId };
    }
  }

  // Strip adblock enforcement message view models from auxiliaryUi (never touch playerCaptchaViewModel or genuine errors)
  try {
    const msgRenderers = pr.auxiliaryUi?.messageRenderers;
    if (isObj(msgRenderers)) {
      if (msgRenderers.bkaEnforcementMessageViewModel !== undefined) {
        delete msgRenderers.bkaEnforcementMessageViewModel;
        cleaned = true;
      }
      if (msgRenderers.enforcementMessageViewModel !== undefined) {
        delete msgRenderers.enforcementMessageViewModel;
        cleaned = true;
      }
    }
  } catch {}

  // Strip ad containers O(1) — protects /get_watch prefetches (natives.fetch) and Chromium (no filterResponseData)
  try {
    if (pr.adPlacements !== undefined) { delete pr.adPlacements; cleaned = true; }
    if (pr.adSlots !== undefined) { delete pr.adSlots; cleaned = true; }
    if (pr.playerAds !== undefined) { delete pr.playerAds; cleaned = true; }
    const pt = pr.playbackTracking;
    if (isObj(pt)) {
      if (pt.qoeUrl !== undefined) delete pt.qoeUrl;
      if (pt.ptrackingUrl !== undefined) delete pt.ptrackingUrl;
      if (pt.videostatsDelayplayUrl !== undefined) delete pt.videostatsDelayplayUrl;
      if (pt.youtubeRemarketingUrl !== undefined) delete pt.youtubeRemarketingUrl;
      if (pt.googleRemarketingUrl !== undefined) delete pt.googleRemarketingUrl;
    }
    if (pr.adBreakParams !== undefined) delete pr.adBreakParams;
    if (pr.adBreakHeartbeatParams !== undefined) delete pr.adBreakHeartbeatParams;
    if (pr.adThrottlingParameters !== undefined) delete pr.adThrottlingParameters;
    if (pr.responseContext && pr.responseContext.serviceTrackingParams !== undefined) {
      delete pr.responseContext.serviceTrackingParams;
    }
  } catch {}

  // Clean side effects introduced by params="eAFgAQ" (muted inline start + idle prompt + missing timedtext exp=xpe)
  const audioCfg = pr.playerConfig?.audioConfig;
  if (audioCfg?.muteOnStart === true && (isWatchPage || (pr.cards && !ps?.miniplayer))) {
    try { delete audioCfg.muteOnStart; cleaned = true; } catch {}
  }

  try {
    if (restoreCaptionTrackPotExp(pr)) cleaned = true;
  } catch {}

  if (Array.isArray(pr.messages) && pr.messages.length > 0 && mode === 'param_first') {
    try {
      let writeIdx = 0;
      let removed = false;
      for (let i = 0; i < pr.messages.length; i++) {
        const msg = pr.messages[i];
        if (isObj(msg) && msg.youThereRenderer !== undefined) { removed = true; continue; }
        pr.messages[writeIdx++] = msg;
      }
      if (removed) { pr.messages.length = writeIdx; cleaned = true; }
    } catch {}
  }

  // Restore playback rate slider if locked to 1.0x (e.g. AD_TYPE_INSTREAM fallback)
  const gvsc = pr.playerConfig?.granularVariableSpeedConfig;
  if (isObj(gvsc) && (mode === 'ad_type' || (gvsc.minimumPlaybackRate === 100 && gvsc.maximumPlaybackRate === 100))) {
    try {
      if (gvsc.minimumPlaybackRate !== 25 || gvsc.maximumPlaybackRate !== 200) {
        gvsc.minimumPlaybackRate = 25;
        gvsc.maximumPlaybackRate = 200;
        if (!Array.isArray(gvsc.defaultPlaybackRateOptions) || gvsc.defaultPlaybackRateOptions.length <= 1) {
          gvsc.defaultPlaybackRateOptions = [
            { label: '1.0', value: 100, isPremiumUpsell: false, priority: 5 },
            { label: '1.25', value: 125, isPremiumUpsell: false, priority: 2 },
            { label: '1.5', value: 150, isPremiumUpsell: false, priority: 3 },
            { label: '1.75', value: 175, isPremiumUpsell: false, priority: 0 },
            { label: '2.0', value: 200, isPremiumUpsell: false, priority: 4 },
          ];
        }
        cleaned = true;
      }
    } catch {}
  }

  return { unplayable: false, preserve: false, cleaned, videoId };
}

export function cleanPlayerResponseObject(obj, mode = 'param_first', isWatchPage = false) {
  if (!isObj(obj)) return { unplayable: false, preserve: false, cleaned: false, videoId: null };

  if (Array.isArray(obj)) {
    const agg = { unplayable: false, preserve: false, cleaned: false, videoId: null };
    for (let i = 0; i < obj.length; i++) {
      const pr = isObj(obj[i]) ? obj[i].playerResponse : null;
      if (!pr) continue;
      const r = cleanSinglePlayerResponse(pr, mode, isWatchPage);
      if (r.cleaned) agg.cleaned = true;
      if (r.preserve) agg.preserve = true;
      if (r.unplayable) agg.unplayable = true;
      if (r.videoId && !agg.videoId) agg.videoId = r.videoId;
    }
    return agg;
  }

  if (isObj(obj.playerResponse)) return cleanSinglePlayerResponse(obj.playerResponse, mode, isWatchPage);
  if (obj.playabilityStatus !== undefined || obj.playerConfig !== undefined || obj.auxiliaryUi !== undefined || obj.captions !== undefined) return cleanSinglePlayerResponse(obj, mode, isWatchPage);
  return { unplayable: false, preserve: false, cleaned: false, videoId: null };
}
