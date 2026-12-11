/**
 * Build-time update manifest generators for Firefox (`updates.json`),
 * Chromium / Brave / Helium (`update.xml`), and universal metadata (`update-meta.json`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function sha256FileHex(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

export function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Compares two dot-separated version strings (e.g. "9.10.0" > "9.9.1", "v10.0.0" > "9.9.9").
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareVersions(a, b) {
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

/**
 * Normalizes a GitHub repository specifier (`owner/repo`, HTTPS URL, or SSH remote URL).
 */
export function parseGitHubRepo(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  if (sshMatch) {
    candidate = sshMatch[1];
  } else {
    const httpsMatch = trimmed.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/.*)?$/i);
    if (httpsMatch) {
      candidate = httpsMatch[1];
    } else {
      candidate = trimmed.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
    }
  }

  return GITHUB_REPO_RE.test(candidate) ? candidate : null;
}

export function isValidUpdateBaseUrl(rawUrl) {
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

export function readUpdateConfigFile(rootDir) {
  const cfgPath = path.join(rootDir, 'update.config.json');
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function detectGitOriginRepo(rootDir) {
  if (!fs.existsSync(path.join(rootDir, '.git'))) return null;
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    return parseGitHubRepo(remote);
  } catch {
    return null;
  }
}

/**
 * Resolves update URLs from explicit options, environment, `update.config.json`, or git remote.
 */
export function resolveUpdateConfig(rootDir, version, opts = {}) {
  const fileCfg = readUpdateConfigFile(rootDir) || {};
  const explicitBase = (opts.updateBaseUrl || process.env.YTHO_UPDATE_BASE_URL || fileCfg.updateBaseUrl || '').trim();
  const repo =
    parseGitHubRepo(opts.repo) ||
    parseGitHubRepo(process.env.YTHO_GITHUB_REPO) ||
    parseGitHubRepo(process.env.GITHUB_REPOSITORY) ||
    parseGitHubRepo(fileCfg.githubRepo) ||
    detectGitOriginRepo(rootDir);

  const tag = `v${version}`;

  if (explicitBase && isValidUpdateBaseUrl(explicitBase)) {
    const cleanBase = explicitBase.replace(/\/+$/, '');
    return {
      repo: repo || null,
      tag,
      manifestBaseUrl: cleanBase,
      assetBaseUrl: cleanBase,
      releasePageUrl: repo ? `https://github.com/${repo}/releases/tag/${tag}` : cleanBase,
      firefoxUpdateUrl: `${cleanBase}/updates.json`,
      chromiumUpdateUrl: `${cleanBase}/update.xml`,
      metaUrl: `${cleanBase}/update-meta.json`,
    };
  }

  if (repo) {
    const manifestBaseUrl = `https://github.com/${repo}/releases/latest/download`;
    const assetBaseUrl = `https://github.com/${repo}/releases/download/${tag}`;
    return {
      repo,
      tag,
      manifestBaseUrl,
      assetBaseUrl,
      releasePageUrl: `https://github.com/${repo}/releases/tag/${tag}`,
      firefoxUpdateUrl: `${manifestBaseUrl}/updates.json`,
      chromiumUpdateUrl: `${manifestBaseUrl}/update.xml`,
      metaUrl: `${manifestBaseUrl}/update-meta.json`,
    };
  }

  return {
    repo: null,
    tag,
    manifestBaseUrl: null,
    assetBaseUrl: null,
    releasePageUrl: null,
    firefoxUpdateUrl: null,
    chromiumUpdateUrl: null,
    metaUrl: null,
  };
}

/**
 * Generates Mozilla's self-hosted `updates.json` manifest for Firefox auto-updates.
 * Works natively on Firefox when `xpinstall.signatures.required = false` (or with AMO-signed XPIs).
 */
export function buildFirefoxUpdatesJson({
  addonId,
  version,
  xpiUrl,
  xpiSha256,
  minGecko = '140.0',
  minGeckoAndroid = '142.0',
  releaseNotesUrl = null,
}) {
  if (!addonId || !version || !xpiUrl) {
    throw new Error('buildFirefoxUpdatesJson requires addonId, version, and xpiUrl');
  }
  const entry = {
    version: String(version),
    update_link: String(xpiUrl),
    applications: {
      gecko: { strict_min_version: String(minGecko) },
      gecko_android: { strict_min_version: String(minGeckoAndroid) },
    },
  };
  if (xpiSha256) {
    entry.update_hash = `sha256:${String(xpiSha256).toLowerCase()}`;
  }
  if (releaseNotesUrl) {
    entry.update_info_url = String(releaseNotesUrl);
  }
  return {
    addons: {
      [addonId]: {
        updates: [entry],
      },
    },
  };
}

/**
 * Generates Chromium / Brave / Helium Omaha `update.xml` manifest for CRX3 auto-updates.
 */
export function buildChromiumUpdateXml({
  appId,
  version,
  crxUrl,
  crxSha256 = null,
  minChrome = '111',
}) {
  if (!appId || !version || !crxUrl) {
    throw new Error('buildChromiumUpdateXml requires appId, version, and crxUrl');
  }
  const prodMin = /^\d+$/.test(String(minChrome)) ? `${minChrome}.0.0.0` : String(minChrome);
  const hashAttr = crxSha256 ? ` hash_sha256="${escapeXmlAttr(String(crxSha256).toLowerCase())}"` : '';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">',
    `  <app appid="${escapeXmlAttr(appId)}">`,
    `    <updatecheck codebase="${escapeXmlAttr(crxUrl)}" version="${escapeXmlAttr(version)}" prodversionmin="${escapeXmlAttr(prodMin)}"${hashAttr} />`,
    '  </app>',
    '</gupdate>',
    '',
  ].join('\n');
}

/**
 * Generates universal `update-meta.json` consumed by `scripts/auto-update.mjs` and in-extension checks.
 */
export function buildUpdateMetaJson({
  version,
  tag,
  repo,
  releasePageUrl,
  firefox,
  chromium,
  publishedAt = new Date().toISOString(),
}) {
  return {
    schemaVersion: 1,
    name: 'yt-hyperopt',
    version: String(version),
    tag: tag || `v${version}`,
    repo: repo || null,
    publishedAt,
    releasePageUrl: releasePageUrl || null,
    firefox: {
      id: firefox.id,
      file: firefox.file || 'yt-hyperopt-firefox.xpi',
      url: firefox.url || null,
      sha256: firefox.sha256 || null,
      updateManifestUrl: firefox.updateManifestUrl || null,
      minVersion: firefox.minVersion || '140.0',
    },
    chromium: {
      id: chromium.id || null,
      crxFile: chromium.crxFile || null,
      crxUrl: chromium.crxUrl || null,
      crxSha256: chromium.crxSha256 || null,
      zipFile: chromium.zipFile || 'yt-hyperopt-chromium.zip',
      zipUrl: chromium.zipUrl || null,
      zipSha256: chromium.zipSha256 || null,
      updateManifestUrl: chromium.updateManifestUrl || null,
      minVersion: chromium.minVersion || '111',
    },
  };
}
