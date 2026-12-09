const CSS_NESTED_ATRULE_RE = /^@(?:media|supports|container|layer|document|scope|starting-style)\b/i;

export function minifyCss(source) {
  const len = source.length;
  const out = [];
  const braceStack = [];
  let i = 0;
  let parenDepth = 0;
  let pendingSpace = false;
  let lastChar = '';
  let rulePrelude = '';

  function emit(str) {
    if (!str) return;
    out.push(str);
    lastChar = str[str.length - 1];
  }

  while (i < len) {
    const ch = source[i];
    const inDecl = braceStack.length > 0 && braceStack[braceStack.length - 1] === 'decl';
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
      if (
        pendingSpace &&
        out.length > 0 &&
        lastChar !== '{' &&
        lastChar !== '}' &&
        lastChar !== ';' &&
        lastChar !== ',' &&
        !(lastChar === ':' && inDecl)
      ) {
        emit(' ');
      }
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
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      pendingSpace = true;
      i += 1;
      continue;
    }

    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;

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
        braceStack.push(CSS_NESTED_ATRULE_RE.test(rulePrelude) ? 'atrule' : 'decl');
        rulePrelude = '';
      } else if (ch === '}') {
        if (braceStack.length > 0) braceStack.pop();
        rulePrelude = '';
      } else if (ch === ';') {
        rulePrelude = '';
      }
      emit(ch);
      i += 1;
      continue;
    }

    if (pendingSpace) {
      if (
        out.length > 0 &&
        lastChar !== '{' &&
        lastChar !== '}' &&
        lastChar !== ';' &&
        lastChar !== ',' &&
        !(lastChar === ':' && inDecl) &&
        !(inSelector && parenDepth === 0 && (lastChar === '>' || lastChar === '+' || lastChar === '~'))
      ) {
        emit(' ');
      }
      pendingSpace = false;
    }

    if (rulePrelude.length < 32) {
      rulePrelude += ch;
    }
    emit(ch);
    i += 1;
  }

  return `${out.join('')}\n`.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3(?=[;,}\s!])/g, '#$1$2$3').replace(/([:\s,(])0+(\.\d+)/g, '$1$2');
}

export function minifyHtml(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/<([a-zA-Z0-9-]+)\s+([^>]*?)>/g, (_, tag, attrs) => `<${tag} ${attrs.replace(/\s+/g, ' ').trim()}>`)
    .trim() + '\n';
}
