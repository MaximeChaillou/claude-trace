// Shape scan only: field names, types, counts. Never prints content.
const fs=require('fs'),path=require('path'),os=require('os');
const root=path.join(os.homedir(),'.claude','projects');
const cnt=(m,k)=>m.set(k,(m.get(k)||0)+1);
const types=new Map(),att=new Map(),sysSub=new Map(),blocks=new Map(),usageKeys=new Map(),topKeys=new Map(),stop=new Map(),versions=new Map(),resBlocks=new Map(),userFlags=new Map(),origins=new Map(),tools=new Map(),entry=new Map();
let files=0,subfiles=0,sidechainMain=0,parentNullAssist=0,multiLeaf=0,sessWithBranches=0,compactSess=0,thinkingEmpty=0,thinkingFull=0,sessIdMismatch=0,msgIdMultiLine=0,msgIdUsageDiffer=0,resumeSess=0,apiErr=0,synthetic=0;
const recent=Date.now()-45*864e5;
function scan(f,isSub){
  let txt;try{txt=fs.readFileSync(f,'utf8')}catch{return}
  const uu=new Map(),children=new Map();const sid=path.basename(f,'.jsonl');let mism=false,compact=false;const usageBy=new Map();const sids=new Set();
  for(const line of txt.split('\n')){if(!line.trim())continue;let r;try{r=JSON.parse(line)}catch{continue}
    cnt(types,(isSub?'sub:':'')+r.type);
    if(!isSub)for(const k of Object.keys(r))cnt(topKeys,r.type+'.'+k);
    if(r.version)cnt(versions,r.version.split('.').slice(0,2).join('.')+'.'+String(r.version.split('.')[2]).slice(0,1)+'xx');
    if(r.entrypoint)cnt(entry,r.entrypoint);
    if(r.sessionId){sids.add(r.sessionId);if(!isSub&&r.sessionId!==sid)mism=true}
    if(r.isSidechain&&!isSub)sidechainMain++;
    if(r.uuid){uu.set(r.uuid,r);if(r.parentUuid)cnt(children,r.parentUuid)}
    if(r.type==='attachment')cnt(att,(r.attachment&&r.attachment.type)||'?');
    if(r.type==='system'){cnt(sysSub,r.subtype||'?');if(/compact/.test(r.subtype||''))compact=true}
    if(r.isCompactSummary)compact=true;
    if(r.type==='user'){for(const k of ['isMeta','isCompactSummary','isVisibleInTranscriptOnly','textNotTyped','origin','permissionMode','toolUseResult','sourceToolAssistantUUID','promptId','isSidechain'])if(r[k]!=null)cnt(userFlags,k);if(r.origin)cnt(origins,r.origin.kind||'?');
      const c=r.message&&r.message.content;if(Array.isArray(c))for(const b of c){cnt(blocks,'user:'+b.type);if(b.type==='tool_result'&&Array.isArray(b.content))for(const x of b.content)cnt(resBlocks,x&&x.type)}}
    if(r.type==='assistant'){const m=r.message||{};if(r.isApiErrorMessage)apiErr++;if(m.model==='<synthetic>')synthetic++;cnt(stop,String(m.stop_reason));
      for(const b of m.content||[]){cnt(blocks,'asst:'+b.type);if(b.type==='thinking'){if(b.thinking)thinkingFull++;else thinkingEmpty++}if(b.type==='tool_use')cnt(tools,b.name.startsWith('mcp__')?'mcp__*':b.name)}
      if(m.usage){for(const k of Object.keys(m.usage)){cnt(usageKeys,k);if(m.usage[k]&&typeof m.usage[k]==='object'&&!Array.isArray(m.usage[k]))for(const k2 of Object.keys(m.usage[k]))cnt(usageKeys,k+'.'+k2)}
        if(m.id){const j=JSON.stringify([m.usage.input_tokens,m.usage.output_tokens,m.usage.cache_read_input_tokens,m.usage.cache_creation_input_tokens]);const p=usageBy.get(m.id);if(p){msgIdMultiLine++;if(p.first!==j){if(!p.diff){msgIdUsageDiffer++;p.diff=true}}}else usageBy.set(m.id,{first:j})}}}
  }
  if(mism)sessIdMismatch++;if(compact)compactSess++;if(sids.size>1)resumeSess++;
  let br=0;for(const [p,n] of children)if(n>1){const kids=[...uu.values()].filter(r=>r.parentUuid===p&&(r.type==='user'||r.type==='assistant'));if(kids.length>1)br++}
  if(br&&!isSub)sessWithBranches++;
}
for(const p of fs.readdirSync(root)){const d=path.join(root,p);let fl;try{fl=fs.readdirSync(d,{withFileTypes:true})}catch{continue}
  for(const f of fl){if(f.isFile()&&f.name.endsWith('.jsonl')){const fp=path.join(d,f.name);if(fs.statSync(fp).mtimeMs<recent)continue;files++;scan(fp,false);
    const sd=path.join(d,f.name.slice(0,-6));let entries=[];try{entries=fs.readdirSync(sd)}catch{}
    for(const e of entries){if(e!=='subagents')cnt(types,'DIR:'+e.replace(/[0-9a-f-]{8,}/g,'*'))}
    let subs=[];try{subs=fs.readdirSync(path.join(sd,'subagents'))}catch{}
    for(const s of subs){cnt(types,'SUBFILE:'+s.replace(/agent-.*?(\.[a-z.]+)$/,'agent-*$1').replace(/[0-9a-f]{6,}/g,'*'));if(s.endsWith('.jsonl')){subfiles++;scan(path.join(sd,'subagents',s),true)}}}}}
const show=(n,m,lim=80)=>console.log('\n## '+n+'\n'+[...m].sort((a,b)=>b[1]-a[1]).slice(0,lim).map(([k,v])=>k+': '+v).join('\n'));
console.log({files,subfiles,sidechainMain,sessWithBranches,compactSess,thinkingEmpty,thinkingFull,sessIdMismatch,resumeSess,msgIdMultiLine,msgIdUsageDiffer,apiErr,synthetic});
show('types',types);show('attachment types',att);show('system subtypes',sysSub);show('blocks',blocks);show('tool_result inner',resBlocks);show('usage keys',usageKeys);show('stop',stop);show('versions',versions);show('entrypoint',entry);show('user flags',userFlags);show('origins',origins);show('tools',tools,40);
const tk=new Map();for(const [k,v] of topKeys){tk.set(k,v)}show('top keys',tk,200);
