const fs=require('fs'),path=require('path'),os=require('os');
const {readUserLine}=require(require('path').join(__dirname, '../../../src/server.js'));
const root=path.join(os.homedir(),'.claude/projects');
let files=[];
for(const p of fs.readdirSync(root)){const d=path.join(root,p);try{for(const f of fs.readdirSync(d))if(f.endsWith('.jsonl')){const fp=path.join(d,f);const s=fs.statSync(fp);if(s.size&&s.size<150e6)files.push({fp,m:s.mtimeMs});}}catch{}}
const combos={};let sessPromptSib=0,promptSibNodes=0,missingParent=0,missSess=0,roots={},dupUuid=0,dupSess=0;const offTypes={};
for(const {fp} of files){
  const by=new Map(),kids=new Map();let last=null;let dup=0;const all=[];
  for(const line of fs.readFileSync(fp,'utf8').split('\n')){if(!line.trim())continue;let r;try{r=JSON.parse(line)}catch{continue}
    if(!r.uuid||r.isSidechain)continue; if(by.has(r.uuid))dup++; by.set(r.uuid,r);all.push(r);last=r;}
  if(!last)continue; if(dup){dupUuid+=dup;dupSess++;}
  let miss=0,nr=0;
  for(const r of by.values()){const p=r.parentUuid||r.logicalParentUuid;if(!p){nr++;continue;}if(!by.has(p)){miss++;continue;}const k=kids.get(p)||[];k.push(r);kids.set(p,k);}
  if(miss){missingParent+=miss;missSess++;} roots[Math.min(nr,5)]=(roots[Math.min(nr,5)]||0)+1;
  const cls=(r)=>{if(r.type==='user'){const u=readUserLine(r);return u.isPrompt?'PROMPT':u.toolResults.length?'result':'user-meta';}return r.type+(r.subtype?':'+r.subtype:'');};
  let ps=0;
  for(const k of kids.values()){if(k.length<2)continue;const c=k.map(cls).sort().join('+');combos[c]=(combos[c]||0)+1; if(k.filter(x=>cls(x)==='PROMPT').length>=1 && k.filter(x=>cls(x)!=='result').length>=2)ps++;}
  if(ps){sessPromptSib++;promptSibNodes+=ps;}
  const live=new Set();let cur=last,g=0;while(cur&&g++<1e6){live.add(cur.uuid);const p=cur.parentUuid||cur.logicalParentUuid;cur=p?by.get(p):null;}
  for(const r of by.values())if(!live.has(r.uuid)){const c=cls(r)+'|'+r.type;offTypes[c]=(offTypes[c]||0)+1;}
}
console.log(JSON.stringify({sessPromptSib,promptSibNodes,missingParent,missSess,roots,dupUuid,dupSess}));
console.log(Object.entries(combos).sort((a,b)=>b[1]-a[1]).slice(0,25).map(([k,v])=>v+' '+k).join('\n'));
console.log('offchain types',JSON.stringify(offTypes));
