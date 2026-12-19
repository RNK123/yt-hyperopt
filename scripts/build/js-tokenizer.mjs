/**
 * Zero-dependency JS tokenizer for yt-hyperopt lint & minifier.
 * Emits tokens: { type: 'ident'|'num'|'str'|'tpl'|'regex'|'punct', value, line, nlBefore }.
 * Template interpolations `${ ... }` emit normal tokens between `tpl` chunks so
 * identifiers inside templates are visible to both the linter and scope mangler.
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'of', 'new', 'else', 'do', 'export', 'default',
]);

const REGEX_BLOCKING_PUNCT = new Set([')', ']', '}', '++', '--']);
const COND_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch']);

const FOUR_CHAR_PUNCT = new Set(['>>>=']);
const THREE_CHAR_PUNCT = new Set([
  '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
]);
const TWO_CHAR_PUNCT = new Set([
  '==', '!=', '<=', '>=', '=>', '++', '--', '<<', '>>', '**',
  '&&', '||', '??', '?.', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
]);

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 || // _
    c === 36 || // $
    c > 127
  );
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36 ||
    c > 127
  );
}

function isDigit(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isHexDigit(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isLineBreak(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\u00a0' || ch === '\ufeff';
}

export function tokenizeJs(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let nlBefore = false;

  // Stack for tracking whether a `)` closed an `if`/`while`/`for`/`with` header
  const parenKindStack = [];
  // Stack for tracking brace nesting inside template `${ ... }` expressions
  const tplBraceStack = [];
  // Track whether the previous `}` closed a block statement (for regex disambiguation)
  const braceKindStack = [];

  const canStartRegex = () => {
    const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
    if (!prev) return true;
    if (prev.type === 'punct') {
      if (prev.value === ')') {
        return prev._condClose === true;
      }
      if (prev.value === '}') {
        return prev._stmtClose === true;
      }
      return !REGEX_BLOCKING_PUNCT.has(prev.value);
    }
    if (prev.type === 'ident') {
      const prevPrev = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      if (prevPrev?.type === 'punct' && (prevPrev.value === '.' || prevPrev.value === '?.')) {
        return false;
      }
      // After `return` with a line break (ASI), a following `/` starts a new statement regex literal.
      if (prev.value === 'return' && nlBefore) {
        return true;
      }
      return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    }
    if (prev.type === 'tpl') {
      return prev.value.endsWith('${');
    }
    return false;
  };

  const scanTemplateChunk = (startIdx, isHead) => {
    const startLine = line;
    let j = startIdx + 1; // skip opening ` or }
    while (j < len) {
      const ch = source[j];
      if (ch === '\\') {
        j += 1;
        if (j < len) {
          if (source[j] === '\r' && source[j + 1] === '\n') j += 1;
          if (isLineBreak(source[j])) line += 1;
          j += 1;
        }
        continue;
      }
      if (ch === '`') {
        j += 1;
        tokens.push({
          type: 'tpl',
          value: source.slice(startIdx, j),
          line: startLine,
          nlBefore: isHead ? nlBefore : false,
        });
        nlBefore = false;
        return j;
      }
      if (ch === '$' && source[j + 1] === '{') {
        j += 2;
        tokens.push({
          type: 'tpl',
          value: source.slice(startIdx, j),
          line: startLine,
          nlBefore: isHead ? nlBefore : false,
        });
        nlBefore = false;
        tplBraceStack.push(0);
        return j;
      }
      if (ch === '\r') {
        line += 1;
        if (source[j + 1] === '\n') j += 1;
      } else if (isLineBreak(ch)) {
        line += 1;
      }
      j += 1;
    }
    tokens.push({
      type: 'tpl',
      value: source.slice(startIdx, j),
      line: startLine,
      nlBefore: isHead ? nlBefore : false,
    });
    nlBefore = false;
    return j;
  };

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (isSpace(ch)) {
      i += 1;
      continue;
    }
    if (isLineBreak(ch)) {
      nlBefore = true;
      line += 1;
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      i += 1;
      continue;
    }

    // Hashbang at start of file
    if (i === 0 && ch === '#' && source[1] === '!') {
      while (i < len && !isLineBreak(source[i])) i += 1;
      continue;
    }

    // Comments
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && !isLineBreak(source[i])) i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\r') {
          nlBefore = true;
          line += 1;
          if (source[i + 1] === '\n') i += 1;
        } else if (isLineBreak(source[i])) {
          nlBefore = true;
          line += 1;
        }
        i += 1;
      }
      i = Math.min(len, i + 2);
      continue;
    }

    // Strings
    if (ch === '\'' || ch === '"') {
      const start = i;
      const startLine = line;
      const quote = ch;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          i += 1;
          if (i < len) {
            if (source[i] === '\r' && source[i + 1] === '\n') i += 1;
            if (isLineBreak(source[i])) line += 1;
            i += 1;
          }
          continue;
        }
        if (isLineBreak(source[i])) {
          line += 1;
          if (source[i] === '\r' && source[i + 1] === '\n') i += 1;
        }
        i += 1;
      }
      if (i < len) i += 1;
      tokens.push({ type: 'str', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Template literal head
    if (ch === '`') {
      i = scanTemplateChunk(i, true);
      continue;
    }

    // Closing brace of template interpolation `${ ... }`
    if (ch === '}' && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === 0) {
      tplBraceStack.pop();
      i = scanTemplateChunk(i, false);
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      const start = i;
      const startLine = line;
      i += 1;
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
          i += 1;
          break;
        } else if (isLineBreak(c)) {
          break;
        }
        i += 1;
      }
      while (i < len && isIdentPart(source[i])) i += 1;
      tokens.push({ type: 'regex', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Numbers (hex, bin, oct, decimal, leading-dot `.5`, BigInt)
    if (isDigit(ch) || (ch === '.' && isDigit(source[i + 1]))) {
      const start = i;
      const startLine = line;
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < len && (isHexDigit(source[i]) || source[i] === '_')) i += 1;
        if (source[i] === 'n') i += 1;
      } else if (ch === '0' && (source[i + 1] === 'b' || source[i + 1] === 'B')) {
        i += 2;
        while (i < len && (source[i] === '0' || source[i] === '1' || source[i] === '_')) i += 1;
        if (source[i] === 'n') i += 1;
      } else if (ch === '0' && (source[i + 1] === 'o' || source[i + 1] === 'O')) {
        i += 2;
        while (i < len && ((source[i] >= '0' && source[i] <= '7') || source[i] === '_')) i += 1;
        if (source[i] === 'n') i += 1;
      } else {
        let hasDot = false;
        if (ch === '.') {
          hasDot = true;
          i += 1;
        }
        while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
        if (!hasDot && source[i] === '.' && isDigit(source[i + 1])) {
          hasDot = true;
          i += 1;
          while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
        }
        if ((source[i] === 'e' || source[i] === 'E') && (isDigit(source[i + 1]) || ((source[i + 1] === '+' || source[i + 1] === '-') && isDigit(source[i + 2])))) {
          i += 1;
          if (source[i] === '+' || source[i] === '-') i += 1;
          while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
        } else if (!hasDot && source[i] === 'n') {
          i += 1;
        }
      }
      tokens.push({ type: 'num', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Identifiers & private fields (#ident)
    if (isIdentStart(ch) || (ch === '#' && i + 1 < len && isIdentStart(source[i + 1]))) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      tokens.push({ type: 'ident', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Punctuators
    const startLine = line;
    let val = ch;
    const four = source.slice(i, i + 4);
    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    if (FOUR_CHAR_PUNCT.has(four)) {
      val = four;
    } else if (THREE_CHAR_PUNCT.has(three)) {
      val = three;
    } else if (TWO_CHAR_PUNCT.has(two) && !(two === '?.' && isDigit(source[i + 2]))) {
      val = two;
    }
    i += val.length;

    const tok = { type: 'punct', value: val, line: startLine, nlBefore };

    // Track parens & braces for regex disambiguation
    if (val === '(') {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const prevPrev = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      const isCond =
        (prev?.type === 'ident' && COND_KEYWORDS.has(prev.value) && !(prevPrev?.type === 'punct' && (prevPrev.value === '.' || prevPrev.value === '?.'))) ||
        (prev?.type === 'ident' && prev.value === 'await' && prevPrev?.type === 'ident' && prevPrev.value === 'for');
      parenKindStack.push(isCond);
    } else if (val === ')') {
      if (parenKindStack.pop()) tok._condClose = true;
    } else if (val === '{') {
      if (tplBraceStack.length > 0) tplBraceStack[tplBraceStack.length - 1] += 1;
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const isStmt =
        !prev ||
        (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}' || prev.value === ':' || (prev.value === ')' && prev._condClose))) ||
        (prev.type === 'ident' && (prev.value === 'else' || prev.value === 'do' || prev.value === 'try' || prev.value === 'finally'));
      braceKindStack.push(isStmt);
    } else if (val === '}') {
      if (tplBraceStack.length > 0) tplBraceStack[tplBraceStack.length - 1] -= 1;
      if (braceKindStack.pop()) tok._stmtClose = true;
    }

    tokens.push(tok);
    nlBefore = false;
  }

  return tokens;
}
