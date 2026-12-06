const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
(async()=>{
const sess=S.RAW.rawSessions();const rows=[];let none=0,step=0,sub=0,tot=0;const unmatchedQS={};
const index=await S.scanIndex();
for(const sid of sess){const e=index.find(x=>x.id===sid);const list=await S.RAW.rawForSession(sid,e?{transcriptFile:e.file}:undefined);
  for(const s of list){tot++;if(s.match.kind==='none'){none++;unmatchedQS[s.query_source]=(unmatchedQS[s.query_source]||0)+1;}else if(s.match.kind==='step')step++;else sub++;
    if(!s.usage||!s.complete)continue;const tok=s.usage.input+s.usage.cacheRead+s.usage.cacheWrite;if(tok<500)continue;
    rows.push({qs:s.query_source,chain:s.chain,est:s.sizes.total/3,tok,r:s.sizes.total/tok,hist:s.sizes.history,tr:s.sizes.toolResults});}}
const med=(a)=>{a=a.slice().sort((x,y)=>x-y);return a.length?+a[Math.floor(a.length/2)].toFixed(2):null};const p=(a,q)=>{a=a.slice().sort((x,y)=>x-y);return a.length?+a[Math.floor(q*(a.length-1))].toFixed(2):null};
const g=(n,l)=>console.log(n,'n',l.length,'bytes/token med',med(l.map(x=>x.r)),'p10',p(l.map(x=>x.r),.1),'p90',p(l.map(x=>x.r),.9),'| tool estimate/actual med',med(l.map(x=>x.est/x.tok)),'p90',p(l.map(x=>x.est/x.tok),.9),'| share within ±15%',+(l.filter(x=>Math.abs(x.est/x.tok-1)<=.15).length/l.length).toFixed(2));
console.log('sessions',sess.length,'requests',tot,'matched step',step,'subagent',sub,'none',none,JSON.stringify(unmatchedQS));
g('all',rows);g('chain=1',rows.filter(x=>x.chain===1));g('chain 2-9',rows.filter(x=>x.chain>=2&&x.chain<10));g('chain 10-49',rows.filter(x=>x.chain>=10&&x.chain<50));g('chain>=50',rows.filter(x=>x.chain>=50));
g('main',rows.filter(x=>/repl_main/.test(x.qs)));g('subagents',rows.filter(x=>/^agent:/.test(x.qs)));g('side',rows.filter(x=>!/repl_main|^agent:|^sdk$/.test(x.qs)));
})();
