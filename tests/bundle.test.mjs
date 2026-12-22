import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeSandbox() {
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: { appendChild: () => {} },
    documentElement: { appendChild: () => {} },
    body: { appendChild: () => {} },
    createElement: () => ({ id: '', textContent: '', parentNode: null }),
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementsByTagName: () => [],
    addEventListener: () => {},
  };
  const ctx = {
    document: doc,
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    navigator: { sendBeacon: () => true },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    addEventListener: () => {},
    dispatchEvent: () => {},
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    Event: class Event { constructor(t) { this.type = t; } },
    Element: class Element { getAttribute() { return null; } setAttribute() {} },
    ResizeObserver: class ResizeObserver { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class IntersectionObserver { observe() {} disconnect() {} },
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
    MediaSource: class MediaSource { static isTypeSupported() { return true; } addSourceBuffer() {} },
    HTMLMediaElement: class HTMLMediaElement { canPlayType() { return 'probably'; } },
    WeakRef,
    console,
  };
  ctx.window = ctx;
  ctx.top = ctx;
  ctx.globalThis = ctx;
  return ctx;
}

test('bundled guide filtering activates on the first response without waiting for interaction', async () => {
  const entry = (icon, browseId) => ({ guideEntryRenderer: {
    icon: { iconType: icon },
    ...(browseId ? { navigationEndpoint: { browseEndpoint: { browseId } } } : {}),
  } });
  const raw = JSON.stringify({ items: [{ guideSectionRenderer: { items: [
    entry('TAB_HOME_CAIRO', 'FEwhat_to_watch'),
    { guideCollapsibleSectionEntryRenderer: {
      headerEntry: entry('MORE_HORIZ'), sectionItems: [entry('YOUTUBE_ROUND', 'SPunlimited'), entry('MUSIC_CAIRO')],
    } },
  ] } }] });
  const sandbox = makeSandbox();
  sandbox.Response = Response;
  sandbox.fetch = async () => new Response(raw, { headers: { 'Content-Type': 'application/json' } });
  sandbox.setTimeout = () => 1;
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'dist/chromium-extension/core.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'dist/chromium-extension/core-deferred.js'), 'utf8'), context);
  const res = await context.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' });
  const items = (await res.json()).items[0].guideSectionRenderer.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].guideEntryRenderer.navigationEndpoint.browseEndpoint.browseId, 'FEwhat_to_watch');
});

test('built Firefox and Chromium MV3 extensions boot cleanly, have valid manifests, and package cleanly', () => {
  const ffCore = fs.readFileSync(path.join(ROOT, 'dist/firefox-extension/core.js'), 'utf8');
  const crCore = fs.readFileSync(path.join(ROOT, 'dist/chromium-extension/core.js'), 'utf8');
  const ffDeferred = fs.readFileSync(path.join(ROOT, 'dist/firefox-extension/core-deferred.js'), 'utf8');
  const crDeferred = fs.readFileSync(path.join(ROOT, 'dist/chromium-extension/core-deferred.js'), 'utf8');
  const ffManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/firefox-extension/manifest.json'), 'utf8'));
  const crManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/chromium-extension/manifest.json'), 'utf8'));

  const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const srcManifestVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).version;
  assert.equal(srcManifestVersion, pkgVersion, 'extension/manifest.json version must match package.json');

  assert.equal(fs.existsSync(path.join(ROOT, 'dist/yt-hyperopt.user.js')), false, 'userscript must not be generated');
  assert.equal(ffCore, crCore, 'Firefox and Chromium core.js must match');
  assert.equal(ffDeferred, crDeferred, 'Firefox and Chromium core-deferred.js must match');
  assert.equal(ffManifest.manifest_version, 3);
  assert.equal(ffManifest.version, pkgVersion);
  assert.equal(ffManifest.content_scripts[0].world, 'MAIN');
  assert.equal(ffManifest.content_scripts[0].all_frames, false);
  assert.equal(ffManifest.content_scripts[0].run_at, 'document_start');
  assert.deepEqual(ffManifest.content_scripts[1].js, ['core-deferred.js']);
  assert.equal(ffManifest.content_scripts[1].world, 'MAIN');
  assert.equal(ffManifest.content_scripts[1].all_frames, false);
  assert.equal(ffManifest.content_scripts[1].run_at, 'document_idle');
  assert.deepEqual(ffManifest.background, { scripts: ['config-shared.js', 'telemetry-store.js', 'updater.js', 'background.js'] });

  assert.equal(crManifest.manifest_version, 3);
  assert.equal(crManifest.version, pkgVersion);
  assert.equal(crManifest.minimum_chrome_version, '111');
  assert.equal(crManifest.browser_specific_settings, undefined);
  assert.deepEqual(crManifest.background, { service_worker: 'background.js' });
  assert.equal(crManifest.content_scripts[0].world, 'MAIN');
  assert.equal(crManifest.content_scripts[0].all_frames, false);
  assert.equal(crManifest.content_scripts[0].run_at, 'document_start');
  assert.deepEqual(crManifest.content_scripts[1].js, ['core-deferred.js']);
  assert.equal(crManifest.content_scripts[1].world, 'MAIN');
  assert.equal(crManifest.content_scripts[1].all_frames, false);
  assert.equal(crManifest.content_scripts[1].run_at, 'document_idle');

  const watchTurboDir = path.join(ROOT, 'src/core/watch-turbo');
  const watchTurboFiles = [
    path.join(ROOT, 'src/core/watch-turbo.js'),
    ...fs.readdirSync(watchTurboDir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join(watchTurboDir, f)),
  ];
  const watchTurboSrc = watchTurboFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const gwDeclCount = (watchTurboSrc.match(/function\s+handleGetWatchFetch\s*\(/g) || []).length;
  assert.equal(gwDeclCount, 1, `Expected 1 handleGetWatchFetch declaration, found ${gwDeclCount}`);

  const s1 = vm.createContext(makeSandbox());
  vm.runInContext(ffCore, s1);
  assert.equal(typeof s1.__YT_HYPEROPT__.getStats, 'function');
  vm.runInContext(ffDeferred, s1);
  assert.equal(s1[Symbol.for('ytho.boot.v1')].deferredBooted, true);

  const s2 = vm.createContext(makeSandbox());
  vm.runInContext(crCore, s2);
  assert.equal(typeof s2.__YT_HYPEROPT__.getStats, 'function');
  vm.runInContext(crDeferred, s2);
  assert.equal(s2[Symbol.for('ytho.boot.v1')].deferredBooted, true);

  // Verify UPDATE_CONFIG bridge returns fresh stats (not stale)
  const s3Sandbox = makeSandbox();
  const listeners = new Map();
  const dispatched = [];
  s3Sandbox.addEventListener = (t, fn) => listeners.set(t, fn);
  s3Sandbox.dispatchEvent = (ev) => dispatched.push(ev);
  const s3 = vm.createContext(s3Sandbox);
  vm.runInContext(ffCore, s3);
  listeners.get('yt-hyperopt:cmd')?.({
    detail: JSON.stringify({ id: '1', type: 'UPDATE_CONFIG', payload: { flashbangDefender: false, flashbangBrightness: 40 } }),
  });
  const resEv = dispatched.find((e) => e.type === 'yt-hyperopt:res');
  assert.ok(resEv);
  const parsedRes = JSON.parse(resEv.detail);
  assert.equal(parsedRes.result.stats.fbEnabled, false);
  assert.equal(parsedRes.result.stats.fbBrightnessPct, 100);
  assert.equal(parsedRes.result.config.flashbangBrightness, 40);

  // Verify SYNC_STORED_CONFIG migrates aggressive v6 defaults while preserving user preferences
  dispatched.length = 0;
  listeners.get('yt-hyperopt:cmd')?.({
    detail: JSON.stringify({
      id: '2',
      type: 'SYNC_STORED_CONFIG',
      payload: {
        spaNavResetThreshold: 12,
        domNodeResetThreshold: 14000,
        jsHeapResetMB: 700,
        elementPoolCap: 12,
        speculativePrefetch: true,
        flashbangBrightness: 45,
        sponsorBlock: false,
      },
    }),
  });
  const migEv = dispatched.find((e) => e.type === 'yt-hyperopt:res');
  assert.ok(migEv);
  assert.deepEqual(JSON.parse(migEv.detail).result, { ok: true });
  const migCfg = s3.__YT_HYPEROPT__.getConfig();
  assert.equal(migCfg.configVersion, 17);
  assert.equal('fastFullscreen' in migCfg, false);
  assert.equal(migCfg.spaNavResetThreshold, 55);
  assert.equal(migCfg.domNodeResetThreshold, 38000);
  assert.equal(migCfg.jsHeapResetMB, 850);
  assert.equal(migCfg.elementPoolCap, 16);
  assert.equal(migCfg.keepPastBufferSeconds, 15);
  assert.equal(migCfg.imageOffloadMarginPx, 1200);
  assert.equal(migCfg.maxInlinePreviewPlayers, 0);
  assert.equal(migCfg.warpWatchPrefetch, true);
  assert.equal(migCfg.warpBrowsePrefetch, true);
  assert.equal(migCfg.predictiveWatchUi, false);
  assert.equal('warpImagePrewarm' in migCfg, false);
  assert.equal('speculativePrefetch' in migCfg, false);
  assert.equal(migCfg.flashbangBrightness, 45);
  assert.equal(migCfg.sponsorBlock, false);

  const xpiList = execFileSync('python3', ['-m', 'zipfile', '-l', path.join(ROOT, 'dist/yt-hyperopt-firefox.xpi')], {
    encoding: 'utf8',
  });
  const crZipList = execFileSync('python3', ['-m', 'zipfile', '-l', path.join(ROOT, 'dist/yt-hyperopt-chromium.zip')], {
    encoding: 'utf8',
  });
  for (const required of [
    'manifest.json',
    'core.js',
    'core-deferred.js',
    'bridge.js',
    'background.js',
    'config-shared.js',
    'content.css',
    'dnr-telemetry.json',
    'live-chat.js',
    'popup.html',
    'popup.css',
    'popup.js',
    'icons/icon-48.png',
    'icons/icon-96.png',
    'icons/icon-128.png',
  ]) {
    assert.ok(xpiList.includes(required), `Missing ${required} in xpi`);
    assert.ok(crZipList.includes(required), `Missing ${required} in chromium zip`);
  }

  assert.equal(xpiList.includes('icons/icon.svg'), false, 'icons/icon.svg must not be packaged in xpi');
  assert.equal(crZipList.includes('icons/icon.svg'), false, 'icons/icon.svg must not be packaged in chromium zip');
  assert.equal(fs.existsSync(path.join(ROOT, 'dist/firefox-extension/icons/icon.svg')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'dist/chromium-extension/icons/icon.svg')), false);
});

test('extension preflight: manifest schema, PNG icons, and static security', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/firefox-extension/manifest.json'), 'utf8'));
  const gecko = manifest.browser_specific_settings?.gecko;
  assert.ok(gecko, 'Missing browser_specific_settings.gecko');
  assert.match(
    gecko.id,
    /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/,
    'gecko.id must be a valid lowercase UUID'
  );
  assert.ok(parseFloat(gecko.strict_min_version) >= 140, 'strict_min_version must be >= 140.0');
  assert.ok(
    parseFloat(manifest.browser_specific_settings?.gecko_android?.strict_min_version) >= 142,
    'gecko_android.strict_min_version must be >= 142.0'
  );
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] });
  assert.ok(manifest.description.length > 10 && manifest.description.length <= 132);

  for (const size of [48, 96, 128]) {
    const rel = manifest.icons[String(size)];
    assert.equal(rel, `icons/icon-${size}.png`);
    const buf = fs.readFileSync(path.join(ROOT, 'dist/firefox-extension', rel));
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${rel} invalid PNG header`);
    assert.equal(buf.readUInt32BE(16), size, `${rel} width mismatch`);
    assert.equal(buf.readUInt32BE(20), size, `${rel} height mismatch`);
  }

  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\s*\(|new\s+Function)\b/;
  for (const dir of ['dist/firefox-extension', 'dist/chromium-extension']) {
    for (const name of ['core.js', 'core-deferred.js', 'bridge.js', 'background.js', 'live-chat.js', 'config-shared.js', 'popup.js', 'popup.html']) {
      const content = fs.readFileSync(path.join(ROOT, dir, name), 'utf8');
      assert.equal(forbidden.test(content), false, `Forbidden pattern found in ${dir}/${name}`);
    }
  }
});
