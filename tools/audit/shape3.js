const fs=require('fs'),path=require('path'),os=require('os');
const shape=(v,d=0)=>{if(v===null)return 'null';if(Array.isArray(v))return '['+(v.length?shape(v[0],d+1):'')+']x'+v.length;if(typeof v==='object'){if(d>4)return '{…}';return '{'+Object.keys(v).slice(0,30).map(k=>k+':'+shape(v[k],d+1)).join(', ')+'}'}if(typeof v==='string')return 'str('+v.length+')';return typeof v==='number'?'num':typeof v};
const root=path.join(os.homedir(),'.claude','projects');
// newest transcript with api-request-shape
let best=null;for(const p of fs.readdirSync(root)){const d=path.join(root,p);let fl=[];try{fl=fs.readdirSync(d)}catch{}for(const f of fl.filter(x=>x.endsWith('.jsonl'))){const fp=path.join(d,f);const st=fs.statSync(fp);if(st.size>300000&&st.size<6e6&&(!best||st.mtimeMs>best.m))best={f:fp,m:st.mtimeMs}}}
const rows=fs.readFileSync(best.f,'utf8').split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return {}}});
const g=(t)=>rows.filter(r=>r.type===t);
const sh=g('api-request-shape'),bl=g('api-request-blob'),ar=g('api-request'),as=g('assistant');
console.log('rows',rows.length,'shapes',sh.length,'blobs',bl.length,'api-requests',ar.length,'assistant lines',as.length,'distinct msg ids',new Set(as.map(r=>r.message&&r.message.id)).size);
if(sh[0]){console.log('\nshape:',shape(sh[0].shape).slice(0,900));const s=sh[0].shape;console.log('system text bytes',JSON.stringify(s.system||'').length,'tools bytes',JSON.stringify(s.tools||'').length,'tool0 keys',s.tools&&s.tools[0]&&Object.keys(s.tools[0]).join(','),'desc len',s.tools&&s.tools[0]&&String(s.tools[0].description||'').length)}
if(ar[0]){const a=ar[ar.length-1];console.log('\napi-request(last):',shape(a).slice(0,1200));console.log('keep',a.keep,'tail len',a.tail&&a.tail.length,'base',typeof a.base,a.base&&String(a.base).length,'thread',JSON.stringify(a.thread&&Object.fromEntries(Object.entries(a.thread).map(([k,v])=>[k,k==='type'?v:typeof v]))))}
const hashes=new Set(bl.map(b=>b.hash));let tails=0,found=0;for(const a of ar)for(const h of a.tail||[]){tails++;if(hashes.has(h))found++}
console.log('tail hashes',tails,'resolved in blobs',found);
const reqIds=new Set(ar.map(a=>a.id));const refs=as.filter(r=>r.requestRef);console.log('assistant lines with requestRef',refs.length,'resolving to api-request.id',refs.filter(r=>reqIds.has(r.requestRef)).length,'| requestId sample prefix',refs[0]&&String(refs[0].requestId).slice(0,4));
console.log('blob roles',[...new Set(bl.map(b=>b.message&&b.message.role))].join(','),'blob bytes total',bl.reduce((n,b)=>n+JSON.stringify(b.message).length,0));
console.log('thinkingDisplay values',[...new Set(as.map(r=>r.thinkingDisplay).filter(Boolean))].join(','),'| promptCacheRequested',[...new Set(as.map(r=>r.promptCacheRequested).filter(Boolean))].join(','),'| perTurnEffort',[...new Set(as.map(r=>r.perTurnEffort).filter(Boolean))].join(','));
// raw response extras
const raw=path.join(os.homedir(),'.claude-trace','raw');const idx=fs.readFileSync(path.join(raw,'index.jsonl'),'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
const seen=new Map();for(const r of idx.slice(-400)){let p,q;try{p=JSON.parse(fs.readFileSync(path.join(raw,path.basename(r.response_file)),'utf8'));q=JSON.parse(fs.readFileSync(path.join(raw,path.basename(r.request_file)),'utf8'))}catch{continue}
 for(const [k,v] of [['resp.diagnostics',p.diagnostics],['resp.context_management',p.context_management],['resp.stop_details',p.stop_details],['resp.input_transformations',p.input_transformations],['resp.container',p.container],['req.safeguards',q.safeguards],['req.diagnostics',q.diagnostics],['req.fallbacks',q.fallbacks],['usage.iterations',p.usage&&p.usage.iterations],['tool_use.caller',(p.content||[]).filter(b=>b.type==='tool_use').map(b=>b.caller)[0]]]){if(v==null)continue;const s=shape(v);const key=k+' :: '+s;seen.set(key,(seen.get(key)||0)+1)}}
console.log('\n## raw extras');for(const [k,v] of [...seen].sort((a,b)=>b[1]-a[1]).slice(0,30))console.log(v+'x '+k.slice(0,420));
// enum-ish values of diagnostics
const enums=new Map();for(const r of idx.slice(-400)){let p;try{p=JSON.parse(fs.readFileSync(path.join(raw,path.basename(r.response_file)),'utf8'))}catch{continue}const walk=(v,k)=>{if(v&&typeof v==='object'){for(const [a,b] of Object.entries(v))walk(b,k+'.'+(Array.isArray(v)?'[]':a))}else if(typeof v==='string'&&v.length<40&&!/[0-9a-f]{12}/.test(v)){const key=k+'='+v;enums.set(key,(enums.get(key)||0)+1)}};walk(p.diagnostics,'diagnostics');walk(p.stop_details,'stop_details');walk(p.context_management,'ctxmgmt');walk(p.input_transformations,'input_transformations')}
console.log('\n## enum values');for(const [k,v] of [...enums].sort((a,b)=>b[1]-a[1]).slice(0,30))console.log(v+'x '+k);
