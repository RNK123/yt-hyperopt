/**
 * Zero-dependency CSS & HTML minifiers for yt-hyperopt extension assets.
 * Preserves strings, url() literals, descendant pseudo-selectors inside @media/@supports,
 * custom properties, calc() units, @keyframes units, and flex-basis 0px.
 */

function splitTopLevelDecls(blockBody) {
  const decls = [];
  let start = 0;
  let parenDepth = 0;
  for (let i = 0; i < blockBody.length; i += 1) {
    const ch = blockBody[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === ';' && parenDepth === 0) {
      decls.push(blockBody.slice(start, i));
      start = i + 1;
    }
  }
  if (start < blockBody.length) decls.push(blockBody.slice(start));
  return decls;
}

function minifyValueUnits(prop, val, inKeyframes) {
  // Collapse whitespace around value tokens
  let out = val.replace(/\s+/g, ' ').trim();
  out = out.replace(/\s*!\s*important\b/gi, '!important');
  // Preserve spaces inside calc() around + and -, tighten commas and parens elsewhere
  const calcPlaceholders = [];
  out = out.replace(/\b(?:calc|min|max|clamp)\([^)]*\)/gi, (m) => {
    // Handle nested parens conservatively only if balanced; simple regex covers flat calc()
    const idx = calcPlaceholders.length;
    calcPlaceholders.push(m.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'));
    return `\u0001C${idx}\u0001`;
  });

  // Tighten commas and parentheses outside calc()
  out = out.replace(/\s*,\s*/g, ',').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');

  // Shorten 6-digit hex colors (#aabbcc -> #abc)
  out = out.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b/g, '#$1$2$3');

  // Remove leading 0 on fractional numbers (0.5em -> .5em)
  out = out.replace(/(^|[\s,(+-])0(\.\d+)/g, '$1$2');

  // Strip safe zero-length units unless inside custom property, @keyframes, or flex/flex-basis
  const lowerProp = prop.toLowerCase();
  const keepZeroUnit =
    inKeyframes ||
    lowerProp.startsWith('--') ||
    lowerProp === 'flex' ||
    lowerProp === 'flex-basis';
  if (!keepZeroUnit) {
    out = out.replace(/(^|[\s,(])0(?:px|em|rem|vh|vw|vmin|vmax|pt|pc|in|cm|mm|ch|ex)\b/gi, '$10');
  }

  out = out.replace(/\u0001C(\d+)\u0001/g, (_, idx) => calcPlaceholders[Number(idx)]);
  return out;
}

function minifyDeclarationBlock(body, inKeyframes) {
  const decls = splitTopLevelDecls(body);
  const out = [];
  for (let i = 0; i < decls.length; i += 1) {
    const raw = decls[i].trim();
    if (!raw) continue;
    const colon = raw.indexOf(':');
    if (colon <= 0) {
      out.push(raw.replace(/\s+/g, ' '));
      continue;
    }
    const prop = raw.slice(0, colon).trim();
    const val = minifyValueUnits(prop, raw.slice(colon + 1), inKeyframes);
    out.push(`${prop}:${val}`);
  }
  return out.join(';');
}

function minifySelectorOrPrelude(text) {
  let out = text.replace(/\s+/g, ' ').trim();
  // Remove spaces around combinators > + ~ and commas, NEVER before ':' (preserves descendant `div :hover`, `a :is(b)`)
  out = out
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*([>+~])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/:\s+/g, ':');
  // In @media / @supports feature expressions like `(prefers-reduced-motion: reduce)`, `: ` was tightened to `:` cleanly.
  return out;
}

function minifyCssNode(src, inKeyframes = false) {
  let out = '';
  let i = 0;
  const len = src.length;
  let chunkStart = 0;

  while (i < len) {
    const ch = src[i];
    if (ch === '{') {
      const prelude = minifySelectorOrPrelude(src.slice(chunkStart, i));
      // Find matching '}'
      let depth = 1;
      let j = i + 1;
      while (j < len && depth > 0) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        j += 1;
      }
      const inner = src.slice(i + 1, j - 1);
      const isAtRule = prelude.startsWith('@');
      const isNestedRule = isAtRule && !/^@(?:font-face|page|property|counter-style|font-palette-values)\b/i.test(prelude);
      const isKeyframesRule = /^@(?:-webkit-|-moz-)?keyframes\b/i.test(prelude);
      const innerMin = isNestedRule
        ? minifyCssNode(inner, inKeyframes || isKeyframesRule)
        : minifyDeclarationBlock(inner, inKeyframes);
      out += `${prelude}{${innerMin}}`;
      i = j;
      chunkStart = j;
      continue;
    }
    if (ch === ';') {
      const stmt = minifySelectorOrPrelude(src.slice(chunkStart, i));
      if (stmt) out += `${stmt};`;
      i += 1;
      chunkStart = i;
      continue;
    }
    i += 1;
  }

  const tail = src.slice(chunkStart).trim();
  if (tail) out += minifySelectorOrPrelude(tail);
  return out;
}

export function minifyCss(source) {
  if (typeof source !== 'string' || !source) return '';
  const literals = [];
  let stripped = '';
  let i = 0;
  const len = source.length;

  // Mask strings, url(...) literals, and strip /* ... */ comments in one pass
  while (i < len) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (source[j] === '\\') j += 2;
        else if (source[j] === quote) { j += 1; break; }
        else j += 1;
      }
      const idx = literals.length;
      literals.push(source.slice(i, j));
      stripped += `\u0000L${idx}\u0000`;
      i = j;
      continue;
    }
    if ((ch === 'u' || ch === 'U') && /^url\(/i.test(source.slice(i, i + 4))) {
      let j = i + 4;
      let q = null;
      while (j < len) {
        const c = source[j];
        if (q) {
          if (c === '\\') j += 2;
          else { if (c === q) q = null; j += 1; }
        } else if (c === '"' || c === "'") {
          q = c;
          j += 1;
        } else if (c === ')') {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      const idx = literals.length;
      literals.push(source.slice(i, j));
      stripped += `\u0000L${idx}\u0000`;
      i = j;
      continue;
    }
    stripped += ch;
    i += 1;
  }

  const minified = minifyCssNode(stripped, false);
  return minified.replace(/\u0000L(\d+)\u0000/g, (_, idx) => literals[Number(idx)]);
}

export function minifyHtml(source) {
  if (typeof source !== 'string' || !source) return '';
  return source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
