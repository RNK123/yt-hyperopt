/**
 * Zero-dependency CSS & HTML minifier for yt-hyperopt build outputs.
 * - Preserves strings and url(...) verbatim
 * - Preserves descendant pseudo selectors (`div :hover`, `a :is(b)`) inside @media/@supports
 * - Preserves 0px inside custom properties (--*), calc()/min()/max()/clamp(), @keyframes, and flex/flex-basis
 */

const SAFE_ZERO_UNITS_RE = /\b0(?:px|em|rem|pt|pc|in|cm|mm|vw|vh|vmin|vmax|ch|ex)\b/gi;
const FLEX_PROP_RE = /^flex(?:-basis)?$/i;

function shortenHexColors(text) {
  return text.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3(?![0-9a-fA-F])/g, '#$1$2$3');
}

function stripLeadingZeroDecimals(text) {
  return text.replace(/(^|[\s,:(\-])0+(\.\d+)/g, '$1$2');
}

function foldSafeZeroUnits(value) {
  // Walk value so we never touch inside calc(...), min(...), max(...), clamp(...)
  let out = '';
  let i = 0;
  let mathDepth = 0;
  const len = value.length;
  let chunkStart = 0;

  const flushChunk = (end) => {
    if (end <= chunkStart) return;
    const seg = value.slice(chunkStart, end);
    out += mathDepth > 0 ? seg : seg.replace(SAFE_ZERO_UNITS_RE, '0');
    chunkStart = end;
  };

  while (i < len) {
    const ch = value[i];
    if (ch === '(') {
      const before = value.slice(Math.max(0, i - 6), i).toLowerCase();
      if (/(?:calc|min|max|clamp)$/.test(before) || mathDepth > 0) {
        flushChunk(i + 1);
        mathDepth += 1;
        i += 1;
        continue;
      }
    } else if (ch === ')' && mathDepth > 0) {
      flushChunk(i + 1);
      mathDepth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  flushChunk(len);
  return out;
}

function minifyValue(propName, rawValue, inKeyframes) {
  // Protect placeholder tokens (\u0000L0\u0000) while normalizing spaces
  let val = rawValue.trim().replace(/\s+/g, ' ');
  val = val
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*!\s*important\b/gi, '!important')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');

  val = shortenHexColors(val);
  val = stripLeadingZeroDecimals(val);

  const isCustomProp = propName.startsWith('--');
  const isFlex = FLEX_PROP_RE.test(propName);
  if (!inKeyframes && !isCustomProp && !isFlex) {
    val = foldSafeZeroUnits(val);
  }
  return val;
}

function minifySelectorOrPrelude(raw) {
  let s = raw.trim().replace(/\s+/g, ' ');
  // Normalize combinators and commas without stripping descendant space before `:`
  s = s
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*([>+~])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');
  // Inside @media/@supports feature parens `(display: grid)`, drop space after `:`
  if (s.startsWith('@')) {
    s = s.replace(/\(([^()]*)\)/g, (_, inner) => `(${inner.replace(/\s*:\s*/g, ':')})`);
  }
  return s;
}

function minifyDeclarations(body, inKeyframes) {
  const decls = [];
  let start = 0;
  let parenDepth = 0;
  for (let i = 0; i <= body.length; i += 1) {
    const ch = i < body.length ? body[i] : ';';
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === ';' && parenDepth === 0) {
      const part = body.slice(start, i).trim();
      start = i + 1;
      if (!part) continue;
      const colonIdx = part.indexOf(':');
      if (colonIdx === -1) {
        decls.push(part);
        continue;
      }
      const prop = part.slice(0, colonIdx).trim();
      const val = minifyValue(prop, part.slice(colonIdx + 1), inKeyframes);
      decls.push(`${prop}:${val}`);
    }
  }
  return decls.join(';');
}

function minifyCssTree(masked, inKeyframes = false) {
  let out = '';
  let i = 0;
  const len = masked.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && /\s/.test(masked[i])) i += 1;
    if (i >= len) break;

    // Scan prelude until `{` or `;`
    const start = i;
    let parenDepth = 0;
    while (i < len) {
      const ch = masked[i];
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (parenDepth === 0 && (ch === '{' || ch === ';')) break;
      i += 1;
    }

    if (i >= len) {
      const tail = masked.slice(start).trim();
      if (tail) out += minifySelectorOrPrelude(tail);
      break;
    }

    if (masked[i] === ';') {
      // Statement at-rule like @import / @charset / @layer
      const stmt = minifySelectorOrPrelude(masked.slice(start, i));
      if (stmt) out += `${stmt};`;
      i += 1;
      continue;
    }

    // Found `{` -> find matching `}`
    const prelude = minifySelectorOrPrelude(masked.slice(start, i));
    const blockStart = i + 1;
    let depth = 1;
    i += 1;
    while (i < len && depth > 0) {
      if (masked[i] === '{') depth += 1;
      else if (masked[i] === '}') depth -= 1;
      i += 1;
    }
    const inner = masked.slice(blockStart, i - 1);

    const isKeyframesRule = /^@(?:-[a-z]+-)?keyframes\b/i.test(prelude);
    const isNestedAtRule =
      prelude.startsWith('@') &&
      (isKeyframesRule || /^@(?:media|supports|layer|container|document|scope|starting-style)\b/i.test(prelude) || inner.includes('{'));

    if (isNestedAtRule) {
      const innerMin = minifyCssTree(inner, inKeyframes || isKeyframesRule);
      if (innerMin) out += `${prelude}{${innerMin}}`;
    } else {
      const bodyMin = minifyDeclarations(inner, inKeyframes);
      if (bodyMin) out += `${prelude}{${bodyMin}}`;
    }
  }

  return out;
}

export function minifyCss(source) {
  if (typeof source !== 'string' || !source) return '';

  // Mask strings and url(...) verbatim while stripping comments
  const literals = [];
  let masked = '';
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    // Comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    // Quoted string
    if (ch === '"' || ch === '\'') {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (i < len) i += 1;
      const idx = literals.length;
      literals.push(source.slice(start, i));
      masked += `\u0000L${idx}\u0000`;
      continue;
    }
    // url(...) verbatim
    if ((ch === 'u' || ch === 'U') && /^url\s*\(/i.test(source.slice(i, i + 8))) {
      const start = i;
      const openIdx = source.indexOf('(', i);
      let j = openIdx + 1;
      let parenDepth = 1;
      let quote = '';
      while (j < len) {
        const c = source[j];
        if (quote) {
          if (c === '\\') j += 2;
          else if (c === quote) {
            quote = '';
            j += 1;
          } else j += 1;
        } else if (c === '"' || c === '\'') {
          quote = c;
          j += 1;
        } else if (c === '(') {
          parenDepth += 1;
          j += 1;
        } else if (c === ')') {
          parenDepth -= 1;
          j += 1;
          if (parenDepth === 0) break;
        } else {
          j += 1;
        }
      }
      const idx = literals.length;
      literals.push(source.slice(start, j));
      masked += `\u0000L${idx}\u0000`;
      i = j;
      continue;
    }

    masked += ch;
    i += 1;
  }

  const minified = minifyCssTree(masked, false);
  return minified.replace(/\u0000L(\d+)\u0000/g, (_, idx) => literals[Number(idx)]);
}

export function minifyHtml(source) {
  if (typeof source !== 'string' || !source) return '';
  const preserved = [];
  const masked = source.replace(/<(pre|textarea|code)\b[^>]*>[\s\S]*?<\/\1>/gi, (m) => {
    const idx = preserved.length;
    preserved.push(m);
    return `\u0000H${idx}\u0000`;
  });
  const minified = masked
    .replace(/<!--(?!\[if)[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return preserved.length === 0
    ? minified
    : minified.replace(/\u0000H(\d+)\u0000/g, (_, idx) => preserved[Number(idx)]);
}
