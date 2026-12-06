// Raw-level counters over all ~/.claude-trace/flow files (model's raw answers). No text printed.
const fs = require('fs'), os = require('os'), path = require('path');
const { tokenize } = require(require('path').join(__dirname, '../../../src/attribution.js'));
const D = path.join(os.homedir(), '.claude-trace', 'flow');
const cnt = (m, k, n = 1) => { m[k] = (m[k] || 0) + n; };
const C = { files: 0, steps: 0, seen: 0, answeredNotSeen: 0, seenNotAnswered: 0, dupAnswers: 0, uses: 0, usesForwardOrSelf: 0, usesUnknownId: 0, servedNeverCitedInFile: 0, served: 0, noEffectButCited: 0, verdictOnNullSteps: 0, redundantNoSameAs: 0, redundant: 0, subFiles: 0 };
const V = {}, kinds = {}, ql = {}, models = {}, stepsPerFile = [], whyLen = {};
for (const f of fs.readdirSync(D)) {
  const j = JSON.parse(fs.readFileSync(path.join(D, f), 'utf8')); C.files++;
  cnt(models, j.model);
  const seen = j.seen || []; const order = new Map(seen.map((id, i) => [id, i])); C.seen += seen.filter((x) => x !== 'P').length;
  if (seen.some((x) => /^S\d+\./.test(x))) C.subFiles++;
  const st = j.data.steps || []; C.steps += st.length; stepsPerFile.push(st.length);
  const ids = new Set(); const cited = new Set();
  for (const r of st) { const id = String(r.id).trim(); if (ids.has(id)) C.dupAnswers++; ids.add(id); if (!order.has(id)) C.answeredNotSeen++;
    for (const u of r.uses || []) { C.uses++; const uid = String(u.id).trim(); cited.add(uid); cnt(kinds, u.kind);
      if (order.has(uid) && order.has(id) && order.get(uid) >= order.get(id)) C.usesForwardOrSelf++;
      if (!order.has(uid) && !/^[PE]\d+$/.test(uid)) C.usesUnknownId++;
      const n = tokenize(u.quote || '').n.length; cnt(ql, n < 2 ? '0-1' : n < 3 ? '2' : n < 5 ? '3-4' : n <= 30 ? '5-30' : '31+'); } }
  C.seenNotAnswered += seen.filter((x) => x !== 'P' && !ids.has(x)).length;
  for (const r of st) { const id = String(r.id).trim(); cnt(V, String(r.verdict));
    if (r.verdict === 'served') { C.served++; if (!cited.has(id)) C.servedNeverCitedInFile++; }
    if (r.verdict === 'no_effect' && cited.has(id)) C.noEffectButCited++;
    if (r.verdict === 'redundant') { C.redundant++; if (!r.same_as) C.redundantNoSameAs++; } }
}
stepsPerFile.sort((a, b) => a - b);
console.log(C); console.log('models', models); console.log('raw verdicts', V); console.log('link kinds', kinds); console.log('quote tokens', ql); console.log('steps per call min/median/max', stepsPerFile[0], stepsPerFile[stepsPerFile.length >> 1], stepsPerFile[stepsPerFile.length - 1]);
