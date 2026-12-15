const MULTI_PUNCT_3 = new Set(['>>>', '===', '!==', '**=', '<<=', '>>=', '&&=', '||=', '??=', '...']);
const MULTI_PUNCT_2 = new Set([
  '==', '!=', '<=', '>=', '&&', '||', '??', '++', '--', '=>', '**', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '?.',
]);

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'do', 'else', 'yield', 'await', 'of',
]);

const REGEX_PREV_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '<<=', '>>=', '>>>=', '**=', '&&=', '||=', '??=',
  '!', '~', '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??',
  '==', '!=', '===', '!==', '<', '<=', '>', '>=', '<<', '>>', '>>>', '=>', '...',
]);

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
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
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function canStartRegex(tokens) {
  if (tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1];
  if (prev.type === 'ident') {
    const prev2 = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
    if (prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.')) {
      return false;
    }
    return REGEX_PREV_KEYWORDS.has(prev.value);
  }
  if (prev.type === 'punct') {
    if (prev.value === ')') {
      // Check if this ')' closes an if/while/for/with condition
      let depth = 0;
      for (let i = tokens.length - 1; i >= 0; i--) {
        const v = tokens[i].value;
        if (tokens[i].type === 'punct') {
          if (v === ')') depth++;
          else if (v === '(') {
            depth--;
            if (depth === 0) {
              const before = i > 0 ? tokens[i - 1] : null;
              if (before && before.type === 'ident' && (before.value === 'if' || before.value === 'while' || before.value === 'for' || before.value === 'with')) {
                return true;
              }
              return false;
            }
          }
        }
      }
      return false;
    }
    if (prev.value === '}') {
      return true;
    }
    return REGEX_PREV_PUNCTS.has(prev.value);
  }
  return false;
}

export function tokenizeJs(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let nlBefore = false;
  const tplBraceStack = [];

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\uFEFF') {
      i++;
      continue;
    }
    if (ch === '\n') {
      line++;
      nlBefore = true;
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') {
          line++;
          nlBefore = true;
        }
        i++;
      }
      i += 2;
      continue;
    }

    // Hashbang at start of file
    if (i === 0 && ch === '#' && source[1] === '!') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    const startLine = line;

    // Template literal continuation after closing `}` of `${...}`
    if (ch === '}' && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === 0) {
      tplBraceStack.pop();
      const start = i;
      i++;
      let hasExpr = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (source[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (c === '`') {
          i++;
          break;
        }
        if (c === '$' && source[i + 1] === '{') {
          i += 2;
          hasExpr = true;
          tplBraceStack.push(0);
          break;
        }
        if (c === '\n') line++;
        i++;
      }
      tokens.push({
        type: hasExpr ? 'tpl_mid' : 'tpl_tail',
        value: source.slice(start, i),
        line: startLine,
        nlBefore,
      });
      nlBefore = false;
      continue;
    }

    // Template literal start
    if (ch === '`') {
      const start = i;
      i++;
      let hasExpr = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (source[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (c === '`') {
          i++;
          break;
        }
        if (c === '$' && source[i + 1] === '{') {
          i += 2;
          hasExpr = true;
          tplBraceStack.push(0);
          break;
        }
        if (c === '\n') line++;
        i++;
      }
      tokens.push({
        type: hasExpr ? 'tpl_head' : 'tpl',
        value: source.slice(start, i),
        line: startLine,
        nlBefore,
      });
      nlBefore = false;
      continue;
    }

    // String literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (source[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (c === '\n') line++;
        i++;
      }
      tokens.push({ type: 'str', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex(tokens)) {
      const start = i;
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          i++;
          break;
        } else if (c === '\n') {
          break;
        }
        i++;
      }
      while (i < len && isIdentPart(source[i])) i++;
      tokens.push({ type: 'regex', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Number literal (including leading dot `.5`)
    if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(source[i + 1]))) {
      const start = i;
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X' || source[i + 1] === 'b' || source[i + 1] === 'B' || source[i + 1] === 'o' || source[i + 1] === 'O')) {
        i += 2;
        while (i < len && (isIdentPart(source[i]) || source[i] === '_')) i++;
      } else {
        while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
        if (source[i] === '.' && source[i + 1] !== '.') {
          i++;
          while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
        }
        if (source[i] === 'e' || source[i] === 'E') {
          i++;
          if (source[i] === '+' || source[i] === '-') i++;
          while (i < len && (isDigit(source[i]) || source[i] === '_')) i++;
        }
        if (source[i] === 'n') i++;
      }
      tokens.push({ type: 'num', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Identifier or private field (#ident)
    if (isIdentStart(ch) || (ch === '#' && i + 1 < len && isIdentStart(source[i + 1]))) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source[i])) i++;
      tokens.push({ type: 'ident', value: source.slice(start, i), line: startLine, nlBefore });
      nlBefore = false;
      continue;
    }

    // Punctuators
    if (tplBraceStack.length > 0) {
      if (ch === '{') tplBraceStack[tplBraceStack.length - 1]++;
      else if (ch === '}') tplBraceStack[tplBraceStack.length - 1]--;
    }

    if (source.slice(i, i + 4) === '>>>=') {
      tokens.push({ type: 'punct', value: '>>>=', line: startLine, nlBefore });
      i += 4;
      nlBefore = false;
      continue;
    }
    const p3 = source.slice(i, i + 3);
    if (MULTI_PUNCT_3.has(p3)) {
      tokens.push({ type: 'punct', value: p3, line: startLine, nlBefore });
      i += 3;
      nlBefore = false;
      continue;
    }
    const p2 = source.slice(i, i + 2);
    // Avoid parsing `?.5` as optional chaining `?.` followed by `5`
    if (MULTI_PUNCT_2.has(p2) && !(p2 === '?.' && i + 2 < len && isDigit(source[i + 2]))) {
      tokens.push({ type: 'punct', value: p2, line: startLine, nlBefore });
      i += 2;
      nlBefore = false;
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line: startLine, nlBefore });
    i++;
    nlBefore = false;
  }

  return tokens;
}
