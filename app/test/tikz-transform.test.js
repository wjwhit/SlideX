'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const M=require('../../viewer/tikz-model');
const shape=(kind='rectangle')=>({type:'node',id:'shape',shape:kind,x:4,y:3,w:2,h:kind==='circle'?2:1,label:'$p$',stroke:'black',fill:'none',line:.8,dashed:false});
const near=(a,b)=>assert.ok(Math.abs(a-b)<.0011,`${a} differs from ${b}`);
const edges=o=>({left:o.x-o.w/2,right:o.x+o.w/2,bottom:o.y-o.h/2,top:o.y+o.h/2});

test('side handles resize one axis and keep the opposite edge fixed',()=>{
 for(const kind of M.shapes.filter(k=>k!=='circle')){
  const o=shape(kind),before=edges(o);
  for(const handle of ['e','w','n','s']){
   const dir=M.handles[handle],next=M.transform(o,handle,dir.x,dir.y),after=edges(next);
   if(dir.x){near(next.w,3);near(next.h,o.h);near(next.y,o.y);near(dir.x>0?after.left:after.right,dir.x>0?before.left:before.right);}
   else{near(next.h,2);near(next.w,o.w);near(next.x,o.x);near(dir.y>0?after.bottom:after.top,dir.y>0?before.bottom:before.top);}
  }
 }
});
test('all four corner handles keep their opposite corners fixed',()=>{
 const o=shape(),before=edges(o);
 for(const handle of ['nw','ne','sw','se']){
  const dir=M.handles[handle],next=M.transform(o,handle,dir.x*.5,dir.y*.5),after=edges(next);
  near(next.w,2.5);near(next.h,1.5);
  near(dir.x>0?after.left:after.right,dir.x>0?before.left:before.right);
  near(dir.y>0?after.bottom:after.top,dir.y>0?before.bottom:before.top);
 }
});
test('every circle handle keeps a circle round and anchors its opposite side',()=>{
 const o=shape('circle'),before=edges(o);
 for(const[handle,dir]of Object.entries(M.handles)){
  const next=M.transform(o,handle,dir.x*.5,dir.y*.5),after=edges(next);
  near(next.w,next.h);
  if(dir.x)near(dir.x>0?after.left:after.right,dir.x>0?before.left:before.right);
  else near(next.x,o.x);
  if(dir.y)near(dir.y>0?after.bottom:after.top,dir.y>0?before.bottom:before.top);
  else near(next.y,o.y);
 }
});
test('Shift resizing preserves the original aspect ratio, including side handles',()=>{
 const o=shape();
 for(const handle of ['ne','e','n']){
  const next=M.transform(o,handle,.75,.5,{proportional:true});
  near(next.w/next.h,o.w/o.h);
 }
 const small=M.transform(o,'ne',-100,-100,{proportional:true});
 near(small.w,.5);near(small.h,.25);
});
test('crossing the opposite edge cannot flip or collapse a shape',()=>{
 for(const[handle,dir]of Object.entries(M.handles)){
  const o=shape(),next=M.transform(o,handle,-100*dir.x,-100*dir.y);
  assert.ok(next.w>=.25&&next.h>=.25);
  const before=edges(o),after=edges(next);
  if(dir.x)near(dir.x>0?after.left:after.right,dir.x>0?before.left:before.right);
  if(dir.y)near(dir.y>0?after.bottom:after.top,dir.y>0?before.bottom:before.top);
 }
});
test('grid snapping and half-step centers survive a source round trip',()=>{
 const o=shape(),next=M.transform(o,'e',.26,0,{snap:.25});
 near(next.w,2.25);near(next.x,4.125);near(edges(next).left,edges(o).left);
 let source=M.picture('drawing');
 const apply=edits=>{for(const c of [...edits].sort((a,b)=>b.from-a.from))source=source.slice(0,c.from)+c.insert+source.slice(c.to);};
 apply(M.changes(M.diagrams(source)[0],{kind:'add',object:o}));
 const original=source,doc=M.diagrams(source)[0],old=doc.objects[0];
 apply(M.changes(doc,{kind:'update',object:next}));
 assert.equal(source,original.slice(0,old.start)+M.command(next)+original.slice(old.end));
 const reopened=M.diagrams(source)[0];assert.equal(reopened.editable,true);near(reopened.objects[0].x,4.125);
 assert.equal(M.command(M.transform(o,'e',.1,0,{snap:.25})),M.command(o));
});
test('movement and resizing stay within the drawing canvas',()=>{
 const o=shape(),options={bounds:{w:10,h:5.5}};
 const moved=edges(M.transform(o,null,100,100,options));near(moved.right,10);near(moved.top,5.5);
 const resized=edges(M.transform(o,'ne',100,100,options));near(resized.right,10);near(resized.top,5.5);near(resized.left,3);near(resized.bottom,2.5);
 const scaled=M.transform(o,'ne',100,100,{...options,proportional:true});
 near(scaled.w/scaled.h,2);assert.ok(edges(scaled).right<=10&&edges(scaled).top<=5.5);
});
