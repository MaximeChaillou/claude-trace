const fs=require('fs'),path=require('path'),os=require('os');
for(const f of ['.claude/settings.json','.claude/settings.local.json']){try{const j=JSON.parse(fs.readFileSync(path.join(os.homedir(),f)));console.log(f,'keys:',Object.keys(j).join(','),'| env keys:',Object.keys(j.env||{}).join(','));}catch(e){console.log(f,'absent')}}
console.log('shell env OTEL/CLAUDE keys:',Object.keys(process.env).filter(k=>/OTEL|CLAUDE_CODE|ANTHROPIC/.test(k)).join(','));
const root=path.join(os.homedir(),'.claude/projects');
const byV={};let earliest=null;
for(const p of fs.readdirSync(root)){const d=path.join(root,p);let fl;try{fl=fs.readdirSync(d)}catch{continue}
 for(const f of fl){if(!f.endsWith('.jsonl'))continue;const fp=path.join(d,f);const fd=fs.openSync(fp,'r');const buf=Buffer.alloc(400000);const n=fs.readSync(fd,buf,0,400000,0);fs.closeSync(fd);const t=buf.slice(0,n).toString('utf8');
   const v=(/"version":"(\d+\.\d+\.\d+)"/.exec(t)||[])[1]||'?';const has=t.includes('{"type":"api-request"');const ts=(/"timestamp":"([^"]+)"/.exec(t)||[])[1];
   byV[v]=byV[v]||{with:0,without:0};byV[v][has?'with':'without']++; if(has&&ts&&(!earliest||ts<earliest))earliest=ts;}}
const cmp=(a,b)=>{const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return (x[i]||0)-(y[i]||0);return 0;};
console.log(Object.keys(byV).sort(cmp).map(v=>v+':'+byV[v].with+'/'+byV[v].without).join(' '));
console.log('earliest session with api-request',String(earliest).slice(0,10));
// desktop
const dr=path.join(os.homedir(),'Library/Application Support/Claude/local-agent-mode-sessions');
let dn=0,dh=0,audit=0;const dv={};
const walk=(d,depth)=>{let it;try{it=fs.readdirSync(d,{withFileTypes:true})}catch{return}for(const x of it){const fp=path.join(d,x.name);if(x.isDirectory()){if(depth<9&&x.name!=='node_modules')walk(fp,depth+1);}else if(x.name==='audit.jsonl')audit++;else if(x.name.endsWith('.jsonl')&&fp.includes('/.claude/projects/')){dn++;const t=fs.readFileSync(fp,'utf8');if(t.includes('{"type":"api-request"'))dh++;const v=(/"version":"(\d+\.\d+\.\d+)"/.exec(t)||[])[1]||'?';dv[v]=(dv[v]||0)+1;}}};
walk(dr,0);console.log('desktop transcripts',dn,'with api-request',dh,'audit files',audit,JSON.stringify(dv));
try{console.log('claude-code-sessions entries:',fs.readdirSync(path.join(os.homedir(),'Library/Application Support/Claude/claude-code-sessions')).length)}catch{}
