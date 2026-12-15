/**
 * Auto-update manifest & metadata helpers for yt-hyperopt (Firefox & Chromium).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const UPDATE_CONFIG_FILES = ['update.config.json', 'update-config.json', '.ytho-update.json'];

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256FileHex(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

export function compareVersions(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function parseGitHubRepo(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\/github\.com\//i, '');
  s = s.replace(/^git@github\.com:/i, '');
  s = s.replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return null;
  return s;
}

export function isValidUpdateBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function readUpdateConfigFile(rootDir) {
  if (!rootDir) return null;
  for (const rel of UPDATE_CONFIG_FILES) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveUpdateConfig(rootDir, version, options = {}) {
  const fileCfg = readUpdateConfigFile(rootDir) || {};
  const rawRepo =
    options.repo ||
    process.env.YTHO_GITHUB_REPO ||
    process.env.YTHO_UPDATE_REPO ||
    process.env.GITHUB_REPOSITORY ||
    fileCfg.githubRepo ||
    fileCfg.repo ||
    null;
  const repo = rawRepo ? parseGitHubRepo(rawRepo) : null;
  const tag = `v${String(version || '').replace(/^v/i, '')}`;

  const rawBaseUrl =
    options.updateBaseUrl ||
    process.env.YTHO_UPDATE_BASE_URL ||
    process.env.YTHO_UPDATE_URL ||
    fileCfg.updateBaseUrl ||
    null;
  let assetBaseUrl = null;
  let firefoxUpdateUrl = null;
  let chromiumUpdateUrl = null;
  let metaUrl = null;
  let releasePageUrl = null;

  if (rawBaseUrl && isValidUpdateBaseUrl(rawBaseUrl)) {
    const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
    assetBaseUrl = trimmed;
    firefoxUpdateUrl = `${trimmed}/updates.json`;
    chromiumUpdateUrl = `${trimmed}/update.xml`;
    metaUrl = `${trimmed}/update-meta.json`;
    releasePageUrl = trimmed;
  } else if (repo) {
    assetBaseUrl = `https://github.com/${repo}/releases/download/${tag}`;
    firefoxUpdateUrl = `https://github.com/${repo}/releases/latest/download/updates.json`;
    chromiumUpdateUrl = `https://github.com/${repo}/releases/latest/download/update.xml`;
    metaUrl = `https://github.com/${repo}/releases/latest/download/update-meta.json`;
    releasePageUrl = `https://github.com/${repo}/releases/tag/${tag}`;
  }

  return {
    repo,
    tag,
    assetBaseUrl,
    firefoxUpdateUrl,
    chromiumUpdateUrl,
    metaUrl,
    releasePageUrl,
  };
}

export function buildFirefoxUpdatesJson({
  addonId,
  version,
  xpiUrl,
  xpiSha256,
  minGecko = '140.0',
  minGeckoAndroid = '142.0',
  releaseNotesUrl = null,
}) {
  const entry = {
    version,
    update_link: xpiUrl,
    update_hash: `sha256:${xpiSha256}`,
    applications: {
      gecko: { strict_min_version: minGecko },
      gecko_android: { strict_min_version: minGeckoAndroid },
    },
  };
  if (releaseNotesUrl) {
    entry.update_info_url = releaseNotesUrl;
  }
  return {
    addons: {
      [addonId]: {
        updates: [entry],
      },
    },
  };
}

function escapeXmlAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function normalizeChromeProdVersion(minChrome) {
  const parts = String(minChrome || '111')
    .trim()
    .split('.')
    .map((p) => Number.parseInt(p, 10) || 0);
  while (parts.length < 4) parts.push(0);
  return parts.slice(0, 4).join('.');
}

export function buildChromiumUpdateXml({
  appId,
  version,
  crxUrl,
  crxSha256,
  minChrome = '111',
}) {
  const prodMin = normalizeChromeProdVersion(minChrome);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">',
    `  <app appid="${escapeXmlAttr(appId)}">`,
    `    <updatecheck codebase="${escapeXmlAttr(crxUrl)}" version="${escapeXmlAttr(version)}" prodversionmin="${escapeXmlAttr(prodMin)}" hash_sha256="${escapeXmlAttr(crxSha256)}" />`,
    '  </app>',
    '</gupdate>',
    '',
  ].join('\n');
}

export function buildUpdateMetaJson(payload) {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ...payload,
  };
}
