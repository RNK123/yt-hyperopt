'use strict';

const ext = globalThis.browser || globalThis.chrome;
const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';

/* @ytho-strip-start */
const FALLBACK_DEFAULT_CONFIG = Object.freeze({
  configVersion: 12, enabled: true, patchYtcfg: true, disableAmbientMode: true, disableLottieAnimations: true,
  timerScheduler: true, coalesceVisibleTimeouts: false, backgroundIntervalFloorMs: 1000, resizeLoopGuard: true,
  cssContainment: true, reduceBlurFilters: true, offloadOffscreenImages: true, imageOffloadMarginPx: 900,
  pruneLiveChat: true, maxLiveChatMessages: 120, silenceTelemetry: true, smartSpaHeapReset: true,
  spaNavResetThreshold: 75, domNodeResetThreshold: 55000, trimMediaBuffer: true, keepPastBufferSeconds: 30,
  codecPolicy: 'auto', autoDiscardBackgroundTabs: false, autoDiscardMinutes: 20, cdnPreconnect: true,
  apiResponseCache: false, speculativePrefetch: false, disableRipples: true, disableHeavyTransitions: true,
  fastFullscreen: true, warpWatchPrefetch: true, warpBrowsePrefetch: true, fastPointerNavigation: false,
  warpCommentsPrefetch: false, warpImagePrewarm: false, warpHydrationBoost: false, boostIdleCallbacks: false,
  instantWatchPaint: true, trimWatchPayload: true, cleanMenus: true, maxInitialSidebarItems: 12,
  proactiveAdShield: true, sponsorBlock: true,
  sponsorBlockCategories: Object.freeze(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic']),
  flashbangDefender: true, flashbangBrightness: 55, flashbangContrast: 100, jsHeapResetMB: 1200,
  elementPoolCap: 40, maxInlinePreviewPlayers: 1,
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

const SPONSORBLOCK_CATEGORY_SET = new Set(SPONSORBLOCK_CATEGORIES.map((c) => c[0]));
const AUTO_DISCARD_PRESETS = [10, 15, 20, 30, 60];
const LIVE_POLL_INTERVAL_MS = 1500;

const ESSENTIAL_ITEMS = [
  ['proactiveAdShield', 'Bouclier anti-blocage', 'Évite les faux chargements et accélère le seek'],
  ['sponsorBlock', 'SponsorBlock', 'Passe automatiquement les sponsors et intros'],
  ['flashbangDefender', 'Flash Bang Defender', 'Adoucit les écrans blancs sur la vidéo'],
  ['cleanMenus', 'Menus épurés', 'Allège la barre latérale et le menu compte'],
];

const ADVANCED_GROUPS = [
  ['speed', 'Vitesse & Navigation', true, [
    ['warpWatchPrefetch', 'Démarrage vidéo au clic', 'Prépare la vidéo dès le clic confirmé (zéro survol inutile)'],
    ['warpBrowsePrefetch', 'Navigation rapide des pages', 'Prépare chaînes et flux dès le clic confirmé'],
    ['fastPointerNavigation', 'Clic rapide (pointerdown)', 'Lance la navigation dès l’appui sur le clic'],
    ['warpCommentsPrefetch', 'Préchargement des commentaires', 'Charge les commentaires en arrière-plan'],
    ['warpHydrationBoost', 'Affichage rapide des commentaires', 'Priorise le rendu des commentaires sur la page'],
    ['instantWatchPaint', 'Rendu immédiat autour de la vidéo', 'Affiche l’interface vidéo sans délai inutile'],
    ['fastFullscreen', 'Plein écran direct', 'Supprime le délai d’entrée en plein écran'],
    ['trimWatchPayload', 'Allègement des réponses vidéo', 'Filtre les données superflues avant affichage'],
    ['apiResponseCache', 'Cache API court terme', 'Évite de re-télécharger les mêmes menus'],
    ['speculativePrefetch', 'Préchargement HTML complet', 'Anticipe la page entière si la mémoire est libre'],
  ]],
  ['memory', 'Mémoire & Lecteur', false, [
    ['disableRipples', 'Désactiver les effets d’onde', 'Supprime les animations ripple sur les boutons'],
    ['disableAmbientMode', 'Désactiver le mode Ambiant', 'Coupe le halo lumineux autour du lecteur'],
    ['disableLottieAnimations', 'Désactiver les animations Lottie', 'Allège les icônes animées et effets SVG'],
    ['reduceBlurFilters', 'Réduire les effets de flou', 'Supprime les flous GPU sur menus et overlays'],
    ['disableHeavyTransitions', 'Alléger les transitions UI', 'Supprime les transitions coûteuses de l’interface'],
    ['offloadOffscreenImages', 'Décharger miniatures hors écran', 'Libère la RAM des images non visibles'],
    ['pruneLiveChat', 'Limiter le chat en direct', 'Garde un nombre raisonnable de messages DOM'],
    ['trimMediaBuffer', 'Purger le tampon vidéo passé', 'Libère la mémoire déjà lue dans le lecteur'],
    ['smartSpaHeapReset', 'Nettoyage mémoire automatique', 'Réinitialise la page si la RAM grimpe trop'],
  ]],
  ['privacy', 'Confidentialité & Onglets', false, [
    ['silenceTelemetry', 'Couper la télémétrie YouTube', 'Bloque les envois de statistiques en arrière-plan'],
    ['autoDiscardBackgroundTabs', 'Veille des onglets inactifs', 'Suspend les onglets YouTube inutilisés'],
  ]],
];

function filterOrderedCategories(set) {
  return SPONSORBLOCK_CATEGORIES.map((c) => c[0]).filter((id) => set.has(id));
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
