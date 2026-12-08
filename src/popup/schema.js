'use strict';

const ext = globalThis.browser || globalThis.chrome;
const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';

/* @ytho-strip-start */
const FALLBACK_DEFAULT_CONFIG = Object.freeze({
  configVersion: 11,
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
  codecPolicy: 'auto',
  autoDiscardBackgroundTabs: false,
  autoDiscardMinutes: 20,
  cdnPreconnect: true,
  apiResponseCache: true,
  speculativePrefetch: false,
  disableRipples: true,
  disableHeavyTransitions: true,
  fastFullscreen: true,
  warpWatchPrefetch: true,
  warpBrowsePrefetch: true,
  fastPointerNavigation: true,
  warpCommentsPrefetch: true,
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
  { id: 'sponsor', label: 'Sponsor' },
  { id: 'selfpromo', label: 'Auto-promo' },
  { id: 'interaction', label: 'Interaction' },
  { id: 'intro', label: 'Intro' },
  { id: 'outro', label: 'Outro' },
  { id: 'music_offtopic', label: 'Hors-sujet' },
  { id: 'preview', label: 'Aperçu' },
  { id: 'filler', label: 'Remplissage' },
];

const SPONSORBLOCK_CATEGORY_SET = new Set(SPONSORBLOCK_CATEGORIES.map((c) => c.id));
const AUTO_DISCARD_PRESETS = [10, 15, 20, 30, 60];
const LIVE_POLL_INTERVAL_MS = 1500;

const ESSENTIAL_ITEMS = [
  {
    key: 'proactiveAdShield',
    title: 'Bouclier anti-blocage',
    desc: 'Évite les faux chargements et accélère le seek',
  },
  {
    key: 'sponsorBlock',
    title: 'SponsorBlock',
    desc: 'Passe automatiquement les sponsors et intros',
  },
  {
    key: 'flashbangDefender',
    title: 'Flash Bang Defender',
    desc: 'Adoucit les écrans blancs sur la vidéo',
  },
  {
    key: 'cleanMenus',
    title: 'Menus épurés',
    desc: 'Allège la barre latérale et le menu compte',
  },
];

const ADVANCED_GROUPS = [
  {
    id: 'speed',
    title: 'Vitesse & Navigation',
    defaultOpen: true,
    items: [
      {
        key: 'warpWatchPrefetch',
        title: 'Préchargement vidéo instantané',
        desc: 'Prépare les données vidéo dès le survol',
      },
      {
        key: 'warpBrowsePrefetch',
        title: 'Préchargement des pages',
        desc: 'Accélère l’ouverture des chaînes et flux',
      },
      {
        key: 'fastPointerNavigation',
        title: 'Clic rapide (pointerdown)',
        desc: 'Lance la navigation dès l’appui sur le clic',
      },
      {
        key: 'warpCommentsPrefetch',
        title: 'Préchargement des commentaires',
        desc: 'Charge les commentaires en arrière-plan',
      },
      {
        key: 'warpHydrationBoost',
        title: 'Affichage rapide des commentaires',
        desc: 'Priorise le rendu des commentaires sur la page',
      },
      {
        key: 'instantWatchPaint',
        title: 'Rendu immédiat autour de la vidéo',
        desc: 'Affiche l’interface vidéo sans délai inutile',
      },
      {
        key: 'fastFullscreen',
        title: 'Plein écran direct',
        desc: 'Supprime le délai d’entrée en plein écran',
      },
      {
        key: 'trimWatchPayload',
        title: 'Allègement des réponses vidéo',
        desc: 'Filtre les données superflues avant affichage',
      },
      {
        key: 'apiResponseCache',
        title: 'Cache API court terme',
        desc: 'Évite de re-télécharger les mêmes menus',
      },
      {
        key: 'speculativePrefetch',
        title: 'Préchargement HTML complet',
        desc: 'Anticipe la page entière si la mémoire est libre',
      },
    ],
  },
  {
    id: 'memory',
    title: 'Mémoire & Lecteur',
    defaultOpen: false,
    items: [
      {
        key: 'disableRipples',
        title: 'Désactiver les effets d’onde',
        desc: 'Supprime les animations ripple sur les boutons',
      },
      {
        key: 'disableAmbientMode',
        title: 'Désactiver le mode Ambiant',
        desc: 'Coupe le halo lumineux autour du lecteur',
      },
      {
        key: 'disableLottieAnimations',
        title: 'Désactiver les animations Lottie',
        desc: 'Allège les icônes animées et effets SVG',
      },
      {
        key: 'reduceBlurFilters',
        title: 'Réduire les effets de flou',
        desc: 'Supprime les flous GPU sur menus et overlays',
      },
      {
        key: 'disableHeavyTransitions',
        title: 'Alléger les transitions UI',
        desc: 'Supprime les transitions coûteuses de l’interface',
      },
      {
        key: 'offloadOffscreenImages',
        title: 'Décharger miniatures hors écran',
        desc: 'Libère la RAM des images non visibles',
      },
      {
        key: 'pruneLiveChat',
        title: 'Limiter le chat en direct',
        desc: 'Garde un nombre raisonnable de messages DOM',
      },
      {
        key: 'trimMediaBuffer',
        title: 'Purger le tampon vidéo passé',
        desc: 'Libère la mémoire déjà lue dans le lecteur',
      },
      {
        key: 'smartSpaHeapReset',
        title: 'Nettoyage mémoire automatique',
        desc: 'Réinitialise la page si la RAM grimpe trop',
      },
    ],
  },
  {
    id: 'privacy',
    title: 'Confidentialité & Onglets',
    defaultOpen: false,
    items: [
      {
        key: 'silenceTelemetry',
        title: 'Couper la télémétrie YouTube',
        desc: 'Bloque les envois de statistiques en arrière-plan',
      },
      {
        key: 'autoDiscardBackgroundTabs',
        title: 'Veille des onglets inactifs',
        desc: 'Suspend les onglets YouTube inutilisés',
      },
    ],
  },
];

function cloneDefaultConfig() {
  const base = { ...DEFAULT_POPUP_CONFIG };
  base.sponsorBlockCategories = Array.isArray(DEFAULT_POPUP_CONFIG.sponsorBlockCategories)
    ? [...DEFAULT_POPUP_CONFIG.sponsorBlockCategories]
    : ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic'];
  return base;
}

function normalizeCategories(raw) {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_POPUP_CONFIG.sponsorBlockCategories];
  }
  const seen = new Set();
  for (const item of raw) {
    if (typeof item === 'string' && SPONSORBLOCK_CATEGORY_SET.has(item)) {
      seen.add(item);
    }
  }
  if (seen.size === 0) {
    return [...DEFAULT_POPUP_CONFIG.sponsorBlockCategories];
  }
  return SPONSORBLOCK_CATEGORIES.map((c) => c.id).filter((id) => seen.has(id));
}

function clampAutoDiscardMinutes(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_POPUP_CONFIG.autoDiscardMinutes;
  return Math.min(240, Math.max(2, Math.round(n)));
}
