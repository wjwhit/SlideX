'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const M=require('../../viewer/tikz-model'),fs=require('fs'),os=require('os'),path=require('path'),{spawnSync}=require('child_process');
const node=(id,shape='rectangle')=>({type:'node',id,shape,x:2,y:2,w:2,h:1,label:'$p_{1}$',stroke:'black',fill:'none',line:.8,dashed:false});
const apply=(s,edits)=>[...edits].sort((a,b)=>b.from-a.from).reduce((s,c)=>s.slice(0,c.from)+c.insert+s.slice(c.to),s);
function add(s,o){return apply(s,M.changes(M.diagrams(s)[0],{kind:'add',object:o}));}
test('all shapes survive serialization and reopening with mathematics',()=>{
 let s=M.picture('diagram');
 M.shapes.forEach((shape,i)=>{s=add(s,node('n'+i,shape));});
 const d=M.diagrams(s)[0];assert.equal(d.editable,true);assert.equal(d.objects.length,M.shapes.length);assert.deepEqual(d.objects.map(o=>o.shape),M.shapes);
 assert.ok(d.objects.every(o=>o.label==='$p_{1}$'));
});
test('moving one object only patches its command and retains surrounding LaTeX',()=>{
 let s='\\custommacro{Keep me}\n'+M.picture('diagram')+'\n% Keep comment';s=add(s,node('a'));s=add(s,node('b'));
 const d=M.diagrams(s)[0],a=d.objects[0],b=d.objects[1];const out=apply(s,M.changes(d,{kind:'update',object:{...a,x:4}}));
 assert.equal(out,s.slice(0,a.start)+M.command({...a,x:4})+s.slice(a.end));
 assert.ok(out.includes(s.slice(b.start,b.end)));
});
test('deleting a node deletes only its attached edges',()=>{
 let s=add(add(M.picture('diagram'),node('a')),node('b'));
 s=add(s,{type:'edge',id:'edge1',from:'a',to:'b',arrow:true,stroke:'blue',line:.8,dashed:true});
 const d=M.diagrams(s)[0];assert.equal(d.editable,true);
 const out=apply(s,M.changes(d,{kind:'delete',object:d.objects[0]}));
 assert.deepEqual(M.diagrams(out)[0].objects.map(o=>o.id),['b']);
});
test('custom syntax locks the diagram instead of silently rewriting it',()=>{
 const s=M.picture('diagram').replace('\\end{tikzpicture}','\\draw (0,0) circle (1);\n\\end{tikzpicture}');
 const d=M.diagrams(s)[0];assert.equal(d.editable,false);assert.throws(()=>M.changes(d,{kind:'add',object:node('a')}));
});
test('labels reject unbalanced braces, comments and environment escapes',()=>{
 assert.equal(M.validLabel('$p_{1}$'),true);
 for(const label of ['bad}','a% comment','\\end{tikzpicture}','line\nbreak'])assert.equal(M.validLabel(label),false);
});
test('multiple diagrams retain independent source spans',()=>{
 const s=M.picture('one')+'\n'+M.picture('two');const d=M.diagrams(s);assert.equal(d.length,2);assert.equal(s.slice(d[1].start,d[1].end),M.picture('two'));
});
test('outline-free shapes retain their identity',()=>{
 for(const shape of M.shapes){const s=add(M.picture('diagram'),{...node('a',shape),stroke:'none'});const d=M.diagrams(s)[0];assert.equal(d.editable,true);assert.equal(d.objects[0].shape,shape);}
});
test('CRLF edits preserve neighboring source and line endings',()=>{
 let s=(M.picture('diagram')+'\n% keep').replace(/\n/g,'\r\n');s=add(add(s,node('a')),node('b'));
 const d=M.diagrams(s)[0];assert.equal(d.editable,true);
 const out=apply(s,M.changes(d,{kind:'delete',object:d.objects[0]}));
 assert.equal(out,s.slice(0,d.objects[0].start)+s.slice(d.objects[0].end+2));assert.ok(out.endsWith('\r\n% keep'));assert.equal(M.diagrams(out)[0].objects.length,1);
});
test('damaged structure, duplicate names, and dangling edges disable edits',()=>{
 const base=add(M.picture('diagram'),node('a'));
 for(const s of [base.replace('\\begin{tikzpicture}[x=1cm,y=1cm]',''),base.replace('\\end{tikzpicture}',''),base+'\n'+base,add(base,node('a')),add(base,{type:'edge',id:'e',from:'a',to:'missing',arrow:true,stroke:'black',line:.8})])assert.equal(M.diagrams(s)[0].editable,false);
});
test('generated shapes and attached arrow compile in real Beamer',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slidex-tikz-test-'));
 try{
 let s=M.picture('diagram');M.shapes.forEach((shape,i)=>{s=add(s,{...node('n'+i,shape),x:1.5+3*(i%3),y:4.5-1.6*Math.floor(i/3)});});
 s=add(s,{type:'edge',id:'edge',from:'n0',to:'n1',arrow:true,stroke:'black',line:.8,dashed:false});
 fs.writeFileSync(path.join(dir,'test.tex'),'\\documentclass{beamer}\n\\usepackage{tikz}\n\\usetikzlibrary{shapes.geometric}\n\\begin{document}\n\\begin{frame}\n'+s+'\n\\end{frame}\n\\end{document}');
 const r=spawnSync('pdflatex',['-no-shell-escape','-halt-on-error','-interaction=nonstopmode','test.tex'],{cwd:dir,env:{...process.env,PATH:process.env.PATH+':/Library/TeX/texbin'},encoding:'utf8',timeout:60000});
 assert.equal(r.status,0,r.stdout?.slice(-3000)||r.error?.message);assert.ok(fs.statSync(path.join(dir,'test.pdf')).size>1000);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
