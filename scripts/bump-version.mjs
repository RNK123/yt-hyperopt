#!/usr/bin/env node
/**
 * Automatic semantic version resolver & synchronizer for yt-hyperopt releases.
 *
 * Guarantees every published GitHub Release gets a strictly higher MV3-compatible
 * version (X.Y.Z with each segment <= 65535) so Firefox (`updates.json`) and
 * Chromium (`update.xml` / `requestUpdateCheck`) always detect and apply updates.
 *
 * Usage:
 *   node scripts/bump-version.mjs [--bump=patch|minor|major] [--tag=vX.Y.Z]
 *     [--existing=v9.9.1,v9.9.2] [--force] [--dry-run] [--write-github-output]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { compareVersions } from './build/updater.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MAX_MV3_SEGMENT = 65535;
const VALID_LEVELS = new Set(['patch', 'minor', 'major']);

/**
 * Parses a version string ("9.9.1", "v9.9.1") into a 3-element tuple [major, minor, patch].
 * Returns null if the string is not a valid MV3 numeric version.
 */
export function parseVersionParts(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^v/i, '');
  if (!/^\d+(?:\.\d+){1,2}$/.test(cleaned)) return null;
  const parts = cleaned.split('.').map((part) => Number.parseInt(part, 10));
  while (parts.length < 3) parts.push(0);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > MAX_MV3_SEGMENT)) {
    return null;
  }
  return parts;
}

export function formatVersion(parts) {
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

/**
 * Increments a version string while respecting Chromium MV3's 65535 per-segment limit.
 */
export function incrementVersion(version, level = 'patch') {
  const safeLevel = VALID_LEVELS.has(level) ? level : 'patch';
  const parts = parseVersionParts(version);
  if (!parts) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  let [major, minor, patch] = parts;
  if (safeLevel === 'major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (safeLevel === 'minor') {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  if (patch > MAX_MV3_SEGMENT) {
    minor += 1;
    patch = 0;
  }
  if (minor > MAX_MV3_SEGMENT) {
    major += 1;
    minor = 0;
  }
  if (major > MAX_MV3_SEGMENT) {
    throw new Error(`Version segment overflow for ${version}`);
  }
  return formatVersion([major, minor, patch]);
}

/**
 * Finds the highest valid version from an array of tag or version strings.
 */
export function findHighestVersion(versions = []) {
  let highest = null;
  for (const item of versions) {
    const parts = parseVersionParts(String(item || ''));
    if (!parts) continue;
    const normalized = formatVersion(parts);
    if (!highest || compareVersions(normalized, highest) > 0) {
      highest = normalized;
    }
  }
  return highest;
}

/**
 * Resolves the next release version.
 *
 * Rules:
 * 1. Explicit git tag push (`explicitTag`): uses that exact version.
 * 2. Manual bump (`currentVersion > highestExisting` and `!forceBump`): keeps `currentVersion`
 *    so manual version bumps in `package.json` are not double-incremented.
 * 3. First release ever (`!highestExisting` and `!forceBump`): keeps `currentVersion`.
 * 4. Otherwise (`currentVersion <= highestExisting` or `forceBump`): increments
 *    `max(currentVersion, highestExisting)` by `level` (default `patch`).
 */
export function resolveNextVersion({
  currentVersion,
  existingVersions = [],
  level = 'patch',
  explicitTag = null,
  forceBump = false,
}) {
  const currentParts = parseVersionParts(currentVersion);
  if (!currentParts) {
    throw new Error(`Invalid current version: ${currentVersion}`);
  }
  const normalizedCurrent = formatVersion(currentParts);

  if (explicitTag) {
    const tagParts = parseVersionParts(explicitTag);
    if (!tagParts) {
      throw new Error(`Invalid explicit tag version: ${explicitTag}`);
    }
    const tagVersion = formatVersion(tagParts);
    return {
      previousVersion: normalizedCurrent,
      highestExisting: findHighestVersion(existingVersions),
      version: tagVersion,
      tag: `v${tagVersion}`,
      bumped: tagVersion !== normalizedCurrent,
      reason: 'explicit-tag',
    };
  }

  const highestExisting = findHighestVersion(existingVersions);

  if (!forceBump && (!highestExisting || compareVersions(normalizedCurrent, highestExisting) > 0)) {
    return {
      previousVersion: normalizedCurrent,
      highestExisting,
      version: normalizedCurrent,
      tag: `v${normalizedCurrent}`,
      bumped: false,
      reason: highestExisting ? 'manual-bump-preserved' : 'initial-release',
    };
  }

  const base =
    highestExisting && compareVersions(highestExisting, normalizedCurrent) > 0
      ? highestExisting
      : normalizedCurrent;
  const nextVersion = incrementVersion(base, level);

  return {
    previousVersion: normalizedCurrent,
    highestExisting,
    version: nextVersion,
    tag: `v${nextVersion}`,
    bumped: nextVersion !== normalizedCurrent,
    reason: forceBump ? `forced-${level}-bump` : `auto-${level}-bump`,
  };
}

/**
 * Collects existing `v*` git tags from the repository when `.git` is present.
 */
export function collectGitTagVersions(rootDir) {
  if (!fs.existsSync(path.join(rootDir, '.git'))) return [];
  try {
    const out = execFileSync('git', ['tag', '--list', 'v*'], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Synchronizes `package.json`, `extension/manifest.json`, and `README.md` heading
 * to `nextVersion`. Returns list of modified relative file paths.
 */
export function applyVersionToRepo(rootDir, nextVersion) {
  const parsed = parseVersionParts(nextVersion);
  if (!parsed) {
    throw new Error(`Cannot apply invalid version: ${nextVersion}`);
  }
  const normalized = formatVersion(parsed);
  const changedFiles = [];

  const pkgPath = path.join(rootDir, 'package.json');
  const pkgRaw = fs.readFileSync(pkgPath, 'utf8');
  const pkgJson = JSON.parse(pkgRaw);
  const previousVersion = String(pkgJson.version || '');
  if (pkgJson.version !== normalized) {
    const updatedPkg = pkgRaw.replace(
      /("version"\s*:\s*")[^"]+(")/,
      `$1${normalized}$2`
    );
    fs.writeFileSync(pkgPath, updatedPkg, 'utf8');
    changedFiles.push('package.json');
  }

  const manifestPath = path.join(rootDir, 'extension', 'manifest.json');
  const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
  const manifestJson = JSON.parse(manifestRaw);
  if (manifestJson.version !== normalized) {
    const updatedManifest = manifestRaw.replace(
      /("version"\s*:\s*")[^"]+(")/,
      `$1${normalized}$2`
    );
    fs.writeFileSync(manifestPath, updatedManifest, 'utf8');
    changedFiles.push('extension/manifest.json');
  }

  const readmePath = path.join(rootDir, 'README.md');
  if (fs.existsSync(readmePath)) {
    const readmeRaw = fs.readFileSync(readmePath, 'utf8');
    const updatedReadme = readmeRaw.replace(
      /^(#\s+YT-HyperOpt\s+v)\d+\.\d+\.\d+/m,
      `$1${normalized}`
    );
    if (updatedReadme !== readmeRaw) {
      fs.writeFileSync(readmePath, updatedReadme, 'utf8');
      changedFiles.push('README.md');
    }
  }

  return { previousVersion, version: normalized, changedFiles };
}

function parseCliArgs(argv) {
  const opts = {
    bump: 'patch',
    tag: null,
    existing: [],
    force: false,
    dryRun: false,
    writeGithubOutput: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--bump=')) {
      const val = arg.slice('--bump='.length).trim().toLowerCase();
      if (VALID_LEVELS.has(val)) opts.bump = val;
    } else if (arg.startsWith('--tag=')) {
      const val = arg.slice('--tag='.length).trim();
      if (val) opts.tag = val;
    } else if (arg.startsWith('--existing=')) {
      const raw = arg.slice('--existing='.length);
      opts.existing.push(
        ...raw
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      );
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--write-github-output') {
      opts.writeGithubOutput = true;
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const gitTags = collectGitTagVersions(ROOT);
  const existingVersions = [...new Set([...gitTags, ...opts.existing])];

  const resolution = resolveNextVersion({
    currentVersion: pkg.version,
    existingVersions,
    level: opts.bump,
    explicitTag: opts.tag,
    forceBump: opts.force,
  });

  let changedFiles = [];
  if (!opts.dryRun) {
    const applied = applyVersionToRepo(ROOT, resolution.version);
    changedFiles = applied.changedFiles;
  }

  if (opts.writeGithubOutput && process.env.GITHUB_OUTPUT) {
    const lines = [
      `version=${resolution.version}`,
      `tag=${resolution.tag}`,
      `bumped=${resolution.bumped ? 'true' : 'false'}`,
      `reason=${resolution.reason}`,
    ];
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`, 'utf8');
  }

  console.log(
    JSON.stringify({
      ...resolution,
      changedFiles,
      dryRun: opts.dryRun,
    })
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
