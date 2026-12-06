const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const {attribute}=require(require('path').join(__dirname, '../../../src/attribution.js'));
const fl=require(require('path').join(__dirname, '../../../src/flow.js'));
const load=(fp)=>{const rows=[];let ln=0;for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}return rows;};
// part A: compact session, fragment in summary?
{const fp=fs.readFileSync(__dirname+'/compact_files.txt','utf8').trim();const rows=load(fp);const B=rows.find(r=>r.subtype==='compact_boundary').__line;const b=S.build(rows);const src=attribute(b.turns,{keepText:true});const sum=src.find(s=>s.label==='Compaction summary');let inS=0,notS=0;
 for(const t of b.turns)for(const s of t.steps){if(s.line<=B||s.kind!=='tool')continue;for(const a of s.argAttr||[])for(const sp of a.spans){const X=src[sp.src];if(X.line==null||X.line>=B||X.attachmentType==='skill_listing')continue;const frag=a.text.slice(sp.s,sp.e).toLowerCase();if(sum.text.toLowerCase().includes(frag))inS++;else notS++;}}
 console.log('compact: 24 non-static cross-boundary arg spans: fragment also in summary',inS,'not in summary',notS);}
// part B: F1 over 200 sessions
const files=JSON.parse(fs.readFileSync(__dirname+'/files.json'));
const T={sessions:0,sysSteps:{},sysSources:0,sysSourcesBySub:{},answerSpansToSys:0,argSpansToSys:0,spansTotal:0,digestSysItems:0,digestSysVerdictExpected:0,digestItems:0,turnsWithSys:0,turns:0,ctxSteps:0};
const sysTexts=[];// {sid,sub,text}
for(const fp of files){let rows;try{rows=load(fp)}catch{continue}
  const b=S.build(rows);const src=attribute(b.turns,{keepText:true});T.sessions++;
  const isSys=(l)=>/^System( ·|$)/.test(l||'');
  for(const x of src)if(isSys(x.label)&&x.part==='text'){T.sysSources++;const k=x.label.replace('System · ','');T.sysSourcesBySub[k]=(T.sysSourcesBySub[k]||0)+1;}
  for(const t of b.turns){T.turns++;let has=false;
    for(const s of t.steps){if(s.kind==='context'){T.ctxSteps++;if(isSys(s.label)){has=true;const k=s.label.replace('System · ','');T.sysSteps[k]=(T.sysSteps[k]||0)+1;}}
      if(s.attr)for(const sp of s.attr.spans){T.spansTotal++;if(isSys(src[sp.src].label))T.answerSpansToSys++;}
      for(const a of s.argAttr||[])for(const sp of a.spans){T.spansTotal++;if(isSys(src[sp.src].label))T.argSpansToSys++;}}
    if(has)T.turnsWithSys++;
    for(const it of fl.digestTurn(t)){T.digestItems++;if(/^CONTEXT · System( ·|$)/.test(it.head)){T.digestSysItems++;if(it.verdict)T.digestSysVerdictExpected++;}}}
}
console.log(JSON.stringify(T));
// part C: are system-row contents present in raw request bodies of the same session?
const RAW=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAW+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const bySess={};for(const r of idx)(bySess[r.session_id]=bySess[r.session_id]||[]).push(r);
const root=path.join(os.homedir(),'.claude/projects');const main=new Map();
for(const p of fs.readdirSync(root)){const d=path.join(root,p);try{for(const f of fs.readdirSync(d))if(f.endsWith('.jsonl'))main.set(f.slice(0,-6),path.join(d,f));}catch{}}
const C={};
for(const sid of Object.keys(bySess)){const fp=main.get(sid);if(!fp)continue;const rows=load(fp);const sys=rows.filter(r=>r.type==='system'&&!r.isSidechain);if(!sys.length)continue;
  const later=bySess[sid].filter(r=>/repl_main_thread|^sdk$|compact/.test(r.query_source));
  const bodies=later.map(r=>{try{return {ts:r.timestamp,t:fs.readFileSync(path.join(RAW,path.basename(r.request_file)),'utf8')}}catch{return null}}).filter(Boolean);
  for(const r of sys){const k=r.subtype||'?';C[k]=C[k]||{rows:0,withContent:0,foundInLaterMainRequest:0,laterReqs:0};C[k].rows++;
    const txt=typeof r.content==='string'?r.content:null;if(!txt||txt.length<25)continue;C[k].withContent++;
    const needle=JSON.stringify(txt.slice(0,Math.min(120,txt.length))).slice(1,-1);
    const aft=bodies.filter(x=>x.ts>r.timestamp);if(aft.length)C[k].laterReqs++;
    if(aft.some(x=>x.t.includes(needle)))C[k].foundInLaterMainRequest++;}}
console.log('system rows vs raw bodies',JSON.stringify(C));
