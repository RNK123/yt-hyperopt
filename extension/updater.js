(() => {
  'use strict';

  const UPDATE_ALARM_NAME = 'yt-hyperopt-update-check';
  const UPDATE_CHECK_PERIOD_MINUTES = 720;
  const UPDATE_CONFIG_KEY = 'ytHyperOptUpdateConfig';
  const UPDATE_STATUS_KEY = 'ytHyperOptUpdateStatus';
  const UPDATE_SESSION_READY_KEY = 'ytHyperOptNativeReady';
  const FIREFOX_ADDON_ID = '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}';
  const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

  function compareVersions(a, b) {
    const parse = (raw) =>
      String(raw || '0')
        .trim()
        .replace(/^v/i, '')
        .split('-')[0]
        .split('.')
        .map((part) => {
          const n = Number.parseInt(part, 10);
          return Number.isFinite(n) && n >= 0 ? n : 0;
        });
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
      const va = pa[i] || 0;
      const vb = pb[i] || 0;
      if (va > vb) return 1;
      if (va < vb) return -1;
    }
    return 0;
  }

  function isSafeHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol === 'https:') return true;
      if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
      return false;
    } catch {
      return false;
    }
  }

  function parseUpdateSource(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const ghUrlMatch = trimmed.match(/^https?:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?(?:\/.*)?$/i);
    if (ghUrlMatch) {
      return { kind: 'github', repo: ghUrlMatch[1], display: ghUrlMatch[1] };
    }

    const ghApiMatch = trimmed.match(/^https?:\/\/api\.github\.com\/repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:\/.*)?$/i);
    if (ghApiMatch) {
      return { kind: 'github', repo: ghApiMatch[1], display: ghApiMatch[1] };
    }

    const bareRepo = trimmed.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
    if (GITHUB_REPO_RE.test(bareRepo)) {
      return { kind: 'github', repo: bareRepo, display: bareRepo };
    }

    if (isSafeHttpUrl(trimmed)) {
      const normalized = trimmed.replace(/\/(?:updates\.json|update\.xml)$/i, '/update-meta.json');
      return { kind: 'url', url: normalized, display: trimmed };
    }

    return null;
  }

  function getManifestInfo(ext) {
    try {
      const m = ext?.runtime?.getManifest?.();
      if (m && typeof m === 'object') {
        const geckoUrl = m.browser_specific_settings?.gecko?.update_url || '';
        const chromiumUrl = m.update_url || '';
        const isFirefox = Boolean(m.browser_specific_settings?.gecko?.id);
        return {
          version: typeof m.version === 'string' ? m.version : '0.0.0',
          browser: isFirefox ? 'firefox' : 'chromium',
          nativeUpdateUrl: (isFirefox ? geckoUrl : chromiumUrl) || geckoUrl || chromiumUrl || '',
          addonId: m.browser_specific_settings?.gecko?.id || FIREFOX_ADDON_ID,
        };
      }
    } catch {}
    const ua = typeof globalThis.navigator?.userAgent === 'string' ? globalThis.navigator.userAgent : '';
    return {
      version: '0.0.0',
      browser: /firefox/i.test(ua) ? 'firefox' : 'chromium',
      nativeUpdateUrl: '',
      addonId: FIREFOX_ADDON_ID,
    };
  }

  function extractFromGitHubRelease(rel, browser) {
    const latestVersion = String(rel?.tag_name || '').trim().replace(/^v/i, '');
    const releaseUrl = isSafeHttpUrl(rel?.html_url) ? rel.html_url : null;
    const assets = Array.isArray(rel?.assets) ? rel.assets : [];
    const pickAsset = (name) => {
      const hit = assets.find((a) => a && a.name === name && isSafeHttpUrl(a.browser_download_url));
      return hit ? hit.browser_download_url : null;
    };
    const downloadUrl =
      browser === 'firefox'
        ? pickAsset('yt-hyperopt-firefox.xpi') || releaseUrl
        : pickAsset('yt-hyperopt-chromium.crx') || pickAsset('yt-hyperopt-chromium.zip') || releaseUrl;
    return { latestVersion, downloadUrl, releaseUrl };
  }

  function extractFromJsonManifest(data, browser, addonId) {
    if (!data || typeof data !== 'object') return { latestVersion: '', downloadUrl: null, releaseUrl: null };
    if (typeof data.version === 'string') {
      const releaseUrl = isSafeHttpUrl(data.releasePageUrl) ? data.releasePageUrl : null;
      const candidate =
        browser === 'firefox'
          ? data.firefox?.url
          : data.chromium?.crxUrl || data.chromium?.zipUrl;
      const downloadUrl = isSafeHttpUrl(candidate) ? candidate : releaseUrl;
      return { latestVersion: data.version.trim().replace(/^v/i, ''), downloadUrl, releaseUrl };
    }
    const updates = data.addons?.[addonId]?.updates;
    if (Array.isArray(updates) && updates.length > 0) {
      let best = updates[0];
      for (let i = 1; i < updates.length; i += 1) {
        if (compareVersions(updates[i]?.version, best?.version) > 0) best = updates[i];
      }
      const latestVersion = String(best?.version || '').trim().replace(/^v/i, '');
      const downloadUrl = isSafeHttpUrl(best?.update_link) ? best.update_link : null;
      const releaseUrl = isSafeHttpUrl(best?.update_info_url) ? best.update_info_url : downloadUrl;
      return { latestVersion, downloadUrl, releaseUrl };
    }
    return { latestVersion: '', downloadUrl: null, releaseUrl: null };
  }

  function callRequestUpdateCheck(ext, timeoutMs = 15000) {
    const fn = ext?.runtime?.requestUpdateCheck;
    if (typeof fn !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(val);
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(null), timeoutMs);
        timer?.unref?.();
      }
      try {
        const ret = fn.call(ext.runtime, (status, details) => {
          finish({ status, version: details?.version || null });
        });
        if (ret && typeof ret.then === 'function') {
          ret.then(
            (res) => {
              if (res && typeof res === 'object') {
                finish({ status: res.status || 'no_update', version: res.version || res.details?.version || null });
              } else {
                finish(null);
              }
            },
            () => finish(null)
          );
        }
      } catch {
        try {
          const ret = fn.call(ext.runtime);
          if (ret && typeof ret.then === 'function') {
            ret.then(
              (res) =>
                finish(
                  res && typeof res === 'object'
                    ? { status: res.status || 'no_update', version: res.version || res.details?.version || null }
                    : null
                ),
              () => finish(null)
            );
          } else {
            finish(null);
          }
        } catch {
          finish(null);
        }
      }
    });
  }

  async function hasAudibleYouTubeTab(ext) {
    try {
      if (!ext?.tabs?.query) return false;
      const tabs = await ext.tabs.query({
        url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'],
      });
      return Array.isArray(tabs) && tabs.some((t) => Boolean(t?.audible));
    } catch {
      return false;
    }
  }

  function createUpdateChecker(ext, options = {}) {
    let cachedUpdateAvailable = false;
    let checkInFlight = null;
    let sessionReadyVersion = null;
    const onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : null;

    async function readUpdateConfig() {
      let stored = null;
      try {
        if (ext?.storage?.local?.get) {
          const data = await ext.storage.local.get(UPDATE_CONFIG_KEY);
          if (data && typeof data[UPDATE_CONFIG_KEY] === 'object' && data[UPDATE_CONFIG_KEY]) {
            stored = data[UPDATE_CONFIG_KEY];
          }
        }
      } catch {}
      return normalizeUpdateConfig(stored);
    }

    function normalizeUpdateConfig(stored) {
      const info = getManifestInfo(ext);
      const manifestParsed = parseUpdateSource(info.nativeUpdateUrl);
      const userSource = typeof stored?.source === 'string' ? stored.source.trim() : '';
      const effectiveSource = userSource || (manifestParsed ? manifestParsed.display : '');
      return {
        source: userSource,
        effectiveSource,
        autoCheck: stored?.autoCheck !== false,
        autoApply: stored?.autoApply !== false,
        hasNativeUpdateUrl: Boolean(info.nativeUpdateUrl),
        canRequestNativeCheck: typeof ext?.runtime?.requestUpdateCheck === 'function',
        currentVersion: info.version,
        browser: info.browser,
        addonId: info.addonId,
      };
    }

    async function readConfigAndStatus() {
      let storedCfg = null;
      let rawStatus = null;
      try {
        if (ext?.storage?.local?.get) {
          const data = await ext.storage.local.get([UPDATE_CONFIG_KEY, UPDATE_STATUS_KEY]);
          if (data && typeof data[UPDATE_CONFIG_KEY] === 'object' && data[UPDATE_CONFIG_KEY]) {
            storedCfg = data[UPDATE_CONFIG_KEY];
          }
          if (data && typeof data[UPDATE_STATUS_KEY] === 'object' && data[UPDATE_STATUS_KEY]) {
            rawStatus = data[UPDATE_STATUS_KEY];
          }
        }
      } catch {}
      return { cfg: normalizeUpdateConfig(storedCfg), rawStatus };
    }

    async function readUpdateStatus() {
      try {
        if (ext?.storage?.local?.get) {
          const data = await ext.storage.local.get(UPDATE_STATUS_KEY);
          if (data && typeof data[UPDATE_STATUS_KEY] === 'object' && data[UPDATE_STATUS_KEY]) {
            return data[UPDATE_STATUS_KEY];
          }
        }
      } catch {}
      return null;
    }

    async function writeUpdateStatus(status) {
      cachedUpdateAvailable = Boolean(status?.updateAvailable || status?.nativeReadyVersion);
      try {
        if (ext?.storage?.local?.set) {
          await ext.storage.local.set({ [UPDATE_STATUS_KEY]: status });
        }
      } catch {}
      if (onStatusChange) {
        try {
          await onStatusChange(status);
        } catch {}
      }
    }

    async function readSessionReadyVersion() {
      if (typeof sessionReadyVersion === 'string' && sessionReadyVersion) return sessionReadyVersion;
      try {
        if (ext?.storage?.session?.get) {
          const data = await ext.storage.session.get(UPDATE_SESSION_READY_KEY);
          if (typeof data?.[UPDATE_SESSION_READY_KEY] === 'string' && data[UPDATE_SESSION_READY_KEY]) {
            sessionReadyVersion = data[UPDATE_SESSION_READY_KEY];
            return sessionReadyVersion;
          }
        }
      } catch {}
      return null;
    }

    async function writeSessionReadyVersion(ver) {
      sessionReadyVersion = typeof ver === 'string' && ver ? ver : null;
      try {
        if (ext?.storage?.session?.set) {
          await ext.storage.session.set({ [UPDATE_SESSION_READY_KEY]: sessionReadyVersion });
        }
      } catch {}
    }

    async function buildState(cfg, rawStatus) {
      const rawReady = cfg.browser === 'firefox' ? null : await readSessionReadyVersion();
      const nativeReadyVersion = rawReady && compareVersions(rawReady, cfg.currentVersion) > 0 ? rawReady : null;
      const rawLatest = typeof rawStatus?.latestVersion === 'string' ? rawStatus.latestVersion : null;
      const latestVersion = nativeReadyVersion || rawLatest;
      const updateAvailable = Boolean(
        nativeReadyVersion || (latestVersion && compareVersions(latestVersion, cfg.currentVersion) > 0)
      );
      const nativeDownloading = Boolean(rawStatus?.nativeDownloading && updateAvailable && !nativeReadyVersion);
      cachedUpdateAvailable = updateAvailable;
      return {
        currentVersion: cfg.currentVersion,
        browser: cfg.browser,
        source: cfg.source,
        effectiveSource: cfg.effectiveSource,
        autoCheck: cfg.autoCheck,
        autoApply: cfg.autoApply,
        hasNativeUpdateUrl: cfg.hasNativeUpdateUrl,
        canRequestNativeCheck: cfg.canRequestNativeCheck,
        latestVersion,
        nativeReadyVersion,
        nativeDownloading,
        updateAvailable,
        downloadUrl: updateAvailable && isSafeHttpUrl(rawStatus?.downloadUrl) ? rawStatus.downloadUrl : null,
        releaseUrl: isSafeHttpUrl(rawStatus?.releaseUrl) ? rawStatus.releaseUrl : null,
        checkedAt: typeof rawStatus?.checkedAt === 'number' ? rawStatus.checkedAt : null,
        error: typeof rawStatus?.error === 'string' ? rawStatus.error : null,
      };
    }

    async function getState(preloaded = null) {
      const { cfg, rawStatus } = preloaded || (await readConfigAndStatus());
      return buildState(cfg, rawStatus);
    }

    let lastAlarmScheduled = null;

    async function syncAlarm(preloadedCfg = null) {
      try {
        if (!ext?.alarms) return;
        const cfg = preloadedCfg || (await readUpdateConfig());
        const hasSource = Boolean(parseUpdateSource(cfg.effectiveSource) || (cfg.hasNativeUpdateUrl && cfg.canRequestNativeCheck));
        const shouldSchedule = Boolean(cfg.autoCheck && hasSource);
        if (lastAlarmScheduled === shouldSchedule) return;
        if (shouldSchedule) {
          const existing = ext.alarms.get ? await ext.alarms.get(UPDATE_ALARM_NAME) : null;
          if (!existing) {
            ext.alarms.create?.(UPDATE_ALARM_NAME, { periodInMinutes: UPDATE_CHECK_PERIOD_MINUTES });
          }
        } else if (ext.alarms.get && ext.alarms.clear) {
          const existing = await ext.alarms.get(UPDATE_ALARM_NAME);
          if (existing) await ext.alarms.clear(UPDATE_ALARM_NAME);
        }
        lastAlarmScheduled = shouldSchedule;
      } catch {}
    }

    async function setConfig(partial) {
      const { cfg: prev, rawStatus } = await readConfigAndStatus();
      const rawSource = typeof partial?.source === 'string' ? partial.source.trim() : prev.source;
      if (rawSource && !parseUpdateSource(rawSource)) {
        return { ok: false, error: 'Source invalide (ex. utilisateur/yt-hyperopt ou URL HTTPS).' };
      }
      const next = {
        source: rawSource,
        autoCheck: typeof partial?.autoCheck === 'boolean' ? partial.autoCheck : prev.autoCheck,
        autoApply: typeof partial?.autoApply === 'boolean' ? partial.autoApply : prev.autoApply,
      };
      try {
        if (ext?.storage?.local?.set) {
          await ext.storage.local.set({ [UPDATE_CONFIG_KEY]: next });
        }
      } catch {}
      const nextCfg = normalizeUpdateConfig(next);
      await syncAlarm(nextCfg);
      return { ok: true, state: await buildState(nextCfg, rawStatus) };
    }

    async function handleNativeUpdateAvailable(details) {
      const cfg = await readUpdateConfig();
      const nextVersion = String(details?.version || '').trim().replace(/^v/i, '');
      if (!nextVersion || compareVersions(nextVersion, cfg.currentVersion) <= 0) return;
      await writeSessionReadyVersion(nextVersion);
      const prevStatus = (await readUpdateStatus()) || {};
      await writeUpdateStatus({
        ...prevStatus,
        latestVersion: nextVersion,
        nativeReadyVersion: nextVersion,
        nativeDownloading: false,
        updateAvailable: true,
        checkedAt: Date.now(),
        error: null,
      });

      // Auto-apply native Chromium staged update immediately if no YouTube video is currently playing audio.
      if (cfg.autoApply && typeof ext?.runtime?.reload === 'function') {
        const playing = await hasAudibleYouTubeTab(ext);
        if (!playing) {
          await writeSessionReadyVersion(null);
          try {
            ext.runtime.reload();
          } catch {}
        }
      }
    }

    async function onExtensionUpdated() {
      await writeSessionReadyVersion(null);
      const cfg = await readUpdateConfig();
      const prev = await readUpdateStatus();
      if (!prev) return;
      const stillNewer = prev.latestVersion && compareVersions(prev.latestVersion, cfg.currentVersion) > 0;
      await writeUpdateStatus({
        latestVersion: stillNewer ? prev.latestVersion : cfg.currentVersion,
        nativeReadyVersion: null,
        nativeDownloading: false,
        updateAvailable: Boolean(stillNewer),
        downloadUrl: stillNewer ? prev.downloadUrl : null,
        releaseUrl: prev.releaseUrl || null,
        checkedAt: Date.now(),
        error: null,
      });
    }

    async function applyNativeUpdate() {
      const state = await getState();
      if (state.nativeReadyVersion && typeof ext?.runtime?.reload === 'function') {
        const readyVer = state.nativeReadyVersion;
        await writeSessionReadyVersion(null);
        const prevStatus = (await readUpdateStatus()) || {};
        await writeUpdateStatus({
          ...prevStatus,
          nativeReadyVersion: null,
          nativeDownloading: false,
        });
        try {
          ext.runtime.reload();
          return { ok: true, reloading: true, version: readyVer };
        } catch {
          return { ok: false, error: 'Échec du rechargement de l’extension.' };
        }
      }
      if (state.hasNativeUpdateUrl && state.canRequestNativeCheck) {
        const nativeRes = await callRequestUpdateCheck(ext);
        if (nativeRes?.status === 'update_available') {
          return { ok: true, downloading: true, version: nativeRes.version };
        }
      }
      return { ok: false, error: 'Aucune mise à jour native prête à appliquer.' };
    }

    async function checkForUpdate(overrideSource = null) {
      if (checkInFlight) return checkInFlight;
      checkInFlight = (async () => {
        const { cfg, rawStatus } = await readConfigAndStatus();
        const prevStatus = rawStatus || {};
        const now = Date.now();

        // 1. Native Chromium runtime.requestUpdateCheck() when baked update_url is active
        if (cfg.browser === 'chromium' && cfg.hasNativeUpdateUrl && cfg.canRequestNativeCheck) {
          const nativeRes = await callRequestUpdateCheck(ext);
          if (nativeRes && nativeRes.status === 'update_available') {
            const ver = String(nativeRes.version || '').trim().replace(/^v/i, '') || prevStatus.latestVersion || null;
            const nextStatus = {
              ...prevStatus,
              latestVersion: ver,
              nativeReadyVersion: prevStatus.nativeReadyVersion || null,
              nativeDownloading: !prevStatus.nativeReadyVersion,
              updateAvailable: true,
              checkedAt: now,
              error: null,
            };
            await writeUpdateStatus(nextStatus);
            return { ok: true, native: true, state: await buildState(cfg, nextStatus) };
          }
          if (nativeRes && nativeRes.status === 'no_update' && !overrideSource && !cfg.effectiveSource) {
            const nextStatus = {
              ...prevStatus,
              latestVersion: cfg.currentVersion,
              nativeReadyVersion: null,
              nativeDownloading: false,
              updateAvailable: false,
              checkedAt: now,
              error: null,
            };
            await writeUpdateStatus(nextStatus);
            return { ok: true, native: true, state: await buildState(cfg, nextStatus) };
          }
        }

        // 2. Remote GitHub Releases API or custom update-meta.json / updates.json check
        const rawSource = typeof overrideSource === 'string' && overrideSource.trim()
          ? overrideSource.trim()
          : cfg.effectiveSource;
        const parsed = parseUpdateSource(rawSource);
        if (!parsed) {
          const errStatus = {
            latestVersion: prevStatus.nativeReadyVersion || null,
            nativeReadyVersion: prevStatus.nativeReadyVersion || null,
            nativeDownloading: false,
            updateAvailable: Boolean(prevStatus.nativeReadyVersion),
            downloadUrl: null,
            releaseUrl: null,
            checkedAt: now,
            error: 'Aucune source configurée (ex. utilisateur/yt-hyperopt).',
          };
          await writeUpdateStatus(errStatus);
          return { ok: false, error: errStatus.error, state: await buildState(cfg, errStatus) };
        }
        if (typeof globalThis.fetch !== 'function') {
          return { ok: false, error: 'API fetch indisponible.', state: await buildState(cfg, rawStatus) };
        }

        const url =
          parsed.kind === 'github'
            ? `https://api.github.com/repos/${parsed.repo}/releases/latest`
            : parsed.url;
        const headers = parsed.kind === 'github'
          ? { Accept: 'application/vnd.github+json' }
          : { Accept: 'application/json' };

        const ac = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
        const timeoutId =
          ac && typeof globalThis.setTimeout === 'function'
            ? globalThis.setTimeout(() => {
                try { ac.abort(); } catch {}
              }, 8_000)
            : null;
        try {
          const res = await globalThis.fetch(
            url,
            ac ? { credentials: 'omit', headers, signal: ac.signal } : { credentials: 'omit', headers }
          );
          if (!res.ok) {
            const msg = res.status === 404 ? 'Aucune release trouvée.' : `Erreur HTTP ${res.status}.`;
            const nextStatus = {
              ...prevStatus,
              latestVersion: prevStatus.nativeReadyVersion || null,
              updateAvailable: Boolean(prevStatus.nativeReadyVersion),
              downloadUrl: null,
              releaseUrl: null,
              checkedAt: now,
              error: msg,
            };
            await writeUpdateStatus(nextStatus);
            return { ok: false, error: msg, state: await buildState(cfg, nextStatus) };
          }
          const json = await res.json();
          const extracted =
            parsed.kind === 'github'
              ? extractFromGitHubRelease(json, cfg.browser)
              : extractFromJsonManifest(json, cfg.browser, cfg.addonId);

          if (!extracted.latestVersion) {
            const msg = 'Format de manifeste de mise à jour invalide.';
            const nextStatus = {
              ...prevStatus,
              latestVersion: prevStatus.nativeReadyVersion || null,
              updateAvailable: Boolean(prevStatus.nativeReadyVersion),
              downloadUrl: null,
              releaseUrl: null,
              checkedAt: now,
              error: msg,
            };
            await writeUpdateStatus(nextStatus);
            return { ok: false, error: msg, state: await buildState(cfg, nextStatus) };
          }

          const updateAvailable = compareVersions(extracted.latestVersion, cfg.currentVersion) > 0;
          const nextStatus = {
            latestVersion: extracted.latestVersion,
            nativeReadyVersion: prevStatus.nativeReadyVersion || null,
            nativeDownloading: Boolean(prevStatus.nativeDownloading && updateAvailable && !prevStatus.nativeReadyVersion),
            updateAvailable,
            downloadUrl: extracted.downloadUrl,
            releaseUrl: extracted.releaseUrl,
            checkedAt: now,
            error: null,
          };
          await writeUpdateStatus(nextStatus);
          return { ok: true, state: await buildState(cfg, nextStatus) };
        } catch (err) {
          const msg = err?.name === 'AbortError' ? 'Délai dépassé (8 s).' : 'Impossible de contacter la source.';
          const nextStatus = {
            ...prevStatus,
            latestVersion: prevStatus.nativeReadyVersion || null,
            updateAvailable: Boolean(prevStatus.nativeReadyVersion),
            downloadUrl: null,
            releaseUrl: null,
            checkedAt: now,
            error: msg,
          };
          await writeUpdateStatus(nextStatus);
          return { ok: false, error: msg, state: await buildState(cfg, nextStatus) };
        } finally {
          if (timeoutId !== null && typeof globalThis.clearTimeout === 'function') {
            globalThis.clearTimeout(timeoutId);
          }
        }
      })();
      try {
        return await checkInFlight;
      } finally {
        checkInFlight = null;
      }
    }

    async function openDownload(requestedUrl = null) {
      const state = await getState();
      const target = isSafeHttpUrl(requestedUrl)
        ? requestedUrl
        : isSafeHttpUrl(state.downloadUrl)
          ? state.downloadUrl
          : isSafeHttpUrl(state.releaseUrl)
            ? state.releaseUrl
            : null;
      if (!target) return { ok: false, error: 'Aucun lien de téléchargement disponible.' };
      if (ext?.tabs?.create) {
        await ext.tabs.create({ url: target });
        return { ok: true, url: target };
      }
      return { ok: false, error: 'Impossible d’ouvrir un onglet.' };
    }

    // Only listen to runtime.onUpdateAvailable on Chromium.
    // On Firefox, registering this listener postpones native AddonManager updates instead of applying them immediately.
    const bootManifestInfo = getManifestInfo(ext);
    if (bootManifestInfo.browser !== 'firefox' && ext?.runtime?.onUpdateAvailable?.addListener) {
      ext.runtime.onUpdateAvailable.addListener((details) => {
        handleNativeUpdateAvailable(details).catch(() => {});
      });
    }

    return {
      ALARM_NAME: UPDATE_ALARM_NAME,
      hasUpdateAvailable: () => cachedUpdateAvailable,
      getState,
      setConfig,
      syncAlarm,
      checkForUpdate,
      applyNativeUpdate,
      onExtensionUpdated,
      openDownload,
    };
  }

  globalThis.__YTHO_UPDATER__ = Object.freeze({
    UPDATE_ALARM_NAME,
    compareVersions,
    parseUpdateSource,
    isSafeHttpUrl,
    createUpdateChecker,
  });
})();
