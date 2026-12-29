function updateHeaderAndDisabledState() {
  const isEnabled = Boolean(currentConfig.enabled);
  setClass(mainContent, 'is-disabled', !isEnabled);

  if (statusPill) {
    setClass(statusPill, 'is-active', isEnabled && hasLiveSnapshot);
    setClass(statusPill, 'is-paused', !isEnabled);
    setClass(statusPill, 'is-inactive', isEnabled && !hasLiveSnapshot);
  }
  if (statusText) {
    let nextStatus = 'Hors YouTube';
    if (!isEnabled) {
      nextStatus = 'En pause';
    } else if (hasLiveSnapshot) {
      nextStatus = 'Actif';
    } else if (activeTabId !== null) {
      nextStatus = 'Inactif';
    }
    setTextIfChanged(statusText, 'statusText', nextStatus);
  }
}

function setTextIfChanged(el, cacheKey, value) {
  if (!el) return;
  const next = String(value);
  if (lastRenderedText.get(cacheKey) === next) return;
  lastRenderedText.set(cacheKey, next);
  el.textContent = next;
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

  const totalBoosts = (stats.getWatchHits || 0) + (stats.browseHits || 0);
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

let lastTechStatsKey = '';

function renderTechnicalStats(s) {
  if (!statsBox || !s) return;
  const key = [
    s.domNodes, s.jsHeapMB, s.spaNavCount, s.getWatchHits, s.browseHits,
    s.ytcfgFlagsPatched, s.payloadItemsTrimmed || 0, s.sponsorsSkipped,
    s.sponsorSecondsSaved, s.playerShieldMode, s.playerShieldExhausted,
    s.playerShieldPatched || 0, s.playerShieldRecoveries || 0,
    s.playerShieldToastsHidden || 0, s.fbEnabled, s.fbBrightnessPct,
    s.currentlyOffloadedImages || 0, s.imagesOffloaded || 0,
    s.telemetrySilenced, s.liveChatPruned, s.mseSecondsFreed, s.titlesRestored || 0,
  ].join('|');
  if (key === lastTechStatsKey) return;
  lastTechStatsKey = key;
  const heapTxt = s.jsHeapMB !== null && s.jsHeapMB !== undefined ? ` | Heap: ${s.jsHeapMB} Mo` : '';
  const shieldLabel = s.playerShieldMode
    ? `Shield [${s.playerShieldMode}${s.playerShieldExhausted ? '!' : ''}]`
    : 'Shield';
  const nextText = [
    `DOM: ${s.domNodes} nœuds${heapTxt} | Navs SPA: ${s.spaNavCount}`,
    `Watch/Browse: ${s.getWatchHits}/${s.browseHits} | Flags: ${s.ytcfgFlagsPatched} | Trim: ${s.payloadItemsTrimmed || 0}`,
    `SponsorBlock: ${s.sponsorsSkipped} sauts (${s.sponsorSecondsSaved}s) | ${shieldLabel}: ${s.playerShieldPatched || 0}p/${s.playerShieldRecoveries || 0}r/${s.playerShieldToastsHidden || 0}t`,
    `FlashBang: ${s.fbEnabled ? `FIXE ${s.fbBrightnessPct}%` : 'OFF'} | Images: ${s.currentlyOffloadedImages || 0}/${s.imagesOffloaded || 0}`,
    `Télémétrie: ${s.telemetrySilenced} | Chat: ${s.liveChatPruned} | MSE: ${s.mseSecondsFreed}s | Titres: ${s.titlesRestored || 0}`,
  ].join('\n');
  if (nextText) setTextIfChanged(statsBox, 'statsBox', nextText);
}

function formatMsVal(stat, field) {
  if (!stat || typeof stat[field] !== 'number') return '—';
  return `${stat[field]}ms`;
}

function renderTelemetryReport(report) {
  if (!diagBox) return;
  lastDiagReport = report || null;
  if (!report || typeof report !== 'object') {
    setTextIfChanged(diagBox, 'diagBox', 'Télémétrie auto : aucune donnée collectée.');
    return;
  }

  const tm = report.timings || {};
  const res = report.resources || {};
  const tot = report.totals || {};
  const hit = report.prefetchHitRates || {};
  const watchPlay = tm.spaNavToWatchPlayingMs;
  const navFinish = tm.spaNavToFinishMs;
  const peakHeap = res.peakJsHeapMB !== null && res.peakJsHeapMB !== undefined ? `${res.peakJsHeapMB} Mo` : '—';
  const peakDom = res.peakDomNodes > 0 ? String(res.peakDomNodes) : '—';
  const hitPct = hit.overallPct !== null && hit.overallPct !== undefined ? `${hit.overallPct}%` : '—';
  const evCount = Array.isArray(report.recentEvents) ? report.recentEvents.length : 0;

  const nextText = [
    `Télémétrie auto (${report.daysTracked || 0}j | ${report.sessions || 0} sess. | v${report.extensionVersion || '?'})`,
    `Watch SPA: p50 ${formatMsVal(watchPlay, 'p50Ms')} / p95 ${formatMsVal(watchPlay, 'p95Ms')} | Nav: ${formatMsVal(navFinish, 'p50Ms')}`,
    `Prefetch hit: ${hitPct} | Pic RAM: ${peakHeap} | Pic DOM: ${peakDom}`,
    `LongTasks: ${tot.longTasks || 0} (max ${res.maxLongTaskMs || 0}ms) | Recov: ${tot.playerShieldRecoveries || 0} | Evts: ${evCount}`,
  ].join('\n');

  setTextIfChanged(diagBox, 'diagBox', nextText);
}

function renderUpdateState(state) {
  if (!state || typeof state !== 'object') return;
  lastUpdateState = state;
  const curVer = state.currentVersion ? `v${state.currentVersion}` : 'v?';
  const isNativeReady = Boolean(state.nativeReadyVersion);
  const isNativeDownloading = Boolean(state.nativeDownloading && !isNativeReady);
  const hasUpdate = Boolean((state.updateAvailable || isNativeReady) && state.latestVersion);
  const isFirefox = state.browser === 'firefox';
  const canAct = isNativeReady || Boolean(state.downloadUrl || state.releaseUrl);

  if (btnHeaderUpdate) {
    setClass(btnHeaderUpdate, 'is-update', hasUpdate);
    setClass(btnHeaderUpdate, 'is-error', Boolean(state.error) && !hasUpdate);
    setClass(btnHeaderUpdate, 'is-checking', isNativeDownloading);
    btnHeaderUpdate.disabled = isNativeDownloading;
    let tip;
    if (isNativeReady) {
      tip = `Appliquer la mise à jour v${state.latestVersion}`;
    } else if (isNativeDownloading) {
      tip = `Téléchargement v${state.latestVersion} en cours…`;
    } else if (hasUpdate) {
      tip = isFirefox
        ? `Installer la mise à jour v${state.latestVersion}`
        : `Télécharger la mise à jour v${state.latestVersion}`;
    } else if (state.error) {
      tip = `Mise à jour (${curVer}) · ${state.error}`;
    } else if (state.checkedAt) {
      tip = `À jour (${curVer}) · Cliquer pour vérifier`;
    } else {
      tip = `Vérifier les mises à jour (${curVer})`;
    }
    setAttr(btnHeaderUpdate, 'title', tip);
    setAttr(btnHeaderUpdate, 'aria-label', tip);
  }

  if (updateVersionBadge) {
    setTextIfChanged(
      updateVersionBadge,
      'updateVersionBadge',
      hasUpdate ? `v${state.latestVersion} ↑` : curVer
    );
    setClass(updateVersionBadge, 'is-update', hasUpdate);
  }

  if (updateBanner) {
    setClass(updateBanner, 'hidden', !hasUpdate);
  }
  if (hasUpdate && updateBannerText) {
    const bannerMsg = isNativeReady
      ? `Mise à jour v${state.latestVersion} prête`
      : isNativeDownloading
        ? `Téléchargement v${state.latestVersion}…`
        : `Mise à jour v${state.latestVersion} disponible`;
    setTextIfChanged(updateBannerText, 'updateBannerText', bannerMsg);
  }
  if (btnUpdateInstall) {
    setTextIfChanged(
      btnUpdateInstall,
      'btnUpdateInstall',
      isNativeReady ? 'Appliquer' : isFirefox ? 'Installer' : 'Télécharger'
    );
    btnUpdateInstall.disabled = isNativeDownloading || !canAct;
  }

  if (updateSourceInput && document.activeElement !== updateSourceInput) {
    const val = state.source || state.effectiveSource || '';
    if (updateSourceInput.value !== val) updateSourceInput.value = val;
  }
  if (toggleUpdateAuto) {
    toggleUpdateAuto.checked = state.autoCheck !== false;
  }

  if (btnUpdateDownload) {
    setClass(btnUpdateDownload, 'hidden', !hasUpdate || isNativeDownloading);
    setTextIfChanged(
      btnUpdateDownload,
      'btnUpdateDownload',
      isNativeReady
        ? `Appliquer v${state.latestVersion}`
        : isFirefox
          ? `Installer v${state.latestVersion}`
          : `Télécharger v${state.latestVersion}`
    );
    btnUpdateDownload.disabled = !canAct;
  }

  if (updateStatusText) {
    const nativeNote = state.hasNativeUpdateUrl ? ' · Auto-MAJ native active' : '';
    let msg;
    if (state.error) {
      msg = `${curVer} · ${state.error}`;
    } else if (isNativeReady) {
      msg = `${curVer} → v${state.latestVersion} prête · Cliquez Appliquer`;
    } else if (isNativeDownloading) {
      msg = `${curVer} → v${state.latestVersion} · Téléchargement natif en cours…`;
    } else if (hasUpdate) {
      msg = `${curVer} → v${state.latestVersion} disponible${nativeNote}`;
    } else if (state.checkedAt) {
      msg = `${curVer} · À jour${nativeNote}`;
    } else {
      msg = `${curVer} · Prêt${nativeNote}`;
    }
    setTextIfChanged(updateStatusText, 'updateStatusText', msg);
    setClass(updateStatusText, 'is-update', hasUpdate && !state.error);
    setClass(updateStatusText, 'is-error', Boolean(state.error));
  }
}

function configKeyChanged(prev, next, key) {
  if (key === 'sponsorBlockCategories') {
    const a = normalizeCategories(prev && prev.sponsorBlockCategories);
    const b = normalizeCategories(next && next.sponsorBlockCategories);
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return true;
    return false;
  }
  if (key === 'autoDiscardMinutes') {
    return clampAutoDiscardMinutes(prev && prev.autoDiscardMinutes) !== clampAutoDiscardMinutes(next && next.autoDiscardMinutes);
  }
  if (key === 'minRecViews') {
    return clampMinRecViews(prev && prev.minRecViews) !== clampMinRecViews(next && next.minRecViews);
  }
  return (prev ? prev[key] : undefined) !== (next ? next[key] : undefined);
}

function applyConfigToControls(cfg, mergeWithDefaults, skipKpis = false, skipSbUiUpdate = false) {
  const source = cfg && typeof cfg === 'object' ? cfg : {};
  const prevConfig = currentConfig;
  const wasHydrated = configHydrated;
  const merged = mergeWithDefaults
    ? { ...cloneDefaultConfig(), ...source }
    : { ...currentConfig, ...source };

  merged.sponsorBlockCategories = normalizeCategories(merged.sponsorBlockCategories);
  merged.autoDiscardMinutes = clampAutoDiscardMinutes(merged.autoDiscardMinutes);
  merged.minRecViews = clampMinRecViews(merged.minRecViews);

  currentConfig = merged;
  configHydrated = true;

  for (const [key, cb] of checkboxes) {
    const nextChecked = Boolean(currentConfig[key]);
    if (cb.checked !== nextChecked) cb.checked = nextChecked;
  }
  if (codecSelect && currentConfig.codecPolicy && codecSelect.value !== currentConfig.codecPolicy) {
    codecSelect.value = currentConfig.codecPolicy;
  }

  const anyToggleChanged = !wasHydrated || [...checkboxes.keys()].some((k) => configKeyChanged(prevConfig, currentConfig, k));
  if (anyToggleChanged) updateGroupCounts();

  const sbChanged = !wasHydrated || configKeyChanged(prevConfig, currentConfig, 'sponsorBlock') || configKeyChanged(prevConfig, currentConfig, 'sponsorBlockCategories');
  if (!skipSbUiUpdate && sbChanged) updateSponsorBlockCategoriesUI();

  const autoDiscardChanged = !wasHydrated || configKeyChanged(prevConfig, currentConfig, 'autoDiscardBackgroundTabs') || configKeyChanged(prevConfig, currentConfig, 'autoDiscardMinutes');
  if (autoDiscardChanged) updateAutoDiscardDelayUI();

  const minRecViewsChanged = !wasHydrated || configKeyChanged(prevConfig, currentConfig, 'hideLowViewRecs') || configKeyChanged(prevConfig, currentConfig, 'minRecViews');
  if (minRecViewsChanged) updateMinRecViewsUI();

  updateHeaderAndDisabledState();
  if (!skipKpis && hasLiveSnapshot && lastStats) {
    renderKpis(lastStats, currentConfig);
  }
}

let skipNextSbUiSync = false;

function renderSnapshot(snap, options) {
  const fromPoll = Boolean(options && options.fromPoll);
  const ignoreConfig = Boolean(options && options.ignoreConfig);
  if (!snap || !snap.stats) {
    if (fromPoll) return;
    hasLiveSnapshot = false;
    lastStats = null;
    lastTechStatsKey = '';
    setClass(inactiveBanner, 'hidden', false);
    setClass(kpiStrip, 'hidden', true);
    setTextIfChanged(statsBox, 'statsBox', 'Ouvrez un onglet YouTube pour voir les stats en direct.');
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

  const writeSeq = options && options.writeSeq;
  const canSyncConfig = !ignoreConfig && (writeSeq !== undefined
    ? writeSeq === configMutationSeq
    : pendingConfigWrites === 0);
  if (snap.config && typeof snap.config === 'object' && canSyncConfig) {
    if (!configHydrated || !isConfigShallowEqual(currentConfig, snap.config)) {
      applyConfigToControls(snap.config, false, true, skipNextSbUiSync && snap.config.sponsorBlock === currentConfig.sponsorBlock);
      skipNextSbUiSync = false;
    } else {
      skipNextSbUiSync = false;
      updateHeaderAndDisabledState();
    }
  } else {
    updateHeaderAndDisabledState();
  }

  renderKpis(snap.stats, currentConfig);
  renderTechnicalStats(snap.stats);
}
