#!/usr/bin/env node
'use strict';
/*
 * Metrics of the judge and the link analysis against the human labels.
 *
 *   node tools/eval/metrics.js [--judge-model haiku] [--flow-model opus]
 *        [--second-judge-model <alias>] [--second-flow-model <alias>] [--no-sessions]
 *        [--cases <file>] [--labels <file>] [--runs-dir <dir>] [--src <dir>]
 *
 * Inputs: cases.jsonl (extract.js), labels.jsonl (label.js, labeller "human" only, latest row per case),
 * runs/<judge|flow>-<model>-r<k>.jsonl (run-models.js). Selection recall and prior-entry recall need no
 * model: they rerun the current selectChunks / priorItems on the sessions (skip with --no-sessions).
 * Planted cases are reported apart, never mixed with real ones. The second model is a disagreement
 * signal, not a truth. Prints a table of figures only, never content.
 */
const fs = require('fs');
const path = require('path');
const L = require('./lib');

const opt = L.parseArgs(process.argv.slice(2), { 'judge-model': 'haiku', 'flow-model': 'opus', 'second-judge-model': '', 'second-flow-model': '', 'no-sessions': false, cases: '', labels: '', 'runs-dir': '', src: '', help: false });
if (opt.help) { console.log('Usage: node tools/eval/metrics.js [--judge-model haiku] [--flow-model opus] [--second-judge-model alias] [--second-flow-model alias] [--no-sessions]'); process.exit(0); }
const P = L.paths();
const cases = L.readJsonl(opt.cases || P.cases);
const labels = L.latestLabels(L.readJsonl(opt.labels || P.labels).filter((r) => r.labeller === 'human'));
const runsDir = opt['runs-dir'] || P.runs;

/** Runs of a model: [Map(id -> record)], in run order. */
function runsOf(kind, model) {
  if (!model) return [];
  const safe = model.replace(/[^A-Za-z0-9._-]/g, '_');
  let files = [];
  try { files = fs.readdirSync(runsDir).filter((f) => f.startsWith(kind + '-' + safe + '-r') && f.endsWith('.jsonl')); } catch { /* no runs */ }
  files.sort((a, b) => parseInt(a.split('-r').pop(), 10) - parseInt(b.split('-r').pop(), 10));
  return files.map((f) => new Map(L.readJsonl(path.join(runsDir, f)).map((r) => [r.id, r])));
}

// ---------- table ----------
const rows = [];
const NA0 = 'n/a (0 labels)';
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) + ' %' : null);
function row(section, metric, n, value) { rows.push({ section, metric, n: n == null ? '' : String(n), value }); }
/** A rate: num / den, or the reason it can't be given. */
function rate(section, metric, num, den, o) {
  o = o || {};
  if (o.noLabels) return row(section, metric, 0, NA0);
  if (o.noRun) return row(section, metric, '', 'n/a (no model run)');
  if (o.noSession) return row(section, metric, '', 'n/a (sessions not read)');
  row(section, metric, den, den ? pct(num, den) + '  (' + num + '/' + den + ')' : 'n/a (0 comparable)');
}

const labelOf = (c) => { const r = labels.get(c.id); return r && !r.skipped && r.label ? r.label : null; };
/** Does a cited/sent range a ({ sk, so, sl }) touch a human excerpt b ({ sk, so, eo })? Same source and overlapping characters. */
const overlap = (a, b) => a.sk === b.sk && (a.so == null || b.so == null || (a.so < b.eo && a.so + Math.max(1, a.sl || 0) > b.so));
const citesOf = (m) => (m && Array.isArray(m.cites) && m.cites.length ? m.cites : m && m.sk != null ? [{ sk: m.sk, so: m.so, sl: m.sl }] : []);
const citesSupport = (m, sup) => citesOf(m).some((x) => sup.some((s) => overlap(x, s)));

async function sessionsPass(sentenceCases, stepCases) {
  // selection recall: the human-chosen excerpts among those the judge would be sent (prepare / selectChunks)
  const M = L.srcModules({ src: opt.src || undefined });
  const sel = new Map(), prior = new Map();
  const groups = new Map();
  for (const c of sentenceCases.concat(stepCases)) {
    const k = c.session.key + '|' + (c.planted ? JSON.stringify(c.transform) : '');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  for (const list of groups.values()) {
    let loaded;
    try { loaded = await L.loadCaseSession(list[0]); } catch { continue; }
    if (loaded.stale) continue;
    const { sess } = loaded;
    const prepCache = new Map();
    for (const c of list) {
      if (c.type === 'sentence') {
        const f = L.findStep(sess.turns, c.stepUid);
        if (!f) continue;
        let p = prepCache.get(c.stepUid);
        if (!p) {
          try {
            if (M.prepare) { const x = M.prepare(f.step, f.turn.index, sess.sources); p = { todo: x.todo, sent: x.chunks.sent || x.chunks }; }
            else if (M.selectChunks) { const x = M.selectChunks(sess.sources, f.step, f.turn.index, c.sentence.text); p = { todo: null, sent: x.sent || x }; }
          } catch { p = null; }
          prepCache.set(c.stepUid, p);
        }
        if (!p) continue;
        const inTodo = !p.todo || p.todo.some((x) => x.s === c.sentence.s && x.e === c.sentence.e);
        sel.set(c.id, { inTodo, sent: p.sent.map((x) => ({ sk: x.S.key, so: x.so, eo: x.so + x.text.length })) });
      } else {
        const t = sess.turns.find((x) => x.index === c.turn);
        if (!t) continue;
        try { prior.set(c.id, new Set(M.F.priorItems(sess.turns, t).map((x) => String(x.uid)))); } catch { /* skip */ }
      }
    }
  }
  return { sel, prior };
}

async function main() {
  const sCases = cases.filter((c) => c.type === 'sentence');
  const tCases = cases.filter((c) => c.type === 'step');
  const real = (l) => l.filter((c) => !c.planted), planted = (l) => l.filter((c) => c.planted);
  const sLab = real(sCases).filter(labelOf), tLab = real(tCases).filter(labelOf);
  const jRuns = runsOf('judge', opt['judge-model']), fRuns = runsOf('flow', opt['flow-model']);
  const j2 = runsOf('judge', opt['second-judge-model'])[0], f2 = runsOf('flow', opt['second-flow-model'])[0];
  const j1 = jRuns[0], f1 = fRuns[0];
  const ok = (run, id) => { const r = run && run.get(id); return r && r.status === 'ok' ? r : null; };

  let S = null;
  if (!opt['no-sessions'] && (sLab.length || tLab.length || planted(sCases).some(labelOf))) S = await sessionsPass(sCases.filter(labelOf), tCases.filter(labelOf));

  row('cases', 'sentence cases (real / planted)', sCases.length, real(sCases).length + ' / ' + planted(sCases).length);
  row('cases', 'step cases (real / planted)', tCases.length, real(tCases).length + ' / ' + planted(tCases).length);
  row('cases', 'labelled sentences / steps (real)', '', sLab.length + ' / ' + tLab.length);
  row('cases', 'skipped', '', String([...labels.values()].filter((r) => r.skipped).length));
  row('cases', 'judge runs (' + opt['judge-model'] + ') / flow runs (' + opt['flow-model'] + ')', '', jRuns.length + ' / ' + fRuns.length);

  // ---------- judge ----------
  const J = 'judge';
  const ctxSup = (list) => list.filter((c) => { const l = labelOf(c); return l.origin === 'context' && l.support.length; });
  {
    const list = ctxSup(sLab);
    if (!sLab.length) rate(J, 'selection recall at budget (any support sent)', 0, 0, { noLabels: true });
    else if (!S) rate(J, 'selection recall at budget (any support sent)', 0, 0, { noSession: true });
    else {
      const usable = list.filter((c) => S.sel.has(c.id) && S.sel.get(c.id).inTodo);
      rate(J, 'selection recall at budget (any support sent)', usable.filter((c) => labelOf(c).support.some((s) => S.sel.get(c.id).sent.some((x) => overlap({ ...x, sl: x.eo - x.so }, s)))).length, usable.length);
      rate(J, 'selection recall at budget (best support sent)', usable.filter((c) => S.sel.get(c.id).sent.some((x) => overlap({ ...x, sl: x.eo - x.so }, labelOf(c).support[0]))).length, usable.length);
      row(J, 'labelled sentences not sent to the judge (exact match / cap)', list.filter((c) => S.sel.has(c.id) && !S.sel.get(c.id).inTodo).length, '');
      rate(J, 'human: source not among the candidates shown', sLab.filter((c) => labelOf(c).notShown).length, sLab.filter((c) => labelOf(c).origin === 'context').length);
    }
  }
  const cmp = sLab.map((c) => ({ c, h: labelOf(c), m: ok(j1, c.id) })).filter((x) => x.m);
  const noRunJ = !j1;
  for (const o of ['context', 'model', 'unknown']) {
    const tp = cmp.filter((x) => x.m.origin === o && x.h.origin === o).length;
    rate(J, 'precision, origin ' + o, tp, cmp.filter((x) => x.m.origin === o).length, { noLabels: !sLab.length, noRun: noRunJ });
    rate(J, 'recall, origin ' + o, tp, cmp.filter((x) => x.h.origin === o).length, { noLabels: !sLab.length, noRun: noRunJ });
  }
  {
    const both = cmp.filter((x) => x.h.origin === 'context' && x.h.support.length && x.m.origin === 'context');
    rate(J, 'cited excerpt is a human-chosen support', both.filter((x) => citesSupport(x.m, x.h.support)).length, both.length, { noLabels: !sLab.length, noRun: noRunJ });
    const ent = cmp.filter((x) => x.h.entailment && x.m.entailment && citesSupport(x.m, [x.h.support[0]]));
    rate(J, 'entailment accuracy (same best excerpt)', ent.filter((x) => x.m.entailment === x.h.entailment).length, ent.length, { noLabels: !sLab.length, noRun: noRunJ });
    const ver = cmp.filter((x) => x.m.verified === true);
    rate(J, '"verified" is right (human: supports, same excerpt)', ver.filter((x) => x.h.entailment === 'supports' && citesSupport(x.m, x.h.support)).length, ver.length, { noLabels: !sLab.length, noRun: noRunJ });
  }
  rate(J, 'abstention rate, model (unknown, labelled cases)', cmp.filter((x) => x.m.origin === 'unknown').length, cmp.length, { noLabels: !sLab.length, noRun: noRunJ });
  rate(J, 'abstention rate, model (unknown, all real cases)', real(sCases).filter((c) => ok(j1, c.id) && ok(j1, c.id).origin === 'unknown').length, real(sCases).filter((c) => ok(j1, c.id)).length, { noRun: noRunJ });
  rate(J, 'abstention rate, human (unknown)', sLab.filter((c) => labelOf(c).origin === 'unknown').length, sLab.length, { noLabels: !sLab.length });
  {
    const k = L.kappa(cmp.map((x) => [x.h.origin, x.m.origin]));
    if (!sLab.length) row(J, "Cohen's kappa, origin, human vs model", 0, NA0);
    else if (noRunJ) row(J, "Cohen's kappa, origin, human vs model", '', 'n/a (no model run)');
    else row(J, "Cohen's kappa, origin, human vs model", cmp.length, k == null ? 'n/a (0 comparable)' : k.toFixed(3));
  }
  if (j1) {
    const notSent = real(sCases).filter((c) => j1.get(c.id) && j1.get(c.id).status === 'not_sent').length;
    const errs = real(sCases).filter((c) => j1.get(c.id) && /error|stale/.test(j1.get(c.id).status)).length;
    row(J, 'run 1: not sent (exact match or cap) / errors or stale', '', notSent + ' / ' + errs);
  }
  // consistency (no labels needed)
  if (jRuns.length < 2) row(J, 'consistency over runs (same origin and source)', '', 'n/a (' + jRuns.length + ' run' + (jRuns.length === 1 ? '' : 's') + ')');
  else {
    const ids = real(sCases).map((c) => c.id).filter((id) => jRuns.every((r) => ok(r, id)));
    const sig = (m) => m.origin + '|' + citesOf(m).map((x) => x.sk).sort().join(',');
    rate(J, 'consistency over ' + jRuns.length + ' runs, same origin', ids.filter((id) => new Set(jRuns.map((r) => r.get(id).origin)).size === 1).length, ids.length);
    rate(J, 'consistency over ' + jRuns.length + ' runs, same origin and source', ids.filter((id) => new Set(jRuns.map((r) => sig(r.get(id)))).size === 1).length, ids.length);
  }
  if (opt['second-judge-model']) {
    if (!j1 || !j2) row(J, 'disagreement with ' + opt['second-judge-model'] + ' (origin)', '', 'n/a (no model run)');
    else {
      const ids = real(sCases).map((c) => c.id).filter((id) => ok(j1, id) && ok(j2, id));
      const dis = ids.filter((id) => j1.get(id).origin !== j2.get(id).origin);
      rate(J, 'disagreement with ' + opt['second-judge-model'] + ' (origin), signal only', dis.length, ids.length);
      const lab = ids.filter((id) => labelOf(cases.find((c) => c.id === id)));
      const wrong = (id) => j1.get(id).origin !== labelOf(cases.find((c) => c.id === id)).origin;
      rate(J, '  primary wrong when the models disagree', lab.filter((id) => dis.includes(id) && wrong(id)).length, lab.filter((id) => dis.includes(id)).length, { noLabels: !lab.length });
      rate(J, '  primary wrong when the models agree', lab.filter((id) => !dis.includes(id) && wrong(id)).length, lab.filter((id) => !dis.includes(id)).length, { noLabels: !lab.length });
    }
  }
  // per stratum
  for (const st of [...new Set(real(sCases).map((c) => c.primary))].sort()) {
    const l = sLab.filter((c) => c.primary === st);
    const cm = l.map((c) => ({ h: labelOf(c), m: ok(j1, c.id) })).filter((x) => x.m);
    rate('judge/' + st, 'origin accuracy', cm.filter((x) => x.m.origin === x.h.origin).length, cm.length, { noLabels: !l.length, noRun: noRunJ });
    if (S) {
      const u = ctxSup(l).filter((c) => S.sel.has(c.id) && S.sel.get(c.id).inTodo);
      rate('judge/' + st, 'selection recall at budget', u.filter((c) => labelOf(c).support.some((s) => S.sel.get(c.id).sent.some((x) => overlap({ ...x, sl: x.eo - x.so }, s)))).length, u.length, { noLabels: !l.length });
    }
  }
  // planted, apart
  {
    const pl = planted(sCases);
    const pm = pl.map((c) => ok(j1, c.id)).filter(Boolean);
    row('judge/planted', 'planted number swaps (synthetic, not a label)', pl.length, '');
    rate('judge/planted', 'model calls it verified', pm.filter((m) => m.verified === true).length, pm.length, { noRun: noRunJ });
    rate('judge/planted', 'model entailment "contradicts"', pm.filter((m) => m.entailment === 'contradicts').length, pm.length, { noRun: noRunJ });
    const pl2 = pl.filter(labelOf);
    rate('judge/planted', 'human entailment "contradicts"', pl2.filter((c) => labelOf(c).entailment === 'contradicts').length, pl2.length, { noLabels: !pl2.length });
  }

  // ---------- links ----------
  const F = 'links';
  const noRunF = !f1;
  const fc = tLab.map((c) => ({ c, h: labelOf(c), m: ok(f1, c.id) })).filter((x) => x.m);
  const depStats = (list, verifiedOnly) => {
    let tp = 0, mp = 0, hp = 0;
    for (const x of list) {
      const h = new Set(x.h.deps.map((d) => String(d.uid)));
      const m = new Set(x.m.uses.filter((u) => u.uid != null && (!verifiedOnly || u.conf !== 'low')).map((u) => String(u.uid)));
      hp += h.size; mp += m.size;
      for (const u of m) if (h.has(u)) tp++;
    }
    return { tp, mp, hp };
  };
  for (const [name, vo] of [['all links', false], ['verified links', true]]) {
    const d = depStats(fc, vo);
    rate(F, 'dependency precision (' + name + ')', d.tp, d.mp, { noLabels: !tLab.length, noRun: noRunF });
    rate(F, 'dependency recall (' + name + ')', d.tp, d.hp, { noLabels: !tLab.length, noRun: noRunF });
  }
  {
    if (!tLab.length) rate(F, 'previous-entry dependencies offered to the model (priorItems)', 0, 0, { noLabels: true });
    else if (!S) rate(F, 'previous-entry dependencies offered to the model (priorItems)', 0, 0, { noSession: true });
    else {
      let n = 0, hit = 0;
      for (const c of tLab) {
        const pr = S.prior.get(c.id);
        if (!pr) continue;
        const byCid = new Map(c.candidates.map((x) => [x.cid, x]));
        for (const d of labelOf(c).deps) { const x = byCid.get(d.cid); if (x && x.prior) { n++; if (pr.has(String(d.uid))) hit++; } }
      }
      rate(F, 'previous-entry dependencies offered to the model (priorItems)', hit, n);
    }
  }
  // a verdict filled from a computed signal (the model gave none) is not a model verdict: reported apart
  const assessed = fc.filter((x) => x.h.verdict !== 'not_assessable');
  const verdictOk = assessed.filter((x) => !x.m.filled);
  const filledL = assessed.filter((x) => x.m.filled);
  rate(F, 'verdict accuracy (after post-processing, filled verdicts excluded)', verdictOk.filter((x) => x.m.verdict === x.h.verdict).length, verdictOk.length, { noLabels: !tLab.length, noRun: noRunF });
  rate(F, 'verdict accuracy (model, before post-processing)', verdictOk.filter((x) => x.m.modelVerdict === x.h.verdict).length, verdictOk.length, { noLabels: !tLab.length, noRun: noRunF });
  rate(F, 'filled verdicts (no model verdict, taken from the computed signal) matching the human', filledL.filter((x) => x.m.verdict === x.h.verdict).length, filledL.length, { noLabels: !tLab.length, noRun: noRunF });
  if (f1) {
    const rs = real(tCases).map((c) => ok(f1, c.id)).filter(Boolean);
    row(F, 'run 1: verdicts filled from a computed signal / model verdicts disagreeing with one', rs.length, rs.filter((m) => m.filled).length + ' / ' + rs.filter((m) => m.disagree).length);
  }
  {
    // computed signal (no model) vs the human verdict: the signal agrees when the human verdict is one it allows
    const AGREES = { dead_end_candidate: ['dead_end', 'no_later_use'], redundant: ['redundant'], action: ['action'] };
    const cs = assessed.filter((x) => x.m.computed && AGREES[x.m.computed]);
    rate(F, 'computed signal agrees with the human verdict', cs.filter((x) => AGREES[x.m.computed].includes(x.h.verdict)).length, cs.length, { noLabels: !tLab.length, noRun: noRunF });
  }
  rate(F, 'human "not assessable"', tLab.filter((c) => labelOf(c).verdict === 'not_assessable').length, tLab.length, { noLabels: !tLab.length });
  {
    const k = L.kappa(verdictOk.map((x) => [x.h.verdict, x.m.verdict || 'none']));
    if (!tLab.length) row(F, "Cohen's kappa, verdict, human vs model", 0, NA0);
    else if (noRunF) row(F, "Cohen's kappa, verdict, human vs model", '', 'n/a (no model run)');
    else row(F, "Cohen's kappa, verdict, human vs model", verdictOk.length, k == null ? 'n/a (0 comparable)' : k.toFixed(3));
  }
  if (fRuns.length < 2) row(F, 'consistency over runs (same verdict)', '', 'n/a (' + fRuns.length + ' run' + (fRuns.length === 1 ? '' : 's') + ')');
  else {
    const ids = real(tCases).map((c) => c.id).filter((id) => fRuns.every((r) => ok(r, id)));
    rate(F, 'consistency over ' + fRuns.length + ' runs, same verdict', ids.filter((id) => new Set(fRuns.map((r) => r.get(id).verdict)).size === 1).length, ids.length);
    const jac = ids.map((id) => {
      const sets = fRuns.map((r) => new Set(r.get(id).uses.map((u) => String(u.uid))));
      const uni = new Set(sets.flatMap((s) => [...s]));
      const inter = [...uni].filter((u) => sets.every((s) => s.has(u)));
      return uni.size ? inter.length / uni.size : 1;
    });
    row(F, 'consistency over ' + fRuns.length + ' runs, dependency Jaccard (mean)', ids.length, ids.length ? (100 * jac.reduce((a, b) => a + b, 0) / ids.length).toFixed(1) + ' %' : 'n/a (0 comparable)');
  }
  if (opt['second-flow-model']) {
    if (!f1 || !f2) row(F, 'disagreement with ' + opt['second-flow-model'] + ' (verdict)', '', 'n/a (no model run)');
    else {
      const ids = real(tCases).map((c) => c.id).filter((id) => ok(f1, id) && ok(f2, id));
      rate(F, 'disagreement with ' + opt['second-flow-model'] + ' (verdict), signal only', ids.filter((id) => f1.get(id).verdict !== f2.get(id).verdict).length, ids.length);
    }
  }
  for (const st of [...new Set(real(tCases).map((c) => c.primary))].sort()) {
    const l = fc.filter((x) => x.c.primary === st);
    const d = depStats(l, false);
    const has = tLab.some((c) => c.primary === st);
    rate('links/' + st, 'dependency recall', d.tp, d.hp, { noLabels: !has, noRun: noRunF });
    const lv = l.filter((x) => x.h.verdict !== 'not_assessable' && !x.m.filled);
    rate('links/' + st, 'verdict accuracy (filled excluded)', lv.filter((x) => x.m.verdict === x.h.verdict).length, lv.length, { noLabels: !has, noRun: noRunF });
  }
  {
    const pl = planted(tCases);
    row('links/planted', 'planted moved lines (synthetic, not a label)', pl.length, '');
    const pf = pl.filter(labelOf).map((c) => ({ c, h: labelOf(c), m: ok(f1, c.id) })).filter((x) => x.m);
    const d = depStats(pf, false);
    rate('links/planted', 'dependency recall (human labels)', d.tp, d.hp, { noLabels: !pl.some(labelOf), noRun: noRunF });
    // heuristic dependency, not ground truth: the planted identifier is, as a whole token, only in that result
    // among the items of the case (extract.js), but the model may still have had it from elsewhere
    const pm = pl.map((c) => ({ c, m: ok(f1, c.id) })).filter((x) => x.m);
    rate('links/planted', 'model links the call to the result holding the planted line (heuristic dependency)', pm.filter((x) => x.m.uses.some((u) => String(u.uid) === String(x.c.transform.sourceUid))).length, pm.length, { noRun: noRunF });
  }

  // print
  const w1 = Math.max(...rows.map((r) => r.section.length)), w2 = Math.max(...rows.map((r) => r.metric.length)), w3 = Math.max(1, ...rows.map((r) => r.n.length));
  let last = null;
  for (const r of rows) {
    if (r.section !== last && last !== null) console.log('');
    last = r.section;
    console.log(r.section.padEnd(w1) + '  ' + r.metric.padEnd(w2) + '  ' + r.n.padStart(w3) + '  ' + r.value);
  }
}

main().catch((e) => { console.error('metrics failed: ' + ((e && e.name) || 'Error') + ' at ' + String((e && e.stack) || '').split('\n').slice(1, 3).map((l) => l.trim()).join(' / ')); process.exit(1); });
