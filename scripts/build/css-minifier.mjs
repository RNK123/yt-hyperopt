const CSS_NESTED_ATRULE_RE = /^@(?:media|supports|container|layer|document|scope|starting-style)\b/i;
const CSS_KEYFRAMES_RE = /^@(?:-webkit-)?keyframes/i;
const CSS_MATH_FUNC_RE = /(?:^|[\s:,(-])(?:calc|min|max|clamp)$/i;
const CSS_ZERO_LEN_RE = /^0+(?:px|em|rem|pt|pc|in|cm|mm|ex|ch|vw|vh|vmin|vmax)(?=[\s;,})!]|$)/i;

export function minifyCss(source) {
  const len = source.length;
  const out = [];
  const stringIdx = new Set(); // out[] indices holding verbatim string / url() literals
  const braceStack = [];
  let i = 0;
  let parenDepth = 0;
  let mathParenDepth = 0;
  let pendingSpace = false;
  let lastChar = '';
  let rulePrelude = '';
  let declProp = '';
  let inDeclVal = false;

  function emit(str) {
    if (!str) return;
    out.push(str);
    lastChar = str[str.length - 1];
  }

  const needsSpace = (inDecl, skipComb) =>
    out.length > 0 &&
    !'{};,'.includes(lastChar) &&
    !(lastChar === ':' && inDecl) &&
    !(skipComb && !inDecl && parenDepth === 0 && '>+~'.includes(lastChar));

  while (i < len) {
    const ch = source[i];
    const topBrace = braceStack.length > 0 ? braceStack[braceStack.length - 1] : '';
    const inDecl = topBrace === 'decl' || topBrace === 'kf-decl';
    const inSelector = !inDecl;

    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      if (pendingSpace && needsSpace(inDecl, false)) emit(' ');
      pendingSpace = false;
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      emit(source.slice(start, i));
      stringIdx.add(out.length - 1);
      continue;
    }

    // Unquoted url(...) is one opaque token: `;`, `/*`, `:` or `0.5` inside data: URLs must survive.
    if ((ch === 'u' || ch === 'U') && source.slice(i, i + 4).toLowerCase() === 'url(') {
      let j = i + 4;
      while (j < len && /\s/.test(source[j])) j += 1;
      if (source[j] !== '"' && source[j] !== "'") {
        const close = source.indexOf(')', j);
        if (close !== -1) {
          if (pendingSpace && needsSpace(inDecl, false)) emit(' ');
          pendingSpace = false;
          emit(source.slice(i, close + 1));
          stringIdx.add(out.length - 1);
          i = close + 1;
          continue;
        }
      }
    }

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      pendingSpace = true;
      i += 1;
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      if (inDeclVal) {
        if (mathParenDepth > 0) {
          mathParenDepth += 1;
        } else {
          const tail = out.slice(-6).join('');
          if (CSS_MATH_FUNC_RE.test(tail)) mathParenDepth = 1;
        }
      }
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      if (mathParenDepth > 0) mathParenDepth -= 1;
    }

    if (
      ch === '{' ||
      ch === '}' ||
      ch === ';' ||
      ch === ',' ||
      (ch === '!' && inDecl) ||
      (ch === ':' && inDecl) ||
      (inSelector && parenDepth === 0 && (ch === '>' || ch === '+' || ch === '~'))
    ) {
      pendingSpace = false;
      if (ch === '}' && out.length > 0 && lastChar === ';') {
        out.pop();
        lastChar = out.length > 0 ? out[out.length - 1].slice(-1) : '';
      }
      if (ch === '{') {
        const nextKind = CSS_NESTED_ATRULE_RE.test(rulePrelude)
          ? 'atrule'
          : CSS_KEYFRAMES_RE.test(rulePrelude)
            ? 'keyframes'
            : topBrace === 'keyframes'
              ? 'kf-decl'
              : 'decl';
        braceStack.push(nextKind);
        rulePrelude = '';
        declProp = '';
        inDeclVal = false;
        mathParenDepth = 0;
      } else if (ch === '}') {
        if (braceStack.length > 0) braceStack.pop();
        rulePrelude = '';
        declProp = '';
        inDeclVal = false;
        mathParenDepth = 0;
      } else if (ch === ';') {
        rulePrelude = '';
        declProp = '';
        inDeclVal = false;
        mathParenDepth = 0;
      } else if (ch === ':' && inDecl && !inDeclVal) {
        inDeclVal = true;
      }
      emit(ch);
      i += 1;
      continue;
    }

    if (pendingSpace) {
      if (needsSpace(inDecl, true)) {
        emit(' ');
        // Keep at-rule preludes word-separated (`@media screen`) so CSS_NESTED_ATRULE_RE's \b matches.
        if (!inDecl && rulePrelude && rulePrelude.length < 32) rulePrelude += ' ';
      }
      pendingSpace = false;
    }

    if (
      ch === '0' &&
      inDeclVal &&
      topBrace === 'decl' &&
      mathParenDepth === 0 &&
      !declProp.startsWith('--') &&
      // `flex: 1 0px`: a unitless 0 would be parsed as flex-shrink instead of flex-basis.
      declProp.toLowerCase() !== 'flex' &&
      (lastChar === ':' || lastChar === ' ' || lastChar === ',' || lastChar === '(')
    ) {
      const m = CSS_ZERO_LEN_RE.exec(source.slice(i, i + 12));
      if (m) {
        emit('0');
        i += m[0].length;
        continue;
      }
    }

    if (inDecl && !inDeclVal && declProp.length < 32) {
      declProp += ch;
    } else if (rulePrelude.length < 32) {
      rulePrelude += ch;
    }
    emit(ch);
    i += 1;
  }

  // Shorten #aabbcc and 0.5 only outside string/url literals (content: "#112233" must stay verbatim).
  const parts = [];
  let run = '';
  const flushRun = () => {
    if (!run) return;
    parts.push(run.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3(?=[;,}\s!])/g, '#$1$2$3').replace(/([:\s,(])0+(\.\d+)/g, '$1$2'));
    run = '';
  };
  for (let k = 0; k < out.length; k++) {
    if (stringIdx.has(k)) {
      flushRun();
      parts.push(out[k]);
    } else {
      run += out[k];
    }
  }
  run += '\n';
  flushRun();
  return parts.join('');
}

export function minifyHtml(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/<([a-zA-Z0-9-]+)\s+([^>]*?)>/g, (_, tag, attrs) => `<${tag} ${attrs.replace(/\s+/g, ' ').trim()}>`)
    .trim() + '\n';
}
