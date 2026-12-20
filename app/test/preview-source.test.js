'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../viewer/preview-source');
const M = require('../../viewer/tikz-model');
const apply = (source, edits) => [...edits].sort((a,b)=>b.from-a.from).reduce((s,c)=>s.slice(0,c.from)+c.insert+s.slice(c.to),source);
const remove = (source, kind, line=1, extra={}) => apply(source,P.changes(source,{kind,line,...extra}));

test('deleting a nested figure preserves its overlay, other text and comment', () => {
  const source = String.raw`\visible<2->{\includegraphics[width={.5\linewidth}]{folder/{a}.pdf}} % keep`;
  assert.equal(remove(source,'figure'),String.raw`\visible<2->{} % keep`);
});
test('standalone movie deletion removes its line break and preserves CRLF neighbors', () => {
  const source = 'before\r\n  \\slidemovie[width=.4\\linewidth]{clip.mp4}\\\\[1mm]\r\nafter\r\n';
  assert.equal(remove(source,'figure',2),'before\r\nafter\r\n');
});
test('multiline graphics arguments are removed as a unit', () => {
  const source = 'before\n\\includegraphics[width=.5\\linewidth]{\nfigure.pdf}\nafter';
  assert.equal(remove(source,'figure',2),'before\nafter');
});
test('nested box deletion preserves its outer frame and adjacent box', () => {
  const source = '\\begin{frame}\n\\begin{tcolorbox}\na\n\\begin{tcolorbox}\nb\n\\end{tcolorbox}\n\\end{tcolorbox}\n\\keybox{keep}\n\\end{frame}';
  assert.equal(remove(source,'tcolorbox',2),'\\begin{frame}\n\\keybox{keep}\n\\end{frame}');
  assert.equal(remove('\\keybox{a {nested} argument} % keep','macrobox',1,{name:'keybox'}),' % keep');
});
test('textblock deletion balances nested environments', () => {
  const source = '\\begin{textblock*}{3cm}(0cm,0cm)\n\\begin{center}x\\end{center}\n\\end{textblock*}\nkeep';
  assert.equal(remove(source,'textblock'),'keep');
});
test('node deletion ignores label semicolons, escaped braces, and comments', () => {
  const source = String.raw`\node at (1,2) {a; \{b\}}; % keep`;
  assert.equal(remove(source,'node'),' % keep');
  assert.equal(P.changes('\\node (a) at (1,2) {};\n\\draw (a) -- (b);',{kind:'node',line:1}),null);
});
test('preview deletion of a managed TikZ node cascades only its connections', () => {
  let source = M.picture('diagram');
  for(const id of ['a','b'])source=apply(source,M.changes(M.diagrams(source)[0],{kind:'add',object:{type:'node',id,shape:'diamond',x:2,y:2,w:2,h:1,label:'$p$',stroke:'black',fill:'none',line:.8}}));
  source=apply(source,M.changes(M.diagrams(source)[0],{kind:'add',object:{type:'edge',id:'e',from:'a',to:'b',arrow:true,stroke:'black',line:.8}}));
  const line=source.slice(0,M.diagrams(source)[0].objects[0].start).split('\n').length;
  assert.deepEqual(M.diagrams(remove(source,'node',line))[0].objects.map(o=>o.id),['b']);
});
test('text deletion preserves structure and removes a whole equation', () => {
  assert.equal(remove('first\nText with \\textbf{formatting}.\nlast','text',2),'first\nlast');
  const source='\\begin{frame}\n\\begin{equation}\nE=mc^2\n\\end{equation}\n\\end{frame}';
  assert.equal(remove(source,'text',3),'\\begin{frame}\n\\end{frame}');
  for(const line of ['\\end{frame}','\\begin{frame}{Title}','text {unbalanced','\\frametitle{Title}','$$','\\['])assert.equal(P.changes(line,{kind:'text',line:1}),null);
});
test('deleting a list item includes its continuation and nested content', () => {
  const source='\\begin{itemize}\n\\item first\ncontinued\n\\begin{itemize}\n\\item nested\n\\end{itemize}\n\\item keep\n\\end{itemize}';
  assert.equal(remove(source,'text',2),'\\begin{itemize}\n\\item keep\n\\end{itemize}');
  assert.equal(remove('\\begin{itemize}\n\\item only\n\\end{itemize}\nkeep','text',2),'keep');
});
test('ambiguous or unsupported source is not deleted', () => {
  for(const source of ['\\includegraphics{a} \\includegraphics{b}','% \\includegraphics{a}','\\includegraphics{missing','\\begin{tcolorbox}\nnot closed'])assert.equal(P.changes(source,{kind:source.includes('tcolorbox')?'tcolorbox':'figure',line:1}),null);
});
test('managed preview mapping distinguishes empty nodes and connector strokes', () => {
  const diagram={editable:true,w:10,h:5,objects:[
    {type:'node',id:'a',shape:'triangle',x:2,y:3,w:2,h:1.5,label:''},
    {type:'node',id:'b',shape:'rectangle',x:7,y:3,w:2,h:1,label:''},
    {type:'edge',id:'edge',from:'a',to:'b'}
  ]};
  const mapped=P.objects(diagram,{page:1,x:20,y:30,w:200,h:100});
  assert.deepEqual(mapped[0].box,{page:1,x:40,y:55,w:40,h:30});
  assert.deepEqual(mapped[1].box,{page:1,x:140,y:60,w:40,h:20});
  assert.equal(mapped[2].hitTest(110,70),true);
  assert.equal(mapped[2].hitTest(60,70),false); // node wins over its connector
  assert.equal(mapped[2].hitTest(110,85),false);
  assert.deepEqual(P.objects({...diagram,editable:false},{x:0,y:0,w:200,h:100}),[]);
});
