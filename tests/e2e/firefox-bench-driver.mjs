import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function zipDirToXpi(srcDir, outXpi) {
  execFileSync(
    'python3',
    [
      '-c',
      `import os, zipfile, sys
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, _, files in os.walk(src):
        for f in files:
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, src))
`,
      srcDir,
      outXpi,
    ],
    { stdio: 'ignore' }
  );
}

function readExtId(extPath) {
  if (fs.statSync(extPath).isDirectory()) {
    const m = JSON.parse(fs.readFileSync(path.join(extPath, 'manifest.json'), 'utf8'));
    return m?.browser_specific_settings?.gecko?.id || '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}';
  }
  return '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}';
}

export function installTargetExtension(profileDir, extPath) {
  if (!extPath) return;
  const extDir = path.join(profileDir, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const extId = readExtId(extPath);
  const destXpi = path.join(extDir, `${extId}.xpi`);
  if (fs.statSync(extPath).isDirectory()) zipDirToXpi(extPath, destXpi);
  else fs.copyFileSync(extPath, destXpi);
}

export function writeUserJs(profileDir) {
  fs.writeFileSync(
    path.join(profileDir, 'user.js'),
    `
user_pref("extensions.autoDisableScopes", 0);
user_pref("extensions.enabledScopes", 15);
user_pref("xpinstall.signatures.required", false);
user_pref("media.autoplay.default", 0);
user_pref("media.autoplay.blocking_policy", 0);
user_pref("media.volume_scale", "0.0");
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("datareporting.healthreport.uploadEnabled", false);
user_pref("toolkit.telemetry.enabled", false);
user_pref("app.normandy.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.tabs.warnOnClose", false);
`
  );
}

const PRELOAD_OBSERVER_JS = `(() => {
  if (window.__ythoFfBench) return;
  const b = (window.__ythoFfBench = {
    fcp: null,
    lcp: null,
    jankTotalMs: 0,
    jankCount: 0,
    jankActive: true,
    _jankLast: performance.now(),
    navFinishAt: null,
    resetJank() {
      this.jankTotalMs = 0;
      this.jankCount = 0;
      this._jankLast = performance.now();
      this.jankActive = true;
    },
    pauseJank() {
      this.jankActive = false;
    },
  });
  setInterval(() => {
    const now = performance.now();
    if (b.jankActive) {
      const gap = now - b._jankLast;
      if (gap > 75) {
        b.jankTotalMs += gap - 25;
        b.jankCount += 1;
      }
    }
    b._jankLast = now;
  }, 25);
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name === 'first-contentful-paint' && b.fcp === null) b.fcp = e.startTime;
      }
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (entries.length) b.lcp = entries[entries.length - 1].startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  document.addEventListener('yt-navigate-finish', () => {
    b.navFinishAt = performance.now();
  }, true);
})();`;

function buildDriverBgJs(port, scenarios, homeUrl, watchUrl, warmWatchUrl) {
  return `
const SERVER = "http://127.0.0.1:${port}";
const SCENARIOS = ${JSON.stringify(scenarios)};
const HOME_URL = ${JSON.stringify(homeUrl)};
const WATCH_URL = ${JSON.stringify(watchUrl)};
const WARM_WATCH_URL = ${JSON.stringify(warmWatchUrl)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(p, data) {
  await fetch(SERVER + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

async function evalMain(tabId, func, args = []) {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const res = await browser.scripting.executeScript({ target: { tabId }, world: "MAIN", func, args });
      return res && res[0] ? res[0].result : null;
    } catch (err) {
      if (attempt < 14 && /Missing host permission|No tab with id|Frame .* was removed/i.test(String(err))) {
        await sleep(100);
        continue;
      }
      throw err;
    }
  }
  return null;
}

async function seedCookies() {
  const exp = Math.floor(Date.now() / 1000) + 365 * 86400;
  for (const c of [
    { name: "SOCS", value: "CAISHAgBEhJnd3NfMjAyNDAxMDItMF9SQzIaAmVuIAEaBgiA_LyuBg" },
    { name: "CONSENT", value: "YES+cb.20240101-00-p0.en+FX+999" },
  ]) {
    try {
      await browser.cookies.set({ url: "https://www.youtube.com/", domain: ".youtube.com", path: "/", secure: true, expirationDate: exp, ...c });
    } catch {}
  }
}

async function registerPreload() {
  try {
    await browser.scripting.registerContentScripts([{
      id: "ytho-ff-bench-preload", matches: ["https://www.youtube.com/*"], js: ["preload.js"], runAt: "document_start", world: "MAIN",
    }]);
  } catch {}
}

async function dismissConsentIfPresent(tabId) {
  try {
    await evalMain(tabId, () => {
      const btns = Array.from(document.querySelectorAll('ytd-consent-bump-v2-lightbox button, form[action*="consent.youtube.com"] button'));
      const vis = btns.filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      const target = vis.find((b) => /reject all|refuse|decline|tout refuser/i.test(b.textContent || b.getAttribute('aria-label') || ''))
        || vis.find((b) => /accept all|agree|tout accepter/i.test(b.textContent || b.getAttribute('aria-label') || ''))
        || vis[0];
      if (target) target.click();
    });
  } catch {}
}

async function resetTabToBlank(tabId) {
  await browser.tabs.update(tabId, { url: "about:blank" });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const t = await browser.tabs.get(tabId);
      if (t && t.url === "about:blank" && t.status === "complete") break;
    } catch {}
    await sleep(40);
  }
  await sleep(60);
}

async function measureWatch(tabId, url) {
  await resetTabToBlank(tabId);
  await browser.tabs.update(tabId, { url });
  const deadline = Date.now() + 22000;
  let watchUiVisibleMs = null;
  let videoReadyMs = null;
  while (Date.now() < deadline) {
    await sleep(80);
    let v = null;
    try {
      v = await evalMain(tabId, () => {
        if (!location.href.startsWith('https://www.youtube.com')) return null;
        const nav = performance.getEntriesByType('navigation')[0];
        const player = document.querySelector('#movie_player');
        const pr = player ? player.getBoundingClientRect() : null;
        const title = document.querySelector('ytd-watch-metadata h1, #title h1');
        const tr = title ? title.getBoundingClientRect() : null;
        const uiVis = !!(pr && pr.width > 100 && pr.height > 100 && tr && tr.height > 0);
        const vid = document.querySelector('video.html5-main-video');
        return { dcl: nav ? nav.domContentLoadedEventEnd : 0, uiVis, vidReady: !!(vid && vid.readyState >= 2), now: performance.now() };
      });
    } catch { continue; }
    if (!v) continue;
    if (v.uiVis && watchUiVisibleMs === null) watchUiVisibleMs = Math.round(v.now);
    if (v.vidReady && videoReadyMs === null) videoReadyMs = Math.round(v.now);
    if (v.dcl > 0 && watchUiVisibleMs !== null && (videoReadyMs !== null || v.now > 7000) && v.now > 2500) break;
  }
  await dismissConsentIfPresent(tabId);
  const fin = await evalMain(tabId, () => {
    const nav = performance.getEntriesByType('navigation')[0];
    const b = window.__ythoFfBench || {};
    b.pauseJank?.();
    const boot = window[Symbol.for('ytho.boot.v1')] || null;
    return {
      responseEndMs: nav ? Math.round(nav.responseEnd) : null,
      domInteractiveMs: nav ? Math.round(nav.domInteractive) : null,
      dclMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      fcpMs: b.fcp !== null ? Math.round(b.fcp) : null,
      navReadyMs: b.navFinishAt !== null ? Math.round(b.navFinishAt) : (nav ? Math.round(nav.loadEventEnd) : null),
      jankTotalMs: Math.round(b.jankTotalMs || 0),
      jankCount: b.jankCount || 0,
      domNodes: document.getElementsByTagName('*').length,
      coreLoaded: !!(boot || document.documentElement.hasAttribute('data-ytho-cfg')),
      deferredLoaded: !!(boot && boot.deferredBooted),
    };
  });
  const postResponseToUiMs = (watchUiVisibleMs !== null && fin.responseEndMs !== null) ? Math.max(0, watchUiVisibleMs - fin.responseEndMs) : null;
  const postResponseToVideoMs = (videoReadyMs !== null && fin.responseEndMs !== null) ? Math.max(0, videoReadyMs - fin.responseEndMs) : null;
  const postDclToUiMs = (watchUiVisibleMs !== null && fin.dclMs !== null) ? Math.max(0, watchUiVisibleMs - fin.dclMs) : null;
  const postDclToVideoMs = (videoReadyMs !== null && fin.dclMs !== null) ? Math.max(0, videoReadyMs - fin.dclMs) : null;
  return { ...fin, watchUiVisibleMs, postResponseToUiMs, postDclToUiMs, videoReadyMs, postResponseToVideoMs, postDclToVideoMs };
}

async function measureHome(tabId, allowRetry = false) {
  await resetTabToBlank(tabId);
  await browser.tabs.update(tabId, { url: HOME_URL });
  const deadline = Date.now() + 20000;
  let firstCardVisibleMs = null;
  let feedHydratedMs = null;
  while (Date.now() < deadline) {
    await sleep(80);
    let v = null;
    try {
      v = await evalMain(tabId, () => {
        if (!location.href.startsWith('https://www.youtube.com')) return null;
        const nav = performance.getEntriesByType('navigation')[0];
        const cards = Array.from(document.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer'));
        let visCards = 0;
        for (const c of cards) { const r = c.getBoundingClientRect(); if (r.width > 50 && r.height > 50) visCards++; }
        const img = document.querySelector('ytd-rich-item-renderer a#thumbnail img, ytd-rich-item-renderer yt-thumbnail-view-model img, ytd-rich-item-renderer img.ytCoreImageHost');
        return { dcl: nav ? nav.domContentLoadedEventEnd : 0, visCards, imgReady: !!(img && img.complete && img.naturalWidth > 0), now: performance.now() };
      });
    } catch { continue; }
    if (!v) continue;
    if (allowRetry && v.dcl > 0 && v.visCards === 0 && v.now > 2500) return await measureHome(tabId, false);
    if ((v.imgReady || v.visCards >= 1) && firstCardVisibleMs === null) firstCardVisibleMs = Math.round(v.now);
    if (v.visCards >= 6 && feedHydratedMs === null) feedHydratedMs = Math.round(v.now);
    if (v.dcl > 0 && firstCardVisibleMs !== null && (feedHydratedMs !== null || v.now > 6500) && v.now > Math.max(2200, firstCardVisibleMs + 500)) break;
  }
  const fin = await evalMain(tabId, () => {
    const nav = performance.getEntriesByType('navigation')[0];
    const b = window.__ythoFfBench || {};
    b.pauseJank?.();
    const boot = window[Symbol.for('ytho.boot.v1')] || null;
    return {
      responseEndMs: nav ? Math.round(nav.responseEnd) : null,
      domInteractiveMs: nav ? Math.round(nav.domInteractive) : null,
      dclMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      fcpMs: b.fcp !== null ? Math.round(b.fcp) : null,
      lcpMs: b.lcp !== null ? Math.round(b.lcp) : null,
      jankTotalMs: Math.round(b.jankTotalMs || 0),
      jankCount: b.jankCount || 0,
      domNodes: document.getElementsByTagName('*').length,
      cardCount: document.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer').length,
      coreLoaded: !!(boot || document.documentElement.hasAttribute('data-ytho-cfg')),
      deferredLoaded: !!(boot && boot.deferredBooted),
    };
  });
  const postResponseToFirstCardMs = (firstCardVisibleMs !== null && fin.responseEndMs !== null) ? Math.max(0, firstCardVisibleMs - fin.responseEndMs) : null;
  const postResponseToHydratedMs = (feedHydratedMs !== null && fin.responseEndMs !== null) ? Math.max(0, feedHydratedMs - fin.responseEndMs) : null;
  const postDclToFirstCardMs = (firstCardVisibleMs !== null && fin.dclMs !== null) ? Math.max(0, firstCardVisibleMs - fin.dclMs) : null;
  const postDclToHydratedMs = (feedHydratedMs !== null && fin.dclMs !== null) ? Math.max(0, feedHydratedMs - fin.dclMs) : null;
  return { ...fin, firstCardVisibleMs, feedHydratedMs, postResponseToFirstCardMs, postResponseToHydratedMs, postDclToFirstCardMs, postDclToHydratedMs };
}

async function measureSpaClickToWatch(tabId, selector, requireTitleChange) {
  const prep = await evalMain(tabId, (sel) => {
    const links = Array.from(document.querySelectorAll(sel));
    let target = null;
    for (const a of links) {
      if (!(a.getAttribute('href') || '').includes('/watch?v=')) continue;
      const r = a.getBoundingClientRect();
      if (r.width >= 30 && r.height >= 16 && r.top >= 0 && r.bottom <= window.innerHeight) { target = a; break; }
    }
    if (!target) return null;
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true }));
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
    target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    window.__ythoSpaTarget = target;
    return { href: target.getAttribute('href') };
  }, [selector]);
  if (!prep) return { clickToUiMs: null, navFinishMs: null, clickToVideoReadyMs: null, jankTotalMs: null, domNodes: null };
  await sleep(65);
  const pre = await evalMain(tabId, () => {
    const b = window.__ythoFfBench || {};
    b.navFinishAt = null;
    b.resetJank?.();
    const vid = document.querySelector('video.html5-main-video');
    const prevTitle = (document.querySelector('ytd-watch-metadata h1, #title h1')?.textContent || '').trim();
    const prevUrl = location.href;
    const prevSrc = vid ? vid.currentSrc : '';
    const t0 = performance.now();
    const target = window.__ythoSpaTarget;
    if (target) {
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      target.click();
    }
    return { t0, prevUrl, prevSrc, prevTitle };
  });
  const deadline = Date.now() + 14000;
  let clickToUiMs = null, navFinishMs = null, clickToVideoReadyMs = null;
  while (Date.now() < deadline) {
    await sleep(50);
    const v = await evalMain(tabId, (prevUrl, prevSrc, prevTitle, reqChange) => {
      const b = window.__ythoFfBench || {};
      const urlChanged = location.href !== prevUrl;
      const pr = document.querySelector('#movie_player')?.getBoundingClientRect() || null;
      const title = document.querySelector('ytd-watch-metadata h1, #title h1');
      const tr = title ? title.getBoundingClientRect() : null;
      const curTitle = (title?.textContent || '').trim();
      const optTitle = document.querySelector('#ytho-opt-title');
      const optVis = !!(optTitle && optTitle.getBoundingClientRect().height > 0);
      const titleOk = !reqChange || optVis || (curTitle.length > 0 && curTitle !== prevTitle);
      const uiVis = !!(urlChanged && pr && pr.width > 100 && ((tr && tr.height > 0 && titleOk) || optVis));
      const vid = document.querySelector('video.html5-main-video');
      const vidReady = !!(urlChanged && vid && vid.readyState >= 2 && (vid.currentSrc !== prevSrc || vid.currentTime < 2));
      return { navFinishAt: b.navFinishAt, uiVis, vidReady, now: performance.now() };
    }, [pre.prevUrl, pre.prevSrc, pre.prevTitle, requireTitleChange]);
    if (!v) continue;
    if (v.uiVis && clickToUiMs === null) clickToUiMs = Math.max(0, Math.round(v.now - pre.t0));
    if (v.navFinishAt && navFinishMs === null) navFinishMs = Math.max(0, Math.round(v.navFinishAt - pre.t0));
    if (v.vidReady && clickToVideoReadyMs === null) clickToVideoReadyMs = Math.max(0, Math.round(v.now - pre.t0));
    if (navFinishMs !== null && clickToUiMs !== null && (clickToVideoReadyMs !== null || v.now - pre.t0 > 5500)) break;
  }
  const end = await evalMain(tabId, () => {
    const b = window.__ythoFfBench || {};
    b.pauseJank?.();
    return { jankTotalMs: Math.round(b.jankTotalMs || 0), domNodes: document.getElementsByTagName('*').length };
  });
  return { clickToUiMs, navFinishMs, clickToVideoReadyMs, ...end };
}

async function measureSpaWatchToHome(tabId) {
  const prep = await evalMain(tabId, () => {
    const logo = document.querySelector('ytd-topbar-logo-renderer a#logo, a#logo[href="/"]');
    if (!logo) return null;
    logo.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true }));
    logo.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
    window.__ythoLogoTarget = logo;
    return true;
  });
  if (!prep) return { clickToFeedVisibleMs: null, navFinishMs: null, jankTotalMs: null, domNodes: null };
  await sleep(65);
  const pre = await evalMain(tabId, () => {
    const b = window.__ythoFfBench || {};
    b.navFinishAt = null;
    b.resetJank?.();
    const t0 = performance.now(), prevUrl = location.href;
    const logo = window.__ythoLogoTarget;
    if (logo) { logo.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })); logo.click(); }
    return { t0, prevUrl };
  });
  const deadline = Date.now() + 14000;
  let clickToFeedVisibleMs = null, navFinishMs = null;
  while (Date.now() < deadline) {
    await sleep(50);
    const v = await evalMain(tabId, (prevUrl) => {
      const b = window.__ythoFfBench || {};
      const onHome = location.pathname === '/' && location.href !== prevUrl;
      const r = document.querySelector('ytd-rich-item-renderer, ytd-browse[page-subtype="home"]')?.getBoundingClientRect() || null;
      return { navFinishAt: b.navFinishAt, feedVis: !!(onHome && r && r.width > 100 && r.height > 50), now: performance.now() };
    }, [pre.prevUrl]);
    if (!v) continue;
    if (v.feedVis && clickToFeedVisibleMs === null) clickToFeedVisibleMs = Math.max(0, Math.round(v.now - pre.t0));
    if (v.navFinishAt && navFinishMs === null) navFinishMs = Math.max(0, Math.round(v.navFinishAt - pre.t0));
    if (navFinishMs !== null && clickToFeedVisibleMs !== null) break;
  }
  const end = await evalMain(tabId, () => {
    const b = window.__ythoFfBench || {};
    b.pauseJank?.();
    return { jankTotalMs: Math.round(b.jankTotalMs || 0), domNodes: document.getElementsByTagName('*').length };
  });
  return { clickToFeedVisibleMs, navFinishMs, ...end };
}

async function measureUiResponsiveness(tabId) {
  return await evalMain(tabId, async () => {
    const b = window.__ythoFfBench || {};
    b.resetJank?.();
    const rafDeltas = [];
    let running = true, last = performance.now();
    const tick = (now) => { rafDeltas.push(now - last); last = now; if (running) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    const scrollStart = performance.now();
    for (let i = 0; i < 8; i++) {
      window.scrollBy({ top: 450, behavior: 'instant' });
      const hovered = document.elementFromPoint(980, 320);
      if (hovered) {
        hovered.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true }));
        hovered.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
      }
      await new Promise((r) => setTimeout(r, 90));
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
    await new Promise((r) => setTimeout(r, 120));
    running = false;
    const scrollTotalMs = Math.round(performance.now() - scrollStart);
    const sorted = rafDeltas.slice(1).sort((a, b2) => a - b2);
    const scrollFrameP95Ms = sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] * 10) / 10 : null;
    const scrollFrameMaxMs = sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : null;
    let uiToggleSyncMs = null, uiToggleMs = null;
    const guideBtn = document.querySelector('#guide-button button, yt-icon-button#guide-button, #expand');
    if (guideBtn) {
      const t0 = performance.now();
      guideBtn.click();
      uiToggleSyncMs = Math.round((performance.now() - t0) * 10) / 10;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      uiToggleMs = Math.round((performance.now() - t0) * 10) / 10;
      guideBtn.click();
      await new Promise((r) => setTimeout(r, 100));
    }
    let layoutToggleSyncMs = null, layoutToggleMs = null;
    const sizeBtn = document.querySelector('button.ytp-size-button');
    if (sizeBtn) {
      const t0 = performance.now();
      sizeBtn.click();
      layoutToggleSyncMs = Math.round((performance.now() - t0) * 10) / 10;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      layoutToggleMs = Math.round((performance.now() - t0) * 10) / 10;
      sizeBtn.click();
      await new Promise((r) => setTimeout(r, 100));
    } else {
      const t0 = performance.now();
      window.dispatchEvent(new Event('resize'));
      layoutToggleSyncMs = Math.round((performance.now() - t0) * 10) / 10;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      layoutToggleMs = Math.round((performance.now() - t0) * 10) / 10;
    }
    b.pauseJank?.();
    return {
      scrollFrameP95Ms, scrollFrameMaxMs, scrollTotalMs,
      uiToggleSyncMs, uiToggleMs, layoutToggleSyncMs, layoutToggleMs,
      jankTotalMs: Math.round(b.jankTotalMs || 0), domNodes: document.getElementsByTagName('*').length,
    };
  });
}

async function runAll() {
  const results = {};
  try {
    const win = await browser.windows.getCurrent();
    try { await browser.windows.update(win.id, { width: 1440, height: 900 }); } catch {}
    await registerPreload();
    await seedCookies();
    await sleep(700);
    const tabId = (await browser.tabs.query({ active: true, currentWindow: true }))[0].id;

    if (SCENARIOS.some((s) => ['cold-watch', 'cold-ui', 'cold-home', 'warm-home', 'spa-home-watch'].includes(s))) {
      const cw = await measureWatch(tabId, WATCH_URL);
      if (SCENARIOS.includes('cold-watch')) results['cold-watch'] = cw;
      if (SCENARIOS.includes('cold-ui')) {
        const cui = await measureUiResponsiveness(tabId);
        results['cold-ui'] = {
          coldUiToggleMs: cui.uiToggleMs,
          coldLayoutToggleMs: cui.layoutToggleMs,
          coldScrollP95Ms: cui.scrollFrameP95Ms,
          jankTotalMs: cui.jankTotalMs,
          domNodes: cui.domNodes,
        };
      }
      await sleep(350);
    }
    if (SCENARIOS.includes('cold-home') || SCENARIOS.includes('warm-home') || SCENARIOS.includes('spa-home-watch')) {
      const ch = await measureHome(tabId, true);
      if (SCENARIOS.includes('cold-home')) results['cold-home'] = ch;
    }
    if (SCENARIOS.includes('warm-home')) results['warm-home'] = await measureHome(tabId);
    if (SCENARIOS.includes('spa-home-watch')) {
      let shw = await measureSpaClickToWatch(tabId, 'ytd-rich-item-renderer a#thumbnail[href*="/watch?v="], ytd-rich-item-renderer a[href*="/watch?v="]', false);
      if (shw.navFinishMs === null && shw.clickToUiMs === null) {
        await browser.tabs.update(tabId, { url: 'https://www.youtube.com/results?search_query=music' });
        await sleep(3000);
        shw = await measureSpaClickToWatch(tabId, 'ytd-video-renderer a#thumbnail[href*="/watch?v="], ytd-video-renderer a#video-title[href*="/watch?v="]', false);
      }
      results['spa-home-watch'] = shw;
      await sleep(700);
    }
    if (SCENARIOS.includes('spa-watch-watch')) {
      if (!results['spa-home-watch'] || results['spa-home-watch'].navFinishMs === null) await measureWatch(tabId, WATCH_URL);
      await sleep(600);
      results['spa-watch-watch'] = await measureSpaClickToWatch(
        tabId,
        'a.ytLockupViewModelContentImage[href*="/watch?v="], a.ytLockupMetadataViewModelTitle[href*="/watch?v="], ytd-compact-video-renderer a#thumbnail[href*="/watch?v="], yt-lockup-view-model a[href*="/watch?v="]',
        true
      );
      await sleep(500);
    }
    if (SCENARIOS.includes('ui-responsiveness')) {
      const tabInfo = await browser.tabs.get(tabId);
      if (!tabInfo?.url || !tabInfo.url.startsWith('https://www.youtube.com/watch')) await measureWatch(tabId, WATCH_URL);
      results['ui-responsiveness'] = await measureUiResponsiveness(tabId);
    }
    if (SCENARIOS.includes('spa-watch-home')) results['spa-watch-home'] = await measureSpaWatchToHome(tabId);
    if (SCENARIOS.includes('warm-watch')) results['warm-watch'] = await measureWatch(tabId, WARM_WATCH_URL);
    await post('/done', { ok: true, results });
  } catch (err) {
    await post('/done', { ok: false, error: String(err && err.stack || err), results });
  }
}
runAll();
`;
}

export function createDriverXpi(profileDir, port, scenarios, homeUrl, watchUrl, warmWatchUrl) {
  const extDir = path.join(profileDir, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const srcDir = path.join(profileDir, '_driver_src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(srcDir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'yt-hyperopt Firefox Bench Driver',
      version: '1.1.0',
      browser_specific_settings: { gecko: { id: 'bench-driver@yt-hyperopt.local' } },
      permissions: ['tabs', 'cookies', 'scripting', 'webNavigation'],
      host_permissions: ['<all_urls>'],
      background: { scripts: ['bg.js'] },
    })
  );
  fs.writeFileSync(path.join(srcDir, 'preload.js'), PRELOAD_OBSERVER_JS);
  fs.writeFileSync(path.join(srcDir, 'bg.js'), buildDriverBgJs(port, scenarios, homeUrl, watchUrl, warmWatchUrl));
  zipDirToXpi(srcDir, path.join(extDir, 'bench-driver@yt-hyperopt.local.xpi'));
  fs.rmSync(srcDir, { recursive: true, force: true });
}
