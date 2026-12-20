'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const S = require('../../viewer/slide-source');
const M = require('../../viewer/tikz-model');
const { parseFrames } = require('../editor');

test('blank frames have no title or content and receive unused labels', () => {
  const lines = S.blank(['blank-slide', 'blank-slide-2', null]);
  const source = lines.join('\n'), frame = parseFrames(source)[0];
  assert.equal(frame.label, 'blank-slide-3');
  assert.equal(frame.title, '');
  assert.equal(lines[1], '');
  assert.match(lines[0], /,plain\]/);
});
test('duplication keeps overlays, custom commands, notes and comments', () => {
  const lines = [
    '% keep this comment',
    '\\begin{frame}[fragile,label=talk]{Custom title}',
    '\\only<2->{\\custommacro{a {nested} argument}}',
    '\\note{Keep these notes}',
    '\\end{frame}',
  ];
  const copy = S.duplicate(lines, 1, 'talk', ['talk','talk-copy'], lines.join('\n'));
  assert.equal(copy[1], '\\begin{frame}[fragile,label=talk-copy-2]{Custom title}');
  assert.deepEqual([copy[0],...copy.slice(2)], [lines[0],...lines.slice(2)]);
  assert.equal(lines[1], '\\begin{frame}[fragile,label=talk]{Custom title}');
});
test('duplicated TikZ figures remain independently editable', () => {
  const lines = ['\\begin{frame}[label=diagram]{Diagram}', M.picture('drawing'), '\\end{frame}'].join('\n').split('\n');
  const copy = S.duplicate(lines,0,'diagram',['diagram'],lines.join('\n'));
  const combined = lines.join('\n')+'\n'+copy.join('\n');
  const diagrams = M.diagrams(combined);
  assert.deepEqual(diagrams.map(d=>d.id),['drawing','drawing-copy']);
  assert.ok(diagrams.every(d=>d.editable));
  const next = S.duplicate(lines,0,'diagram',['diagram','diagram-copy'],combined);
  assert.ok(next.join('\n').includes('slidex-tikz:begin drawing-copy-2'));
});
test('custom frame macros retain their argument structure', () => {
  const lines = ['\\cframe{label=custom}{Title}{', '\\custombody', '}'];
  const copy = S.duplicate(lines,0,'custom',['custom'],lines.join('\n'));
  assert.equal(parseFrames(copy.join('\n'))[0].label,'custom-copy');
  assert.deepEqual(copy.slice(1),lines.slice(1));
});
test('an empty slide and its duplicate compile into two real Beamer pages', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slidex-blank-test-'));
  try {
    const blank=S.blank([]), copy=S.duplicate(blank,0,'blank-slide',['blank-slide'],blank.join('\n'));
    const source='\\documentclass{beamer}\n\\begin{document}\n'+blank.join('\n')+'\n'+copy.join('\n')+'\n\\end{document}\n';
    fs.writeFileSync(path.join(dir,'blank.tex'),source);
    const r=spawnSync('pdflatex',['-no-shell-escape','-halt-on-error','-interaction=nonstopmode','blank.tex'],{cwd:dir,env:{...process.env,PATH:process.env.PATH+':/Library/TeX/texbin'},encoding:'utf8',timeout:60000});
    assert.equal(r.status,0,r.stdout?.slice(-2500)||r.error?.message);
    assert.match(r.stdout,/Output written on blank\.pdf \(2 pages/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
