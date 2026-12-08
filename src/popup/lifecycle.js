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
    const hasStored = stored && typeof stored === 'object' && Object.keys(stored).length > 0;
    const base = hasStored
      ? SHARED_CONFIG_API && typeof SHARED_CONFIG_API.migrateConfig === 'function'
        ? SHARED_CONFIG_API.migrateConfig(stored)
        : { ...cloneDefaultConfig(), ...stored }
      : cloneDefaultConfig();
    const merged = { ...base, ...partial };
    const next =
      SHARED_CONFIG_API && typeof SHARED_CONFIG_API.sanitizeConfig === 'function'
        ? SHARED_CONFIG_API.sanitizeConfig(merged)
        : merged;
    await storageSetConfig(next);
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

  if (!isEssential) {
    if (hasLiveSnapshot && lastStats) {
      renderTechnicalStats(lastStats);
    }
    refreshTelemetryReport().catch(() => {});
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

async function refreshTelemetryReport(flushActiveTab = false) {
  if (!ext?.runtime?.sendMessage) return null;
  try {
    if (flushActiveTab && activeTabId !== null) {
      await sendToTab('FLUSH_TELEMETRY');
    }
    const res = await ext.runtime.sendMessage({ type: 'TELEMETRY_GET_REPORT' });
    const report = res && res.ok ? res.report : null;
    renderTelemetryReport(report);
    return report;
  } catch {
    return null;
  }
}

async function copyTextToClipboard(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  return false;
}

if (statsDetails) {
  statsDetails.addEventListener('toggle', () => {
    if (statsDetails.open) {
      refreshTelemetryReport(true).catch(() => {});
    }
  });
}

if (btnCopyDiag) {
  btnCopyDiag.addEventListener('click', async () => {
    const report = (await refreshTelemetryReport(true)) || lastDiagReport;
    if (!report) {
      showTemporaryFeedback(btnCopyDiag, btnCopyDiagDefaultLabel, 'Aucune donnée', 1400);
      return;
    }
    const ok = await copyTextToClipboard(JSON.stringify(report, null, 2));
    showTemporaryFeedback(btnCopyDiag, btnCopyDiagDefaultLabel, ok ? 'Copié ✓' : 'Erreur copie', 1500);
  });
}

if (btnResetDiag) {
  btnResetDiag.addEventListener('click', async () => {
    if (!ext?.runtime?.sendMessage) return;
    try {
      const res = await ext.runtime.sendMessage({ type: 'TELEMETRY_RESET' });
      renderTelemetryReport(res && res.ok ? res.report : null);
      showTemporaryFeedback(btnResetDiag, btnResetDiagDefaultLabel, 'Vidé ✓', 1400);
    } catch {
      showTemporaryFeedback(btnResetDiag, btnResetDiagDefaultLabel, 'Erreur', 1400);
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
