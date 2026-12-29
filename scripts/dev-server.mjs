#!/usr/bin/env node
/**
 * Zero-dependency local development & preview server for yt-hyperopt.
 * Serves the interactive MV3 extension popup preview and live build artifact
 * summary on port 3000 (or process.env.PORT).
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureDistBuilt } from './dev/bundle-report.mjs';
import { createDevServer } from './dev/http-router.mjs';

export {
  buildPopupPreviewHtml,
  collectBundleReport,
  ensureDistBuilt,
  getMimeType,
  readPackageMeta,
  resolveSafeDistFile,
  runExtensionBuild,
} from './dev/bundle-report.mjs';
export { renderPreviewShimJs } from './dev/preview-shim.mjs';
export { renderStudioHtml } from './dev/studio-template.mjs';
export { createDevServer } from './dev/http-router.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  ensureDistBuilt(ROOT);
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const server = createDevServer({ rootDir: ROOT });
  server.listen(port, host, () => {
    console.log(`yt-hyperopt dev server listening on http://${host}:${port}`);
  });
}
