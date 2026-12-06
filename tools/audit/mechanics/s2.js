const fs=require('fs');
const files=JSON.parse(fs.readFileSync(__dirname+'/files.json'));
const shape=(v,d=0)=>{ if(v===null)return 'null'; if(Array.isArray(v))return '['+(v.length?shape(v[0],d+1):'')+']x'+v.length; if(typeof v==='object'){ if(d>2)return '{..}'; return '{'+Object.keys(v).map(k=>k+':'+shape(v[k],d+1)).join(',')+'}';} if(typeof v==='string')return 'str'+(v.length>80?'(long)':'('+v.length+')'); return typeof v;};
const seen={};let n=0;
const add=(k,s)=>{seen[k]=seen[k]||{};seen[k][s]=(seen[k][s]||0)+1;};
const qs={};
for(const fp of files){
  for(const line of fs.readFileSync(fp,'utf8').split('\n')){ if(!line.includes('"api-request'))continue; let r;try{r=JSON.parse(line)}catch{continue}
    if(r.type==='api-request'){
      qs[r.querySource]=(qs[r.querySource]||0)+1;
      for(const k of ['params','thread','keep','tail','base','cacheControl','echoWireToolInputs','requestDigest','id','shapeHash','account']) if(k in r){ let s=shape(r[k]); if(k==='account')s=typeof r[k]; if(k==='tail'||k==='keep')s=s.replace(/x\d+$/,'xN'); add(k,s);}
    } else if(r.type==='api-request-shape'){ add('shape', '{'+Object.keys(r.shape||{}).map(k=>k+':'+(Array.isArray(r.shape[k])?'arr':typeof r.shape[k])).join(',')+'}'); }
    else if(r.type==='api-request-blob'){ add('blob', 'hash:'+shape(r.hash)+' message:{'+Object.keys(r.message||{}).join(',')+'} role='+(r.message&&r.message.role)+' content:'+(Array.isArray(r.message&&r.message.content)?'arr':typeof (r.message&&r.message.content))); }
  }
}
console.log(JSON.stringify(qs));
for(const k in seen){console.log('==',k);const e=Object.entries(seen[k]).sort((a,b)=>b[1]-a[1]).slice(0,12);for(const [s,c] of e)console.log('  ',c,s.slice(0,600));}
