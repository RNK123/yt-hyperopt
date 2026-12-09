export const STORAGE_KEY = '__yt_hyperopt_cfg_v1';
export const CURRENT_CONFIG_VERSION = 14;

export const DEFAULT_CONFIG = Object.freeze({
  configVersion: CURRENT_CONFIG_VERSION,
  enabled: true,
  patchYtcfg: true,
  disableAmbientMode: true,
  disableLottieAnimations: true,
  timerScheduler: true,
  coalesceVisibleTimeouts: false,
  backgroundIntervalFloorMs: 1000,
  resizeLoopGuard: true,
  cssContainment: true,
  reduceBlurFilters: true,
  offloadOffscreenImages: true,
  imageOffloadMarginPx: 900,
  pruneLiveChat: true,
  maxLiveChatMessages: 120,
  silenceTelemetry: true,
  smartSpaHeapReset: true,
  spaNavResetThreshold: 75,
  domNodeResetThreshold: 55000,
  trimMediaBuffer: true,
  keepPastBufferSeconds: 30,
  codecPolicy: 'auto', // 'auto' | 'blockAV1' | 'forceH264'
  autoDiscardBackgroundTabs: false,
  autoDiscardMinutes: 20,
  cdnPreconnect: true,
  apiResponseCache: false,
  speculativePrefetch: false,
  disableRipples: true,
  disableHeavyTransitions: true,
  fastFullscreen: false,
  warpWatchPrefetch: true,
  warpBrowsePrefetch: true,
  fastPointerNavigation: false,
  warpCommentsPrefetch: false,
  warpImagePrewarm: false,
  warpHydrationBoost: true,
  boostIdleCallbacks: false,
  instantWatchPaint: true,
  trimWatchPayload: true,
  cleanMenus: true,
  maxInitialSidebarItems: 12,
  proactiveAdShield: true,
  sponsorBlock: true,
  sponsorBlockCategories: Object.freeze(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic']),
  flashbangDefender: true,
  flashbangBrightness: 55,
  flashbangContrast: 100,
  jsHeapResetMB: 1200,
  elementPoolCap: 40,
  maxInlinePreviewPlayers: 1,
});

const SB_CATEGORIES = new Set([
  'sponsor',
  'selfpromo',
  'interaction',
  'intro',
  'outro',
  'music_offtopic',
  'preview',
  'filler',
]);

const CODEC_POLICIES = new Set(['auto', 'blockAV1', 'forceH264']);

const INT_BOUNDS = [
  ['configVersion', 0, 1000],
  ['backgroundIntervalFloorMs', 250, 10000],
  ['imageOffloadMarginPx', 200, 4000],
  ['maxLiveChatMessages', 30, 500],
  ['spaNavResetThreshold', 0, 100],
  ['domNodeResetThreshold', 0, 100000],
  ['keepPastBufferSeconds', 20, 300],
  ['autoDiscardMinutes', 2, 240],
  ['maxInitialSidebarItems', 6, 40],
  ['flashbangBrightness', 20, 95],
  ['flashbangContrast', 80, 130],
  ['jsHeapResetMB', 0, 4096],
  ['elementPoolCap', 0, 75],
  ['maxInlinePreviewPlayers', 1, 12],
];

const KEY_SPECS = Object.create(null);
for (const key of Object.keys(DEFAULT_CONFIG)) {
  if (typeof DEFAULT_CONFIG[key] === 'boolean') KEY_SPECS[key] = true;
}
for (let i = 0; i < INT_BOUNDS.length; i++) {
  KEY_SPECS[INT_BOUNDS[i][0]] = INT_BOUNDS[i];
}

function cloneDefaultConfig() {
  return {
    ...DEFAULT_CONFIG,
    sponsorBlockCategories: [...DEFAULT_CONFIG.sponsorBlockCategories],
  };
}

function clampInt(val, min, max, fallback) {
  if (val === undefined || val === null) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const r = Math.round(n);
  return r < min ? min : r > max ? max : r;
}

export function sanitizeConfig(raw) {
  const out = cloneDefaultConfig();
  if (!raw || typeof raw !== 'object') return out;

  for (const key in raw) {
    const spec = KEY_SPECS[key];
    if (spec === undefined) continue;
    const val = raw[key];
    if (spec === true) {
      if (typeof val === 'boolean') out[key] = val;
    } else if (val !== undefined) {
      out[key] = clampInt(val, spec[1], spec[2], DEFAULT_CONFIG[key]);
    }
  }

  const rawCats = raw.sponsorBlockCategories;
  if (Array.isArray(rawCats) && rawCats.length > 0) {
    const filtered = [];
    for (let i = 0; i < rawCats.length; i++) {
      const c = rawCats[i];
      if (typeof c === 'string' && SB_CATEGORIES.has(c) && !filtered.includes(c)) filtered.push(c);
    }
    if (filtered.length > 0) out.sponsorBlockCategories = filtered;
  }

  if (CODEC_POLICIES.has(raw.codecPolicy)) {
    out.codecPolicy = raw.codecPolicy;
  }

  return out;
}

export function migrateConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return sanitizeConfig(raw);
  }
  const ver = Number(raw.configVersion) || 0;
  if (ver >= CURRENT_CONFIG_VERSION) {
    return sanitizeConfig(raw);
  }
  const next = { ...raw };
  for (const [k, maxLegacy] of [['spaNavResetThreshold', 35], ['domNodeResetThreshold', 30000], ['jsHeapResetMB', 700]]) {
    const v = Number(next[k]);
    if (v > 0 && v <= maxLegacy) next[k] = DEFAULT_CONFIG[k];
  }
  const poolCap = Number(next.elementPoolCap);
  if (poolCap > 0 && (poolCap <= 20 || (ver < 10 && poolCap === 75))) next.elementPoolCap = DEFAULT_CONFIG.elementPoolCap;
  if (ver < 10 && Number(next.keepPastBufferSeconds) === 60) next.keepPastBufferSeconds = DEFAULT_CONFIG.keepPastBufferSeconds;
  if (ver < 10 && Number(next.imageOffloadMarginPx) === 1400) next.imageOffloadMarginPx = DEFAULT_CONFIG.imageOffloadMarginPx;
  if (next.speculativePrefetch === true) next.speculativePrefetch = false;
  if (next.warpImagePrewarm === true) next.warpImagePrewarm = false;
  if (ver < 12) {
    next.apiResponseCache = false;
    next.fastPointerNavigation = false;
    next.warpCommentsPrefetch = false;
  }
  if (ver === 12 && next.warpHydrationBoost === false) {
    next.warpHydrationBoost = true;
  }
  if (ver < 14) {
    next.fastFullscreen = false;
  }
  next.configVersion = CURRENT_CONFIG_VERSION;
  return sanitizeConfig(next);
}

export function loadConfig(storage) {
  try {
    if (!storage || typeof storage.getItem !== 'function') {
      return cloneDefaultConfig();
    }
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return cloneDefaultConfig();
    const parsed = JSON.parse(raw);
    const migrated = migrateConfig(parsed);
    if ((Number(parsed?.configVersion) || 0) < CURRENT_CONFIG_VERSION) {
      saveConfig(migrated, storage);
    }
    return migrated;
  } catch {
    return cloneDefaultConfig();
  }
}

export function saveConfig(cfg, storage) {
  try {
    if (!storage || typeof storage.setItem !== 'function') return false;
    storage.setItem(STORAGE_KEY, JSON.stringify(sanitizeConfig(cfg)));
    return true;
  } catch {
    return false;
  }
}
