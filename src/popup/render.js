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

function formatMsVal(stat, field) {
  if (!stat || typeof stat[field] !== 'number') return '—';
  return `${stat[field]}ms`;
}

function renderTelemetryReport(report) {
  if (!diagBox) return;
  lastDiagReport = report || null;
  if (!report || typeof report !== 'object') {
    const emptyMsg = 'Télémétrie auto : aucune donnée collectée.';
    if (lastDiagBoxText !== emptyMsg) {
      lastDiagBoxText = emptyMsg;
      diagBox.textContent = emptyMsg;
    }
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

  if (nextText === lastDiagBoxText) return;
  lastDiagBoxText = nextText;
  diagBox.textContent = nextText;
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

  const canSyncConfig = fromPoll ? pendingConfigWrites === 0 : pendingConfigWrites <= 1;
  if (snap.config && typeof snap.config === 'object' && canSyncConfig) {
    if (!fromPoll || !isConfigShallowEqual(currentConfig, snap.config)) {
      applyConfigToControls(snap.config, false, true);
    }
  } else {
    updateHeaderAndDisabledState();
  }

  renderKpis(snap.stats, currentConfig);
  renderTechnicalStats(snap.stats);
}
