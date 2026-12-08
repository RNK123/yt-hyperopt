import fs from 'node:fs';
import path from 'node:path';

export const POPUP_JS_FILES = [
  'src/popup/schema.js',
  'src/popup/controls.js',
  'src/popup/render.js',
  'src/popup/lifecycle.js',
];

export const POPUP_CSS_FILES = [
  'src/popup/styles/base.css',
  'src/popup/styles/controls.css',
  'src/popup/styles/advanced.css',
];

export function concatPopupFiles(rootDir, files) {
  return files
    .map((rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8').trimEnd())
    .join('\n\n') + '\n';
}

export function readPopupSource(rootDir) {
  return concatPopupFiles(rootDir, POPUP_JS_FILES);
}

export function readPopupCssSource(rootDir) {
  return concatPopupFiles(rootDir, POPUP_CSS_FILES);
}
