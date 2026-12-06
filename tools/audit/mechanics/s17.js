const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const RAWD=path.join(os.homedir(),'.claude-trace/raw');
const B=(x)=>x===undefined?0:Buffer.byteLength(JSON.stringify(x));
(async()=>{
const idx=fs.readFileSync(RAWD+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const byReq=new Map(idx.map(r=>[r.request_id,r]));
const T={cont:0,contWithTools:0,contWithSystem:0,contSysBytesMed:0,rootSysBytesMed:0,contSysSameAsRootText:0};
const contSys=[],rootSys=[];const info=new Map();
for(const r of idx){let q;try{q=JSON.parse(fs.readFileSync(path.join(RAWD,path.basename(r.request_file)),'utf8'))}catch{continue}
  const cont=q.thread&&q.thread.type==='continue';let img=0,sig=0;const addNames=[];
  for(const m of q.messages||[])if(Array.isArray(m.content))for(const b of m.content){if(b.type==='image'||b.type==='document')img+=B(b);else if(b.type==='tool_result'&&Array.isArray(b.content)){for(const c of b.content)if(c.type==='image'||c.type==='document')img+=B(c);}else if(b.type==='tool_addition'){const d=b.tool&&(b.tool.definition||b.tool);addNames.push(d&&d.name);}}
  info.set(r.request_id,{img,addNames,sys:B(q.system),cont,prev:cont?q.thread.previous_message_id:null});
  if(cont){T.cont++;if(q.tools)T.contWithTools++;if(q.system!==undefined){T.contWithSystem++;contSys.push(B(q.system));}}else if(q.system!==undefined)rootSys.push(B(q.system));}
const med=(a)=>{a=a.slice().sort((x,y)=>x-y);return a.length?Math.round(a[Math.floor(a.length/2)]):null};
T.contSysBytesMed=med(contSys);T.rootSysBytesMed=med(rootSys);console.log(JSON.stringify(T));
const byMsg=new Map(idx.map(r=>[r.message_id,r]));
const index=await S.scanIndex();const hi=[],all=[];let dupAdds=0,chainsWithDupAdds=0,chains=0;
for(const sid of S.RAW.rawSessions()){const e=index.find(x=>x.id===sid);const list=await S.RAW.rawForSession(sid,e?{transcriptFile:e.file}:undefined);
  for(const s of list){if(!s.usage||!s.complete)continue;const tok=s.usage.input+s.usage.cacheRead+s.usage.cacheWrite;if(tok<500)continue;
    let cur=byReq.get(s.request_id),img=0,names=[],sysSum=0,n=0;while(cur&&n++<5000){const x=info.get(cur.request_id);if(!x)break;img+=x.img;names.push(...x.addNames);sysSum+=x.sys;cur=x.prev?byMsg.get(x.prev):null;}
    chains++;const d=names.length-new Set(names).size;if(d){dupAdds+=d;chainsWithDupAdds++;}
    const rec={chain:s.chain,r:s.sizes.total/tok,imgShare:img/s.sizes.total,sysShare:s.sizes.system/s.sizes.total,sysTimes:s.sizes.system/Math.max(1,s.sent.system||1),toolsShare:s.sizes.tools/s.sizes.total,histShare:s.sizes.history/s.sizes.total,trShare:s.sizes.toolResults/s.sizes.total,sysMsgShare:s.sizes.systemMsgs/s.sizes.total,sysAccum:s.sizes.system,sysSum};
    all.push(rec);if(rec.r>5)hi.push(rec);}}
const medf=(a)=>{a=a.slice().sort((x,y)=>x-y);return a.length?+a[Math.floor(a.length/2)].toFixed(2):null};
const show=(n,l)=>console.log(n,'n',l.length,'med shares: images',medf(l.map(x=>x.imgShare)),'system',medf(l.map(x=>x.sysShare)),'tools',medf(l.map(x=>x.toolsShare)),'history',medf(l.map(x=>x.histShare)),'toolResults',medf(l.map(x=>x.trShare)),'sysMsgs',medf(l.map(x=>x.sysMsgShare)),'| chain med',medf(l.map(x=>x.chain)));
show('ratio>5',hi);show('all',all);
const long=all.filter(x=>x.chain>=10);console.log('chain>=10: accumulated system bytes / own system bytes median',medf(long.map(x=>x.sysTimes)),'| accumulated == sum over chain?',long.filter(x=>Math.abs(x.sysAccum-x.sysSum)<10).length,'/',long.length);
console.log('chains',chains,'with repeated tool_addition names',chainsWithDupAdds,'repeated additions',dupAdds);
})();
