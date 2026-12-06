const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const {attribute}=require(require('path').join(__dirname, '../../../src/attribution.js'));
const fp=fs.readFileSync(__dirname+'/compact_files.txt','utf8').trim().split('\n')[0];
const rows=[];let ln=0;for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}
const cb=rows.find(r=>r.type==='system'&&r.subtype==='compact_boundary');
const cs=rows.find(r=>r.isCompactSummary);
console.log('rows',rows.length,'boundary line',cb.__line,'summary line',cs&&cs.__line,'cb.parentUuid',cb.parentUuid===null?'null':'set','logicalParent',!!cb.logicalParentUuid,'compactMetadata keys',Object.keys(cb.compactMetadata||{}).join(','), 'content len',String(cb.content||'').length,'visOnly rows',rows.filter(r=>r.isVisibleInTranscriptOnly).map(r=>r.type+'@'+r.__line+(r.isCompactSummary?'(summary)':'')).join(','));
const cm=cb.compactMetadata||{};console.log('meta',JSON.stringify(Object.fromEntries(Object.entries(cm).map(([k,v])=>[k,typeof v==='number'||typeof v==='boolean'?v:(typeof v==='string'&&v.length<20?v:typeof v)]))));
// prompts before boundary (naive "abandoned" if logicalParentUuid not followed)
let pb=0,pa=0;for(const r of rows)if(r.type==='user'&&!r.isSidechain&&S.readUserLine(r).isPrompt){if(r.__line<cb.__line)pb++;else pa++;}
console.log('prompts before boundary',pb,'after',pa);
const b=S.build(rows);
const src=attribute(b.turns,{keepText:true});
const B=cb.__line;
const T={answersAfter:0,spansAfter:0,spansToPre:0,byConf:{},bySrcKind:{},argSpansAfter:0,argSpansToPre:0,summarySrcSpans:0,preSrcInSummary:0,preSrcNotInSummary:0};
const sumSrc=src.find(s=>s.label==='Compaction summary');
console.log('summary source present',!!sumSrc, sumSrc?('len '+sumSrc.len+' line '+sumSrc.line+' turn '+sumSrc.turn):'');
const sumText=sumSrc?sumSrc.text:'';
for(const t of b.turns)for(const s of t.steps){ if(s.line<=B)continue;
  if(s.kind==='text'&&s.attr){T.answersAfter++;for(const sp of s.attr.spans){T.spansAfter++;const X=src[sp.src];if(sumSrc&&sp.src===sumSrc.idx)T.summarySrcSpans++;
    if(X.line!=null&&X.line<B){T.spansToPre++;T.byConf[sp.conf]=(T.byConf[sp.conf]||0)+1;const k=X.part+':'+X.cat+(X.label.startsWith('System ·')?':SYSROW':'');T.bySrcKind[k]=(T.bySrcKind[k]||0)+1; const frag=X.text.slice(sp.so,sp.so+sp.sl); if(sumText.includes(frag))T.preSrcInSummary++;else T.preSrcNotInSummary++;}}}
  if(s.kind==='tool')for(const a of s.argAttr||[])for(const sp of a.spans){T.argSpansAfter++;const X=src[sp.src];if(X.line!=null&&X.line<B)T.argSpansToPre++;}
}
console.log(JSON.stringify(T));
// version, and what follows boundary
console.log('rows after boundary types:',rows.filter(r=>r.__line>B).slice(0,6).map(r=>r.type+(r.subtype?':'+r.subtype:'')+(r.isCompactSummary?'(summary)':'')+(r.isMeta?'(meta)':'')).join(' '));
fs.writeFileSync(__dirname+'/compact_sid.txt',path.basename(fp,'.jsonl'));
