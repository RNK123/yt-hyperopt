import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readPopupCssSource, readPopupSource } from '../src/popup/files.mjs';
import { tokenizeJs } from './build/js-tokenizer.mjs';
import { minifyJs } from './build/js-minifier.mjs';
import { minifyCss, minifyHtml } from './build/css-minifier.mjs';

export { tokenizeJs, minifyJs, minifyCss };

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const EXT_SRC = path.join(ROOT, 'extension');
const FIREFOX_DIST = path.join(DIST, 'firefox-extension');
const CHROMIUM_DIST = path.join(DIST, 'chromium-extension');

const CORE_FILES = [
  'src/core/config.js',
  'src/core/stats.js',
  'src/core/dom-helpers/primitives.js',
  'src/core/dom-helpers/url.js',
  'src/core/dom-helpers/events.js',
  'src/core/dom-helpers/player.js',
  'src/core/dom-helpers.js',
  'src/core/ytcfg-patcher/serialized.js',
  'src/core/ytcfg-patcher/flags.js',
  'src/core/ytcfg-patcher.js',
  'src/core/polymer-optimizer/watch-ui.js',
  'src/core/polymer-optimizer.js',
  'src/core/telemetry-silencer.js',
  'src/core/player-shield/constants.js',
  'src/core/player-shield/payload.js',
  'src/core/player-shield/iframe-guard.js',
  'src/core/player-shield/dom-recovery.js',
  'src/core/player-shield/stall-watchdog.js',
  'src/core/player-shield/request-hooks.js',
  'src/core/player-shield.js',
  'src/core/payload-trimmer/feed-ads.js',
  'src/core/payload-trimmer.js',
  'src/core/payload-trimmer/menus.js',
  'src/core/watch-turbo/constants.js',
  'src/core/watch-turbo/extractors.js',
  'src/core/watch-turbo/body-utils.js',
  'src/core/watch-turbo/auth-context.js',
  'src/core/watch-turbo/idle-scheduler.js',
  'src/core/watch-turbo/stream-scanner.js',
  'src/core/watch-turbo/history-cache.js',
  'src/core/watch-turbo/split-watch.js',
  'src/core/watch-turbo/shorts-turbo.js',
  'src/core/watch-turbo/browse-prefetch.js',
  'src/core/watch-turbo/prefetch.js',
  'src/core/watch-turbo/autoplay-prefetch.js',
  'src/core/watch-turbo/predictive-next.js',
  'src/core/watch-turbo/predictive-browse.js',
  'src/core/watch-turbo/optimistic-ui.js',
  'src/core/watch-turbo/browse-search-handler.js',
  'src/core/watch-turbo/fetch-handlers.js',
  'src/core/watch-turbo/interactions.js',
  'src/core/watch-turbo.js',
  'src/core/page-load-accelerator/menu-heights.js',
  'src/core/page-load-accelerator/cold-preload.js',
  'src/core/page-load-accelerator/warmups.js',
  'src/core/page-load-accelerator/font-defer.js',
  'src/core/page-load-accelerator.js',
  'src/core/net-pipeline.js',
  'src/core/timer-scheduler.js',
  'src/core/dom-write-dedup.js',
  'src/core/media-optimizer.js',
  'src/core/memory-reclaimer.js',
  'src/core/sponsorblock.js',
  'src/core/flashbang-defender.js',
  'src/core/spa-heap-guard.js',
  'src/core/telemetry-collector.js',
  'src/core/bootstrap.js',
];

export function stripModuleSyntax(source) {
  const comments = [];
  const masked = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => {
    const idx = comments.length;
    comments.push(m);
    return `\u0000C${idx}\u0000`;
  });
  const stripped = masked
    .replace(
      /^\s*import\s+(?:(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\}|[$\w]+(?:\s*,\s*(?:\*\s+as\s+[$\w]+|\{[^}]*\}))?)\s+from\s+)?['"][^'"]+['"];?\s*$/gm,
      ''
    )
    .replace(/^\s*export\s+\*\s+(?:as\s+[$\w]+\s+)?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s*['"][^'"]+['"])?;?\s*$/gm, '')
    .replace(/^\s*export\s+default\s+/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, '');
  return stripped.replace(/\u0000C(\d+)\u0000/g, (_, idx) => comments[Number(idx)]);
}

function stripBuildBlocks(source) {
  return source.replace(/\/\*\s*@ytho-strip-start\s*\*\/[\s\S]*?\/\*\s*@ytho-strip-end\s*\*\//g, '');
}

function buildIife(files, footer) {
  const chunks = files.map((rel) => {
    const abs = path.join(ROOT, rel);
    const raw = stripBuildBlocks(fs.readFileSync(abs, 'utf8'));
    return `// --- ${rel} ---\n${stripModuleSyntax(raw).trim()}`;
  });
  return `(() => {\n  'use strict';\n\n${chunks.join('\n\n')}\n\n${footer}\n})();\n`;
}

function shouldSkipAsset(srcPath) {
  return path.extname(srcPath).toLowerCase() === '.svg';
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d);
    } else if (!shouldSkipAsset(s)) {
      fs.copyFileSync(s, d);
    }
  }
}

function zipDirectory(srcDir, outZip) {
  fs.rmSync(outZip, { force: true });
  execFileSync(
    'python3',
    [
      '-c',
      `import os, zipfile, sys
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        for f in sorted(files):
            full = os.path.join(root, f)
            zf.write(full, os.path.relpath(full, src))`,
      srcDir,
      outZip,
    ],
    { stdio: 'inherit' }
  );
}

function writeExtensionTarget(
  targetDir,
  manifest,
  coreBody,
  configSharedBody,
  contentCssBody,
  popupCssBody,
  dnrJsonBody,
  minifiedExtScripts
) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  copyDir(EXT_SRC, targetDir);
  const corePath = path.join(targetDir, 'core.js');
  const configSharedPath = path.join(targetDir, 'config-shared.js');
  const contentCssPath = path.join(targetDir, 'content.css');
  const popupCssPath = path.join(targetDir, 'popup.css');
  const dnrOutPath = path.join(targetDir, 'dnr-telemetry.json');
  fs.writeFileSync(corePath, coreBody, 'utf8');
  fs.writeFileSync(configSharedPath, configSharedBody, 'utf8');
  fs.writeFileSync(contentCssPath, contentCssBody, 'utf8');
  fs.writeFileSync(popupCssPath, popupCssBody, 'utf8');
  fs.writeFileSync(dnrOutPath, dnrJsonBody, 'utf8');
  for (const [name, body] of Object.entries(minifiedExtScripts)) {
    fs.writeFileSync(path.join(targetDir, name), body, 'utf8');
  }
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest), 'utf8');
  fs.writeFileSync(
    path.join(targetDir, 'popup.html'),
    minifyHtml(fs.readFileSync(path.join(EXT_SRC, 'popup.html'), 'utf8')),
    'utf8'
  );
  return { corePath, configSharedPath, contentCssPath, popupCssPath, dnrOutPath };
}

function runBuild() {
  const { version: VERSION } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const manifestPkg = JSON.parse(fs.readFileSync(path.join(EXT_SRC, 'manifest.json'), 'utf8'));
  if (manifestPkg.version !== VERSION) {
    throw new Error(`Version mismatch: package.json=${VERSION} vs extension/manifest.json=${manifestPkg.version}`);
  }
  const dnrRules = JSON.parse(fs.readFileSync(path.join(EXT_SRC, 'dnr-telemetry.json'), 'utf8'));
  if (!Array.isArray(dnrRules) || dnrRules.length === 0) {
    throw new Error('extension/dnr-telemetry.json must be a non-empty JSON array of rules');
  }
  fs.mkdirSync(DIST, { recursive: true });

  const extCoreBody = minifyJs(buildIife(CORE_FILES, '  bootHyperOpt(globalThis);'));
  const configSharedBody = minifyJs(
    buildIife(
      ['src/core/config.js'],
      '  globalThis.__YTHO_CONFIG__ = Object.freeze({ CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, sanitizeConfig, migrateConfig });'
    )
  );
  const contentCssBody = minifyCss(fs.readFileSync(path.join(EXT_SRC, 'content.css'), 'utf8'));
  const popupCssBody = minifyCss(readPopupCssSource(ROOT));
  const dnrJsonBody = `${JSON.stringify(dnrRules)}\n`;
  const minifiedExtScripts = {};
  for (const name of ['bridge.js', 'telemetry-store.js', 'background.js', 'live-chat.js']) {
    const raw = stripBuildBlocks(fs.readFileSync(path.join(EXT_SRC, name), 'utf8'));
    minifiedExtScripts[name] = minifyJs(raw);
  }
  minifiedExtScripts['popup.js'] = minifyJs(`(() => {\n${stripBuildBlocks(readPopupSource(ROOT))}\n})();\n`);

  // 1. Firefox MV3 Extension
  const firefoxManifest = {
    ...manifestPkg,
    background: { scripts: ['config-shared.js', 'telemetry-store.js', 'background.js'] },
  };
  const { corePath: ffCorePath, configSharedPath: ffConfigSharedPath, contentCssPath: ffCssPath } = writeExtensionTarget(
    FIREFOX_DIST,
    firefoxManifest,
    extCoreBody,
    configSharedBody,
    contentCssBody,
    popupCssBody,
    dnrJsonBody,
    minifiedExtScripts
  );

  // 2. Chromium MV3 Extension (Brave, Helium, Chrome)
  const { browser_specific_settings: _ignored, ...chromiumBase } = manifestPkg;
  const chromiumManifest = {
    ...chromiumBase,
    minimum_chrome_version: '111',
    background: { service_worker: 'background.js' },
  };
  const { corePath: crCorePath } = writeExtensionTarget(
    CHROMIUM_DIST,
    chromiumManifest,
    extCoreBody,
    configSharedBody,
    contentCssBody,
    popupCssBody,
    dnrJsonBody,
    minifiedExtScripts
  );

  // Syntax check all generated JS files
  for (const dir of [FIREFOX_DIST, CHROMIUM_DIST]) {
    for (const name of ['core.js', 'config-shared.js', 'telemetry-store.js', 'bridge.js', 'background.js', 'live-chat.js', 'popup.js']) {
      execFileSync(process.execPath, ['--check', path.join(dir, name)], { stdio: 'inherit' });
    }
  }

  // 3. Package Firefox .xpi and Chromium .zip
  const xpiPath = path.join(DIST, 'yt-hyperopt-firefox.xpi');
  const chromiumZipPath = path.join(DIST, 'yt-hyperopt-chromium.zip');
  zipDirectory(FIREFOX_DIST, xpiPath);
  zipDirectory(CHROMIUM_DIST, chromiumZipPath);

  for (const out of [ffCorePath, crCorePath, ffConfigSharedPath, ffCssPath, xpiPath, chromiumZipPath]) {
    const kb = (fs.statSync(out).size / 1024).toFixed(1);
    console.log(`Built ${path.relative(ROOT, out)} (${kb} KB)`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBuild();
}
