// Runs claude-trace's own parser over recent sessions and prints counters only.
process.argv.length=2;
const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../src/server.js'));
const cnt=(m,k,n=1)=>m.set(k,(m.get(k)||0)+n);
const show=(n,m,lim=40)=>console.log('\n## '+n+'\n'+[...m].sort((a,b)=>b[1]-a[1]).slice(0,lim).map(([k,v])=>k+': '+v).join('\n'));
(async()=>{
 const idx=(await S.scanIndex()).filter(e=>e.source==='code').slice(0,400);
 const C={sessions:0,turns:0,nonHumanTurns:0,interruptTurns:0,turn0WithSteps:0,resultWithoutCall:0,callsNoResult:0,apiErrFinal:0,sysCtxSteps:0,metaUserCtx:0,finals:0,multiFinalTurns:0,abandonedRows:0,sessWithAbandoned:0,abandonedPrompts:0,activeRows:0,subFiles:0,subLinked:0,subOrphan:0,bgAgentCalls:0,agentCallsNoLink:0,compactBoundaryThenOldSrc:0,visibleOnly:0,stopNonStd:0,serverTool:0,thinkingSteps:0,thinkingEmpty:0,modelMismatch:0,sameMsgSplitLoops:0};
 const other=new Map(),sysLabels=new Map(),promptKinds=new Map(),stops=new Map(),ctxNoRendered=new Map(),sessKinds=new Map();
 for(const e of idx){
  const rows=[];let n=0;
  for(const line of fs.readFileSync(e.file,'utf8').split('\n')){n++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=n;rows.push(r)}catch{}}
  C.sessions++;
  // active chain via leafUuid
  const by=new Map();for(const r of rows)if(r.uuid)by.set(r.uuid,r);
  let leaf=null;for(const r of rows)if(r.type==='last-prompt'&&r.leafUuid)leaf=r.leafUuid;
  const conv=rows.filter(r=>r.uuid&&(r.type==='user'||r.type==='assistant')&&!r.isSidechain);
  if(!leaf||!by.has(leaf)){const l=conv[conv.length-1];leaf=l&&l.uuid}
  const active=new Set();let cur=leaf,guard=0;while(cur&&by.has(cur)&&guard++<1e6){active.add(cur);cur=by.get(cur).parentUuid}
  // rows after the leaf in file order are still live (leaf may be stale): only count rows BEFORE leaf line not on chain
  const leafLine=by.has(leaf)?by.get(leaf).__line:Infinity;
  let ab=0,abP=0;for(const r of conv){if(r.__line<leafLine&&!active.has(r.uuid)){ab++;if(r.type==='user'&&S.readUserLine(r).isPrompt)abP++}else C.activeRows++}
  // parallel tool calls create side branches that are not forks: a row is truly abandoned only if no later active row descends from it. Refine: count abandoned prompts as the fork signal.
  C.abandonedRows+=ab;C.abandonedPrompts+=abP;if(abP)C.sessWithAbandoned++;
  for(const r of rows){if(r.isVisibleInTranscriptOnly)C.visibleOnly++;if(r.type==='assistant'){const m=r.message||{};cnt(stops,String(m.stop_reason));if(r.requestedModel&&m.model&&r.requestedModel!==m.model&&m.model!=='<synthetic>')C.modelMismatch++;if(r.sessionKind)cnt(sessKinds,r.sessionKind)}
   if(r.type==='attachment'&&!(Array.isArray(r.rendered)&&r.rendered.length))cnt(ctxNoRendered,(r.attachment&&r.attachment.type)||'?')}
  const b=S.build(rows);
  for(const [k,v] of Object.entries(b.other))cnt(other,k,v);
  const subs=await S.loadSubagents({dir:e.dir,id:e.id,subDir:e.subDir},b.sidechain);
  const used=new Set();
  let boundaryLine=null;for(const r of rows)if(r.type==='system'&&r.subtype==='compact_boundary')boundaryLine=r.__line;
  for(const t of b.turns){C.turns++;
   if(t.index===0&&t.steps.length)C.turn0WithSteps++;
   if(t.prompt){if(!t.prompt.human)C.nonHumanTurns++;cnt(promptKinds,t.prompt.origin||'none');if(/^\[Request interrupted/.test(t.prompt.text))C.interruptTurns++}
   const fin=t.steps.filter(s=>s.final);C.finals+=fin.length;if(new Set(fin.map(s=>s.msg)).size>1)C.multiFinalTurns++;
   for(const s of t.steps){
    if(s.kind==='tool'){if(s.name==='(result without call)')C.resultWithoutCall++;else if(s.result==null)C.callsNoResult++;
      if(s.name==='Agent'||s.name==='Task'){if(s.agentId&&subs[s.agentId])used.add(s.agentId);else C.agentCallsNoLink++;if(s.input&&s.input.run_in_background)C.bgAgentCalls++}}
    if(s.kind==='text'&&s.final&&s.apiError)C.apiErrFinal++;
    if(s.kind==='context'&&/^System/.test(s.label)){C.sysCtxSteps++;cnt(sysLabels,s.label)}
    if(s.kind==='context'&&s.label==='System reminder')C.metaUserCtx++;
    if(s.kind==='thinking'){C.thinkingSteps++;if(!s.text)C.thinkingEmpty++}
   }}
  C.subFiles+=Object.keys(subs).length;C.subLinked+=used.size;C.subOrphan+=Object.keys(subs).length-used.size;
 }
 console.log(C);show('ignored row types (counted in "other")',other);show('system rows shown as context',sysLabels);show('prompt origin',promptKinds);show('stop_reason (transcript, unused by build)',stops);show('attachments without rendered[]',ctxNoRendered);show('sessionKind',sessKinds);
 // raw matching
 const RAW=S.RAW;const m=new Map();let tot=0;
 for(const sid of RAW.rawSessions()){const l=await RAW.rawForSession(sid);for(const x of l){tot++;cnt(m,(x.query_source||'?').replace(/outputStyle:.*/,'outputStyle:*')+' → '+x.match.kind+(x.match.by?'/'+x.match.by:'')+(x.complete?'':' INCOMPLETE'))}}
 console.log('\nraw requests',tot);show('raw match by query_source',m);
 process.exit(0);
})();
