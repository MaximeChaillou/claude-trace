const fs=require('fs'),path=require('path'),os=require('os');
const root=path.join(os.homedir(),'.claude/projects');
let files=[];
for(const p of fs.readdirSync(root)){const d=path.join(root,p);let st;try{st=fs.statSync(d)}catch{continue}if(!st.isDirectory())continue;
 for(const f of fs.readdirSync(d)){if(f.endsWith('.jsonl')){const fp=path.join(d,f);const s=fs.statSync(fp);if(s.size)files.push({fp,m:s.mtimeMs,size:s.size});}}}
files.sort((a,b)=>b.m-a.m);
console.log('total main transcripts',files.length);
files=files.slice(0,200);
fs.writeFileSync(__dirname+'/files.json',JSON.stringify(files.map(f=>f.fp)));
const types={},sub={},keysByType={},versions={},sysKeys={};
let sessWithCompact=0, isCompactSummary=0, visOnly=0;
const apiVers={};
for(const {fp} of files){
  let hasC=false;
  for(const line of fs.readFileSync(fp,'utf8').split('\n')){ if(!line.trim())continue; let r;try{r=JSON.parse(line)}catch{continue}
    types[r.type]=(types[r.type]||0)+1;
    if(r.version)versions[r.version]=(versions[r.version]||0)+1;
    if(r.type==='system'){sub[r.subtype]=(sub[r.subtype]||0)+1; const k=r.subtype; sysKeys[k]=sysKeys[k]||{}; for(const x of Object.keys(r))sysKeys[k][x]=(sysKeys[k][x]||0)+1; if(r.subtype==='compact_boundary')hasC=true;}
    if(r.isCompactSummary)isCompactSummary++;
    if(r.isVisibleInTranscriptOnly)visOnly++;
    if(/^api-request|cost-state|last-prompt/.test(r.type)){keysByType[r.type]=keysByType[r.type]||{};for(const x of Object.keys(r))keysByType[r.type][x]=(keysByType[r.type][x]||0)+1;}
  }
  if(hasC)sessWithCompact++;
}
console.log(JSON.stringify({types,sub,versions,sessWithCompact,isCompactSummary,visOnly},null,1));
console.log(JSON.stringify(keysByType,null,0));
for(const k in sysKeys)console.log(k,Object.keys(sysKeys[k]).join(','));
