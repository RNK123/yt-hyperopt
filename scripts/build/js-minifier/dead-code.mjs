import { findOuterIifeBody, scanVarDeclEnd, isPureInitializer } from './utils.mjs';

function buildMatchCloseMap(tokens) {
  const len = tokens.length;
  const closeAt = new Int32Array(len);
  closeAt.fill(-1);
  const stack = [];
  for (let i = 0; i < len; i += 1) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    const v = t.value;
    if (v === '{' || v === '(' || v === '[') {
      stack.push(i);
    } else if (v === '}' || v === ')' || v === ']') {
      if (stack.length > 0) {
        const openIdx = stack.pop();
        closeAt[openIdx] = i;
      }
    }
  }
  return closeAt;
}

export function stripDeadTopLevelIifeDecls(tokens) {
  const iife = findOuterIifeBody(tokens);
  if (!iife) return tokens;

  let current = tokens;
  const bodyOpen = iife.bodyOpen;
  let bodyClose = iife.bodyClose;
  let changed = true;
  while (changed) {
    changed = false;
    const closeAt = buildMatchCloseMap(current);

    const candidates = [];
    let i = bodyOpen + 1;
    while (i < bodyClose) {
      const t = current[i];
      if (t.type === 'punct' && t.value === ';') {
        i += 1;
        continue;
      }
      let fnStart = i;
      let j = i;
      if (current[j]?.type === 'ident' && current[j].value === 'async' && current[j + 1]?.type === 'ident' && current[j + 1].value === 'function' && !current[j + 1].nlBefore) {
        j += 1;
      }
      if (current[j]?.type === 'ident' && current[j].value === 'function') {
        j += 1;
        if (current[j]?.type === 'punct' && current[j].value === '*') j += 1;
        if (current[j]?.type === 'ident' && current[j + 1]?.type === 'punct' && current[j + 1].value === '(') {
          const name = current[j].value;
          const closeP = closeAt[j + 1];
          if (closeP !== -1 && current[closeP + 1]?.type === 'punct' && current[closeP + 1].value === '{') {
            const closeB = closeAt[closeP + 1];
            if (closeB !== -1) {
              let end = closeB + 1;
              if (current[end]?.type === 'punct' && current[end].value === ';') end += 1;
              candidates.push({ name, start: fnStart, end });
              i = end;
              continue;
            }
          }
        }
      }

      if (t.type === 'ident' && t.value === 'const') {
        const scanned = scanVarDeclEnd(current, i, bodyClose);
        if (
          current[i + 1]?.type === 'ident' &&
          current[i + 2]?.type === 'punct' &&
          current[i + 2].value === '='
        ) {
          let hasTopComma = false;
          let pd = 0;
          let bd = 0;
          let cd = 0;
          for (let k = i + 3; k < scanned.contentEnd; k += 1) {
            const tk = current[k];
            if (tk.type === 'punct') {
              if (tk.value === '(') pd += 1;
              else if (tk.value === ')') pd -= 1;
              else if (tk.value === '[') bd += 1;
              else if (tk.value === ']') bd -= 1;
              else if (tk.value === '{') cd += 1;
              else if (tk.value === '}') cd -= 1;
              else if (tk.value === ',' && pd === 0 && bd === 0 && cd === 0) {
                hasTopComma = true;
                break;
              }
            }
          }
          if (!hasTopComma && isPureInitializer(current, i + 3, scanned.contentEnd)) {
            candidates.push({ name: current[i + 1].value, start: i, end: scanned.endExclusive });
          }
        }
        i = scanned.endExclusive;
        continue;
      }

      if (t.type === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) {
        const closeIdx = closeAt[i];
        i = closeIdx !== -1 ? closeIdx + 1 : i + 1;
      } else {
        i += 1;
      }
    }

    if (candidates.length === 0) break;

    const candMap = new Map();
    for (const c of candidates) {
      if (!candMap.has(c.name)) candMap.set(c.name, []);
      candMap.get(c.name).push(c);
    }
    const refCounts = new Map();
    for (const name of candMap.keys()) refCounts.set(name, 0);

    const ownerAt = new Array(current.length).fill(null);
    for (const c of candidates) {
      for (let k = c.start; k < c.end; k += 1) ownerAt[k] = c;
    }

    for (let k = bodyOpen + 1; k < bodyClose; k += 1) {
      const tk = current[k];
      if (tk.type !== 'ident' || !candMap.has(tk.value)) continue;
      const prev = k > 0 ? current[k - 1] : null;
      const next = k + 1 < current.length ? current[k + 1] : null;
      if (prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
      if (next?.type === 'punct' && next.value === ':' && prev?.type === 'punct' && (prev.value === '{' || prev.value === ',')) {
        continue;
      }
      const own = ownerAt[k];
      if (own && own.name === tk.value) continue;
      refCounts.set(tk.value, (refCounts.get(tk.value) || 0) + 1);
    }

    const toRemove = candidates.filter((c) => candMap.get(c.name).length === 1 && refCounts.get(c.name) === 0);
    if (toRemove.length === 0) break;

    const removeMask = new Uint8Array(current.length);
    let removedCount = 0;
    for (const c of toRemove) {
      for (let k = c.start; k < c.end; k += 1) {
        if (!removeMask[k]) {
          removeMask[k] = 1;
          removedCount += 1;
        }
      }
    }
    const nextTokens = [];
    for (let k = 0; k < current.length; k += 1) {
      if (removeMask[k]) continue;
      let tok = current[k];
      if (k > 0 && removeMask[k - 1] && current[k - 1] && !tok.nlBefore) {
        let r = k - 1;
        while (r >= 0 && removeMask[r]) {
          if (current[r].nlBefore) {
            tok = { ...tok, nlBefore: true };
            break;
          }
          r -= 1;
        }
      }
      nextTokens.push(tok);
    }
    current = nextTokens;
    bodyClose -= removedCount;
    changed = true;
  }

  return current;
}