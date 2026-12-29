import {
  RESERVED_WORDS,
  FIRST_CHARS,
  REST_CHARS,
  RESTRICTED_LINE_KW,
  BINARY_CONTINUATION_PUNCT,
  BINARY_CONTINUATION_KW,
  NON_EXPR_END_KW,
  IMPURE_OPS,
  IMPURE_KWS,
  SAFE_CTORS,
} from './constants.mjs';

export function indexToShortName(n) {
  const fLen = FIRST_CHARS.length;
  const rLen = REST_CHARS.length;
  if (n < fLen) return FIRST_CHARS[n];
  let rem = n - fLen;
  let name = '';
  let digits = 2;
  let cap = fLen * rLen;
  while (rem >= cap) {
    rem -= cap;
    digits += 1;
    cap *= rLen;
  }
  const firstIdx = Math.floor(rem / (cap / fLen));
  rem %= cap / fLen;
  name = FIRST_CHARS[firstIdx];
  for (let d = digits - 2; d >= 0; d -= 1) {
    const step = rLen ** d;
    name += REST_CHARS[Math.floor(rem / step)];
    rem %= step;
  }
  return name;
}

export function isWordLike(tok) {
  return tok.type === 'ident' || tok.type === 'num';
}

export function canEndExprToken(tok) {
  if (!tok) return false;
  if (tok.type === 'ident') {
    return !NON_EXPR_END_KW.has(tok.value);
  }
  if (tok.type === 'num' || tok.type === 'str' || tok.type === 'regex') return true;
  if (tok.type === 'tpl') return tok.value.endsWith('`');
  if (tok.type === 'punct') {
    return tok.value === ')' || tok.value === ']' || tok.value === '}' || tok.value === '++' || tok.value === '--';
  }
  return false;
}

export function isAsiBoundary(tokens, i) {
  if (i <= 0 || i >= tokens.length) return false;
  const curr = tokens[i];
  if (!curr.nlBefore) return false;
  const prev = tokens[i - 1];
  if (!canEndExprToken(prev)) return false;
  if (curr.type === 'punct') {
    if (BINARY_CONTINUATION_PUNCT.has(curr.value)) return false;
    if (curr.value === '(' || curr.value === '[' || curr.value === '+' || curr.value === '-') {
      return false;
    }
    return curr.value === '{' || curr.value === '}' || curr.value === ';' || curr.value === '!' || curr.value === '~' || curr.value === '++' || curr.value === '--';
  }
  if (curr.type === 'ident' && BINARY_CONTINUATION_KW.has(curr.value)) return false;
  return true;
}

export function findMatchingClose(tokens, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === openCh) depth += 1;
    else if (t.type === 'punct' && t.value === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

export function findOuterIifeBody(tokens) {
  if (tokens.length < 6) return null;
  let i = 0;
  if (tokens[i]?.type === 'punct' && tokens[i].value === ';') i += 1;
  if (tokens[i]?.type === 'punct' && (tokens[i].value === '!' || tokens[i].value === '+' || tokens[i].value === '-')) {
    i += 1;
  }
  if (tokens[i]?.type !== 'punct' || tokens[i].value !== '(') return null;
  const outerClose = findMatchingClose(tokens, i, '(', ')');
  let j = i + 1;
  if (tokens[j]?.type === 'ident' && tokens[j].value === 'async') j += 1;
  if (tokens[j]?.type === 'ident' && tokens[j].value === 'function') {
    j += 1;
    if (tokens[j]?.type === 'punct' && tokens[j].value === '*') j += 1;
    if (tokens[j]?.type === 'ident') j += 1;
    if (tokens[j]?.type !== 'punct' || tokens[j].value !== '(') return null;
    j = findMatchingClose(tokens, j, '(', ')') + 1;
  } else if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
    j = findMatchingClose(tokens, j, '(', ')') + 1;
    if (tokens[j]?.type !== 'punct' || tokens[j].value !== '=>') return null;
    j += 1;
  } else {
    return null;
  }
  if (tokens[j]?.type !== 'punct' || tokens[j].value !== '{') return null;
  const bodyClose = findMatchingClose(tokens, j, '{', '}');
  if (bodyClose !== outerClose - 1) return null;
  if (tokens[outerClose + 1]?.type !== 'punct' || tokens[outerClose + 1].value !== '(') return null;
  return { bodyOpen: j, bodyClose };
}

export function isPureInitializer(tokens, start, end) {
  if (start >= end) return false;
  let i = start;

  while (i < end) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === 'function') {
      let j = i + 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === '*') j += 1;
      if (tokens[j]?.type === 'ident') j += 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
        j = findMatchingClose(tokens, j, '(', ')') + 1;
        if (tokens[j]?.type === 'punct' && tokens[j].value === '{') {
          i = findMatchingClose(tokens, j, '{', '}') + 1;
          continue;
        }
      }
      return false;
    }
    if (t.type === 'punct' && t.value === '=>') {
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '{') {
        i = findMatchingClose(tokens, i + 1, '{', '}') + 1;
        continue;
      }
      let j = i + 1;
      let pDepth = 0;
      let bDepth = 0;
      let cDepth = 0;
      while (j < end) {
        const tk = tokens[j];
        if (tk.type === 'punct') {
          if (pDepth === 0 && bDepth === 0 && cDepth === 0 && (tk.value === ',' || tk.value === ';' || tk.value === ')' || tk.value === ']' || tk.value === '}')) break;
          if (tk.value === '(') pDepth += 1;
          else if (tk.value === ')') pDepth = Math.max(0, pDepth - 1);
          else if (tk.value === '[') bDepth += 1;
          else if (tk.value === ']') bDepth = Math.max(0, bDepth - 1);
          else if (tk.value === '{') cDepth += 1;
          else if (tk.value === '}') cDepth = Math.max(0, cDepth - 1);
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (t.type === 'punct' && IMPURE_OPS.has(t.value)) return false;
    if (t.type === 'ident' && IMPURE_KWS.has(t.value)) return false;

    if (t.type === 'ident' && t.value === 'new') {
      const ctor = tokens[i + 1];
      if (!ctor || ctor.type !== 'ident' || !SAFE_CTORS.has(ctor.value)) return false;
      if (tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '(') {
        const closeP = findMatchingClose(tokens, i + 2, '(', ')');
        if (!isPureInitializer(tokens, i + 3, closeP)) return false;
        i = closeP + 1;
        continue;
      }
      i += 2;
      continue;
    }

    if (t.type === 'ident' && t.value === 'Object' && tokens[i + 1]?.value === '.' && tokens[i + 2]?.value === 'freeze' && tokens[i + 3]?.value === '(') {
      const closeP = findMatchingClose(tokens, i + 3, '(', ')');
      if (!isPureInitializer(tokens, i + 4, closeP)) return false;
      i = closeP + 1;
      continue;
    }
    if (t.type === 'ident' && t.value === 'Symbol') {
      if (tokens[i + 1]?.value === '(') {
        const closeP = findMatchingClose(tokens, i + 1, '(', ')');
        if (!isPureInitializer(tokens, i + 2, closeP)) return false;
        i = closeP + 1;
        continue;
      }
      if (tokens[i + 1]?.value === '.' && tokens[i + 2]?.value === 'for' && tokens[i + 3]?.value === '(') {
        const closeP = findMatchingClose(tokens, i + 3, '(', ')');
        if (!isPureInitializer(tokens, i + 4, closeP)) return false;
        i = closeP + 1;
        continue;
      }
    }

    if (t.type === 'punct' && t.value === '(') {
      const prev = i > start ? tokens[i - 1] : null;
      const closeP = findMatchingClose(tokens, i, '(', ')');
      if (tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '=>') {
        i = closeP + 1;
        continue;
      }
      const isCall = prev && (prev.type === 'ident' || prev.value === ')' || prev.value === ']');
      if (isCall) return false;
    }

    i += 1;
  }
  return true;
}

export function scanVarDeclEnd(tokens, start, limit) {
  let i = start + 1;
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  let inArrowExpr = false;

  while (i < limit) {
    const t = tokens[i];
    if (pDepth === 0 && bDepth === 0 && cDepth === 0) {
      if (t.type === 'punct' && t.value === ';') {
        return { endExclusive: i + 1, contentEnd: i, hasSemi: true };
      }
      if (t.type === 'punct' && t.value === '}') {
        return { endExclusive: i, contentEnd: i, hasSemi: false };
      }
      if (i > start + 1 && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevEnded =
          canEndExprToken(prev) ||
          (prev.type === 'punct' && prev.value === '}');
        const currContinues =
          (t.type === 'punct' && (BINARY_CONTINUATION_PUNCT.has(t.value) || t.value === '(' || t.value === '[')) ||
          (t.type === 'ident' && BINARY_CONTINUATION_KW.has(t.value));
        const prevIsBareIdentWithoutInit =
          prev.type === 'ident' &&
          (tokens[i - 2]?.value === 'let' || tokens[i - 2]?.value === 'var' || tokens[i - 2]?.value === ',');
        if (prevEnded && (!currContinues || (prevIsBareIdentWithoutInit && (t.value === '[' || t.value === '(')))) {
          return { endExclusive: i, contentEnd: i, hasSemi: false };
        }
      }
      if (t.type === 'punct' && t.value === '=>') inArrowExpr = true;
    }

    if (t.type === 'punct') {
      if (t.value === '(') pDepth += 1;
      else if (t.value === ')') pDepth = Math.max(0, pDepth - 1);
      else if (t.value === '[') bDepth += 1;
      else if (t.value === ']') bDepth = Math.max(0, bDepth - 1);
      else if (t.value === '{') {
        cDepth += 1;
        if (inArrowExpr && pDepth === 0 && bDepth === 0 && cDepth === 1) {
          const closeC = findMatchingClose(tokens, i, '{', '}');
          i = closeC + 1;
          cDepth = 0;
          inArrowExpr = false;
          continue;
        }
      } else if (t.value === '}') {
        cDepth = Math.max(0, cDepth - 1);
      }
    }
    i += 1;
  }
  return { endExclusive: limit, contentEnd: limit, hasSemi: false };
}