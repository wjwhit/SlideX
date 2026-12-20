/* Source ranges for preview deletion. Never infer an element from PDF pixels. */
(function (root) {
'use strict';
const tikz = typeof module !== 'undefined' ? require('./tikz-model') : root.SlideXTikZ;

function lineAt(source, number) {
  let from = 0;
  for (let n = 1; n < number; n++) {
    const next = source.indexOf('\n', from);
    if (next < 0) return null;
    from = next + 1;
  }
  const nl = source.indexOf('\n', from), to = nl < 0 ? source.length : nl;
  return { from, to, text: source.slice(from, to).replace(/\r$/, '') };
}

// Keep offsets while masking comments and escaped control symbols.
function code(source) {
  return source.replace(/\\[\\%{}\[\]]|%[^\r\n]*/g, s => ' '.repeat(s.length));
}
function closeGroup(source, from, open = '{', close = '}') {
  const masked = code(source);
  let depth = 0, braces = 0;
  for (let i = from; i < source.length; i++) {
    const c = masked[i];
    if (open !== '{') {
      if (c === '{') braces++;
      if (c === '}') braces--;
      if (braces) continue;
    }
    if (c === open) depth++;
    if (c === close && --depth === 0) return i;
  }
  return -1;
}
function removeSpan(source, from, to, breakAfter = false) {
  if (breakAfter) {
    const br = /^[ \t]*\\\\(?:\[[^\]\r\n]*\])?/.exec(source.slice(to));
    if (br) to += br[0].length;
  }
  const start = source.lastIndexOf('\n', from - 1) + 1;
  let end = source.indexOf('\n', to);
  if (end < 0) end = source.length;
  if (!source.slice(start, from).trim() && !source.slice(to, end).trim()) {
    from = start;
    to = end < source.length ? end + 1 : end;
  }
  return [{ from, to, insert: '' }];
}
function environment(source, line, name) {
  const masked = code(source), start = masked.indexOf('\\begin{' + name + '}', line.from);
  if (start < 0 || start > line.to) return null;
  const tokens = /\\(begin|end)\{([^}]+)\}/g;
  tokens.lastIndex = start;
  const stack = [];
  let m;
  while ((m = tokens.exec(masked))) {
    if (m[1] === 'begin') stack.push(m[2]);
    else if (stack.pop() !== m[2]) return null;
    if (!stack.length) return removeSpan(source, start, tokens.lastIndex);
  }
  return null;
}
function command(source, line, names) {
  const matches = [...code(line.text).matchAll(new RegExp('\\\\(' + names + ')\\b\\*?', 'g'))];
  if (matches.length !== 1) return null; // Same-line images cannot be distinguished by SyncTeX.
  const from = line.from + matches[0].index;
  let at = from + matches[0][0].length;
  const skip = () => { while (/\s/.test(source[at] || '')) at++; };
  skip();
  for (const [open, close] of [['<', '>'], ['[', ']']]) {
    if (source[at] === open) {
      const end = closeGroup(source, at, open, close);
      if (end < 0) return null;
      at = end + 1; skip();
    }
  }
  if (source[at] !== '{') return null;
  const end = closeGroup(source, at);
  return end < 0 ? null : removeSpan(source, from, end + 1, true);
}

function enclosing(source, pos) {
  const stack = [], tokens = /\\(begin|end)\{([^}]+)\}/g;
  let m; const masked = code(source);
  while ((m = tokens.exec(masked)) && m.index < pos) {
    if (m[1] === 'begin') stack.push({ name: m[2], from: m.index, body: tokens.lastIndex });
    else if (stack.pop()?.name !== m[2]) return [];
  }
  return stack;
}
function listItem(source, line) {
  const list = enclosing(source, line.from).reverse().find(e => /^(itemize|enumerate|description)$/.test(e.name));
  if (!list) return null;
  const masked = code(source), tokens = /\\(begin|end)\{([^}]+)\}|\\item\b/g;
  tokens.lastIndex = list.body;
  let depth = 0, m, items = [], close = null;
  while ((m = tokens.exec(masked))) {
    if (m[1] === 'begin') depth++;
    else if (m[1] === 'end') {
      if (!depth) { close = m.index; break; }
      depth--;
    } else if (!depth) items.push(m.index);
  }
  const current = items.findIndex(at => at >= line.from && at <= line.to);
  if (close == null || current < 0) return null;
  if (items.length === 1) return environment(source, { from: list.from, to: list.body }, list.name);
  const to = items[current + 1] ?? close;
  return removeSpan(source, items[current], to);
}

function changes(source, target) {
  if (!target || !Number.isInteger(target.line)) return null;
  const line = lineAt(source, target.line);
  if (!line || !line.text.trim() || /^\s*%/.test(line.text)) return null;
  // Managed TikZ nodes also remove their connectors, using the drawing model.
  for (const d of tikz.diagrams(source)) {
    if (line.from < d.start || line.from >= d.end) continue;
    const object = d.objects.find(o => o.start >= line.from && o.start <= line.to);
    return d.editable && object ? tikz.changes(d, { kind: 'delete', object }) : null;
  }
  switch (target.kind) {
    case 'figure': return command(source, line, 'includegraphics|slidemovie');
    case 'macrobox': {
      if (!/^[A-Za-z]+$/.test(target.name || '')) return null;
      return command(source, line, target.name);
    }
    case 'tcolorbox': return environment(source, line, 'tcolorbox');
    case 'textblock': {
      const name = /\\begin\{(textblock\*?)\}/.exec(code(line.text))?.[1];
      return name ? environment(source, line, name) : null;
    }
    case 'node': {
      const matches = [...code(line.text).matchAll(/\\node\b/g)];
      if (matches.length !== 1) return null;
      const m = matches[0];
      const from = line.from + m.index, masked = code(source);
      let braces = 0, brackets = 0, end = -1;
      for (let i = from; i < source.length; i++) {
        const c = masked[i];
        if (c === '{') braces++;
        if (c === '}' && --braces < 0) return null;
        if (!braces && c === '[') brackets++;
        if (!braces && c === ']') brackets--;
        if (!braces && !brackets && c === ';') { end = i + 1; break; }
        if (!braces && masked.startsWith('\\end{', i)) return null;
      }
      if (end < 0) return null;
      const name = /\(([\w-]+)\)\s+at\b/.exec(source.slice(from, end))?.[1];
      // Unknown TikZ paths may depend on this node. Leave those figures to source editing.
      if (name && new RegExp('\\(' + name + '(?:[.)\\s])').test(source.slice(0, from) + source.slice(end))) return null;
      return removeSpan(source, from, end);
    }
    case 'text': {
      const text = code(line.text);
      if (/^\s*\\item\b/.test(text)) return listItem(source, line);
      const mathName = /\\begin\{((?:equation|align|gather|multline|eqnarray)\*?|displaymath)\}/.exec(text)?.[1];
      if (mathName) return environment(source, line, mathName);
      const mathEnv = enclosing(source, line.from).find(e => /^(?:equation|align|gather|multline|eqnarray)\*?$|^displaymath$/.test(e.name));
      if (mathEnv) return environment(source, { from: mathEnv.from, to: mathEnv.body }, mathEnv.name);
      if (line.text.includes('\\[') || line.text.includes('\\]') || /^\s*\$\$/.test(text)) return null;
      if (/\\(?:begin|end|frame|frametitle|framesubtitle|title|subtitle|author|date|institute|section|subsection|newcommand|renewcommand|def|input|include|includegraphics|slidemovie|node|draw|path|column|pause|label)\b|\\[\[\]]/.test(text)) return null;
      let braces = 0, math = false;
      for (const c of text) {
        if (c === '{') braces++;
        if (c === '}' && --braces < 0) return null;
        if (c === '$') math = !math;
      }
      return braces || math ? null : removeSpan(source, line.from, line.from + line.text.length);
    }
    default: return null;
  }
}
// Managed pictures have a fixed bounding box and numeric coordinates. This also
// locates empty nodes, which have no individual SyncTeX text record.
function objects(diagram, picture) {
  if (!diagram.editable || !(diagram.w > 0 && diagram.h > 0)) return [];
  const sx = picture.w / diagram.w, sy = picture.h / diagram.h;
  const nodes = diagram.objects.filter(o => o.type === 'node').map(o => {
    const w = o.w * sx, h = (o.shape === 'circle' ? o.w : o.h) * sy;
    return { object: o, box: { page: picture.page, x: picture.x + o.x * sx - w / 2, y: picture.y + (diagram.h - o.y) * sy - h / 2, w, h } };
  });
  const contains = (b,x,y) => x >= b.x && y >= b.y && x <= b.x+b.w && y <= b.y+b.h;
  const edges = diagram.objects.filter(o => o.type === 'edge').flatMap(o => {
    const a = nodes.find(n => n.object.id === o.from)?.box, b = nodes.find(n => n.object.id === o.to)?.box;
    if (!a || !b) return [];
    const x1=a.x+a.w/2, y1=a.y+a.h/2, x2=b.x+b.w/2, y2=b.y+b.h/2;
    return [{ object:o, box:{page:picture.page,x:Math.min(x1,x2)-3,y:Math.min(y1,y2)-3,w:Math.abs(x2-x1)+6,h:Math.abs(y2-y1)+6},
      hitTest(x,y) {
        if (nodes.some(n => contains(n.box,x,y))) return false;
        const dx=x2-x1,dy=y2-y1,length=dx*dx+dy*dy;
        if (!length) return false;
        const t=Math.max(0,Math.min(1,((x-x1)*dx+(y-y1)*dy)/length));
        return Math.hypot(x-x1-t*dx,y-y1-t*dy) <= 3;
      }
    }];
  });
  return nodes.concat(edges);
}
const api = { changes, objects };
if (typeof module !== 'undefined') module.exports = api;
else root.SlideXPreviewSource = api;
})(typeof window !== 'undefined' ? window : globalThis);
