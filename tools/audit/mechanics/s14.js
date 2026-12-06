const fs=require('fs'),path=require('path'),os=require('os');
const RAWD=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAWD+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const B=(x)=>x===undefined?0:Buffer.byteLength(JSON.stringify(x));
const byMsg=new Map(idx.map(r=>[r.message_id,r]));
const cache=new Map();
const loadQ=(r)=>{if(cache.has(r.request_id))return cache.get(r.request_id);let o=null;try{const text=fs.readFileSync(path.join(RAWD,path.basename(r.request_file)),'utf8');const q=JSON.parse(text);let resp=null;try{resp=JSON.parse(fs.readFileSync(path.join(RAWD,path.basename(r.response_file)),'utf8'))}catch{}
  const defs=(q.tools||[]);const deferred=defs.filter(t=>t.defer_loading);
  const adds=[];for(const m of q.messages||[])if(Array.isArray(m.content))for(const b of m.content)if(b.type==='tool_addition'){const d=b.tool&&(b.tool.definition||b.tool);adds.push({name:d&&d.name,bytes:B(b),keys:Object.keys(b.tool||{}).join('/')});}
  o={bytes:Buffer.byteLength(text),metaBytes:B(q.metadata),hasTools:!!q.tools,ntools:defs.length,ndef:deferred.length,toolsBytes:defs.reduce((n,t)=>n+B(t),0),defBytes:deferred.reduce((n,t)=>n+B(t),0),defNames:deferred.map(t=>t.name),defFull:deferred.filter(t=>typeof t.description==='string'&&t.description.length>0&&t.input_schema).length,defDescLen:deferred.reduce((n,t)=>n+(t.description||'').length,0),nonDefDescLen:defs.filter(t=>!t.defer_loading).reduce((n,t)=>n+(t.description||'').length,0),adds,respBytes:resp?B(resp.content):0,usage:resp&&resp.usage,prev:q.thread&&q.thread.type==='continue'?q.thread.previous_message_id:null,thread:q.thread&&q.thread.type,cm:resp&&resp.context_management?JSON.stringify(resp.context_management).length:0,cmKeys:resp&&resp.context_management?Object.keys(resp.context_management).join('/'):'' ,applied:resp&&resp.context_management&&Array.isArray(resp.context_management.applied_edits)?resp.context_management.applied_edits.length:0};}catch{}
  cache.set(r.request_id,o);return o;};
const T={reqs:0,withTools:0,toolEntries:0,deferredEntries:0,deferredFullDef:0,toolsBytes:0,deferredBytes:0,additions:0,additionOfDeferredName:0,addKeys:{},appliedEdits:0,respWithCM:0,cmKeys:{}};
const ratios=[];const byQS={};
for(const r of idx){const o=loadQ(r);if(!o)continue;T.reqs++;if(o.hasTools){T.withTools++;T.toolEntries+=o.ntools;T.deferredEntries+=o.ndef;T.deferredFullDef+=o.defFull;T.toolsBytes+=o.toolsBytes;T.deferredBytes+=o.defBytes;}
  if(o.cm){T.respWithCM++;T.cmKeys[o.cmKeys]=(T.cmKeys[o.cmKeys]||0)+1;T.appliedEdits+=o.applied;}
  // walk the chain
  let cur=r,chain=[],ok=true,seen=new Set();
  while(cur){if(seen.has(cur.request_id)){ok=false;break;}seen.add(cur.request_id);const x=loadQ(cur);if(!x){ok=false;break;}chain.push(x);if(!x.prev)break;cur=byMsg.get(x.prev);if(!cur)ok=false;}
  for(const a of o.adds){T.additions++;T.addKeys[a.keys]=(T.addKeys[a.keys]||0)+1;const rootx=chain[chain.length-1];if(rootx&&rootx.defNames.includes(a.name))T.additionOfDeferredName++;}
  if(!ok||!o.usage)continue;
  const rootx=chain[chain.length-1];if(rootx.thread==='continue')continue;
  let bytes=0;chain.forEach((x,i)=>{bytes+=x.bytes-x.metaBytes;if(i>0)bytes+=x.respBytes;});
  const tok=(o.usage.input_tokens||0)+(o.usage.cache_read_input_tokens||0)+(o.usage.cache_creation_input_tokens||0);
  if(tok<500)continue;
  const addBytes=chain.reduce((n,x)=>n+x.adds.reduce((m,a)=>m+a.bytes,0),0);
  ratios.push({qs:r.query_source.replace(/:outputStyle.*/,''),chain:chain.length,tok,bytes,def:rootx.defBytes,ndef:rootx.ndef,ratioAll:bytes/tok,ratioNoDef:(bytes-rootx.defBytes)/tok,hasTools:rootx.hasTools,addBytes});
}
console.log(JSON.stringify(T));
const med=(a)=>{a=a.slice().sort((x,y)=>x-y);return a.length?+a[Math.floor(a.length/2)].toFixed(2):null};const p=(a,q)=>{a=a.slice().sort((x,y)=>x-y);return a.length?+a[Math.floor(q*(a.length-1))].toFixed(2):null};
const grp=(name,l)=>console.log(name,'n',l.length,'| bytes/token all: med',med(l.map(x=>x.ratioAll)),'p10',p(l.map(x=>x.ratioAll),.1),'p90',p(l.map(x=>x.ratioAll),.9),'| without deferred defs: med',med(l.map(x=>x.ratioNoDef)),'p10',p(l.map(x=>x.ratioNoDef),.1),'p90',p(l.map(x=>x.ratioNoDef),.9),'| med deferred share of bytes',med(l.map(x=>x.def/x.bytes)));
grp('ALL complete chains',ratios);
grp('thread roots w/ tools (chain=1)',ratios.filter(x=>x.chain===1&&x.hasTools));
grp('roots with deferred>0',ratios.filter(x=>x.chain===1&&x.ndef>0));
grp('main thread chain>=10',ratios.filter(x=>/repl_main/.test(x.qs)&&x.chain>=10));
grp('main thread chain 2-9',ratios.filter(x=>/repl_main/.test(x.qs)&&x.chain>=2&&x.chain<10));
grp('subagents',ratios.filter(x=>/^agent:/.test(x.qs)));
grp('no-tools side requests',ratios.filter(x=>!x.hasTools));
// error of bytes/3 estimate
const err=(l,f)=>med(l.map(x=>f(x)/3/x.tok));
console.log('estimate(bytes/3)/actual tokens: median all',err(ratios,x=>x.bytes),'roots with deferred',err(ratios.filter(x=>x.chain===1&&x.ndef>0),x=>x.bytes),'same minus deferred',err(ratios.filter(x=>x.chain===1&&x.ndef>0),x=>x.bytes-x.def));
const roots=ratios.filter(x=>x.chain===1&&x.ndef>0);console.log('roots w/ deferred: median ndef',med(roots.map(x=>x.ndef)),'median deferred bytes',med(roots.map(x=>x.def)),'median tokens',med(roots.map(x=>x.tok)),'median bytes',med(roots.map(x=>x.bytes)));
