import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function findFirefoxProfiles(homeDir = os.homedir()) {
  const roots = [
    path.join(homeDir, '.config', 'mozilla', 'firefox'),
    path.join(homeDir, '.mozilla', 'firefox'),
  ];
  const found = [];
  const seen = new Set();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try {
      if (!fs.statSync(root).isDirectory()) continue;
    } catch {
      continue;
    }
    const iniPath = path.join(root, 'profiles.ini');
    const activePaths = new Set();
    if (fs.existsSync(iniPath)) {
      const ini = fs.readFileSync(iniPath, 'utf8');
      // Default=... entries
      for (const m of ini.matchAll(/^Default=(.+)$/gm)) {
        const rel = m[1].trim();
        if (rel && rel !== '1' && rel !== '0') {
          activePaths.add(path.isAbsolute(rel) ? rel : path.join(root, rel));
        }
      }
      // [Profile...] sections with Path= + IsRelative=
      for (const section of ini.split(/\r?\n(?=\[)/)) {
        if (!/^\[Profile[^\]]*\]/m.test(section)) continue;
        const pathMatch = /^Path=(.+)$/m.exec(section);
        if (!pathMatch) continue;
        const pVal = pathMatch[1].trim();
        if (!pVal) continue;
        const relMatch = /^IsRelative=(\d)$/m.exec(section);
        const isRel = relMatch ? relMatch[1] !== '0' : !path.isAbsolute(pVal);
        activePaths.add(isRel ? path.join(root, pVal) : pVal);
      }
    }
    if (activePaths.size === 0) {
      try {
        for (const d of fs.readdirSync(root)) {
          if (/backup|crashrecovery/i.test(d)) continue;
          const full = path.join(root, d);
          if (fs.existsSync(path.join(full, 'prefs.js'))) activePaths.add(full);
        }
      } catch {
        // ignore
      }
    }
    for (const p of activePaths) {
      const resolved = path.resolve(p);
      if (seen.has(resolved)) continue;
      try {
        if (!fs.statSync(resolved).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!fs.existsSync(path.join(resolved, 'prefs.js'))) continue;
      seen.add(resolved);
      found.push(resolved);
    }
  }
  return found;
}

export default findFirefoxProfiles;
