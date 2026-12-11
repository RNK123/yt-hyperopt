// Lightweight spec-aware JS tokenizer used by scripts/lint.mjs and scripts/build/js-minifier.mjs

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'of', 'new', 'else', 'do', 'export', 'default',
]);

const REGEX_PREV_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=',
  '==', '!=', '===', '!==', '<', '<=', '>', '>=',
  '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??',
  '!', '~', '=>', '...', '<<', '>>', '>>>',
]);

const CTRL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const THREE_CHAR_PUNCTS = new Set(['===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...']);
const TWO_CHAR_PUNCTS = new Set([
  '=>', '++', '--', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||', '??', '**',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '?.',
]);

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c > 127;
}

function isDigit(ch) {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isHexDigit(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function canPrecedeRegex(tokens, parenStack) {
  if (tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1];
  if (prev.type === 'punct') {
    if (prev.value === ')') {
      // `if (cond) /re/` or `while (cond) /re/` or `for (...) /re/`
      return prev._isCtrlParenClose === true;
    }
    if (prev.value === '}') {
      return prev._isExprBraceClose !== true;
    }
    return REGEX_PREV_PUNCTS.has(prev.value);
  }
  if (prev.type === 'ident') {
    const prev2 = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
    // Member property like `obj.in / 2` or `obj.of / 4` is an expression, NOT keyword!
    if (prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.')) {
      return false;
    }
    return REGEX_PREV_KEYWORDS.has(prev.value);
  }
  if (prev.type === 'tpl_head' || prev.type === 'tpl_mid') return true;
  return false;
}

export function tokenizeJs(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let nlBefore = false;
  // Track open parens and template expression brace depths
  const parenStack = [];
  const braceStack = []; // 'tpl' | 'expr' | 'stmt'

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '\uFEFF') {
      i++;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      i++;
      line++;
      nlBefore = true;
      continue;
    }

    // Comments
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r' && source[i] !== '\u2028' && source[i] !== '\u2029') {
        i++;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n' || source[i] === '\r') {
          if (source[i] === '\r' && source[i + 1] === '\n') i++;
          line++;
          nlBefore = true;
        }
        i++;
      }
      i += 2;
      continue;
    }

    const tokLine = line;
    const tokNl = nlBefore;
    nlBefore = false;

    // Template literal continuation after `}`
    if (ch === '}' && braceStack.length > 0 && braceStack[braceStack.length - 1] === 'tpl') {
      braceStack.pop();
      const start = i;
      i++; // skip '}'
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (source[i + 1] === '\n' || source[i + 1] === '\r') {
            if (source[i + 1] === '\r' && source[i + 2] === '\n') i++;
            line++;
          }
          i += 2;
          continue;
        }
        if (c === '`') {
          i++;
          tokens.push({ type: 'tpl_tail', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
          closed = true;
          break;
        }
        if (c === '$' && source[i + 1] === '{') {
          i += 2;
          braceStack.push('tpl');
          tokens.push({ type: 'tpl_mid', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') {
          if (c === '\r' && source[i + 1] === '\n') i++;
          line++;
        }
        i++;
      }
      if (!closed) {
        tokens.push({ type: 'tpl_tail', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
      }
      continue;
    }

    // Template literal start
    if (ch === '`') {
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (source[i + 1] === '\n' || source[i + 1] === '\r') {
            if (source[i + 1] === '\r' && source[i + 2] === '\n') i++;
            line++;
          }
          i += 2;
          continue;
        }
        if (c === '`') {
          i++;
          tokens.push({ type: 'tpl', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
          closed = true;
          break;
        }
        if (c === '$' && source[i + 1] === '{') {
          i += 2;
          braceStack.push('tpl');
          tokens.push({ type: 'tpl_head', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') {
          if (c === '\r' && source[i + 1] === '\n') i++;
          line++;
        }
        i++;
      }
      if (!closed) {
        tokens.push({ type: 'tpl', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
      }
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (source[i + 1] === '\n' || source[i + 1] === '\r') {
            if (source[i + 1] === '\r' && source[i + 2] === '\n') i++;
            line++;
          }
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (c === '\n' || c === '\r') {
          if (c === '\r' && source[i + 1] === '\n') i++;
          line++;
        }
        i++;
      }
      tokens.push({ type: 'str', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
      continue;
    }

    // Regex literal vs division
    if (ch === '/' && canPrecedeRegex(tokens, parenStack)) {
      const start = i;
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') {
          inClass = true;
        } else if (c === ']') {
          inClass = false;
        } else if (c === '/' && !inClass) {
          i++;
          break;
        } else if (c === '\n' || c === '\r') {
          break;
        }
        i++;
      }
      while (i < len && isIdentPart(source[i])) i++;
      tokens.push({ type: 'regex', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
      continue;
    }

    // Number literal
    if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(source[i + 1]))) {
      const start = i;
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < len && (isHexDigit(source[i]) || source[i] === '_')) i++;
      } else if (ch === '0' && (source[i + 1] === 'b' || source[i + 1] === 'B')) {
        i += 2;
        while (i < len && (source[i] === '0' || source[i] === '1' || source[i] === '_')) i++;
      } else if (ch === '0' && (source[i + 1] === 'o' || source[i + 1] === 'O')) {
        i += 2;
        while (i < len && ((source[i] >= '0' && source[i] <= '7') || source[i] === '_')) i++;
      } else if (ch === '.') {
        i++;
        while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
        if (i < len && (source[i] === 'e' || source[i] === 'E')) {
          let j = i + 1;
          if (source[j] === '+' || source[j] === '-') j++;
          if (j < len && isDigit(source[j])) {
            i = j;
            while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
          }
        }
      } else {
        while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
        if (i < len && source[i] === '.' && source[i + 1] !== '.') {
          i++;
          while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
        }
        if (i < len && (source[i] === 'e' || source[i] === 'E')) {
          let j = i + 1;
          if (source[j] === '+' || source[j] === '-') j++;
          if (j < len && isDigit(source[j])) {
            i = j;
            while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
          }
        }
      }
      if (i < len && source[i] === 'n') i++;
      tokens.push({ type: 'num', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
      continue;
    }

    // Identifier / Keyword
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source[i])) i++;
      tokens.push({ type: 'ident', value: source.slice(start, i), nlBefore: tokNl, line: tokLine });
      continue;
    }

    // Punctuator
    let val = ch;
    const s4 = source.slice(i, i + 4);
    const s3 = source.slice(i, i + 3);
    const s2 = source.slice(i, i + 2);
    if (s4 === '>>>=') {
      val = s4;
      i += 4;
    } else if (THREE_CHAR_PUNCTS.has(s3)) {
      val = s3;
      i += 3;
    } else if (s2 === '?.' && !(i + 2 < len && isDigit(source[i + 2]))) {
      val = s2;
      i += 2;
    } else if (s2 !== '?.' && TWO_CHAR_PUNCTS.has(s2)) {
      val = s2;
      i += 2;
    } else {
      i += 1;
    }

    const tok = { type: 'punct', value: val, nlBefore: tokNl, line: tokLine };
    if (val === '(') {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const prev2 = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      const isCtrl =
        prev &&
        prev.type === 'ident' &&
        (CTRL_PAREN_KEYWORDS.has(prev.value) ||
          (prev.value === 'await' && prev2 && prev2.type === 'ident' && prev2.value === 'for'));
      parenStack.push(Boolean(isCtrl));
    } else if (val === ')') {
      if (parenStack.length > 0) {
        tok._isCtrlParenClose = parenStack.pop();
      }
    } else if (val === '{') {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const isExpr =
        prev &&
        ((prev.type === 'punct' && REGEX_PREV_PUNCTS.has(prev.value) && prev.value !== ';' && prev.value !== '{' && prev.value !== '}') ||
          (prev.type === 'ident' && (prev.value === 'return' || prev.value === 'throw' || prev.value === 'yield' || prev.value === 'await')));
      braceStack.push(isExpr ? 'expr' : 'stmt');
    } else if (val === '}') {
      if (braceStack.length > 0) {
        const kind = braceStack.pop();
        if (kind === 'expr') tok._isExprBraceClose = true;
      }
    }
    tokens.push(tok);
  }

  return tokens;
}
