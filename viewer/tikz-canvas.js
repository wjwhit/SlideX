/* Visual handles write TikZ source through the editor's normal undo transactions. */
(function(){
'use strict';
const M=window.SlideXTikZ, NS='http://www.w3.org/2000/svg';
let host,doc,selected=null,tool='select',connect=null,drag=null,creating=null;
const dialog=document.createElement('dialog');dialog.className='tikz-dialog';
dialog.innerHTML=`<header><strong>TikZ drawing</strong><select aria-label="Figure" id="tk-figures"></select><button id="tk-new">New figure</button><button id="tk-close">Close</button></header>
<div class="tikz-tools"><label><input id="tk-snap" type="checkbox" checked> Snap 0.25 cm</label><span id="tk-instructions">Choose a shape, then click the canvas. Drag shapes to move; drag side or corner handles to resize. Shift keeps proportions; Esc cancels a drag.</span></div>
<div class="tikz-work"><nav id="tk-palette" class="tikz-palette" aria-label="Shapes and drawing tools"></nav><svg id="tk-canvas" tabindex="0" role="group" aria-label="TikZ drawing canvas"></svg><aside><label>Object<select id="tk-objects"></select></label><div class="tikz-object-actions"><button id="tk-duplicate">Duplicate</button><button id="tk-delete">Delete</button></div><label>Label (LaTeX)<input id="tk-label"></label><label>X (cm)<input id="tk-x" type="number" step=".25"></label><label>Y (cm)<input id="tk-y" type="number" step=".25"></label><label>Width (cm)<input id="tk-w" type="number" min=".25" step=".25"></label><label>Height (cm)<input id="tk-h" type="number" min=".25" step=".25"></label><label>Stroke<select id="tk-stroke"></select></label><label>Fill<select id="tk-fill"></select></label><label>Line width (pt)<input id="tk-line" type="number" min=".1" max="10" step=".1"></label><label><input type="checkbox" id="tk-dashed"> Dashed</label><button id="tk-apply">Apply properties</button></aside></div><footer id="tk-status" role="status"></footer>`;
document.body.append(dialog);
const $=id=>dialog.querySelector('#tk-'+id),svg=$('canvas');
for(const name of ['stroke','fill'])for(const color of M.colors){const option=document.createElement('option');option.value=color;option.textContent=color;$(name).append(option);}
const labels={select:'Select / move',rectangle:'Rectangle','rounded rectangle':'Rounded rectangle',circle:'Circle',ellipse:'Oval',diamond:'Diamond',triangle:'Triangle',hexagon:'Hexagon',text:'Text box',arrow:'Arrow',line:'Line'};
const icons={
 select:'<path d="M15 5v25l7-7 5 11 5-2-5-10h11z"/>',
 rectangle:'<rect x="7" y="9" width="38" height="23"/>',
 'rounded rectangle':'<rect x="7" y="9" width="38" height="23" rx="6"/>',
 circle:'<circle cx="26" cy="20" r="14"/>',
 ellipse:'<ellipse cx="26" cy="20" rx="21" ry="12"/>',
 diamond:'<path d="M26 4 48 20 26 36 4 20z"/>',
 triangle:'<path d="M26 4 48 35 4 35z"/>',
 hexagon:'<path d="M15 5h22l13 15-13 15H15L2 20z"/>',
 text:'<path d="M8 6h36v28H8z" fill="none" stroke-dasharray="3 3"/><path d="M17 12h18m-9 0v17m-5 0h10" fill="none"/>',
 arrow:'<path d="M5 31 45 9m-13-1 14 0-5 14" fill="none"/>',
 line:'<path d="M6 32 46 8" fill="none"/>'
};
for(const [group,tools] of [['Tools',['select','text']],['Basic shapes',M.shapes.filter(s=>s!=='text')],['Lines and arrows',['line','arrow']]]){
 const section=document.createElement('section'),title=document.createElement('h3');title.textContent=group;section.append(title);
 const grid=document.createElement('div');grid.className='tikz-shape-grid';section.append(grid);
 for(const name of tools){
  const button=document.createElement('button');button.type='button';button.dataset.tool=name;button.setAttribute('aria-label',labels[name]);button.setAttribute('aria-pressed',String(name==='select'));button.title=labels[name];
  button.innerHTML=`<svg viewBox="0 0 52 40" aria-hidden="true">${icons[name]}</svg><span>${labels[name]}</span>`;
  button.onclick=()=>chooseTool(name);grid.append(button);
 }
 $('palette').append(section);
}
async function chooseTool(name){
 if(drag)cancelDrag();
 if(name!=='select'&&!doc){try{await createFigure();}catch(e){message(e.message);return;}}
 tool=name;connect=null;render();
 for(const button of $('palette').querySelectorAll('[data-tool]'))button.setAttribute('aria-pressed',String(button.dataset.tool===tool));
 message(tool==='select'?'Select a shape to move, resize or delete it.':tool==='line'||tool==='arrow'?'Click the first shape, then the destination shape.':`${labels[tool]}: click the canvas to place it.`);
}
async function createFigure(){
 if(drag)cancelDrag();
 if(creating)return creating;
 creating=(async()=>{const id=await host.insert();selected=null;refresh(id);return id;})();
 $('new').disabled=true;
 try{return await creating;}finally{creating=null;$('new').disabled=false;}
}
function polygon(o){
 const unit={diamond:[[.5,0],[1,.5],[.5,1],[0,.5]],triangle:[[.5,0],[1,1],[0,1]],hexagon:[[.25,0],[.75,0],[1,.5],[.75,1],[.25,1],[0,.5]]}[o.shape];
 return unit?.map(([x,y])=>({x:o.x+(x-.5)*o.w,y:o.y+(.5-y)*o.h}));
}
function message(t){$('status').textContent=t;}
function element(tag,attrs,parent=svg){const e=document.createElementNS(NS,tag);for(const[k,v]of Object.entries(attrs))e.setAttribute(k,v);parent.append(e);return e;}
function refresh(id=doc?.id){
 connect=null;
 const source=host.getSource(),all=M.diagrams(source);doc=all.find(d=>d.id===id);
 $('figures').replaceChildren();const empty=document.createElement('option');empty.value='';empty.textContent='Choose a figure';$('figures').append(empty);for(const d of all){const o=document.createElement('option');o.value=d.id;o.textContent=d.id;$('figures').append(o);}$('figures').value=doc?.id||'';
 render();properties();
}
function commit(action){
 try{const latest=M.diagrams(host.getSource()).find(d=>d.id===doc?.id);if(!latest)throw Error('Figure removed; reopen the drawing tool.');host.apply(M.changes(latest,action));refresh(latest.id);message('Updated LaTeX source. Close this panel to inspect the compiled slide.');}catch(e){message(e.message);}
}
function border(a,b){
 const dx=b.x-a.x,dy=b.y-a.y,rx=a.w/2,ry=(a.shape==='circle'?a.w:a.h)/2;
 if(!dx&&!dy)return{x:a.x,y:a.y};
 const vertices=polygon(a);
 if(vertices){
  const cross=(x,y,u,v)=>x*v-y*u;let near=Infinity;
  for(let i=0;i<vertices.length;i++){const p=vertices[i],q=vertices[(i+1)%vertices.length],ex=q.x-p.x,ey=q.y-p.y,den=cross(dx,dy,ex,ey);if(Math.abs(den)<1e-10)continue;const t=cross(p.x-a.x,p.y-a.y,ex,ey)/den,u=cross(p.x-a.x,p.y-a.y,dx,dy)/den;if(t>=0&&u>=0&&u<=1)near=Math.min(near,t);}
  if(Number.isFinite(near))return{x:a.x+dx*near,y:a.y+dy*near};
 }
 const scale=a.shape==='circle'||a.shape==='ellipse'?1/Math.hypot(dx/rx,dy/ry):1/Math.max(Math.abs(dx)/rx,Math.abs(dy)/ry);
 return{x:a.x+dx*scale,y:a.y+dy*scale};
}
function render(){
 svg.dataset.tool=tool;svg.dataset.editable=String(!!doc?.editable);
 svg.replaceChildren();if(!doc){message('Choose New figure to insert a drawing in the current slide.');return;}
 svg.setAttribute('viewBox',`0 0 ${doc.w*80} ${doc.h*80}`);
 const defs=element('defs',{});const marker=element('marker',{id:'tk-arrow',viewBox:'0 0 10 10',refX:9,refY:5,markerWidth:8,markerHeight:8,orient:'auto-start-reverse'},defs);element('path',{d:'M 0 0 L 10 5 L 0 10 z',fill:'context-stroke'},marker);
 for(let x=0;x<=doc.w;x+=.25)element('line',{x1:x*80,x2:x*80,y1:0,y2:doc.h*80,stroke:'#e7eaf0','stroke-width':.5});
 for(let y=0;y<=doc.h;y+=.25)element('line',{x1:0,x2:doc.w*80,y1:y*80,y2:y*80,stroke:'#e7eaf0','stroke-width':.5});
 const nodes=new Map(doc.objects.filter(o=>o.type==='node').map(o=>[o.id,o]));
 // Connections use named nodes in TikZ, so moving either endpoint keeps them attached.
 for(const o of doc.objects){if(o.type!=='edge')continue;const a=nodes.get(o.from),b=nodes.get(o.to);if(!a||!b)continue;
  const start=border(a,b),end=border(b,a);
  const g=element('g',{'data-id':o.id,class:'tk-edge'});
  const coordinates={x1:start.x*80,y1:(doc.h-start.y)*80,x2:end.x*80,y2:(doc.h-end.y)*80};
  element('line',{...coordinates,stroke:'transparent','stroke-width':12,'pointer-events':'stroke'},g);
  element('line',{...coordinates,stroke:selected===o.id?'#2374e1':o.stroke,'stroke-width':Math.max(2,o.line*2),'stroke-dasharray':o.dashed?'6 4':'none',...(o.arrow?{'marker-end':'url(#tk-arrow)'}:{})},g);
 }

 for(const o of nodes.values()){
  const g=element('g',{'data-id':o.id,class:'tk-node',role:'button','aria-label':o.id+' '+o.label});
  const attrs={fill:o.fill==='none'?'transparent':o.fill,stroke:o.shape==='text'?'none':o.stroke,'stroke-width':Math.max(1,o.line*2),'stroke-dasharray':o.dashed?'6 4':'none'};
  const x=o.x*80,y=(doc.h-o.y)*80,w=o.w*80,h=o.h*80;
  if(polygon(o))element('polygon',{points:polygon(o).map(p=>`${p.x*80},${(doc.h-p.y)*80}`).join(' '),...attrs},g);
  else if(o.shape==='circle'||o.shape==='ellipse')element('ellipse',{cx:x,cy:y,rx:w/2,ry:(o.shape==='circle'?w:h)/2,...attrs},g);
  else element('rect',{x:x-w/2,y:y-h/2,width:w,height:h,rx:o.shape==='rounded rectangle'?10:0,...attrs},g);
  const label=element('text',{x,y,'text-anchor':'middle','dominant-baseline':'middle',fill:'black','font-size':15},g);label.textContent=o.label;
 }
 // Draw handles above all shapes, so overlapping neighbors cannot hide them.
 const active=nodes.get(selected);
 if(active){
  const x=active.x*80,y=(doc.h-active.y)*80,w=active.w*80,h=(active.shape==='circle'?active.w:active.h)*80;
  const overlay=element('g',{'data-id':active.id,class:'tk-selection'});
  element('rect',{x:x-w/2,y:y-h/2,width:w,height:h,fill:'none',stroke:'#2374e1','stroke-width':1.5,'vector-effect':'non-scaling-stroke','pointer-events':'none'},overlay);
  if(tool==='select'&&doc.editable)for(const[name,handle]of Object.entries(M.handles)){
   const hx=x+handle.x*w/2,hy=y-handle.y*h/2;
   const grip=element('g',{'data-resize':name,class:'tk-resize-handle','aria-label':'Resize '+name,style:'cursor:'+handle.cursor},overlay);
   const title=element('title',{},grip);title.textContent='Resize '+name+' (Shift keeps proportions)';
   element('rect',{x:hx-8,y:hy-8,width:16,height:16,fill:'transparent','pointer-events':'all'},grip);
   element('rect',{x:hx-4,y:hy-4,width:8,height:8,fill:'#fff',stroke:'#2374e1','stroke-width':1.5,'vector-effect':'non-scaling-stroke','pointer-events':'none'},grip);
  }
 }

 if(!doc.editable)message('This figure has custom TikZ syntax. Edit it in the source; graphical changes are disabled.');
}
function properties(){
 const o=doc?.objects.find(o=>o.id===selected);$('objects').replaceChildren();
 const empty=document.createElement('option');empty.value='';empty.textContent='Select an object';$('objects').append(empty);
 for(const item of doc?.objects||[]){const option=document.createElement('option');option.value=item.id;option.textContent=item.id;$('objects').append(option);}$('objects').value=o?.id||'';
 for(const key of ['label','x','y','w','h','stroke','fill','line']){$(key).disabled=!o||!doc.editable||!!drag||(key==='h'&&o.shape==='circle')||(o.type==='edge'&&['label','x','y','w','h','fill'].includes(key));$(key).value=(key==='h'&&o?.shape==='circle'?o.w:o?.[key])??'';}
 $('dashed').checked=!!o?.dashed;
 for(const key of ['apply','duplicate','delete','dashed'])$(key).disabled=!o||!doc.editable||!!drag;
}
function point(e,clamp=true){
 const p=svg.createSVGPoint();p.x=e.clientX;p.y=e.clientY;
 const q=p.matrixTransform(svg.getScreenCTM().inverse());
 const snap=n=>$('snap').checked?Math.round(n*4)/4:n;
 return clamp?{x:Math.max(0,Math.min(doc.w,snap(q.x/80))),y:Math.max(0,Math.min(doc.h,snap(doc.h-q.y/80)))}:{x:q.x/80,y:doc.h-q.y/80};
}
function newId(prefix){let i=1;while(doc.objects.some(o=>o.id===prefix+i))i++;return prefix+i;}
function dragCursor(handle){return handle?M.handles[handle].cursor:'move';}
function endCapture(current){
 drag=null;
 delete svg.dataset.dragging;delete dialog.dataset.transforming;
 svg.style.removeProperty('cursor');dialog.style.removeProperty('cursor');
 if(svg.hasPointerCapture(current.pointerId))svg.releasePointerCapture(current.pointerId);
}
function cancelDrag(){
 if(!drag)return;
 const current=drag;endCapture(current);refresh();
 message('Drag cancelled. The source is unchanged.');
}
function updateDrag(e){
 if(!drag||e.pointerId!==drag.pointerId)return;
 if(!drag.started&&Math.hypot(e.clientX-drag.clientX,e.clientY-drag.clientY)<3)return;
 drag.started=true;
 const p=point(e,false),o=drag.object;
 drag.next=M.transform(o,drag.handle,p.x-drag.point.x,p.y-drag.point.y,{snap:$('snap').checked ? .25 : 0,proportional:e.shiftKey,bounds:{w:doc.w,h:doc.h}});
 doc.objects=doc.objects.map(x=>x.id===o.id?drag.next:x);
 render();
 for(const key of ['x','y','w','h'])$(key).value=drag.next[key];
 const n=drag.next;
 message(drag.handle?`Size: ${n.w} × ${n.h} cm · Shift keeps proportions · Esc cancels`:`Position: (${n.x}, ${n.y}) cm · Esc cancels`);
}
svg.addEventListener('pointerdown',e=>{
 if(!doc?.editable||e.button!==0||drag)return;
 const handle=e.target.closest('[data-resize]')?.dataset.resize||null;
 const id=e.target.closest('[data-id]')?.dataset.id,o=doc.objects.find(x=>x.id===id),p=point(e);
 e.preventDefault();svg.focus({preventScroll:true});
 if(tool==='arrow'||tool==='line'){
  if(o?.type!=='node'){message('Click the first shape, then the second shape.');return;}
  if(!connect){connect=o.id;selected=o.id;render();properties();message('Now click the destination shape.');return;}
  if(connect!==o.id){selected=newId('sxe');commit({kind:'add',object:{type:'edge',id:selected,from:connect,to:o.id,arrow:tool==='arrow',stroke:'black',line:.8,dashed:false}});}connect=null;return;
 }
 if(tool!=='select'){
  const shape=tool;selected=newId('sxn');tool='select';
  for(const button of $('palette').querySelectorAll('[data-tool]'))button.setAttribute('aria-pressed',String(button.dataset.tool===tool));
  const node={type:'node',id:selected,shape,x:p.x,y:p.y,w:shape==='circle'?1.5:2,h:['circle','diamond','triangle','hexagon'].includes(shape)?1.5:1,label:shape==='text'?'Text':'',stroke:'black',fill:'none',line:.8,dashed:false};
  const object=M.transform(node,null,0,0,{bounds:{w:doc.w,h:doc.h}});
  commit({kind:'add',object});return;
 }
 selected=id||null;
 if(o?.type==='node'){
  drag={object:{...o},point:point(e,false),handle,pointerId:e.pointerId,clientX:e.clientX,clientY:e.clientY,started:false,source:host.getSource()};
  const cursor=dragCursor(handle);
  svg.dataset.dragging=handle?'resize':'move';dialog.dataset.transforming='true';
  svg.style.cursor=cursor;dialog.style.cursor=cursor;
  svg.setPointerCapture(e.pointerId);
 }
 render();properties();
});
svg.addEventListener('pointermove',updateDrag);
svg.addEventListener('pointerup',e=>{
 if(!drag||e.pointerId!==drag.pointerId)return;
 updateDrag(e);
 const current=drag;endCapture(current);
 if(host.getSource()!==current.source){refresh();message('Source changed during the drag. Please try again.');return;}
 if(current.next&&M.command(current.next)!==M.command(current.object))commit({kind:'update',object:current.next});
 else{refresh();message('Selected shape. Drag its body to move, or a side or corner handle to resize.');}
});
svg.addEventListener('pointercancel',cancelDrag);
svg.addEventListener('lostpointercapture',()=>{if(drag)cancelDrag();});
$('objects').onchange=()=>{selected=$('objects').value;render();properties();};
$('figures').onchange=()=>{if(drag)cancelDrag();selected=null;refresh($('figures').value);};
$('apply').onclick=()=>{const o=doc.objects.find(x=>x.id===selected);if(!o)return;const next={...o};for(const k of ['label','stroke','fill'])if(!$(k).disabled)next[k]=$(k).value;for(const k of ['x','y','w','h','line'])if(!$(k).disabled){next[k]=+$(k).value;if(!Number.isFinite(next[k])||(['w','h','line'].includes(k)&&next[k]<=0)){message('Sizes and line width must be positive.');return;}}if(next.shape==='circle')next.h=next.w;next.dashed=$('dashed').checked;commit({kind:'update',object:next});};
function deleteSelected(){const o=doc?.objects.find(x=>x.id===selected);if(!o||!doc.editable||drag)return;commit({kind:'delete',object:o});selected=null;refresh();}
$('delete').onclick=deleteSelected;
$('duplicate').onclick=()=>{const o=doc.objects.find(x=>x.id===selected);if(!o)return;const next={...o,id:newId(o.type==='node'?'sxn':'sxe')};if(o.type==='node'){next.x+=.25;next.y+=.25;}selected=next.id;commit({kind:'add',object:next});};
$('new').onclick=async()=>{try{await createFigure();}catch(e){message(e.message);}};
$('close').onclick=()=>dialog.close();
dialog.addEventListener('keydown',e=>{if(drag&&e.key==='Escape'){e.preventDefault();e.stopPropagation();cancelDrag();return;}if(e.target.matches('input,select,textarea'))return;if(['Delete','Backspace'].includes(e.key)){e.preventDefault();e.stopPropagation();deleteSelected();return;}if((e.ctrlKey||e.metaKey)&&['z','y'].includes(e.key.toLowerCase())){e.preventDefault();e.stopPropagation();if(drag)cancelDrag();else{host.history(e.shiftKey||e.key.toLowerCase()==='y');refresh();}}});
dialog.addEventListener('close',()=>{if(drag)cancelDrag();host?.finished();});
window.SlideXTikZCanvas={command(name){if(!dialog.open||!['undo','redo'].includes(name))return false;if(drag)cancelDrag();else{host.history(name==='redo');refresh();}return true;},open(adapter){host=adapter;selected=null;doc=null;connect=null;drag=null;tool='select';for(const b of $('palette').querySelectorAll('[data-tool]'))b.setAttribute('aria-pressed',String(b.dataset.tool===tool));refresh(adapter.figureId);dialog.showModal();message('Drawings save as TikZ in your source. Labels here show LaTeX source; the compiled slide renders the mathematics.');}};
})();
