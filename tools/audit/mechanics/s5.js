const fs=require('fs'),path=require('path'),os=require('os');
const RAW=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAW+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const root=path.join(os.homedir(),'.claude/projects');
const main=new Map();
for(const p of fs.readdirSync(root)){const d=path.join(root,p);try{for(const f of fs.readdirSync(d))if(f.endsWith('.jsonl'))main.set(f.slice(0,-6),path.join(d,f));}catch{}}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const bySess={};for(const r of idx)(bySess[r.session_id]=bySess[r.session_id]||[]).push(r);
// pick session with most main-thread rows
const sid=Object.keys(bySess).sort((a,b)=>bySess[b].filter(r=>/repl_main/.test(r.query_source)).length-bySess[a].filter(r=>/repl_main/.test(r.query_source)).length)[+process.argv[2]||0];
const file=main.get(sid);
const reqs=new Map(),blobs=new Map(),shapes=new Map(),refOfUuid=new Map();const rowsByLine=[];
let ln=0;const uuidRole=new Map();
for(const line of fs.readFileSync(file,'utf8').split('\n')){ln++; if(!line)continue; let r;try{r=JSON.parse(line)}catch{continue}
  if(r.type==='api-request')reqs.set(r.id,{...r,ln}); else if(r.type==='api-request-blob')blobs.set(r.hash,{m:r.message,ln}); else if(r.type==='api-request-shape')shapes.set(r.shapeHash,r.shape);
  else if(r.type==='assistant'&&r.requestRef)refOfUuid.set(r.uuid,r.requestRef);}
const rs=bySess[sid].filter(r=>refOfUuid.has(r.message_uuid)).slice(0,14);
const btypes=(m)=>m.role[0]+':'+(typeof m.content==='string'?'str':m.content.map(b=>b.type).join('+'));
let sysDiff=null;
for(const r of rs){const q=reqs.get(refOfUuid.get(r.message_uuid));const raw=JSON.parse(fs.readFileSync(path.join(RAW,path.basename(r.request_file)),'utf8'));
  console.log('req ln',q.ln,'thread',q.thread.type,'base',q.base?'y':'n','keep',q.keep,'tail',q.tail.length,'| raw n',raw.messages.length,'hasTools',!!raw.tools,'hasSystem',raw.system!==undefined);
  console.log('   tail:',q.tail.map(h=>blobs.has(h)?btypes(blobs.get(h).m):'∅').join(' | ').slice(0,400));
  console.log('   raw :',raw.messages.map(btypes).join(' | ').slice(0,400));
  const sh=shapes.get(q.shapeHash);
  if(raw.system&&sh&&!sysDiff){ sysDiff={rawN:raw.system.length,shN:sh.system.length,rawKeys:raw.system.map(b=>Object.keys(b).join('/')),shKeys:sh.system.map(b=>typeof b==='string'?'string':Object.keys(b).join('/')),textEq:raw.system.map((b,i)=>{const s=sh.system[i];const t=typeof s==='string'?s:s&&s.text;return t===b.text}), rawLens:raw.system.map(b=>b.text.length), shLens:sh.system.map(s=>(typeof s==='string'?s:s.text||'').length), toolKeys:[...new Set(raw.tools.flatMap(t=>Object.keys(t)))], defer:raw.tools.filter(t=>t.defer_loading).length, ntools:raw.tools.length}; }
}
console.log(JSON.stringify(sysDiff));
