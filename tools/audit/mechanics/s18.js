const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const files=JSON.parse(fs.readFileSync(__dirname+'/files.json'));
const RAWD=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAWD+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const rawByUuid=new Map(idx.map(r=>[r.message_uuid,r]));const rawByMsg=new Map(idx.map(r=>[r.message_id,r]));
const T={iterLen:{},iterMismatch:0,srvToolBlocks:0,toolUseBlocks:0,interruptedPrompts:0,prompts:0,apiErrFinal:0,apiErrTexts:0,syntheticFinal:0,metaUserRows:0,metaAsReminder:0,stopReasons:{},usageKeys:{}};
const att={};const metaKeys={};const metaShape={};
const U={cmp:0,inEq:0,outEq:0,outTranscriptLower:0,ctxEq:0,rowsPerMsgMulti:0,usageVariesWithinMsg:0};
let outT=0,outR=0;
for(const fp of files){const rows=[];let ln=0;for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}
  const perMsg=new Map();
  for(const r of rows){
    if(r.type==='assistant'&&r.message){const m=r.message,u=m.usage;if(m.stop_reason!==undefined)T.stopReasons[String(m.stop_reason)]=(T.stopReasons[String(m.stop_reason)]||0)+1;
      if(u){for(const k of Object.keys(u))T.usageKeys[k]=1;if(Array.isArray(u.iterations)){T.iterLen[u.iterations.length]=(T.iterLen[u.iterations.length]||0)+1;}}
      for(const b of m.content||[]){if(b.type==='server_tool_use'||b.type==='mcp_tool_use')T.srvToolBlocks++;if(b.type==='tool_use')T.toolUseBlocks++;}
      if(m.id&&u){const a=perMsg.get(m.id)||[];a.push({u,uuid:r.uuid});perMsg.set(m.id,a);}}
    if(r.type==='user'&&!r.isSidechain){const u=S.readUserLine(r);if(u.isPrompt){T.prompts++;if(/^\[Request interrupted by user/.test(u.text))T.interruptedPrompts++;}
      if(r.isMeta){T.metaUserRows++;if(!u.isPrompt&&!u.localOutput&&!r.isCompactSummary&&(u.text||u.injected.length)){T.metaAsReminder++;const extra=Object.keys(r).filter(k=>!['parentUuid','isSidechain','type','message','uuid','timestamp','userType','entrypoint','cwd','sessionId','version','gitBranch','slug','isMeta','sessionKind','__line','promptId','permissionMode'].includes(k)).sort().join(',');metaKeys[extra]=(metaKeys[extra]||0)+1;
        const sh=u.injected.length&&!u.text?'only <system-reminder>':/^Base directory for this skill|^<skill|skill/i.test(u.text.slice(0,200))?'skill-like text':/^Caveat:/.test(u.text)?'caveat':'other text';metaShape[sh]=(metaShape[sh]||0)+1;}}}
    if(r.type==='attachment'){const a=r.attachment||{};const t=a.type||'?';const has=Array.isArray(r.rendered)&&r.rendered.length;const br=has?'rendered':Array.isArray(a.systemPrompt)?'systemPrompt[]':typeof a.content==='string'?'content':a.content&&typeof a.content.content==='string'?'content.content':typeof a.text==='string'?'text':'JSONDUMP';att[t]=att[t]||{};att[t][br]=(att[t][br]||0)+1;}
  }
  for(const [id,a] of perMsg){if(a.length>1){U.rowsPerMsgMulti++;if(new Set(a.map(x=>x.u.output_tokens)).size>1)U.usageVariesWithinMsg++;}
    const last=a[a.length-1].u;const raw=rawByMsg.get(id);if(!raw)continue;let resp;try{resp=JSON.parse(fs.readFileSync(path.join(RAWD,path.basename(raw.response_file)),'utf8'))}catch{continue}
    const ru=resp.usage||{};U.cmp++;if(last.input_tokens===ru.input_tokens)U.inEq++;if(last.output_tokens===ru.output_tokens)U.outEq++;else if(last.output_tokens<ru.output_tokens)U.outTranscriptLower++;outT+=last.output_tokens||0;outR+=ru.output_tokens||0;
    const c=(x)=>(x.input_tokens||0)+(x.cache_read_input_tokens||0)+(x.cache_creation_input_tokens||0);if(c(last)===c(ru))U.ctxEq++;}
  const b=S.build(rows);for(const t of b.turns)for(const s of t.steps)if(s.kind==='text'){if(s.apiError){T.apiErrTexts++;if(s.final)T.apiErrFinal++;}if(s.model==='<synthetic>'&&s.final)T.syntheticFinal++;}
}
console.log(JSON.stringify(T));console.log('usage transcript(last row) vs raw response',JSON.stringify(U),'sum output transcript',outT,'raw',outR);
console.log('isMeta-as-reminder extra keys',JSON.stringify(metaKeys));console.log('isMeta shapes',JSON.stringify(metaShape));
const dump=Object.entries(att).filter(([t,v])=>v.JSONDUMP).map(([t,v])=>t+':'+v.JSONDUMP+(v.rendered?'(+'+v.rendered+' rendered)':''));console.log('attachment types hitting JSON dump:',dump.join(' '));
console.log('prompt_snapshot',JSON.stringify(att.prompt_snapshot),'deferred_tools_record',JSON.stringify(att.deferred_tools_record),'credential_org',JSON.stringify(att.credential_org));
console.log('all types w/o rendered:',Object.entries(att).filter(([t,v])=>!v.rendered).map(([t,v])=>t+':'+JSON.stringify(v)).join(' '));
