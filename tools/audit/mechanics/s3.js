const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');
const root=path.join(os.homedir(),'.claude/projects');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
let mains=[],subs=[];
for(const p of fs.readdirSync(root)){const d=path.join(root,p);let st;try{st=fs.statSync(d)}catch{continue}if(!st.isDirectory())continue;
 for(const f of fs.readdirSync(d)){const fp=path.join(d,f); if(f.endsWith('.jsonl')){const s=fs.statSync(fp);if(s.size)mains.push({fp,m:s.mtimeMs});}
   else { const sd=path.join(fp,'subagents'); try{ for(const g of fs.readdirSync(sd)) if(g.endsWith('.jsonl')) subs.push({fp:path.join(sd,g),m:fs.statSync(path.join(sd,g)).mtimeMs}); }catch{} } }}
mains.sort((a,b)=>b.m-a.m); subs.sort((a,b)=>b.m-a.m);
console.log('mains',mains.length,'subs',subs.length);
const cmpV=(a,b)=>{const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;};
function scan(list,label){
  const byV={}; let minV=null; const ep={};
  let tot={files:0,withReq:0,asst:0,asstRef:0,refResolved:0,baseResolved:0,baseTot:0,tailTot:0,tailResolved:0,shapeResolved:0,reqs:0,blobHashOk:0,blobs:0,baseIsPrev:0};
  for(const {fp} of list){
    let txt; try{txt=fs.readFileSync(fp,'utf8')}catch{continue}
    if(txt.length>80e6)continue;
    const reqs=[],blobs=new Set(),shapes=new Set(),ids=new Set(); let ver=null,entry=null,asst=0,ref=[],hasAsstReal=false;
    for(const line of txt.split('\n')){ if(!line)continue;
      const isApi=line.startsWith('{"type":"api-request');
      if(!isApi && !line.includes('"assistant"') && ver) continue;
      let r;try{r=JSON.parse(line)}catch{continue}
      if(r.version&&!r.type.startsWith('api-'))ver=r.version; if(r.entrypoint)entry=r.entrypoint;
      if(r.type==='api-request'){reqs.push(r);ids.add(r.id);}
      else if(r.type==='api-request-blob'){blobs.add(r.hash); tot.blobs++; if(sha(JSON.stringify(r.message))===r.hash)tot.blobHashOk++;}
      else if(r.type==='api-request-shape')shapes.add(r.shapeHash);
      else if(r.type==='assistant'&&r.message&&r.message.model!=='<synthetic>'){asst++; if(r.requestRef)ref.push(r.requestRef);}
    }
    if(!asst&&!reqs.length)continue;
    tot.files++; tot.asst+=asst; tot.asstRef+=ref.length; tot.reqs+=reqs.length;
    for(const x of ref)if(ids.has(x))tot.refResolved++;
    let prev=null;
    for(const q of reqs){ if(q.base){tot.baseTot++; if(ids.has(q.base))tot.baseResolved++; if(prev===q.base)tot.baseIsPrev++;} for(const h of q.tail||[]){tot.tailTot++; if(blobs.has(h))tot.tailResolved++;} if(shapes.has(q.shapeHash))tot.shapeResolved++; prev=q.id; }
    const v=ver||'?'; byV[v]=byV[v]||{with:0,without:0}; byV[v][reqs.length?'with':'without']++;
    const e=(entry||'?'); ep[e]=ep[e]||{with:0,without:0}; ep[e][reqs.length?'with':'without']++;
    if(reqs.length&&ver&&(!minV||cmpV(ver,minV)<0))minV=ver;
  }
  console.log('==',label,JSON.stringify(tot)); console.log(' minVersion with api-request',minV);
  console.log(' byVersion',JSON.stringify(Object.fromEntries(Object.entries(byV).sort((a,b)=>a[0]==='?'?1:b[0]==='?'?-1:cmpV(a[0],b[0])).slice(-14))));
  console.log(' byEntrypoint',JSON.stringify(ep));
}
scan(mains,'mains(all)'); scan(subs.slice(0,400),'subagents(400 recent)');
