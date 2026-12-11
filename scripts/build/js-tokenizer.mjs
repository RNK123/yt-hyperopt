/**
 * Zero-dependency JS/ESM tokenizer used by scripts/lint.mjs and scripts/build/js-minifier.mjs.
 * Emits tokens: { type, value, line, nlBefore }
 * Types: 'ident' | 'num' | 'str' | 'regex' | 'tpl' | 'tpl_head' | 'tpl_mid' | 'tpl_tail' | 'punct'
 */

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'of',
  'else',
  'do',
  'export',
  'default',
]);

const CONDITION_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const THREE_CHAR_PUNCTS = new Set([
  '===',
  '!==',
  '>>>',
  '<<=',
  '>>=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '...',
]);

const TWO_CHAR_PUNCTS = new Set([
  '==',
  '!=',
  '<=',
  '>=',
  '++',
  '--',
  '<<',
  '>>',
  '&&',
  '||',
  '??',
  '**',
  '=>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
]);

function isLineTerm(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff';
}

function isDigit(code) {
  return code >= 48 && code <= 57;
}

function isHex(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 36 || // $
    code >= 128
  );
}

function isIdentPart(code) {
  return isIdentStart(code) || isDigit(code);
}

function isExprPrevForBrace(tokens) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return false;
  if (prev.type === 'punct') {
    if (
      prev.value === '=' ||
      prev.value === '(' ||
      prev.value === '[' ||
      prev.value === ',' ||
      prev.value === ':' ||
      prev.value === '?' ||
      prev.value === '&&' ||
      prev.value === '||' ||
      prev.value === '??' ||
      prev.value === '!' ||
      prev.value === '~' ||
      prev.value === '+' ||
      prev.value === '-' ||
      prev.value === '*' ||
      prev.value === '/' ||
      prev.value === '%' ||
      prev.value === '**' ||
      prev.value === '&' ||
      prev.value === '|' ||
      prev.value === '^' ||
      prev.value === '==' ||
      prev.value === '!=' ||
      prev.value === '===' ||
      prev.value === '!==' ||
      prev.value === '<' ||
      prev.value === '>' ||
      prev.value === '<=' ||
      prev.value === '>=' ||
      prev.value === '<<' ||
      prev.value === '>>' ||
      prev.value === '>>>' ||
      prev.value === '+=' ||
      prev.value === '-=' ||
      prev.value === '*=' ||
      prev.value === '/=' ||
      prev.value === '%=' ||
      prev.value === '**=' ||
      prev.value === '&&=' ||
      prev.value === '||=' ||
      prev.value === '??=' ||
      prev.value === '...'
    ) {
      return true;
    }
    return false;
  }
  if (prev.type === 'ident') {
    const prev2 = tokens[tokens.length - 2];
    if (prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.')) {
      return false;
    }
    return (
      prev.value === 'return' ||
      prev.value === 'throw' ||
      prev.value === 'yield' ||
      prev.value === 'await' ||
      prev.value === 'typeof' ||
      prev.value === 'void' ||
      prev.value === 'delete' ||
      prev.value === 'in' ||
      prev.value === 'of' ||
      prev.value === 'instanceof' ||
      prev.value === 'default'
    );
  }
  return prev.type === 'tpl_head' || prev.type === 'tpl_mid';
}

function canStartRegex(tokens, lastClosedParenKind, lastClosedBraceKind) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.type === 'tpl_head' || prev.type === 'tpl_mid') return true;
  if (prev.type === 'num' || prev.type === 'str' || prev.type === 'regex' || prev.type === 'tpl' || prev.type === 'tpl_tail') {
    return false;
  }
  if (prev.type === 'ident') {
    const prev2 = tokens[tokens.length - 2];
    if (prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.')) {
      return false;
    }
    return REGEX_PREV_KEYWORDS.has(prev.value);
  }
  // punct
  const v = prev.value;
  if (v === ']') return false;
  if (v === ')') return lastClosedParenKind === 'cond';
  if (v === '}') return lastClosedBraceKind !== 'expr';
  if (v === '++' || v === '--') return false;
  return true;
}

export function tokenizeJs(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let nlBefore = false;

  // Stacks to track parens, braces, and template literal nesting
  const parenStack = []; // 'cond' | 'other'
  const braceStack = []; // 'tpl' | 'expr' | 'block'
  let lastClosedParenKind = null;
  let lastClosedBraceKind = null;

  // Optional hashbang at file start
  if (source.startsWith('#!')) {
    while (i < len && !isLineTerm(source[i])) i++;
  }

  function scanTemplateContinuation(startLine, startNlBefore) {
    // Current char at i is '}' closing a ${ ... } interpolation
    const start = i;
    i++; // consume '}'
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 < len) {
          if (source[i + 1] === '\r' && source[i + 2] === '\n') {
            line++;
            i += 3;
            continue;
          }
          if (isLineTerm(source[i + 1])) line++;
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (ch === '`') {
        i++;
        tokens.push({ type: 'tpl_tail', value: source.slice(start, i), line: startLine, nlBefore: startNlBefore });
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        tokens.push({ type: 'tpl_mid', value: source.slice(start, i), line: startLine, nlBefore: startNlBefore });
        braceStack.push('tpl');
        return;
      }
      if (ch === '\r') {
        line++;
        if (source[i + 1] === '\n') i++;
      } else if (isLineTerm(ch)) {
        line++;
      }
      i++;
    }
    tokens.push({ type: 'tpl_tail', value: source.slice(start, i), line: startLine, nlBefore: startNlBefore });
  }

  while (i < len) {
    const ch = source[i];

    // Whitespace & line terminators
    if (isWs(ch)) {
      i++;
      continue;
    }
    if (isLineTerm(ch)) {
      nlBefore = true;
      line++;
      if (ch === '\r' && source[i + 1] === '\n') i++;
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && !isLineTerm(source[i])) i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\r') {
          nlBefore = true;
          line++;
          if (source[i + 1] === '\n') i++;
        } else if (isLineTerm(source[i])) {
          nlBefore = true;
          line++;
        }
        i++;
      }
      if (i < len) i += 2;
      continue;
    }

    const tokLine = line;
    const tokNl = nlBefore;
    nlBefore = false;

    // Template continuation when '}' closes an active template interpolation
    if (ch === '}' && braceStack.length > 0 && braceStack[braceStack.length - 1] === 'tpl') {
      braceStack.pop();
      scanTemplateContinuation(tokLine, tokNl);
      continue;
    }

    // String literals
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (i + 1 < len) {
            if (source[i + 1] === '\r' && source[i + 2] === '\n') {
              line++;
              i += 3;
              continue;
            }
            if (isLineTerm(source[i + 1])) line++;
            i += 2;
            continue;
          }
          i++;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (c === '\r') {
          line++;
          if (source[i + 1] === '\n') i++;
        } else if (isLineTerm(c)) {
          line++;
        }
        i++;
      }
      tokens.push({ type: 'str', value: source.slice(start, i), line: tokLine, nlBefore: tokNl });
      continue;
    }

    // Template literals
    if (ch === '`') {
      const start = i;
      i++;
      let hasExpr = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (i + 1 < len) {
            if (source[i + 1] === '\r' && source[i + 2] === '\n') {
              line++;
              i += 3;
              continue;
            }
            if (isLineTerm(source[i + 1])) line++;
            i += 2;
            continue;
          }
          i++;
          continue;
        }
        if (c === '`') {
          i++;
          break;
        }
        if (c === '$' && source[i + 1] === '{') {
          i += 2;
          hasExpr = true;
          break;
        }
        if (c === '\r') {
          line++;
          if (source[i + 1] === '\n') i++;
        } else if (isLineTerm(c)) {
          line++;
        }
        i++;
      }
      if (hasExpr) {
        tokens.push({ type: 'tpl_head', value: source.slice(start, i), line: tokLine, nlBefore: tokNl });
        braceStack.push('tpl');
      } else {
        tokens.push({ type: 'tpl', value: source.slice(start, i), line: tokLine, nlBefore: tokNl });
      }
      continue;
    }

    // Regex literal vs division
    if (ch === '/' && canStartRegex(tokens, lastClosedParenKind, lastClosedBraceKind)) {
      const start = i;
      i++; // consume opening '/'
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') {
          inClass = true;
          i++;
          continue;
        }
        if (c === ']') {
          inClass = false;
          i++;
          continue;
        }
        if (c === '/' && !inClass) {
          i++;
          break;
        }
        if (isLineTerm(c)) break;
        i++;
      }
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      tokens.push({ type: 'regex', value: source.slice(start, i), line: tokLine, nlBefore: tokNl });
      continue;
    }

    const code = ch.charCodeAt(0);

    // Numbers (including leading dot .5)
    if (isDigit(code) || (ch === '.' && i + 1 < len && isDigit(source.charCodeAt(i + 1)))) {
      const start = i;
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < len && (isHex(source.charCodeAt(i)) || source[i] === '_')) i++;
        if (source[i] === 'n') i++;
      } else if (ch === '0' && (source[i + 1] === 'b' || source[i + 1] === 'B')) {
        i += 2;
        while (i < len && (source[i] === '0' || source[i] === '1' || source[i] === '_')) i++;
        if (source[i] === 'n') i++;
      } else if (ch === '0' && (source[i + 1] === 'o' || source[i + 1] === 'O')) {
        i += 2;
        while (i < len && ((source.charCodeAt(i) >= 48 && source.charCodeAt(i) <= 55) || source[i] === '_')) i++;
        if (source[i] === 'n') i++;
      } else {
        let hasDot = false;
        if (ch === '.') {
          hasDot = true;
          i++;
          while (i < len && (isDigit(source.charCodeAt(i)) || source[i] === '_')) i++;
        } else {
          while (i < len && (isDigit(source.charCodeAt(i)) || source[i] === '_')) i++;
          if (source[i] === '.' && source[i + 1] !== '.') {
            hasDot = true;
            i++;
            while (i < len && (isDigit(source.charCodeAt(i)) || source[i] === '_')) i++;
          }
        }
        if (source[i] === 'e' || source[i] === 'E') {
          const expStart = i;
          i++;
          if (source[i] === '+' || source[i] === '-') i++;
          if (i < len && isDigit(source.charCodeAt(i))) {
            while (i < len && (isDigit(source.charCodeAt(i)) || source[i] === '_')) i++;
          } else {
            i = expStart;
          }
        } else if (!hasDot && source[i] === 'n') {
          i++;
        }
      }
      tokens.push({ type: 'num', value: source.slice(start, i), line: tokLine, nlBefore: tokNl });
      continue;
    }

    // Identifiers (including #privateField and \uXXXX escapes)
    if (
      isIdentStart(code) ||
      (ch === '#' && i + 1 < len && isIdentStart(source.charCodeAt(i + 1))) ||
      (ch === '\\' && source[i + 1] === 'u')
    ) {
      const start = i;
      if (ch === '#') i++;
      while (i < len) {
        if (source[i] === '\\' && source[i + 1] === 'u') {
          i += 2;
          if (source[i] === '{') {
            while (i < len && source[i] !== '}') i++;
            if (source[i] === '}') i++;
          } else {
            i += 4;
          }
          continue;
        }
        if (isIdentPart(source.charCodeAt(i))) {
          i++;
          continue;
        }
        break;
      }
      tokens.push({ type: 'ident', value: source.slice(start, i), line: tokLine, nlBefore: tokNl });
      continue;
    }

    // Punctuators (longest match first)
    let val = ch;
    if (source.startsWith('>>>=', i)) {
      val = '>>>=';
    } else if (i + 3 <= len && THREE_CHAR_PUNCTS.has(source.slice(i, i + 3))) {
      val = source.slice(i, i + 3);
    } else if (ch === '?' && source[i + 1] === '.' && !(i + 2 < len && isDigit(source.charCodeAt(i + 2)))) {
      val = '?.';
    } else if (i + 2 <= len && TWO_CHAR_PUNCTS.has(source.slice(i, i + 2))) {
      val = source.slice(i, i + 2);
    }
    i += val.length;

    if (val === '(') {
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens[tokens.length - 2];
      const isCond =
        prev &&
        prev.type === 'ident' &&
        CONDITION_KEYWORDS.has(prev.value) &&
        !(prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.'));
      // Also handle `for await (`
      const isForAwait =
        !isCond &&
        prev &&
        prev.type === 'ident' &&
        prev.value === 'await' &&
        prev2 &&
        prev2.type === 'ident' &&
        prev2.value === 'for';
      parenStack.push(isCond || isForAwait ? 'cond' : 'other');
    } else if (val === ')') {
      lastClosedParenKind = parenStack.pop() || 'other';
    } else if (val === '{') {
      braceStack.push(isExprPrevForBrace(tokens) ? 'expr' : 'block');
    } else if (val === '}') {
      lastClosedBraceKind = braceStack.pop() || 'block';
    }

    tokens.push({ type: 'punct', value: val, line: tokLine, nlBefore: tokNl });
  }

  return tokens;
}
