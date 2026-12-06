const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const files=JSON.parse(fs.readFileSync(__dirname+'/files.json'));
const cmp=(a,b)=>{const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;};
const T={taskNotifRows:0,taskNotifAsLocal:0,taskNotifAsPrompt:0,queued:0,queuedHuman:0,queuedAlsoUserRow:0,localCmd:0,originKinds:{},promptOrigins:{},peerPromptTurns:0};
for(const fp of files){const rows=[];let ln=0;for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}
  const promptTexts=new Map();
  for(const r of rows){if(r.type!=='user'||r.isSidechain)continue;const u=S.readUserLine(r);const k=(r.origin&&r.origin.kind)||'none';
    if(/^<task-notification>/.test(u.text)){T.taskNotifRows++;if(u.isPrompt)T.taskNotifAsPrompt++;else if(u.localOutput&&!u.toolResults.length)T.taskNotifAsLocal++;T.originKinds[k]=(T.originKinds[k]||0)+1;}
    if(u.isPrompt){T.promptOrigins[k+(r.isMeta?'(meta)':'')]=(T.promptOrigins[k+(r.isMeta?'(meta)':'')]||0)+1;promptTexts.set(u.text.trim(),r.__line);}
    if(u.localOutput&&!/^<task-notification>/.test(u.text))T.localCmd++;}
  for(const r of rows){if(r.type!=='attachment'||!r.attachment||r.attachment.type!=='queued_command'||!r.attachment.prompt)continue;T.queued++;const q=S.readUserLine({message:{content:r.attachment.prompt}});const human=!r.attachment.isMeta&&!(r.attachment.origin&&r.attachment.origin.kind&&r.attachment.origin.kind!=='human');if(human)T.queuedHuman++;if(promptTexts.has((q.text||'').trim()))T.queuedAlsoUserRow++;}
}
console.log(JSON.stringify(T));
let minV=null;const root=path.join(os.homedir(),'.claude/projects');
for(const p of fs.readdirSync(root)){const d=path.join(root,p);let fl;try{fl=fs.readdirSync(d)}catch{continue}for(const f of fl){if(!f.endsWith('.jsonl'))continue;const fd=fs.openSync(path.join(d,f),'r');const buf=Buffer.alloc(600000);const n=fs.readSync(fd,buf,0,600000,0);fs.closeSync(fd);const t=buf.slice(0,n).toString('utf8');const re=/\{"type":"api-request","sessionId":"[^"]+","id":"[^"]+","timestamp":"[^"]+","version":"(\d+\.\d+\.\d+)"/g;let m;while((m=re.exec(t))){if(!minV||cmp(m[1],minV)<0)minV=m[1];}}}
console.log('min version on an api-request row',minV);
