/* A deliberately bounded TikZ grammar. Source spans, not a second saved model. */
(function(root) {
'use strict';
const shapeOptions = {
 rectangle:'rectangle', 'rounded rectangle':'rectangle,rounded corners',
 circle:'circle', ellipse:'ellipse', diamond:'diamond',
 triangle:'regular polygon,regular polygon sides=3',
 hexagon:'regular polygon,regular polygon sides=6', text:'rectangle,draw=none'
};
const shapes=Object.keys(shapeOptions);
const colors=['black','blue','red','orange','green','gray','white','none'];
function validLabel(s) {
  let depth=0;
  if (/[\r\n%]/.test(s) || /\\(?:end|begin|verb|catcode|input|include)\b/.test(s)) return false;
  for(let i=0;i<s.length;i++){if(s[i]==='\\'){i++;continue;}if(s[i]==='{')depth++;if(s[i]==='}'&&--depth<0)return false;}
  return depth===0;
}
function fmt(n){if(!Number.isFinite(+n))throw Error('Invalid dimension');return String(Math.round(+n*1000)/1000);}
function command(o) {
 if(!/^[a-z][\w-]*$/i.test(o.id))throw Error('Invalid object name');
 if(!colors.includes(o.stroke)||!(+fmt(o.line)>0))throw Error('Choose a stroke color and positive line width.');
 if(o.type==='edge') {
  if(![o.from,o.to].every(x=>/^[a-z][\w-]*$/i.test(x)))throw Error('Invalid connector');
  return `\\draw[${o.arrow?'->':'-'},draw=${o.stroke},line width=${fmt(o.line)}pt${o.dashed?',dashed':''}] (${o.from}) -- (${o.to}); % slidex-object:${o.id}`;
 }
 if(!(+fmt(o.w)>0&&+fmt(o.h)>0))throw Error('Sizes must be positive.');
 if(!shapes.includes(o.shape)||!colors.includes(o.stroke)||!colors.includes(o.fill)||!validLabel(o.label))throw Error('Use balanced LaTeX labels without line breaks or comments.');
 const shape=shapeOptions[o.shape];
 return `\\node[${shape},draw=${o.shape==='text'?'none':o.stroke},fill=${o.fill},line width=${fmt(o.line)}pt,minimum width=${fmt(o.w)}cm,minimum height=${fmt(o.h)}cm,inner sep=2pt${o.dashed?',dashed':''}] (${o.id}) at (${fmt(o.x)},${fmt(o.y)}) {${o.label}}; % slidex-object:${o.id}`;
}
function picture(id,w=10,h=5.5) {
 return `% slidex-tikz:begin ${id} ${fmt(w)} ${fmt(h)}\n\\begin{tikzpicture}[x=1cm,y=1cm]\n\\path[use as bounding box] (0,0) rectangle (${fmt(w)},${fmt(h)});\n\\end{tikzpicture}\n% slidex-tikz:end ${id}`;
}
function diagrams(source) {
 const out=[],re=/^% slidex-tikz:begin ([\w-]+) ([\d.]+) ([\d.]+)\r?\n/gm;let m;
 while((m=re.exec(source))) {
  const endMarker=`% slidex-tikz:end ${m[1]}`,end=source.indexOf(endMarker,re.lastIndex);if(end<0)continue;
  const finish=end+endMarker.length,body=source.slice(re.lastIndex,end),lines=body.split('\n');
  const d={id:m[1],w:+m[2],h:+m[3],start:m.index,end:finish,insert:source.lastIndexOf('\\end{tikzpicture}',end),objects:[],editable:true,newline:source.includes('\r\n')?'\r\n':'\n'};
  let pos=re.lastIndex;
  const clean=lines.map(line=>line.replace(/\r$/, ''));
  if(clean.filter(line=>line===String.raw`\begin{tikzpicture}[x=1cm,y=1cm]`).length!==1||clean.filter(line=>line==='\\end{tikzpicture}').length!==1||clean.filter(line=>line===`\\path[use as bounding box] (0,0) rectangle (${fmt(d.w)},${fmt(d.h)});`).length!==1)d.editable=false;
  for(const raw of lines){
   const line=raw.replace(/\r$/, ''),start=pos;pos+=raw.length+1;
   if(!line.trim()||line===String.raw`\begin{tikzpicture}[x=1cm,y=1cm]`||line==='\\end{tikzpicture}'||line===`\\path[use as bounding box] (0,0) rectangle (${fmt(d.w)},${fmt(d.h)});`)continue;
   let o=null;
   const node=/^\\node\[(.*?)\] \(([\w-]+)\) at \(([^,]+),([^)]*)\) \{(.*)\}; % slidex-object:([\w-]+)$/.exec(line);
   const edge=/^\\draw\[(->|-)\,draw=(\w+),line width=([\d.]+)pt(,dashed)?\] \(([\w-]+)\) -- \(([\w-]+)\); % slidex-object:([\w-]+)$/.exec(line);
   if(node) {
    const opts=node[1],get=k=>new RegExp('(?:^|,)'+k+'=([^,]+)').exec(opts)?.[1];
    o={type:'node',id:node[2],x:+node[3],y:+node[4],label:node[5],shape:opts.startsWith('rectangle,rounded corners')?'rounded rectangle':opts.split(',')[0],stroke:get('draw'),fill:get('fill'),line:parseFloat(get('line width')),w:parseFloat(get('minimum width')),h:parseFloat(get('minimum height')),dashed:opts.includes(',dashed')};
    o.shape=[...shapes].sort((a,b)=>shapeOptions[b].length-shapeOptions[a].length).find(shape=>opts.startsWith(shapeOptions[shape]+',draw='))||o.shape;
    if(opts.startsWith('rectangle,draw=none,draw=none,'))o.shape='text';
    if(node[6]!==o.id)o=null;
   } else if(edge)o={type:'edge',id:edge[7],arrow:edge[1]==='->',stroke:edge[2],line:+edge[3],dashed:!!edge[4],from:edge[5],to:edge[6]};
   try{if(!o||command(o)!==line)throw Error();}catch{d.editable=false;continue;}
   d.objects.push({...o,start,end:start+line.length});
  }
  const nodes=new Set(d.objects.filter(o=>o.type==='node').map(o=>o.id));
  if(new Set(d.objects.map(o=>o.id)).size!==d.objects.length||d.objects.some(o=>o.type==='edge'&&(!nodes.has(o.from)||!nodes.has(o.to))))d.editable=false;
  if(!(d.w>0&&d.h>0&&d.insert>m.index))d.editable=false;
  out.push(d);re.lastIndex=finish;
 }
 const ids=new Set();const duplicates=new Set();for(const d of out){if(ids.has(d.id))duplicates.add(d.id);ids.add(d.id);}for(const d of out)if(duplicates.has(d.id))d.editable=false;
 return out;
}
function changes(d,action) {
 if(!d.editable)throw Error('This figure contains unsupported TikZ. Edit its source directly.');
 if(action.kind==='add')return [{from:d.insert,to:d.insert,insert:command(action.object)+d.newline}];
 const old=d.objects.find(o=>o.id===action.object.id);if(!old)throw Error('Object no longer exists');
 if(action.kind==='update')return [{from:old.start,to:old.end,insert:command(action.object)}];
 if(action.kind==='delete')return d.objects.filter(o=>o.id===old.id||o.type==='edge'&&(o.from===old.id||o.to===old.id)).map(o=>({from:o.start,to:o.end+d.newline.length,insert:''}));
 throw Error('Unknown edit');
}
// Handle directions use TikZ coordinates: north increases y. The opposite
// edge stays fixed; a circle (or Shift-resize) keeps its aspect ratio.
const handles = {
 nw: { x: -1, y: 1, cursor: 'nwse-resize' }, n: { x: 0, y: 1, cursor: 'ns-resize' },
 ne: { x: 1, y: 1, cursor: 'nesw-resize' }, e: { x: 1, y: 0, cursor: 'ew-resize' },
 se: { x: 1, y: -1, cursor: 'nwse-resize' }, s: { x: 0, y: -1, cursor: 'ns-resize' },
 sw: { x: -1, y: -1, cursor: 'nesw-resize' }, w: { x: -1, y: 0, cursor: 'ew-resize' },
};
function transform(object, handle, dx, dy, options = {}) {
 if (object.type !== 'node' || !Number.isFinite(dx) || !Number.isFinite(dy)) throw Error('Invalid shape gesture');
 const snap = n => options.snap > 0 ? Math.round(n / options.snap) * options.snap : n;
 dx = snap(dx); dy = snap(dy);
 const o = { ...object, h: object.shape === 'circle' ? object.w : object.h };
 const round = n => Math.round(n * 1000) / 1000;
 const clamp = (n, lo, hi) => Math.max(lo, Math.min(Math.max(lo, hi), n));
 const bounds = options.bounds;
 if (!handle) {
  const x = bounds ? clamp(o.x + dx, o.w / 2, bounds.w - o.w / 2) : o.x + dx;
  const y = bounds ? clamp(o.y + dy, o.h / 2, bounds.h - o.h / 2) : o.y + dy;
  return { ...o, x: round(x), y: round(y) };
 }
 const direction = handles[handle];
 if (!direction) throw Error('Unknown resize handle');
 const { x: hx, y: hy } = direction, min = .25;
 const left = o.x - o.w / 2, right = o.x + o.w / 2, bottom = o.y - o.h / 2, top = o.y + o.h / 2;
 const maxW = bounds ? hx > 0 ? bounds.w - left : hx < 0 ? right : 2 * Math.min(o.x, bounds.w - o.x) : Infinity;
 const maxH = bounds ? hy > 0 ? bounds.h - bottom : hy < 0 ? top : 2 * Math.min(o.y, bounds.h - o.y) : Infinity;
 let w = o.w, h = o.h;
 if (o.shape === 'circle' || options.proportional) {
  const sx = hx ? hx * dx / o.w : 0, sy = hy ? hy * dy / o.h : 0;
  const delta = hx && hy ? Math.abs(sx) >= Math.abs(sy) ? sx : sy : hx ? sx : sy;
  const scale = clamp(1 + delta, Math.max(min / o.w, min / o.h), Math.min(maxW / o.w, maxH / o.h));
  w = o.w * scale; h = o.h * scale;
 } else {
  if (hx) w = clamp(o.w + hx * dx, min, maxW);
  if (hy) h = clamp(o.h + hy * dy, min, maxH);
 }
 const x = hx > 0 ? left + w / 2 : hx < 0 ? right - w / 2 : o.x;
 const y = hy > 0 ? bottom + h / 2 : hy < 0 ? top - h / 2 : o.y;
 return { ...o, x: round(x), y: round(y), w: round(w), h: round(h) };
}

const api={diagrams,picture,command,changes,validLabel,shapes,colors,handles,transform};
if(typeof module!=='undefined')module.exports=api;else root.SlideXTikZ=api;
})(typeof window!=='undefined'?window:globalThis);
