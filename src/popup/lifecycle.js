async function storageGetConfig() {
  try {
    const val = (await ext?.storage?.local?.get?.(CONFIG_STORAGE_KEY))?.[CONFIG_STORAGE_KEY];
    const obj = val && typeof val === 'object' ? val : {};
    cachedStoredConfig = obj;
    return obj;
  } catch {
    return {};
  }
}

async function storageSetConfig(cfg) {
  try {
    await ext?.storage?.local?.set?.({ [CONFIG_STORAGE_KEY]: cfg });
    return true;
  } catch {
    return false;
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

function commitConfig(next, syncPayload, writeSeq) {
  return enqueueConfigWrite(async () => {
    const [ok, snap] = await Promise.all([
      storageSetConfig(next),
      sendToTab('UPDATE_CONFIG', syncPayload),
    ]);
    if (ok) cachedStoredConfig = next;
    if (snap) {
      renderSnapshot(snap, {
        ignoreConfig: writeSeq !== undefined && configMutationSeq !== writeSeq,
        writeSeq,
      });
    }
  });
}

function updateConfig(partial) {
  configMutationSeq += 1;
  const writeSeq = configMutationSeq;
  const prevConfig = currentConfig;
  currentConfig = { ...currentConfig, ...partial };
  return enqueueConfigWrite(async () => {
    const stored =
      cachedStoredConfig !== null
        ? cachedStoredConfig
        : await (initialStoragePromise || storageGetConfig());
    const hasStored = stored && typeof stored === 'object' && Object.keys(stored).length > 0;
    const base = hasStored
      ? SHARED_CONFIG_API?.migrateConfig
        ? SHARED_CONFIG_API.migrateConfig(stored)
        : { ...cloneDefaultConfig(), ...stored }
      : cloneDefaultConfig();
    const merged = { ...base, ...partial };
    const next = SHARED_CONFIG_API?.sanitizeConfig ? SHARED_CONFIG_API.sanitizeConfig(merged) : merged;
    const [ok, snap] = await Promise.all([
      storageSetConfig(next),
      sendToTab('UPDATE_CONFIG', partial),
    ]);
    if (ok) cachedStoredConfig = next;
    else if (configMutationSeq === writeSeq) currentConfig = prevConfig;
    if (snap) {
      renderSnapshot(snap, {
        ignoreConfig: configMutationSeq !== writeSeq,
        writeSeq,
      });
    }
  });
}

function replaceConfig(fullConfig) {
  configMutationSeq += 1;
  const writeSeq = configMutationSeq;
  const sanitized = SHARED_CONFIG_API?.sanitizeConfig
    ? SHARED_CONFIG_API.sanitizeConfig(fullConfig)
    : {
        ...cloneDefaultConfig(),
        ...fullConfig,
        sponsorBlockCategories: normalizeCategories(fullConfig?.sponsorBlockCategories),
        autoDiscardMinutes: clampAutoDiscardMinutes(fullConfig?.autoDiscardMinutes),
        minRecViews: clampMinRecViews(fullConfig?.minRecViews),
      };
  currentConfig = { ...sanitized, sponsorBlockCategories: [...sanitized.sponsorBlockCategories] };
  const payload = { ...sanitized, sponsorBlockCategories: [...sanitized.sponsorBlockCategories] };
  return commitConfig(payload, payload, writeSeq);
}

function handleToggleChange(key, checked) {
  updateConfig({ [key]: Boolean(checked) });
  if (key === 'enabled') updateHeaderAndDisabledState();
  else if (key === 'sponsorBlock') {
    updateSponsorBlockCategoriesUI();
    skipNextSbUiSync = true;
    if (hasLiveSnapshot && lastStats) renderKpis(lastStats, currentConfig);
  } else if (key === 'proactiveAdShield') {
    if (hasLiveSnapshot && lastStats) renderKpis(lastStats, currentConfig);
  } else {
    const group = groupByKey.get(key);
    if (group) updateGroupCount(group);
    if (key === 'autoDiscardBackgroundTabs') updateAutoDiscardDelayUI();
    if (key === 'hideLowViewRecs') updateMinRecViewsUI();
  }
}

function cancelScheduledAdvancedBuild() {
  if (advancedBuildHandle === null) return;
  if (advancedBuildMode === 'idle' && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(advancedBuildHandle);
  } else if (advancedBuildMode === 'raf' && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(advancedBuildHandle);
  }
  advancedBuildHandle = null;
  advancedBuildMode = null;
}

function scheduleAdvancedGroupsBuild() {
  if (advancedGroupsBuilt || advancedBuildHandle !== null) return;
  const run = () => {
    advancedBuildHandle = null;
    advancedBuildMode = null;
    ensureAdvancedGroupsBuilt();
  };
  if (typeof requestIdleCallback === 'function') {
    advancedBuildMode = 'idle';
    advancedBuildHandle = requestIdleCallback(run);
  } else if (typeof requestAnimationFrame === 'function') {
    advancedBuildMode = 'raf';
    advancedBuildHandle = requestAnimationFrame(run);
  } else {
    ensureAdvancedGroupsBuilt();
  }
}

function selectTab(targetTab, shouldFocus) {
  const isEssential = targetTab !== 'advanced';

  if (!isEssential) {
    cancelScheduledAdvancedBuild();
    ensureAdvancedGroupsBuilt();
  }

  setAttr(tabEssential, 'aria-selected', isEssential ? 'true' : 'false');
  setAttr(tabEssential, 'tabindex', isEssential ? '0' : '-1');
  setAttr(tabAdvanced, 'aria-selected', isEssential ? 'false' : 'true');
  setAttr(tabAdvanced, 'tabindex', isEssential ? '-1' : '0');

  setClass(panelEssential, 'hidden', !isEssential);
  setClass(panelAdvanced, 'hidden', isEssential);
  setAttr(panelEssential, 'aria-hidden', isEssential ? 'false' : 'true');
  setAttr(panelAdvanced, 'aria-hidden', isEssential ? 'true' : 'false');
  if (mainContent) mainContent.scrollTop = 0;

  if (isLiveStatsVisible()) {
    startLiveStatsPolling();
  } else {
    stopLiveStatsPolling();
  }

  if (!isEssential) {
    if (hasLiveSnapshot && lastStats) {
      renderTechnicalStats(lastStats);
    }
    if (statsDetails?.open) {
      refreshTelemetryReport().catch(() => {});
    }
  }

  if (shouldFocus) {
    const activeBtn = isEssential ? tabEssential : tabAdvanced;
    if (activeBtn && typeof activeBtn.focus === 'function') {
      activeBtn.focus();
    }
  }
}

function bindTabs() {
  if (tabAdvanced) {
    const prewarmAdvanced = () => {
      if (advancedGroupsBuilt) return;
      cancelScheduledAdvancedBuild();
      ensureAdvancedGroupsBuilt();
    };
    tabAdvanced.addEventListener('pointerenter', prewarmAdvanced, { passive: true });
    tabAdvanced.addEventListener('mousedown', prewarmAdvanced, { passive: true });
  }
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
      const next =
        ev.key === 'ArrowRight' || ev.key === 'ArrowLeft'
          ? btn === tabEssential ? 'advanced' : 'essential'
          : ev.key === 'Home' ? 'essential' : ev.key === 'End' ? 'advanced' : null;
      if (!next) return;
      ev.preventDefault?.();
      selectTab(next, true);
    });
  }
}

function showTemporaryFeedback(btn, feedbackText, durationMs) {
  if (!btn) return;
  if (!feedbackDefaultLabels.has(btn)) feedbackDefaultLabels.set(btn, btn.textContent || '');
  const defaultLabel = feedbackDefaultLabels.get(btn);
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

function isLiveStatsVisible() {
  const essentialVisible = !panelEssential?.classList?.contains?.('hidden');
  return essentialVisible || Boolean(statsDetails?.open);
}

let consecutiveNullPolls = 0;
let reloadTimer = null;

async function pollLiveStats() {
  if (activeTabId === null || livePollInFlight || document?.hidden || !isLiveStatsVisible()) return;
  try {
    livePollInFlight = true;
    const pollSeq = configMutationSeq;
    const snap = await sendToTab('GET_SNAPSHOT');
    if (snap && snap.stats) {
      consecutiveNullPolls = 0;
      renderSnapshot(snap, {
        fromPoll: true,
        ignoreConfig: configMutationSeq !== pollSeq,
      });
    } else if (snap === null) {
      consecutiveNullPolls += 1;
      if (consecutiveNullPolls >= 3) stopLiveStatsPolling();
    }
  } finally {
    livePollInFlight = false;
  }
}

function startLiveStatsPolling() {
  if (activeTabId === null || liveStatsTimer !== null || document?.hidden || !isLiveStatsVisible()) return;
  if (typeof setInterval !== 'function') return;
  consecutiveNullPolls = 0;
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
  } else if (activeTabId !== null && isLiveStatsVisible()) {
    startLiveStatsPolling();
    pollLiveStats();
  }
}

function handleStorageChanged(changes, areaName) {
  if (areaName && areaName !== 'local') return;
  if (!changes || !changes[CONFIG_STORAGE_KEY]) return;
  const nextCfg = changes[CONFIG_STORAGE_KEY].newValue;
  if (!nextCfg || typeof nextCfg !== 'object') return;
  cachedStoredConfig = nextCfg;
  if (pendingConfigWrites > 0) return;
  applyConfigToControls(nextCfg, true);
}

function cleanupLifecycle() {
  cancelScheduledAdvancedBuild();
  stopLiveStatsPolling();
  if (sbHintTimer !== null) {
    clearTimeout(sbHintTimer);
    sbHintTimer = null;
  }
  if (headerUpdateFeedbackTimer !== null) {
    clearTimeout(headerUpdateFeedbackTimer);
    headerUpdateFeedbackTimer = null;
  }
  if (reloadTimer !== null) {
    clearTimeout(reloadTimer);
    reloadTimer = null;
  }
  for (const timer of feedbackTimers.values()) {
    clearTimeout(timer);
  }
  feedbackTimers.clear();
  lastRenderedText?.clear?.();
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('pagehide', cleanupLifecycle);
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
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && (u.hostname === 'www.youtube.com' || u.hostname === 'm.youtube.com');
  } catch {
    return false;
  }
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

// Build dynamic controls and bind interactions (Advanced tab DOM is built lazily)
buildEssentialList();
buildSponsorBlockCategories();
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

if (btnPurge) {
  btnPurge.addEventListener('click', async () => {
    const snap = await sendToTab('PURGE_NOW');
    if (snap) renderSnapshot(snap);
    showTemporaryFeedback(btnPurge, 'Purgé ✓', 1200);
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
  if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function' || typeof document.execCommand !== 'function') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange?.(0, text.length);
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    if (textarea.parentNode) textarea.parentNode.removeChild(textarea);
    else textarea?.remove?.();
  }
}

if (statsDetails) {
  statsDetails.addEventListener('toggle', () => {
    if (statsDetails.open) {
      if (hasLiveSnapshot && lastStats) {
        renderTechnicalStats(lastStats);
      }
      startLiveStatsPolling();
      refreshTelemetryReport(true).catch(() => {});
    } else if (!isLiveStatsVisible()) {
      stopLiveStatsPolling();
    }
  });
}

if (btnCopyDiag) {
  btnCopyDiag.addEventListener('click', async () => {
    const report = (await refreshTelemetryReport(true)) || lastDiagReport;
    if (!report) {
      showTemporaryFeedback(btnCopyDiag, 'Aucune donnée', 1400);
      return;
    }
    const ok = await copyTextToClipboard(JSON.stringify(report, null, 2));
    showTemporaryFeedback(btnCopyDiag, ok ? 'Copié ✓' : 'Erreur copie', 1500);
  });
}

if (btnResetDiag) {
  btnResetDiag.addEventListener('click', async () => {
    if (!ext?.runtime?.sendMessage) return;
    try {
      const res = await ext.runtime.sendMessage({ type: 'TELEMETRY_RESET' });
      renderTelemetryReport(res && res.ok ? res.report : null);
      showTemporaryFeedback(btnResetDiag, 'Vidé ✓', 1400);
    } catch {
      showTemporaryFeedback(btnResetDiag, 'Erreur', 1400);
    }
  });
}

if (btnReset) {
  btnReset.addEventListener('click', async () => {
    const defaults = cloneDefaultConfig();
    applyConfigToControls(defaults, true);
    await replaceConfig(defaults);
    showTemporaryFeedback(btnReset, 'Réinitialisé ✓', 1500);
  });
}

async function refreshUpdateState() {
  if (!ext?.runtime?.sendMessage) return null;
  try {
    const res = await ext.runtime.sendMessage({ type: 'UPDATE_GET_STATE' });
    if (res && res.ok && res.state) {
      renderUpdateState(res.state);
      return res.state;
    }
  } catch {}
  return null;
}

async function saveUpdateSource() {
  if (!ext?.runtime?.sendMessage || !updateSourceInput) return;
  const source = String(updateSourceInput.value || '').trim();
  try {
    const res = await ext.runtime.sendMessage({
      type: 'UPDATE_SET_CONFIG',
      payload: { source, autoCheck: toggleUpdateAuto ? Boolean(toggleUpdateAuto.checked) : true },
    });
    if (res && res.ok && res.state) {
      renderUpdateState(res.state);
      showTemporaryFeedback(btnUpdateSave, 'OK ✓', 1200);
    } else if (res && res.error && updateStatusText) {
      setTextIfChanged(updateStatusText, 'updateStatusText', res.error);
      setClass(updateStatusText, 'is-error', true);
    }
  } catch {}
}

function flashHeaderUpdateState(className, durationMs) {
  if (!btnHeaderUpdate) return;
  if (headerUpdateFeedbackTimer !== null) {
    clearTimeout(headerUpdateFeedbackTimer);
    headerUpdateFeedbackTimer = null;
  }
  setClass(btnHeaderUpdate, 'is-ok', className === 'is-ok');
  if (className === 'is-error') setClass(btnHeaderUpdate, 'is-error', true);
  headerUpdateFeedbackTimer = setTimeout(() => {
    headerUpdateFeedbackTimer = null;
    setClass(btnHeaderUpdate, 'is-ok', false);
    if (className === 'is-error' && !lastUpdateState?.error) {
      setClass(btnHeaderUpdate, 'is-error', false);
    }
  }, durationMs);
}

function openUpdateSettingsPanel() {
  selectTab('advanced', false);
  if (updateDetails) {
    updateDetails.open = true;
    if (typeof updateDetails.scrollIntoView === 'function') {
      updateDetails.scrollIntoView({ block: 'nearest' });
    }
  }
  if (updateSourceInput && typeof updateSourceInput.focus === 'function') {
    updateSourceInput.focus();
  }
}

async function triggerUpdateCheck(fromHeader = false) {
  if (!ext?.runtime?.sendMessage) return;
  if (btnUpdateCheck) btnUpdateCheck.disabled = true;
  if (btnHeaderUpdate) {
    btnHeaderUpdate.disabled = true;
    setClass(btnHeaderUpdate, 'is-checking', true);
  }
  if (updateStatusText) {
    setTextIfChanged(updateStatusText, 'updateStatusText', 'Vérification en cours…');
    setClass(updateStatusText, 'is-error', false);
  }
  try {
    const typedSource = updateSourceInput ? String(updateSourceInput.value || '').trim() : '';
    const res = await ext.runtime.sendMessage({ type: 'UPDATE_CHECK_NOW', source: typedSource || undefined });
    if (res && res.state) renderUpdateState(res.state);
    if (res && res.ok) {
      if (btnUpdateCheck) {
        showTemporaryFeedback(
          btnUpdateCheck,
          res.state?.updateAvailable ? `v${res.state.latestVersion} !` : 'À jour ✓',
          1600
        );
      }
      if (!res.state?.updateAvailable && !res.state?.nativeReadyVersion) {
        flashHeaderUpdateState('is-ok', 1600);
      }
    } else {
      if (btnUpdateCheck) showTemporaryFeedback(btnUpdateCheck, 'Échec', 1500);
      if (fromHeader && res?.state && !res.state.effectiveSource && !res.state.hasNativeUpdateUrl) {
        openUpdateSettingsPanel();
      } else {
        flashHeaderUpdateState('is-error', 1600);
      }
    }
  } catch {
    if (btnUpdateCheck) showTemporaryFeedback(btnUpdateCheck, 'Erreur', 1500);
    flashHeaderUpdateState('is-error', 1600);
  } finally {
    if (btnUpdateCheck) btnUpdateCheck.disabled = false;
    if (btnHeaderUpdate) {
      const stillDownloading = Boolean(lastUpdateState?.nativeDownloading && !lastUpdateState?.nativeReadyVersion);
      setClass(btnHeaderUpdate, 'is-checking', stillDownloading);
      btnHeaderUpdate.disabled = stillDownloading;
    }
  }
}

async function triggerUpdateInstall(sourceBtn) {
  if (!ext?.runtime?.sendMessage) return;
  const isIconBtn = sourceBtn === btnHeaderUpdate;
  if (sourceBtn) sourceBtn.disabled = true;
  if (isIconBtn) setClass(btnHeaderUpdate, 'is-checking', true);
  try {
    if (lastUpdateState?.nativeReadyVersion) {
      if (sourceBtn && !isIconBtn) showTemporaryFeedback(sourceBtn, 'Application…', 2000);
      let res = null;
      try {
        res = await ext.runtime.sendMessage({ type: 'UPDATE_APPLY_NOW' });
      } catch {
        // Channel closes when background triggers runtime.reload() — treat as applying.
        return;
      }
      if (res && res.ok) {
        if (res.reloading && typeof ext?.runtime?.reload === 'function') {
          if (reloadTimer !== null) clearTimeout(reloadTimer);
          reloadTimer = setTimeout(() => {
            reloadTimer = null;
            try { ext.runtime.reload(); } catch {}
          }, 250);
        }
        return;
      }
      await refreshUpdateState();
    }
    const dlRes = await ext.runtime.sendMessage({ type: 'UPDATE_OPEN_DOWNLOAD' });
    if (!dlRes || !dlRes.ok) {
      if (isIconBtn) flashHeaderUpdateState('is-error', 1600);
      else if (sourceBtn) showTemporaryFeedback(sourceBtn, 'Lien indisponible', 1600);
    }
  } catch {
    if (isIconBtn) flashHeaderUpdateState('is-error', 1500);
    else if (sourceBtn) showTemporaryFeedback(sourceBtn, 'Erreur', 1500);
  } finally {
    if (isIconBtn) {
      const stillDownloading = Boolean(lastUpdateState?.nativeDownloading && !lastUpdateState?.nativeReadyVersion);
      setClass(btnHeaderUpdate, 'is-checking', stillDownloading);
      btnHeaderUpdate.disabled = stillDownloading;
    } else if (sourceBtn) {
      sourceBtn.disabled = false;
    }
  }
}

async function handleHeaderUpdateClick() {
  if (!btnHeaderUpdate || btnHeaderUpdate.disabled) return;
  const state = lastUpdateState;
  const isNativeReady = Boolean(state?.nativeReadyVersion);
  const isNativeDownloading = Boolean(state?.nativeDownloading && !isNativeReady);
  if (isNativeDownloading) return;
  const hasUpdate = Boolean((state?.updateAvailable || isNativeReady) && state?.latestVersion);
  const canAct = isNativeReady || Boolean(state?.downloadUrl || state?.releaseUrl);
  if (hasUpdate && canAct) {
    await triggerUpdateInstall(btnHeaderUpdate);
    return;
  }
  if (state && !state.effectiveSource && !state.hasNativeUpdateUrl) {
    openUpdateSettingsPanel();
    return;
  }
  await triggerUpdateCheck(true);
}

if (btnUpdateSave) {
  btnUpdateSave.addEventListener('click', () => { saveUpdateSource(); });
}
if (updateSourceInput) {
  updateSourceInput.addEventListener('keydown', (ev) => {
    if (ev && ev.key === 'Enter') {
      ev.preventDefault?.();
      saveUpdateSource();
    }
  });
}
if (toggleUpdateAuto) {
  const applyUpdateAuto = async () => {
    if (!ext?.runtime?.sendMessage) return;
    try {
      const res = await ext.runtime.sendMessage({
        type: 'UPDATE_SET_CONFIG',
        payload: { autoCheck: Boolean(toggleUpdateAuto.checked) },
      });
      if (res && res.ok && res.state) renderUpdateState(res.state);
    } catch {}
  };
  toggleUpdateAuto.addEventListener('change', applyUpdateAuto);
  bindRowToggleClick(toggleUpdateAuto.parentNode?.parentNode, toggleUpdateAuto, applyUpdateAuto);
}
if (btnHeaderUpdate) {
  btnHeaderUpdate.addEventListener('click', () => { handleHeaderUpdateClick(); });
}
if (btnUpdateCheck) {
  btnUpdateCheck.addEventListener('click', () => { triggerUpdateCheck(false); });
}
if (btnUpdateDownload) {
  btnUpdateDownload.addEventListener('click', () => { triggerUpdateInstall(btnUpdateDownload); });
}
if (btnUpdateInstall) {
  btnUpdateInstall.addEventListener('click', () => { triggerUpdateInstall(btnUpdateInstall); });
}
if (updateDetails) {
  updateDetails.addEventListener('toggle', () => {
    if (updateDetails.open) refreshUpdateState().catch(() => {});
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
}

async function init() {
  selectTab('essential', false);
  let snapshotResolved = false;
  initialStoragePromise = storageGetConfig().then((stored) => {
    if (!snapshotResolved && !configHydrated && pendingConfigWrites === 0) {
      applyConfigToControls(stored, true);
    }
    return stored;
  });
  const tab = await queryActiveTab();
  let snap = null;
  if (tab && typeof tab.id === 'number' && isSupportedYouTubeUrl(tab.url)) {
    activeTabId = tab.id;
    const snapSeq = configMutationSeq;
    snap = await sendToTab('GET_SNAPSHOT');
    snapshotResolved = true;
    renderSnapshot(snap, {
      fromPoll: Boolean(snap?.stats && pendingConfigWrites > 0),
      ignoreConfig: configMutationSeq !== snapSeq,
    });
    startLiveStatsPolling();
  } else {
    activeTabId = null;
    snapshotResolved = true;
    renderSnapshot(null);
  }
  if (!snap?.config) {
    const stored = await initialStoragePromise;
    if (!configHydrated && pendingConfigWrites === 0) {
      applyConfigToControls(stored, true);
    }
  }
  scheduleAdvancedGroupsBuild();
  refreshUpdateState().catch(() => {});
}

init();
