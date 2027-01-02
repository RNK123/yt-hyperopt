'use strict';

const ext = globalThis.browser || globalThis.chrome;
const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';

/* @ytho-strip-start */
const FALLBACK_DEFAULT_CONFIG = Object.freeze({
  configVersion: 17, enabled: true, patchYtcfg: true, disableAmbientMode: true, disableLottieAnimations: true,
  timerScheduler: true, backgroundIntervalFloorMs: 1000, resizeLoopGuard: true,
  cssContainment: true, reduceBlurFilters: true, offloadOffscreenImages: true, imageOffloadMarginPx: 1200,
  pruneLiveChat: true, maxLiveChatMessages: 80, silenceTelemetry: true, smartSpaHeapReset: true,
  spaNavResetThreshold: 55, domNodeResetThreshold: 38000, trimMediaBuffer: true, keepPastBufferSeconds: 15,
  codecPolicy: 'auto', autoDiscardBackgroundTabs: false, autoDiscardMinutes: 20, cdnPreconnect: true,
  disableRipples: true, disableHeavyTransitions: true,
  warpWatchPrefetch: true, warpBrowsePrefetch: true, warpHydrationBoost: true,
  instantWatchPaint: true, predictiveWatchUi: false, trimWatchPayload: true, hideInfoPanels: true, cleanMenus: true, maxInitialSidebarItems: 10,
  proactiveAdShield: true, sponsorBlock: true,
  sponsorBlockCategories: Object.freeze(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic']),
  flashbangDefender: true, flashbangBrightness: 55, flashbangContrast: 100, disableAutoTranslateTitles: true,
  jsHeapResetMB: 850, elementPoolCap: 16, maxInlinePreviewPlayers: 0, hideLowViewRecs: false, minRecViews: 500,
});
/* @ytho-strip-end */

const SHARED_CONFIG_API =
  globalThis.__YTHO_CONFIG__ && typeof globalThis.__YTHO_CONFIG__ === 'object'
    ? globalThis.__YTHO_CONFIG__
    : null;

const DEFAULT_POPUP_CONFIG =
  SHARED_CONFIG_API?.DEFAULT_CONFIG && typeof SHARED_CONFIG_API.DEFAULT_CONFIG === 'object'
    ? SHARED_CONFIG_API.DEFAULT_CONFIG
    : typeof FALLBACK_DEFAULT_CONFIG !== 'undefined'
      ? FALLBACK_DEFAULT_CONFIG
      : {};

const SPONSORBLOCK_CATEGORIES = [
  ['sponsor', 'Sponsor'], ['selfpromo', 'Auto-promo'], ['interaction', 'Interaction'], ['intro', 'Intro'],
  ['outro', 'Outro'], ['music_offtopic', 'Hors-sujet'], ['preview', 'Aperçu'], ['filler', 'Remplissage'],
];

const SPONSORBLOCK_CATEGORY_IDS = SPONSORBLOCK_CATEGORIES.map((c) => c[0]);
const SPONSORBLOCK_CATEGORY_SET = new Set(SPONSORBLOCK_CATEGORY_IDS);
const AUTO_DISCARD_PRESETS = [10, 15, 20, 30, 60];
const MIN_REC_VIEWS_PRESETS = [100, 250, 500, 1000, 5000, 10000];
const LIVE_POLL_INTERVAL_MS = 1500;

const ESSENTIAL_ITEMS = [
  ['proactiveAdShield', 'Bouclier anti-blocage', 'Évite les faux chargements et accélère le seek'],
  ['sponsorBlock', 'SponsorBlock', 'Passe automatiquement les sponsors et intros'],
  ['flashbangDefender', 'Flash Bang Defender', 'Adoucit les écrans blancs sur la vidéo'],
  ['disableAutoTranslateTitles', 'Titres originaux', 'Désactive la traduction automatique des titres'],
  ['cleanMenus', 'Menus épurés', 'Allège la barre latérale et le menu compte'],
];

const ADVANCED_GROUPS = [
  ['speed', 'Vitesse & Navigation', true, [
    ['instantWatchPaint', 'Rendu immédiat de la page', 'Affiche les pages sans animations ni délais superflus'],
    ['trimWatchPayload', 'Allègement des réponses JSON', 'Élimine les blocs publicitaires et données inutiles'],
    ['warpWatchPrefetch', 'Amorçage vidéo au clic', 'Lance la vidéo dès le clic confirmé (zéro préchargement au survol)'],
    ['warpBrowsePrefetch', 'Amorçage pages au clic', 'Lance la page ou recherche dès le clic confirmé (zéro survol)'],
  ]],
  ['ui', 'Interface & Effets', false, [
    ['disableAmbientMode', 'Couper le mode Ambiant', 'Supprime le halo lumineux autour du lecteur'],
    ['reduceBlurFilters', 'Réduire les effets de flou', 'Supprime les flous GPU sur menus et overlays'],
    ['disableHeavyTransitions', 'Alléger les transitions UI', 'Supprime les transitions coûteuses de l’interface'],
    ['disableRipples', 'Couper les effets d’onde', 'Supprime les animations ripple sur les boutons'],
    ['disableLottieAnimations', 'Couper les animations Lottie', 'Allège les icônes animées et effets SVG'],
    ['hideLowViewRecs', 'Masquer vidéos peu vues', 'Filtre les recommandations à très peu de vues (Accueil, colonne droite et Shorts)'],
    ['hideInfoPanels', 'Masquer les encarts d’information', 'Supprime les encarts info, clarifications et panneaux de connaissance'],
  ]],
  ['memory', 'Mémoire & Lecteur', false, [
    ['offloadOffscreenImages', 'Décharger miniatures hors écran', 'Libère la RAM des images non visibles'],
    ['pruneLiveChat', 'Limiter le chat en direct', 'Plafonne le nombre de messages DOM du chat'],
    ['trimMediaBuffer', 'Purger le tampon vidéo passé', 'Libère la mémoire déjà lue dans le lecteur'],
    ['smartSpaHeapReset', 'Nettoyage mémoire auto', 'Réinitialise la page si la RAM grimpe trop'],
  ]],
  ['privacy', 'Confidentialité & Onglets', false, [
    ['silenceTelemetry', 'Couper la télémétrie YouTube', 'Bloque les envois de statistiques en arrière-plan'],
    ['autoDiscardBackgroundTabs', 'Veille des onglets inactifs', 'Suspend les onglets YouTube inutilisés'],
  ]],
];

function filterOrderedCategories(set) {
  return SPONSORBLOCK_CATEGORY_IDS.filter((id) => set.has(id));
}

function cloneDefaultConfig() {
  const base = { ...DEFAULT_POPUP_CONFIG };
  base.sponsorBlockCategories = Array.isArray(DEFAULT_POPUP_CONFIG.sponsorBlockCategories)
    ? [...DEFAULT_POPUP_CONFIG.sponsorBlockCategories]
    : ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic'];
  return base;
}

function normalizeCategories(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_POPUP_CONFIG.sponsorBlockCategories];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item === 'string' && SPONSORBLOCK_CATEGORY_SET.has(item)) seen.add(item);
  }
  return seen.size === 0 ? [...DEFAULT_POPUP_CONFIG.sponsorBlockCategories] : filterOrderedCategories(seen);
}

function clampAutoDiscardMinutes(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_POPUP_CONFIG.autoDiscardMinutes;
  return Math.min(240, Math.max(2, Math.round(n)));
}

function clampMinRecViews(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_POPUP_CONFIG.minRecViews ?? 500;
  return Math.min(100000, Math.max(50, Math.round(n)));
}

function formatMinRecViewsLabel(views) {
  return views >= 1000 && views % 1000 === 0 ? `< ${views / 1000} k vues` : `< ${views} vues`;
}

function isConfigShallowEqual(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(b);
  if (Object.keys(a).length !== keys.length) return false;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const va = a[k];
    const vb = b[k];
    if (k === 'sponsorBlockCategories') {
      const ca = normalizeCategories(va);
      const cb = normalizeCategories(vb);
      if (ca.length !== cb.length) return false;
      for (let j = 0; j < ca.length; j += 1) {
        if (ca[j] !== cb[j]) return false;
      }
      continue;
    }
    if (k === 'autoDiscardMinutes') {
      if (clampAutoDiscardMinutes(va) !== clampAutoDiscardMinutes(vb)) return false;
      continue;
    }
    if (k === 'minRecViews') {
      if (clampMinRecViews(va) !== clampMinRecViews(vb)) return false;
      continue;
    }
    if (va !== vb) return false;
  }
  return true;
}
