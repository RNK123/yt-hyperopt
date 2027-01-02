import { scanVarDeclEnd, findMatchingClose } from './utils.mjs';

export function mergeAdjacentDeclarations(tokens) {
  const out = [];
  let i = 0;
  const len = tokens.length;

  const forHeaderMask = new Uint8Array(len);
  for (let k = 0; k < len; k += 1) {
    if (tokens[k].type === 'ident' && tokens[k].value === 'for') {
      let p = k + 1;
      if (tokens[p]?.type === 'ident' && tokens[p].value === 'await') p += 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
        const closeP = findMatchingClose(tokens, p, '(', ')');
        for (let m = p; m <= closeP; m += 1) forHeaderMask[m] = 1;
      }
    }
  }

  while (i < len) {
    const t = tokens[i];
    const prev = out.length > 0 ? out[out.length - 1] : null;
    const isStmtStart =
      !prev ||
      prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}') ||
      t.nlBefore;

    if (
      !forHeaderMask[i] &&
      isStmtStart &&
      t.type === 'ident' &&
      (t.value === 'const' || t.value === 'let' || t.value === 'var') &&
      !(prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const kw = t.value;
      let scanned = scanVarDeclEnd(tokens, i, len);
      for (let k = i; k < scanned.contentEnd; k += 1) out.push(tokens[k]);
      let nextIdx = scanned.endExclusive;
      let lastHadSemi = scanned.hasSemi;

      while (
        lastHadSemi &&
        nextIdx < len &&
        !forHeaderMask[nextIdx] &&
        tokens[nextIdx].type === 'ident' &&
        tokens[nextIdx].value === kw
      ) {
        out.push({ type: 'punct', value: ',', line: tokens[nextIdx].line, nlBefore: false });
        const nextScanned = scanVarDeclEnd(tokens, nextIdx, len);
        for (let k = nextIdx + 1; k < nextScanned.contentEnd; k += 1) {
          out.push(k === nextIdx + 1 ? { ...tokens[k], nlBefore: false } : tokens[k]);
        }
        nextIdx = nextScanned.endExclusive;
        lastHadSemi = nextScanned.hasSemi;
      }

      if (lastHadSemi) {
        out.push({ type: 'punct', value: ';', line: tokens[nextIdx - 1].line, nlBefore: false });
      }
      i = nextIdx;
      continue;
    }

    out.push(t);
    i += 1;
  }

  return out;
}