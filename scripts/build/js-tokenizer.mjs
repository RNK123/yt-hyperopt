/**
 * Zero-dependency JavaScript tokenizer with accurate regex vs division disambiguation,
 * template literal interpolation support, line tracking, and newline-before flags.
 */

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'do', 'else', 'yield', 'await', 'export', 'default',
]);

const REGEX_PREV_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '&&', '||', '??',
  '!', '~', '+', '-', '*', '/', '%', '**', '&', '|', '^', '<', '>', '<=', '>=',
  '==', '!=', '===', '!==', '<<', '>>', '>>>', '=>', '...',
]);

const PAREN_CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const MULTI_CHAR_PUNCT = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '?.', '=>', '++', '--', '**', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||',
  '??', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code) {
  return code >= 48 && code <= 57;
}

function isHexDigit(code) {
  return isDigit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function canStartRegex(tokens) {
  if (tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1];
  if (prev.type === 'ident') {
    const before = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
    if (before && before.type === 'punct' && (before.value === '.' || before.value === '?.')) {
      return false;
    }
    return REGEX_PREV_KEYWORDS.has(prev.value);
  }
  if (prev.type === 'punct') {
    if (prev.value === ')') {
      // Check whether this ')' closes an if/while/for/with condition
      let depth = 1;
      for (let k = tokens.length - 2; k >= 0; k -= 1) {
        const tk = tokens[k];
        if (tk.type === 'punct') {
          if (tk.value === ')') depth += 1;
          else if (tk.value === '(') {
            depth -= 1;
            if (depth === 0) {
              const kw = k > 0 ? tokens[k - 1] : null;
              if (kw && kw.type === 'ident' && PAREN_CONTROL_KEYWORDS.has(kw.value)) return true;
              if (kw && kw.type === 'ident' && kw.value === 'await' && k >= 2 && tokens[k - 2]?.value === 'for') return true;
              return false;
            }
          }
        }
      }
      return false;
    }
    if (prev.value === '}') return true;
    return REGEX_PREV_PUNCT.has(prev.value);
  }
  return false;
}

export function tokenizeJs(source) {
  const src = String(source || '');
  const len = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let nlBefore = false;

  // Track template interpolation brace nesting
  const tplBraceStack = [];
  let braceDepth = 0;

  while (i < len) {
    const ch = src[i];
    const code = src.charCodeAt(i);

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\r' || ch === '\uFEFF') {
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      line += 1;
      nlBefore = true;
      i += 1;
      continue;
    }

    // Hashbang at start of file
    if (i === 0 && ch === '#' && src[1] === '!') {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }

    // Comments
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n' && src[i] !== '\u2028' && src[i] !== '\u2029') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n' || src[i] === '\u2028' || src[i] === '\u2029') {
          line += 1;
          nlBefore = true;
        }
        i += 1;
      }
      if (i < len) i += 2;
      continue;
    }

    const tokLine = line;
    const tokNl = nlBefore;
    nlBefore = false;

    // String literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        const c = src[j];
        if (c === '\\') {
          if (src[j + 1] === '\n' || (src[j + 1] === '\r' && src[j + 2] === '\n')) line += 1;
          j += 2;
        } else if (c === quote) {
          j += 1;
          break;
        } else {
          if (c === '\n') line += 1;
          j += 1;
        }
      }
      tokens.push({ type: 'str', value: src.slice(i, j), line: tokLine, nlBefore: tokNl });
      i = j;
      continue;
    }

    // Template literals (either starting with ` or resuming after } of ${...})
    const resumingTpl = ch === '}' && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth;
    if (ch === '`' || resumingTpl) {
      if (resumingTpl) {
        tplBraceStack.pop();
        braceDepth -= 1;
      }
      let j = i + 1;
      let hasExpr = false;
      while (j < len) {
        const c = src[j];
        if (c === '\\') {
          if (src[j + 1] === '\n') line += 1;
          j += 2;
        } else if (c === '`') {
          j += 1;
          break;
        } else if (c === '$' && src[j + 1] === '{') {
          j += 2;
          hasExpr = true;
          braceDepth += 1;
          tplBraceStack.push(braceDepth);
          break;
        } else {
          if (c === '\n') line += 1;
          j += 1;
        }
      }
      const kind = resumingTpl ? (hasExpr ? 'tpl_mid' : 'tpl_tail') : (hasExpr ? 'tpl_head' : 'tpl');
      tokens.push({ type: 'tpl', kind, value: src.slice(i, j), line: tokLine, nlBefore: tokNl });
      i = j;
      continue;
    }

    // Regex literal vs division
    if (ch === '/' && canStartRegex(tokens)) {
      let j = i + 1;
      let inClass = false;
      while (j < len) {
        const c = src[j];
        if (c === '\\') {
          j += 2;
        } else if (c === '[') {
          inClass = true;
          j += 1;
        } else if (c === ']') {
          inClass = false;
          j += 1;
        } else if (c === '/' && !inClass) {
          j += 1;
          break;
        } else if (c === '\n') {
          break;
        } else {
          j += 1;
        }
      }
      while (j < len && isIdentStart(src.charCodeAt(j))) j += 1;
      tokens.push({ type: 'regex', value: src.slice(i, j), line: tokLine, nlBefore: tokNl });
      i = j;
      continue;
    }

    // Numbers (hex, bin, oct, decimal, leading-dot, exponent, BigInt)
    if (isDigit(code) || (ch === '.' && i + 1 < len && isDigit(src.charCodeAt(i + 1)))) {
      let j = i;
      if (src[j] === '0' && (src[j + 1] === 'x' || src[j + 1] === 'X')) {
        j += 2;
        while (j < len && (isHexDigit(src.charCodeAt(j)) || src[j] === '_')) j += 1;
      } else if (src[j] === '0' && (src[j + 1] === 'b' || src[j + 1] === 'B')) {
        j += 2;
        while (j < len && (src[j] === '0' || src[j] === '1' || src[j] === '_')) j += 1;
      } else if (src[j] === '0' && (src[j + 1] === 'o' || src[j + 1] === 'O')) {
        j += 2;
        while (j < len && ((src[j] >= '0' && src[j] <= '7') || src[j] === '_')) j += 1;
      } else {
        while (j < len && (isDigit(src.charCodeAt(j)) || src[j] === '_')) j += 1;
        if (src[j] === '.' && src[j + 1] !== '.') {
          j += 1;
          while (j < len && (isDigit(src.charCodeAt(j)) || src[j] === '_')) j += 1;
        }
        if (src[j] === 'e' || src[j] === 'E') {
          let k = j + 1;
          if (src[k] === '+' || src[k] === '-') k += 1;
          if (k < len && isDigit(src.charCodeAt(k))) {
            j = k;
            while (j < len && (isDigit(src.charCodeAt(j)) || src[j] === '_')) j += 1;
          }
        }
      }
      if (src[j] === 'n') j += 1;
      tokens.push({ type: 'num', value: src.slice(i, j), line: tokLine, nlBefore: tokNl });
      i = j;
      continue;
    }

    // Identifiers / private identifiers (#foo)
    if (isIdentStart(code) || (ch === '#' && i + 1 < len && isIdentStart(src.charCodeAt(i + 1)))) {
      let j = i + 1;
      while (j < len && isIdentPart(src.charCodeAt(j))) j += 1;
      tokens.push({ type: 'ident', value: src.slice(i, j), line: tokLine, nlBefore: tokNl });
      i = j;
      continue;
    }

    // Punctuators
    let matched = null;
    for (let p = 0; p < MULTI_CHAR_PUNCT.length; p += 1) {
      const cand = MULTI_CHAR_PUNCT[p];
      if (src.startsWith(cand, i)) {
        // Don't consume `?.` as optional chaining if followed by a digit (ternary `x?.5:1`)
        if (cand === '?.' && i + 2 < len && isDigit(src.charCodeAt(i + 2))) continue;
        matched = cand;
        break;
      }
    }
    const val = matched || ch;
    if (val === '{') braceDepth += 1;
    else if (val === '}' && braceDepth > 0) braceDepth -= 1;
    tokens.push({ type: 'punct', value: val, line: tokLine, nlBefore: tokNl });
    i += val.length;
  }

  return tokens;
}
