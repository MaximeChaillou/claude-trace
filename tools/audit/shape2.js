// Shapes only (keys, types, sizes, enumerations of short enum-like values). No content.
const fs=require('fs'),path=require('path'),os=require('os');
const cnt=(m,k)=>m.set(k,(m.get(k)||0)+1);
const show=(n,m,lim=60)=>console.log('\n## '+n+'\n'+[...m].sort((a,b)=>b[1]-a[1]).slice(0,lim).map(([k,v])=>k+': '+v).join('\n'));
const shape=(v,d=0)=>{if(v===null)return 'null';if(Array.isArray(v))return '['+(v.length?shape(v[0],d+1):'')+']x'+v.length;if(typeof v==='object'){if(d>2)return '{…}';return '{'+Object.keys(v).slice(0,25).map(k=>k+':'+shape(v[k],d+1)).join(', ')+'}'}if(typeof v==='string')return 'str'+(v.length>40?'('+v.length+')':'');return typeof v};
// ---- raw dir
const raw=path.join(os.homedir(),'.claude-trace','raw');
const qs=new Map(),reqKeys=new Map(),thr=new Map(),roles=new Map(),blk=new Map(),sysShape=new Map(),respKeys=new Map(),cm=new Map(),betas=new Map(),toolKeys=new Map(),ccs=new Map(),models=new Map(),usageK=new Map(),think=new Map(),oc=new Map(),sessions=new Set();
let idx=[];try{idx=fs.readFileSync(path.join(raw,'index.jsonl'),'utf8').split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean)}catch{}
console.log('index rows',idx.length,'keys',idx[0]&&Object.keys(idx[0]).join(','));
let nofile=0,n=0,noMsgUuid=0,iterMulti=0,dupReq=0;const seenReq=new Set();
const reqFilesOnDisk=fs.readdirSync(raw).filter(f=>f.endsWith('.request.json')).length, respOnDisk=fs.readdirSync(raw).filter(f=>f.endsWith('.response.json')).length;
console.log({reqFilesOnDisk,respOnDisk});
for(const r of idx){cnt(qs,r.query_source);sessions.add(r.session_id);if(!r.message_uuid)noMsgUuid++;if(seenReq.has(r.request_id))dupReq++;seenReq.add(r.request_id)}
for(const r of idx.slice(-700)){let q;try{q=JSON.parse(fs.readFileSync(path.join(raw,path.basename(r.request_file)),'utf8'))}catch{nofile++;continue}n++;
  for(const k of Object.keys(q))cnt(reqKeys,k);cnt(models,q.model);
  cnt(thr,q.thread?JSON.stringify(Object.fromEntries(Object.entries(q.thread).map(([k,v])=>[k,k==='type'?v:typeof v]))):'none');
  cnt(sysShape,typeof q.system==='string'?'string':Array.isArray(q.system)?'blocks x'+q.system.length+' cc:'+q.system.map(b=>b.cache_control?(b.cache_control.ttl||'5m')+(b.cache_control.scope?'/'+b.cache_control.scope:''):'-').join(','):String(q.system));
  if(q.context_management)cnt(cm,JSON.stringify(q.context_management).slice(0,300));else cnt(cm,'none');
  for(const b of q.betas||[])cnt(betas,b);
  if(q.thinking)cnt(think,JSON.stringify(q.thinking));if(q.output_config)cnt(oc,JSON.stringify(q.output_config).slice(0,200));
  for(const t of q.tools||[]){for(const k of Object.keys(t))cnt(toolKeys,k);if(t.type)cnt(toolKeys,'type='+t.type)}
  for(const m of q.messages||[]){cnt(roles,m.role+(typeof m.content==='string'?':str':''));if(Array.isArray(m.content))for(const b of m.content){cnt(blk,m.role+':'+b.type);if(b.cache_control)cnt(ccs,m.role+':'+b.type+':'+JSON.stringify(b.cache_control));for(const k of Object.keys(b))cnt(blk,'  key '+b.type+'.'+k)}}
  let p;try{p=JSON.parse(fs.readFileSync(path.join(raw,path.basename(r.response_file)),'utf8'))}catch{continue}
  for(const k of Object.keys(p))cnt(respKeys,k);if(p.usage){for(const k of Object.keys(p.usage))cnt(usageK,k);if(Array.isArray(p.usage.iterations)){if(p.usage.iterations.length>1)iterMulti++;cnt(usageK,'iterations.len='+p.usage.iterations.length);for(const it of p.usage.iterations)cnt(usageK,'iter.type='+(it&&it.type))}}
  for(const b of p.content||[])cnt(respKeys,'content:'+b.type);
}
console.log({sampled:n,nofile,noMsgUuid,dupReq,sessions:sessions.size,iterMulti});
show('query_source',qs);show('request keys',reqKeys);show('thread',thr);show('system shape',sysShape,15);show('context_management',cm,8);show('betas',betas);show('thinking',think);show('output_config',oc);show('tool keys',toolKeys);show('roles',roles);show('blocks',blk,90);show('cache_control on blocks',ccs);show('response keys',respKeys);show('resp usage',usageK);show('models',models);
// ---- transcript api-request rows
const root=path.join(os.homedir(),'.claude','projects');let done=0;const ar=new Map(),qsT=new Map();
outer:for(const p of fs.readdirSync(root)){const d=path.join(root,p);let fl;try{fl=fs.readdirSync(d)}catch{continue}
  for(const f of fl.filter(x=>x.endsWith('.jsonl')).map(x=>path.join(d,x)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs).slice(0,2)){
    const seen={};for(const line of fs.readFileSync(f,'utf8').split('\n')){if(!line)continue;let r;try{r=JSON.parse(line)}catch{continue}
      if(r.type==='api-request')cnt(qsT,r.querySource);
      if(['api-request','api-request-blob','api-request-shape','api-request-route','cost-state','tools-used','queue-operation','last-prompt','relocated','frame-link','session-owner','atis-latch'].includes(r.type)&&!seen[r.type]){seen[r.type]=1;if(!ar.has(r.type)){const c={...r};for(const k of ['accountUuid','organizationUuid','lastPrompt','content'])if(c[k])c[k]='<hidden>';ar.set(r.type,shape(c))}}
      if(r.type==='assistant'&&!seen.a&&r.requestRef){seen.a=1;if(!ar.has('assistant.extra'))ar.set('assistant.extra',shape({requestRef:r.requestRef,requestId:r.requestId,apiBlockIndex:r.apiBlockIndex,wireToolInputs:r.wireToolInputs,serverClassifierRequest:r.serverClassifierRequest,madeBy:r.madeBy,sessionKind:r.sessionKind,promptCacheRequested:r.promptCacheRequested,thinkingDisplay:r.thinkingDisplay,wireIngestContext:r.wireIngestContext,perTurnEffort:r.perTurnEffort,usage:r.message.usage}))}
    }
    if(++done>60)break outer}}
for(const [k,v] of ar)console.log('\n### '+k+'\n'+v.slice(0,1800));
show('transcript api-request querySource',qsT);
// meta.json of subagents
let mk=new Map(),mn=0;for(const p of fs.readdirSync(root)){const d=path.join(root,p);let fl=[];try{fl=fs.readdirSync(d,{withFileTypes:true})}catch{}for(const s of fl.filter(x=>x.isDirectory())){let sub=[];try{sub=fs.readdirSync(path.join(d,s.name,'subagents'))}catch{}for(const m of sub.filter(x=>x.endsWith('.meta.json')).slice(0,3)){try{const j=JSON.parse(fs.readFileSync(path.join(d,s.name,'subagents',m),'utf8'));for(const k of Object.keys(j))cnt(mk,k+':'+typeof j[k]);mn++}catch{}}}}
console.log('meta.json files',mn);show('subagent meta keys',mk);
