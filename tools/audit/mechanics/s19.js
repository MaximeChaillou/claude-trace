const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const fl=require(require('path').join(__dirname, '../../../src/flow.js'));
const {attribute}=require(require('path').join(__dirname, '../../../src/attribution.js'));
const RAWD=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAWD+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const load=(fp)=>{const rows=[];let ln=0;for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}return rows;};
(async()=>{
const index=await S.scanIndex();
// 1 prompt_snapshot vs raw root system
const P={sessions:0,snapEqRawSystem:0,snapBlocks:[],rawBlocks:[]};const hdr=/^x-anthropic-billing-header:/;
const C={contSysBlocks:0,contSysHeaderOnly:0,cont:0};let sideTok=0,allTok=0,sideOut=0,allOut=0;
const seenS=new Set();
for(const r of idx){let q,resp;try{q=JSON.parse(fs.readFileSync(path.join(RAWD,path.basename(r.request_file)),'utf8'));resp=JSON.parse(fs.readFileSync(path.join(RAWD,path.basename(r.response_file)),'utf8'))}catch{continue}
  const u=resp.usage||{};const tok=(u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0);allTok+=tok;allOut+=u.output_tokens||0;if(!/repl_main|^agent:|^sdk$/.test(r.query_source)){sideTok+=tok;sideOut+=u.output_tokens||0;}
  if(q.thread&&q.thread.type==='continue'){C.cont++;const sb=Array.isArray(q.system)?q.system:[];C.contSysBlocks+=sb.length;if(sb.length&&sb.every(b=>hdr.test(b.text||'')))C.contSysHeaderOnly++;}
  else if(/repl_main/.test(r.query_source)&&!seenS.has(r.session_id)&&q.tools){seenS.add(r.session_id);const e=index.find(x=>x.id===r.session_id);if(!e)continue;const rows=load(e.file);const snap=rows.find(x=>x.type==='attachment'&&x.attachment&&x.attachment.type==='prompt_snapshot'&&Array.isArray(x.attachment.systemPrompt));if(!snap)continue;P.sessions++;
    const rs=q.system.filter(b=>!hdr.test(b.text)).map(b=>b.text);const sp=snap.attachment.systemPrompt;P.snapBlocks.push(sp.length);P.rawBlocks.push(rs.length);if(rs.join('\n')===sp.join('\n')||JSON.stringify(rs)===JSON.stringify(sp))P.snapEqRawSystem++;else{P.lenDiff=(P.lenDiff||[]);P.lenDiff.push(rs.join('').length-sp.join('').length);}}}
console.log('prompt_snapshot vs raw system',JSON.stringify(P));console.log('continue system',JSON.stringify(C));
console.log('side requests share of context tokens',(sideTok/allTok).toFixed(3),'of output tokens',(sideOut/allOut).toFixed(3));
// 2 over 200 sessions
const files=JSON.parse(fs.readFileSync(__dirname+'/files.json'));
const T={sessions:0,firstPromptIndex2:0,retryStats:0,retryStatsSameMsg:0,retryFlow:0,retryFlowSameMsg:0,metaOrigin:{},promptSource:{},subNewerThanMain:0,withSubs:0,reread:0};
for(const fp of files){const rows=load(fp);const b=S.build(rows);T.sessions++;
  const fpx=b.turns.find(t=>t.prompt);if(fpx&&fpx.index!==1)T.firstPromptIndex2++;
  for(const r of rows)if(r.type==='user'&&r.isMeta){const k=(r.origin&&r.origin.kind)||'none';T.metaOrigin[k]=(T.metaOrigin[k]||0)+1;if(r.promptSource)T.promptSource[String(r.promptSource).slice(0,30)]=(T.promptSource[String(r.promptSource).slice(0,30)]||0)+1;}
  for(const t of b.turns){const tools=t.steps.filter(s=>s.kind==='tool');tools.forEach((s,i)=>{if(!s.isError)return;const n=tools[i+1];if(n&&n.name===s.name){T.retryStats++;if(n.msg===s.msg||(s.resultLine&&n.line<s.resultLine))T.retryStatsSameMsg++;}
    const n2=tools.slice(i+1,i+4).find(x=>x.name===s.name);if(n2){T.retryFlow++;if(s.resultLine&&n2.line<s.resultLine)T.retryFlowSameMsg++;}});}
  const sd=path.join(path.dirname(fp),path.basename(fp,'.jsonl'),'subagents');try{const fs2=fs.readdirSync(sd).filter(f=>f.endsWith('.jsonl'));if(fs2.length){T.withSubs++;const m=fs.statSync(fp).mtimeMs;if(fs2.some(f=>fs.statSync(path.join(sd,f)).mtimeMs>m+1000))T.subNewerThanMain++;}}catch{}
}
console.log(JSON.stringify(T));
// 3 desktop sanity
const D={entries:0,audit:0,transcript:0,turns:0,steps:0,withUsage:0,other:{},errors:0,metaRows:0};
for(const e of index.filter(x=>x.source==='desktop')){D.entries++;D[e.format]++;try{const rows=load(e.file);rows.forEach(r=>{if(!r.timestamp&&r._audit_timestamp!=null)r.timestamp=String(r._audit_timestamp);if(!r.toolUseResult&&r.tool_use_result)r.toolUseResult=r.tool_use_result;});const b=S.build(rows);D.turns+=b.turns.length;D.steps+=b.turns.reduce((n,t)=>n+t.steps.length,0);if(b.turns.some(t=>t.usage.maxContext>0))D.withUsage++;for(const k in b.other)D.other[k]=(D.other[k]||0)+b.other[k];}catch{D.errors++;}}
console.log('desktop',JSON.stringify(D));
})();
