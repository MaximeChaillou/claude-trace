const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const stable=(v)=>JSON.stringify(v,(k,x)=>(x&&typeof x==='object'&&!Array.isArray(x)?Object.keys(x).sort().reduce((o,key)=>{o[key]=x[key];return o;},{}):x));
const RAW=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAW+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const rawByUuid=new Map(idx.map(r=>[r.message_uuid,r]));
const list=JSON.parse(fs.readFileSync(__dirname+'/files.json')).slice(0,120);
const T={files:0,reqs:0,tail:0,viaBlob:0,viaRow:0,viaRowMerged:0,unres:0,fullReqs:0,chainFull:0,rawCmp:0,rawEq:0};
for(const fp of list){
  const reqs=[],blobs=new Set(),rowHash=new Set(),byMsg=new Map(),ref=new Map(),blobMsg=new Map();
  for(const line of fs.readFileSync(fp,'utf8').split('\n')){ if(!line)continue; let r;try{r=JSON.parse(line)}catch{continue}
    if(r.type==='api-request')reqs.push(r); else if(r.type==='api-request-blob'){blobs.add(r.hash);blobMsg.set(r.hash,r.message);}
    else if((r.type==='user'||r.type==='assistant')&&r.message){ const m=r.message;
      if(r.type==='user'){ const h=sha(stable({role:'user',content:m.content})); rowHash.add(h); blobMsg.set(h,{role:'user',content:m.content}); if(typeof m.content==='string'){const h2=sha(stable({role:'user',content:[{type:'text',text:m.content}]}));rowHash.add(h2);} }
      else { if(r.requestRef)ref.set(r.uuid,r.requestRef); const k=m.id||r.uuid; const a=byMsg.get(k)||[]; for(const b of m.content||[])a.push(b); byMsg.set(k,a); rowHash.add(sha(stable({role:'assistant',content:m.content}))); }
    }}
  if(!reqs.length)continue; T.files++;
  const merged=new Set(); for(const [k,c] of byMsg){const h=sha(stable({role:'assistant',content:c}));merged.add(h);blobMsg.set(h,{role:'assistant',content:c});}
  const ok=new Map(); const lists=new Map();
  for(const q of reqs){ T.reqs++; let full=true;
    for(const h of q.tail){T.tail++; if(blobs.has(h))T.viaBlob++; else if(rowHash.has(h))T.viaRow++; else if(merged.has(h))T.viaRowMerged++; else {T.unres++;full=false;}}
    if(full)T.fullReqs++;
    const chain=full&&(!q.base||ok.get(q.base)===true); ok.set(q.id,chain); if(chain)T.chainFull++;
    const bl=q.base?lists.get(q.base):[]; lists.set(q.id,bl?bl.slice(0,q.keep).concat(q.tail):null);
  }
}
console.log(JSON.stringify(T));
