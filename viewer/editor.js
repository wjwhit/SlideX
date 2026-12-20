/* SlideX editor window: the deck's LaTeX source (CodeMirror 6) beside a
 * one-slide preview compiled on demand. Hovering the preview highlights the
 * source line that made it; the text cursor outlines what its line made.
 * Talks to the main process through window.slidexEditor (preload.js), and to
 * the deck windows over their BroadcastChannel, so deck and editor follow
 * each other frame by frame. */
'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
(() => {                                   // render even when the window is covered (see viewer.js)
  const ch = new MessageChannel(); const q = [];
  ch.port1.onmessage = () => { const cbs = q.splice(0); for (const cb of cbs) cb(performance.now()); };
  window.requestAnimationFrame = (cb) => { q.push(cb); if (q.length === 1) ch.port2.postMessage(0); return q.length; };
})();

const api = window.slidexEditor;
const $ = (id) => document.getElementById(id);
const S = {
  tex: null, frames: [], pageFrames: [], deckUrl: null,
  frame: null,              // frame object shown in the preview
  preview: null,            // {frameStart, pdf, page, pages, exact, url}
  dirty: false, compiling: false, errors: [],
  hoverLine: null, chan: null, lastSentPage: null, version: 0,
};

/* ------------------------------------------------------------ CodeMirror */
const setHover = CM.StateEffect.define();
const setErrors = CM.StateEffect.define();
const setFrame = CM.StateEffect.define();

function lineDeco(cls) { return CM.Decoration.line({ class: cls }); }

/* ------------------------------------------------------- spell check */
/* Misspelled words in the prose get a red wavy underline (the system spell
 * checker, asked word by word, for the visible part of the code). Not checked:
 * command names, options
 * in [...] and <...>, math, the arguments of non-prose commands (\label,
 * \includegraphics, \begin, \usepackage, ...) and arguments that look like a
 * key, a path or a length (label=x, figures/a.pdf, 0.5\linewidth). */
const NONPROSE = new Set(('label ref eqref pageref autoref cref Cref cite citep citet nocite includegraphics slidemovie input include '
  + 'usepackage RequirePackage documentclass usetheme usecolortheme usefonttheme useinnertheme useoutertheme begin end definecolor colorlet '
  + 'setbeamercolor setbeamertemplate setbeamerfont setbeamersize usebeamercolor usebeamerfont usebeamertemplate newcommand renewcommand '
  + 'providecommand newenvironment renewenvironment def let column hspace vspace setlength addtolength settowidth rule color url href '
  + 'bibliography bibliographystyle hypersetup tikzset usetikzlibrary pgfplotsset graphicspath includeonlyframes newslidexframe setcounter '
  + 'addtocounter stepcounter newcounter newlength definecolorset pgfmathsetmacro DeclareMathOperator geometry fontsize selectfont '
  + 'texorpdfstring againframe hyperlink hypertarget lstinputlisting verbatiminput resizebox scalebox makebox framebox parbox').split(' '));
const MATH_ENV = /\\begin\{(equation|align|alignat|gather|multline|flalign|eqnarray|displaymath|math|verbatim|lstlisting|minted)\*?\}[\s\S]*?\\end\{\1\*?\}/g;
const misspelledMark = CM.Decoration.mark({ class: 'cm-misspelled' });
function proseRanges(text) {
  const out = [];
  const add = (a, b) => { if (b > a) out.push([a, b]); };
  const brace = (i) => { let d = 0; for (let k = i; k < text.length; k++) { const c = text[k]; if (c === '\\') { k++; continue; } if (c === '{') d++; else if (c === '}' && --d === 0) return k; } return -1; };
  const close = (i, o, c) => { let d = 0; for (let k = i; k < text.length && k < i + 4000; k++) { if (text[k] === '\\') { k++; continue; } if (text[k] === o) d++; else if (text[k] === c && --d === 0) return k; } return -1; };
  for (const re of [/\$\$[\s\S]*?\$\$/g, /(?<!\\)\$(?:\\.|[^$\\])*?\$/g, /\\\[[\s\S]*?\\\]/g, /\\\([\s\S]*?\\\)/g, MATH_ENV, /\\verb(.)[^\n]*?\1/g]) {
    for (const m of text.matchAll(re)) add(m.index, m.index + m[0].length);
  }
  const looksLikeData = (t) => !/\s/.test(t.trim()) && /[=/.:_\\\d@#]/.test(t);
  for (const m of text.matchAll(/\\([A-Za-z@]+)\*?|\\./g)) {
    let p = m.index + m[0].length;
    add(m.index, p);
    if (!m[1]) continue;
    const all = NONPROSE.has(m[1]);
    for (let g = 0; g < 4; g++) {
      let q = p;
      while (text[q] === ' ' || text[q] === '\t') q++;
      if (text[q] === '<' && g === 0) { const e = text.indexOf('>', q); if (e > q && e - q < 40) { add(q, e + 1); p = e + 1; g--; continue; } }
      if (text[q] === '[') { const e = close(q, '[', ']'); if (e < 0) break; add(q, e + 1); p = e + 1; continue; }
      if (text[q] === '{') {
        const e = brace(q); if (e < 0) break;
        if (all || looksLikeData(text.slice(q + 1, e))) add(q, e + 1);
        else break;                                          // prose argument: checked, and stop here
        p = e + 1; continue;
      }
      break;
    }
  }
  return out;
}
/* LaTeX ranges of the whole text (sorted, merged), kept with the document. */
const latexField = CM.StateField.define({
  create: (st) => mergeRanges(proseRanges(st.doc.toString())),
  update: (v, tr) => (tr.docChanged ? mergeRanges(proseRanges(tr.state.doc.toString())) : v),
});
function mergeRanges(r) {
  r.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const x of r) { const l = out[out.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push([...x]); }
  return out;
}
const spellCache = new Map();             // word -> misspelled?
const WORD_RE = /[\p{L}][\p{L}'’]*[\p{L}]|[\p{L}]{2,}/gu;
function spellDecorations(view) {
  const ask = window.slidexEditor && window.slidexEditor.misspelled;
  if (!ask) return CM.Decoration.none;
  const latex = view.state.field(latexField);
  const doc = view.state.doc;
  const found = [];
  for (const { from, to } of view.visibleRanges) {
    const text = doc.sliceString(from, to);
    let li = 0;
    for (const m of text.matchAll(WORD_RE)) {
      const a = from + m.index, b = a + m[0].length;
      while (li < latex.length && latex[li][1] <= a) li++;
      if (li < latex.length && latex[li][0] < b) continue;        // inside LaTeX
      const w = m[0].replace(/[’']+$/, '');
      if (w.length < 2 || /\d/.test(w)) continue;
      found.push({ a, b: a + w.length, w });
    }
  }
  const unknown = [...new Set(found.map((x) => x.w).filter((w) => !spellCache.has(w)))];
  if (unknown.length) { const bad = new Set(ask(unknown)); for (const w of unknown) spellCache.set(w, bad.has(w)); }
  const b = new CM.RangeSetBuilder();
  for (const x of found) if (spellCache.get(x.w)) b.add(x.a, x.b, misspelledMark);
  return b.finish();
}
const spellPlugin = CM.ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = spellDecorations(view); }
  update(u) { if (u.docChanged || u.viewportChanged) this.decorations = spellDecorations(u.view); }
}, { decorations: (v) => v.decorations });

const marksField = CM.StateField.define({
  create(state) { const v = { hover: null, errors: [], frame: null }; v.deco = decoFor(v, state.doc); return v; },
  update(v, tr) {
    let n = { ...v };
    for (const e of tr.effects) {
      if (e.is(setHover)) n.hover = e.value;
      if (e.is(setErrors)) n.errors = e.value;
      if (e.is(setFrame)) n.frame = e.value;
    }
    if (tr.docChanged && n.frame) {          // keep the frame band roughly in place while typing
      const d = tr.state.doc.lines - tr.startState.doc.lines;
      n.frame = { start: n.frame.start, end: Math.max(n.frame.start, n.frame.end + d) };
    }
    if (n.hover === v.hover && n.errors === v.errors && n.frame === v.frame && !tr.docChanged) return v;
    n.deco = decoFor(n, tr.state.doc);
    return n;
  },
  provide: (f) => CM.EditorView.decorations.from(f, (v) => v.deco),
});

function decoFor(v, doc) {
  const b = new CM.RangeSetBuilder();
  const marks = new Map();                         // line -> classes
  const add = (line, cls) => { if (line >= 1 && line <= doc.lines) marks.set(line, (marks.get(line) || '') + ' ' + cls); };
  if (v.frame) for (let l = v.frame.start; l <= v.frame.end && l <= doc.lines; l++) add(l, 'cm-frame-line');
  for (const e of v.errors) add(e, 'cm-error-line');
  if (v.hover) add(v.hover, 'cm-hover-line');
  for (const l of [...marks.keys()].sort((a, c) => a - c)) {
    const pos = doc.line(l).from;
    b.add(pos, pos, lineDeco(marks.get(l).trim()));
  }
  return b.finish();
}

let view;
/* Every change SlideX makes for you is one edit with its own user event, so
 * Cmd-Z undoes it in one step and it never merges with your typing. */
function edit(changes, kind) { view.dispatch({ changes, userEvent: 'slidex.' + kind }); }
/* ------------------------------------------------------------- themes */
/* Dark or light, or following macOS (View > Editor Theme); the choice is kept
 * in localStorage. The page's colours switch with data-theme on <html>. */
const themeComp = new CM.Compartment();
function cmTheme(light) {
  const c = light
    ? { fg: '#1f2328', bg: '#ffffff', gutter: '#f6f7f9', gnum: '#8c939c', caret: '#000', act: 'rgba(0,0,0,.035)', actg: 'rgba(0,0,0,.05)', sel: 'rgba(61,139,253,.25)' }
    : { fg: '#d8dbe0', bg: '#1b1d21', gutter: '#1b1d21', gnum: '#5c626b', caret: '#fff', act: 'rgba(255,255,255,.04)', actg: 'rgba(255,255,255,.06)', sel: 'rgba(61,139,253,.35)' };
  const theme = CM.EditorView.theme({
    '&': { color: c.fg, backgroundColor: c.bg },
    '.cm-content': { caretColor: c.caret },
    '.cm-gutters': { backgroundColor: c.gutter, color: c.gnum, border: 'none' },
    '.cm-activeLine': { backgroundColor: c.act },
    '.cm-activeLineGutter': { backgroundColor: c.actg },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: c.sel },
    '.cm-cursor': { borderLeftColor: c.caret },
  }, { dark: !light });
  const h = light
    ? { comment: '#6a737d', kw: '#0550ae', atom: '#953800', br: '#57606a', str: '#0a3069', num: '#116329', v: '#8250df' }
    : { comment: '#6a737d', kw: '#7cb7ff', atom: '#ffab70', br: '#9aa4b1', str: '#9ecbff', num: '#79d4a5', v: '#e2a3ff' };
  const hl = CM.HighlightStyle.define([
    { tag: CM.tags.comment, color: h.comment, fontStyle: 'italic' },
    { tag: [CM.tags.keyword, CM.tags.tagName], color: h.kw },
    { tag: CM.tags.atom, color: h.atom },
    { tag: CM.tags.bracket, color: h.br },
    { tag: CM.tags.string, color: h.str },
    { tag: CM.tags.number, color: h.num },
    { tag: [CM.tags.variableName, CM.tags.typeName], color: h.v },
  ]);
  return [theme, CM.syntaxHighlighting(hl)];
}
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function themeSetting() { try { return localStorage.getItem('slidex.theme') || 'system'; } catch { return 'system'; } }
function isLight() { const t = themeSetting(); return t === 'light' || (t === 'system' && !darkQuery.matches); }
function applyTheme() {
  const light = isLight();
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  if (view) view.dispatch({ effects: themeComp.reconfigure(cmTheme(light)) });
}
function setTheme(t) {
  try { localStorage.setItem('slidex.theme', t); } catch { /* no storage */ }
  if (window.slidexEditor && slidexEditor.setPref) slidexEditor.setPref('slidex.theme', t);
  applyTheme();
  status(`Editor theme: ${t === 'system' ? 'follows macOS' : t}`);
}
darkQuery.addEventListener('change', () => { if (themeSetting() === 'system') applyTheme(); });
applyTheme();

function makeEditor(text) {
  view = new CM.EditorView({
    parent: $('code'),
    state: CM.EditorState.create({
      doc: text,
      extensions: [
        CM.lineNumbers(), CM.highlightActiveLineGutter(), CM.history(), CM.drawSelection(),
        CM.highlightActiveLine(), CM.bracketMatching(), CM.closeBrackets(), CM.highlightSelectionMatches(),
        CM.StreamLanguage.define(CM.stex), themeComp.of(cmTheme(isLight())), CM.EditorView.lineWrapping,
        marksField, latexField, spellPlugin,
        CM.EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
        CM.search({ top: true }),
        window.SlidexComplete ? SlidexComplete.extension(() => S.info) : [],
        CM.EditorView.domEventHandlers({
          drop: (e, v) => {
            if (!e.dataTransfer || !e.dataTransfer.files.length) return false;
            e.preventDefault();
            const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
            dropFiles(toItems(e.dataTransfer.files), pos != null ? v.state.doc.lineAt(pos).number : null);
            return true;
          },
          dragover: (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); return true; } return false; },
        }),
        CM.keymap.of([{ key: 'Enter', run: itemEnter }]),
        CM.keymap.of([
          { key: 'Mod-Enter', run: () => { compileFrame(); return true; } },
          { key: 'Mod-s', run: () => { save(); return true; } },
          { key: 'Shift-Mod-Enter', run: () => { compileDeck(); return true; } },
          ...CM.closeBracketsKeymap, ...CM.defaultKeymap, ...CM.searchKeymap, ...CM.historyKeymap, CM.indentWithTab,
        ]),
        CM.EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            onEdit();
            if (u.transactions.some(tr => tr.isUserEvent('undo') || tr.isUserEvent('redo'))) refreshSorterHistory();
          }
          if (u.selectionSet || u.docChanged) onCursor();
        }),
      ],
    }),
  });
}

function cursorLine() { return view.state.doc.lineAt(view.state.selection.main.head).number; }
function gotoLine(line, focus = true) {
  line = Math.max(1, Math.min(view.state.doc.lines, line));
  const pos = view.state.doc.line(line).from;
  view.dispatch({ selection: { anchor: pos }, effects: CM.EditorView.scrollIntoView(pos, { y: 'center' }) });
  if (focus) view.focus();
}
function markHover(line) {
  if (S.hoverLine === line) return;
  S.hoverLine = line;
  view.dispatch({ effects: setHover.of(line) });
  if (line) {
    const pos = view.state.doc.line(Math.min(line, view.state.doc.lines)).from;
    view.dispatch({ effects: CM.EditorView.scrollIntoView(pos, { y: 'nearest' }) });
  }
}

/* ------------------------------------------------------------- frames */
function frameAt(line) { return S.frames.find((f) => line >= f.start && line <= f.end) || null; }

function fillFramePicker() {
  const sel = $('framepick');
  sel.innerHTML = '';
  S.frames.forEach((f, i) => {
    const o = document.createElement('option');
    o.value = i;
    o.textContent = `${i + 1}. ${[f.label, f.title].filter(Boolean).join(': ') || '(no label or title)'}`.slice(0, 90);
    sel.appendChild(o);
  });
}

let cursorTimer = 0;
function onCursor() {
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(async () => {
    const line = cursorLine();
    const f = frameAt(line);
    if (f) {
      $('framepick').value = f.index;
      if (!S.frame || f.start !== S.frame.start) await switchFrame(f);
    }
    drawCursorBoxes();
  }, 120);
}

async function switchFrame(f, fromDeck = false) {
  S.frame = f;
  view.dispatch({ effects: setFrame.of({ start: f.start, end: f.end }) });
  markStrip(f);
  if (!fromDeck) followDeck(f);
  const cached = S.cache.get(frameKeyOf(f));
  if (cached && !S.stale) { await showPreview(cached); return; }
  await compileFrame();
}

/* ------------------------------------------------------------ compile */
S.cache = new Map();          // frame key -> preview result
S.stale = false;              // text changed since the preview was compiled
S.live = true;                // recompile the slide shortly after typing stops
let pending = false;          // a compile was asked for while one was running

function frameKeyOf(f) { return f.label || '#' + f.index; }

function setDirty(d) {
  S.dirty = d;
  document.title = (d ? '• ' : '') + 'SlideX editor: ' + (S.tex || '');
  $('btn-save').disabled = !d;
}
function status(msg, cls = '', full = '') { const el = $('status'); el.textContent = msg; el.className = cls; el.title = full || msg; }

/* Compile the slide under the cursor from the editor's text (the .tex on
 * disk is not touched). */
async function compileFrame() {
  if (S.compiling) { pending = true; return; }
  const f = frameAt(cursorLine()) || S.frame;
  if (!f) { status('Put the cursor inside a frame first.', 'bad'); return; }
  S.compiling = true;
  pending = false;
  $('preview').classList.add('busy');
  status(`Compiling ${f.label || 'frame ' + (f.index + 1)}…`);
  const version = S.version;
  try {
    // the cursor may sit between frames: then recompile the frame last shown
    const line = frameAt(cursorLine()) ? cursorLine() : f.start;
    // a compile that never answers must not leave the editor stuck
    const r = await Promise.race([api.compileFrame(view.state.doc.toString(), line),
      new Promise((res) => setTimeout(() => res({ ok: false, timedOut: true, errors: [{ file: null, line: null,
        message: 'LaTeX did not finish this slide in 90 s. Compile again, or see Help > Show Log File.' }] }), 90000))]);
    if (version !== S.version) return;
    if (r.timedOut) { showErrors(r.errors); status('The slide did not compile in time', 'bad'); return; }
    applyFrames(r.frames);
    showErrors(r.errors || []);
    showLog(`Slide ${r.name || ''}`, r.log, r.errors);
    if (r.ok && r.url) {
      S.cache.clear();                           // other frames may depend on what changed
      const nf = S.frames.find((x) => frameKeyOf(x) === r.key) || f;
      S.frame = nf;
      view.dispatch({ effects: setFrame.of({ start: nf.start, end: nf.end }) });
      const p = { key: r.key, url: r.url + '?t=' + Date.now(), exact: r.exact, probes: r.probes,
        page: S.preview && S.preview.key === r.key ? S.preview.page : 1 };
      S.cache.set(r.key, p);
      S.stale = S.version !== version;
      await showPreview(p);
      status(`${r.name} · ${(r.ms / 1000).toFixed(2)} s` + (r.exact ? '' : ' · frame-level'),
        r.errors && r.errors.length ? 'bad' : 'good',
        r.exact ? '' : 'Highlighting is per frame here: this frame is not a fragile environment (see latex/README.md).');
    } else {
      status(r.errors && r.errors.length ? `${r.errors.length} error(s)` : 'Compile failed', 'bad');
    }
  } catch (err) {
    status('Compile failed: ' + err.message, 'bad');
  } finally {
    S.compiling = false;
    $('preview').classList.remove('busy');
    if (S.frames.length && (pending || (S.live && S.version !== version))) setTimeout(compileFrame, 0);
  }
}

let liveTimer = 0;
function onEdit() {
  S.version++;
  S.stale = true;
  setDirty(true);
  scheduleRecovery();
  drawBoxes('cursor', []); drawBoxes('hover', []);
  deletePreviewEl.hidden = true;
  if (!S.live) return;
  clearTimeout(liveTimer);
  liveTimer = setTimeout(compileFrame, 450);
}

/* Files and macros for completion; refreshed on save and deck builds. */
async function refreshInfo() {
  try { S.info = await api.projectInfo(view.state.doc.toString()); } catch { /* keep the last */ }
}

/* Returns true when the file was written. */
async function save(force = false) {
  const text = view.state.doc.toString();
  const r = await api.save(text, force);
  if (r.conflict) { diskConflict(() => save(true)); return false; }
  applyFrames(r.frames);
  if (view.state.doc.toString() === text) setDirty(false);
  status('Saved', 'good');
  refreshInfo();
  return true;
}

/* ------------------------------------------------- the file on disk */
/* A bar under the toolbar for things that need an answer. */
function showBanner(msg, buttons, kind = 'warn') {
  let b = $('banner');
  if (!b) { b = document.createElement('div'); b.id = 'banner'; document.body.appendChild(b); }
  b.className = kind;
  b.innerHTML = '';
  b.append(Object.assign(document.createElement('span'), { textContent: msg }));
  for (const bt of buttons) {
    const x = document.createElement('button');
    x.type = 'button'; x.textContent = bt.label; if (bt.primary) x.className = 'primary';
    x.onclick = () => { hideBanner(); bt.run && bt.run(); };
    b.append(x);
  }
  b.hidden = false;
}
function hideBanner() { const b = $('banner'); if (b) b.hidden = true; }

/* The smallest change from the editor's text to t, as one edit. */
function replaceAll(t, kind) {
  const a = view.state.doc.toString();
  if (a === t) return;
  let p = 0; while (p < a.length && p < t.length && a[p] === t[p]) p++;
  let q = 0; while (q < a.length - p && q < t.length - p && a[a.length - 1 - q] === t[t.length - 1 - q]) q++;
  edit({ from: p, to: a.length - q, insert: t.slice(p, t.length - q) }, kind);
}
async function loadDisk(text) {
  replaceAll(text, 'disk');
  await api.acceptDisk(text);
  setDirty(false);
}
function diskConflict(overwrite) {
  showBanner(`${S.tex} was changed by another program since you opened it.`, [
    { label: 'Save mine over it', primary: true, run: overwrite },
    { label: 'Load the version on disk', run: async () => { const d = await fetchDisk(); if (d != null) { await loadDisk(d); status('Loaded the version on disk', 'good'); } } },
    { label: 'Cancel' },
  ]);
}
async function fetchDisk() { return api.readDisk(); }
if (api && api.onDisk) api.onDisk(async (d) => {
  if (d.gone) { showBanner(`${S.tex} was moved or deleted. Saving writes it again here.`, [{ label: 'OK' }]); return; }
  if (!S.dirty) {                            // nothing of yours to lose: follow the file
    await loadDisk(d.text);
    status(`Reloaded: ${S.tex} changed on disk`, 'good');
    return;
  }
  showBanner(`${S.tex} changed on disk while you have unsaved edits here.`, [
    { label: 'Keep my edits', primary: true, run: () => { api.acceptDisk(d.text); status('Keeping your edits: saving will replace the version on disk'); } },
    { label: 'Load the version on disk (lose my edits)', run: async () => { await loadDisk(d.text); status('Loaded the version on disk', 'good'); } },
  ]);
});

/* Unsaved edits are copied to .slidex/recovery/ a few seconds after typing
 * stops, and offered back if SlideX closes before they are saved. */
let recTimer = 0;
function scheduleRecovery() {
  clearTimeout(recTimer);
  recTimer = setTimeout(() => { if (S.dirty) api.recovery(view.state.doc.toString()); }, 2500);
}

/* Save, then build the whole deck: the presenter reloads and the slide
 * strip is redrawn. */
/* Returns true when a deck PDF was built (it may still carry LaTeX errors). */
async function compileDeck(force = false) {
  clearTimeout(liveTimer);
  while (S.compiling) await new Promise((r) => setTimeout(r, 100));   // let a slide compile finish
  S.compiling = true;
  $('btn-deck').disabled = true;
  status('Compiling the whole deck…');
  try {
    const text = view.state.doc.toString();
    const r = await api.compileDeck(text, force);
    if (r.conflict) {
      status('Not compiled: the file changed on disk', 'bad');
      S.compiling = false;
      diskConflict(() => compileDeck(true));
      return false;
    }
    applyFrames(r.frames);
    showLog('Deck', r.log, r.errors);
    S.pageFrames = r.pageFrames || S.pageFrames;
    if (view.state.doc.toString() === text) setDirty(false);
    showErrors(r.errors || []);
    status(r.ok ? `Deck compiled in ${(r.ms / 1000).toFixed(1)} s` : `Deck: ${r.errors.length} error(s)`, r.ok ? 'good' : 'bad');
    if (r.built) await renderStrip(true);
    refreshInfo();
    return !!r.built;
  } catch (err) {
    status('Compile failed: ' + err.message, 'bad');
    return false;
  } finally {
    S.compiling = false;
    $('btn-deck').disabled = false;
  }
}

/* -------------------------------------------------------- LaTeX output */
function escapeHtml(t) { return t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }

function showLog(what, log, errors) {
  const box = $('out-log');
  if (!log) {                                        // nothing ran: keep the last log, show why
    if (errors && errors.length) { $('out-sum').textContent = errors[0].message; $('out-sum').style.color = '#ff8b8b'; }
    return;
  }
  const lines = log.split('\n');
  let warns = 0;
  box.innerHTML = lines.map((l) => {
    let cls = '';
    if (/^!|^\S+\.(tex|vrb|sty|cls):\d+:/.test(l)) cls = 'err';
    else if (/Warning|Overfull|Underfull/.test(l)) { cls = 'warn'; warns++; }
    else if (/^Output written|^Transcript written/.test(l)) cls = 'info';
    return cls ? `<span class="${cls}">${escapeHtml(l)}</span>` : escapeHtml(l);
  }).join('\n');
  const nerr = (errors || []).length;
  $('out-sum').textContent = `${what}: ${nerr} error${nerr === 1 ? '' : 's'}, ${warns} warning line${warns === 1 ? '' : 's'}`;
  $('out-sum').style.color = nerr ? '#ff8b8b' : '';
  const firstErr = box.querySelector('.err');
  if (firstErr) { $('output').classList.remove('closed'); firstErr.scrollIntoView({ block: 'center' }); }
  else box.scrollTop = box.scrollHeight;
}
/* Drag the top edge of the output box to resize it; the height is remembered. */
{
  const out = $('output'), handle = $('out-resize');
  try { const h = +localStorage.getItem('slidex.outputHeight'); if (h > 28) out.style.height = h + 'px'; } catch { /* no storage */ }
  let drag = null;
  handle.addEventListener('mousedown', (e) => { drag = { y: e.clientY, h: out.offsetHeight }; handle.classList.add('drag'); e.preventDefault(); });
  addEventListener('mousemove', (e) => {
    if (!drag) return;
    const max = $('right').clientHeight - 140;               // keep room for the slide
    out.style.height = Math.min(max, Math.max(60, drag.h + drag.y - e.clientY)) + 'px';
  });
  addEventListener('mouseup', () => {
    if (!drag) return;
    drag = null; handle.classList.remove('drag');
    try { localStorage.setItem('slidex.outputHeight', out.offsetHeight); } catch { /* no storage */ }
    if (api && api.setPref) api.setPref('slidex.outputHeight', out.offsetHeight);
    renderPage().then(drawCursorBoxes);
  });
}
$('out-head').addEventListener('click', () => { $('output').classList.toggle('closed'); $('out-toggle').textContent = $('output').classList.contains('closed') ? '▸' : '▾'; renderPage().then(drawCursorBoxes); });

/* ---------------------------------------------------------- slide strip */
/* One thumbnail per frame (its last overlay step), drawn from the full-deck
 * PDF; redrawn only after Compile deck. */
/* ------------------------------------------------------- slide strip */
/* One thumbnail per frame, in the order of the code. The pictures come from
 * the last full build: each built frame is remembered by its source text (and
 * label), so a thumbnail follows its frame when frames move; a frame added or
 * changed since shows a placeholder until the next Compile deck. */
const strip = { doc: null, items: new Map(), byText: new Map(), byLabel: new Map(), pics: new Map(), drawn: 0 };

function frameText(f) {
  const doc = view.state.doc;
  if (f.start > doc.lines) return '';
  return doc.sliceString(doc.line(f.start).from, doc.line(Math.min(f.end, doc.lines)).to);
}

/* After a full build: load the deck PDF and remember which page shows which frame. */
async function renderStrip(reload = false) {
  if (!S.deckUrl || !S.pageFrames.length) { strip.doc = null; drawStrip(); return; }
  try {
    strip.doc = await pdfjsLib.getDocument({ url: S.deckUrl + (reload ? '?t=' + Date.now() : ''), isEvalSupported: false }).promise;
  } catch { strip.doc = null; drawStrip(); return; }
  const last = new Map();                       // key -> last page index of that frame
  S.pageFrames.forEach((k, i) => { if (k != null) last.set(k, i); });
  strip.byText.clear(); strip.byLabel.clear(); strip.pics.clear();
  for (const f of S.frames) {
    const pg = last.get(frameKeyOf(f));
    if (pg == null) continue;
    strip.byText.set(frameText(f), pg);
    if (f.label) strip.byLabel.set(f.label, pg);
  }
  drawStrip();
}

function stripPage(f) {
  const t = strip.byText.get(frameText(f));
  if (t != null) return t;
  return f.label && strip.byLabel.has(f.label) ? strip.byLabel.get(f.label) : null;
}

async function stripPic(pg, w) {                 // one rendering per page, copied into each thumbnail
  const k = pg + '@' + w;
  if (strip.pics.has(k)) return strip.pics.get(k);
  const pr = (async () => {
    const page = await strip.doc.getPage(pg + 1);
    const vp1 = page.getViewport({ scale: 1 });
    const dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: (w / vp1.width) * dpr });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    return c;
  })();
  strip.pics.set(k, pr);
  return pr;
}

/* Draw the strip from the frames as they are in the code now. */
async function drawStrip() {
  const box = $('strip');
  const gen = ++strip.drawn;
  box.innerHTML = '';
  strip.items.clear();
  addStripToolbar(box);
  if (!S.frames.length) { const empty = document.createElement('div'); empty.className = 'strip-empty'; empty.textContent = 'No slides yet. Add a blank slide to start.'; box.append(empty); return; }
  const w = Math.max(60, box.clientWidth - 18);
  const ratio = strip.doc ? null : 9 / 16;
  S.frames.forEach((f, i) => {
    for (const sec of (f.start <= view.state.doc.lines ? sectionsBefore(i) : []).filter((x, k, all) => !(x.appendix && all[k + 1]))) {
      const d = document.createElement('div');
      d.className = 'strip-section' + (sec.sub ? ' sub' : '');
      d.textContent = sec.title || '(section)';
      d.title = `\\${sec.sub ? 'sub' : ''}section on line ${sec.line}`;
      d.onclick = () => gotoLine(sec.line);
      d.ondragover = (e) => { if (strip.dragFrom == null) return; e.preventDefault(); clearDropMark(); d.classList.add('drop-into'); };
      d.ondragleave = () => d.classList.remove('drop-into');
      d.ondrop = (e) => {
        e.preventDefault();
        const from = strip.dragFrom; strip.dragFrom = null; clearDropMark();
        if (from != null) moveSlide(from, i, sec.line);          // at the start of this section
      };
      box.appendChild(d);
    }
    const item = document.createElement('div');
    item.className = 'thumb';
    item.dataset.index = i;
    item.draggable = true;
    item.tabIndex = 0; item.setAttribute('role', 'group');
    const slideName = f.title || (/^blank-slide(?:-|$)/.test(f.label || '') ? 'Blank slide' : f.label || 'Untitled slide');
    item.setAttribute('aria-label', `Slide ${i + 1}: ${slideName}`);
    const c = document.createElement('canvas');
    c.style.width = w + 'px';
    const cap = document.createElement('div');
    cap.className = 'cap';
    cap.textContent = `${i + 1}. ${slideName}`;
    cap.title = cap.textContent;
    const footer = document.createElement('div'); footer.className = 'thumb-footer';
    const controls = document.createElement('div'); controls.className = 'thumb-actions';
    for (const [action, label, icon] of [
      ['duplicate', 'Duplicate', '<rect x="8" y="8" width="11" height="12" rx="1"/><path d="M15 8V4H4v12h4"/>'],
      ['delete', 'Delete', '<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 10v8m4-8v8"/>'],
    ]) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'thumb-' + action;
      button.title = `${label} slide ${i + 1}`; button.setAttribute('aria-label', button.title);
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
      button.disabled = !!strip.busy;
      button.onmousedown = e => e.stopPropagation();
      button.ondragstart = e => { e.preventDefault(); e.stopPropagation(); };
      button.onclick = e => { e.preventDefault(); e.stopPropagation(); runStripAction(f, action); };
      controls.append(button);
    }
    footer.append(cap, controls); item.append(c, footer);
    item.onclick = () => gotoLine(f.bodyStart);
    item.onkeydown = e => { if (e.target === item && ['Enter', ' '].includes(e.key)) { e.preventDefault(); gotoLine(f.bodyStart); } };
    item.oncontextmenu = (e) => { e.preventDefault(); slideMenu(e.clientX, e.clientY, i); };
    item.ondragstart = (e) => { strip.dragFrom = i; item.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); };
    item.ondragend = () => { item.classList.remove('dragging'); clearDropMark(); };
    item.ondragover = (e) => {
      if (strip.dragFrom == null) return;
      e.preventDefault();
      const r = item.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      clearDropMark();
      item.classList.add(after ? 'drop-after' : 'drop-before');
      strip.dropAt = after ? { to: i + 1, afterLine: frameBlock(f).b } : { to: i, afterLine: null };   // after this slide, or before it
    };
    item.ondrop = (e) => {
      e.preventDefault();
      const from = strip.dragFrom, d = strip.dropAt;
      strip.dragFrom = null; clearDropMark();
      if (from == null || !d) return;
      if (d.afterLine != null ? d.to - 1 !== from : d.to !== from) moveSlide(from, d.to, d.afterLine);
    };
    box.appendChild(item);
    strip.items.set(frameKeyOf(f), { item, c, f });
  });
  addNewSlideButton(box);
  markStrip(S.frame);
  // which page each thumbnail shows, worked out now (the text may change while pictures render)
  const jobs = [...strip.items.values()].map(({ c, f }) => ({ c, f, pg: strip.doc ? stripPage(f) : null }));
  for (const { c, f, pg } of jobs) {                          // pictures after layout, top to bottom
    if (gen !== strip.drawn) return;
    if (pg == null) { placeholderThumb(c, f, w); continue; }
    const pic = await stripPic(pg, w);
    if (gen !== strip.drawn) return;
    c.width = pic.width; c.height = pic.height;
    c.getContext('2d').drawImage(pic, 0, 0);
  }
  void ratio;
}
function placeholderThumb(c, f, w) {
  const dpr = window.devicePixelRatio || 1;
  const h = Math.round(w * (S.preview && pv.h && pv.w ? pv.h / pv.w : 9 / 16));
  c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
  c.style.height = h + 'px';
  const g = c.getContext('2d');
  g.scale(dpr, dpr);
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  if (/^blank-slide(?:-|$)/.test(f.label || '')) return;
  g.fillStyle = '#8b919a'; g.font = '10px -apple-system, sans-serif';
  g.fillText((f.title || 'New slide').slice(0, 28), 6, 14);
  g.fillText('not built yet', 6, h - 8);
}
function clearDropMark() { for (const x of document.querySelectorAll('#strip .drop-before, #strip .drop-after, #strip .drop-into')) x.classList.remove('drop-before', 'drop-after', 'drop-into'); }
function addNewSlideButton(box) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'strip-new'; b.textContent = 'Slide layouts…';
  b.title = 'Add a slide using a predefined layout';
  b.onclick = (e) => {
    const r = b.getBoundingClientRect();
    const at = S.frame ? S.frames.findIndex((f) => f.start === S.frame.start) : S.frames.length - 1;
    layoutMenu(r.left, r.top, at);
  };
  box.appendChild(b);
  box.ondragover = (e) => { if (strip.dragFrom != null && e.target === box) { e.preventDefault(); clearDropMark(); strip.dropAt = { to: S.frames.length, afterLine: null }; } };
  box.ondrop = (e) => { if (e.target !== box) return; e.preventDefault(); const from = strip.dragFrom; strip.dragFrom = null; clearDropMark(); if (from != null && from !== S.frames.length - 1) moveSlide(from, S.frames.length); };
}

function addStripToolbar(box) {
  const toolbar = document.createElement('div'); toolbar.className = 'strip-toolbar';
  const button = document.createElement('button'); button.type = 'button'; button.className = 'strip-blank';
  button.textContent = '+ Blank slide'; button.title = 'Insert an empty slide after the selected slide';
  button.disabled = !!strip.busy;
  button.onclick = () => runStripAction(S.frame, 'blank');
  toolbar.append(button); box.append(toolbar);
}
async function runStripAction(frame, action) {
  if (strip.busy) return;
  strip.busy = true;
  for (const b of $('strip').querySelectorAll('button')) b.disabled = true;
  try {
    const source = view.state.doc.toString(), version = S.version;
    const snapshot = frame && frameText(frame);
    const frames = await api.parseFrames(source);
    if (version !== S.version) { status('The source changed. Select the slide again.', 'bad'); return; }
    applyFrames(frames);
    let i = frame ? frames.findIndex(f => frame.label ? f.label === frame.label : f.start === frame.start && frameText(f) === snapshot) : -1;
    if (frame && i < 0) { status('The slide changed. Select it again in the panel.', 'bad'); return; }
    if (action === 'blank') await newSlide(i, 'blank');
    else if (action === 'duplicate') await duplicateSlide(i);
    else if (action === 'delete') await deleteSlide(i);
  } catch (e) { status('Could not change the slides: ' + e.message, 'bad'); }
  finally { strip.busy = false; drawStrip(); }
}
function emptySlidePreview() {
  clearTimeout(liveTimer); clearTimeout(cursorTimer);
  S.frame = null; S.preview = null; S.sel = null; S.figs = []; S.cols = []; S.pendingMove = null;
  S.cache.clear(); drawFigs(null); colEl.hidden = true;
  view.dispatch({ effects: setFrame.of(null) });
  clearPreview('No slides yet. Click + Blank slide in the left panel.');
}
async function refreshSorterHistory() {
  const version = S.version;
  const frames = await api.parseFrames(view.state.doc.toString());
  if (version !== S.version) return;
  applyFrames(frames);
  if (!frames.length) emptySlidePreview();
  else if (!S.frame || !frames.some(f => f.start === S.frame.start && f.end === S.frame.end)) {
    S.frame = null;
    const next = frameAt(cursorLine()) || frames[0];
    gotoLine(next.bodyStart, false);
    clearTimeout(liveTimer);
    await switchFrame(next);
  }
}

function markStrip(f) {
  if (!f) return;
  const key = frameKeyOf(f);
  for (const [k, { item }] of strip.items) {
    item.classList.toggle('on', k === key);
    if (k === key) item.scrollIntoView({ block: 'nearest' });
  }
}

/* ---- slide sorter: move, duplicate, delete, new from a layout */
/* The structure lines between frame i-1 and frame i (\section, \subsection, \part, \appendix): {line, title}[]. */
function sectionsBefore(i) {
  const doc = view.state.doc;
  const from = i > 0 ? Math.min(S.frames[i - 1].end, doc.lines) + 1 : 1, to = Math.min(S.frames[i].start, doc.lines + 1) - 1;
  const out = [];
  for (let l = from; l <= to; l++) {
    const t = doc.line(l).text;
    const m = /^\s*\\(sub)?section\*?\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/.exec(t);
    if (m) out.push({ line: l, title: m[2], sub: !!m[1] });
    else if (/^\s*\\appendix\b/.test(t)) out.push({ line: l, title: 'Appendix', sub: false, appendix: true });
    else { const p = /^\s*\\part\*?\s*\{([^}]*)\}/.exec(t); if (p) out.push({ line: l, title: p[1], sub: false }); }
  }
  return out;
}
/* A frame's block: the frame, with the comment lines right above it. */
function frameBlock(f) {
  const doc = view.state.doc;
  let a = f.start;
  while (a > 1 && /^\s*%/.test(doc.line(a - 1).text)) a--;
  return { a, b: Math.min(f.end, doc.lines) };
}
function docLines() { return view.state.doc.toString().split('\n'); }
/* Cut the block's lines out of L (and one blank line next to it). */
function cutBlock(L, blk) {
  const out = L.slice(blk.a - 1, blk.b);
  let a = blk.a - 1, n = blk.b - blk.a + 1;
  if (L[a + n] !== undefined && !L[a + n].trim() && (a === 0 || !L[a - 1].trim())) n++;
  else if (a > 0 && !L[a - 1].trim() && (L[a + n] === undefined || !L[a + n].trim())) { a--; n++; }
  L.splice(a, n);
  return { out, at: a, removed: n };
}
/* Put block lines into L after line index `after` (-1: at the top of the frames), with blank lines around. */
function putBlock(L, idx, block) {
  const ins = [...block];
  if (L[idx - 1] !== undefined && L[idx - 1].trim()) ins.unshift('');
  if (L[idx] !== undefined && L[idx].trim()) ins.push('');
  L.splice(idx, 0, ...ins);
}
async function afterSorter(msg, focusFrameText) {
  const frames = await api.parseFrames(view.state.doc.toString());
  applyFrames(frames);
  drawStrip();
  const next = focusFrameText != null ? S.frames.find(x => frameText(x) === focusFrameText) : null;
  if (!frames.length) emptySlidePreview();
  else {
    const f = next || frameAt(cursorLine()) || frames[frames.length - 1];
    gotoLine(f.bodyStart, false);
    clearTimeout(liveTimer);
    await switchFrame(f);
  }
  status(msg + ' (Cmd-Z undoes it)');
}

/* Move frame i so that it ends up before the frame now at index `to` (S.frames.length: last). */
async function moveSlide(i, to, afterLine = null) {
  const f = S.frames[i];
  const text = frameText(f);
  const L = docLines();
  const blk = frameBlock(f);
  // where it goes, in the lines before the cut
  // directly before frame `to` (in its section), at the end, or right after a section line
  const dest = afterLine != null ? afterLine
    : to >= S.frames.length ? frameBlock(S.frames[S.frames.length - 1]).b : frameBlock(S.frames[to]).a - 1;
  const cut = cutBlock(L, blk);
  let idx = to >= S.frames.length ? dest : dest;            // a line index (0-based) to insert at
  if (idx > blk.a - 1) idx -= cut.removed;
  putBlock(L, idx, cut.out);
  replaceAll(L.join('\n'), 'sorter');
  await afterSorter(afterLine != null ? `Moved slide ${i + 1} into a section` : `Moved slide ${i + 1} to position ${to > i ? to : to + 1}`, text);
}

async function duplicateSlide(i) {
  const f = S.frames[i];
  if (!f) return;
  const blk = frameBlock(f);
  const L = docLines();
  const copy = SlideXSlideSource.duplicate(L.slice(blk.a - 1, blk.b), f.start - blk.a, f.label, S.frames.map(x => x.label), view.state.doc.toString());
  putBlock(L, blk.b, copy);
  replaceAll(L.join('\n'), 'sorter');
  await afterSorter(`Duplicated slide ${i + 1}`, copy.slice(f.start - blk.a).join('\n'));
}
async function deleteSlide(i) {
  if (!S.frames[i]) return;
  const L = docLines();
  cutBlock(L, frameBlock(S.frames[i]));
  replaceAll(L.join('\n'), 'sorter');
  await afterSorter(`Deleted slide ${i + 1}`);
}

/* New frames are written like the deck's own (\begin{frame}, \begin{sframe},
 * a frame macro like \cframe{...}{...}{...}). */
const LAYOUTS = [
  ['bullets', 'Title and bullets'], ['twocol', 'Two columns'], ['figure', 'Figure with caption'],
  ['title', 'Title only'], ['image', 'Full-slide image'], ['section', 'Section divider'], ['blank', 'Blank'],
];
function frameStyle() {
  const n = new Map();
  for (const f of S.frames) { const k = f.kind + ':' + f.name; n.set(k, (n.get(k) || 0) + 1); }
  const top = [...n].sort((a, b) => b[1] - a[1])[0];
  const [kind, name] = top ? top[0].split(':') : ['env', 'frame'];
  return { kind, name: name === 'sbackup' || name === 'appendixframe' ? 'frame' : name, plainEnv: kind === 'env' && (name === 'frame' || name === 'sbackup' || name === 'appendixframe') };
}
function layoutBody(id, ind) {
  const ph = (w, h, cap) => [`${ind}\\centering`, `${ind}{\\color{black!12}\\rule{${w}}{${h}}}\\\\[1mm]`, `${ind}{\\small ${cap}}`];
  switch (id) {
    case 'bullets': return [`${ind}\\begin{itemize}`, `${ind}\t\\item First point`, `${ind}\t\\item Second point`, `${ind}\t\\item Third point`, `${ind}\\end{itemize}`];
    case 'twocol': return [`${ind}\\begin{columns}[c]`, `${ind}\t\\column{0.48\\linewidth}`, `${ind}\t\\begin{itemize}`, `${ind}\t\t\\item A point`, `${ind}\t\t\\item Another point`, `${ind}\t\\end{itemize}`,
      `${ind}\t\\column{0.48\\linewidth}\\centering`, `${ind}\t{\\color{black!12}\\rule{0.9\\linewidth}{0.6\\linewidth}}\\\\[1mm]`, `${ind}\t{\\small A figure: drop an image on the editor}`, `${ind}\\end{columns}`];
    case 'figure': return ph('0.7\\linewidth', '0.39\\linewidth', 'Caption: drop an image on the editor to replace the grey box');
    case 'image': return [`${ind}\\begin{tikzpicture}[remember picture, overlay]`, `${ind}\t\\node at (current page.center) {{\\color{black!12}\\rule{\\paperwidth}{\\paperheight}}};`, `${ind}\\end{tikzpicture}`];
    case 'section': return [`${ind}\\sectionpage`];
    case 'title': return [`${ind}% content goes here`];
    default: return [`${ind}`];
  }
}
function newFrameLines(id) {
  if (id === 'blank') return SlideXSlideSource.blank(S.frames.map(f => f.label));
  const st = frameStyle();
  const title = id === 'section' || id === 'image' ? '' : 'New slide';
  const opts = id === 'image' ? 'plain' : '';
  let label = null;
  if (!st.plainEnv) { const used = new Set(S.frames.map((f) => f.label)); let n = S.frames.length + 1; while (used.has('slide' + n)) n++; label = 'slide' + n; }
  const optStr = [label ? `label=${label}` : '', opts].filter(Boolean).join(',');
  const body = layoutBody(id, '\t');
  let head, tail;
  if (st.plainEnv) { head = `\\begin{frame}${optStr ? `[${optStr}]` : ''}${title ? `{${title}}` : ''}`; tail = '\\end{frame}'; }
  else if (st.kind === 'env') { head = `\\begin{${st.name}}{${optStr}}{${title}}`; tail = `\\end{${st.name}}`; }
  else { head = `\\${st.name}{${optStr}}{${title}}{`; tail = '}'; }
  const out = [head, ...body, tail];
  if (id === 'section') out.unshift('\\section{New section}', '');
  return out;
}
async function newSlide(after, id) {
  const L = docLines();
  if (id === 'image' && !/\\usepackage(\[[^\]]*\])?\{[^}]*\btikz\b/.test(view.state.doc.toString())) {   // the layout uses TikZ
    const d = L.findIndex((l) => /\\begin\{document\}/.test(l));
    if (d > 0) { L.splice(d, 0, '\\usepackage{tikz}'); }
  }
  const idx = after >= 0 && S.frames[after] ? frameBlock(S.frames[after]).b : (S.frames.length ? frameBlock(S.frames[S.frames.length - 1]).b : L.findIndex((l) => /\\begin\{document\}/.test(l)) + 1);
  const block = newFrameLines(id);
  putBlock(L, idx, block);
  replaceAll(L.join('\n'), 'sorter');
  const head = block[block[0].startsWith('\\section') ? 2 : 0];
  await afterSorter(`New slide: ${LAYOUTS.find(x => x[0] === id)[1]}`, block.slice(block[0].startsWith('\\section') ? 2 : 0).join('\n'));
  const f = S.frames.find((x, k) => k > after && view.state.doc.line(x.start).text.trim() === head.trim());
  if (f && id !== 'blank') {
    gotoLine(f.start);
    const line = view.state.doc.line(f.start), title = line.text.indexOf('New slide');
    if (title >= 0) view.dispatch({ selection: { anchor: line.from + title, head: line.from + title + 9 } });
  } else if (f) gotoLine(Math.min(f.start + 1, f.end), false);

}
function layoutMenu(x, y, after) {
  showMenu(x, y, LAYOUTS.map(([id, name]) => ({ label: `New slide: ${name}`, run: () => newSlide(after, id) })));
}
function slideMenu(x, y, i) {
  showMenu(x, y, [
    { label: 'Duplicate', run: () => runStripAction(S.frames[i], 'duplicate') },
    { label: 'Delete', run: () => runStripAction(S.frames[i], 'delete') },
    ...(i > 0 ? [{ label: 'Move up', run: () => moveSlide(i, i - 1) }] : []),
    ...(i < S.frames.length - 1 ? [{ label: 'Move down', run: () => moveSlide(i, i + 2) }] : []),
    ...LAYOUTS.map(([id, name]) => ({ label: `New slide after: ${name}`, run: () => newSlide(i, id) })),
  ]);
}

function applyFrames(frames) {
  if (!frames) return;
  const changed = !S.frames || S.frames.length !== frames.length || S.frames.some((f, i) => f.start !== frames[i].start || f.end !== frames[i].end || f.label !== frames[i].label);
  S.frames = frames;
  fillFramePicker();
  if (changed && view) drawStrip();
  const f = frameAt(cursorLine());
  if (f) $('framepick').value = f.index;
}

function showErrors(errs) {
  S.errors = errs;
  const box = $('errors');
  box.innerHTML = '';
  box.hidden = !errs.length;
  for (const e of errs) {
    const d = document.createElement('div');
    d.textContent = (e.line ? `line ${e.line}: ` : '') + e.message;
    if (e.line) d.onclick = () => gotoLine(e.line);
    box.appendChild(d);
  }
  view.dispatch({ effects: setErrors.of(errs.filter((e) => e.line).map((e) => e.line)) });
}

/* ------------------------------------------------------------ preview */
const pv = { doc: null, url: null, scale: 1, w: 0, h: 0 };

function clearPreview(msg) {
  $('pagewrap').hidden = true;
  $('placeholder').hidden = false;
  $('placeholder').textContent = msg;
  $('pages').innerHTML = '';
}

async function showPreview(p) {
  S.preview = p;
  if (pv.url !== p.url) {
    pv.doc = await pdfjsLib.getDocument({ url: p.url, isEvalSupported: false }).promise;
    pv.url = p.url;
  }
  p.pages = pv.doc.numPages;
  p.page = Math.min(p.page || 1, p.pages);
  const tabs = $('pages');
  tabs.innerHTML = '';
  if (p.pages > 1) {
    const l = document.createElement('span'); l.className = 'label'; l.textContent = 'Overlay step'; tabs.appendChild(l);
    for (let i = 1; i <= p.pages; i++) {
      const b = document.createElement('button');
      b.textContent = i;
      b.className = i === p.page ? 'on' : '';
      b.onclick = () => { p.page = i; showPreview(p); };
      tabs.appendChild(b);
    }
  }
  await renderPage();
  $('placeholder').hidden = true;
  $('pagewrap').hidden = false;
  drawCursorBoxes();
  S.figsReady = findFigures();
}

async function renderPage() {
  const p = S.preview;
  if (!p || !pv.doc) return;
  const page = await pv.doc.getPage(p.page);
  const vp1 = page.getViewport({ scale: 1 });
  const box = $('preview');
  const s = Math.min((box.clientWidth - 24) / vp1.width, (box.clientHeight - 24) / vp1.height);
  pv.scale = s; pv.w = vp1.width; pv.h = vp1.height;
  const dpr = window.devicePixelRatio || 1;
  const vp = page.getViewport({ scale: s * dpr });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  const cv = $('pagecanvas');
  cv.width = c.width; cv.height = c.height;
  cv.getContext('2d').drawImage(c, 0, 0);
  const W = vp1.width * s, H = vp1.height * s;
  Object.assign($('pagewrap').style, { width: W + 'px', height: H + 'px',
    left: (box.clientWidth - W) / 2 + 'px', top: (box.clientHeight - H) / 2 + 'px' });
}

function drawBoxes(cls, boxes) {
  const marks = $('marks');
  for (const el of [...marks.querySelectorAll('.' + cls)]) el.remove();
  if (!S.preview) return;
  for (const b of boxes) {
    if (b.page !== S.preview.page) continue;
    const d = document.createElement('div');
    d.className = 'box ' + cls;
    Object.assign(d.style, { left: b.x * pv.scale - 1 + 'px', top: b.y * pv.scale - 1 + 'px',
      width: b.w * pv.scale + 2 + 'px', height: b.h * pv.scale + 2 + 'px' });
    marks.appendChild(d);
  }
}

async function drawCursorBoxes() {
  if (!S.preview || S.stale) { drawBoxes('cursor', []); return; }
  const boxes = await api.boxesForLine(cursorLine());
  drawBoxes('cursor', boxes || []);
}

/* Hover: source line under the pointer, highlighted in the code. */
let hoverBusy = false, hoverNext = null;
$('preview').addEventListener('mousemove', (e) => {
  if (!S.preview || S.stale) return;
  const r = $('pagewrap').getBoundingClientRect();
  const x = (e.clientX - r.left) / pv.scale, y = (e.clientY - r.top) / pv.scale;
  if (x < 0 || y < 0 || x > pv.w || y > pv.h) { markHover(null); drawBoxes('hover', []); return; }
  hoverNext = { page: S.preview.page, x, y };
  if (!hoverBusy) hoverLoop();
});
$('preview').addEventListener('mouseleave', () => { hoverNext = null; markHover(null); drawBoxes('hover', []); });
async function hoverLoop() {
  hoverBusy = true;
  while (hoverNext) {
    const q = hoverNext; hoverNext = null;
    const hit = await api.lineAt(q.page, q.x, q.y);
    markHover(hit ? hit.line : null);
    drawBoxes('hover', hit && hit.exact ? (await api.boxesForLine(hit.line)) || [] : []);
  }
  hoverBusy = false;
}
/* --------------------------------------------------------- list Enter */
/* Enter at the end of an \item line starts a new \item at the same indent;
 * Enter on an empty \item ends the list (the empty item is removed). */
function itemEnter(v) {
  const sel = v.state.selection.main;
  if (!sel.empty) return false;
  const line = v.state.doc.lineAt(sel.head);
  if (sel.head !== line.to) return false;
  const m = /^(\s*)\\item\b(\[[^\]]*\])?\s*(.*)$/.exec(line.text);
  if (!m) return false;
  if (!m[3].trim() && !m[2]) {                                    // empty item: end the list
    v.dispatch({ changes: { from: line.from, to: line.to, insert: m[1].replace(/\t$|    $/, '') }, selection: { anchor: line.from + m[1].replace(/\t$|    $/, '').length } });
    return true;
  }
  const ins = '\n' + m[1] + '\\item ';
  v.dispatch({ changes: { from: sel.head, insert: ins }, selection: { anchor: sel.head + ins.length }, scrollIntoView: true });
  return true;
}

/* ------------------------------------------------------- media drop-in */
/* Files dropped on the code or the preview: copied into ./figures/
 * (GIFs and frame folders become mp4 with a poster), and a line inserted. */
/* items: [{name, path}] (from dropped File objects, see toItems). */
function toItems(fileList) { return [...fileList].map((f) => ({ name: f.name, path: window.slidexEditor.pathForFile(f) })).filter((i) => i.path); }

async function dropFiles(items, atLine) {
  for (const file of items) {
    const p = file.path;
    status(`Adding ${file.name}…`);
    const r = await api.importMedia(p);
    if (r.error) { status(r.error, 'bad'); continue; }
    const doc = view.state.doc;
    const line = doc.line(atLine || cursorLine());
    const indent = /^\s*/.exec(line.text)[0];
    const snippet = r.kind === 'movie' ? `\\slidemovie[width=0.8\\linewidth]{${r.rel}}` : `\\includegraphics[width=0.8\\linewidth]{${r.rel}}`;
    const changes = [{ from: line.to, insert: '\n' + indent + snippet }];
    const text = doc.toString();
    const bd = text.indexOf('\\begin{document}');
    if (r.kind === 'movie' && bd > 0 && !/\\usepackage(\[[^\]]*\])?\{[^}]*slidemovie/.test(text.slice(0, bd))) {
      changes.push({ from: bd, insert: '\\usepackage{slidemovie}  % movies that play in SlideX\n' });
      r.notes.push('added \\usepackage{slidemovie}');
    }
    view.dispatch({ changes, selection: { anchor: line.to + 1 + indent.length + snippet.length }, userEvent: 'slidex.drop' });
    atLine = (atLine || cursorLine()) + 1;
    status(`Added ${r.rel}` + (r.notes.length ? ' · ' + r.notes.join(', ') : ''), 'good');
  }
  refreshInfo();
  view.focus();
}
for (const el of [$('preview')]) {
  el.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); el.classList.add('drop'); } });
  el.addEventListener('dragleave', () => el.classList.remove('drop'));
  el.addEventListener('drop', (e) => { e.preventDefault(); el.classList.remove('drop'); dropFiles(toItems(e.dataTransfer.files), null); });
}

/* ------------------------------------------------ figures: resize handles */
/* Figures and movies on the shown page: one per source line holding
 * \includegraphics or \slidemovie, located with SyncTeX. */
const FIG_RE = /\\(includegraphics|slidemovie)\s*(?:\[([^\]]*)\])?\s*\{/;
S.figs = [];

/* Where images and included PDFs are drawn on the preview page (page points
 * from the top-left), from pdf.js's operator list. */
async function pageImages() {
  const key = pv.url + '#' + S.preview.page;
  if (pv.imgs && pv.imgs.key === key) return pv.imgs.list;
  const list = [];
  try {
    const page = await pv.doc.getPage(S.preview.page);
    const vp = page.getViewport({ scale: 1 });
    const ops = await page.getOperatorList();
    const O = pdfjsLib.OPS;
    const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
    const rectOf = (m, bb = [0, 0, 1, 1]) => {
      const pts = [[bb[0], bb[1]], [bb[2], bb[1]], [bb[0], bb[3]], [bb[2], bb[3]]]
        .map(([x, y]) => vp.convertToViewportPoint(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]));
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    };
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i], a = ops.argsArray[i];
      if (fn === O.save) stack.push(ctm);
      else if (fn === O.restore) ctm = stack.pop() || ctm;
      else if (fn === O.transform) ctm = mul(ctm, a);
      else if (fn === O.paintImageXObject || fn === O.paintInlineImageXObject || fn === O.paintImageMaskXObject) list.push(rectOf(ctm));
      else if (fn === O.paintFormXObjectBegin) {
        stack.push(ctm);
        if (a[0]) ctm = mul(ctm, a[0]);
        if (a[1]) { const r = rectOf(ctm, a[1]); if (r.w > 8 && r.h > 8) list.push(r); }
      } else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    }
  } catch { /* no operator list: keep SyncTeX's boxes */ }
  pv.imgs = { key, list };
  return list;
}

/* SyncTeX's box for a figure can be the whole argument it sits in (a box in
 * \visible{...}): use the drawn image it holds, when one fills it poorly. */
function snapToImage(b, imgs) {
  const area = (r) => r.w * r.h;
  const overlap = (r, q) => Math.max(0, Math.min(r.x + r.w, q.x + q.w) - Math.max(r.x, q.x)) * Math.max(0, Math.min(r.y + r.h, q.y + q.h) - Math.max(r.y, q.y));
  let best = null, bo = 0;
  for (const im of imgs) { const o = overlap(b, im); if (o > bo && o > 0.6 * area(im)) { bo = o; best = im; } }
  if (!best || area(best) > 0.8 * area(b)) return b;
  return { ...b, x: best.x, y: best.y, w: best.w, h: best.h };
}

async function findFigures() {
  S.figs = [];
  drawFigs(null);
  if (!S.preview || S.stale || !S.frame) return;
  const doc = view.state.doc;
  const figs = [];
  for (let l = S.frame.start; l <= Math.min(S.frame.end, doc.lines); l++) {
    if (!FIG_RE.test(doc.line(l).text) || /^\s*%/.test(doc.line(l).text)) continue;
    const boxes = ((await api.boxesForLine(l)) || []).filter((b) => b.page === S.preview.page);
    if (!boxes.length) continue;
    const b = snapToImage(boxes.reduce((a, c) => (c.w * c.h > a.w * a.h ? c : a)), await pageImages());
    if (b.w < 4 || b.h < 4) continue;
    figs.push({ kind: 'figure', line: l, box: b });
  }
  S.figs = figs.concat(await findBoxes());
  await findMovables();
}

/* ------------------------------------------------ boxes: resize handles */
/* tcolorbox environments, and calls of the deck's own box macros (any
 * \newcommand whose definition draws a tcolorbox, e.g. \keybox). SyncTeX
 * records only the text inside a box, so the box is found from the union of
 * its content, widened outward to the frame line drawn on the page. */
function unionOf(boxes) {
  if (!boxes.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of boxes) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* The content of a box: every record of its lines, minus records that
 * enclose other records (e.g. a \makebox wrapped around the box). */
async function contentBox(l0, l1, maxW = Infinity) {
  const all = [];
  for (let l = l0; l <= l1; l++) {
    for (const b of (await api.boxesForLine(l)) || []) if (b.page === S.preview.page && b.w > 0 && b.h > 0 && b.w <= maxW) all.push(b);
  }
  const holds = (a, b) => a !== b && b.x >= a.x - 0.5 && b.y >= a.y - 0.5 && b.x + b.w <= a.x + a.w + 0.5 && b.y + b.h <= a.y + a.h + 0.5
    && (b.w < a.w - 1 || b.h < a.h - 1);
  return unionOf(all.filter((a) => !all.some((b) => holds(a, b))));
}

/* Walk outward from the content to the first dark pixel row/column (the
 * box's frame), within 22 bp; otherwise pad by the usual inner margin. */
function toFrame(u) {
  const cv = $('pagecanvas');
  const k = cv.width / pv.w;                          // device px per bp
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const dark = (x, y) => {
    if (x < 0 || y < 0 || x >= cv.width || y >= cv.height) return false;
    const d = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
    return 0.299 * d[0] + 0.587 * d[1] + 0.114 * d[2] < 190;
  };
  const reach = 22 * k, pad = 5;
  const scan = (x, y, dx, dy) => {               // returns distance in bp to the frame, or null
    for (let t = 2; t <= reach; t++) if (dark(x + dx * t, y + dy * t)) return t / k;
    return null;
  };
  const cx = (u.x + u.w / 2) * k, cy = (u.y + u.h / 2) * k;
  const L = scan(u.x * k, cy, -1, 0), R = scan((u.x + u.w) * k, cy, 1, 0);
  const T = scan(cx, u.y * k, 0, -1), B = scan(cx, (u.y + u.h) * k, 0, 1);
  if (L == null && R == null) {
    // No frame outside: the records are a wrapper around the box (e.g. the
    // \makebox of a resized \keybox). Look inward from its edges instead.
    const inward = (x, y, dx, dy, max) => { for (let t = 0; t <= max; t++) if (dark(x + dx * t, y + dy * t)) return t / k; return null; };
    const maxX = u.w * k * 0.45, maxY = u.h * k * 0.45;
    const l = inward(u.x * k, cy, 1, 0, maxX), r = inward((u.x + u.w) * k - 1, cy, -1, 0, maxX);
    const t = inward(cx, u.y * k, 0, 1, maxY), b = inward(cx, (u.y + u.h) * k - 1, 0, -1, maxY);
    if (l != null && r != null) {
      return { x: u.x + l, y: u.y + (t ?? 0), w: u.w - l - r, h: u.h - (t ?? 0) - (b ?? 0) };
    }
  }
  return { x: u.x - (L ?? pad), y: u.y - (T ?? pad), w: u.w + (L ?? pad) + (R ?? pad), h: u.h + (T ?? pad) + (B ?? pad) };
}

function matchClose(text, open) {                  // index of the } closing the { at text[open]
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '%') { const nl = text.indexOf('\n', i); if (nl < 0) return -1; i = nl; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

async function findBoxes() {
  const doc = view.state.doc;
  const out = [];
  const last = Math.min(S.frame.end, doc.lines);
  // tcolorbox environments
  for (let l = S.frame.start; l <= last; l++) {
    const t = doc.line(l).text;
    if (/^\s*%/.test(t) || !/\\begin\{tcolorbox\}/.test(t)) continue;
    let depth = 0, end = null;
    for (let k = l; k <= last; k++) {
      const tk = doc.line(k).text;
      depth += (tk.match(/\\begin\{tcolorbox\}/g) || []).length - (tk.match(/\\end\{tcolorbox\}/g) || []).length;
      if (depth <= 0) { end = k; break; }
    }
    if (!end) continue;
    const u = await contentBox(end === l ? l : l + 1, end === l ? end : end - 1);
    if (u) out.push({ kind: 'tcolorbox', line: l, end, box: toFrame(u) });
  }
  // the deck's box macros
  const names = ((S.info && S.info.commands) || []).filter((c) => c.box).map((c) => c.name);
  if (names.length) {
    const text = doc.toString();
    const from = doc.line(S.frame.start).from, to = doc.line(last).to;
    const re = new RegExp('\\\\(' + names.join('|') + ')\\s*\\{', 'g');
    re.lastIndex = from;
    let m;
    while ((m = re.exec(text)) && m.index < to) {
      const lineNo = doc.lineAt(m.index).number;
      if (/^\s*%/.test(doc.line(lineNo).text)) continue;
      const close = matchClose(text, m.index + m[0].length - 1);
      if (close < 0) continue;
      const u = await contentBox(lineNo, doc.lineAt(close).number);
      if (u) out.push({ kind: 'macrobox', name: m[1], line: lineNo, at: m.index, close, box: toFrame(u) });
    }
  }
  return out;
}

function figAt(x, y) {          // smallest figure box containing the point (bp)
  let best = null;
  for (const f of S.figs) {
    const b = f.box;
    if ((!f.hitTest || f.hitTest(x, y)) && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h && (!best || b.w * b.h < best.box.w * best.box.h)) best = f;
  }
  return best;
}

const figEl = document.createElement('div'); figEl.className = 'fig-outline'; figEl.hidden = true;
const handleEl = document.createElement('div'); handleEl.className = 'fig-handle'; handleEl.title = 'Drag to resize';
const ghostEl = document.createElement('div'); ghostEl.className = 'fig-ghost'; ghostEl.hidden = true;
const ratioEl = document.createElement('div'); ratioEl.className = 'fig-ratio';
const deletePreviewEl = document.createElement('button');
deletePreviewEl.type = 'button'; deletePreviewEl.className = 'fig-delete'; deletePreviewEl.hidden = true;
deletePreviewEl.title = 'Delete selected element (Delete / Backspace; Cmd-Z undoes)';
deletePreviewEl.setAttribute('aria-label', 'Delete selected element');
deletePreviewEl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 10v8m4-8v8"/></svg>';
deletePreviewEl.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
deletePreviewEl.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); deleteSelectedPreview(); });
figEl.append(handleEl, deletePreviewEl); ghostEl.appendChild(ratioEl);
$('pagewrap').append(figEl, ghostEl);

function placeBox(el, b) {
  Object.assign(el.style, { left: b.x * pv.scale + 'px', top: b.y * pv.scale + 'px', width: b.w * pv.scale + 'px', height: b.h * pv.scale + 'px' });
}
function drawFigs(f) {
  if (f && !f.box) f = null;                 // a selection waiting for the next compile to find it again
  S.figHover = f;
  figEl.hidden = !f;
  deletePreviewEl.hidden = !f || f !== S.sel || !previewDeletion(f);
  if (f) {
    placeBox(figEl, f.box);
    figEl.classList.toggle('boxmode', f.kind !== 'figure' && !f.noResize);
    figEl.classList.toggle('movemode', !!f.noResize);
    figEl.classList.toggle('selected', f === S.sel);
    handleEl.hidden = !!f.noResize;
    if (typeof moveEl !== 'undefined') {
      moveEl.hidden = !f.move;
      moveEl.classList.toggle('vertical', !!f.move && f.move.kind === 'vspace');
    }
  }
}

// Only a selection made against the current compiled source may delete anything.
function previewDeletion(f) {
  if (!f || f.noDelete || S.stale || S.deleteVersion !== S.version || !S.frame || f.line <= S.frame.start || f.line >= S.frame.end) return null;
  try { return SlideXPreviewSource.changes(view.state.doc.toString(), f); } catch { return null; }
}
function selectPreview(f) {
  S.sel = f; S.deleteVersion = S.version;
  $('preview').focus({ preventScroll: true });
  drawFigs(f);
  if (f && previewDeletion(f)) status('Selected element: Delete / Backspace removes it; Cmd-Z undoes.');
}
function deleteSelectedPreview() {
  const changes = previewDeletion(S.sel);
  if (!changes) { status('Select an element in the current preview. Complex elements can be edited in the source.', 'bad'); return; }
  S.sel = null; S.pendingMove = null; drawFigs(null);
  edit(changes, 'deleteElement');
  itemsStale();
  $('preview').focus({ preventScroll: true });
  status('Element deleted from LaTeX source (Cmd-Z undoes it).', 'good');
}
$('preview').tabIndex = 0;
$('preview').setAttribute('role', 'region');
$('preview').setAttribute('aria-label', 'Slide preview');
addEventListener('keydown', e => {
  if (!['Delete', 'Backspace'].includes(e.key) || e.metaKey || e.ctrlKey || !S.sel) return;
  if (view.hasFocus || !popEl.hidden || document.querySelector('dialog[open]') || !e.target.closest('#preview') || e.target.closest('input,textarea,[contenteditable=true]')) return;
  e.preventDefault(); e.stopPropagation(); deleteSelectedPreview();
});

let figDrag = null;
handleEl.addEventListener('mousedown', (e) => {
  if (!S.figHover) return;
  e.preventDefault(); e.stopPropagation();
  figDrag = { f: S.figHover, x0: e.clientX, y0: e.clientY, ratio: 1 };
  ghostEl.hidden = false;
  placeBox(ghostEl, figDrag.f.box);
});
addEventListener('mousemove', (e) => {
  if (!figDrag) return;
  const b = figDrag.f.box;
  const rx = (b.w * pv.scale + (e.clientX - figDrag.x0)) / (b.w * pv.scale);
  const ry = (b.h * pv.scale + (e.clientY - figDrag.y0)) / (b.h * pv.scale);
  const isBox = figDrag.f.kind !== 'figure';                 // boxes: width only (height follows the content)
  const ratio = Math.max(0.1, Math.min(5, isBox || Math.abs(rx - 1) > Math.abs(ry - 1) ? rx : ry));   // figures keep their aspect
  figDrag.ratio = ratio;
  placeBox(ghostEl, { x: b.x, y: b.y, w: b.w * ratio, h: isBox ? b.h : b.h * ratio });
  ratioEl.textContent = '×' + ratio.toFixed(2);
});
addEventListener('mouseup', () => {
  if (!figDrag) return;
  const d = figDrag; figDrag = null;
  ghostEl.hidden = true;
  if (Math.abs(d.ratio - 1) > 0.01) {
    if (d.f.kind === 'tcolorbox') resizeTcolorbox(d.f, d.ratio);
    else if (d.f.kind === 'macrobox') resizeMacroBox(d.f, d.ratio);
    else resizeFigure(d.f, d.ratio);
  }
});

/* Scale a length like 0.68\linewidth, 30.92mm, {.5\textwidth} or \linewidth. */
function scaleLength(v, ratio) {
  const m = /^(\s*\{?\s*)([0-9]*\.?[0-9]+)?(\s*)(.*?)(\s*\}?\s*)$/.exec(v);
  if (!m) return v;
  const num = m[2] ? parseFloat(m[2]) : 1;
  const unit = m[4];
  const n = num * ratio;
  const digits = /^\\/.test(unit) ? 2 : /^(pt|bp|px)$/.test(unit) ? 0 : 1;
  let str = n.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return m[1] + str + m[3] + unit + m[5];
}

function splitOpts(s) {          // split at top-level commas
  const out = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '{') depth++; else if (ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function resizeFigure(f, ratio) {
  const line = view.state.doc.line(f.line);
  const m = FIG_RE.exec(line.text);
  if (!m) return;
  const opts = m[2] != null ? splitOpts(m[2]) : [];
  let sized = false;
  const next = opts.map((o) => {
    const kv = /^(\s*)(width|height|scale)(\s*=\s*)(.*)$/.exec(o);
    if (!kv) return o;
    sized = true;
    return kv[1] + kv[2] + kv[3] + scaleLength(kv[4], ratio);
  });
  if (!sized) next.unshift(`width=${Math.round(f.box.w * ratio)}bp`);
  const optStr = '[' + next.join(',').replace(/^,/, '') + ']';
  const start = line.from + m.index;
  const head = '\\' + m[1];
  const oldEnd = start + m[0].length - 1;                      // up to the {
  edit({ from: start, to: oldEnd, insert: head + optStr }, 'resize'); itemsStale();
  status(`Resized ×${ratio.toFixed(2)} (line ${f.line})`);
}

/* \begin{tcolorbox}[..., width=...]: scale width, or add width=<r>\linewidth. */
function resizeTcolorbox(f, ratio) {
  const line = view.state.doc.line(f.line);
  const m = /\\begin\{tcolorbox\}\s*(?:\[([^\]]*)\])?/.exec(line.text);
  if (!m) return;
  const opts = m[1] != null ? splitOpts(m[1]) : [];
  let sized = false;
  const next = opts.map((o) => {
    const kv = /^(\s*)(width)(\s*=\s*)(.*)$/.exec(o);
    if (!kv) return o;
    sized = true;
    return kv[1] + kv[2] + kv[3] + scaleLength(kv[4], ratio);
  });
  if (!sized) next.push(`width=${ratio.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}\\linewidth`);
  const start = line.from + m.index;
  edit({ from: start, to: start + m[0].length, insert: '\\begin{tcolorbox}[' + next.join(',').replace(/^,/, '') + ']' }, 'resize'); itemsStale();
  status(`Box width ×${ratio.toFixed(2)} (line ${f.line})`);
}

/* A box macro sized by \linewidth (e.g. \keybox): put this use in a centred
 * minipage of the new width; resizing again rescales that minipage. */
const WRAP_RE = /\\makebox\[\\linewidth\]\{\\begin\{minipage\}\{([^}]*)\}\s*$/;
function resizeMacroBox(f, ratio) {
  const doc = view.state.doc;
  const text = doc.toString();
  const before = text.slice(Math.max(0, f.at - 120), f.at);
  const w = WRAP_RE.exec(before);
  if (w) {
    const valFrom = f.at - before.length + w.index + w[0].indexOf('{', w[0].indexOf('minipage}')) + 1;
    edit({ from: valFrom, to: valFrom + w[1].length, insert: scaleLength(w[1], ratio) }, 'resize');
  } else {
    const width = `${ratio.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}\\linewidth`;
    edit([
      { from: f.at, insert: `\\makebox[\\linewidth]{\\begin{minipage}{${width}}` },
      { from: f.close + 1, insert: '\\end{minipage}}' },
    ], 'resize');
  }
  itemsStale();
  status(`\\${f.name} width ×${ratio.toFixed(2)} (line ${f.line})`);
}


/* ------------------------------------------------------ repositioning */
/* Level 1: move what the source already positions, in its own units.
 *   - TikZ nodes placed `at (x,y)` and textpos blocks: drag anywhere; the
 *     coordinates are rewritten (units from the one-slide build's probes).
 *   - Other figures and boxes: drag up or down; a \vspace before them is
 *     added or changed: a \\par\\vspace above and the same space taken away below.
 *   - Column dividers: drag to rebalance the two \column widths.
 *   - Arrow keys move the selected item (click selects; Shift: 5 mm, Alt: 0.25 mm). */
const PT = { pt: 1, bp: 72.27 / 72, mm: 72.27 / 25.4, cm: 72.27 / 2.54, in: 72.27, pc: 12, dd: 1238 / 1157, cc: 12 * 1238 / 1157 };
const BP2PT = 72.27 / 72;
function fmtNum(v, dec) { const s = v.toFixed(dec).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''); return s === '-0' ? '0' : s; }
function decimalsOf(str) { const m = /\.(\d+)/.exec(str); return m ? m[1].length : 0; }
function unitDec(unit) { return unit == null ? 3 : unit === '' ? 2 : /^(cm|in)$/.test(unit) ? 2 : 1; }   // about 0.3 mm or better
function probes() { return (S.preview && S.preview.probes) || { units: {}, lw: {}, tp: {} }; }

/* the span of a balanced (...) starting at text[i] === '(' */
function parenEnd(text, i) {
  let d = 0;
  for (let k = i; k < text.length; k++) {
    const c = text[k];
    if (c === '(' || c === '[' || c === '{') d++;
    else if ((c === ')' || c === ']' || c === '}') && --d === 0) return k;
  }
  return -1;
}

/* A node's `at (...)` on its line, and where its content ends. */
function nodeAt(line) {
  const doc = view.state.doc, L = doc.line(line), text = doc.toString();
  const m = /\\node\b[^;]*?\bat\s*\(/.exec(L.text);
  if (!m) return null;
  const open = L.from + m.index + m[0].length - 1;
  const close = parenEnd(text, open);
  if (close < 0) return null;
  let k = close + 1;
  while (/\s/.test(text[k] || '')) k++;
  const cEnd = text[k] === '{' ? matchClose(text, k) : -1;
  return { from: open + 1, to: close, inner: text.slice(open + 1, close), endLine: cEnd > 0 ? doc.lineAt(cEnd).number : line };
}

async function findMovables() {
  if (!S.frame) return;
  const doc = view.state.doc;
  const last = Math.min(S.frame.end, doc.lines);
  const containers = [];
  const managed = SlideXTikZ.diagrams(doc.toString()).map(d => ({ ...d, first: doc.lineAt(d.start).number, last: doc.lineAt(d.end).number }));
  let tikz = 0;
  for (let l = S.frame.start; l <= last; l++) {
    const t = doc.line(l).text.replace(/(^|[^\\])%.*$/, '$1');
    if (/\\begin\{tikzpicture\}/.test(t)) tikz++;
    if (tikz && !managed.some(d => l >= d.first && l <= d.last) && /\\node\b[^;]*?\bat\s*\(/.test(t)) { const n = nodeAt(l); if (n) containers.push({ kind: 'node', line: l, end: n.endLine }); }
    if (/\\end\{tikzpicture\}/.test(t)) tikz = Math.max(0, tikz - 1);
    const tb = /\\begin\{textblock(\*?)\}/.exec(t);
    if (tb) {
      let end = l;
      for (let k = l; k <= last; k++) if (/\\end\{textblock\*?\}/.test(doc.line(k).text)) { end = k; break; }
      containers.push({ kind: 'textblock', line: l, end });
    }
  }
  for (const f of S.figs) {
    const c = containers.find((c) => f.line >= c.line && f.line <= c.end);
    f.move = c ? { kind: c.kind, line: c.line } : { kind: 'vspace', line: f.line };
  }
  for (const c of containers) {
    if (S.figs.some((f) => f.move.kind === c.kind && f.move.line === c.line)) {
      // the container's box is what it holds
      const inner = S.figs.filter((f) => f.move.line === c.line);
      const u = unionOf(inner.map((f) => f.box));
      if (inner.length > 1 && u) S.figs.push({ kind: c.kind, line: c.line, box: u, noResize: true, move: { kind: c.kind, line: c.line } });
      continue;
    }
    const u = await contentBox(c.line, c.end);
    if (u && u.w > 2 && u.h > 2) {
      const text = c.kind === 'node' ? unionOf(((await api.boxesForLine(c.line, { textOnly: true })) || []).filter(b => b.page === S.preview.page)) : null;
      const noDelete = c.kind === 'node' && (!text || u.w * u.h > 4 * text.w * text.h);
      S.figs.push({ kind: c.kind, line: c.line, box: u, noDelete, noResize: true, move: { kind: c.kind, line: c.line } });
    }
  }
  S.figs = S.figs.filter(f => !managed.some(d => f.line >= d.first && f.line <= d.last));
  S.figs.push(...await managedFigures(managed));
  await findColumns();
  if (S.sel) S.sel = S.figs.find((f) => f.kind === S.sel.kind && f.line === S.sel.line) || null;
  if (S.pendingMove) {                      // arrow presses made while the slide was compiling
    const p = S.pendingMove; S.pendingMove = null;
    if (S.sel && S.sel.move && (p.dx || p.dy)) { moveItem(S.sel, S.sel.move.kind === 'vspace' ? 0 : p.dx, p.dy); return; }
  }
  drawFigs(S.figHover && S.figs.includes(S.figHover) ? S.figHover : S.sel);
}

async function managedFigures(diagrams) {
  const doc = view.state.doc, version = S.version, out = [];
  for (const d of diagrams) {
    if (!d.editable || d.first < S.frame.start || d.last > S.frame.end) continue;
    const firstNode = d.objects.find(o => o.type === 'node');
    if (!firstNode) continue;
    const units = probes().units[doc.lineAt(firstNode.start).number];
    if (!units || units[0] <= 0 || units[3] <= 0 || Math.abs(units[1]) > .01 || Math.abs(units[2]) > .01) continue;
    const width = d.w * units[0] / BP2PT, height = d.h * units[3] / BP2PT;
    const boxes = (await api.boxesForLine(doc.lineAt(d.insert).number) || []).filter(b => b.page === S.preview.page && Math.abs(b.w - width) < .75 && Math.abs(b.h - height) < .75);
    const unique = boxes.filter((b,i) => !boxes.slice(0,i).some(a => Math.abs(a.x-b.x)<.1 && Math.abs(a.y-b.y)<.1));
    if (unique.length !== 1) continue;
    for (const item of SlideXPreviewSource.objects(d, unique[0])) {
      const line = doc.lineAt(item.object.start).number;
      out.push({ kind: item.object.type === 'node' ? 'node' : 'tikz-edge', line, box: item.box, hitTest: item.hitTest, noResize: true,
        move: item.object.type === 'node' ? { kind: 'node', line } : null });
    }
  }
  return version === S.version && !S.stale ? out : [];
}

/* ---- columns */
const COL_RE = /\\(?:column|begin\{column\})\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/;
async function findColumns() {
  S.cols = [];
  const doc = view.state.doc;
  const last = Math.min(S.frame.end, doc.lines);
  const stack = [];
  for (let l = S.frame.start; l <= last; l++) {
    const t = doc.line(l).text.replace(/(^|[^\\])%.*$/, '$1');
    if (/\\begin\{columns\}/.test(t)) stack.push({ cols: [] });
    const cm = COL_RE.exec(t);
    if (cm && stack.length && /^\s*\\(?:column\b|begin\{column\})/.test(t)) stack[stack.length - 1].cols.push({ line: l, val: cm[1] });
    if (/\\end\{columns\}/.test(t) && stack.length) {
      const blk = stack.pop();
      const lw = probes().lw[blk.cols.length ? blk.cols[0].line : -1];
      // a \column line carries the box of the column it closes: column k runs
      // from the line after its \column to the next \column (or \end{columns})
      for (let k = 0; k < blk.cols.length; k++) blk.cols[k].end = k + 1 < blk.cols.length ? blk.cols[k + 1].line : l;
      const boxes = [];
      // records wider than the column (the whole columns row) are not its content
      for (const c of blk.cols) { const w = lw && widthPt(c.val, lw); boxes.push(await contentBox(c.line + 1, c.end, w ? w / BP2PT + 3 : Infinity)); }
      for (let k = 0; k + 1 < blk.cols.length; k++) {
        const a = boxes[k], b = boxes[k + 1];
        if (!a || !b || !lw || b.x < a.x + a.w - 3) continue;        // columns may touch (full-width boxes)
        S.cols.push({ x: (a.x + a.w + b.x) / 2, y0: Math.min(a.y, b.y), y1: Math.max(a.y + a.h, b.y + b.h),
          left: blk.cols[k], right: blk.cols[k + 1], lw });
      }
    }
  }
}

function widthPt(val, lw) {
  const rel = /^\s*([0-9]*\.?[0-9]+)?\s*\\(?:linewidth|textwidth|columnwidth|hsize)\s*$/.exec(val);
  if (rel) return (rel[1] ? parseFloat(rel[1]) : 1) * lw;
  const abs = /^\s*([0-9]*\.?[0-9]+)\s*(pt|bp|mm|cm|in|pc|dd|cc)\s*$/.exec(val);
  return abs ? parseFloat(abs[1]) * PT[abs[2]] : null;
}
/* a width like 0.5\linewidth or 5cm, changed by d pt (relative widths: d / lw) */
function shiftWidth(val, dPt, lw) {
  const rel = /^\s*([0-9]*\.?[0-9]+)?\s*(\\(?:linewidth|textwidth|columnwidth|hsize))\s*$/.exec(val);
  if (rel) {
    const f = rel[1] ? parseFloat(rel[1]) : 1, nf = f + dPt / lw;
    return nf < 0.03 ? null : fmtNum(nf, Math.max(2, decimalsOf(rel[1] || '')) ) + rel[2];
  }
  const abs = /^\s*([-+]?[0-9]*\.?[0-9]+)\s*(pt|bp|mm|cm|in|pc|dd|cc)\s*$/.exec(val);
  if (abs) {
    const nv = parseFloat(abs[1]) + dPt / PT[abs[2]];
    return nv * PT[abs[2]] < 10 ? null : fmtNum(nv, Math.max(1, decimalsOf(abs[1]))) + abs[2];
  }
  return null;
}

function moveColumns(col, dxBp) {
  const d = dxBp * BP2PT;
  const lv = shiftWidth(col.left.val, d, col.lw), rv = shiftWidth(col.right.val, -d, col.lw);
  if (!lv || !rv) { status('These column widths cannot be changed by dragging (edit them in the code).', 'bad'); return; }
  const doc = view.state.doc, changes = [];
  for (const [c, v] of [[col.left, lv], [col.right, rv]]) {
    const L = doc.line(c.line), m = COL_RE.exec(L.text);
    const at = L.from + m.index + m[0].lastIndexOf('{') + 1;
    changes.push({ from: at, to: at + m[1].length, insert: v });
  }
  edit(changes, 'columns');
  itemsStale();
  status(`Columns: ${lv} | ${rv} (Cmd-Z undoes it)`);
}

/* ---- nodes and textpos blocks */
function moveNode(line, dxBp, dyBp) {
  const n = nodeAt(line);
  if (!n) return false;
  const Dx = dxBp * BP2PT, Dy = -dyBp * BP2PT;                 // TikZ y points up
  const num = /^(\s*)([-+]?[0-9]*\.?[0-9]+)\s*(pt|bp|mm|cm|in|pc|dd|cc)?(\s*,\s*)([-+]?[0-9]*\.?[0-9]+)\s*(pt|bp|mm|cm|in|pc|dd|cc)?(\s*)$/.exec(n.inner);
  let inner = null;
  if (num) {
    const [ax, ay, bx, by] = probes().units[line] || [PT.cm, 0, 0, PT.cm];     // TikZ default: 1 cm
    const det = ax * by - bx * ay;
    let u = det ? (Dx * by - bx * Dy) / det : 0, v = det ? (ax * Dy - ay * Dx) / det : 0;
    const x = parseFloat(num[2]), y = parseFloat(num[5]);
    const nx = num[3] ? x + Dx / PT[num[3]] : x + u;
    const ny = num[6] ? y + Dy / PT[num[6]] : y + v;
    const dec = (s, unit) => Math.max(unitDec(unit || null), decimalsOf(s));
    inner = `${num[1]}${fmtNum(nx, dec(num[2], num[3]))}${num[3] || ''}${num[4]}${fmtNum(ny, dec(num[5], num[6]))}${num[6] || ''}${num[7]}`;
  } else if (!/[$:]/.test(n.inner)) {
    // a named coordinate or anchor, maybe with [xshift=..,yshift=..]
    const m = /^\s*(?:\[([^\]]*)\])?\s*(.+?)\s*$/.exec(n.inner);
    const opts = m[1] ? splitOpts(m[1]).map((o) => o.trim()).filter(Boolean) : [];
    const bump = (key, dPt) => {
      const i = opts.findIndex((o) => new RegExp('^' + key + '\\s*=').test(o));
      let mm = dPt / PT.mm;
      if (i >= 0) {
        const v = /=\s*([-+]?[0-9]*\.?[0-9]+)\s*(pt|bp|mm|cm|in)\s*$/.exec(opts[i]);
        if (!v) return false;
        const nv = parseFloat(v[1]) + dPt / PT[v[2]];
        opts[i] = `${key}=${fmtNum(nv, Math.max(unitDec(v[2]), decimalsOf(v[1])))}${v[2]}`;
      } else if (Math.abs(mm) >= 0.05) opts.push(`${key}=${fmtNum(mm, 1)}mm`);
      return true;
    };
    if (!bump('xshift', Dx) || !bump('yshift', Dy)) return false;
    inner = (opts.length ? `[${opts.join(',')}]` : '') + m[2];
  }
  if (inner == null) return false;
  edit({ from: n.from, to: n.to, insert: inner }, 'move');
  return true;
}

function moveTextblock(line, dxBp, dyBp) {
  const L = view.state.doc.line(line);
  const m = /\\begin\{textblock(\*?)\}\s*\{[^}]*\}\s*\(([^)]*)\)/.exec(L.text);
  if (!m) return false;
  const parts = m[2].split(',');
  if (parts.length !== 2) return false;
  const Dx = dxBp * BP2PT, Dy = dyBp * BP2PT;                   // textpos y points down
  const [h, v] = probes().tp[line] || [PT.cm, PT.cm];
  const one = (str, dPt, mod) => {
    const u = /^(\s*)([-+]?[0-9]*\.?[0-9]+)\s*(pt|bp|mm|cm|in|pc|dd|cc)?(\s*)$/.exec(str);
    if (!u) return null;
    const unit = u[3] || (m[1] ? null : '');
    if (unit === null) return null;
    const nv = parseFloat(u[2]) + (unit ? dPt / PT[unit] : dPt / mod);
    return `${u[1]}${fmtNum(nv, Math.max(unitDec(unit), decimalsOf(u[2])))}${unit}${u[4]}`;
  };
  const nx = one(parts[0], Dx, h), ny = one(parts[1], Dy, v);
  if (nx == null || ny == null) return false;
  const at = L.from + m.index + m[0].lastIndexOf('(') + 1;
  edit({ from: at, to: at + m[2].length, insert: `${nx},${ny}` }, 'move');
  return true;
}

/* ---- vertical nudges through \vspace */
const OVERLAY_ONLY = /^\s*\\(?:visible|uncover|only|onslide|invisible)\s*(?:<[^>]*>)?\s*$/;
function blockStart(line) {                       // \visible<2-> on the line above takes the block as its argument
  const doc = view.state.doc;
  let l = line;
  while (l > S.frame.start + 1 && OVERLAY_ONLY.test(doc.line(l - 1).text)) l--;
  return l;
}
// \par first: at the start of a column TeX is in horizontal mode, where a bare
// \vspace would wait for the end of the line (below the block)
const VSPACE_RE = /^(\s*(?:\\par\s*)?)\\vspace(\*?)\{\s*([-+]?[0-9]*\.?[0-9]+)\s*(pt|bp|mm|cm|in)\s*\}\s*$/;
/* The last line of a block that moves with it: a figure's caption, a box's
 * \end{tcolorbox}, a macro's closing brace. */
function blockEnd(f) {
  if (f.kind === 'figure') { const c = captionOf(f); return c && c.line > f.line ? c.line : f.line; }
  if (f.kind === 'tcolorbox' && f.end) return f.end;
  if (f.kind === 'macrobox' && f.close != null) return view.state.doc.lineAt(f.close).number;
  return f.line;
}
/* The change for the \vspace on line `at` (changed by dPt, removed near 0),
 * or for a new one there (before: above line `at`, else below it), against
 * the document as it is now. Returns {change, lines: +1 / 0 / -1}. */
function vspaceChange(at, dPt, before, indent) {
  const doc = view.state.doc;
  const L = doc.line(at);
  const m = VSPACE_RE.exec(L.text);
  if (m) {
    const nv = parseFloat(m[3]) + dPt / PT[m[4]];
    if (Math.abs(nv * PT[m[4]]) < 0.15) return { change: { from: L.from, to: Math.min(L.to + 1, doc.length), insert: '' }, lines: -1 };
    return { change: { from: L.from, to: L.to, insert: `${m[1]}\\vspace${m[2]}{${fmtNum(nv, Math.max(1, decimalsOf(m[3])))}${m[4]}}` }, lines: 0 };
  }
  const v = `${indent}\\par\\vspace{${fmtNum(dPt / PT.mm, 1)}mm}`;
  return { change: before ? { from: L.from, insert: v + '\n' } : { from: L.to, insert: '\n' + v }, lines: 1 };
}
/* Move a block down by dyBp: space above it, the same space taken away below
 * it, so its column keeps its height and nothing else re-centres. One edit
 * (one undo). Returns the block's new first line. */
function nudgeVspace(f, dyBp) {
  const doc = view.state.doc;
  const dPt = dyBp * BP2PT;
  const start = blockStart(f.move.line);
  const end = blockEnd(f);
  const indent = /^\s*/.exec(doc.line(start).text)[0];
  const after = end + 1 <= Math.min(S.frame.end - 1, doc.lines) && VSPACE_RE.test(doc.line(end + 1).text) ? end + 1 : null;
  const below = after ? vspaceChange(after, -dPt, false, indent) : vspaceChange(end, -dPt, false, indent);
  let p = start - 1;
  while (p > S.frame.start && !doc.line(p).text.trim()) p--;
  const abovePrev = p > S.frame.start && VSPACE_RE.test(doc.line(p).text) ? p : null;
  const above = abovePrev ? vspaceChange(abovePrev, dPt, true, indent) : vspaceChange(start, dPt, true, indent);
  edit([above.change, below.change], 'move');
  return f.line + above.lines;
}

async function waitPreview(ms = 8000) {
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, 120));
  while (Date.now() - t0 < ms && (S.compiling || S.stale)) await new Promise((r) => setTimeout(r, 80));
  if (S.figsReady) await S.figsReady;
}

/* Move a figure or box (f) by (dx, dy) bp on the slide: one edit. Until the
 * slide is compiled again the items' positions and lines are out of date, so
 * they are dropped (moves meanwhile wait, see S.pendingMove). */
function moveItem(f, dxBp, dyBp) {
  const mv = f.move;
  if (!mv || !f.box) return false;
  let ok = true;
  if (mv.kind === 'node') {
    ok = moveNode(mv.line, dxBp, dyBp);
    status(ok ? `Moved the node on line ${mv.line} (Cmd-Z undoes it)` : 'This node is placed with an expression; move it in the code.', ok ? '' : 'bad');
    if (ok) S.sel = { kind: f.kind, line: f.line };
  } else if (mv.kind === 'textblock') {
    ok = moveTextblock(mv.line, dxBp, dyBp);
    status(ok ? `Moved the block on line ${mv.line} (Cmd-Z undoes it)` : 'This textpos block could not be moved (edit its position in the code).', ok ? '' : 'bad');
    if (ok) S.sel = { kind: f.kind, line: f.line };
  } else {
    if (Math.abs(dyBp) < 0.3) return false;
    const line = nudgeVspace(f, dyBp);
    S.sel = { kind: f.kind, line };
    status(`Moved ${dyBp > 0 ? 'down' : 'up'} ${fmtNum(Math.abs(dyBp) / 72 * 25.4, 1)} mm (Cmd-Z undoes it)`);
  }
  if (ok) itemsStale();
  return ok;
}
/* After an edit that moves things: forget positions until the next compile
 * (with Live off, compile now so the handles come back). */
function itemsStale() {
  S.figs = []; S.cols = [];
  drawFigs(null); colEl.hidden = true;
  if (!S.live) compileFrame();
}

/* ---- the move grip, the column handle and the keys */
const moveEl = document.createElement('div'); moveEl.className = 'fig-move'; moveEl.title = 'Drag to move';
figEl.appendChild(moveEl);
const colEl = document.createElement('div'); colEl.className = 'col-handle'; colEl.hidden = true; colEl.title = 'Drag to change the column widths';
const colLbl = document.createElement('div'); colLbl.className = 'fig-ratio col-label'; colEl.appendChild(colLbl);
$('pagewrap').appendChild(colEl);
S.cols = [];

let moveDrag = null, colDrag = null;
moveEl.addEventListener('mousedown', (e) => {
  if (!S.figHover || !S.figHover.move) return;
  e.preventDefault(); e.stopPropagation();
  S.sel = S.figHover;
  moveDrag = { f: S.figHover, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 };
  ghostEl.hidden = false;
  placeBox(ghostEl, moveDrag.f.box);
  ratioEl.textContent = '';
});
colEl.addEventListener('mousedown', (e) => {
  if (!S.colHover) return;
  e.preventDefault(); e.stopPropagation();
  colDrag = { c: S.colHover, x0: e.clientX, dx: 0 };
});
addEventListener('mousemove', (e) => {
  if (moveDrag) {
    const free = moveDrag.f.move.kind !== 'vspace';
    moveDrag.dx = free ? (e.clientX - moveDrag.x0) / pv.scale : 0;
    moveDrag.dy = (e.clientY - moveDrag.y0) / pv.scale;
    const b = moveDrag.f.box;
    placeBox(ghostEl, { x: b.x + moveDrag.dx, y: b.y + moveDrag.dy, w: b.w, h: b.h });
    const mm = (v) => fmtNum(v / 72 * 25.4, 1);
    ratioEl.textContent = free ? `→ ${mm(moveDrag.dx)} ↓ ${mm(moveDrag.dy)} mm` : `↓ ${mm(moveDrag.dy)} mm`;
  } else if (colDrag) {
    colDrag.dx = (e.clientX - colDrag.x0) / pv.scale;
    const c = colDrag.c, d = colDrag.dx * BP2PT;
    placeCol(c, colDrag.dx);
    colLbl.textContent = `${shiftWidth(c.left.val, d, c.lw) || '?'} | ${shiftWidth(c.right.val, -d, c.lw) || '?'}`;
  }
});
addEventListener('mouseup', () => {
  if (moveDrag) {
    const d = moveDrag; moveDrag = null;
    ghostEl.hidden = true;
    if (Math.hypot(d.dx, d.dy) > 0.5) moveItem(d.f, d.dx, d.dy);
  } else if (colDrag) {
    const d = colDrag; colDrag = null;
    colLbl.textContent = '';
    if (Math.abs(d.dx) > 0.5) moveColumns(d.c, d.dx); else placeCol(d.c, 0);
  }
});
function placeCol(c, dx) {
  Object.assign(colEl.style, { left: (c.x + dx) * pv.scale - 4 + 'px', top: c.y0 * pv.scale + 'px', height: (c.y1 - c.y0) * pv.scale + 'px' });
}
function colAt(x, y) { return S.cols.find((c) => Math.abs(x - c.x) < 6 && y >= c.y0 && y <= c.y1) || null; }

// Arrow keys move the selected item (not while typing in the code or a box)
addEventListener('keydown', (e) => {
  if (!S.sel || !e.key.startsWith('Arrow') || e.metaKey || e.ctrlKey) return;
  if (document.querySelector('dialog[open]') || view.hasFocus || !popEl.hidden || (document.activeElement && /INPUT|TEXTAREA/.test(document.activeElement.tagName))) return;
  const step = (e.shiftKey ? 5 : e.altKey ? 0.25 : 1) / 25.4 * 72;            // mm in bp
  const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
  const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
  if (S.sel.move && S.sel.move.kind === 'vspace' && !dy) return;
  e.preventDefault();
  if (!S.sel.box) {                         // the slide is being recompiled: add it to the next move
    const p = S.pendingMove || (S.pendingMove = { dx: 0, dy: 0 });
    p.dx += dx; p.dy += dy;
    return;
  }
  moveItem(S.sel, dx, dy);
});


/* ------------------------------------------------------- deck settings */
/* Title page, theme, colours, header and footer (app/deck.js reads and
 * edits; every edit goes into the code here, so Cmd-Z undoes it and Live
 * previews it; a preamble change rebuilds the precompiled preamble once). */
const DP = { open: false, info: null, busy: false };
const ASPECTS = [['169', '16:9'], ['1610', '16:10'], ['149', '14:9'], ['43', '4:3 (beamer default)'], ['54', '5:4'], ['32', '3:2']];
const FOOTS = [['default', 'Theme default'], ['none', 'None'], ['number', 'Frame number'], ['authortitle', 'Author · title · n / N']];
const FIELD_LABEL = { title: 'Title', subtitle: 'Subtitle', author: 'Author', institute: 'Institute', date: 'Date' };
const SHORT_OK = { title: 1, author: 1, institute: 1, date: 1 };

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e[k] = v; else if (v != null) e.setAttribute(k, v); }
  for (const k of kids) if (k != null) e.append(k);
  return e;
}
const shortFile = (f) => f && f.replace(/\.(sty|tex)$/, '');

async function deckEdit(change, what) {
  if (DP.busy) return;
  DP.busy = true;
  try {
    const c = await api.deckEdit(view.state.doc.toString(), change);
    if (c) { edit(c, 'deck'); status(`${what}: changed in the preamble (Cmd-Z undoes it)`); }
    await refreshDeckPanel();
  } finally { DP.busy = false; }
}

function toggleDeckPanel(open = !DP.open) {
  DP.open = open;
  $('deckpanel').hidden = !open;
  $('btn-settings').classList.toggle('on', open);
  $('right').classList.toggle('panel-open', open);           // the slide shrinks beside the panel
  if (S.preview) renderPage().then(() => { drawCursorBoxes(); S.figsReady = findFigures(); });
  if (open) refreshDeckPanel();
}

async function refreshDeckPanel() {
  if (!DP.open) return;
  const i = DP.info = await api.deckInfo(view.state.doc.toString());
  const P = $('deckpanel');
  const keep = P.scrollTop;
  P.innerHTML = '';
  P.append(el('div', { class: 'dp-head' }, el('b', {}, 'Deck settings'),
    el('button', { type: 'button', class: 'dp-x', title: 'Close (Shift-Cmd-D)', onclick: () => toggleDeckPanel(false) }, '×')));

  // title page
  const tf = el('section', { class: 'dp-sec' }, el('h4', {}, 'Title page'));
  const titleFrame = S.frames.find((f) => { const t = view.state.doc.sliceString(view.state.doc.line(f.start).from, view.state.doc.line(Math.min(f.end, view.state.doc.lines)).to); return /\\(titlepage|maketitle)\b/.test(t); });
  if (titleFrame) tf.append(el('button', { type: 'button', class: 'dp-link', onclick: () => gotoLine(titleFrame.bodyStart, false) }, 'Show the title slide'));
  for (const f of Object.keys(FIELD_LABEL)) {
    const v = i.fields[f] || {};
    const long = el('input', { type: 'text', value: v.long ?? '', placeholder: f === 'date' ? '\\today, or leave empty' : '' });
    const short = SHORT_OK[f] && (v.short != null || v.viaShort || !v.via) ? el('input', { type: 'text', class: 'dp-short', value: v.short ?? '', placeholder: 'short form (footline)' }) : null;
    const send = () => deckEdit({ kind: 'field', field: f, long: long.value, short: short ? short.value || null : v.short, via: v.via, viaShort: v.viaShort }, FIELD_LABEL[f]);
    for (const inp of [long, short]) if (inp) { inp.onchange = send; inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); }; }
    const note = v.via ? `option ${v.via.key}= of ${v.via.pkg}` : v.file && !v.main ? `from ${v.file}; editing adds it to this file` : null;
    tf.append(el('label', { class: 'dp-row' }, el('span', { class: 'dp-lab' }, FIELD_LABEL[f]), el('span', { class: 'dp-in' }, long, short, note ? el('small', {}, note) : null)));
  }
  P.append(tf);

  // themes
  const th = el('section', { class: 'dp-sec' }, el('h4', {}, 'Theme'));
  for (const [k, lab, list] of [['theme', 'Theme', i.installed.theme], ['colortheme', 'Colour theme', i.installed.color], ['fonttheme', 'Font theme', i.installed.font]]) {
    const cur = i.themes[k];
    const sel = el('select', {}, el('option', { value: '' }, '(beamer default)'));
    const names = [...new Set([...(cur && cur.name ? [cur.name] : []), ...list])];
    for (const n of names) sel.append(el('option', { value: n }, n));
    sel.value = cur ? cur.name : '';
    sel.onchange = () => deckEdit({ kind: 'theme', which: k, name: sel.value || null, via: cur && cur.via, after: cur && !cur.main && !cur.via ? cur.file : null }, lab);
    const note = cur && cur.via ? `option ${cur.via.key}= of ${cur.via.pkg}` : cur && !cur.main ? `set in ${cur.file}` : null;
    th.append(el('label', { class: 'dp-row' }, el('span', { class: 'dp-lab' }, lab), el('span', { class: 'dp-in' }, sel, note ? el('small', {}, note) : null)));
  }
  const ar = el('select', {});
  for (const [v, l] of ASPECTS) ar.append(el('option', { value: v }, l));
  ar.value = i.aspect || '43';
  if (i.aspect === 'custom') { ar.append(el('option', { value: 'custom' }, `custom (${i.paper.w} × ${i.paper.h})`)); ar.value = 'custom'; }
  ar.onchange = () => { if (ar.value !== 'custom') deckEdit({ kind: 'aspect', ratio: ar.value }, 'Aspect ratio'); };
  const pnote = i.paper ? (i.paper.via ? `page ${i.paper.w} × ${i.paper.h}: options ${i.paper.via.wkey}= and ${i.paper.via.hkey}= of ${i.paper.via.pkg}`
    : i.paper.main ? `page ${i.paper.w} × ${i.paper.h}: \\geometry in this file` : `page ${i.paper.w} × ${i.paper.h}, set in ${i.paper.file}; changing it here has no effect`) : null;
  th.append(el('label', { class: 'dp-row' }, el('span', { class: 'dp-lab' }, 'Aspect ratio'), el('span', { class: 'dp-in' }, ar, pnote ? el('small', {}, pnote) : null)));
  P.append(th);

  // colours
  const co = el('section', { class: 'dp-sec' }, el('h4', {}, 'Colours'));
  if (i.colors.length) {
    co.append(el('p', { class: 'dp-hint' }, 'The deck\'s own colours: changing one changes everything that uses it.'));
    const grid = el('div', { class: 'dp-colors' });
    for (const c of i.colors) {
      const pick = el('input', { type: 'color', value: '#' + c.hex });
      pick.onchange = () => deckEdit({ kind: 'color', name: c.name, hex: pick.value.slice(1) }, `Colour ${c.name}`);
      grid.append(el('label', { class: 'dp-color', title: c.main ? `${c.name}, defined here` : `${c.name}, from ${c.file} (changing it adds an override here)` }, pick, el('span', {}, c.name)));
    }
    co.append(grid);
  }
  co.append(el('p', { class: 'dp-hint' }, 'Beamer\'s colours (empty: from the theme).'));
  for (const sl of i.slots) {
    const row = el('div', { class: 'dp-row dp-slot' }, el('span', { class: 'dp-lab' }, sl.label));
    const box = el('span', { class: 'dp-in dp-pair' });
    for (const key of sl.keys) {
      const v = sl.values[key];
      const pick = el('input', { type: 'color', value: '#' + ((v && v.hex) || (key === 'bg' ? 'FFFFFF' : '000000')) });
      if (!v) pick.classList.add('unset');
      pick.title = v ? `${key}=${v.expr}${v.main ? '' : ` (${v.file})`}` : `${key}: from the theme`;
      pick.onchange = () => deckEdit({ kind: 'slot', slot: sl.slot, key, hex: pick.value.slice(1) }, `${sl.label} ${key === 'fg' ? 'text' : 'background'}`);
      box.append(el('span', { class: 'dp-k' }, key === 'fg' ? 'text' : 'bg'), pick);
      if (v && v.main && new RegExp('^slidex').test(v.expr)) box.append(el('button', { type: 'button', class: 'dp-reset', title: 'Back to the theme\'s colour',
        onclick: () => deckEdit({ kind: 'slot', slot: sl.slot, key, hex: null }, `${sl.label} ${key}`) }, '↺'));
    }
    row.append(box);
    co.append(row);
  }
  P.append(co);

  // header and footer
  const hf = el('section', { class: 'dp-sec' }, el('h4', {}, 'Header and footer'));
  const t = i.templates;
  const foot = el('select', {});
  for (const [v, l] of FOOTS) foot.append(el('option', { value: v }, l));
  const fcur = !t.footline || !t.footline.main ? 'default' : t.footline.empty ? 'none' : t.footline.preset === 'frame number' ? 'number' : 'custom';
  if (fcur === 'custom') foot.append(el('option', { value: 'custom' }, 'Custom (in the code)'));
  foot.value = fcur;
  foot.onchange = () => { if (foot.value !== 'custom') deckEdit({ kind: 'footline', preset: foot.value }, 'Footline'); };
  hf.append(el('label', { class: 'dp-row' }, el('span', { class: 'dp-lab' }, 'Footline'), el('span', { class: 'dp-in' }, foot,
    t.footline && !t.footline.main ? el('small', {}, `the theme default here is set in ${t.footline.file}`) : null)));
  const head = el('input', { type: 'checkbox' });
  head.checked = !(t.headline && t.headline.main && t.headline.empty);
  head.onchange = () => deckEdit({ kind: 'headline', on: head.checked }, 'Headline');
  hf.append(el('label', { class: 'dp-row dp-check' }, head, 'Headline (section navigation, if the theme has one)'));
  const nav = el('input', { type: 'checkbox' });
  nav.checked = !(t.nav && t.nav.empty);
  nav.disabled = !!(t.nav && !t.nav.main && t.nav.empty);
  nav.onchange = () => deckEdit({ kind: 'nav', on: nav.checked }, 'Navigation symbols');
  hf.append(el('label', { class: 'dp-row dp-check', title: nav.disabled ? `turned off in ${t.nav.file}` : '' }, nav, 'Navigation symbols'));
  P.append(hf);
  P.scrollTop = keep;
}
$('btn-settings').onclick = () => toggleDeckPanel();

/* --------------------------------------------------- click to edit text */
const popEl = document.createElement('div'); popEl.className = 'text-pop'; popEl.hidden = true;
const popTa = document.createElement('textarea'); popTa.spellcheck = true;
const popHint = document.createElement('div'); popHint.className = 'text-pop-hint';
popHint.textContent = 'Enter applies, Esc cancels, Shift-Enter for a new line';
popEl.append(popTa, popHint);
$('preview').appendChild(popEl);
let popLine = null;
let popSession = 0;                  // each box closes only itself on blur

async function openTextEdit(line, anchor = null, select = null) {
  const boxes = anchor ? [anchor] : ((await api.boxesForLine(line)) || []).filter((b) => b.page === S.preview.page);
  const b = boxes[0];
  if (!b) { gotoLine(line); return; }
  const text = view.state.doc.line(line).text;
  popSession++;
  popLine = { line, indent: /^\s*/.exec(text)[0], original: text, box: b };
  popTa.value = text.trim();
  const wr = $('pagewrap').getBoundingClientRect(), pr = $('preview').getBoundingClientRect();
  const left = Math.max(6, Math.min(wr.left - pr.left + b.x * pv.scale, pr.width - 380));
  const top = wr.top - pr.top + (b.y + b.h) * pv.scale + 6;
  Object.assign(popEl.style, { left: left + 'px', top: Math.min(top, pr.height - 130) + 'px',
    width: Math.max(360, Math.min(b.w * pv.scale, pr.width - 20)) + 'px' });
  popEl.hidden = false;
  popTa.style.height = 'auto';
  popTa.style.height = Math.min(220, popTa.scrollHeight + 4) + 'px';
  popTa.focus();
  if (select) { const i = popTa.value.indexOf(select); if (i >= 0) popTa.setSelectionRange(i, i + select.length); else popTa.select(); }
  else popTa.select();
  gotoLine(line, false);
}
function closeTextEdit(apply) {
  if (!popLine) return;
  const p = popLine; popLine = null;
  popEl.hidden = true;
  if (apply) {
    const lineObj = view.state.doc.line(p.line);
    if (lineObj.text === p.original) {                         // the line did not move meanwhile
      const text = popTa.value.split('\n').map((t, i) => (i ? p.indent : '') + t).join('\n');
      if (p.indent + text !== p.original) edit({ from: lineObj.from, to: lineObj.to, insert: p.indent + text }, 'text');
    }
  }
  view.focus();
}
popTa.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') { e.preventDefault(); closeTextEdit(false); }
  else if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const p = popLine;
    const atEnd = popTa.selectionStart === popTa.value.length && popTa.selectionEnd === popTa.value.length;
    const item = /^\\item\b/.test(popTa.value.trim());
    if (p && item && atEnd && popTa.value.trim() !== '\\item') {      // next item, edited in place too
      closeTextEdit(true);
      const at = view.state.doc.line(p.line);
      edit({ from: at.to, insert: '\n' + p.indent + '\\item ' }, 'text');
      const b = p.box;
      openTextEdit(p.line + 1, { x: b.x, y: b.y + b.h + 2, w: b.w, h: b.h, page: b.page });
      popTa.setSelectionRange(popTa.value.length, popTa.value.length);
    } else closeTextEdit(true);
  }
});
popTa.addEventListener('input', () => { popTa.style.height = 'auto'; popTa.style.height = Math.min(220, popTa.scrollHeight + 4) + 'px'; });
popTa.addEventListener('blur', () => { const sid = popSession; setTimeout(() => { if (sid === popSession) closeTextEdit(true); }, 0); });

/* ------------------------------------------------ right-click: captions */
/* A caption is a \caption in the figure's figure environment, or the line
 * right after the figure when it is a small-text line ({\small ...}). */
function captionOf(f) {
  const doc = view.state.doc;
  let envStart = null;
  for (let l = f.line; l >= S.frame.start; l--) {
    const t = doc.line(l).text;
    if (/\\end\{figure\*?\}/.test(t) && l !== f.line) break;
    if (/\\begin\{figure\*?\}/.test(t)) { envStart = l; break; }
  }
  if (envStart) {
    for (let l = envStart; l <= S.frame.end && l <= doc.lines; l++) {
      const t = doc.line(l).text;
      if (/\\caption\b/.test(t)) return { line: l, inFigure: true };
      if (/\\end\{figure\*?\}/.test(t)) break;
    }
    return { line: null, inFigure: true };
  }
  const next = f.line < doc.lines ? doc.line(f.line + 1).text.trim() : '';
  if (/^\{\\(small|footnotesize|scriptsize|tiny)\b|^\\caption\b/.test(next)) return { line: f.line + 1, inFigure: false };
  return { line: null, inFigure: false };
}

function addCaption(f) {
  const doc = view.state.doc;
  const c = captionOf(f);
  const line = doc.line(f.line);
  const indent = /^\s*/.exec(line.text)[0];
  const changes = [];
  let newText;
  if (c.inFigure) newText = indent + '\\caption{Caption}';
  else {
    if (!/\\\\\s*(\[[^\]]*\])?\s*$/.test(line.text)) changes.push({ from: line.to, insert: '\\\\' });   // break after the figure
    newText = indent + '{\\small Caption}';
  }
  changes.push({ from: line.to, insert: '\n' + newText });
  edit(changes, 'caption');
  const b = f.box;
  openTextEdit(f.line + 1, { x: b.x, y: b.y + b.h + 2, w: Math.max(b.w, 160), h: 12, page: b.page }, 'Caption');
}

const menuEl = document.createElement('div'); menuEl.className = 'ctx-menu'; menuEl.hidden = true;
document.body.appendChild(menuEl);
function showMenu(x, y, items) {
  menuEl.innerHTML = '';
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = it.label;
    b.onclick = () => { menuEl.hidden = true; it.run(); };
    menuEl.appendChild(b);
  }
  Object.assign(menuEl.style, { left: Math.min(x, innerWidth - 200) + 'px', top: Math.min(y, innerHeight - 40 * items.length) + 'px' });
  menuEl.hidden = false;
}
addEventListener('mousedown', (e) => { if (!menuEl.hidden && !e.target.closest('.ctx-menu')) menuEl.hidden = true; }, true);
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menuEl.hidden) menuEl.hidden = true; }, true);

$('preview').addEventListener('contextmenu', async (e) => {
  if (!S.preview || S.stale) return;
  e.preventDefault();
  const version = S.version;
  const r = $('pagewrap').getBoundingClientRect();
  let f = figAt((e.clientX - r.left) / pv.scale, (e.clientY - r.top) / pv.scale);
  if (!f) f = await previewTextElement(e);
  if (!f || S.version !== version) return;
  selectPreview(f);
  const items = [];
  if (f.kind === 'figure') {
    const c = captionOf(f);
    if (c.line) items.push({ label: 'Edit caption', run: () => openTextEdit(c.line) });
    else items.push({ label: 'Add caption', run: () => addCaption(f) });
  }
  if (previewDeletion(f)) items.push({ label: 'Delete element', run: deleteSelectedPreview });
  items.push({ label: 'Go to source', run: () => gotoLine(f.line) });
  showMenu(e.clientX, e.clientY, items);
});

/* Click: show the source line in the code (focus stays here). Double-click
 * on text: edit it in place. Figures win a click; inside boxes, text does. */
/* The text of the slide under a point (page points from the top-left), from
 * pdf.js: the nearest text item within a few points, or null. */
async function textAt(x, y) {
  try {
    const key = pv.url + '#' + S.preview.page;
    if (!pv.text || pv.text.key !== key) {
      const page = await pv.doc.getPage(S.preview.page);
      pv.text = { key, vp: page.getViewport({ scale: 1 }), tc: await page.getTextContent() };
    }
    const { vp, tc } = pv.text;
    let best = null, bd = 4, box = null;
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const h = Math.hypot(it.transform[2], it.transform[3]) || it.height || 8;
      const [bx, by] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
      const dx = Math.max(bx - x, 0, x - (bx + it.width)), dy = Math.max(by - h - y, 0, y - (by + 0.25 * h));
      const d = Math.hypot(dx, dy);
      if (d < bd) { bd = d; best = it.str; box = { x: bx, y: by - h, w: it.width, h: 1.25 * h, page: S.preview.page }; }
    }
    return best ? { str: best, box, d: bd } : null;
  } catch { return null; }
}

/* SyncTeX puts everything read as one macro argument (for example a box in
 * \visible<2->{...}) on the argument's last line. When the line it gives does
 * not hold the words under the mouse, use the frame's line that does. */
const wordsOf = (t) => (t.normalize('NFKC').match(/[A-Za-z][A-Za-z'-]{2,}/g) || []);
async function refineHit(hit, x, y) {
  const f = S.frame;
  if (!hit || !f || hit.line < f.start || hit.line > f.end) return hit;
  const t = await textAt(x, y);
  const words = t ? wordsOf(t.str) : [];
  if (!words.length) return hit;
  const score = (l) => { const t = view.state.doc.line(l).text.replace(/^\s*%.*$/, ''); return words.filter((w) => t.includes(w)).length; };
  if (score(hit.line) === words.length) return hit;
  let best = null, bs = 0;
  for (let l = f.start; l <= f.end; l++) {
    const sc = score(l);
    if (sc > bs || (sc === bs && sc && Math.abs(l - hit.line) < Math.abs(best - hit.line))) { bs = sc; best = l; }
  }
  return best && bs > score(hit.line) && bs >= Math.min(2, words.length) ? { line: best, exact: true, byText: true, box: t.box } : hit;
}

async function previewHit(e) {
  if (e.target.closest('.text-pop, .fig-delete') || e.target.closest('.fig-handle') || !S.preview || S.stale) return null;
  const r = $('pagewrap').getBoundingClientRect();
  const x = (e.clientX - r.left) / pv.scale, y = (e.clientY - r.top) / pv.scale;
  const fig = figAt(x, y);
  if (fig && fig.kind === 'figure') {                         // text on top of a figure's area wins
    const t = await textAt(x, y);
    if (!t || t.d > 1) return { fig };
  }
  const hit = await refineHit(await api.lineAt(S.preview.page, x, y), x, y);
  if (hit) return { hit, x, y };
  return fig ? { fig } : null;
}
async function previewTextElement(e, hit = null) {
  const h = hit || await previewHit(e);
  if (!h?.hit?.exact || h.hit.byText) return null;
  const box = h.hit.box || (await textAt(h.x, h.y))?.box;
  return box ? { kind: 'text', line: h.hit.line, box, noResize: true } : null;
}
$('preview').addEventListener('click', async (e) => {
  if (e.detail > 1 || e.target.closest('.fig-delete, .text-pop, .fig-handle, .fig-move')) return;
  const version = S.version, h = await previewHit(e);
  if (!h || version !== S.version) return;
  gotoLine(S.sel ? S.sel.line : h.fig ? h.fig.line : h.hit.line, false);
  if (!S.sel) {
    const f = await previewTextElement(e, h);
    if (version === S.version && f) selectPreview(f);
  }
});
$('preview').addEventListener('dblclick', async (e) => {
  const h = await previewHit(e);
  if (!h) return;
  if (h.hit && h.hit.exact) openTextEdit(h.hit.line, h.hit.box || null);
  else gotoLine(h.fig ? h.fig.line : h.hit.line);
});
$('preview').addEventListener('mousemove', (e) => {
  if (figDrag || moveDrag || colDrag) return;
  const r = $('pagewrap').getBoundingClientRect();
  const x = (e.clientX - r.left) / pv.scale, y = (e.clientY - r.top) / pv.scale;
  S.colHover = colAt(x, y);
  colEl.hidden = !S.colHover;
  if (S.colHover) placeCol(S.colHover, 0);
  if (!S.figs.length) return;
  const f = figAt(x, y) || S.sel;
  if (f !== S.figHover) drawFigs(f);
});
$('preview').addEventListener('mouseleave', () => {
  if (figDrag || moveDrag || colDrag) return;
  drawFigs(S.sel || null);
  if (!colDrag) colEl.hidden = true;
});
// a click on the slide selects the figure or box under it (arrow keys move it)
$('preview').addEventListener('mousedown', (e) => {
  if (e.button !== 0 || e.target.closest('.fig-handle, .fig-move, .fig-delete, .col-handle, .text-pop')) return;
  const r = $('pagewrap').getBoundingClientRect();
  const f = S.figs.length ? figAt((e.clientX - r.left) / pv.scale, (e.clientY - r.top) / pv.scale) : null;
  selectPreview(f || null);
});
addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.sel && !view.hasFocus && popEl.hidden) { S.sel = null; drawFigs(null); } });

/* ------------------------------------------------------- deck follows */
function followDeck(f) {
  if (!S.chan || !S.pageFrames.length) return;
  const page = S.pageFrames.indexOf(frameKeyOf(f));
  if (page < 0 || page === S.lastSentPage) return;
  S.lastSentPage = page;
  S.chan.postMessage({ type: 'goto', page });
}
function listenDeck() {
  S.chan = new BroadcastChannel('slidex:' + S.deckUrl);
  S.chan.onmessage = (e) => {
    const d = e.data || {};
    if (d.type !== 'goto' || d.page === S.lastSentPage) return;
    S.lastSentPage = d.page;
    const key = S.pageFrames[d.page];
    const f = S.frames.find((x) => frameKeyOf(x) === key);
    if (f && (!S.frame || f.start !== S.frame.start)) { gotoLine(f.bodyStart, false); switchFrame(f, true); }
  };
}

/* ------------------------------------------------------------- layout */
let dragX = null;
$('divider').addEventListener('mousedown', (e) => { dragX = e.clientX; e.preventDefault(); });
addEventListener('mousemove', (e) => {
  if (dragX === null) return;
  const w = Math.min(Math.max(240, e.clientX - $('strip').offsetWidth), innerWidth - 260 - $('strip').offsetWidth);
  $('code').style.width = w + 'px';
});
addEventListener('mouseup', () => { if (dragX !== null) { dragX = null; renderPage().then(drawCursorBoxes); } });
let rt = 0;
addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => renderPage().then(drawCursorBoxes), 120); });
$('btn-frame').onclick = compileFrame;
$('btn-deck').onclick = compileDeck;
$('btn-save').onclick = save;
$('live').onchange = () => { S.live = $('live').checked; if (S.live && S.stale) compileFrame(); };
$('btn-present').onclick = () => api.present(S.frame ? frameKeyOf(S.frame) : null);
$('btn-compile-present').onclick = async () => {
  $('btn-compile-present').disabled = true;
  const ok = await compileDeck();
  $('btn-compile-present').disabled = false;
  if (ok) api.present(S.frame ? frameKeyOf(S.frame) : null);
};
$('framepick').onchange = () => { const f = S.frames[+$('framepick').value]; if (f) gotoLine(f.bodyStart); };
addEventListener('beforeunload', (e) => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });

/* Code text size (View menu, Cmd-+ / Cmd-- / Cmd-0), remembered. */
function codeSize() { return parseFloat(getComputedStyle($('code')).getPropertyValue('--code-size')) || 13; }
function setCodeSize(px) {
  px = Math.max(10, Math.min(24, Math.round(px)));
  $('code').style.setProperty('--code-size', px + 'px');
  try { localStorage.setItem('slidex.codeSize', px); } catch { /* no storage */ }
  if (api && api.setPref) api.setPref('slidex.codeSize', px);
  if (view) view.requestMeasure();
  status(`Code text ${px} pt`);
}
try { const px = +localStorage.getItem('slidex.codeSize'); if (px) $('code').style.setProperty('--code-size', px + 'px'); } catch { /* no storage */ }

/* Edit-menu commands from the app (undo, redo, select all, find). */
window.editorCommand = (name) => {
  if (!view) return;
  if (window.SlideXTikZCanvas?.command(name)) return;
  if (name === 'undo') CM.undo(view);
  else if (name === 'redo') CM.redo(view);
  else if (name === 'selectAll') view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
  else if (name === 'find') { CM.openSearchPanel(view); return; }   // the search field keeps the focus
  else if (name === 'fontBigger') setCodeSize(codeSize() + 1);
  else if (name === 'fontSmaller') setCodeSize(codeSize() - 1);
  else if (name === 'fontReset') setCodeSize(13);
  else if (name.startsWith('theme:')) { setTheme(name.slice(6)); return; }
  else if (name === 'deckSettings') { toggleDeckPanel(); return; }
  view.focus();
};

/* -------------------------------------------------------------- start */
(async function main() {
  if (!api) { document.body.textContent = 'The editor runs inside the SlideX app.'; return; }
  const init = await api.init();
  if (!init || init.error) { document.body.textContent = (init && init.error) || 'No deck.'; return; }
  // settings kept by the app (this page's storage changes with the server's port)
  for (const [k, v] of Object.entries(init.prefs || {})) { try { localStorage.setItem(k, v); } catch { /* no storage */ } }
  applyTheme();
  { const px = +(init.prefs || {})['slidex.codeSize']; if (px) $('code').style.setProperty('--code-size', px + 'px'); }
  { const h = +(init.prefs || {})['slidex.outputHeight']; if (h > 28) $('output').style.height = h + 'px'; }
  S.tex = init.texName;
  S.deckUrl = init.deckUrl;
  S.pageFrames = init.pageFrames || [];
  $('deckname').textContent = init.texName;
  makeEditor(init.text);
  refreshInfo();
  setDirty(false);
  applyFrames(init.frames);
  listenDeck();
  S.version = 0;
  renderStrip();
  // a speaker note typed in the presenter was written to the .tex: make the
  // same change here, so a later save keeps it (and a clean buffer stays clean)
  if (api.onNote) api.onNote(async ({ key, note }) => {
    const c = await api.noteChange(view.state.doc.toString(), key, note);
    if (!c) return;
    const wasDirty = S.dirty;
    edit(c, 'note');
    if (!wasDirty) setDirty(false);
  });
  api.onShown(() => { if (S.chan) S.chan.postMessage({ type: 'hello' }); });   // back from presenting: follow the deck
  if (init.recovery) {
    const when = new Date(init.recovery.time).toLocaleString();
    showBanner(`SlideX found edits to ${S.tex} that were not saved (${when}).`, [
      { label: 'Restore them', primary: true, run: () => { replaceAll(init.recovery.text, 'recovery'); status('Restored the unsaved edits: Save keeps them, Cmd-Z undoes', 'good'); } },
      { label: 'Discard (a copy stays in .slidex/backups)', run: () => api.discardRecovery() },
    ]);
  }
  const deckKey = S.pageFrames[init.deckPage];
  const start = S.frames.find((f) => frameKeyOf(f) === deckKey) || S.frames.find((f) => f.label) || S.frames[0];
  if (start) { gotoLine(start.bodyStart); await switchFrame(start, true); }
  else clearPreview('No frames found in this file.');
})();

/* TikZ drawing edits use the same CodeMirror transaction and live compiler. */
$('btn-tikz').onclick = async () => {
  applyFrames(await api.parseFrames(view.state.doc.toString()));
  const f = frameAt(cursorLine()) || S.frame;
  if (!f || f.kind !== 'env') { status('Place the cursor inside a frame environment to insert a drawing.', 'bad'); return; }
  const source = () => view.state.doc.toString();
  const first = SlideXTikZ.diagrams(source()).find(d => d.start >= view.state.doc.line(f.start).from && d.end <= view.state.doc.line(f.end).to);
  SlideXTikZCanvas.open({
    getSource: source, figureId: first?.id,
    apply: changes => edit(changes, 'tikz'),
    history: redo => (redo ? CM.redo(view) : CM.undo(view)),
    finished: () => { view.focus(); if (!S.live) compileFrame(); },
    async insert() {
      applyFrames(await api.parseFrames(source()));
      const current = frameAt(cursorLine()) || S.frame;
      if (!current || current.kind !== 'env') throw Error('Select a frame environment first.');
      const text = source(), id = 'figure-' + Date.now().toString(36);
      const changes = [{ from: view.state.doc.line(current.end).from, insert: '\n' + SlideXTikZ.picture(id) + '\n' }];
      const document = text.indexOf('\\begin{document}');
      if (document < 0) throw Error('No document environment found.');
      let packages = '';
      if (!/\\usepackage(?:\[[^\]]*\])?\{[^}]*\btikz\b/.test(text)) packages += '\\usepackage{tikz}\n';
      if (!/\\usetikzlibrary\{[^}]*shapes.geometric/.test(text)) packages += '\\usetikzlibrary{shapes.geometric}\n';
      if (packages) changes.push({ from: document, insert: packages });
      edit(changes.sort((a, b) => a.from - b.from), 'tikz'); return id;
    },
  });
};
