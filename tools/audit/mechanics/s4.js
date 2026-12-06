const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');
const RAW=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAW+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const root=path.join(os.homedir(),'.claude/projects');
const fileOf=new Map(); // sessionId -> {main, subs[]}
for(const p of fs.readdirSync(root)){const d=path.join(root,p);try{for(const f of fs.readdirSync(d)){ if(f.endsWith('.jsonl')){const id=f.slice(0,-6);const o=fileOf.get(id)||{subs:[]};o.main=path.join(d,f);fileOf.set(id,o);} else {try{const sd=path.join(d,f,'subagents');const o=fileOf.get(f)||{subs:[]};for(const g of fs.readdirSync(sd))if(g.endsWith('.jsonl'))o.subs.push(path.join(sd,g));fileOf.set(f,o);}catch{}}}}catch{}}
const sessions=[...new Set(idx.map(r=>r.session_id))];
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const T={raw:0,noTranscript:0,matchedAsst:0,withRef:0,refFound:0,sysEq:0,toolsEq:0,shapeHas:0,rawHasTools:0,rawNoTools:0,lenEqTail:0,lenEqKeepTail:0,lenOther:0,paramsModelEq:0,threadEq:0,rebuildable:0,rebuildMsgsEq:0,rebuildTried:0,wireEqSuffix:0,wireTried:0};
const byQS={};
const roleUnres={},roleRes={};
for(const sid of sessions){
  const fo=fileOf.get(sid); const rows=idx.filter(r=>r.session_id===sid);
  if(!fo||!fo.main){T.noTranscript+=rows.length;continue;}
  for(const file of [fo.main,...fo.subs]){
    const reqs=new Map(),blobs=new Map(),shapes=new Map(),refOfUuid=new Map(),refOfMsg=new Map();
    const order=[];
    for(const line of fs.readFileSync(file,'utf8').split('\n')){ if(!line)continue; if(!line.startsWith('{"type":"api-request')&&!line.includes('"requestRef"'))continue; let r;try{r=JSON.parse(line)}catch{continue}
      if(r.type==='api-request'){reqs.set(r.id,r);order.push(r);} else if(r.type==='api-request-blob')blobs.set(r.hash,r.message); else if(r.type==='api-request-shape')shapes.set(r.shapeHash,r.shape);
      else if(r.type==='assistant'&&r.requestRef){refOfUuid.set(r.uuid,r.requestRef); if(r.message&&r.message.id)refOfMsg.set(r.message.id,r.requestRef);} }
    // logical message list (hash list) per request: base[:keep]+tail
    const listOf=new Map();
    const getList=(q)=>{ if(listOf.has(q.id))return listOf.get(q.id); let l; if(q.base){const b=reqs.get(q.base); const bl=b?getList(b):null; l=bl&&bl.length>=q.keep?bl.slice(0,q.keep).concat(q.tail):null;} else l=(q.keep===0?q.tail.slice():null); listOf.set(q.id,l); return l;};
    for(const r of rows){
      const ref=refOfUuid.get(r.message_uuid)||refOfMsg.get(r.message_id); if(!ref)continue;
      T.matchedAsst++; const q=reqs.get(ref); if(!q)continue; T.refFound++;
      const b=byQS[r.query_source]=byQS[r.query_source]||{n:0,full:0,qsEq:0}; b.n++; if(q.querySource===r.query_source)b.qsEq++;
      let raw;try{raw=JSON.parse(fs.readFileSync(path.join(RAW,path.basename(r.request_file)),'utf8'))}catch{continue}
      T.raw++;
      const sh=shapes.get(q.shapeHash); if(sh)T.shapeHas++;
      if(raw.tools){T.rawHasTools++; if(sh&&same(sh.tools,raw.tools))T.toolsEq++; if(sh&&same(sh.system,raw.system))T.sysEq++;} else T.rawNoTools++;
      if(q.params.model===raw.model)T.paramsModelEq++;
      if(same(q.thread,raw.thread))T.threadEq++;
      const n=(raw.messages||[]).length;
      if(n===q.tail.length)T.lenEqTail++; else if(n===q.keep+q.tail.length)T.lenEqKeepTail++; else T.lenOther++;
      for(let i=0;i<q.tail.length;i++){ const role=(raw.messages[n-q.tail.length+i]||{}).role||'?'; (blobs.has(q.tail[i])?roleRes:roleUnres)[role]=((blobs.has(q.tail[i])?roleRes:roleUnres)[role]||0)+1; }
      // wire check: raw messages == last n of logical list?
      const l=getList(q);
      if(l){T.rebuildTried++; const all=l.every(h=>blobs.has(h)); if(all){T.rebuildable++; b.full++; const msgs=l.map(h=>blobs.get(h)); if(same(msgs.slice(msgs.length-n),raw.messages))T.rebuildMsgsEq++;}
        T.wireTried++; const suffix=l.slice(l.length-n); let ok=true; for(let i=0;i<n;i++){const m=blobs.get(suffix[i]); if(m&&!same(m,raw.messages[i])){ok=false;break;}} if(ok)T.wireEqSuffix++; }
    }
  }
}
console.log(JSON.stringify(T,null,0)); console.log('byQS',JSON.stringify(byQS)); console.log('tail roles resolved',JSON.stringify(roleRes),'unresolved',JSON.stringify(roleUnres));
