'use strict';

const ext = globalThis.browser || globalThis.chrome;
const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';

/* @ytho-strip-start */
const FALLBACK_DEFAULT_CONFIG = Object.freeze({
  configVersion: 10,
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
  spaNavResetThreshold: 35,
  domNodeResetThreshold: 30000,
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

// DOM references (all present in popup.html)
const toggleEnabled = document.getElementById('toggle-enabled');
const statusPill = document.getElementById('status-pill');
const statusText = document.getElementById('status-text');

const tabEssential = document.getElementById('tab-essential');
const tabAdvanced = document.getElementById('tab-advanced');
const panelEssential = document.getElementById('panel-essential');
const panelAdvanced = document.getElementById('panel-advanced');

const mainContent = document.getElementById('main-content');
const inactiveBanner = document.getElementById('inactive-banner');
const kpiStrip = document.getElementById('kpi-strip');
const kpiMemVal = document.getElementById('kpi-mem-val');
const kpiMemSub = document.getElementById('kpi-mem-sub');
const kpiSbVal = document.getElementById('kpi-sb-val');
const kpiSbSub = document.getElementById('kpi-sb-sub');
const kpiBoostVal = document.getElementById('kpi-boost-val');
const kpiBoostSub = document.getElementById('kpi-boost-sub');

const essentialList = document.getElementById('essential-list');
const sbCategoriesEl = document.getElementById('sb-categories');
const sbCategoriesGrid = document.getElementById('sb-categories-grid');
const sbCatHint = document.getElementById('sb-cat-hint');
const fbSliders = document.getElementById('fb-sliders');
const fbBright = document.getElementById('fb-bright');
const fbBrightVal = document.getElementById('fb-bright-val');
const fbContrast = document.getElementById('fb-contrast');
const fbContrastVal = document.getElementById('fb-contrast-val');

const codecSelect = document.getElementById('codec-select');
const advancedGroupsEl = document.getElementById('advanced-groups');
const statsBox = document.getElementById('stats-box');
const btnReset = document.getElementById('btn-reset');
const btnPurge = document.getElementById('btn-purge');
const btnReload = document.getElementById('btn-reload');

// Dynamically created control references
let sbCatToggleBtn = null;
let sbCatCountEl = null;
let sbCategoriesOpen = false;
let autoDiscardDelayRow = null;
let autoDiscardMinSelect = null;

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

let activeTabId = null;
let hasLiveSnapshot = false;
let lastStats = null;
let currentConfig = cloneDefaultConfig();
let configWriteChain = Promise.resolve();
let pendingConfigWrites = 0;
let liveStatsTimer = null;
let livePollInFlight = false;
let sbHintTimer = null;
const feedbackTimers = new Map();
const lastRenderedText = new Map();
let lastStatsBoxText = null;

const btnPurgeDefaultLabel = btnPurge?.textContent || 'Purger RAM';
const btnResetDefaultLabel = btnReset?.textContent || 'Réinitialiser les réglages par défaut';

const checkboxes = new Map();
const sbCategoryChips = new Map();
const dirtySliders = new Set();
const groupMeta = [];

if (toggleEnabled) {
  checkboxes.set('enabled', toggleEnabled);
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function setClass(el, className, active) {
  if (!el || !el.classList) return;
  if (active) el.classList.add(className);
  else el.classList.remove(className);
}

function setAttr(el, name, value) {
  if (el && typeof el.setAttribute === 'function') {
    el.setAttribute(name, String(value));
  }
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function createToggleItem(item, rowClass) {
  const card = createEl('div', rowClass);
  const info = createEl('div', 'toggle-info');

  const title = createEl('label', 'toggle-title', item.title);
  setAttr(title, 'for', `opt-${item.key}`);

  if (item.key === 'sponsorBlock' && rowClass === 'toggle-card') {
    const titleRow = createEl('div', 'toggle-title-row');
    titleRow.appendChild(title);

    const trigger = createEl('button', 'sb-cat-trigger');
    trigger.type = 'button';
    trigger.id = 'sb-cat-toggle';
    setAttr(trigger, 'aria-expanded', 'false');
    setAttr(trigger, 'aria-controls', 'sb-categories');

    const countSpan = createEl(
      'span',
      'sb-cat-count',
      `Catégories (${currentConfig.sponsorBlockCategories.length}/${SPONSORBLOCK_CATEGORIES.length})`
    );
    const chev = createEl('span', 'sb-cat-chevron', '▾');
    setAttr(chev, 'aria-hidden', 'true');

    trigger.appendChild(countSpan);
    trigger.appendChild(chev);
    trigger.addEventListener('click', () => {
      if (!currentConfig.sponsorBlock) return;
      sbCategoriesOpen = !sbCategoriesOpen;
      updateSponsorBlockCategoriesUI();
    });

    sbCatToggleBtn = trigger;
    sbCatCountEl = countSpan;
    titleRow.appendChild(trigger);
    info.appendChild(titleRow);
  } else {
    info.appendChild(title);
  }

  info.appendChild(createEl('span', 'toggle-desc', item.desc));

  const sw = createEl('label', 'switch');
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.id = `opt-${item.key}`;
  setAttr(cb, 'data-key', item.key);

  sw.appendChild(cb);
  sw.appendChild(createEl('span', 'slider'));

  card.appendChild(info);
  card.appendChild(sw);

  cb.addEventListener('change', () => {
    handleToggleChange(item.key, cb.checked);
  });

  checkboxes.set(item.key, cb);
  return card;
}

function buildEssentialList() {
  if (!essentialList) return;
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : essentialList;
  for (const item of ESSENTIAL_ITEMS) {
    frag.appendChild(createToggleItem(item, 'toggle-card'));
  }
  if (frag !== essentialList) essentialList.appendChild(frag);
}

function flashSbMinHint() {
  if (!sbCatHint) return;
  setClass(sbCatHint, 'is-warn', true);
  if (sbHintTimer !== null) clearTimeout(sbHintTimer);
  sbHintTimer = setTimeout(() => {
    sbHintTimer = null;
    setClass(sbCatHint, 'is-warn', false);
  }, 900);
}

function handleSponsorBlockCategoryToggle(categoryId) {
  const active = normalizeCategories(currentConfig.sponsorBlockCategories);
  const activeSet = new Set(active);

  if (activeSet.has(categoryId)) {
    if (activeSet.size <= 1) {
      flashSbMinHint();
      return;
    }
    activeSet.delete(categoryId);
  } else {
    activeSet.add(categoryId);
  }

  const next = SPONSORBLOCK_CATEGORIES.map((c) => c.id).filter((id) => activeSet.has(id));
  currentConfig.sponsorBlockCategories = next;
  updateSponsorBlockCategoriesUI();
  updateConfig({ sponsorBlockCategories: next });
}

function buildSponsorBlockCategories() {
  if (!sbCategoriesGrid) return;
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : sbCategoriesGrid;
  for (const cat of SPONSORBLOCK_CATEGORIES) {
    const chip = createEl('button', 'sb-chip');
    chip.type = 'button';
    setAttr(chip, 'data-category', cat.id);
    setAttr(chip, 'aria-pressed', 'false');

    const dot = createEl('span', 'sb-dot');
    setAttr(dot, 'aria-hidden', 'true');

    chip.appendChild(dot);
    chip.appendChild(createEl('span', 'sb-chip-label', cat.label));
    chip.addEventListener('click', () => {
      handleSponsorBlockCategoryToggle(cat.id);
    });

    frag.appendChild(chip);
    sbCategoryChips.set(cat.id, chip);
  }
  if (frag !== sbCategoriesGrid) sbCategoriesGrid.appendChild(frag);
}

function updateSponsorBlockCategoriesUI() {
  const sbOn = Boolean(currentConfig.sponsorBlock);
  if (!sbOn) {
    sbCategoriesOpen = false;
  }

  const active = normalizeCategories(currentConfig.sponsorBlockCategories);
  const activeSet = new Set(active);

  if (sbCatCountEl) {
    sbCatCountEl.textContent = `Catégories (${active.length}/${SPONSORBLOCK_CATEGORIES.length})`;
  }
  if (sbCatToggleBtn) {
    setClass(sbCatToggleBtn, 'hidden', !sbOn);
    sbCatToggleBtn.disabled = !sbOn;
    setAttr(sbCatToggleBtn, 'aria-expanded', sbOn && sbCategoriesOpen ? 'true' : 'false');
  }

  const collapsed = !sbOn || !sbCategoriesOpen;
  setClass(sbCategoriesEl, 'is-collapsed', collapsed);
  setAttr(sbCategoriesEl, 'aria-hidden', collapsed ? 'true' : 'false');

  for (const [id, chip] of sbCategoryChips) {
    const isActive = activeSet.has(id);
    setAttr(chip, 'aria-pressed', isActive ? 'true' : 'false');
    setClass(chip, 'is-active', isActive);
    setAttr(
      chip,
      'title',
      isActive && active.length <= 1 ? 'Au moins 1 catégorie doit rester active' : ''
    );
  }
}

function createAutoDiscardDelayRow() {
  const row = createEl('div', 'sub-control-row is-collapsed');
  setAttr(row, 'aria-hidden', 'true');

  const label = createEl('label', 'sub-control-label', 'Délai avant mise en veille');
  setAttr(label, 'for', 'auto-discard-min');

  const wrap = createEl('div', 'select-wrap');
  const sel = createEl('select', 'select-input select-input-sm');
  sel.id = 'auto-discard-min';
  sel.disabled = true;

  for (const mins of AUTO_DISCARD_PRESETS) {
    const opt = createEl('option', '', `${mins} min`);
    opt.value = String(mins);
    sel.appendChild(opt);
  }
  sel.value = String(clampAutoDiscardMinutes(currentConfig.autoDiscardMinutes));

  sel.addEventListener('change', () => {
    const mins = clampAutoDiscardMinutes(sel.value);
    currentConfig.autoDiscardMinutes = mins;
    updateConfig({ autoDiscardMinutes: mins });
  });

  const chev = createEl('span', 'select-chevron');
  setAttr(chev, 'aria-hidden', 'true');

  wrap.appendChild(sel);
  wrap.appendChild(chev);
  row.appendChild(label);
  row.appendChild(wrap);

  autoDiscardDelayRow = row;
  autoDiscardMinSelect = sel;
  return row;
}

function ensureAutoDiscardOption(minutes) {
  if (!autoDiscardMinSelect) return;
  const valStr = String(minutes);
  const rawChildren = autoDiscardMinSelect.options || autoDiscardMinSelect.children;
  const children = rawChildren ? Array.from(rawChildren) : [];
  const exists = children.some((opt) => String(opt.value) === valStr);
  if (!exists) {
    const opt = document.createElement('option');
    opt.value = valStr;
    opt.textContent = `${minutes} min`;
    autoDiscardMinSelect.appendChild(opt);
  }
}

function updateAutoDiscardDelayUI() {
  const enabled = Boolean(currentConfig.autoDiscardBackgroundTabs);
  const minutes = clampAutoDiscardMinutes(currentConfig.autoDiscardMinutes);
  ensureAutoDiscardOption(minutes);
  if (autoDiscardMinSelect) {
    autoDiscardMinSelect.value = String(minutes);
    autoDiscardMinSelect.disabled = !enabled;
  }
  setClass(autoDiscardDelayRow, 'is-collapsed', !enabled);
  setAttr(autoDiscardDelayRow, 'aria-hidden', enabled ? 'false' : 'true');
}

function buildAdvancedGroups() {
  if (!advancedGroupsEl) return;
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : advancedGroupsEl;
  for (const group of ADVANCED_GROUPS) {
    const details = createEl('details', 'adv-group');
    setAttr(details, 'data-group', group.id);
    if (group.defaultOpen) {
      details.open = true;
      setAttr(details, 'open', '');
    }

    const summary = createEl('summary', 'adv-summary');
    const metaEl = createEl('span', 'adv-meta');
    const countEl = createEl('span', 'adv-count', `0/${group.items.length}`);
    const chevronEl = createEl('span', 'adv-chevron');
    setAttr(chevronEl, 'aria-hidden', 'true');

    metaEl.appendChild(countEl);
    metaEl.appendChild(chevronEl);
    summary.appendChild(createEl('span', 'adv-title', group.title));
    summary.appendChild(metaEl);

    const body = createEl('div', 'adv-body');
    const keys = [];
    for (const item of group.items) {
      body.appendChild(createToggleItem(item, 'toggle-row'));
      keys.push(item.key);
      if (item.key === 'autoDiscardBackgroundTabs') {
        body.appendChild(createAutoDiscardDelayRow());
      }
    }

    details.appendChild(summary);
    details.appendChild(body);
    frag.appendChild(details);
    groupMeta.push({ id: group.id, keys, countEl });
  }
  if (frag !== advancedGroupsEl) advancedGroupsEl.appendChild(frag);
}

function updateGroupCounts() {
  for (const group of groupMeta) {
    let active = 0;
    for (const key of group.keys) {
      if (checkboxes.get(key)?.checked) active += 1;
    }
    group.countEl.textContent = `${active}/${group.keys.length}`;
  }
}

function updateHeaderAndDisabledState() {
  const isEnabled = Boolean(currentConfig.enabled);
  setClass(mainContent, 'is-disabled', !isEnabled);

  if (statusPill) {
    setClass(statusPill, 'is-active', isEnabled && hasLiveSnapshot);
    setClass(statusPill, 'is-paused', !isEnabled);
    setClass(statusPill, 'is-inactive', isEnabled && !hasLiveSnapshot);
  }
  if (statusText) {
    if (!isEnabled) {
      statusText.textContent = 'En pause';
    } else if (hasLiveSnapshot) {
      statusText.textContent = 'Actif';
    } else if (activeTabId !== null) {
      statusText.textContent = 'Inactif';
    } else {
      statusText.textContent = 'Hors YouTube';
    }
  }
}

function updateFlashbangSlidersVisibility() {
  const collapsed = !currentConfig.flashbangDefender;
  setClass(fbSliders, 'is-collapsed', collapsed);
  setAttr(fbSliders, 'aria-hidden', collapsed ? 'true' : 'false');
}

function setTextIfChanged(el, cacheKey, value) {
  if (!el) return;
  const next = String(value);
  if (lastRenderedText.get(cacheKey) === next) return;
  lastRenderedText.set(cacheKey, next);
  el.textContent = next;
}

function isConfigShallowEqual(a, b) {
  if (!a || !b) return false;
  const keys = Object.keys(b);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const va = a[k];
    const vb = b[k];
    if (k === 'sponsorBlockCategories') {
      const normA = normalizeCategories(va);
      const normB = normalizeCategories(vb);
      if (normA.length !== normB.length) return false;
      for (let j = 0; j < normA.length; j += 1) {
        if (normA[j] !== normB[j]) return false;
      }
      continue;
    }
    if (k === 'autoDiscardMinutes') {
      if (clampAutoDiscardMinutes(va) !== clampAutoDiscardMinutes(vb)) return false;
      continue;
    }
    if (va !== vb) return false;
  }
  return true;
}

function renderKpis(stats, cfg) {
  if (!stats) return;

  const domNodes = stats.domNodes ?? 0;
  if (stats.jsHeapMB !== null && stats.jsHeapMB !== undefined) {
    setTextIfChanged(kpiMemVal, 'kpiMemVal', `${stats.jsHeapMB} Mo`);
    setTextIfChanged(kpiMemSub, 'kpiMemSub', `${domNodes} nœuds`);
  } else {
    setTextIfChanged(kpiMemVal, 'kpiMemVal', String(domNodes));
    setTextIfChanged(kpiMemSub, 'kpiMemSub', 'nœuds DOM');
  }

  const skipped = stats.sponsorsSkipped || 0;
  const savedSec = stats.sponsorSecondsSaved || 0;
  setTextIfChanged(kpiSbVal, 'kpiSbVal', skipped === 1 ? '1 saut' : `${skipped} sauts`);
  if (savedSec > 0) {
    setTextIfChanged(kpiSbSub, 'kpiSbSub', `${formatDuration(savedSec)} gagnées`);
  } else {
    setTextIfChanged(kpiSbSub, 'kpiSbSub', cfg.sponsorBlock === false ? 'SponsorBlock off' : 'SponsorBlock actif');
  }

  const totalBoosts =
    (stats.getWatchHits || 0) +
    (stats.browseHits || 0) +
    (stats.fastNavClicks || 0) +
    (stats.commentsHits || 0);
  setTextIfChanged(kpiBoostVal, 'kpiBoostVal', `${totalBoosts} ${totalBoosts > 1 ? 'boosts' : 'boost'}`);
  const shielded = stats.playerShieldPatched || 0;
  if (shielded > 0) {
    setTextIfChanged(kpiBoostSub, 'kpiBoostSub', shielded === 1 ? '1 protégé' : `${shielded} protégés`);
  } else if (cfg.proactiveAdShield !== false) {
    setTextIfChanged(kpiBoostSub, 'kpiBoostSub', 'Bouclier actif');
  } else {
    setTextIfChanged(kpiBoostSub, 'kpiBoostSub', 'Accélérations');
  }
}

function renderTechnicalStats(s) {
  if (!statsBox || !s) return;
  const heapTxt = s.jsHeapMB !== null && s.jsHeapMB !== undefined ? ` | Heap: ${s.jsHeapMB} Mo` : '';
  const shieldLabel = s.playerShieldMode
    ? `Shield [${s.playerShieldMode}${s.playerShieldExhausted ? '!' : ''}]`
    : 'Shield';
  const nextText = [
    `DOM: ${s.domNodes} nœuds${heapTxt} | Navs SPA: ${s.spaNavCount}`,
    `Watch/Browse 0ms: ${s.getWatchHits}/${s.browseHits} | FastClick: ${s.fastNavClicks} | Coms: ${s.commentsHits}/${s.commentsPrefetched}`,
    `SponsorBlock: ${s.sponsorsSkipped} sauts (${s.sponsorSecondsSaved}s) | ${shieldLabel}: ${s.playerShieldPatched || 0}p/${s.playerShieldRecoveries || 0}r/${s.playerShieldToastsHidden || 0}t`,
    `FlashBang: ${s.fbEnabled ? `FIXE ${s.fbBrightnessPct}%` : 'OFF'} | Flags: ${s.ytcfgFlagsPatched}`,
    `Scheduler: ${s.schedulerJobsPromoted || 0} coms accélérés | Cache API: ${s.apiCacheHits}`,
    `Télémétrie: ${s.telemetrySilenced} | Chat: ${s.liveChatPruned} | MSE: ${s.mseSecondsFreed}s`,
  ].join('\n');
  if (nextText === lastStatsBoxText) return;
  lastStatsBoxText = nextText;
  statsBox.textContent = nextText;
}

function syncSliderControl(key, inputEl, valEl) {
  if (dirtySliders.has(key)) return;
  const raw = currentConfig[key];
  if (raw === undefined || raw === null) return;
  const val = String(raw);
  if (inputEl) inputEl.value = val;
  if (valEl) valEl.textContent = `${val}%`;
}

function applyConfigToControls(cfg, mergeWithDefaults, skipKpis = false) {
  const source = cfg && typeof cfg === 'object' ? cfg : {};
  const merged = mergeWithDefaults
    ? { ...cloneDefaultConfig(), ...source }
    : { ...currentConfig, ...source };

  merged.sponsorBlockCategories = normalizeCategories(merged.sponsorBlockCategories);
  merged.autoDiscardMinutes = clampAutoDiscardMinutes(merged.autoDiscardMinutes);

  if (dirtySliders.has('flashbangBrightness')) {
    merged.flashbangBrightness = currentConfig.flashbangBrightness;
  }
  if (dirtySliders.has('flashbangContrast')) {
    merged.flashbangContrast = currentConfig.flashbangContrast;
  }

  currentConfig = merged;

  for (const [key, cb] of checkboxes) {
    cb.checked = Boolean(currentConfig[key]);
  }
  if (codecSelect && currentConfig.codecPolicy) {
    codecSelect.value = currentConfig.codecPolicy;
  }
  syncSliderControl('flashbangBrightness', fbBright, fbBrightVal);
  syncSliderControl('flashbangContrast', fbContrast, fbContrastVal);

  updateGroupCounts();
  updateSponsorBlockCategoriesUI();
  updateAutoDiscardDelayUI();
  updateFlashbangSlidersVisibility();
  updateHeaderAndDisabledState();
  if (!skipKpis && hasLiveSnapshot && lastStats) {
    renderKpis(lastStats, currentConfig);
  }
}

function renderSnapshot(snap, options) {
  const fromPoll = Boolean(options && options.fromPoll);
  if (!snap || !snap.stats) {
    if (fromPoll) return;
    hasLiveSnapshot = false;
    lastStats = null;
    setClass(inactiveBanner, 'hidden', false);
    setClass(kpiStrip, 'hidden', true);
    if (statsBox) {
      const idleMsg = 'Ouvrez un onglet YouTube pour voir les stats en direct.';
      if (lastStatsBoxText !== idleMsg) {
        lastStatsBoxText = idleMsg;
        statsBox.textContent = idleMsg;
      }
    }
    if (btnPurge) btnPurge.disabled = true;
    if (btnReload) btnReload.disabled = true;
    updateHeaderAndDisabledState();
    return;
  }

  hasLiveSnapshot = true;
  lastStats = snap.stats;
  setClass(inactiveBanner, 'hidden', true);
  setClass(kpiStrip, 'hidden', false);
  if (btnPurge) btnPurge.disabled = false;
  if (btnReload) btnReload.disabled = false;

  if (snap.config && typeof snap.config === 'object' && (!fromPoll || pendingConfigWrites === 0)) {
    if (!fromPoll || !isConfigShallowEqual(currentConfig, snap.config)) {
      applyConfigToControls(snap.config, false, true);
    }
  } else {
    updateHeaderAndDisabledState();
  }

  renderKpis(snap.stats, currentConfig);
  renderTechnicalStats(snap.stats);
}

async function storageGetConfig() {
  try {
    if (!ext?.storage?.local?.get) return {};
    const data = await ext.storage.local.get(CONFIG_STORAGE_KEY);
    return data && typeof data[CONFIG_STORAGE_KEY] === 'object' && data[CONFIG_STORAGE_KEY]
      ? data[CONFIG_STORAGE_KEY]
      : {};
  } catch {
    return {};
  }
}

async function storageSetConfig(cfg) {
  try {
    if (!ext?.storage?.local?.set) return;
    await ext.storage.local.set({ [CONFIG_STORAGE_KEY]: cfg });
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

async function sendToTab(type, payload) {
  if (activeTabId === null || !ext?.tabs?.sendMessage) return null;
  try {
    return await ext.tabs.sendMessage(activeTabId, { type, payload });
  } catch {
    return null;
  }
}

function enqueueConfigWrite(task) {
  pendingConfigWrites += 1;
  const run = async () => {
    try {
      await task();
    } finally {
      pendingConfigWrites = Math.max(0, pendingConfigWrites - 1);
    }
  };
  configWriteChain = configWriteChain.then(run, run);
  return configWriteChain;
}

function updateConfig(partial) {
  currentConfig = { ...currentConfig, ...partial };
  return enqueueConfigWrite(async () => {
    const stored = await storageGetConfig();
    await storageSetConfig({ ...stored, ...partial });
    const snap = await sendToTab('UPDATE_CONFIG', partial);
    if (snap) renderSnapshot(snap);
  });
}

function replaceConfig(fullConfig) {
  const sanitized =
    SHARED_CONFIG_API && typeof SHARED_CONFIG_API.sanitizeConfig === 'function'
      ? SHARED_CONFIG_API.sanitizeConfig(fullConfig)
      : {
          ...cloneDefaultConfig(),
          ...fullConfig,
          sponsorBlockCategories: normalizeCategories(fullConfig?.sponsorBlockCategories),
          autoDiscardMinutes: clampAutoDiscardMinutes(fullConfig?.autoDiscardMinutes),
        };
  currentConfig = {
    ...sanitized,
    sponsorBlockCategories: [...sanitized.sponsorBlockCategories],
  };
  return enqueueConfigWrite(async () => {
    const payload = {
      ...sanitized,
      sponsorBlockCategories: [...sanitized.sponsorBlockCategories],
    };
    await storageSetConfig(payload);
    const snap = await sendToTab('UPDATE_CONFIG', payload);
    if (snap) renderSnapshot(snap);
  });
}

function handleToggleChange(key, checked) {
  currentConfig[key] = Boolean(checked);
  if (key === 'enabled') {
    updateHeaderAndDisabledState();
  } else if (key === 'flashbangDefender') {
    updateFlashbangSlidersVisibility();
  } else if (key === 'sponsorBlock') {
    updateSponsorBlockCategoriesUI();
    if (hasLiveSnapshot && lastStats) {
      renderKpis(lastStats, currentConfig);
    }
  } else if (key === 'autoDiscardBackgroundTabs') {
    updateGroupCounts();
    updateAutoDiscardDelayUI();
  } else {
    updateGroupCounts();
    if (hasLiveSnapshot && lastStats) {
      renderKpis(lastStats, currentConfig);
    }
  }
  updateConfig({ [key]: Boolean(checked) });
}

function selectTab(targetTab, shouldFocus) {
  const isEssential = targetTab !== 'advanced';

  setAttr(tabEssential, 'aria-selected', isEssential ? 'true' : 'false');
  setAttr(tabEssential, 'tabindex', isEssential ? '0' : '-1');
  setClass(tabEssential, 'is-active', isEssential);

  setAttr(tabAdvanced, 'aria-selected', isEssential ? 'false' : 'true');
  setAttr(tabAdvanced, 'tabindex', isEssential ? '-1' : '0');
  setClass(tabAdvanced, 'is-active', !isEssential);

  setClass(panelEssential, 'hidden', !isEssential);
  setClass(panelAdvanced, 'hidden', isEssential);

  if (!isEssential && hasLiveSnapshot && lastStats) {
    renderTechnicalStats(lastStats);
  }

  if (shouldFocus) {
    const activeBtn = isEssential ? tabEssential : tabAdvanced;
    if (activeBtn && typeof activeBtn.focus === 'function') {
      activeBtn.focus();
    }
  }
}

function bindTabs() {
  const tabs = [tabEssential, tabAdvanced].filter(Boolean);
  for (const btn of tabs) {
    btn.addEventListener('click', () => {
      const target =
        (typeof btn.getAttribute === 'function' && btn.getAttribute('data-tab')) ||
        (btn === tabAdvanced ? 'advanced' : 'essential');
      selectTab(target, false);
    });
    btn.addEventListener('keydown', (ev) => {
      if (!ev) return;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        const next = btn === tabEssential ? 'advanced' : 'essential';
        selectTab(next, true);
      } else if (ev.key === 'Home') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        selectTab('essential', true);
      } else if (ev.key === 'End') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        selectTab('advanced', true);
      }
    });
  }
}

function bindSlider(inputEl, valEl, key) {
  if (!inputEl) return;
  let timer = null;
  let dirty = false;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return;
    dirty = false;
    const nextVal = Number(inputEl.value);
    currentConfig[key] = nextVal;
    updateConfig({ [key]: nextVal }).finally(() => {
      if (!dirty) dirtySliders.delete(key);
    });
  };

  inputEl.addEventListener('input', () => {
    if (valEl) valEl.textContent = `${inputEl.value}%`;
    dirty = true;
    dirtySliders.add(key);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, 120);
  });

  inputEl.addEventListener('change', () => {
    if (!dirty && Number(inputEl.value) !== Number(currentConfig[key])) {
      if (valEl) valEl.textContent = `${inputEl.value}%`;
      dirty = true;
      dirtySliders.add(key);
    }
    flush();
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', flush);
  }
}

function showTemporaryFeedback(btn, defaultLabel, feedbackText, durationMs) {
  if (!btn) return;
  btn.textContent = feedbackText;
  setClass(btn, 'is-feedback', true);

  const prev = feedbackTimers.get(btn);
  if (prev !== undefined) clearTimeout(prev);
  feedbackTimers.set(
    btn,
    setTimeout(() => {
      feedbackTimers.delete(btn);
      btn.textContent = defaultLabel;
      setClass(btn, 'is-feedback', false);
    }, durationMs)
  );
}

async function pollLiveStats() {
  if (activeTabId === null || livePollInFlight || document?.hidden) return;
  livePollInFlight = true;
  try {
    const snap = await sendToTab('GET_SNAPSHOT');
    if (snap && snap.stats) {
      renderSnapshot(snap, { fromPoll: true });
    }
  } finally {
    livePollInFlight = false;
  }
}

function startLiveStatsPolling() {
  if (activeTabId === null || liveStatsTimer !== null || document?.hidden) return;
  if (typeof setInterval !== 'function') return;
  liveStatsTimer = setInterval(pollLiveStats, LIVE_POLL_INTERVAL_MS);
}

function stopLiveStatsPolling() {
  if (liveStatsTimer !== null && typeof clearInterval === 'function') {
    clearInterval(liveStatsTimer);
  }
  liveStatsTimer = null;
}

function handleVisibilityChange() {
  if (document?.hidden) {
    stopLiveStatsPolling();
  } else if (activeTabId !== null) {
    startLiveStatsPolling();
    pollLiveStats();
  }
}

function handleStorageChanged(changes, areaName) {
  if (areaName && areaName !== 'local') return;
  if (!changes || !changes[CONFIG_STORAGE_KEY]) return;
  const nextCfg = changes[CONFIG_STORAGE_KEY].newValue;
  if (!nextCfg || typeof nextCfg !== 'object') return;
  if (pendingConfigWrites > 0) return;
  applyConfigToControls(nextCfg, true);
}

function cleanupLifecycle() {
  stopLiveStatsPolling();
  if (sbHintTimer !== null) {
    clearTimeout(sbHintTimer);
    sbHintTimer = null;
  }
  for (const timer of feedbackTimers.values()) {
    clearTimeout(timer);
  }
  feedbackTimers.clear();
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  if (ext?.storage?.onChanged?.removeListener) {
    try {
      ext.storage.onChanged.removeListener(handleStorageChanged);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function isSupportedYouTubeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (
    rawUrl.startsWith('https://www.youtube.com/') ||
    rawUrl.startsWith('https://m.youtube.com/') ||
    rawUrl === 'https://www.youtube.com' ||
    rawUrl === 'https://m.youtube.com'
  ) {
    return true;
  }
  try {
    const u = new URL(rawUrl);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'www.youtube.com' || u.hostname === 'm.youtube.com')
    );
  } catch {
    return false;
  }
}

async function hydrateFromStorage() {
  const stored = await storageGetConfig();
  applyConfigToControls(stored, true);
}

async function queryActiveTab() {
  try {
    if (!ext?.tabs?.query) return null;
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    return Array.isArray(tabs) ? tabs[0] || null : null;
  } catch {
    return null;
  }
}

// Build dynamic controls and bind interactions
buildEssentialList();
buildSponsorBlockCategories();
buildAdvancedGroups();
bindTabs();

if (toggleEnabled) {
  toggleEnabled.addEventListener('change', () => {
    handleToggleChange('enabled', toggleEnabled.checked);
  });
}

if (codecSelect) {
  codecSelect.addEventListener('change', () => {
    updateConfig({ codecPolicy: codecSelect.value });
  });
}

bindSlider(fbBright, fbBrightVal, 'flashbangBrightness');
bindSlider(fbContrast, fbContrastVal, 'flashbangContrast');

if (btnPurge) {
  btnPurge.addEventListener('click', async () => {
    const snap = await sendToTab('PURGE_NOW');
    if (snap) renderSnapshot(snap);
    showTemporaryFeedback(btnPurge, btnPurgeDefaultLabel, 'Purgé ✓', 1200);
  });
}

if (btnReload) {
  btnReload.addEventListener('click', async () => {
    stopLiveStatsPolling();
    await sendToTab('HARD_RELOAD_KEEP_TIME');
    if (typeof window !== 'undefined' && typeof window.close === 'function') {
      window.close();
    }
  });
}

if (btnReset) {
  btnReset.addEventListener('click', async () => {
    dirtySliders.clear();
    const defaults = cloneDefaultConfig();
    applyConfigToControls(defaults, true);
    await replaceConfig(defaults);
    showTemporaryFeedback(btnReset, btnResetDefaultLabel, 'Réinitialisé ✓', 1500);
  });
}

if (ext?.storage?.onChanged?.addListener) {
  ext.storage.onChanged.addListener(handleStorageChanged);
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', handleVisibilityChange, { passive: true });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', cleanupLifecycle);
  window.addEventListener('unload', cleanupLifecycle);
}

async function init() {
  selectTab('essential', false);
  const tab = await queryActiveTab();
  if (tab && typeof tab.id === 'number' && isSupportedYouTubeUrl(tab.url)) {
    activeTabId = tab.id;
    const snap = await sendToTab('GET_SNAPSHOT');
    renderSnapshot(snap);
    if (!snap || !snap.config) {
      await hydrateFromStorage();
    }
    startLiveStatsPolling();
  } else {
    activeTabId = null;
    renderSnapshot(null);
    await hydrateFromStorage();
  }
}

init();
