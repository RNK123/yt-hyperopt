#!/usr/bin/env node
/**
 * Zero-dependency auto-updater & setup CLI for yt-hyperopt (Firefox & Chromium / Brave / Helium).
 *
 * Features:
 *   - Checks remote GitHub Releases / custom update-meta.json (or local dist/ with --local)
 *   - Verifies SHA-256 checksums & safe Zip-Slip-free extraction
 *   - Atomically updates Firefox profile XPIs (unsigned-compatible) & Chromium unpacked directories
 *   - Generates deterministic CRX3 signing key (--init-key) & Chromium External Extensions JSON (--setup-chromium)
 *   - Installs/removes a Linux systemd --user timer for background automatic updates (--install-timer)
 *
 * Usage:
 *   node scripts/auto-update.mjs [--check] [--force] [--local] [--repo=owner/repo] [--url=https://...]
 *                                [--browser=all|firefox|chromium|brave|helium] [--json]
 *   node scripts/auto-update.mjs --init-key [--force]
 *   node scripts/auto-update.mjs --configure --repo=owner/repo [--chromium-dir=~/.local/share/yt-hyperopt/chromium-extension]
 *   node scripts/auto-update.mjs --setup-chromium [--repo=owner/repo]
 *   node scripts/auto-update.mjs --install-timer | --uninstall-timer
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deriveCrxKeyInfo, generateCrxKeyPair, loadCrxPrivateKey } from './build/crx3.mjs';
import {
  compareVersions,
  isValidUpdateBaseUrl,
  parseGitHubRepo,
  readUpdateConfigFile,
  resolveUpdateConfig,
  sha256Hex,
} from './build/updater.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const FIREFOX_ADDON_ID = '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}';
const MATCH_PATH_SUBSTR = 'yt-hyperopt';

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Pure-Node ZIP parser (supports stored method 0 & deflate method 8) with CRC32 validation.
 */
export function parseZipEntries(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('Invalid ZIP buffer (too short)');
  }

  let eocdPos = -1;
  const minPos = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minPos; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('ZIP End of Central Directory not found');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdSize = zipBuf.readUInt32LE(eocdPos + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);
  if (cdOffset + cdSize > zipBuf.length) {
    throw new Error('ZIP Central Directory exceeds buffer length');
  }

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP central directory entry at index ${i}`);
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local header for "${name}"`);
    }
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) {
      throw new Error(`Truncated ZIP payload for "${name}"`);
    }
    const rawSlice = zipBuf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}"`);
    }
    if (data.length !== uncompSize) {
      throw new Error(`ZIP size mismatch for "${name}" (${data.length} !== ${uncompSize})`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 mismatch for "${name}"`);
    }
    entries.set(name, data);
  }
  return entries;
}

/**
 * Extracts a ZIP archive into `destDir` with Zip-Slip protection and atomic directory swap.
 */
export function extractZipSafe(zipBuf, destDir) {
  const entries = parseZipEntries(zipBuf);
  if (!entries.has('manifest.json')) {
    throw new Error('Extension archive is missing manifest.json');
  }
  const absDest = path.resolve(destDir);
  const parentDir = path.dirname(absDest);
  fs.mkdirSync(parentDir, { recursive: true });

  const stageDir = fs.mkdtempSync(path.join(parentDir, '.ytho-stage-'));
  const backupDir = `${absDest}.bak-${Date.now()}`;
  try {
    for (const [entryName, content] of entries.entries()) {
      const normalized = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!normalized || normalized.includes('\0') || normalized.split('/').includes('..')) {
        throw new Error(`Unsafe ZIP entry path rejected: "${entryName}"`);
      }
      const targetPath = path.resolve(stageDir, normalized);
      if (!targetPath.startsWith(stageDir + path.sep)) {
        throw new Error(`Zip-Slip traversal rejected: "${entryName}"`);
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, content);
    }

    const hadExisting = fs.existsSync(absDest);
    if (hadExisting) {
      fs.renameSync(absDest, backupDir);
    }
    try {
      fs.renameSync(stageDir, absDest);
    } catch (swapErr) {
      if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(absDest)) {
        fs.renameSync(backupDir, absDest);
      }
      throw swapErr;
    }
    if (hadExisting) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    return { extractedFiles: entries.size, destDir: absDest };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Reads `version` from an installed `.xpi` or unpacked extension directory.
 */
export function readInstalledVersion(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return null;
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      const mPath = path.join(targetPath, 'manifest.json');
      if (!fs.existsSync(mPath)) return null;
      const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      return typeof m?.version === 'string' ? m.version : null;
    }
    if (stat.isFile()) {
      const entries = parseZipEntries(fs.readFileSync(targetPath));
      const mBuf = entries.get('manifest.json');
      if (!mBuf) return null;
      const m = JSON.parse(mBuf.toString('utf8'));
      return typeof m?.version === 'string' ? m.version : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function findFirefoxProfiles(homeDir = os.homedir()) {
  const roots = [
    path.join(homeDir, '.config', 'mozilla', 'firefox'),
    path.join(homeDir, '.mozilla', 'firefox'),
  ];
  const found = [];
  const seen = new Set();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const iniPath = path.join(root, 'profiles.ini');
    const activePaths = new Set();
    if (fs.existsSync(iniPath)) {
      const ini = fs.readFileSync(iniPath, 'utf8');
      for (const m of ini.matchAll(/^Default=(.+)$/gm)) {
        const rel = m[1].trim();
        if (rel && rel !== '1' && rel !== '0') {
          activePaths.add(path.isAbsolute(rel) ? rel : path.join(root, rel));
        }
      }
    }
    if (activePaths.size === 0) {
      for (const d of fs.readdirSync(root)) {
        if (/backup|crashrecovery/i.test(d)) continue;
        const full = path.join(root, d);
        if (fs.existsSync(path.join(full, 'prefs.js'))) activePaths.add(full);
      }
    }
    for (const p of activePaths) {
      const resolved = path.resolve(p);
      if (!seen.has(resolved) && fs.existsSync(path.join(resolved, 'prefs.js'))) {
        seen.add(resolved);
        found.push(resolved);
      }
    }
  }
  return found;
}

export function getChromiumBrowserDirs(homeDir = os.homedir()) {
  return [
    { name: 'brave', dir: path.join(homeDir, '.config', 'BraveSoftware', 'Brave-Browser') },
    { name: 'helium', dir: path.join(homeDir, '.config', 'net.imput.helium') },
    { name: 'chromium', dir: path.join(homeDir, '.config', 'chromium') },
    { name: 'chrome', dir: path.join(homeDir, '.config', 'google-chrome') },
  ];
}

/**
 * Discovers unpacked yt-hyperopt Chromium extension directories referenced in browser Preferences.
 */
export function discoverChromiumUnpackedDirs(homeDir = os.homedir(), browserFilter = 'all') {
  const dirs = new Set();
  for (const { name, dir } of getChromiumBrowserDirs(homeDir)) {
    if (browserFilter !== 'all' && browserFilter !== 'chromium' && browserFilter !== name) continue;
    if (!fs.existsSync(dir)) continue;
    const profiles = fs.readdirSync(dir).filter((d) => d === 'Default' || d.startsWith('Profile '));
    for (const prof of profiles) {
      for (const prefFile of ['Preferences', 'Secure Preferences']) {
        const p = path.join(dir, prof, prefFile);
        if (!fs.existsSync(p)) continue;
        try {
          const data = JSON.parse(fs.readFileSync(p, 'utf8'));
          const settings = data?.extensions?.settings || {};
          for (const info of Object.values(settings)) {
            const extPath = typeof info?.path === 'string' ? info.path : '';
            const hay = `${info?.manifest?.name || ''} ${extPath}`.toLowerCase();
            if (hay.includes(MATCH_PATH_SUBSTR) && extPath && path.isAbsolute(extPath) && fs.existsSync(extPath)) {
              dirs.add(path.resolve(extPath));
            }
          }
        } catch {
          // Ignore unreadable profile preferences
        }
      }
    }
  }
  return [...dirs];
}

export function installFirefoxXpiAtomic(profileDir, xpiBuffer, addonId = FIREFOX_ADDON_ID) {
  const extDir = path.join(profileDir, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const target = path.join(extDir, `${addonId}.xpi`);
  const tmp = path.join(extDir, `.${addonId}.xpi.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmp, xpiBuffer);
    fs.renameSync(tmp, target);
  } catch (err) { try { fs.unlinkSync(tmp); } catch {} throw err; }
  return target;
}

/**
 * Writes Chromium External Extensions JSON files so Chromium/Brave/Helium natively auto-update via `update.xml`.
 */
export function setupChromiumExternalExtensions({
  appId,
  updateXmlUrl,
  homeDir = os.homedir(),
  browserFilter = 'all',
}) {
  if (!appId || !/^[a-p]{32}$/.test(appId)) {
    throw new Error('Invalid Chromium App ID (expected 32 lowercase characters a-p)');
  }
  if (!isValidUpdateBaseUrl(updateXmlUrl)) {
    throw new Error(`Invalid Chromium update.xml URL: ${updateXmlUrl}`);
  }
  const written = [];
  for (const { name, dir } of getChromiumBrowserDirs(homeDir)) {
    if (browserFilter !== 'all' && browserFilter !== 'chromium' && browserFilter !== name) continue;
    if (!fs.existsSync(dir)) continue;
    const extJsonDir = path.join(dir, 'External Extensions');
    fs.mkdirSync(extJsonDir, { recursive: true });
    const filePath = path.join(extJsonDir, `${appId}.json`);
    const payload = `${JSON.stringify({ external_update_url: updateXmlUrl }, null, 2)}\n`;
    fs.writeFileSync(filePath, payload, 'utf8');
    written.push({ browser: name, filePath });
  }
  return written;
}

export function renderSystemdUnits({ nodePath = process.execPath, scriptPath, workDir }) {
  const quote = (p) => `"${String(p).replace(/"/g, '\\"')}"`;
  const service = [
    '[Unit]',
    'Description=YT-HyperOpt automatic extension updater (Firefox & Chromium)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    `WorkingDirectory=${workDir}`,
    `ExecStart=${quote(nodePath)} ${quote(scriptPath)}`,
    'Nice=10',
    '',
  ].join('\n');

  const timer = [
    '[Unit]',
    'Description=Run YT-HyperOpt extension updater every 6 hours',
    '',
    '[Timer]',
    'OnBootSec=2min',
    'OnUnitActiveSec=6h',
    'RandomizedDelaySec=15min',
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');

  return { service, timer };
}

export function installSystemdTimer({
  homeDir = os.homedir(),
  nodePath = process.execPath,
  scriptPath = fileURLToPath(import.meta.url),
  workDir = ROOT,
  skipSystemctl = false,
} = {}) {
  const unitDir = path.join(homeDir, '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const { service, timer } = renderSystemdUnits({ nodePath, scriptPath, workDir });
  const servicePath = path.join(unitDir, 'yt-hyperopt-updater.service');
  const timerPath = path.join(unitDir, 'yt-hyperopt-updater.timer');
  fs.writeFileSync(servicePath, service, 'utf8');
  fs.writeFileSync(timerPath, timer, 'utf8');

  let systemctlEnabled = false;
  if (!skipSystemctl) {
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
      execFileSync('systemctl', ['--user', 'enable', '--now', 'yt-hyperopt-updater.timer'], { stdio: 'pipe' });
      systemctlEnabled = true;
    } catch {
      systemctlEnabled = false;
    }
  }
  return { servicePath, timerPath, systemctlEnabled };
}

export function uninstallSystemdTimer({ homeDir = os.homedir(), skipSystemctl = false } = {}) {
  const unitDir = path.join(homeDir, '.config', 'systemd', 'user');
  const servicePath = path.join(unitDir, 'yt-hyperopt-updater.service');
  const timerPath = path.join(unitDir, 'yt-hyperopt-updater.timer');
  if (!skipSystemctl) {
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', 'yt-hyperopt-updater.timer'], { stdio: 'pipe' });
    } catch {}
  }
  fs.rmSync(servicePath, { force: true });
  fs.rmSync(timerPath, { force: true });
  if (!skipSystemctl) {
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
    } catch {}
  }
  return { servicePath, timerPath };
}

async function fetchBufferStrict(url, expectedSha256 = null, fetchImpl = globalThis.fetch, expectedOrigin = null) {
  if (!isValidUpdateBaseUrl(url)) {
    throw new Error(`Refused unsafe download URL: ${url}`);
  }
  if (expectedOrigin && new URL(url).origin !== expectedOrigin) {
    throw new Error(`Refused cross-origin download URL: ${url}`);
  }
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (expectedSha256) {
    const actual = sha256Hex(buf);
    if (actual.toLowerCase() !== String(expectedSha256).toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
    }
  }
  return buf;
}

export async function fetchRemoteUpdateMeta({ metaUrl, repo, fetchImpl = globalThis.fetch }) {
  if (metaUrl && isValidUpdateBaseUrl(metaUrl)) {
    const res = await fetchImpl(metaUrl, { redirect: 'follow', headers: { Accept: 'application/json' } });
    if (res.ok) {
      return await res.json();
    }
    if (!repo) {
      throw new Error(`HTTP ${res.status} fetching ${metaUrl}`);
    }
  }

  if (repo) {
    const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
    const res = await fetchImpl(apiUrl, {
      redirect: 'follow',
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) {
      throw new Error(`GitHub Releases API returned HTTP ${res.status} for ${repo}`);
    }
    const rel = await res.json();
    const version = String(rel.tag_name || '').replace(/^v/i, '');
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const findAsset = (name) => assets.find((a) => a?.name === name)?.browser_download_url || null;
    const metaAssetUrl = findAsset('update-meta.json');
    if (metaAssetUrl) {
      const mRes = await fetchImpl(metaAssetUrl, { redirect: 'follow' });
      if (mRes.ok) return await mRes.json();
    }
    return {
      schemaVersion: 1,
      name: 'yt-hyperopt',
      version,
      tag: rel.tag_name || `v${version}`,
      repo,
      releasePageUrl: rel.html_url || null,
      firefox: {
        id: FIREFOX_ADDON_ID,
        file: 'yt-hyperopt-firefox.xpi',
        url: findAsset('yt-hyperopt-firefox.xpi'),
        sha256: null,
      },
      chromium: {
        id: null,
        crxFile: findAsset('yt-hyperopt-chromium.crx') ? 'yt-hyperopt-chromium.crx' : null,
        crxUrl: findAsset('yt-hyperopt-chromium.crx'),
        crxSha256: null,
        zipFile: 'yt-hyperopt-chromium.zip',
        zipUrl: findAsset('yt-hyperopt-chromium.zip'),
        zipSha256: null,
      },
    };
  }

  throw new Error('No update source configured. Run with --repo=owner/repo, --url=https://..., or --local.');
}

/**
 * Runs a complete update cycle (Firefox profiles + Chromium unpacked directories).
 */
export async function runAutoUpdate(opts = {}) {
  const rootDir = opts.rootDir || ROOT;
  const homeDir = opts.homeDir || os.homedir();
  const browserFilter = (opts.browser || 'all').toLowerCase();
  const dryRun = Boolean(opts.check || opts.dryRun);
  const force = Boolean(opts.force);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const fileCfg = readUpdateConfigFile(rootDir) || {};
  const resolvedCfg = resolveUpdateConfig(rootDir, pkg.version, {
    repo: opts.repo,
    updateBaseUrl: opts.url,
  });

  let meta;
  let loadXpiBuffer;
  let loadZipBuffer;

  if (opts.local) {
    const distDir = path.join(rootDir, 'dist');
    const xpiFile = path.join(distDir, 'yt-hyperopt-firefox.xpi');
    const zipFile = path.join(distDir, 'yt-hyperopt-chromium.zip');
    const metaFile = path.join(distDir, 'update-meta.json');
    if (!fs.existsSync(xpiFile) || !fs.existsSync(zipFile) || !fs.existsSync(metaFile)) {
      execFileSync(process.execPath, [path.join(rootDir, 'scripts', 'build.mjs')], { cwd: rootDir, stdio: 'pipe' });
    }
    meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    loadXpiBuffer = async () => fs.readFileSync(xpiFile);
    loadZipBuffer = async () => fs.readFileSync(zipFile);
  } else {
    meta = await fetchRemoteUpdateMeta({
      metaUrl: opts.metaUrl || resolvedCfg.metaUrl,
      repo: resolvedCfg.repo,
      fetchImpl,
    });
    let expectedOrigin = null;
    try {
      const metaUrl = opts.metaUrl || resolvedCfg.metaUrl;
      if (metaUrl) expectedOrigin = new URL(metaUrl).origin;
    } catch {}
    loadXpiBuffer = async () => {
      if (!meta?.firefox?.url) throw new Error('Remote metadata has no Firefox XPI download URL');
      return fetchBufferStrict(meta.firefox.url, meta.firefox.sha256, fetchImpl, expectedOrigin);
    };
    loadZipBuffer = async () => {
      if (!meta?.chromium?.zipUrl) throw new Error('Remote metadata has no Chromium ZIP download URL');
      return fetchBufferStrict(meta.chromium.zipUrl, meta.chromium.zipSha256, fetchImpl, expectedOrigin);
    };
  }

  const remoteVersion = String(meta?.version || '');
  const summary = {
    source: opts.local ? 'local' : (resolvedCfg.metaUrl || resolvedCfg.repo || opts.metaUrl),
    remoteVersion,
    dryRun,
    firefox: [],
    chromium: [],
  };

  // 1. Firefox profiles
  if (browserFilter === 'all' || browserFilter === 'firefox') {
    const profiles = opts.firefoxProfiles
      ? opts.firefoxProfiles
      : opts.firefoxProfile
        ? [path.resolve(opts.firefoxProfile)]
        : findFirefoxProfiles(homeDir);
    let xpiBuf = null;
    const addonId = meta?.firefox?.id || FIREFOX_ADDON_ID;
    for (const profDir of profiles) {
      const targetXpi = path.join(profDir, 'extensions', `${addonId}.xpi`);
      const installed = readInstalledVersion(targetXpi);
      const needsUpdate = force || !installed || compareVersions(remoteVersion, installed) > 0;
      if (!needsUpdate) {
        summary.firefox.push({ profile: profDir, installed, targetVersion: remoteVersion, status: 'up-to-date' });
        continue;
      }
      if (dryRun) {
        summary.firefox.push({ profile: profDir, installed, targetVersion: remoteVersion, status: 'update-available' });
        continue;
      }
      if (!xpiBuf) xpiBuf = await loadXpiBuffer();
      const installedPath = installFirefoxXpiAtomic(profDir, xpiBuf, addonId);
      summary.firefox.push({
        profile: profDir,
        installed,
        targetVersion: remoteVersion,
        status: installed ? 'updated' : 'installed',
        path: installedPath,
      });
    }
  }

  // 2. Chromium / Brave / Helium unpacked directories
  if (browserFilter === 'all' || browserFilter === 'chromium' || browserFilter === 'brave' || browserFilter === 'helium' || browserFilter === 'chrome') {
    const targetDirs = new Set();
    if (opts.chromiumDirs) {
      for (const d of opts.chromiumDirs) targetDirs.add(path.resolve(d));
    } else if (opts.chromiumDir) {
      targetDirs.add(path.resolve(opts.chromiumDir));
    } else {
      for (const discovered of discoverChromiumUnpackedDirs(homeDir, browserFilter)) {
        targetDirs.add(discovered);
      }
      const managedDir = fileCfg.chromiumUnpackedDir
        ? path.resolve(fileCfg.chromiumUnpackedDir.replace(/^~(?=\/|$)/, homeDir))
        : path.join(homeDir, '.local', 'share', 'yt-hyperopt', 'chromium-extension');
      if (targetDirs.size === 0 || fs.existsSync(managedDir)) {
        targetDirs.add(managedDir);
      }
    }

    let zipBuf = null;
    for (const dir of targetDirs) {
      const installed = readInstalledVersion(dir);
      const needsUpdate = force || !installed || compareVersions(remoteVersion, installed) > 0;
      if (!needsUpdate) {
        summary.chromium.push({ dir, installed, targetVersion: remoteVersion, status: 'up-to-date' });
        continue;
      }
      if (dryRun) {
        summary.chromium.push({ dir, installed, targetVersion: remoteVersion, status: 'update-available' });
        continue;
      }
      if (!zipBuf) zipBuf = await loadZipBuffer();
      const res = extractZipSafe(zipBuf, dir);
      summary.chromium.push({
        dir: res.destDir,
        installed,
        targetVersion: remoteVersion,
        status: installed ? 'updated' : 'installed',
        files: res.extractedFiles,
      });
    }
  }

  return summary;
}

export function initCrxKey(rootDir = ROOT, { force = false, keyPath = null } = {}) {
  const dest = keyPath ? path.resolve(keyPath) : path.join(rootDir, '.crx-key.pem');
  let created = false;
  let pem;
  if (!force && fs.existsSync(dest)) {
    pem = fs.readFileSync(dest, 'utf8');
  } else {
    pem = generateCrxKeyPair();
    fs.writeFileSync(dest, pem, { mode: 0o600 });
    created = true;
  }
  const info = deriveCrxKeyInfo(pem);
  return { keyPath: dest, created, appId: info.appId, publicKeyBase64: info.publicKeyBase64 };
}

export function saveUpdateConfigFile(rootDir = ROOT, { repo = null, updateBaseUrl = null, chromiumUnpackedDir = null } = {}) {
  const cfgPath = path.join(rootDir, 'update.config.json');
  const existing = readUpdateConfigFile(rootDir) || {};
  const next = { ...existing };
  if (repo !== null) {
    const cleanRepo = parseGitHubRepo(repo);
    if (!cleanRepo) throw new Error(`Invalid GitHub repository "${repo}" (expected owner/repo)`);
    next.githubRepo = cleanRepo;
  }
  if (updateBaseUrl !== null) {
    if (!isValidUpdateBaseUrl(updateBaseUrl)) throw new Error(`Invalid update URL "${updateBaseUrl}"`);
    next.updateBaseUrl = updateBaseUrl.trim().replace(/\/+$/, '');
  }
  if (chromiumUnpackedDir !== null) {
    next.chromiumUnpackedDir = chromiumUnpackedDir;
  }
  fs.writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { cfgPath, config: next };
}

function parseCliArgs(argv) {
  const opts = {
    browser: 'all',
    check: false,
    dryRun: false,
    force: false,
    local: false,
    json: false,
    initKey: false,
    configure: false,
    setupChromium: false,
    installTimer: false,
    uninstallTimer: false,
    repo: null,
    url: null,
    firefoxProfile: null,
    chromiumDir: null,
  };
  for (const arg of argv) {
    if (arg === '--check') opts.check = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--local') opts.local = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--init-key') opts.initKey = true;
    else if (arg === '--configure') opts.configure = true;
    else if (arg === '--setup-chromium') opts.setupChromium = true;
    else if (arg === '--install-timer') opts.installTimer = true;
    else if (arg === '--uninstall-timer') opts.uninstallTimer = true;
    else if (arg.startsWith('--browser=')) opts.browser = arg.slice('--browser='.length);
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length);
    else if (arg.startsWith('--url=')) opts.url = arg.slice('--url='.length);
    else if (arg.startsWith('--firefox-profile=')) opts.firefoxProfile = arg.slice('--firefox-profile='.length);
    else if (arg.startsWith('--chromium-dir=')) opts.chromiumDir = arg.slice('--chromium-dir='.length);
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.initKey) {
    const res = initCrxKey(ROOT, { force: opts.force });
    if (opts.json) {
      console.log(JSON.stringify({ keyPath: res.keyPath, created: res.created, appId: res.appId }, null, 2));
      return;
    }
    console.log(res.created ? `Created CRX3 signing key: ${res.keyPath} (mode 0600)` : `Using existing CRX3 signing key: ${res.keyPath}`);
    console.log(`Stable Chromium Extension ID: ${res.appId}`);
    console.log('Add the contents of .crx-key.pem as GitHub Actions secret CRX_PRIVATE_KEY so releases sign yt-hyperopt-chromium.crx & generate update.xml automatically.');
    return;
  }

  if (opts.configure) {
    const res = saveUpdateConfigFile(ROOT, {
      repo: opts.repo,
      updateBaseUrl: opts.url,
      chromiumUnpackedDir: opts.chromiumDir,
    });
    console.log(`Saved ${path.relative(ROOT, res.cfgPath)}: ${JSON.stringify(res.config)}`);
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, stdio: 'inherit' });
    return;
  }

  if (opts.setupChromium) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const cfg = resolveUpdateConfig(ROOT, pkg.version, { repo: opts.repo, updateBaseUrl: opts.url });
    const pem = loadCrxPrivateKey(ROOT);
    if (!pem) {
      throw new Error('No CRX signing key found. Run `node scripts/auto-update.mjs --init-key` first.');
    }
    if (!cfg.chromiumUpdateUrl) {
      throw new Error('No update URL configured. Pass --repo=owner/repo or --url=https://... or run --configure first.');
    }
    const { appId } = deriveCrxKeyInfo(pem);
    const written = setupChromiumExternalExtensions({
      appId,
      updateXmlUrl: cfg.chromiumUpdateUrl,
      browserFilter: opts.browser,
    });
    if (opts.json) {
      console.log(JSON.stringify({ appId, updateXmlUrl: cfg.chromiumUpdateUrl, written }, null, 2));
      return;
    }
    console.log(`Chromium App ID: ${appId}`);
    console.log(`Update XML URL : ${cfg.chromiumUpdateUrl}`);
    if (written.length === 0) {
      console.log('No Chromium/Brave/Helium config directories detected under ~/.config.');
    } else {
      for (const w of written) console.log(`Registered ${w.browser}: ${w.filePath}`);
    }
    return;
  }

  if (opts.installTimer) {
    const res = installSystemdTimer({ workDir: ROOT });
    console.log(`Installed systemd user units:\n  ${res.servicePath}\n  ${res.timerPath}`);
    console.log(res.systemctlEnabled ? 'Timer enabled and started (every 6h + boot).' : 'Run `systemctl --user daemon-reload && systemctl --user enable --now yt-hyperopt-updater.timer` to activate.');
    return;
  }

  if (opts.uninstallTimer) {
    const res = uninstallSystemdTimer();
    console.log(`Removed systemd user units:\n  ${res.servicePath}\n  ${res.timerPath}`);
    return;
  }

  const summary = await runAutoUpdate(opts);
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`YT-HyperOpt Auto-Updater (source=${summary.source}, target=v${summary.remoteVersion}${summary.dryRun ? ', dry-run' : ''})`);
  if (summary.firefox.length === 0) {
    console.log('  Firefox : no profile detected');
  } else {
    for (const f of summary.firefox) {
      console.log(`  Firefox [${path.basename(f.profile)}]: ${f.installed || 'none'} -> v${f.targetVersion} (${f.status})`);
    }
  }
  if (summary.chromium.length === 0) {
    console.log('  Chromium: no target directory');
  } else {
    for (const c of summary.chromium) {
      console.log(`  Chromium [${c.dir}]: ${c.installed || 'none'} -> v${c.targetVersion} (${c.status})`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`yt-hyperopt auto-update error: ${err?.message || err}`);
    process.exit(1);
  });
}
