// CSS & HTML minifier for extension bundles (preserves strings, url(), calc(), @keyframes, flex-basis 0px, descendant pseudo-selectors)

const LENGTH_UNIT_RE = /\b0(?:px|em|rem|vh|vw|vmin|vmax|pt|cm|mm|in|pc|ex|ch)\b/g;

function minifyDeclValue(prop, val, inKeyframes) {
  const lowerProp = prop.toLowerCase().trim();
  const isCustomProp = lowerProp.startsWith('--');
  const isFlexBasis = lowerProp === 'flex' || lowerProp === 'flex-basis';

  // Mask strings, url(...), and calc(...) so their contents stay intact
  const saved = [];
  const mask = (str) => {
    const idx = saved.length;
    saved.push(str);
    return `\u0000M${idx}\u0000`;
  };

  let out = '';
  let i = 0;
  const len = val.length;
  while (i < len) {
    const ch = val[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (val[j] === '\\') { j += 2; continue; }
        if (val[j] === q) { j++; break; }
        j++;
      }
      out += mask(val.slice(i, j));
      i = j;
      continue;
    }
    if ((ch === 'u' || ch === 'U') && /^url\(/i.test(val.slice(i, i + 4))) {
      let j = i + 4;
      let depth = 1;
      let quote = null;
      while (j < len && depth > 0) {
        const c = val[j];
        if (quote) {
          if (c === '\\') { j += 2; continue; }
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
        }
        j++;
      }
      out += mask(val.slice(i, j));
      i = j;
      continue;
    }
    if ((ch === 'c' || ch === 'C') && /^calc\(/i.test(val.slice(i, i + 5))) {
      let j = i + 5;
      let depth = 1;
      while (j < len && depth > 0) {
        if (val[j] === '(') depth++;
        else if (val[j] === ')') depth--;
        j++;
      }
      // Collapse internal excess whitespace in calc() while preserving spaces around + and -
      const rawCalc = val.slice(i, j).replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
      out += mask(rawCalc);
      i = j;
      continue;
    }
    out += ch;
    i++;
  }

  out = out
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ',')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s*!\s*important\b/gi, '!important')
    .trim();

  // Shorten #rrggbb -> #rgb
  out = out.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b/g, '#$1$2$3');

  // Strip leading 0 in decimals (e.g. 0.5em -> .5em, -0.5 -> -.5)
  out = out.replace(/(^|[\s,(:-])0+(\.\d+)/g, '$1$2');

  // Strip safe 0-length units except in custom properties, @keyframes, or flex/flex-basis
  if (!isCustomProp && !inKeyframes && !isFlexBasis) {
    out = out.replace(LENGTH_UNIT_RE, '0');
  }

  return out.replace(/\u0000M(\d+)\u0000/g, (_, idx) => saved[Number(idx)]);
}

function minifySelectorOrPrelude(raw) {
  const saved = [];
  const mask = (str) => {
    const idx = saved.length;
    saved.push(str);
    return `\u0000S${idx}\u0000`;
  };

  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < raw.length) {
        if (raw[j] === '\\') { j += 2; continue; }
        if (raw[j] === q) { j++; break; }
        j++;
      }
      out += mask(raw.slice(i, j));
      i = j;
      continue;
    }
    out += ch;
    i++;
  }

  out = out
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*([>+~])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .trim();

  // For at-rules like @media (prefers-reduced-motion: reduce) or @supports (display: grid), remove space after ':' inside parens
  if (out.startsWith('@')) {
    out = out.replace(/:\s+/g, ':');
  }

  return out.replace(/\u0000S(\d+)\u0000/g, (_, idx) => saved[Number(idx)]);
}

function stripCssComments(css) {
  let out = '';
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (css[j] === '\\') { j += 2; continue; }
        if (css[j] === q) { j++; break; }
        j++;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      i += 2;
      while (i < len && !(css[i] === '*' && css[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function minifyCssBlock(css, inKeyframes = false) {
  let out = '';
  let i = 0;
  const len = css.length;

  while (i < len) {
    while (i < len && /\s/.test(css[i])) i++;
    if (i >= len) break;

    // Scan until '{' or ';' at top level of this block
    const start = i;
    let paren = 0;
    let bracket = 0;
    let delim = '';
    while (i < len) {
      const c = css[i];
      if (c === '"' || c === "'") {
        const q = c;
        i++;
        while (i < len) {
          if (css[i] === '\\') { i += 2; continue; }
          if (css[i] === q) { i++; break; }
          i++;
        }
        continue;
      }
      if (c === '(') paren++;
      else if (c === ')') paren = Math.max(0, paren - 1);
      else if (c === '[') bracket++;
      else if (c === ']') bracket = Math.max(0, bracket - 1);
      else if (paren === 0 && bracket === 0 && (c === '{' || c === ';')) {
        delim = c;
        break;
      }
      i++;
    }

    const head = css.slice(start, i).trim();
    if (delim === ';') {
      i++;
      if (head) out += `${minifySelectorOrPrelude(head)};`;
      continue;
    }
    if (delim !== '{') {
      if (head) out += minifySelectorOrPrelude(head);
      break;
    }

    // Find matching '}'
    i++; // skip '{'
    const bodyStart = i;
    let depth = 1;
    while (i < len && depth > 0) {
      const c = css[i];
      if (c === '"' || c === "'") {
        const q = c;
        i++;
        while (i < len) {
          if (css[i] === '\\') { i += 2; continue; }
          if (css[i] === q) { i++; break; }
          i++;
        }
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      if (depth > 0) i++;
    }
    const body = css.slice(bodyStart, i);
    if (i < len && css[i] === '}') i++;

    const prelude = minifySelectorOrPrelude(head);
    const isNestedAtRule = /^@(?:media|supports|layer|container|document|scope|starting-style)\b/i.test(prelude);
    const isKeyframesRule = /^@(?:-\w+-)?keyframes\b/i.test(prelude);

    if (isNestedAtRule || isKeyframesRule) {
      const inner = minifyCssBlock(body, inKeyframes || isKeyframesRule);
      out += `${prelude}{${inner}}`;
    } else {
      const decls = minifyDeclarations(body, inKeyframes);
      out += `${prelude}{${decls}}`;
    }
  }

  return out;
}

function minifyDeclarations(body, inKeyframes) {
  const parts = [];
  let i = 0;
  const len = body.length;

  while (i < len) {
    while (i < len && (/\s/.test(body[i]) || body[i] === ';')) i++;
    if (i >= len) break;
    const start = i;
    let paren = 0;
    while (i < len) {
      const c = body[i];
      if (c === '"' || c === "'") {
        const q = c;
        i++;
        while (i < len) {
          if (body[i] === '\\') { i += 2; continue; }
          if (body[i] === q) { i++; break; }
          i++;
        }
        continue;
      }
      if (c === '(') paren++;
      else if (c === ')') paren = Math.max(0, paren - 1);
      else if (c === ';' && paren === 0) break;
      i++;
    }
    const decl = body.slice(start, i).trim();
    if (i < len && body[i] === ';') i++;
    if (!decl) continue;
    const colon = decl.indexOf(':');
    if (colon === -1) {
      parts.push(decl);
      continue;
    }
    const prop = decl.slice(0, colon).trim();
    const val = minifyDeclValue(prop, decl.slice(colon + 1), inKeyframes);
    parts.push(`${prop}:${val}`);
  }

  return parts.join(';');
}

export function minifyCss(source) {
  if (!source) return '';
  const cleaned = stripCssComments(source);
  return minifyCssBlock(cleaned, false);
}

export function minifyHtml(source) {
  if (!source) return '';
  return source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
