const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const {attribute}=require(require('path').join(__dirname, '../../../src/attribution.js'));
const fp=fs.readFileSync(__dirname+'/compact_files.txt','utf8').trim().split('\n')[0];
const rows=[];let ln=0;for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}
const cb=rows.find(r=>r.type==='system'&&r.subtype==='compact_boundary');const B=cb.__line;
const cm=cb.compactMetadata;
const sh=(v)=>Array.isArray(v)?'arr'+v.length+(v.length?'<'+(typeof v[0]==='object'?Object.keys(v[0]).join('/'):typeof v[0])+'>':''):v&&typeof v==='object'?'{'+Object.keys(v).map(k=>k+':'+(typeof v[k]==='object'?(Array.isArray(v[k])?'arr'+v[k].length:'obj'):typeof v[k])).join(',')+'}':typeof v;
console.log('preservedSegment',sh(cm.preservedSegment),'| preservedMessages',sh(cm.preservedMessages));
const lineOfUuid=new Map(rows.filter(r=>r.uuid).map(r=>[r.uuid,r.__line]));
const ps=cm.preservedSegment||{};const info={};for(const k of Object.keys(ps)){if(typeof ps[k]==='string'&&lineOfUuid.has(ps[k]))info[k]='line '+lineOfUuid.get(ps[k]);}
console.log('preservedSegment uuid→line',JSON.stringify(info));
const pm=cm.preservedMessages;if(pm&&typeof pm==='object'){const o={};for(const k of Object.keys(pm)){const v=pm[k];o[k]=Array.isArray(v)?v.map(x=>typeof x==='string'&&lineOfUuid.has(x)?lineOfUuid.get(x):typeof x).slice(0,12):(typeof v==='string'&&lineOfUuid.has(v)?'line '+lineOfUuid.get(v):typeof v==='number'?v:typeof v);}console.log('preservedMessages',JSON.stringify(o));}
let headLine=null,tailLine=null;for(const k of Object.keys(ps)){const l=lineOfUuid.get(ps[k]);if(l!=null){if(/head|start|first/i.test(k))headLine=l;if(/tail|end|last/i.test(k))tailLine=l;}}
const b=S.build(rows);const src=attribute(b.turns,{keepText:true});
const kinds={};let inPres=0,notPres=0;
for(const t of b.turns)for(const s of t.steps){if(s.line<=B||s.kind!=='tool')continue;for(const a of s.argAttr||[])for(const sp of a.spans){const X=src[sp.src];if(X.line==null||X.line>=B)continue;
  const pres=headLine!=null&&tailLine!=null&&X.line>=headLine&&X.line<=tailLine;
  const k=(X.attachmentType||X.part)+':'+X.cat+':'+sp.conf+':'+sp.kind+(pres?':PRESERVED':'');kinds[k]=(kinds[k]||0)+1;if(pres)inPres++;else notPres++;}}
console.log('arg spans → pre-boundary sources',JSON.stringify(kinds),'inPreserved',inPres,'not',notPres,'head',headLine,'tail',tailLine,'B',B);
// flow priorItems and staticLinks dupe/reread across boundary
const fl=require(require('path').join(__dirname, '../../../src/flow.js'));
fl.staticLinks(b.turns,src);
let rr=0,dupAcross=0;const sidLine=new Map();for(const t of b.turns)for(const s of t.steps)sidLine.set(s.sid,s.line);
for(const t of b.turns)for(const s of t.steps)for(const f of s.flags||[])if(f.type==='duplicate'&&s.line>B&&sidLine.get(f.of)<B){dupAcross++;if(f.reread)rr++;}
console.log('duplicate flags after boundary pointing before it',dupAcross,'of which reread',rr);
const last=b.turns[b.turns.length-1];const pri=fl.priorItems(b.turns,last);console.log('priorItems for last turn',pri.length,'from pre-boundary',pri.filter(p=>p.order<B).length);
