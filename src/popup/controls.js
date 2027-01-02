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

const btnHeaderUpdate = document.getElementById('btn-header-update');
const updateBanner = document.getElementById('update-banner');
const updateBannerText = document.getElementById('update-banner-text');
const btnUpdateInstall = document.getElementById('btn-update-install');
const updateDetails = document.getElementById('update-details');
const updateVersionBadge = document.getElementById('update-version-badge');
const updateStatusText = document.getElementById('update-status-text');
const updateSourceInput = document.getElementById('update-source-input');
const btnUpdateSave = document.getElementById('btn-update-save');
const toggleUpdateAuto = document.getElementById('opt-update-auto');
const btnUpdateCheck = document.getElementById('btn-update-check');
const btnUpdateDownload = document.getElementById('btn-update-download');

// Dynamically created control references
let sbCatToggleBtn = null;
let sbCatCountEl = null;
let sbCategoriesOpen = false;
let autoDiscardDelayRow = null;
let autoDiscardMinSelect = null;
let minRecViewsRow = null;
let minRecViewsSelect = null;
let advancedGroupsBuilt = false;
let advancedBuildHandle = null;
let advancedBuildMode = null;

let activeTabId = null;
let hasLiveSnapshot = false;
let configHydrated = false;
let lastStats = null;
let currentConfig = cloneDefaultConfig();
let cachedStoredConfig = null;
let initialStoragePromise = null;
let configWriteChain = Promise.resolve();
let pendingConfigWrites = 0;
let configMutationSeq = 0;
let liveStatsTimer = null;
let livePollInFlight = false;
let sbHintTimer = null;
let headerUpdateFeedbackTimer = null;
const feedbackTimers = new Map();
const feedbackDefaultLabels = new WeakMap();
const lastRenderedText = new Map();
let lastDiagReport = null;
let lastUpdateState = null;

const checkboxes = new Map();
const sbCategoryChips = new Map();
const groupMeta = [];
const groupByKey = new Map();

if (toggleEnabled) {
  checkboxes.set('enabled', toggleEnabled);
}

function createEl(tag, className, text, attrs) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = text;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) setAttr(el, k, v);
  }
  return el;
}

function appendChildren(parent, ...children) {
  for (const child of children) parent.appendChild(child);
  return parent;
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

function renderList(parent, items, buildFn) {
  if (!parent) return;
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : parent;
  for (const item of items) frag.appendChild(buildFn(item));
  if (frag !== parent) parent.appendChild(frag);
}

function bindRowToggleClick(rowEl, checkboxEl, onToggle) {
  if (!rowEl || typeof rowEl.addEventListener !== 'function' || !checkboxEl) return;
  rowEl.addEventListener('click', (ev) => {
    if (checkboxEl.disabled) return;
    let node = ev && ev.target ? ev.target : null;
    while (node && node !== rowEl) {
      const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'LABEL' || tag === 'BUTTON' || tag === 'SELECT' || tag === 'A') {
        return;
      }
      node = node.parentNode || null;
    }
    const nextChecked = !checkboxEl.checked;
    checkboxEl.checked = nextChecked;
    if (typeof onToggle === 'function') {
      onToggle(nextChecked);
    }
  });
}

function createToggleItem([key, titleText, descText], rowClass) {
  const card = createEl('div', rowClass);
  const info = createEl('div', 'toggle-info');
  const title = createEl('label', 'toggle-title', titleText, { for: `opt-${key}` });

  if (key === 'sponsorBlock' && rowClass === 'toggle-card') {
    const trigger = createEl('button', 'sb-cat-trigger', null, {
      'aria-expanded': 'false',
      'aria-controls': 'sb-categories',
    });
    trigger.type = 'button';
    trigger.id = 'sb-cat-toggle';

    const countSpan = createEl(
      'span',
      'sb-cat-count',
      configHydrated || Array.isArray(currentConfig.sponsorBlockCategories)
        ? `Catégories (${currentConfig.sponsorBlockCategories.length}/${SPONSORBLOCK_CATEGORIES.length})`
        : 'Catégories'
    );
    appendChildren(trigger, countSpan, createEl('span', 'sb-cat-chevron', null, { 'aria-hidden': 'true' }));
    trigger.addEventListener('click', () => {
      if (!currentConfig.sponsorBlock) return;
      sbCategoriesOpen = !sbCategoriesOpen;
      updateSponsorBlockCategoriesUI();
    });

    sbCatToggleBtn = trigger;
    sbCatCountEl = countSpan;
    info.appendChild(appendChildren(createEl('div', 'toggle-title-row'), title, trigger));
  } else {
    info.appendChild(title);
  }

  info.appendChild(createEl('span', 'toggle-desc', descText));

  const cb = createEl('input', '', null, { 'data-key': key });
  cb.type = 'checkbox';
  cb.id = `opt-${key}`;
  cb.addEventListener('change', () => handleToggleChange(key, cb.checked));

  appendChildren(card, info, appendChildren(createEl('label', 'switch'), cb, createEl('span', 'slider')));
  bindRowToggleClick(card, cb, (nextChecked) => handleToggleChange(key, nextChecked));
  checkboxes.set(key, cb);
  return card;
}

function buildEssentialList() {
  if (!essentialList) return;
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : essentialList;
  for (const item of ESSENTIAL_ITEMS) {
    frag.appendChild(createToggleItem(item, 'toggle-card'));
    if (item[0] === 'sponsorBlock' && sbCategoriesEl) {
      frag.appendChild(sbCategoriesEl);
    }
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

  const next = filterOrderedCategories(activeSet);
  currentConfig.sponsorBlockCategories = next;
  updateSponsorBlockCategoriesUI();
  updateConfig({ sponsorBlockCategories: next });
}

function buildSponsorBlockCategories() {
  renderList(sbCategoriesGrid, SPONSORBLOCK_CATEGORIES, ([id, label]) => {
    const chip = createEl('button', 'sb-chip', null, { 'data-category': id, 'aria-pressed': 'false' });
    chip.type = 'button';
    appendChildren(chip, createEl('span', 'sb-dot', null, { 'aria-hidden': 'true' }), createEl('span', 'sb-chip-label', label));
    chip.addEventListener('click', () => handleSponsorBlockCategoryToggle(id));
    sbCategoryChips.set(id, chip);
    return chip;
  });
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
    setAttr(
      chip,
      'title',
      isActive && active.length <= 1 ? 'Au moins 1 catégorie doit rester active' : ''
    );
  }
}

function createAutoDiscardDelayRow() {
  const row = createEl('div', 'sub-control-row is-collapsed', null, { 'aria-hidden': 'true' });
  const label = createEl('label', 'sub-control-label', 'Délai avant mise en veille', { for: 'auto-discard-min' });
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

  const wrap = appendChildren(createEl('div', 'select-wrap'), sel, createEl('span', 'select-chevron', null, { 'aria-hidden': 'true' }));
  appendChildren(row, label, wrap);
  autoDiscardDelayRow = row;
  autoDiscardMinSelect = sel;
  return row;
}

function ensureAutoDiscardOption(minutes) {
  if (!autoDiscardMinSelect) return;
  const valStr = String(minutes);
  const rawChildren = autoDiscardMinSelect.options || autoDiscardMinSelect.children;
  if (rawChildren) {
    for (let i = 0; i < rawChildren.length; i++) {
      if (String(rawChildren[i].value) === valStr) return;
    }
  }
  const opt = document.createElement('option');
  opt.value = valStr;
  opt.textContent = `${minutes} min`;
  autoDiscardMinSelect.appendChild(opt);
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

function createMinRecViewsRow() {
  const row = createEl('div', 'sub-control-row is-collapsed', null, { 'aria-hidden': 'true' });
  const label = createEl('label', 'sub-control-label', 'Seuil minimal de vues', { for: 'min-rec-views' });
  const sel = createEl('select', 'select-input select-input-sm');
  sel.id = 'min-rec-views';
  sel.disabled = true;

  for (const views of MIN_REC_VIEWS_PRESETS) {
    const opt = createEl('option', '', formatMinRecViewsLabel(views));
    opt.value = String(views);
    sel.appendChild(opt);
  }
  sel.value = String(clampMinRecViews(currentConfig.minRecViews));
  sel.addEventListener('change', () => {
    const views = clampMinRecViews(sel.value);
    currentConfig.minRecViews = views;
    updateConfig({ minRecViews: views });
  });

  const wrap = appendChildren(createEl('div', 'select-wrap'), sel, createEl('span', 'select-chevron', null, { 'aria-hidden': 'true' }));
  appendChildren(row, label, wrap);
  minRecViewsRow = row;
  minRecViewsSelect = sel;
  return row;
}

function ensureMinRecViewsOption(views) {
  if (!minRecViewsSelect) return;
  const valStr = String(views);
  const rawChildren = minRecViewsSelect.options || minRecViewsSelect.children;
  if (rawChildren) {
    for (let i = 0; i < rawChildren.length; i++) {
      if (String(rawChildren[i].value) === valStr) return;
    }
  }
  const opt = document.createElement('option');
  opt.value = valStr;
  opt.textContent = formatMinRecViewsLabel(views);
  minRecViewsSelect.appendChild(opt);
}

function updateMinRecViewsUI() {
  const enabled = Boolean(currentConfig.hideLowViewRecs);
  const views = clampMinRecViews(currentConfig.minRecViews);
  ensureMinRecViewsOption(views);
  if (minRecViewsSelect) {
    minRecViewsSelect.value = String(views);
    minRecViewsSelect.disabled = !enabled;
  }
  setClass(minRecViewsRow, 'is-collapsed', !enabled);
  setAttr(minRecViewsRow, 'aria-hidden', enabled ? 'false' : 'true');
}

function buildAdvancedGroups() {
  renderList(advancedGroupsEl, ADVANCED_GROUPS, ([id, title, defaultOpen, items]) => {
    const details = createEl('details', 'adv-group', null, { 'data-group': id, name: 'adv-accordion' });
    if (defaultOpen) {
      details.open = true;
      setAttr(details, 'open', '');
    }

    const countEl = createEl('span', 'adv-count', `0/${items.length}`);
    const metaEl = appendChildren(createEl('span', 'adv-meta'), countEl, createEl('span', 'adv-chevron', null, { 'aria-hidden': 'true' }));
    const summary = appendChildren(createEl('summary', 'adv-summary'), createEl('span', 'adv-title', title), metaEl);

    const body = createEl('div', 'adv-body');
    const keys = [];
    const group = { id, keys, countEl, lastText: `0/${items.length}` };
    for (const item of items) {
      body.appendChild(createToggleItem(item, 'toggle-row'));
      keys.push(item[0]);
      groupByKey.set(item[0], group);
      if (item[0] === 'autoDiscardBackgroundTabs') body.appendChild(createAutoDiscardDelayRow());
      if (item[0] === 'hideLowViewRecs') body.appendChild(createMinRecViewsRow());
    }

    groupMeta.push(group);
    return appendChildren(details, summary, body);
  });
}

function ensureAdvancedGroupsBuilt() {
  if (advancedGroupsBuilt) return;
  advancedGroupsBuilt = true;
  buildAdvancedGroups();
  for (const group of groupMeta) {
    for (const key of group.keys) {
      const cb = checkboxes.get(key);
      if (cb) cb.checked = Boolean(currentConfig[key]);
    }
  }
  updateGroupCounts();
  updateAutoDiscardDelayUI();
  updateMinRecViewsUI();
}

function updateGroupCount(group) {
  if (!group) return;
  let active = 0;
  for (const key of group.keys) {
    if (checkboxes.get(key)?.checked) active += 1;
  }
  const nextText = `${active}/${group.keys.length}`;
  if (group.lastText !== nextText) {
    group.lastText = nextText;
    group.countEl.textContent = nextText;
  }
  setClass(group.countEl, 'is-zero', active === 0);
}

let groupCountsRafId = null;

function flushGroupCounts() {
  groupCountsRafId = null;
  for (const group of groupMeta) {
    updateGroupCount(group);
  }
}

function updateGroupCounts() {
  if (typeof requestAnimationFrame === 'function') {
    if (groupCountsRafId === null) groupCountsRafId = requestAnimationFrame(flushGroupCounts);
    return;
  }
  flushGroupCounts();
}
