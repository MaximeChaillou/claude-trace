#!/usr/bin/env node
'use strict';
/*
 * Runs the real judge (src/judge.js) and link analysis (src/flow.js) on the evaluation cases.
 * Every analysis is a `claude -p` call on the user's subscription: nothing runs without --yes-call-claude.
 *
 *   node tools/eval/run-models.js [--kind both|judge|flow] [--runs 1] [--model <alias>]
 *        [--judge-model haiku] [--flow-model opus] [--limit N] [--parallel 4] [--yes-call-claude]
 *
 * --model sets both models (use it for a second model: its runs are kept apart, by model name).
 * Output: ~/.claude-trace/eval/runs/<judge|flow>-<model>-r<k>.jsonl, one record per case.
 * The judge and flow caches are redirected under runs/cache-home: ~/.claude-trace/judge and /flow are never touched.
 * Prints counters only.
 */
const fs = require('fs');
const path = require('path');
const L = require('./lib');

const opt = L.parseArgs(process.argv.slice(2), { kind: 'both', runs: 1, model: '', 'judge-model': 'haiku', 'flow-model': 'opus', limit: 0, parallel: 4, cases: '', out: '', src: '', 'yes-call-claude': false, help: false });
if (opt.help) { console.log('Usage: node tools/eval/run-models.js [--kind both|judge|flow] [--runs 1] [--model alias] [--judge-model haiku] [--flow-model opus] [--limit N] [--parallel 4] [--yes-call-claude]'); process.exit(0); }
const P = L.paths();
const casesFile = opt.cases || P.cases;
const outDir = opt.out || P.runs;
const judgeModel = opt.model || opt['judge-model'];
const flowModel = opt.model || opt['flow-model'];
const runs = Math.max(1, opt.runs | 0);

/** Cases grouped by what one analysis covers: an answer (judge) or an entry (flow), per planted variant. */
function groups(cases) {
  const m = new Map();
  for (const c of cases) {
    const kind = c.type === 'sentence' ? 'judge' : 'flow';
    const k = [kind, c.session.key, kind === 'judge' ? c.stepUid : c.turn, c.planted ? JSON.stringify(c.transform) : ''].join('|');
    if (!m.has(k)) m.set(k, { kind, session: c.session, cases: [], sample: c });
    m.get(k).cases.push(c);
  }
  // one session at a time
  return [...m.values()].sort((a, b) => (a.session.key < b.session.key ? -1 : a.session.key > b.session.key ? 1 : 0));
}

const loadFor = (g) => L.loadCaseSession(g.sample);

/** Model calls an analysis would make: [min, max]. */
async function callsFor(g, M) {
  const { sess, stale } = await loadFor(g);
  if (stale) return { min: 0, max: 0, stale: true };
  if (g.kind === 'judge') {
    const f = L.findStep(sess.turns, g.sample.stepUid);
    if (!f) return { min: 0, max: 0, missing: true };
    let todo = 1;
    if (M.prepare) { try { todo = M.prepare(f.step, f.turn.index, sess.sources).todo.length; } catch { /* count it */ } }
    return todo ? { min: 1, max: 2 } : { min: 0, max: 0 }; // attribution, then the entailment pass when an excerpt is cited
  }
  const t = sess.turns.find((x) => x.index === g.sample.turn);
  if (!t) return { min: 0, max: 0, missing: true };
  let any = true;
  try { any = M.F.digestTurn(t).some((x) => x.process); } catch { /* count it */ }
  return any ? { min: 1, max: 1 } : { min: 0, max: 0 };
}

function judgeRecords(g, out, sess, base, todo) {
  const f = L.findStep(sess.turns, g.sample.stepUid);
  return g.cases.map((c) => {
    const sp = (out.spans || []).find((x) => x.s === c.sentence.s && x.e === c.sentence.e) || (out.spans || []).find((x) => f && f.step.text.slice(x.s, x.e).trim() === c.sentence.text.trim());
    // not_sent: the judge never saw the sentence (exact match covers it, or the sentence cap); not_answered: sent, no answer for it
    if (!sp) return { ...base, id: c.id, status: todo && !todo.some((x) => x.s === c.sentence.s && x.e === c.sentence.e) ? 'not_sent' : 'not_answered' };
    return { ...base, id: c.id, status: 'ok', origin: sp.origin, relation: sp.relation || null, judgeConf: sp.judgeConf || null, conf: sp.conf || null, located: sp.located ?? null, verified: sp.verified ?? null, entailment: sp.entailment ?? null, sk: sp.sk ?? null, so: sp.so ?? null, sl: sp.sl ?? null, cites: sp.cites || (sp.sk != null ? [{ sk: sp.sk, so: sp.so, sl: sp.sl }] : []) };
  });
}
function flowRecords(g, res, sess, t, M, base) {
  const uidOf = new Map();
  for (const tt of sess.turns) { if (tt.prompt) uidOf.set('P' + tt.index, String(tt.prompt.uid)); for (const s of tt.steps) if (s.sid != null) uidOf.set(s.sid, String(s.uid)); }
  if (t.prompt) uidOf.set('P', String(t.prompt.uid));
  try { for (const x of M.F.digestTurn(t).concat(M.F.priorItems(sess.turns, t))) if (x.sid != null && x.uid != null) uidOf.set(x.sid, String(x.uid)); } catch { /* steps map suffices */ }
  return g.cases.map((c) => {
    const f = L.findStep(sess.turns, c.targetUid);
    const x = f && res.steps ? res.steps[f.step.sid] : null;
    if (!x) return { ...base, id: c.id, status: 'not_answered' };
    return { ...base, id: c.id, status: 'ok', verdict: x.verdict ?? null, modelVerdict: x.modelVerdict ?? null, corrected: x.corrected || null, assessable: x.assessable !== false, computed: x.computed || null, filled: x.filled || null, disagree: x.disagree || null, uses: (x.uses || []).map((u) => ({ uid: uidOf.get(u.sid) ?? null, conf: u.conf, kind: u.kind, prior: !!u.prior })) };
  });
}

async function main() {
  const all = L.readJsonl(casesFile);
  if (!all.length) { console.log('No cases: run tools/eval/extract.js first.'); process.exit(1); }
  let cases = all.filter((c) => (opt.kind === 'both' || (opt.kind === 'judge') === (c.type === 'sentence')));
  if (opt.limit > 0) cases = cases.slice(0, opt.limit);
  const M = L.srcModules({ src: opt.src || undefined, cacheHome: path.join(outDir, 'cache-home') });
  M.J.setParallel(opt.parallel);
  const G = groups(cases);
  // count first, without any call
  let min = 0, max = 0, stale = 0, missing = 0;
  const per = { judge: { n: 0, min: 0, max: 0 }, flow: { n: 0, min: 0, max: 0 } };
  for (const g of G) {
    let c;
    try { c = await callsFor(g, M); } catch { c = { min: 0, max: 0, missing: true }; }
    g.calls = c;
    if (c.stale) stale++;
    if (c.missing) missing++;
    per[g.kind].n++; per[g.kind].min += c.min; per[g.kind].max += c.max;
    min += c.min; max += c.max;
  }
  console.log('Cases: ' + cases.length + ' (' + cases.filter((c) => c.type === 'sentence').length + ' sentences, ' + cases.filter((c) => c.type === 'step').length + ' steps)');
  if (per.judge.n) console.log('Judge (' + judgeModel + '): ' + per.judge.n + ' answers, ' + per.judge.min + ' to ' + per.judge.max + ' model calls per run');
  if (per.flow.n) console.log('Links (' + flowModel + '): ' + per.flow.n + ' entries, ' + per.flow.max + ' model calls per run');
  if (stale || missing) console.log('Skipped: ' + stale + ' planted variants no longer matching their session, ' + missing + ' cases whose session or step is gone');
  console.log('Runs: ' + runs + ' -> ' + (min * runs) + (max !== min ? ' to ' + (max * runs) : '') + ' `claude -p` calls in all, on the logged-in account');
  if (!opt['yes-call-claude']) { console.log('Nothing was called. Add --yes-call-claude to run.'); process.exit(2); }
  L.ensureDir(outDir);

  for (let r = 1; r <= runs; r++) {
    const files = {};
    const fileOf = (kind) => files[kind] || (files[kind] = (() => { const f = path.join(outDir, kind + '-' + (kind === 'judge' ? judgeModel : flowModel).replace(/[^A-Za-z0-9._-]/g, '_') + '-r' + r + '.jsonl'); fs.writeFileSync(f, '', { mode: 0o600 }); return f; })());
    const tally = {};
    const inc = (k) => { tally[k] = (tally[k] || 0) + 1; };
    // groups of one session together, in parallel (the judge module caps concurrent calls at --parallel)
    const bySession = new Map();
    for (const g of G) { if (!g.calls.max) continue; if (!bySession.has(g.session.key)) bySession.set(g.session.key, []); bySession.get(g.session.key).push(g); }
    let done = 0;
    for (const list of bySession.values()) {
      await Promise.all(list.map(async (g) => {
        const model = g.kind === 'judge' ? judgeModel : flowModel;
        const base = { kind: g.kind, model, run: r, at: new Date().toISOString() };
        let recs;
        try {
          const { sess, stale: st } = await loadFor(g);
          if (st) recs = g.cases.map((c) => ({ ...base, id: c.id, status: 'stale' }));
          else if (g.kind === 'judge') {
            const f = L.findStep(sess.turns, g.sample.stepUid);
            const out = await M.J.judge('eval:' + g.session.key, f.step, f.turn.index, sess.sources, { model, force: true });
            let todo = null;
            if (M.prepare) { try { todo = M.prepare(f.step, f.turn.index, sess.sources).todo; } catch { /* unknown */ } }
            recs = judgeRecords(g, out, sess, { ...base, resolvedModel: out.model || null }, todo);
          } else {
            const t = sess.turns.find((x) => x.index === g.sample.turn);
            const res = await M.F.analyzeTurn('eval:' + g.session.key, t, { model, turns: sess.turns, force: true });
            recs = flowRecords(g, res, sess, t, M, { ...base, resolvedModel: res.model || null });
          }
        } catch (e) {
          // the message stays in the run file (local); never printed: it can quote the model's output
          recs = g.cases.map((c) => ({ ...base, id: c.id, status: 'error', error: String((e && e.message) || e).slice(0, 300) }));
        }
        for (const x of recs) { L.appendJsonl(fileOf(g.kind), x); inc(g.kind + ' ' + x.status); }
        done++;
        if (process.stdout.isTTY) process.stdout.write('\rrun ' + r + ': ' + done + ' / ' + G.filter((x) => x.calls.max).length + ' analyses');
      }));
    }
    if (process.stdout.isTTY) process.stdout.write('\n');
    console.log('run ' + r);
    for (const [k, v] of Object.entries(tally).sort()) console.log('  ' + k.padEnd(24) + String(v).padStart(6));
    for (const [kind, f] of Object.entries(files)) L.appendJsonl(path.join(outDir, 'manifest.jsonl'), { at: new Date().toISOString(), kind, model: kind === 'judge' ? judgeModel : flowModel, run: r, file: path.basename(f), cases: cases.filter((c) => (c.type === 'sentence') === (kind === 'judge')).length });
  }
  console.log('Written under ' + outDir);
}

main().catch((e) => { console.error('run-models failed: ' + ((e && e.name) || 'Error') + ' at ' + String((e && e.stack) || '').split('\n').slice(1, 3).map((l) => l.trim()).join(' / ')); process.exit(1); });
