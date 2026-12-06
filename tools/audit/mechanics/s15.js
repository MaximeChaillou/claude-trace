const fs=require('fs'),path=require('path'),os=require('os');
const RAWD=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAWD+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const B=(x)=>x===undefined?0:Buffer.byteLength(JSON.stringify(x));
const byMsg=new Map(idx.map(r=>[r.message_id,r]));const cache=new Map();const edits={};const respCM={};const safeg={},diag={},fb={};
const loadQ=(r)=>{if(cache.has(r.request_id))return cache.get(r.request_id);let o=null;try{const text=fs.readFileSync(path.join(RAWD,path.basename(r.request_file)),'utf8');const q=JSON.parse(text);let resp=null;try{resp=JSON.parse(fs.readFileSync(path.join(RAWD,path.basename(r.response_file)),'utf8'))}catch{}
  for(const e of (q.context_management&&q.context_management.edits)||[]){const k=e.type+'{'+Object.keys(e).join(',')+'}'+(e.keep?JSON.stringify(e.keep).slice(0,60):'');edits[k]=(edits[k]||0)+1;}
  const k2=resp?(resp.context_management===null?'null':typeof resp.context_management):'noresp';respCM[k2]=(respCM[k2]||0)+1;
  safeg[q.safeguards===undefined?'absent':typeof q.safeguards+':'+Object.keys(q.safeguards||{}).length]=1;diag[q.diagnostics===undefined?'absent':Object.keys(q.diagnostics||{}).join('/')]=1;fb[q.fallbacks===undefined?'absent':typeof q.fallbacks]=1;
  let think=0,sig=0,img=0;for(const b of (resp&&resp.content)||[]){if(b.type==='thinking'||b.type==='redacted_thinking'){think+=B(b);sig+=(b.signature||b.data||'').length;}}
  for(const m of q.messages||[])if(Array.isArray(m.content))for(const b of m.content){if(b.type==='image')img+=B(b);if(b.type==='tool_result'&&Array.isArray(b.content))for(const c of b.content)if(c.type==='image')img+=B(c);if(b.type==='thinking'||b.type==='redacted_thinking')think+=0;}
  o={bytes:Buffer.byteLength(text)-B(q.metadata),respBytes:resp?B(resp.content):0,think,sig,img,usage:resp&&resp.usage,prev:q.thread&&q.thread.type==='continue'?q.thread.previous_message_id:null,ttype:q.thread&&q.thread.type,other:Buffer.byteLength(text)-B(q.metadata)-B(q.messages)-B(q.tools)-B(q.system)};}catch{}
  cache.set(r.request_id,o);return o;};
const rows=[];
for(const r of idx){if(!/repl_main/.test(r.query_source))continue;let cur=r,chain=[],ok=true;while(cur){const x=loadQ(cur);if(!x){ok=false;break;}chain.push(x);if(!x.prev)break;cur=byMsg.get(x.prev);if(!cur)ok=false;}
  if(!ok||chain.length<10||!chain[0].usage)continue;const u=chain[0].usage;const tok=(u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0);
  let bytes=0,think=0,img=0,otherRep=0;chain.forEach((x,i)=>{bytes+=x.bytes;if(i>0){bytes+=x.respBytes;think+=x.think;}img+=x.img;if(i<chain.length-1)otherRep+=x.other;});
  rows.push({r:bytes/tok,rNoThink:(bytes-think)/tok,rNoThinkImg:(bytes-think-img)/tok,rNoThinkImgOther:(bytes-think-img-otherRep)/tok,thinkShare:think/bytes,imgShare:img/bytes,otherShare:otherRep/bytes});}
const med=(a)=>{a=a.slice().sort((x,y)=>x-y);return a.length?+a[Math.floor(a.length/2)].toFixed(3):null};
console.log('n',rows.length,'med bytes/tok',med(rows.map(x=>x.r)),'minus thinking blocks',med(rows.map(x=>x.rNoThink)),'minus images',med(rows.map(x=>x.rNoThinkImg)),'minus repeated per-request overhead',med(rows.map(x=>x.rNoThinkImgOther)),'| shares: thinking',med(rows.map(x=>x.thinkShare)),'images',med(rows.map(x=>x.imgShare)),'overhead',med(rows.map(x=>x.otherShare)));
console.log('request context_management edits',JSON.stringify(edits));console.log('response context_management',JSON.stringify(respCM),'safeguards',Object.keys(safeg).join('|'),'diagnostics',Object.keys(diag).join('|'),'fallbacks',Object.keys(fb).join('|'));
