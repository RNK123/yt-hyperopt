function maskCssProtected(css) {
  const saved = [];
  const out = [];
  const len = css.length;
  let i = 0;

  while (i < len) {
    // Comment
    if (css[i] === '/' && css[i + 1] === '*') {
      i += 2;
      while (i < len && !(css[i] === '*' && css[i + 1] === '/')) i++;
      i += 2;
      out.push(' ');
      continue;
    }
    // Quoted string
    if (css[i] === '"' || css[i] === '\'') {
      const q = css[i];
      const start = i;
      i++;
      while (i < len) {
        if (css[i] === '\\') {
          i += 2;
          continue;
        }
        if (css[i] === q) {
          i++;
          break;
        }
        i++;
      }
      const idx = saved.length;
      saved.push(css.slice(start, i));
      out.push(`\u0000P${idx}\u0000`);
      continue;
    }
    // url(...)
    if (
      (css[i] === 'u' || css[i] === 'U') &&
      css.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(css[i - 1]))
    ) {
      const start = i;
      i += 4;
      let quote = null;
      while (i < len) {
        const c = css[i];
        if (quote) {
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (c === quote) quote = null;
          i++;
          continue;
        }
        if (c === '"' || c === '\'') {
          quote = c;
          i++;
          continue;
        }
        if (c === ')') {
          i++;
          break;
        }
        i++;
      }
      const idx = saved.length;
      saved.push(css.slice(start, i));
      out.push(`\u0000P${idx}\u0000`);
      continue;
    }
    out.push(css[i]);
    i++;
  }

  return { masked: out.join(''), saved };
}

function minifyCssValue(prop, val, inKeyframes) {
  let out = val.trim();
  // Normalize spaces around commas and parens (preserving calc/min/max/clamp operators)
  out = out.replace(/\s+/g, ' ');
  out = out.replace(/\s*,\s*/g, ',');
  out = out.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
  out = out.replace(/\s*!important\b/gi, '!important');

  // Shorten 6-digit hex colors #aabbcc -> #abc
  out = out.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b/g, '#$1$2$3');

  // Fold leading zeros on decimals: 0.5 -> .5, -0.5 -> -.5
  out = out.replace(/(^|[\s,(+-])0(\.\d+)/g, '$1$2');

  const isCustomProp = prop.startsWith('--');
  const isFlex = prop === 'flex' || prop === 'flex-basis';
  if (!isCustomProp && !inKeyframes && !isFlex) {
    // Mask calc(...) / min(...) / max(...) / clamp(...) so 0px inside math functions stays intact
    const mathSaved = [];
    let masked = '';
    let i = 0;
    while (i < out.length) {
      const m = out.slice(i).match(/^(calc|min|max|clamp)\(/i);
      if (m) {
        const start = i;
        i += m[0].length;
        let depth = 1;
        while (i < out.length && depth > 0) {
          if (out[i] === '(') depth++;
          else if (out[i] === ')') depth--;
          i++;
        }
        const idx = mathSaved.length;
        mathSaved.push(out.slice(start, i));
        masked += `\u0001M${idx}\u0001`;
      } else {
        masked += out[i];
        i++;
      }
    }
    masked = masked.replace(/(^|[\s,(])0(?:px|em|rem|ex|ch|vw|vh|vmin|vmax|cm|mm|in|pt|pc)\b/gi, '$10');
    out = masked.replace(/\u0001M(\d+)\u0001/g, (_, idx) => mathSaved[Number(idx)]);
  }

  return out;
}

function minifySelectorOrHeader(text) {
  let s = text.replace(/\s+/g, ' ').trim();
  // Remove spaces around combinators >, +, ~, and commas
  s = s.replace(/\s*([>+~,])\s*/g, '$1');
  // Preserve space after `not`/`and`/`or`/`only` before `(` in @media/@supports,
  // and preserve space before pseudo-selectors like `div :hover` or `a :is(b)`.
  s = s.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
  s = s.replace(/\s*:\s*(?=\S)/g, (m, offset, str) => {
    // Inside media/supports query feature `(display: grid)` -> `(display:grid)`
    const before = str.slice(0, offset);
    const openParens = (before.match(/\(/g) || []).length - (before.match(/\)/g) || []).length;
    if (openParens > 0 && /^@(?:media|supports|container)\b/i.test(s)) {
      return ':';
    }
    // Keep leading space if selector has descendant combinator before pseudo `div :hover`
    return m.startsWith(' ') ? ' :' : ':';
  });
  return s;
}

function minifyCssBlock(src, inKeyframes = false) {
  let out = '';
  let i = 0;
  const len = src.length;

  while (i < len) {
    while (i < len && /\s/.test(src[i])) i++;
    if (i >= len) break;

    // Scan until next `{`, `;`, or end
    let start = i;
    let parenDepth = 0;
    while (i < len) {
      const c = src[i];
      if (c === '(') parenDepth++;
      else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (parenDepth === 0 && (c === '{' || c === ';')) break;
      i++;
    }

    if (i < len && src[i] === '{') {
      const headerRaw = src.slice(start, i);
      const header = minifySelectorOrHeader(headerRaw);
      i++; // skip '{'
      const bodyStart = i;
      let braceDepth = 1;
      while (i < len && braceDepth > 0) {
        if (src[i] === '{') braceDepth++;
        else if (src[i] === '}') braceDepth--;
        i++;
      }
      const bodyRaw = src.slice(bodyStart, i - 1);
      const isAtRuleBlock = /^@(?:media|supports|layer|container|document|scope)\b/i.test(header);
      const isKfBlock = /^@(?:-[a-z]+-)?keyframes\b/i.test(header);
      const inner = isAtRuleBlock || isKfBlock
        ? minifyCssBlock(bodyRaw, inKeyframes || isKfBlock)
        : minifyDeclarations(bodyRaw, inKeyframes);
      if (inner.length > 0) {
        out += `${header}{${inner}}`;
      }
    } else {
      const stmt = src.slice(start, i).trim();
      if (i < len && src[i] === ';') i++;
      if (stmt) {
        if (stmt.startsWith('@')) {
          out += `${stmt.replace(/\s+/g, ' ')};`;
        } else {
          const decl = minifySingleDeclaration(stmt, inKeyframes);
          if (decl) out += `${decl};`;
        }
      }
    }
  }

  return out;
}

function minifySingleDeclaration(raw, inKeyframes) {
  const colon = raw.indexOf(':');
  if (colon === -1) return raw.replace(/\s+/g, ' ').trim();
  const prop = raw.slice(0, colon).trim();
  const val = raw.slice(colon + 1);
  if (!prop) return '';
  return `${prop}:${minifyCssValue(prop.toLowerCase(), val, inKeyframes)}`;
}

function minifyDeclarations(body, inKeyframes) {
  const parts = [];
  let i = 0;
  const len = body.length;
  while (i < len) {
    while (i < len && (/\s/.test(body[i]) || body[i] === ';')) i++;
    if (i >= len) break;
    const start = i;
    let parenDepth = 0;
    let braceDepth = 0;
    while (i < len) {
      const c = body[i];
      if (c === '(') parenDepth++;
      else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (c === '{') braceDepth++;
      else if (c === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (parenDepth === 0 && braceDepth === 0 && c === ';') break;
      i++;
    }
    const seg = body.slice(start, i).trim();
    if (i < len && body[i] === ';') i++;
    if (seg) {
      const decl = minifySingleDeclaration(seg, inKeyframes);
      if (decl) parts.push(decl);
    }
  }
  return parts.join(';');
}

export function minifyCss(source) {
  if (!source || typeof source !== 'string') return '';
  const { masked, saved } = maskCssProtected(source);
  const minified = minifyCssBlock(masked, false);
  return minified.replace(/\u0000P(\d+)\u0000/g, (_, idx) => saved[Number(idx)]);
}

export function minifyHtml(source) {
  if (!source || typeof source !== 'string') return '';
  return source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
