/**
 * Zero-dependency ECMAScript lexer for yt-hyperopt build & lint pipelines.
 * Handles regex vs division disambiguation, template interpolations, BigInt/hex/binary/octal
 * literals, leading-dot numbers, private identifiers, and ASI line-break tracking.
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'yield', 'await', 'in', 'of', 'instanceof', 'else', 'do', 'new',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const EXPR_BRACE_PRECEDERS = new Set([
  '=', ':', '(', '[', ',', '?', '=>', '&&', '||', '??',
  '+', '-', '*', '**', '/', '%', '&', '|', '^', '!', '~',
  '==', '===', '!=', '!==', '<', '<=', '>', '>=',
  '+=', '-=', '*=', '**=', '/=', '%=', '&=', '|=', '^=', '&&=', '||=', '??=',
]);

const EXPR_BRACE_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'void', 'typeof', 'delete', 'in', 'of',
]);

const PUNCT_4 = new Set(['>>>=']);
const PUNCT_3 = new Set(['===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...']);
const PUNCT_2 = new Set([
  '==', '!=', '<=', '>=', '=>', '&&', '||', '??', '?.',
  '++', '--', '**', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
]);

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

function isHexDigit(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isIdentStartCode(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 36 || // $
    code === 95 || // _
    code > 127
  );
}

function isIdentPartCode(code) {
  return isIdentStartCode(code) || isAsciiDigit(code);
}

function isPropertyAccess(tokens, idx) {
  if (idx <= 0) return false;
  const p = tokens[idx - 1];
  return p.type === 'punct' && (p.value === '.' || p.value === '?.');
}

function findMatchingOpen(tokens, closeIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === closeCh) depth += 1;
    else if (t.value === openCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function canStartRegex(tokens) {
  const len = tokens.length;
  if (len === 0) return true;
  const prev = tokens[len - 1];

  if (prev.type === 'ident') {
    if (isPropertyAccess(tokens, len - 1)) return false;
    return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  }

  if (prev.type === 'punct') {
    const v = prev.value;
    if (v === '++' || v === '--' || v === ']') return false;
    if (v === ')') {
      const openIdx = findMatchingOpen(tokens, len - 1, '(', ')');
      if (openIdx <= 0) return false;
      let kwIdx = openIdx - 1;
      if (
        tokens[kwIdx]?.type === 'ident' &&
        tokens[kwIdx].value === 'await' &&
        kwIdx > 0 &&
        tokens[kwIdx - 1]?.type === 'ident' &&
        tokens[kwIdx - 1].value === 'for'
      ) {
        kwIdx -= 1;
      }
      const kw = tokens[kwIdx];
      return Boolean(
        kw &&
        kw.type === 'ident' &&
        !isPropertyAccess(tokens, kwIdx) &&
        CONTROL_PAREN_KEYWORDS.has(kw.value)
      );
    }
    if (v === '}') {
      const openIdx = findMatchingOpen(tokens, len - 1, '{', '}');
      if (openIdx < 0) return true;
      if (openIdx === 0) return true;
      const before = tokens[openIdx - 1];
      if (before.type === 'punct' && EXPR_BRACE_PRECEDERS.has(before.value)) {
        if (before.value === '=>') return true;
        return false;
      }
      if (before.type === 'ident' && !isPropertyAccess(tokens, openIdx - 1) && EXPR_BRACE_KEYWORDS.has(before.value)) {
        return false;
      }
      return true;
    }
    return true;
  }

  return false;
}

function scanTemplateChunk(source, startPos, startLine, isHead) {
  const n = source.length;
  let pos = startPos;
  let line = startLine;
  while (pos < n) {
    const ch = source.charCodeAt(pos);
    if (ch === 92) { // \
      pos += 1;
      if (pos < n) {
        if (source.charCodeAt(pos) === 13 && source.charCodeAt(pos + 1) === 10) {
          pos += 2;
          line += 1;
          continue;
        }
        if (source.charCodeAt(pos) === 10 || source.charCodeAt(pos) === 13) line += 1;
        pos += 1;
      }
      continue;
    }
    if (ch === 96) { // `
      pos += 1;
      return {
        type: isHead ? 'tmpl' : 'tmpl_tail',
        endPos: pos,
        endLine: line,
        hasExpr: false,
      };
    }
    if (ch === 36 && source.charCodeAt(pos + 1) === 123) { // ${
      pos += 2;
      return {
        type: isHead ? 'tmpl_head' : 'tmpl_mid',
        endPos: pos,
        endLine: line,
        hasExpr: true,
      };
    }
    if (ch === 13) {
      if (source.charCodeAt(pos + 1) === 10) pos += 1;
      line += 1;
    } else if (ch === 10) {
      line += 1;
    }
    pos += 1;
  }
  return {
    type: isHead ? 'tmpl' : 'tmpl_tail',
    endPos: n,
    endLine: line,
    hasExpr: false,
  };
}

export function tokenizeJs(source) {
  const tokens = [];
  const n = source.length;
  let pos = 0;
  let line = 1;
  let nlBefore = false;
  const tmplBraceStack = [];

  while (pos < n) {
    const c = source.charCodeAt(pos);

    // Whitespace
    if (c === 32 || c === 9 || c === 11 || c === 12 || c === 160 || c === 0xfeff) {
      pos += 1;
      continue;
    }
    if (c === 10) {
      line += 1;
      nlBefore = true;
      pos += 1;
      continue;
    }
    if (c === 13) {
      if (source.charCodeAt(pos + 1) === 10) pos += 1;
      line += 1;
      nlBefore = true;
      pos += 1;
      continue;
    }
    if (c === 0x2028 || c === 0x2029) {
      line += 1;
      nlBefore = true;
      pos += 1;
      continue;
    }

    // Hashbang at start of file
    if (pos === 0 && c === 35 && source.charCodeAt(1) === 33) {
      pos += 2;
      while (pos < n && source.charCodeAt(pos) !== 10 && source.charCodeAt(pos) !== 13) pos += 1;
      continue;
    }

    // Comments
    if (c === 47) { // /
      const next = source.charCodeAt(pos + 1);
      if (next === 47) { // //
        pos += 2;
        while (pos < n) {
          const cc = source.charCodeAt(pos);
          if (cc === 10 || cc === 13 || cc === 0x2028 || cc === 0x2029) break;
          pos += 1;
        }
        continue;
      }
      if (next === 42) { // /*
        pos += 2;
        while (pos < n) {
          const cc = source.charCodeAt(pos);
          if (cc === 42 && source.charCodeAt(pos + 1) === 47) {
            pos += 2;
            break;
          }
          if (cc === 13) {
            if (source.charCodeAt(pos + 1) === 10) pos += 1;
            line += 1;
            nlBefore = true;
          } else if (cc === 10 || cc === 0x2028 || cc === 0x2029) {
            line += 1;
            nlBefore = true;
          }
          pos += 1;
        }
        continue;
      }

      // Regex literal
      if (canStartRegex(tokens)) {
        const tokLine = line;
        const start = pos;
        pos += 1;
        let inClass = false;
        while (pos < n) {
          const rc = source.charCodeAt(pos);
          if (rc === 92) { // \
            pos += 2;
            continue;
          }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) {
            pos += 1;
            break;
          }
          pos += 1;
        }
        while (pos < n && isIdentPartCode(source.charCodeAt(pos))) pos += 1;
        tokens.push({ type: 'regex', value: source.slice(start, pos), line: tokLine, nlBefore });
        nlBefore = false;
        continue;
      }
    }

    // String literals
    if (c === 39 || c === 34) { // ' or "
      const quote = c;
      const tokLine = line;
      const start = pos;
      pos += 1;
      while (pos < n) {
        const sc = source.charCodeAt(pos);
        if (sc === 92) { // \
          pos += 1;
          if (pos < n) {
            if (source.charCodeAt(pos) === 13 && source.charCodeAt(pos + 1) === 10) {
              pos += 2;
              line += 1;
              continue;
            }
            if (source.charCodeAt(pos) === 10 || source.charCodeAt(pos) === 13) line += 1;
            pos += 1;
          }
          continue;
        }
        if (sc === quote) {
          pos += 1;
          break;
        }
        if (sc === 10 || sc === 13) line += 1;
        pos += 1;
      }
      tokens.push({ type: 'str', value: source.slice(start, pos), line: tokLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Template literal head or standalone template
    if (c === 96) { // `
      const tokLine = line;
      const start = pos;
      const res = scanTemplateChunk(source, pos + 1, line, true);
      tokens.push({ type: res.type, value: source.slice(start, res.endPos), line: tokLine, nlBefore });
      pos = res.endPos;
      line = res.endLine;
      nlBefore = false;
      if (res.hasExpr) tmplBraceStack.push(0);
      continue;
    }

    // Template expression closing `}`
    if (c === 125 && tmplBraceStack.length > 0 && tmplBraceStack[tmplBraceStack.length - 1] === 0) {
      tmplBraceStack.pop();
      const tokLine = line;
      const start = pos;
      const res = scanTemplateChunk(source, pos + 1, line, false);
      tokens.push({ type: res.type, value: source.slice(start, res.endPos), line: tokLine, nlBefore });
      pos = res.endPos;
      line = res.endLine;
      nlBefore = false;
      if (res.hasExpr) tmplBraceStack.push(0);
      continue;
    }

    // Numbers (decimal, hex, binary, octal, BigInt, leading-dot)
    if (isAsciiDigit(c) || (c === 46 && isAsciiDigit(source.charCodeAt(pos + 1)))) {
      const tokLine = line;
      const start = pos;
      if (c === 48) {
        const prefix = source.charCodeAt(pos + 1);
        if (prefix === 120 || prefix === 88) { // 0x / 0X
          pos += 2;
          while (pos < n && (isHexDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 95)) pos += 1;
          if (source.charCodeAt(pos) === 110) pos += 1; // n
          tokens.push({ type: 'num', value: source.slice(start, pos), line: tokLine, nlBefore });
          nlBefore = false;
          continue;
        }
        if (prefix === 98 || prefix === 66) { // 0b / 0B
          pos += 2;
          while (pos < n) {
            const bc = source.charCodeAt(pos);
            if (bc !== 48 && bc !== 49 && bc !== 95) break;
            pos += 1;
          }
          if (source.charCodeAt(pos) === 110) pos += 1;
          tokens.push({ type: 'num', value: source.slice(start, pos), line: tokLine, nlBefore });
          nlBefore = false;
          continue;
        }
        if (prefix === 111 || prefix === 79) { // 0o / 0O
          pos += 2;
          while (pos < n) {
            const oc = source.charCodeAt(pos);
            if ((oc < 48 || oc > 55) && oc !== 95) break;
            pos += 1;
          }
          if (source.charCodeAt(pos) === 110) pos += 1;
          tokens.push({ type: 'num', value: source.slice(start, pos), line: tokLine, nlBefore });
          nlBefore = false;
          continue;
        }
      }

      let hasDot = false;
      if (c === 46) {
        hasDot = true;
        pos += 1;
        while (pos < n && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 95)) pos += 1;
      } else {
        while (pos < n && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 95)) pos += 1;
        if (source.charCodeAt(pos) === 46) {
          hasDot = true;
          pos += 1;
          while (pos < n && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 95)) pos += 1;
        }
      }
      const ec = source.charCodeAt(pos);
      let hasExp = false;
      if (ec === 101 || ec === 69) { // e / E
        const sign = source.charCodeAt(pos + 1);
        const digitAfterSign = (sign === 43 || sign === 45) && isAsciiDigit(source.charCodeAt(pos + 2));
        if (isAsciiDigit(sign) || digitAfterSign) {
          hasExp = true;
          pos += digitAfterSign ? 2 : 1;
          while (pos < n && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 95)) pos += 1;
        }
      }
      if (!hasDot && !hasExp && source.charCodeAt(pos) === 110) pos += 1; // BigInt n
      tokens.push({ type: 'num', value: source.slice(start, pos), line: tokLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Identifiers (and private #field identifiers)
    if (isIdentStartCode(c) || (c === 35 && isIdentStartCode(source.charCodeAt(pos + 1)))) {
      const tokLine = line;
      const start = pos;
      pos += 1;
      while (pos < n && isIdentPartCode(source.charCodeAt(pos))) pos += 1;
      tokens.push({ type: 'ident', value: source.slice(start, pos), line: tokLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Punctuators
    const tokLine = line;
    if (c === 123 && tmplBraceStack.length > 0) {
      tmplBraceStack[tmplBraceStack.length - 1] += 1;
    } else if (c === 125 && tmplBraceStack.length > 0) {
      tmplBraceStack[tmplBraceStack.length - 1] -= 1;
    }

    const s4 = source.slice(pos, pos + 4);
    if (s4.length === 4 && PUNCT_4.has(s4)) {
      tokens.push({ type: 'punct', value: s4, line: tokLine, nlBefore });
      pos += 4;
      nlBefore = false;
      continue;
    }
    const s3 = source.slice(pos, pos + 3);
    if (s3.length === 3 && PUNCT_3.has(s3)) {
      tokens.push({ type: 'punct', value: s3, line: tokLine, nlBefore });
      pos += 3;
      nlBefore = false;
      continue;
    }
    const s2 = source.slice(pos, pos + 2);
    if (s2.length === 2 && PUNCT_2.has(s2) && !(s2 === '?.' && isAsciiDigit(source.charCodeAt(pos + 2)))) {
      tokens.push({ type: 'punct', value: s2, line: tokLine, nlBefore });
      pos += 2;
      nlBefore = false;
      continue;
    }

    tokens.push({ type: 'punct', value: source[pos], line: tokLine, nlBefore });
    pos += 1;
    nlBefore = false;
  }

  return tokens;
}
