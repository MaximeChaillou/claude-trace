// F3: real forks vs parallel tool-call siblings
const fs=require('fs'),path=require('path'),os=require('os');
const {readUserLine,build}=require(require('path').join(__dirname, '../../../src/server.js'));
const root=path.join(os.homedir(),'.claude/projects');
let files=[];
for(const p of fs.readdirSync(root)){const d=path.join(root,p);try{for(const f of fs.readdirSync(d))if(f.endsWith('.jsonl')){const fp=path.join(d,f);const s=fs.statSync(fp);if(s.size&&s.size<150e6)files.push({fp,m:s.mtimeMs});}}catch{}}
files.sort((a,b)=>b.m-a.m);
const N=+process.argv[2]||files.length; files=files.slice(0,N);
const T={sessions:0,withAnyMultiChild:0,naiveOffChainSessions:0,realForkSessions:0,abandonedPrompts:0,abandonedAsstMsgs:0,offChainToolResultOnly:0,leafMismatch:0,noLeafRow:0,buildShowsAbandoned:0,abandonedPromptsShown:0,visOnlyRows:0,visOnlySessions:0,multiRoot:0};
const detail=[];
for(const {fp} of files){
  const rows=[];let ln=0;
  for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}
  const by=new Map();let last=null,leafDecl=null;const kids=new Map();let vis=0;
  for(const r of rows){ if(r.isVisibleInTranscriptOnly)vis++; if(r.type==='last-prompt'&&r.leafUuid)leafDecl=r.leafUuid; if(!r.uuid||r.isSidechain)continue; if(!['user','assistant','attachment','system'].includes(r.type))continue; by.set(r.uuid,r); last=r; const p=r.parentUuid||r.logicalParentUuid||null; if(p){const k=kids.get(p)||[];k.push(r.uuid);kids.set(p,k);} }
  if(!last)continue; T.sessions++; if(vis){T.visOnlyRows+=vis;T.visOnlySessions++;}
  if([...kids.values()].some(k=>k.length>1))T.withAnyMultiChild++;
  const live=new Set();let cur=last,guard=0;
  while(cur&&guard++<1e6){live.add(cur.uuid);const p=cur.parentUuid||cur.logicalParentUuid;cur=p?by.get(p):null;}
  if(leafDecl&&!by.has(leafDecl))T.noLeafRow++; else if(leafDecl&&!live.has(leafDecl))T.leafMismatch++;
  let offAny=0,ap=0,aa=new Set(),tro=0;const liveMsg=new Set();const apLines=new Set();
  for(const r of by.values())if(live.has(r.uuid)&&r.type==='assistant'&&r.message&&r.message.id)liveMsg.add(r.message.id);
  for(const r of by.values()){ if(live.has(r.uuid))continue; offAny++;
    if(r.type==='user'){const u=readUserLine(r); if(u.isPrompt){ap++;apLines.add(r.__line);} else if(u.toolResults.length)tro++;}
    else if(r.type==='assistant'&&r.message&&r.message.id&&!liveMsg.has(r.message.id)&&r.message.model!=='<synthetic>')aa.add(r.message.id);
  }
  if(offAny)T.naiveOffChainSessions++; T.offChainToolResultOnly+=tro;
  if(ap||aa.size){T.realForkSessions++;T.abandonedPrompts+=ap;T.abandonedAsstMsgs+=aa.size;
    const b=build(rows);let shown=0;for(const t of b.turns)if(t.prompt&&apLines.has(t.prompt.line))shown++;
    T.abandonedPromptsShown+=shown;if(shown)T.buildShowsAbandoned++;
    detail.push({prompts:ap,asst:aa.size,shown,turns:b.turns.filter(t=>t.prompt).length,roots:[...by.values()].filter(r=>!(r.parentUuid||r.logicalParentUuid)).length});}
}
console.log(JSON.stringify(T));console.log(JSON.stringify(detail.slice(0,25)));
