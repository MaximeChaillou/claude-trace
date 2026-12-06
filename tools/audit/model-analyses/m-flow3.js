// Counters only over ~/.claude-trace/flow, re-linked to sessions via the repo's own parser (read-only). No text printed.
process.argv.length = 2;
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const SRC = require('path').join(__dirname, '../../../src');
const S = require(SRC + '/server.js'), A = require(SRC + '/attribution.js'), F = require(SRC + '/flow.js'), J = require(SRC + '/judge.js');
const D = path.join(os.homedir(), '.claude-trace', 'flow');
const files = new Set(fs.readdirSync(D));
const h = (parts) => crypto.createHash('sha1').update(parts.concat('v4').join('|')).digest('hex') + '.json';
const cnt = (m, k, n = 1) => { m[k] = (m[k] || 0) + n; };
const loadRows = (f) => { const rows = []; let n = 0; for (const line of fs.readFileSync(f, 'utf8').split('\n')) { n++; if (!line.trim()) continue; try { const r = JSON.parse(line); r.__line = n; rows.push(r); } catch {} } return rows; };
(async () => {
  const idx = await S.scanIndex();
  const C = { cacheFiles: files.size, turnFilesMatched: 0, subFilesMatched: 0, sessions: 0, items: 0, verdictSteps: 0, missingSteps: 0 };
  const modelV = {}, finalV = {}, trans = {}, byKind = {}, ctxCat = {}, linkConf = {}, qlen = {}, clip = {}, thinking = { n: 0, empty: 0 }, sib = { toolToToolLinks: 0, sameMsg: 0, sameMsgVerified: 0, flippedBySibling: 0 };
  const servedBasis = {}, linkBySrcClip = {}, verdictByClip = {}, argQuote = { verifiedToolLinks: 0, quoteInsideArgsOrHeader: 0 }, whyNull = 0, models = {}, usesPerStep = [];
  for (const e of idx) {
    let any = false; for (let i = 0; i < 400 && !any; i++) if (files.has(h([e.key, i, 'opus']))) any = true;
    if (!any) continue;
    let rows; try { rows = loadRows(e.file); } catch { continue; }
    const b = S.build(rows);
    const subs = await S.loadSubagents(e, b.sidechain);
    for (const t of b.turns) for (const s of t.steps) if (s.kind === 'tool' && s.agentId && subs[s.agentId]) s.subagent = subs[s.agentId];
    const src = A.attribute(b.turns, { keepText: true });
    F.staticLinks(b.turns, src);
    C.sessions++;
    const analysed = [];
    for (const t of b.turns) { const f = F.readFlow(e.key, t, 'opus', b.turns); if (f) { t.flow = f; analysed.push(t); C.turnFilesMatched++; } }
    for (const t of b.turns) for (const s of t.steps) if (s.subagent && files.has(h([e.key, 'sub', s.agentId || s.sid, 'opus']))) C.subFilesMatched++;
    // snapshot before crossResolve
    const before = new Map(); for (const t of analysed) for (const sid in t.flow.steps) before.set(t.index + ':' + sid, t.flow.steps[sid].verdict);
    F.crossResolve(b.turns);
    for (const t of analysed) {
      cnt(models, t.flow.model); C.missingSteps += t.flow.missing;
      const items = F.digestTurn(t); const byS = new Map(items.map((x) => [String(x.sid), x])); const stepBy = new Map(t.steps.map((s) => [String(s.sid), s]));
      C.items += items.length;
      const incoming = {};
      for (const sid in t.flow.steps) for (const u of t.flow.steps[sid].uses) if (u.conf !== 'low') cnt(incoming, String(u.sid));
      const exact = new Map(); for (const s of t.steps) for (const u of s.exactUses || []) exact.set(String(u.sid), 1);
      const clipped = (s) => !!s && ((s.kind === 'tool' && /\n\[… \d+ characters omitted …\]\n/.test((byS.get(String(s.sid)) || {}).body || '') && String(s.result || '').length > 400) || (s.kind === 'context' && String(s.text || '').length > 500));
      for (const s of t.steps) {
        if (s.kind === 'thinking') { thinking.n++; if (!s.text) thinking.empty++; }
        if (s.kind === 'tool' && s.result != null) cnt(clip, 'tool result ' + (clipped(s) ? 'clipped' : 'whole'));
        if (s.kind === 'context') cnt(clip, 'context ' + (clipped(s) ? 'clipped' : 'whole'));
      }
      for (const sid in t.flow.steps) {
        const x = t.flow.steps[sid], s = stepBy.get(sid); if (!s) continue;
        usesPerStep.push(x.uses.length);
        for (const u of x.uses) {
          cnt(linkConf, u.conf + (u.prior ? ' (prior entry)' : ''));
          const n = A.tokenize(u.quote || '').n.length; cnt(qlen, n < 2 ? '0-1' : n < 3 ? '2' : n < 5 ? '3-4' : n <= 30 ? '5-30' : '31+');
          const o = stepBy.get(String(u.sid));
          if (o && !u.prior) cnt(linkBySrcClip, (clipped(o) ? 'source clipped' : 'source whole') + ' / ' + (u.conf === 'low' ? 'unverified' : 'verified'));
          if (o && o.kind === 'tool' && u.conf !== 'low' && !u.prior) {
            argQuote.verifiedToolLinks++;
            const body = byS.get(String(u.sid)).body, loc = J.locate(u.quote, { text: body, so: 0 }), cut = body.indexOf('\nresult (');
            const eol = body.indexOf('\n', cut + 1);
            if (loc && loc.so < eol) argQuote.quoteInsideArgsOrHeader++;
          }
          if (o && s.kind === 'tool' && o.kind === 'tool') { sib.toolToToolLinks++; if (s.msg && s.msg === o.msg) { sib.sameMsg++; if (u.conf !== 'low') { sib.sameMsgVerified++; } } }
          if (o && s.kind === 'tool' && o.kind === 'tool' && o.resultLine && s.line < o.resultLine && !(s.msg && s.msg === o.msg)) cnt(sib, 'callBeforeSourceResult_otherMsg');
        }
        if (x.modelVerdict == null && x.verdict == null) continue;
        C.verdictSteps++;
        const b0 = before.get(t.index + ':' + sid);
        cnt(modelV, String(x.modelVerdict)); cnt(finalV, String(x.verdict));
        if (x.modelVerdict !== x.verdict) cnt(trans, x.modelVerdict + ' -> ' + x.verdict + (b0 !== x.verdict ? ' (crossResolve)' : ' (resolve)'));
        cnt(byKind, s.kind + ' / ' + x.verdict);
        if (s.kind === 'context') cnt(ctxCat, (s.cat || '?') + ' / ' + x.verdict);
        if (s.kind === 'tool') cnt(verdictByClip, (clipped(s) ? 'clipped' : 'whole') + ' / ' + x.verdict);
        if (x.verdict === 'served' && x.modelVerdict === 'served') cnt(servedBasis, incoming[sid] ? 'verified link' : x.citedLater ? 'cited later only' : exact.has(sid) ? 'exactUses only (no verified quote)' : 'none?');
        if (x.verdict === 'no_effect') cnt(servedBasis, 'no_effect ' + (x.doubt ? 'with doubt flag' : 'plain'));
      }
    }
  }
  const pct = (a, b) => (b ? Math.round(1000 * a / b) / 10 + '%' : 'n/a');
  usesPerStep.sort((a, b) => a - b);
  console.log(C); console.log('models', models);
  console.log('model verdicts', modelV); console.log('final verdicts', finalV); console.log('rewritten by code', trans, 'share =', pct(Object.values(trans).reduce((a, b) => a + b, 0), C.verdictSteps));
  console.log('verdict by step kind', byKind); console.log('context verdict by category', ctxCat);
  console.log('link conf', linkConf); console.log('quote length (tokens)', qlen); console.log('uses per step median/max', usesPerStep[usesPerStep.length >> 1], usesPerStep[usesPerStep.length - 1]);
  console.log('clipping', clip, '| thinking empty', thinking.empty + '/' + thinking.n);
  console.log('link verification by source clipping', linkBySrcClip); console.log('tool verdict by clipping', verdictByClip);
  console.log('basis', servedBasis); console.log('siblings', sib); console.log('quote located in "arguments:"/header part of digest body', argQuote);
  process.exit(0);
})();
