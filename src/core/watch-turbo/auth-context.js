import { SAFE_YTI_HEADERS, forEachHeader, getYtcfgValue, isFn, isObj, isStr } from '../dom-helpers.js';
import { sanitizeCapturedApiUrl } from './body-utils.js';

const SAPISID_COOKIE_SPECS = [
  ['SAPISIDHASH', /(?:^|;\s*)SAPISID=([^;]+)/],
  ['SAPISID1PHASH', /(?:^|;\s*)__Secure-1PAPISID=([^;]+)/],
  ['SAPISID3PHASH', /(?:^|;\s*)__Secure-3PAPISID=([^;]+)/],
];

const WT_PO_SEEN_STORAGE_KEY = '__yt_hyperopt_po_seen_v1';

function wtDetectYtcfgWebPo(win) {
  try {
    const wpcc = getYtcfgValue(win, 'WEB_PLAYER_CONTEXT_CONFIGS');
    if (isObj(wpcc)) {
      const watchCfg =
        wpcc.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH ||
        wpcc.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH ||
        wpcc.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_SHORTS;
      if (isObj(watchCfg) && isStr(watchCfg.serializedExperimentFlags) && watchCfg.serializedExperimentFlags.includes('po_token')) {
        return true;
      }
      for (const key in wpcc) {
        if (!Object.hasOwn(wpcc, key)) continue;
        const cfg = wpcc[key];
        if (isObj(cfg) && isStr(cfg.serializedExperimentFlags) && cfg.serializedExperimentFlags.includes('po_token')) {
          return true;
        }
      }
    }
    const exp = getYtcfgValue(win, 'EXPERIMENT_FLAGS');
    if (isObj(exp) && (exp.html5_generate_content_po_token || exp.web_po_token_enabled || exp.html5_check_po_token)) {
      return true;
    }
  } catch {}
  return false;
}

export function createWatchTurboAuthContext(ctx, onAuthKeyChanged) {
  const { win, doc, config } = ctx;

  const captured = {
    apiUrl: null,
    playerUrl: null,
    getWatchUrl: null,
    browseUrl: null,
    searchUrl: null,
    reelItemWatchUrl: null,
    shortsDisablePr: null,
    shortsDefaultPlayerParams: null,
    headers: null,
    context: null,
    hasAuth: false,
    subsSettingsState: null,
    poToken: null,
    poTokenAt: 0,
    hasSeenPoToken: false,
    sts: null,
  };

  let sharedDecoder = null;
  let sharedEncoder = null;
  const getTextDecoder = () => {
    if (sharedDecoder) return sharedDecoder;
    const Ctor = win.TextDecoder || globalThis.TextDecoder;
    if (!isFn(Ctor)) return null;
    try {
      return (sharedDecoder = new Ctor());
    } catch {
      return null;
    }
  };
  const getTextEncoder = () => {
    if (sharedEncoder) return sharedEncoder;
    const Ctor = win.TextEncoder || globalThis.TextEncoder;
    if (!isFn(Ctor)) return null;
    try {
      const inst = new Ctor();
      sharedEncoder = {
        encode(str) {
          return isFn(ctx.nativeTextEncode) ? ctx.nativeTextEncode.call(inst, str) : inst.encode(str);
        },
      };
      return sharedEncoder;
    } catch {
      return null;
    }
  };

  let lastHeaderCaptureAt = 0;
  let authGeneratedAt = 0;
  let authSource = '';
  let authGeneratedWithUid = false;
  let generatedAuthBackoffUntil = 0;
  let lastHistoryAuthKey = '';
  let sapisidRefreshPromise = null;
  let lastApiKeyRaw = null;
  let lastApiKeyEnc = '';
  const apiUrlCache = new Map();
  let lastAkLoggedIn = null;
  let lastAkSessionIdx = null;
  let lastAkDelegatedId = null;
  let lastAkAuthUser = null;
  let lastAkPageId = null;

  function readYtcfgFast(key) {
    const data = win.ytcfg?.data_;
    if (data && typeof data === 'object') {
      const v = data[key];
      if (v !== undefined) return v;
    }
    return getYtcfgValue(win, key);
  }

  function isMobileYouTube() {
    const clientName = getYtcfgValue(win, 'INNERTUBE_CLIENT_NAME');
    if (clientName === 'MWEB') return true;
    if (clientName === 'WEB') return false;
    const hostOrOrigin = String(win.location?.hostname || win.location?.origin || '');
    return hostOrOrigin.startsWith('m.') || hostOrOrigin.includes('://m.');
  }

  function buildFallbackContext() {
    const clientVersion = readYtcfgFast('INNERTUBE_CONTEXT_CLIENT_VERSION') || readYtcfgFast('INNERTUBE_CLIENT_VERSION');
    if (!clientVersion) return null;
    const clientName = readYtcfgFast('INNERTUBE_CLIENT_NAME') || (isMobileYouTube() ? 'MWEB' : 'WEB');
    const client = {
      clientName: String(clientName),
      clientVersion: String(clientVersion),
    };
    const hl = readYtcfgFast('HL');
    if (hl) client.hl = String(hl);
    const gl = readYtcfgFast('GL');
    if (gl) client.gl = String(gl);
    const visitorData = readYtcfgFast('VISITOR_DATA') || readYtcfgFast('EOM_VISITOR_DATA');
    if (visitorData) client.visitorData = String(visitorData);
    return { client };
  }

  function getContext() {
    return captured.context || readYtcfgFast('INNERTUBE_CONTEXT') || buildFallbackContext() || null;
  }

  function isLoggedIn() {
    return Boolean(readYtcfgFast('LOGGED_IN'));
  }

  function getApiUrl(endpoint, capturedUrl) {
    if (capturedUrl) {
      const cleanCaptured = sanitizeCapturedApiUrl(capturedUrl);
      if (cleanCaptured) return cleanCaptured;
    }
    const key = readYtcfgFast('INNERTUBE_API_KEY') || '';
    if (key !== lastApiKeyRaw) {
      lastApiKeyRaw = key;
      lastApiKeyEnc = key ? encodeURIComponent(key) : '';
      apiUrlCache.clear();
    }
    let url = apiUrlCache.get(endpoint);
    if (!url) {
      url = lastApiKeyEnc
        ? `/youtubei/v1/${endpoint}?key=${lastApiKeyEnc}&prettyPrint=false`
        : `/youtubei/v1/${endpoint}?prettyPrint=false`;
      if (apiUrlCache.size < 16) apiUrlCache.set(endpoint, url);
    }
    return url;
  }

  function buildAuthHeaders() {
    const src = captured.headers;
    const out = src ? { ...src, 'content-type': 'application/json' } : { 'content-type': 'application/json' };
    if (!out['x-youtube-client-name']) {
      const v = readYtcfgFast('INNERTUBE_CONTEXT_CLIENT_NAME');
      if (v !== undefined && v !== null) out['x-youtube-client-name'] = String(v);
    }
    if (!out['x-youtube-client-version']) {
      const v = readYtcfgFast('INNERTUBE_CONTEXT_CLIENT_VERSION');
      if (v) out['x-youtube-client-version'] = String(v);
    }
    if (!out['x-goog-eom-visitor-id']) {
      const v = readYtcfgFast('EOM_VISITOR_DATA');
      if (v) out['x-goog-eom-visitor-id'] = String(v);
    }
    if (out['x-goog-eom-visitor-id']) {
      delete out['x-goog-visitor-id'];
    } else if (!out['x-goog-visitor-id']) {
      const v = readYtcfgFast('VISITOR_DATA');
      if (v) out['x-goog-visitor-id'] = String(v);
    }
    const li = readYtcfgFast('LOGGED_IN');
    if (!out['x-youtube-bootstrap-logged-in'] && li !== undefined) {
      out['x-youtube-bootstrap-logged-in'] = li ? 'true' : 'false';
    }
    if (li) {
      if (!out['x-origin']) out['x-origin'] = win.location?.origin || 'https://www.youtube.com';
      if (!out['x-goog-authuser']) {
        const si = readYtcfgFast('SESSION_INDEX');
        out['x-goog-authuser'] = (si != null ? String(si).trim() : '') || '0';
      }
      if (!out['x-goog-pageid']) {
        const pid = readYtcfgFast('DELEGATED_SESSION_ID');
        const pidStr = pid != null ? String(pid).trim() : '';
        if (pidStr) out['x-goog-pageid'] = pidStr;
      }
    }
    return out;
  }

  function captureContext(parsed) {
    const c = parsed?.context;
    if (isObj(c) && !Array.isArray(c) && c.client?.clientScreen !== 'CHANNEL') {
      const graft = c.client?.mainAppWebInfo?.graftUrl;
      if (!(isStr(graft) && graft.includes('/shorts/') && captured.context)) captured.context = c;
    }
  }

  function captureHeaders(source) {
    if (!source) return;
    const loggedIn = isLoggedIn();
    if (lastHeaderCaptureAt > 0 && Date.now() - lastHeaderCaptureAt < 45_000) {
      const hdrs = captured.headers;
      if (loggedIn) {
        if (captured.hasAuth && authSource === 'captured' && hdrs && hdrs['x-goog-authuser']) {
          if (hdrs['x-goog-pageid']) return;
          const delegatedIdRaw = getYtcfgValue(win, 'DELEGATED_SESSION_ID');
          if (delegatedIdRaw === undefined || delegatedIdRaw === null || !String(delegatedIdRaw).trim()) return;
        }
      } else if (hdrs && hdrs['x-youtube-client-name'] && hdrs['x-youtube-client-version']) {
        return;
      }
    }
    if (isFn(source.next)) return;
    const out = captured.headers || {};
    const acceptHeader = (k, v) => {
      if (v === undefined || v === null) return;
      const lower = String(k).toLowerCase();
      if (!SAFE_YTI_HEADERS.has(lower)) return;
      const val = String(v).trim();
      if (!val) return;
      out[lower] = val;
      if (lower === 'authorization') {
        captured.hasAuth = true;
        authSource = 'captured';
        generatedAuthBackoffUntil = 0;
        lastHeaderCaptureAt = Date.now();
      }
    };

    forEachHeader(source, acceptHeader);
    if (Object.keys(out).length > 0) {
      captured.headers = out;
      if (!loggedIn && out['x-youtube-client-name'] && out['x-youtube-client-version']) {
        lastHeaderCaptureAt = Date.now();
      }
    }
  }

  function captureFromFetch(input, init) {
    const isStrInput = isStr(input);
    if (init && init.headers) captureHeaders(init.headers);
    else if (!isStrInput && input && input.headers) captureHeaders(input.headers);
  }

  function getAuthAgeMs() {
    return Date.now() - Math.max(lastHeaderCaptureAt, authGeneratedAt);
  }

  function isAuthStale() {
    return isLoggedIn() && (!captured.hasAuth || getAuthAgeMs() > 180_000);
  }

  function isAuthExpired() {
    return isLoggedIn() && (!captured.hasAuth || getAuthAgeMs() > 300_000);
  }

  function handleAuthRejected(status) {
    if (status !== 401 && status !== 403) return null;
    if (authSource === 'generated') {
      captured.hasAuth = false;
      authGeneratedAt = 0;
      authSource = '';
      authGeneratedWithUid = false;
      if (captured.headers) delete captured.headers.authorization;
      generatedAuthBackoffUntil = Date.now() + 60_000;
      return null;
    }
    if (authSource === 'captured' || captured.hasAuth || captured.headers?.authorization) {
      if (sapisidRefreshPromise) return sapisidRefreshPromise;
      captured.hasAuth = false;
      lastHeaderCaptureAt = 0;
      authSource = '';
      if (captured.headers) delete captured.headers.authorization;
      return refreshSapisidAuth({ force: true });
    }
    return isLoggedIn() ? refreshSapisidAuth({ force: true }) : null;
  }

  function refreshSapisidAuth({ force = false } = {}) {
    if (!isLoggedIn()) return null;
    if (Date.now() < generatedAuthBackoffUntil) return null;
    if (!force && captured.hasAuth) return null;
    if (sapisidRefreshPromise) return sapisidRefreshPromise;
    const subtle = win.crypto?.subtle || globalThis.crypto?.subtle;
    if (!subtle || !isFn(subtle.digest)) return null;
    let cookieStr = '';
    try { cookieStr = isStr(doc?.cookie) ? doc.cookie : ''; } catch { return null; }
    if (!cookieStr) return null;
    const entries = [];
    for (let i = 0; i < SAPISID_COOKIE_SPECS.length; i++) {
      const [scheme, re] = SAPISID_COOKIE_SPECS[i];
      const m = re.exec(cookieStr);
      if (m?.[1]) entries.push([scheme, m[1]]);
    }
    if (entries.length === 0) return null;
    const encoder = getTextEncoder();
    if (!encoder) return null;
    const origin = win.location?.origin || 'https://www.youtube.com';
    const rawUid = getYtcfgValue(win, 'USER_SESSION_ID');
    const uid = rawUid != null ? String(rawUid).trim() : '';
    const sec = Math.floor(Date.now() / 1000);
    const startCaptureAt = lastHeaderCaptureAt;
    const p = Promise.all(
      entries.map(([scheme, val]) => {
        const hashInput = uid ? `${uid} ${sec} ${val} ${origin}` : `${sec} ${val} ${origin}`;
        return Promise.resolve(subtle.digest('SHA-1', encoder.encode(hashInput))).then((buf) => {
          if (!buf) return null;
          const bytes = new Uint8Array(buf);
          let hex = '';
          for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
          return uid ? `${scheme} ${sec}_${hex}_u` : `${scheme} ${sec}_${hex}`;
        });
      })
    )
      .then((parts) => {
        if (lastHeaderCaptureAt > startCaptureAt) return true;
        const headerVal = parts.filter(Boolean).join(' ');
        if (!headerVal) return false;
        const out = captured.headers || {};
        out.authorization = headerVal;
        out['x-origin'] = origin;
        captured.headers = out;
        captured.hasAuth = true;
        authSource = 'generated';
        authGeneratedWithUid = Boolean(uid);
        authGeneratedAt = Date.now();
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (sapisidRefreshPromise === p) sapisidRefreshPromise = null;
      });
    sapisidRefreshPromise = p;
    return p;
  }

  let poSeenInStorage = null;
  let ytcfgWebPo = false;

  function readPoSeenInStorage() {
    if (poSeenInStorage !== null) return poSeenInStorage;
    try {
      poSeenInStorage = win.localStorage?.getItem?.(WT_PO_SEEN_STORAGE_KEY) === '1';
    } catch {
      poSeenInStorage = false;
    }
    return poSeenInStorage;
  }

  function hasPoTokenHint() {
    if (captured.hasSeenPoToken || readPoSeenInStorage()) return true;
    if (ytcfgWebPo) return true;
    if (wtDetectYtcfgWebPo(win)) {
      ytcfgWebPo = true;
      return true;
    }
    return false;
  }

  function clearPoSeenHint() {
    if (poSeenInStorage !== false) {
      poSeenInStorage = false;
      try { win.localStorage?.removeItem?.(WT_PO_SEEN_STORAGE_KEY); } catch {}
    }
    ytcfgWebPo = false;
  }

  function capturePoToken(sid) {
    if (isObj(sid) && isStr(sid.poToken) && sid.poToken) {
      captured.poToken = sid;
      captured.poTokenAt = Date.now();
      captured.hasSeenPoToken = true;
      if (poSeenInStorage !== true) {
        poSeenInStorage = true;
        try { win.localStorage?.setItem?.(WT_PO_SEEN_STORAGE_KEY, '1'); } catch {}
      }
    }
  }

  function getFreshPoToken() {
    if (!captured.poToken || Date.now() - captured.poTokenAt >= 600_000) return null;
    return captured.poToken;
  }

  function hasSeenPoToken() {
    return captured.hasSeenPoToken;
  }

  function captureSts(sts) {
    if ((typeof sts === 'number' && Number.isFinite(sts) && sts > 0) || (isStr(sts) && sts.length > 0)) {
      captured.sts = sts;
    }
  }

  function getSts() {
    return captured.sts;
  }

  function getAuthKey() {
    const loggedIn = readYtcfgFast('LOGGED_IN') ?? '';
    const sessionIdx = readYtcfgFast('SESSION_INDEX') ?? '';
    const delegatedId = readYtcfgFast('DELEGATED_SESSION_ID') ?? '';
    const hdrs = captured.headers;
    const authUser = hdrs?.['x-goog-authuser'] ?? '';
    const pageId = hdrs?.['x-goog-pageid'] ?? '';
    if (
      lastHistoryAuthKey &&
      loggedIn === lastAkLoggedIn &&
      sessionIdx === lastAkSessionIdx &&
      delegatedId === lastAkDelegatedId &&
      authUser === lastAkAuthUser &&
      pageId === lastAkPageId
    ) {
      return lastHistoryAuthKey;
    }
    const key = `${loggedIn}:${sessionIdx}:${delegatedId}:${authUser}:${pageId}`;
    if (lastHistoryAuthKey && lastHistoryAuthKey !== key) {
      captured.poToken = null;
      captured.poTokenAt = 0;
      captured.hasSeenPoToken = false;
      onAuthKeyChanged();
    }
    lastAkLoggedIn = loggedIn;
    lastAkSessionIdx = sessionIdx;
    lastAkDelegatedId = delegatedId;
    lastAkAuthUser = authUser;
    lastAkPageId = pageId;
    lastHistoryAuthKey = key;
    return key;
  }

  function warmAuth() {
    if (!config.enabled || !isLoggedIn()) return;
    const rawUid = getYtcfgValue(win, 'USER_SESSION_ID');
    const hasUid = rawUid !== undefined && rawUid !== null && String(rawUid).trim().length > 0;
    if (captured.hasAuth) {
      if (hasUid && authSource === 'generated' && !authGeneratedWithUid) {
        refreshSapisidAuth({ force: true });
      }
      return;
    }
    if (hasUid || (doc?.readyState !== 'loading' && getYtcfgValue(win, 'INNERTUBE_CONTEXT') !== undefined)) {
      refreshSapisidAuth();
    }
  }

  return {
    captured,
    getTextDecoder,
    getTextEncoder,
    isMobileYouTube,
    getContext,
    isLoggedIn,
    getApiUrl,
    buildAuthHeaders,
    captureContext,
    captureHeaders,
    captureFromFetch,
    getAuthAgeMs,
    isAuthStale,
    isAuthExpired,
    handleAuthRejected,
    refreshSapisidAuth,
    capturePoToken,
    getFreshPoToken,
    hasSeenPoToken,
    hasPoTokenHint,
    clearPoSeenHint,
    captureSts,
    getSts,
    getAuthKey,
    warmAuth,
  };
}
