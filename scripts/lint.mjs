#!/usr/bin/env node
/**
 * Zero-dependency static analyzer for yt-hyperopt.
 * Checks JS/MJS syntax, JSON validity, local relative ESM imports,
 * MV3-unsafe/buggy patterns, and module size budgets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const SCAN_DIRS = ['src', 'extension', 'scripts', 'tests'];
const SKIP_DIRS = new Set(['dist', 'node_modules', '.git', 'icons']);
const SOURCE_ROOTS = new Set(['src', 'extension']);

function walk(dir, out = []) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return out;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

function stripCommentsAndStrings(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
    .replace(/`(?:\\.|[^`\\])*`/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

const errors = [];
const warnings = [];
const files = SCAN_DIRS.flatMap((d) => walk(d));
for (const rootJson of ['package.json', 'jsconfig.json']) {
  if (fs.existsSync(path.join(ROOT, rootJson))) files.push(rootJson);
}

let jsCount = 0;
let jsonCount = 0;

for (const rel of files) {
  const full = path.join(ROOT, rel);
  if (rel.endsWith('.json')) {
    jsonCount++;
    try {
      JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (err) {
      errors.push(`${rel}: invalid JSON — ${err.message}`);
    }
    continue;
  }

  if (!rel.endsWith('.js') && !rel.endsWith('.mjs')) continue;
  jsCount++;

  // 1. Node syntax check
  try {
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  } catch (err) {
    const msg = (err.stderr?.toString() || err.message).trim().split('\n').slice(0, 4).join('\n  ');
    errors.push(`${rel}: syntax error\n  ${msg}`);
    continue;
  }

  const raw = fs.readFileSync(full, 'utf8');
  const lines = raw.split('\n');
  const isSource = SOURCE_ROOTS.has(rel.split(path.sep)[0]);

  // 2. Resolve relative ESM imports/exports
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const m of raw.matchAll(importRe)) {
    const spec = m[1];
    const target = path.resolve(path.dirname(full), spec);
    if (!fs.existsSync(target)) {
      errors.push(`${rel}: broken relative import "${spec}"`);
    }
  }

  // 3. Bug-pattern checks in source files
  if (isSource) {
    const clean = stripCommentsAndStrings(raw);
    const cleanLines = clean.split('\n');
    for (let i = 0; i < cleanLines.length; i++) {
      const line = cleanLines[i];
      const ln = i + 1;
      if (/\bdebugger\s*;?/.test(line)) {
        errors.push(`${rel}:${ln}: leftover debugger statement`);
      }
      if (/[!=]==?\s*NaN\b|\bNaN\s*[!=]==?/.test(line)) {
        errors.push(`${rel}:${ln}: direct NaN comparison (use Number.isNaN)`);
      }
      if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(line)) {
        errors.push(`${rel}:${ln}: MV3-unsafe dynamic code execution (eval / new Function)`);
      }
      if (/\bdocument\.write\s*\(/.test(line)) {
        errors.push(`${rel}:${ln}: unsafe document.write()`);
      }
    }
    if (lines.length > 900) {
      warnings.push(`${rel}: ${lines.length} lines (> 900 line modularity budget)`);
    }
  }
}

for (const w of warnings) console.warn(`WARN  ${w}`);
for (const e of errors) console.error(`ERROR ${e}`);

console.log(`yt-hyperopt lint: checked ${jsCount} JS/MJS and ${jsonCount} JSON files — ${errors.length} error(s), ${warnings.length} warning(s).`);
if (errors.length > 0) process.exit(1);
