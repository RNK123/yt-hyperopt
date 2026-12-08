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
const statsDetails = document.getElementById('stats-details');
const statsBox = document.getElementById('stats-box');
const diagBox = document.getElementById('diag-box');
const btnCopyDiag = document.getElementById('btn-copy-diag');
const btnResetDiag = document.getElementById('btn-reset-diag');
const btnReset = document.getElementById('btn-reset');
const btnPurge = document.getElementById('btn-purge');
const btnReload = document.getElementById('btn-reload');

// Dynamically created control references
let sbCatToggleBtn = null;
let sbCatCountEl = null;
let sbCategoriesOpen = false;
let autoDiscardDelayRow = null;
let autoDiscardMinSelect = null;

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
let lastDiagBoxText = null;
let lastDiagReport = null;

const btnPurgeDefaultLabel = btnPurge?.textContent || 'Purger RAM';
const btnResetDefaultLabel = btnReset?.textContent || 'Réinitialiser les réglages par défaut';
const btnCopyDiagDefaultLabel = btnCopyDiag?.textContent || 'Copier diagnostic JSON';
const btnResetDiagDefaultLabel = btnResetDiag?.textContent || 'Vider';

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
