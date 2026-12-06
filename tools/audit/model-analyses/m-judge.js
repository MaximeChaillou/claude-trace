// Counters only over ~/.claude-trace/judge (read-only). No text printed.
const fs = require('fs'), os = require('os'), path = require('path');
const { tokenize } = require(require('path').join(__dirname, '../../../src/attribution.js'));
const D = path.join(os.homedir(), '.claude-trace', 'judge');
const cnt = (m, k) => { m[k] = (m[k] || 0) + 1; };
const C = { files: 0, sentences: 0, judged: 0, spans: 0, judged60: 0, chunks0: 0, chunksGE45: 0, filesAllCovered: 0, unanswered: 0 };
const origin = {}, rel = {}, relOrigin = {}, conf = {}, jconf = {}, ver = {}, qlen = {}, models = {}, chunksHist = {}, contentQ = {};
const STOP = new Set('the an and of to in on for with is are it this that be as at by or not a le la les un une des du de et ou en dans sur par pour'.split(' '));
let qtok = [];
for (const f of fs.readdirSync(D)) {
  const j = JSON.parse(fs.readFileSync(path.join(D, f), 'utf8'));
  C.files++; C.sentences += j.sentences || 0; C.judged += j.judged || 0; C.spans += (j.spans || []).length;
  cnt(models, j.model);
  if (j.judged >= 60) C.judged60++;
  if (!j.judged) C.filesAllCovered++;
  if (j.judged && !j.chunks) C.chunks0++;
  if (j.chunks >= 45) C.chunksGE45++;
  cnt(chunksHist, j.chunks == null ? 'n/a' : j.chunks < 5 ? '0-4' : j.chunks < 15 ? '5-14' : j.chunks < 45 ? '15-44' : '45+');
  C.unanswered += Math.max(0, (j.judged || 0) - new Set((j.spans || []).map((s) => s.s)).size);
  for (const s of j.spans || []) {
    const o = s.src >= 0 ? 'context' : 'model';
    cnt(origin, o); cnt(rel, s.relation); cnt(relOrigin, o + '/' + s.relation); cnt(conf, o + '/' + s.conf); cnt(jconf, o + '/' + s.judgeConf);
    if (s.src >= 0) {
      cnt(ver, String(s.verified) + (s.verified === false ? (s.conf === 'low' ? ' (not found)' : ' (partial)') : ''));
      const t = tokenize(s.quote || '').n; qtok.push(t.length);
      cnt(qlen, t.length < 2 ? '0-1' : t.length < 3 ? '2' : t.length < 5 ? '3-4' : t.length <= 25 ? '5-25' : '26+');
      if (s.verified) { const c = t.filter((w) => w.length >= 3 && !STOP.has(w)).length; cnt(contentQ, c < 2 ? 'verified, <2 content words' : c < 4 ? 'verified, 2-3 content words' : 'verified, 4+ content words'); }
    }
  }
}
qtok.sort((a, b) => a - b);
console.log(C); console.log('models', models); console.log('chunks per call', chunksHist);
console.log('origin', origin); console.log('relation', rel); console.log('origin/relation', relOrigin);
console.log('final conf by origin', conf); console.log('judge self-reported conf by origin', jconf);
console.log('verified (context spans)', ver); console.log('quote length in tokens', qlen, 'min/median/max', qtok[0], qtok[qtok.length >> 1], qtok[qtok.length - 1]);
console.log('content words in verified quotes', contentQ);
