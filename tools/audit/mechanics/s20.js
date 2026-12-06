const fs=require('fs'),path=require('path'),os=require('os');
const S=require(require('path').join(__dirname, '../../../src/server.js'));
const {attribute}=require(require('path').join(__dirname, '../../../src/attribution.js'));
const RAWD=path.join(os.homedir(),'.claude-trace/raw');
const idx=fs.readFileSync(RAWD+'/index.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
const fp=fs.readFileSync(__dirname+'/compact_files.txt','utf8').trim();const sid=path.basename(fp,'.jsonl');
const rs=idx.filter(r=>r.session_id===sid).sort((a,b)=>a.timestamp.localeCompare(b.timestamp));
console.log('raw requests for compact session',rs.length,JSON.stringify(rs.reduce((o,r)=>{o[r.query_source.replace(/:outputStyle.*/,'')]=(o[r.query_source.replace(/:outputStyle.*/,'')]||0)+1;return o},{})));
if(!rs.length)process.exit(0);
const rows=[];let ln=0;for(const line of fs.readFileSync(fp,'utf8').split('\n')){ln++;if(!line.trim())continue;try{const r=JSON.parse(line);r.__line=ln;rows.push(r)}catch{}}
const cb=rows.find(r=>r.subtype==='compact_boundary');const sum=rows.find(r=>r.isCompactSummary);
const sumText=typeof sum.message.content==='string'?sum.message.content:sum.message.content.map(b=>b.text||'').join('');
const esc=(s)=>JSON.stringify(s).slice(1,-1);
const comp=rs.find(r=>r.query_source==='compact');console.log('compact request ts < boundary ts',comp?comp.timestamp<cb.timestamp:null);
const after=rs.filter(r=>r.timestamp>cb.timestamp&&/repl_main/.test(r.query_source));
console.log('main requests after boundary',after.length);
const bodies=after.map(r=>({r,t:fs.readFileSync(path.join(RAWD,path.basename(r.request_file)),'utf8')}));
const first=bodies[0];const q=JSON.parse(first.t);
console.log('first post-compaction request: thread',q.thread&&q.thread.type,'messages',q.messages.length,'roles',q.messages.map(m=>m.role[0]).join(''),'hasTools',!!q.tools,'bytes',first.t.length);
const mid=sumText.slice(200,320);console.log('summary text (120-char probe) present in first post request',first.t.includes(esc(mid)),'| in any',bodies.some(b=>b.t.includes(esc(mid))));
// pre-boundary sources referenced by post-boundary arg spans: is the matched fragment's source text present in post-compaction requests?
const b=S.build(rows);const src=attribute(b.turns,{keepText:true});const B=cb.__line;let present=0,absent=0,fragPresent=0,fragAbsent=0;const all=bodies.map(x=>x.t).join('\n');
const seen=new Set();
for(const t of b.turns)for(const s of t.steps){if(s.line<=B||s.kind!=='tool')continue;for(const a of s.argAttr||[])for(const sp of a.spans){const X=src[sp.src];if(X.line==null||X.line>=B||X.attachmentType==='skill_listing')continue;
  const frag=X.text.slice(sp.so,sp.so+sp.sl);if(all.includes(esc(frag)))fragPresent++;else fragAbsent++;
  if(seen.has(sp.src))continue;seen.add(sp.src);const probe=X.text.slice(0,Math.min(150,X.text.length));if(all.includes(esc(probe)))present++;else absent++;}}
console.log('distinct pre-boundary sources cited after boundary: source head present in post-compaction requests',present,'absent',absent,'| cited fragments present somewhere in post requests',fragPresent,'absent',fragAbsent);
// preserved messages: are they in first post request?
const pm=cb.compactMetadata.preservedMessages.uuids;const byU=new Map(rows.filter(r=>r.uuid).map(r=>[r.uuid,r]));console.log('preserved rows types',pm.map(u=>{const r=byU.get(u);return r?r.type+(r.type==='user'&&Array.isArray(r.message.content)?':'+r.message.content.map(c=>c.type).join('+'):''):'?'}).join(' '));
