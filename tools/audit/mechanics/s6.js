const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const RAW=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAW+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const root=path.join(os.homedir(),'.claude/projects');
const files=[];const qs={};
for(const p of fs.readdirSync(root)){const d=path.join(root,p);try{for(const f of fs.readdirSync(d)){if(f.endsWith('.jsonl'))files.push({sid:f.slice(0,-6),fp:path.join(d,f),sub:false});else{try{for(const g of fs.readdirSync(path.join(d,f,'subagents')))if(g.endsWith('.jsonl'))files.push({sid:f,fp:path.join(d,f,'subagents',g),sub:true});}catch{}}}}catch{}}
const rawSess=new Set(idx.map(r=>r.session_id));
const stable=(v)=>JSON.stringify(v,(k,x)=>(x&&typeof x==='object'&&!Array.isArray(x)?Object.keys(x).sort().reduce((o,key)=>{o[key]=x[key];return o;},{}):x));
const strip=(m)=>JSON.parse(JSON.stringify(m,(k,v)=>k==='cache_control'?undefined:v));
const H={n:0,plain:0,stable:0,content:0,stripped:0,strippedStable:0};
const S={n:0,textEqShift:0,textEqShiftNoCC:0,toolsEq:0,shapeSysKeys:{}};
const dig={n:0,rawSha:0};
for(const f of files){ if(!rawSess.has(f.sid))continue;
  const reqs=new Map(),shapes=new Map(),ref=new Map();
  for(const line of fs.readFileSync(f.fp,'utf8').split('\n')){ if(!line)continue; if(!line.startsWith('{"type":"api-request')&&!line.includes('"requestRef"'))continue; let r;try{r=JSON.parse(line)}catch{continue}
    if(r.type==='api-request'){reqs.set(r.id,r);qs[(f.sub?'sub ':'main ')+r.querySource]=(qs[(f.sub?'sub ':'main ')+r.querySource]||0)+1;}
    else if(r.type==='api-request-shape')shapes.set(r.shapeHash,r.shape);
    else if(r.type==='api-request-blob'){H.n++;const m=r.message;if(sha(JSON.stringify(m))===r.hash)H.plain++;if(sha(stable(m))===r.hash)H.stable++;if(sha(JSON.stringify(m.content))===r.hash)H.content++;if(sha(JSON.stringify(strip(m)))===r.hash)H.stripped++;if(sha(stable(strip(m)))===r.hash)H.strippedStable++;}
    else if(r.type==='assistant'&&r.requestRef)ref.set(r.uuid,r.requestRef);}
  for(const r of idx){ if(r.session_id!==f.sid)continue; const id=ref.get(r.message_uuid); if(!id)continue; const q=reqs.get(id); const sh=shapes.get(q.shapeHash);
    const text=fs.readFileSync(path.join(RAW,path.basename(r.request_file)),'utf8'); const raw=JSON.parse(text);
    dig.n++; if(sha(text)===q.requestDigest)dig.rawSha++;
    if(!raw.tools||!sh)continue; S.n++;
    const rs=raw.system.filter(b=>!/^x-anthropic-billing-header:/.test(b.text));
    if(rs.length===sh.system.length&&rs.every((b,i)=>b.text===(sh.system[i].text)))S.textEqShift++;
    if(JSON.stringify(strip(rs))===JSON.stringify(sh.system))S.textEqShiftNoCC++;
    if(JSON.stringify(raw.tools)===JSON.stringify(sh.tools))S.toolsEq++;
  }
}
console.log(JSON.stringify({qs,H,S,dig}));
