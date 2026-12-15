import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  crxIdBytesToAppId,
  deriveCrxKeyInfo,
  generateCrxKeyPair,
  packCrx3,
  verifyCrx3,
} from '../scripts/build/crx3.mjs';
import {
  buildChromiumUpdateXml,
  buildFirefoxUpdatesJson,
  compareVersions,
  parseGitHubRepo,
  resolveUpdateConfig,
  sha256FileHex,
  sha256Hex,
} from '../scripts/build/updater.mjs';
import { runBuild } from '../scripts/build.mjs';
import {
  applyVersionToRepo,
  incrementVersion,
  parseVersionParts,
  resolveNextVersion,
} from '../scripts/bump-version.mjs';
import {
  extractZipSafe,
  installSystemdTimer,
  readInstalledVersion,
  runAutoUpdate,
  setupChromiumExternalExtensions,
  uninstallSystemdTimer,
} from '../scripts/auto-update.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('CRX3 packager signs, verifies, derives deterministic App ID, and rejects tampered payloads', () => {
  const pem = generateCrxKeyPair();
  const info = deriveCrxKeyInfo(pem);
  assert.match(info.appId, /^[a-p]{32}$/, 'Chromium App ID must be 32 chars in a-p alphabet');
  assert.equal(crxIdBytesToAppId(info.crxIdBytes), info.appId);
  assert.ok(info.publicKeyBase64.length > 100);

  const fakeZip = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(64, 0x41)]);
  const packed = packCrx3(fakeZip, pem);
  assert.equal(packed.appId, info.appId);
  assert.equal(packed.crxBuffer.subarray(0, 4).toString('ascii'), 'Cr24');
  assert.equal(packed.crxBuffer.readUInt32LE(4), 3);

  const verified = verifyCrx3(packed.crxBuffer);
  assert.equal(verified.valid, true);
  assert.equal(verified.appId, info.appId);
  assert.equal(verified.publicKeyBase64, info.publicKeyBase64);
  assert.equal(verified.zipBuffer.equals(fakeZip), true);

  // Tamper with the ZIP tail byte -> signature verification MUST fail
  const tampered = Buffer.from(packed.crxBuffer);
  tampered[tampered.length - 1] ^= 0xff;
  const bad = verifyCrx3(tampered);
  assert.equal(bad.valid, false);
});

test('updater helpers compare versions, normalize GitHub repos, and generate Firefox/Chromium manifests', () => {
  assert.equal(compareVersions('9.10.0', '9.9.1'), 1);
  assert.equal(compareVersions('v9.9.1', '9.9.1'), 0);
  assert.equal(compareVersions('9.9.0', '9.9.1'), -1);
  assert.equal(compareVersions('10.0.0', '9.99.99'), 1);

  assert.equal(parseGitHubRepo('alice/yt-hyperopt'), 'alice/yt-hyperopt');
  assert.equal(parseGitHubRepo('https://github.com/alice/yt-hyperopt.git'), 'alice/yt-hyperopt');
  assert.equal(parseGitHubRepo('git@github.com:alice/yt-hyperopt.git'), 'alice/yt-hyperopt');
  assert.equal(parseGitHubRepo('not a repo!'), null);

  const ffJson = buildFirefoxUpdatesJson({
    addonId: '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}',
    version: '9.9.1',
    xpiUrl: 'https://github.com/alice/yt-hyperopt/releases/download/v9.9.1/yt-hyperopt-firefox.xpi',
    xpiSha256: 'ab'.repeat(32),
  });
  const ffEntry = ffJson.addons['{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}'].updates[0];
  assert.equal(ffEntry.version, '9.9.1');
  assert.equal(ffEntry.update_hash, `sha256:${'ab'.repeat(32)}`);
  assert.equal(ffEntry.applications.gecko.strict_min_version, '140.0');

  const crXml = buildChromiumUpdateXml({
    appId: 'a'.repeat(32),
    version: '9.9.1',
    crxUrl: 'https://github.com/alice/yt-hyperopt/releases/download/v9.9.1/yt-hyperopt-chromium.crx',
    crxSha256: 'cd'.repeat(32),
    minChrome: '111',
  });
  assert.ok(crXml.includes('protocol="2.0"'));
  assert.ok(crXml.includes(`appid="${'a'.repeat(32)}"`));
  assert.ok(crXml.includes('prodversionmin="111.0.0.0"'));
  assert.ok(crXml.includes(`hash_sha256="${'cd'.repeat(32)}"`));

  const cfg = resolveUpdateConfig(ROOT, '9.9.1', { repo: 'alice/yt-hyperopt' });
  assert.equal(cfg.firefoxUpdateUrl, 'https://github.com/alice/yt-hyperopt/releases/latest/download/updates.json');
  assert.equal(cfg.chromiumUpdateUrl, 'https://github.com/alice/yt-hyperopt/releases/latest/download/update.xml');
});

test('runBuild with repo + CRX key injects native update_url, signs CRX3, and emits valid manifests', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-build-upd-'));
  try {
    const distDir = path.join(tmpDir, 'dist');
    const releasesDir = path.join(tmpDir, 'releases');
    const pem = generateCrxKeyPair();

    const result = runBuild({
      distDir,
      releasesDir,
      repo: 'alice/yt-hyperopt',
      privateKeyPem: pem,
      silent: true,
    });

    const ffManifest = JSON.parse(fs.readFileSync(path.join(distDir, 'firefox-extension/manifest.json'), 'utf8'));
    const crManifest = JSON.parse(fs.readFileSync(path.join(distDir, 'chromium-extension/manifest.json'), 'utf8'));
    assert.equal(
      ffManifest.browser_specific_settings.gecko.update_url,
      'https://github.com/alice/yt-hyperopt/releases/latest/download/updates.json'
    );
    assert.equal(
      crManifest.update_url,
      'https://github.com/alice/yt-hyperopt/releases/latest/download/update.xml'
    );
    assert.ok(typeof crManifest.key === 'string' && crManifest.key.length > 100);

    const crxBuf = fs.readFileSync(path.join(distDir, 'yt-hyperopt-chromium.crx'));
    const verified = verifyCrx3(crxBuf);
    assert.equal(verified.valid, true);
    assert.equal(verified.appId, result.crxAppId);

    const updatesJson = JSON.parse(fs.readFileSync(path.join(distDir, 'updates.json'), 'utf8'));
    const xpiHash = sha256FileHex(path.join(distDir, 'yt-hyperopt-firefox.xpi'));
    assert.equal(
      updatesJson.addons['{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}'].updates[0].update_hash,
      `sha256:${xpiHash}`
    );

    const updateXml = fs.readFileSync(path.join(distDir, 'update.xml'), 'utf8');
    const crxHash = sha256FileHex(path.join(distDir, 'yt-hyperopt-chromium.crx'));
    assert.ok(updateXml.includes(`appid="${result.crxAppId}"`));
    assert.ok(updateXml.includes(`hash_sha256="${crxHash}"`));

    const meta = JSON.parse(fs.readFileSync(path.join(distDir, 'update-meta.json'), 'utf8'));
    assert.equal(meta.firefox.sha256, xpiHash);
    assert.equal(meta.chromium.crxSha256, crxHash);
    assert.equal(meta.chromium.id, result.crxAppId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auto-update CLI syncs Firefox XPI + Chromium unpacked dir over HTTP, verifies SHA-256, and installs systemd timer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-auto-upd-'));
  let server;
  try {
    const xpiBuf = fs.readFileSync(path.join(ROOT, 'dist/yt-hyperopt-firefox.xpi'));
    const zipBuf = fs.readFileSync(path.join(ROOT, 'dist/yt-hyperopt-chromium.zip'));
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

    let serveCorruptZip = false;
    let baseUrl = '';
    server = http.createServer((req, res) => {
      if (req.url === '/update-meta.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            version: pkgVersion,
            firefox: {
              id: '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}',
              url: `${baseUrl}/yt-hyperopt-firefox.xpi`,
              sha256: sha256Hex(xpiBuf),
            },
            chromium: {
              zipUrl: `${baseUrl}/yt-hyperopt-chromium.zip`,
              zipSha256: sha256Hex(zipBuf),
            },
          })
        );
        return;
      }
      if (req.url === '/yt-hyperopt-firefox.xpi') {
        res.writeHead(200, { 'Content-Type': 'application/x-xpinstall' });
        res.end(xpiBuf);
        return;
      }
      if (req.url === '/yt-hyperopt-chromium.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip' });
        res.end(serveCorruptZip ? Buffer.from('tampered-zip-payload') : zipBuf);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const ffProfile = path.join(tmpDir, 'ff-profile');
    fs.mkdirSync(ffProfile, { recursive: true });
    fs.writeFileSync(path.join(ffProfile, 'prefs.js'), '');
    const crDir = path.join(tmpDir, 'chromium-unpacked');

    // 1. Fresh install over HTTP
    const first = await runAutoUpdate({
      metaUrl: `${baseUrl}/update-meta.json`,
      firefoxProfiles: [ffProfile],
      chromiumDirs: [crDir],
    });
    assert.equal(first.firefox[0].status, 'installed');
    assert.equal(first.chromium[0].status, 'installed');
    assert.equal(
      readInstalledVersion(path.join(ffProfile, 'extensions', '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}.xpi')),
      pkgVersion
    );
    assert.equal(readInstalledVersion(crDir), pkgVersion);

    // 2. Second run detects already up-to-date
    const second = await runAutoUpdate({
      metaUrl: `${baseUrl}/update-meta.json`,
      firefoxProfiles: [ffProfile],
      chromiumDirs: [crDir],
    });
    assert.equal(second.firefox[0].status, 'up-to-date');
    assert.equal(second.chromium[0].status, 'up-to-date');

    // 3. Tampered archive triggers SHA-256 rejection
    serveCorruptZip = true;
    await assert.rejects(
      runAutoUpdate({
        metaUrl: `${baseUrl}/update-meta.json`,
        firefoxProfiles: [],
        chromiumDirs: [crDir],
        force: true,
      }),
      /SHA-256 mismatch/
    );
    // Previous Chromium unpacked dir must remain intact!
    assert.equal(readInstalledVersion(crDir), pkgVersion);

    // 4. Chromium External Extensions JSON & systemd user units
    const fakeHome = path.join(tmpDir, 'home');
    fs.mkdirSync(path.join(fakeHome, '.config', 'BraveSoftware', 'Brave-Browser'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.config', 'net.imput.helium'), { recursive: true });
    const appId = 'a'.repeat(32);
    const written = setupChromiumExternalExtensions({
      appId,
      updateXmlUrl: 'https://github.com/alice/yt-hyperopt/releases/latest/download/update.xml',
      homeDir: fakeHome,
    });
    assert.equal(written.length, 2);
    const braveJson = JSON.parse(fs.readFileSync(written[0].filePath, 'utf8'));
    assert.equal(braveJson.external_update_url, 'https://github.com/alice/yt-hyperopt/releases/latest/download/update.xml');

    const timerInfo = installSystemdTimer({ homeDir: fakeHome, skipSystemctl: true });
    assert.equal(fs.existsSync(timerInfo.servicePath), true);
    assert.equal(fs.existsSync(timerInfo.timerPath), true);
    assert.ok(fs.readFileSync(timerInfo.timerPath, 'utf8').includes('OnUnitActiveSec=6h'));
    uninstallSystemdTimer({ homeDir: fakeHome, skipSystemctl: true });
    assert.equal(fs.existsSync(timerInfo.servicePath), false);
    assert.equal(fs.existsSync(timerInfo.timerPath), false);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractZipSafe rejects malformed or missing manifest archives', () => {
  assert.throws(() => extractZipSafe(Buffer.from('not-a-zip'), '/tmp/ytho-bad'), /Invalid ZIP|End of Central/);
});

test('extension/updater.js checks GitHub Releases & custom JSON, manages alarm on-demand, and opens safe downloads', async () => {
  const updaterCode = fs.readFileSync(path.join(ROOT, 'extension/updater.js'), 'utf8');
  const localStore = {};
  const alarms = new Map();
  const createdTabs = [];
  const fetchCalls = [];
  let statusNotified = 0;

  const extMock = {
    runtime: {
      getManifest: () => ({
        version: '9.9.1',
        browser_specific_settings: {
          gecko: { id: '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}' },
        },
      }),
    },
    storage: {
      local: {
        async get(key) {
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) if (k in localStore) out[k] = localStore[k];
            return out;
          }
          return key in localStore ? { [key]: localStore[key] } : {};
        },
        async set(obj) {
          Object.assign(localStore, obj);
        },
      },
    },
    alarms: {
      async get(name) { return alarms.get(name) || null; },
      create(name, info) { alarms.set(name, info); },
      async clear(name) { alarms.delete(name); },
    },
    tabs: {
      async create(info) { createdTabs.push(info); },
    },
  };

  const sandbox = {
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (url === 'https://api.github.com/repos/alice/yt-hyperopt/releases/latest') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v9.10.0',
            html_url: 'https://github.com/alice/yt-hyperopt/releases/tag/v9.10.0',
            assets: [
              {
                name: 'yt-hyperopt-firefox.xpi',
                browser_download_url: 'https://github.com/alice/yt-hyperopt/releases/download/v9.10.0/yt-hyperopt-firefox.xpi',
              },
              {
                name: 'yt-hyperopt-chromium.crx',
                browser_download_url: 'https://github.com/alice/yt-hyperopt/releases/download/v9.10.0/yt-hyperopt-chromium.crx',
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(updaterCode, ctx);

  const api = ctx.__YTHO_UPDATER__;
  assert.equal(api.isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(api.isSafeHttpUrl('http://evil.example/a.xpi'), false);
  assert.equal(api.isSafeHttpUrl('https://github.com/alice/yt-hyperopt'), true);

  const checker = api.createUpdateChecker(extMock, {
    onStatusChange: () => { statusNotified += 1; },
  });

  // 1. Default unconfigured state -> ZERO alarms scheduled
  await checker.syncAlarm();
  assert.equal(alarms.size, 0, 'Must not schedule update alarm when no source is configured');

  // 2. Reject invalid source
  const badCfg = await checker.setConfig({ source: 'not valid !!' });
  assert.equal(badCfg.ok, false);

  // 3. Configure GitHub repo -> schedules 12h alarm
  const okCfg = await checker.setConfig({ source: 'alice/yt-hyperopt', autoCheck: true });
  assert.equal(okCfg.ok, true);
  assert.equal(alarms.has(api.UPDATE_ALARM_NAME), true);

  // 4. Check now -> detects v9.10.0 and picks Firefox XPI asset
  const checkRes = await checker.checkForUpdate();
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.state.updateAvailable, true);
  assert.equal(checkRes.state.latestVersion, '9.10.0');
  assert.equal(
    checkRes.state.downloadUrl,
    'https://github.com/alice/yt-hyperopt/releases/download/v9.10.0/yt-hyperopt-firefox.xpi'
  );
  assert.equal(checker.hasUpdateAvailable(), true);
  assert.equal(statusNotified, 1);
  assert.equal(fetchCalls[0].init.credentials, 'omit');

  // 5. Open download safely opens tab
  const dlRes = await checker.openDownload();
  assert.equal(dlRes.ok, true);
  assert.equal(createdTabs.length, 1);
  assert.equal(createdTabs[0].url, checkRes.state.downloadUrl);

  // 6. Disabling autoCheck clears alarm
  await checker.setConfig({ autoCheck: false });
  assert.equal(alarms.has(api.UPDATE_ALARM_NAME), false);
});

test('extension/updater.js integrates native Chromium requestUpdateCheck, onUpdateAvailable, audible-tab guard, and reload()', async () => {
  const updaterCode = fs.readFileSync(path.join(ROOT, 'extension/updater.js'), 'utf8');
  const localStore = {};
  const alarms = new Map();
  let updateAvailableListener = null;
  let reloadCalls = 0;
  let audibleYouTube = true;
  let requestCheckCalls = 0;

  const extMock = {
    runtime: {
      getManifest: () => ({
        version: '9.9.1',
        update_url: 'https://github.com/alice/yt-hyperopt/releases/latest/download/update.xml',
      }),
      requestUpdateCheck: async () => {
        requestCheckCalls += 1;
        return { status: 'update_available', version: '9.10.0' };
      },
      onUpdateAvailable: {
        addListener(fn) { updateAvailableListener = fn; },
      },
      reload() { reloadCalls += 1; },
    },
    storage: {
      local: {
        async get(key) {
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) if (k in localStore) out[k] = localStore[k];
            return out;
          }
          return key in localStore ? { [key]: localStore[key] } : {};
        },
        async set(obj) { Object.assign(localStore, obj); },
      },
    },
    alarms: {
      async get(name) { return alarms.get(name) || null; },
      create(name, info) { alarms.set(name, info); },
      async clear(name) { alarms.delete(name); },
    },
    tabs: {
      async query() {
        return [{ id: 1, url: 'https://www.youtube.com/watch?v=abc', audible: audibleYouTube }];
      },
    },
  };

  const sandbox = { URL, AbortController, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(updaterCode, ctx);

  const checker = ctx.__YTHO_UPDATER__.createUpdateChecker(extMock);
  assert.equal(typeof updateAvailableListener, 'function');

  // 1. Baked update_url schedules alarm automatically on Chromium
  await checker.syncAlarm();
  assert.equal(alarms.has(ctx.__YTHO_UPDATER__.UPDATE_ALARM_NAME), true);

  // 2. checkForUpdate() invokes Chromium native requestUpdateCheck() first
  const checkRes = await checker.checkForUpdate();
  assert.equal(requestCheckCalls, 1);
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.native, true);
  assert.equal(checkRes.state.nativeDownloading, true);
  assert.equal(checkRes.state.latestVersion, '9.10.0');

  // 3. onUpdateAvailable fires while a YouTube video is audible -> defers reload & marks ready
  updateAvailableListener({ version: '9.10.0' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(reloadCalls, 0, 'Must not reload mid-playback when YouTube tab is audible');
  const readyState = await checker.getState();
  assert.equal(readyState.nativeReadyVersion, '9.10.0');
  assert.equal(readyState.nativeDownloading, false);

  // 4. Manual applyNativeUpdate() triggers runtime.reload()
  const applyRes = await checker.applyNativeUpdate();
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.reloading, true);
  assert.equal(reloadCalls, 1);

  // 5. When no YouTube tab is audible, onUpdateAvailable auto-applies immediately
  audibleYouTube = false;
  updateAvailableListener({ version: '9.11.0' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(reloadCalls, 2);

  // 6. Post-update cleanup clears staged state
  await checker.onExtensionUpdated();
  const cleaned = await checker.getState();
  assert.equal(cleaned.nativeReadyVersion, null);
});

test('bump-version resolves strictly higher MV3 versions and syncs repo files', () => {
  assert.deepEqual(parseVersionParts('v9.9.1'), [9, 9, 1]);
  assert.equal(parseVersionParts('invalid'), null);
  assert.equal(parseVersionParts('1.0.70000'), null);

  assert.equal(incrementVersion('9.9.1', 'patch'), '9.9.2');
  assert.equal(incrementVersion('9.9.1', 'minor'), '9.10.0');
  assert.equal(incrementVersion('9.9.1', 'major'), '10.0.0');
  assert.equal(incrementVersion('9.9.65535', 'patch'), '9.10.0');

  // 1. Initial release with no prior tags keeps currentVersion
  const initial = resolveNextVersion({ currentVersion: '9.9.1', existingVersions: [] });
  assert.equal(initial.version, '9.9.1');
  assert.equal(initial.bumped, false);

  // 2. Existing v9.9.1 release triggers automatic patch bump to 9.9.2
  const autoPatch = resolveNextVersion({ currentVersion: '9.9.1', existingVersions: ['v9.9.1'] });
  assert.equal(autoPatch.version, '9.9.2');
  assert.equal(autoPatch.tag, 'v9.9.2');
  assert.equal(autoPatch.bumped, true);

  // 3. Even if package.json stayed at 9.9.1 (e.g. protected branch), bumps past highest tag v9.9.4 -> 9.9.5
  const pastTags = resolveNextVersion({
    currentVersion: '9.9.1',
    existingVersions: ['v9.9.1', 'v9.9.4', 'v9.9.2'],
  });
  assert.equal(pastTags.version, '9.9.5');
  assert.equal(pastTags.bumped, true);

  // 4. Manual bump in package.json above latest tag is preserved without double-bumping
  const manual = resolveNextVersion({
    currentVersion: '9.10.0',
    existingVersions: ['v9.9.1', 'v9.9.4'],
  });
  assert.equal(manual.version, '9.10.0');
  assert.equal(manual.bumped, false);

  // 5. Explicit tag push synchronizes to exact tag version
  const tagged = resolveNextVersion({
    currentVersion: '9.9.1',
    existingVersions: ['v9.9.1'],
    explicitTag: 'v10.0.0',
  });
  assert.equal(tagged.version, '10.0.0');
  assert.equal(tagged.bumped, true);

  // 6. Forced minor bump increments minor even when current > existing
  const forced = resolveNextVersion({
    currentVersion: '9.10.0',
    existingVersions: ['v9.9.4'],
    level: 'minor',
    forceBump: true,
  });
  assert.equal(forced.version, '9.11.0');
  assert.equal(forced.bumped, true);

  // 7. File synchronization updates package.json, extension/manifest.json, and README.md cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-bump-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'extension'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      '{\n  "name": "yt-hyperopt",\n  "version": "9.9.1"\n}\n'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'extension', 'manifest.json'),
      '{\n  "manifest_version": 3,\n  "version": "9.9.1"\n}\n'
    );
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '# YT-HyperOpt v9.9.1\n\nBody text\n');

    const res = applyVersionToRepo(tmpDir, '9.9.2');
    assert.deepEqual(res.changedFiles, ['package.json', 'extension/manifest.json', 'README.md']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).version, '9.9.2');
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(tmpDir, 'extension', 'manifest.json'), 'utf8')).version,
      '9.9.2'
    );
    assert.ok(fs.readFileSync(path.join(tmpDir, 'README.md'), 'utf8').startsWith('# YT-HyperOpt v9.9.2\n'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('updater.js does not intercept runtime.onUpdateAvailable on Firefox and ignores stale local nativeReadyVersion', async () => {
  const updaterCode = fs.readFileSync(path.join(ROOT, 'extension/updater.js'), 'utf8');
  let onUpdateAvailableRegistered = false;
  const storage = {
    ytHyperOptUpdateStatus: {
      latestVersion: '9.9.2',
      nativeReadyVersion: '9.9.2',
      updateAvailable: true,
      downloadUrl: 'https://github.com/alice/yt-hyperopt/releases/download/v9.9.2/yt-hyperopt-firefox.xpi',
      releaseUrl: 'https://github.com/alice/yt-hyperopt/releases/tag/v9.9.2',
      checkedAt: Date.now(),
    },
  };

  const extMock = {
    runtime: {
      getManifest: () => ({
        version: '9.9.1',
        browser_specific_settings: {
          gecko: {
            id: '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}',
            update_url: 'https://github.com/alice/yt-hyperopt/releases/latest/download/updates.json',
          },
        },
      }),
      onUpdateAvailable: {
        addListener() {
          onUpdateAvailableRegistered = true;
        },
      },
      reload() {},
    },
    storage: {
      local: {
        async get(key) {
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) if (k in storage) out[k] = storage[k];
            return out;
          }
          return { [key]: storage[key] };
        },
        async set(obj) { Object.assign(storage, obj); },
      },
    },
  };

  const sandbox = { URL, AbortController, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(updaterCode, ctx);

  const checker = ctx.__YTHO_UPDATER__.createUpdateChecker(extMock);
  assert.equal(
    onUpdateAvailableRegistered,
    false,
    'Firefox must not register onUpdateAvailable so AddonManager installs updates immediately'
  );

  const state = await checker.getState();
  assert.equal(state.browser, 'firefox');
  assert.equal(state.nativeReadyVersion, null, 'Stale local nativeReadyVersion must not trap Firefox in Appliquer mode');
  assert.equal(state.updateAvailable, true);
  assert.equal(state.latestVersion, '9.9.2');
});

test('CI release env (YTHO_GITHUB_REPO + CRX_PRIVATE_KEY) generates updates.json, update.xml, CRX3, and update-meta.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-ci-release-'));
  const prevRepo = process.env.YTHO_GITHUB_REPO;
  const prevKey = process.env.CRX_PRIVATE_KEY;
  try {
    const distDir = path.join(tmpDir, 'dist');
    const releasesDir = path.join(tmpDir, 'releases');
    process.env.YTHO_GITHUB_REPO = 'RNK123/yt-hyperopt';
    process.env.CRX_PRIVATE_KEY = generateCrxKeyPair();

    const res = runBuild({ distDir, releasesDir, silent: true });
    assert.equal(res.updateCfg.repo, 'RNK123/yt-hyperopt');
    assert.equal(
      res.updateCfg.metaUrl,
      'https://github.com/RNK123/yt-hyperopt/releases/latest/download/update-meta.json'
    );
    assert.equal(fs.existsSync(path.join(distDir, 'updates.json')), true, 'dist/updates.json must be emitted');
    assert.equal(fs.existsSync(path.join(distDir, 'update.xml')), true, 'dist/update.xml must be emitted');
    assert.equal(fs.existsSync(path.join(distDir, 'yt-hyperopt-chromium.crx')), true, 'dist/yt-hyperopt-chromium.crx must be emitted');
    assert.equal(fs.existsSync(path.join(distDir, 'update-meta.json')), true, 'dist/update-meta.json must be emitted');
  } finally {
    if (prevRepo === undefined) delete process.env.YTHO_GITHUB_REPO;
    else process.env.YTHO_GITHUB_REPO = prevRepo;
    if (prevKey === undefined) delete process.env.CRX_PRIVATE_KEY;
    else process.env.CRX_PRIVATE_KEY = prevKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});



