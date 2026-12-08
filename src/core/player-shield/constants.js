export const SHIELD_PARAM_FIRST = 'eAFgAQ';
export const SHIELD_PARAM_SECOND = '8AUB';
export const SHIELD_SKIP_PARAM_PREFIX = 'YAHI';
export const SHIELD_CHANNEL_SCREEN = 'CHANNEL';
export const SHIELD_GENUINE_ERROR_LINK = '//support.google.com/youtube/answer/2802245';
export const SHIELD_UBO_UA_TAG_RE = /;\s*(?:channel|oaeb|eafg|yaf4)\b/i;
export const SHIELD_UBO_UA_TAG_G_RE = /;\s*(?:channel|oaeb|eafg|yaf4)\b/gi;
export const SHIELD_MAX_TRACKED_VIDEOS = 32;
export const SHIELD_RELOAD_COOLDOWN_MS = 250;
export const SHIELD_COLD_PROBE_TIMEOUT_MS = 2500;
export const SHIELD_MAX_SABR_CHECKS = 12;
export const SHIELD_PLAYER_WAIT_TIMEOUT_MS = 10000;
export const SHIELD_PLAYER_POLL_FAST_MS = 16;
export const SHIELD_PLAYER_POLL_FAST_WINDOW_MS = 500;
export const SHIELD_PLAYER_POLL_MS = 50;
export const SHIELD_STALL_UNPATCHED_MS = 2000;
export const SHIELD_STALL_PATCHED_MS = 1500;
export const SHIELD_SEEK_STALL_MS = 2000;
export const SHIELD_POST_PATCH_SEEK_STALL_MS = 4000;

export const SHIELD_AD_KEYS = ['adPlacements', 'adSlots', 'playerAds'];

export const SHIELD_PRESERVE_STATUSES = new Set([
  'LOGIN_REQUIRED',
  'CONTENT_CHECK_REQUIRED',
  'LIVE_STREAM_OFFLINE',
]);

export const SHIELD_INTERRUPTION_RE =
  /^(?:votre lecteur se bloque|des interruptions|experiencing interruptions|experiencing playback issues|having trouble playing|возникли неполадки|film nie odtwarza si[eę] p[łl]ynnie|wiedergabe unterbrochen|st[öo]rungen bei der wiedergabe|¿tienes interrupciones|interrupciones en la reproducci[oó]n|kesintiler mi ya[sş][ıi]yorsun|interruzioni nella riproduzione|está sofrendo interrupções|재생이 중단)/i;

export const SHIELD_DEFAULT_RATES = Object.freeze([
  Object.freeze({ label: '1.0', value: 100, isPremiumUpsell: false, priority: 5 }),
  Object.freeze({ label: '1.25', value: 125, isPremiumUpsell: false, priority: 2 }),
  Object.freeze({ label: '1.5', value: 150, isPremiumUpsell: false, priority: 3 }),
  Object.freeze({ label: '1.75', value: 175, isPremiumUpsell: false, priority: 0 }),
  Object.freeze({ label: '2.0', value: 200, isPremiumUpsell: false, priority: 4 }),
]);

export const hasOwn =
  typeof Object.hasOwn === 'function'
    ? Object.hasOwn
    : (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function readBackoffResult(obj) {
  let hasKey = false;
  try {
    hasKey = hasOwn(obj, 'backoffTimeMs');
  } catch {
    return null;
  }
  if (!hasKey) return null;
  let active = false;
  try {
    const val = obj.backoffTimeMs;
    if (val !== undefined && val !== null && val !== false) {
      const num = typeof val === 'number' ? val : Number(val);
      active = Number.isFinite(num) && num > 0;
    }
  } catch {
    return { found: true, hasBackoff: false };
  }
  return { found: true, hasBackoff: active };
}

export function stripUboUaTag(ua) {
  if (typeof ua !== 'string' || !SHIELD_UBO_UA_TAG_RE.test(ua)) return ua;
  return ua.replace(SHIELD_UBO_UA_TAG_G_RE, '');
}

export function extractVideoIdFromPayload(payload) {
  const direct = payload?.videoId;
  if (typeof direct === 'string' && direct) return direct;
  const nested = payload?.playerRequest?.videoId;
  if (typeof nested === 'string' && nested) return nested;
  return null;
}

export function isPreservedPlayerResponse(pr) {
  const ps = pr?.playabilityStatus;
  return Boolean(
    ps && (SHIELD_PRESERVE_STATUSES.has(ps.status) || ps.errorScreen?.playerCaptchaViewModel)
  );
}
