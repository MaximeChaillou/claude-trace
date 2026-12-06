#!/usr/bin/env node
'use strict';
/*
 * Draws evaluation cases from the user's real sessions (read-only) into ~/.claude-trace/eval/cases.jsonl.
 *
 *   node tools/eval/extract.js [--seed 1] [--sentences 150] [--steps 100] [--max-sessions 2000]
 *                              [--max-bytes 20000000] [--out <file>] [--src <dir>] [--no-raw]
 *
 * Two kinds of cases:
 *   - sentence: one sentence of a final answer, with candidate excerpts (windows of earlier sources) picked
 *     by this script's own scoring (identifiers, content words, character 4-grams), independent of the
 *     judge's selectChunks, plus same-entry tool results and two random distractors;
 *   - step: one tool call of an entry, with the earlier items of the entry, a few items of previous entries,
 *     the call's own result and the later steps (to judge its verdict).
 * Strata are tags computed from the text (heuristics, never labels). Planted cases are synthetic variants of
 * real ones (planted: true + transform), built from sessions' cases that are not themselves in the set.
 *
 * Prints counters only. Never prints session content.
 */
const fs = require('fs');
const L = require('./lib');

const opt = L.parseArgs(process.argv.slice(2), { seed: 1, sentences: 150, steps: 100, 'max-sessions': 2000, 'max-bytes': 20000000, out: '', src: '', 'no-raw': false, help: false });
if (opt.help) { console.log('Usage: node tools/eval/extract.js [--seed 1] [--sentences 150] [--steps 100] [--max-sessions 2000] [--max-bytes 20000000] [--out file] [--src dir] [--no-raw]'); process.exit(0); }

const WIN = 1000, STEP = 800;          // candidate windows: 1000 characters, 200 of overlap
const ITEM_MAX = 60000;                // one item's text in a step case
const CASE_MAX = 600000;               // one step case in all
const FLOW_CAP = 2500;                 // flow.js RESULT_MAX at the time of writing: head 75 %, tail 25 %
const SENT_STRATA = ['compaction', 'mid_result', 'translation', 'possible_contradiction', 'no_source', 'random'];
const STEP_STRATA = ['compaction', 'mid_result', 'sibling', 'context_dep', 'error', 'random'];

const count = {};
const inc = (k, n) => { count[k] = (count[k] || 0) + (n || 1); };

function clipItem(s) {
  s = String(s == null ? '' : s);
  if (s.length <= ITEM_MAX) return s;
  inc('items clipped to ' + ITEM_MAX + ' chars');
  const head = Math.round(ITEM_MAX * 0.75);
  return s.slice(0, head) + '\n[… ' + (s.length - ITEM_MAX) + ' characters not shown …]\n' + s.slice(s.length - (ITEM_MAX - head));
}
const str = (x) => (typeof x === 'string' ? x : x == null ? '' : JSON.stringify(x, null, 2));

// ---------- sentences ----------
function windowsOf(S, cache) {
  if (cache.has(S.idx)) return cache.get(S.idx);
  const out = [];
  const t = S.text;
  for (let o = 0; o < t.length; o += STEP) {
    let e = Math.min(t.length, o + WIN);
    if (e < t.length) { const nl = t.lastIndexOf('\n', e); if (nl > o + WIN / 2) e = nl; }
    const text = t.slice(o, e);
    out.push({ S, so: o, eo: e, text, words: L.contentWords(text), ids: L.idents(text), g: null });
    if (e >= t.length) break;
  }
  cache.set(S.idx, out);
  return out;
}
function scoreWin(w, f) {
  let base = 0;
  for (const x of f.ids) if (w.ids.has(x)) base += 3;
  for (const x of f.words) if (w.words.has(x)) base += 1;
  return base;
}
const gramRatio = (w, f) => { if (!w.g) w.g = L.grams(w.text); if (!f.g.size) return 0; let n = 0; for (const x of f.g) if (w.g.has(x)) n++; return n / f.g.size; };

function sentenceCases(sess, t, step, M, winCache, R) {
  const out = [];
  const text = step.text;
  let sents;
  try { sents = M.J.sentences(text); } catch { return out; }
  inc('sentences seen', sents.length);
  const covered = new Uint8Array(text.length);
  for (const sp of (step.attr && step.attr.spans) || []) if (sp.conf !== 'low') covered.fill(1, sp.s, sp.e);
  // eligible and pre-boundary sources for this step
  const elig = [], before = [];
  for (const S of sess.sources) {
    if (S.line == null || typeof S.text !== 'string' || S.text.length < 20) continue;
    if (S.cat === 'history' && S.turn === t.index) continue;
    if (S.uid === step.uid) continue;
    if (M.A.eligible(S, step)) elig.push(S);
    else if ((S.order != null ? S.order : S.line) < step.line) before.push(S);
  }
  if (!elig.length) return out;
  const eligWins = elig.flatMap((S) => windowsOf(S, winCache));
  const beforeWins = before.flatMap((S) => windowsOf(S, winCache));
  for (const x of sents) {
    const stext = text.slice(x.s, x.e);
    const words = stext.match(/[\p{L}\p{N}_]+/gu) || [];
    if (words.length < 6 || stext.length > 400) { inc('sentences skipped: too short or too long'); continue; }
    // what the judge would skip: an exact match leaves fewer than 2 content words uncovered
    let unc = 0;
    for (const m of stext.matchAll(/[\p{L}\p{N}_]+/gu)) {
      const w = L.normWord(m[0]);
      if (w.length < 3) continue;
      const a = x.s + m.index, b = a + m[0].length;
      for (let j = a; j < b; j++) if (!covered[j]) { unc++; break; }
    }
    if (unc < 2) { inc('sentences skipped: covered by exact match'); continue; }
    const f = { words: L.contentWords(stext), ids: L.idents(stext), g: L.grams(stext) };
    const scored = eligWins.map((w) => ({ w, base: scoreWin(w, f) })).sort((a, b) => b.base - a.base);
    const top = scored.slice(0, 60).map((s) => ({ ...s, score: s.base + 6 * gramRatio(s.w, f) })).sort((a, b) => b.score - a.score);
    const best = top[0];
    if (!best) continue;
    const picked = [], perSrc = new Map();
    const add = (w, extra) => {
      if (picked.some((p) => p.w === w)) return false;
      picked.push({ w, ...extra });
      perSrc.set(w.S.idx, (perSrc.get(w.S.idx) || 0) + 1);
      return true;
    };
    for (const s of top) { if (picked.length >= 7) break; if ((perSrc.get(s.w.S.idx) || 0) >= 2) continue; add(s.w, { score: s.score }); }
    // same-entry tool results: their best window
    let extraSame = 0;
    for (const S of elig) {
      if (extraSame >= 3) break;
      if (S.turn !== t.index || S.part !== 'result' || perSrc.has(S.idx)) continue;
      const ws = windowsOf(S, winCache).map((w) => ({ w, score: scoreWin(w, f) + 6 * gramRatio(w, f) })).sort((a, b) => b.score - a.score);
      if (ws[0] && add(ws[0].w, { score: ws[0].score })) extraSame++;
    }
    const compaction = (step.epoch || 0) > 0;
    if (compaction && beforeWins.length) {
      const bw = beforeWins.map((w) => ({ w, base: scoreWin(w, f) })).filter((s) => s.base > 0).sort((a, b) => b.base - a.base).slice(0, 2);
      for (const s of bw) add(s.w, { score: s.base, beforeCompaction: true });
    }
    for (let k = 0, tries = 0; k < 2 && tries < 20; tries++) { if (add(R.pick(eligWins), { score: 0, distractor: true })) k++; }
    picked.sort((a, b) => (a.w.S.order != null ? a.w.S.order : a.w.S.line) - (b.w.S.order != null ? b.w.S.order : b.w.S.line) || a.w.so - b.w.so);
    const cands = picked.slice(0, 13).map((p, i) => ({
      cid: 'c' + (i + 1), sk: p.w.S.key, label: p.w.S.label, sub: p.w.S.sub || '', cat: p.w.S.cat, turn: p.w.S.turn, part: p.w.S.part,
      so: p.w.so, eo: p.w.eo, text: p.w.text, beforeCompaction: !!p.beforeCompaction, sameTurn: p.w.S.turn === t.index, score: Math.round(p.score * 100) / 100, distractor: !!p.distractor,
    }));
    // strata (heuristic tags, not labels)
    const tags = [];
    if (compaction) tags.push('compaction');
    // one of the 3 best windows sits in the middle of a long tool result and shares an identifier with the sentence
    if (top.slice(0, 3).some(({ w }) => w.S.part === 'result' && w.S.text.length >= 8000 && [...f.ids].some((i) => w.ids.has(i)) && (w.so + w.eo) / 2 / w.S.text.length > 0.2 && (w.so + w.eo) / 2 / w.S.text.length < 0.8)) tags.push('mid_result');
    const ls = L.lang(stext), lb = L.lang(best.w.text);
    if (ls && lb && ls !== lb) tags.push('translation');
    const nums = L.numbers(stext);
    const allText = cands.map((c) => c.text).join('\n');
    const hasNum = (v, s) => new RegExp('(?<![\\w.])' + v.replace(/[.]/g, '\\.') + '(?![\\w])').test(s);
    const sharedWords = [...f.words].filter((w) => best.w.words.has(w)).length;
    if (nums.length && sharedWords >= 3 && !nums.some((n) => hasNum(n.v, allText)) && L.numbers(best.w.text).length) tags.push('possible_contradiction');
    if (best.base <= 1 && gramRatio(best.w, f) < 0.25) tags.push('no_source');
    tags.push('random');
    // a number of the sentence present in its best excerpt: can be swapped to plant a contradiction
    let swap = null;
    for (const n of nums) { const c = cands.find((x) => hasNum(n.v, x.text)); if (c) { swap = { ...n, cid: c.cid }; break; } }
    out.push({
      type: 'sentence', session: entryRef(sess.entry), turn: t.index, stepUid: step.uid,
      answer: text, sentence: { s: x.s, e: x.e, text: stext }, candidates: cands, strata: tags, primary: SENT_STRATA.find((s) => tags.includes(s)),
      lang: { sentence: ls, best: lb }, _swap: swap, _bestCid: cands.find((c) => c.sk === best.w.S.key && c.so === best.w.so)?.cid || null,
    });
  }
  return out;
}
const entryRef = (e) => ({ key: e.key, id: e.id, file: e.file, dir: e.dir, source: e.source || 'code', metaFile: e.metaFile || null, subDir: e.subDir || null, projectDir: e.projectDir || null });

/** A different number of the same shape, not present in the given text. */
function swapNumber(v, avoid) {
  const dec = /[.,]/.exec(v);
  for (let d = 1; d < 20; d++) {
    let w;
    if (dec) { const [a, b] = v.split(dec[0]); const last = (parseInt(b.slice(-1), 10) + d) % 10; w = a + dec[0] + b.slice(0, -1) + last; }
    else { const n = parseInt(v, 10); w = String(n + (n % 10 === 9 ? -d : d)); if (w.length !== v.length) w = String(n - d); }
    if (w !== v && !new RegExp('(?<![\\w.])' + w.replace(/[.]/g, '\\.') + '(?![\\w])').test(avoid)) return w;
  }
  return null;
}
function plantSentence(c) {
  const best = c._swap && c.candidates.find((x) => x.cid === c._swap.cid);
  if (!best) return null;
  // the new number must be absent from every candidate, not only the best one (else another excerpt could support it)
  const to = swapNumber(c._swap.v, c.candidates.map((x) => x.text).join('\n'));
  if (!to) return null;
  const at = c.sentence.s + c._swap.at;
  const answer = c.answer.slice(0, at) + to + c.answer.slice(at + c._swap.v.length);
  const e = c.sentence.e + (to.length - c._swap.v.length);
  return { ...c, planted: true, transform: { type: 'number_swap', from: c._swap.v, to, at, excerpt: best.cid }, answer, sentence: { s: c.sentence.s, e, text: answer.slice(c.sentence.s, e) }, strata: ['planted_contradiction'], primary: 'planted_contradiction' };
}

// ---------- steps ----------
function stepCases(sess, t, M, R) {
  const out = [];
  if (!t.prompt) return out;
  let items, prior;
  try { items = M.F.digestTurn(t); prior = M.F.priorItems(sess.turns, t); } catch { inc('entries skipped: digest failed'); return out; }
  const bySid = new Map();
  for (const tt of sess.turns) for (const s of tt.steps) if (s.sid != null) bySid.set(s.sid, s);
  const offered = new Set((prior || []).map((p) => String(p.uid)));
  const first = t.prompt;
  const T0 = { line: first.line, epoch: first.epoch };
  const itemText = (x) => {
    const s = bySid.get(x.sid);
    if (x.kind === 'tool' && s) return clipItem('arguments: ' + str(s.input) + '\nresult:\n' + (s.result == null ? '(no result recorded)' : str(s.result)));
    return clipItem(x.full != null ? x.full : x.body);
  };
  const epochs = new Set(t.steps.map((s) => s.epoch || 0));
  const crossing = epochs.size > 1 || (t.prompt.epoch || 0) > 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind !== 'tool' || !it.process) continue;
    const s = bySid.get(it.sid);
    if (!s) continue;
    inc('tool steps seen');
    let earlier = items.slice(0, i).filter((x) => !(x.kind === 'thinking' && !String(x.full || '').trim()));
    let trimmed = 0;
    if (earlier.length > 60) {
      // entries that cross a compaction boundary are kept with the entry and the 59 latest items (what precedes is mostly out of the context)
      if (!crossing) { inc('steps skipped: more than 60 earlier items'); continue; }
      trimmed = earlier.length - 60;
      earlier = earlier.filter((x) => x.kind === 'prompt').concat(earlier.filter((x) => x.kind !== 'prompt').slice(-59));
      inc('steps kept with earlier items trimmed (compaction)');
    }
    const args = str(s.input);
    const aIds = L.idents(args), aWords = L.contentWords(args);
    // previous entries: this script's own pick (identifiers, words), plus what priorItems offers that shares something
    const prevC = [];
    for (const tt of sess.turns) {
      if (tt.index >= t.index) continue;
      const push = (x, kind, head, text, avail) => {
        const ids = L.idents(text), words = L.contentWords(text);
        let sc = 0; for (const a of aIds) if (ids.has(a)) sc += 3; for (const w of aWords) if (words.has(w)) sc += 1;
        const life = { line: avail, epoch: x.epoch, liveTo: x.liveTo, permanent: x.permanent };
        prevC.push({ uid: String(x.uid), sid: x.sid, order: avail || 0, head, text, score: sc, offered: offered.has(String(x.uid)), beforeCompaction: !M.A.eligible(life, T0) });
      };
      if (tt.prompt) push(tt.prompt, 'prompt', 'USER ENTRY ' + tt.index, str(tt.prompt.text), tt.prompt.line);
      for (const x of tt.steps) {
        if (x.kind === 'text' && x.final) push(x, 'text', 'FINAL ANSWER TO ENTRY ' + tt.index, str(x.text), x.line);
        else if (x.kind === 'tool' && typeof x.result === 'string' && !x.isError && x.result.length > 40) push(x, 'tool', 'CALL ' + (x.cat === 'mcp' ? 'MCP ' + x.server + ' · ' + x.tool : x.name) + ' (entry ' + tt.index + ')', 'arguments: ' + str(x.input) + '\nresult:\n' + x.result, x.resultLine || x.line);
      }
    }
    const prevPick = prevC.filter((c) => c.score > 0).sort((a, b) => b.score - a.score).slice(0, 10);
    const cands = [];
    let n = 0;
    for (const c of prevPick.sort((a, b) => a.order - b.order)) cands.push({ cid: 'i' + (++n), uid: c.uid, head: c.head, text: clipItem(c.text), prior: true, offered: c.offered, beforeCompaction: c.beforeCompaction });
    for (const x of earlier) cands.push({ cid: 'i' + (++n), uid: String(x.uid != null ? x.uid : x.id), head: x.head, text: itemText(x), prior: false, sameMsg: !!(x.kind === 'tool' && x.msg && x.msg === it.msg), kind: x.kind });
    const later = items.slice(i + 1, i + 31).map((x) => {
      const ls = bySid.get(x.sid);
      const tx = x.kind === 'tool' && ls ? 'arguments: ' + str(ls.input).slice(0, 1500) + '\nresult:\n' + str(ls.result).slice(0, 3000) : str(x.full != null ? x.full : x.body).slice(0, 3000);
      return { head: x.head, text: tx };
    });
    const target = { head: it.head, args: clipItem(args), result: s.result == null ? null : clipItem(str(s.result)), isError: !!s.isError };
    const size = cands.reduce((a, c) => a + c.text.length, 0) + target.args.length + (target.result || '').length;
    if (size > CASE_MAX) { inc('steps skipped: case larger than ' + CASE_MAX + ' chars'); continue; }
    // strata (heuristic tags, not labels)
    const tags = [];
    const lowIds = [...aIds].filter((x) => x.length >= 5);
    const midIn = (full) => {
      if (!full || full.length <= FLOW_CAP) return false;
      const low = full.toLowerCase();
      for (const id of lowIds) { const p = low.indexOf(id); if (p > FLOW_CAP * 0.75 && p < full.length - FLOW_CAP * 0.25) return true; }
      return false;
    };
    const earlierTools = earlier.filter((x) => x.kind === 'tool').map((x) => bySid.get(x.sid)).filter(Boolean);
    if (earlierTools.some((e) => typeof e.result === 'string' && midIn(e.result)) || prevPick.some((c) => midIn(c.text))) tags.push('mid_result');
    if (epochs.size > 1 || ((s.epoch || 0) > 0 && prevC.some((c) => c.beforeCompaction))) tags.push('compaction');
    if (cands.some((c) => c.sameMsg)) tags.push('sibling');
    if (earlier.some((x) => x.kind === 'context' && (() => { const tx = String(x.full || ''); const ids = L.idents(tx); const ws = L.contentWords(tx); let w = 0; for (const a of aWords) if (ws.has(a)) w++; return [...aIds].some((a) => ids.has(a)) || w >= 4; })())) tags.push('context_dep');
    if (s.isError) tags.push('error');
    tags.push('random');
    // plantable: an identifier of the arguments, as a whole token, on exactly one line in the first 30 % of a long
    // earlier result of the entry, and nowhere else the call could have taken it from: not in the user entry, not in
    // any other earlier item of the entry (untrimmed), not in any previous-entry item. The dependency stays a
    // heuristic (the model may have known the identifier otherwise), never a label.
    let plant = null;
    const elsewhere = (srcSid) => {
      const ids = new Set();
      const addText = (tx) => { for (const x of L.idents(tx)) ids.add(x); };
      addText(str(t.prompt.text));
      for (const x of items.slice(0, i)) {
        if (x.sid != null && x.sid === srcSid) continue;
        const es = bySid.get(x.sid);
        addText(x.kind === 'tool' && es ? str(es.input) + '\n' + str(es.result) : str(x.full != null ? x.full : x.body));
      }
      for (const c of prevC) addText(c.text);
      return ids;
    };
    for (const e of earlierTools) {
      if (plant || typeof e.result !== 'string' || e.result.length < 6000) continue;
      const lines = e.result.split('\n');
      if (lines.length < 30) continue;
      let other = null;
      for (const id of lowIds) {
        const hits = lines.map((l, k) => (L.idents(l).has(id) ? k : -1)).filter((k) => k >= 0);
        if (hits.length !== 1 || hits[0] >= lines.length * 0.3) continue;
        if (!other) other = elsewhere(e.sid);
        if (other.has(id)) { inc('plants refused: identifier also elsewhere'); continue; }
        plant = { sourceUid: e.uid, fromLine: hits[0], toLine: Math.floor(lines.length / 2), origHash: L.sha(e.result) };
        break;
      }
    }
    out.push({ type: 'step', session: entryRef(sess.entry), turn: t.index, targetUid: s.uid, target, candidates: cands, later, laterMore: Math.max(0, items.length - i - 31), strata: tags, primary: STEP_STRATA.find((x) => tags.includes(x)), trimmedEarlier: trimmed, _plant: plant });
  }
  return out;
}
function plantStep(c, sess) {
  if (!c._plant) return null;
  const src = L.findStep(sess.turns, c._plant.sourceUid);
  if (!src || typeof src.step.result !== 'string') return null;
  const mutated = L.moveLine(src.step.result, c._plant.fromLine, c._plant.toLine);
  const cands = c.candidates.map((x) => (x.uid === String(c._plant.sourceUid) ? { ...x, text: clipItem('arguments: ' + str(src.step.input) + '\nresult:\n' + mutated) } : x));
  return { ...c, planted: true, transform: { type: 'move_line_to_middle', ...c._plant }, candidates: cands, strata: ['planted_mid_result'], primary: 'planted_mid_result' };
}

// ---------- main ----------
async function main() {
  const M = L.srcModules({ src: opt.src || undefined });
  const R = L.rng(opt.seed);
  const out = opt.out || L.paths().cases;
  const all = await L.sessionIndex();
  inc('sessions found', all.length);
  // compacted sessions are rare and needed for the compaction stratum: always read, first, even above --max-bytes
  const compacted = new Set();
  for (const e of all) {
    if (e.size > 150e6) continue;
    try { if ((await fs.promises.readFile(e.file, 'utf8')).includes('"compact_boundary"')) compacted.add(e.key); } catch { /* unreadable */ }
  }
  inc('sessions with a compaction', compacted.size);
  const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const order = all.filter((e) => compacted.has(e.key)).sort(byKey).concat(R.shuffle(all.filter((e) => !compacted.has(e.key) && e.size <= opt['max-bytes']).sort(byKey)));
  inc('sessions above --max-bytes, not read', all.filter((e) => !compacted.has(e.key) && e.size > opt['max-bytes']).length);
  const nPlantS = Math.round(opt.sentences * 0.13), nPlantT = Math.round(opt.steps * 0.1);
  const realS = opt.sentences - nPlantS, realT = opt.steps - nPlantT;
  const quotaS = { compaction: 0.1, mid_result: 0.13, translation: 0.2, possible_contradiction: 0.1, no_source: 0.13 };
  const quotaT = { mid_result: 0.22, compaction: 0.11, sibling: 0.11, context_dep: 0.11, error: 0.11 };
  const poolS = [], poolT = [], plantPoolT = [];
  const enough = () => SENT_STRATA.every((s) => poolS.filter((c) => c.primary === s).length >= Math.ceil((quotaS[s] || 0.3) * realS * 4)) && STEP_STRATA.every((s) => poolT.filter((c) => c.primary === s).length >= Math.ceil((quotaT[s] || 0.3) * realT * 4));
  let scanned = 0;
  for (const entry of order) {
    if (scanned >= opt['max-sessions'] || enough()) break;
    scanned++;
    let sess;
    try { sess = await L.readSession(entry, { noRaw: opt['no-raw'] }); } catch { inc('sessions unreadable'); continue; }
    if (entry.source === 'desktop') inc('desktop sessions read');
    const winCache = new Map();
    // up to 3 answers and 3 entries per session, at random: diversity over volume
    const finals = [];
    for (const t of sess.turns) if (t.prompt) for (const s of t.steps) if (s.kind === 'text' && s.final && typeof s.text === 'string' && s.text.length > 80) finals.push({ t, s });
    inc('final answers seen', finals.length);
    const sessS = [];
    const isC = compacted.has(entry.key);
    const after = (x) => (x.epoch || 0) > 0;
    const pickedFinals = isC ? R.shuffle(finals.filter((x) => after(x.s))).slice(0, 15).concat(R.shuffle(finals.filter((x) => !after(x.s))).slice(0, 3)) : R.shuffle(finals).slice(0, 5);
    for (const { t, s } of pickedFinals) sessS.push(...sentenceCases(sess, t, s, M, winCache, R));
    poolS.push(...R.shuffle(sessS).slice(0, isC ? 80 : 12));
    const sessT = [];
    const withTools = sess.turns.filter((x) => x.prompt && x.steps.some((y) => y.kind === 'tool'));
    const crosses = (x) => new Set(x.steps.map((y) => y.epoch || 0)).size > 1 || (x.prompt.epoch || 0) > 0;
    const pickedTurns = isC ? R.shuffle(withTools.filter(crosses)).slice(0, 10).concat(R.shuffle(withTools.filter((x) => !crosses(x))).slice(0, 3)) : R.shuffle(withTools).slice(0, 3);
    for (const t of pickedTurns) {
      const cs = stepCases(sess, t, M, R);
      sessT.push(...R.shuffle(cs).slice(0, isC ? 20 : 3));
      for (const c of cs) if (c._plant) { const p = plantStep(c, sess); if (p) plantPoolT.push({ p, orig: c }); }
    }
    poolT.push(...R.shuffle(sessT).slice(0, isC ? 40 : 6));
  }
  inc('sessions read', scanned);

  // stratified draw: quota per primary stratum, the rest from what is left
  const draw = (pool, strata, quota, total) => {
    const left = R.shuffle(pool);
    const chosen = [];
    const perSession = new Map();
    const take = (c) => { chosen.push(c); left.splice(left.indexOf(c), 1); perSession.set(c.session.key, (perSession.get(c.session.key) || 0) + 1); };
    for (const s of strata) {
      if (s === 'random') continue;
      const want = Math.round((quota[s] || 0) * total);
      // at most 4 cases per session, except for compaction (one compacted session may be all there is)
      for (const c of left.filter((x) => x.primary === s)) { if (chosen.filter((x) => x.primary === s).length >= want) break; if (s !== 'compaction' && (perSession.get(c.session.key) || 0) >= 4) continue; take(c); }
    }
    for (const c of left.slice()) { if (chosen.length >= total) break; if ((perSession.get(c.session.key) || 0) >= 4) continue; take(c); }
    for (const c of left.slice()) { if (chosen.length >= total) break; take(c); }
    return { chosen, left };
  };
  const dS = draw(poolS, SENT_STRATA, quotaS, realS);
  const dT = draw(poolT, STEP_STRATA, quotaT, realT);
  // planted: from cases not in the set, and not from an answer or an entry already in the set (the original would be shown next to its variant)
  const usedAnswers = new Set(dS.chosen.map((c) => c.session.key + '|' + c.stepUid));
  const plantedS = [];
  for (const c of dS.left) {
    if (plantedS.length >= nPlantS) break;
    const k = c.session.key + '|' + c.stepUid;
    if (usedAnswers.has(k)) continue;
    const p = plantSentence(c);
    if (p) { plantedS.push(p); usedAnswers.add(k); }
  }
  const usedTurns = new Set(dT.chosen.map((c) => c.session.key + '|' + c.turn));
  const plantedT = [];
  for (const { p } of R.shuffle(plantPoolT)) {
    if (plantedT.length >= nPlantT) break;
    const k = p.session.key + '|' + p.turn;
    if (usedTurns.has(k)) continue;
    plantedT.push(p); usedTurns.add(k);
  }
  const finalize = (c) => {
    const { _swap, _bestCid, _plant, ...rest } = c;
    const id = 'k' + L.sha([c.type, c.session.key, c.stepUid || c.targetUid, c.sentence ? c.sentence.s : '', c.planted ? JSON.stringify(c.transform) : ''].join('|')).slice(0, 12);
    return { id, planted: !!c.planted, transform: c.transform || null, ...rest, bestCid: _bestCid || null, seed: opt.seed, extractedAt: new Date().toISOString() };
  };
  // too few plantable cases: the set is completed with real ones (never from an answer or entry that was planted)
  const plantedAnswers = new Set(plantedS.map((c) => c.session.key + '|' + c.stepUid));
  for (const c of dS.left) { if (dS.chosen.length + plantedS.length >= opt.sentences) break; if (!plantedAnswers.has(c.session.key + '|' + c.stepUid)) { dS.chosen.push(c); inc('real sentences added for missing planted ones'); } }
  const plantedTurns = new Set(plantedT.map((c) => c.session.key + '|' + c.turn));
  for (const c of dT.left) { if (dT.chosen.length + plantedT.length >= opt.steps) break; if (!plantedTurns.has(c.session.key + '|' + c.turn)) { dT.chosen.push(c); inc('real steps added for missing planted ones'); } }
  const sentences = R.shuffle(dS.chosen.concat(plantedS)).map(finalize);
  const steps = R.shuffle(dT.chosen.concat(plantedT)).map(finalize);
  L.writeJsonl(out, sentences.concat(steps));

  // counters only
  const tally = (list, field) => { const m = {}; for (const c of list) for (const s of [].concat(c[field])) m[s] = (m[s] || 0) + 1; return m; };
  const show = (title, o) => { console.log(title); for (const [k, v] of Object.entries(o).sort()) console.log('  ' + k.padEnd(34) + String(v).padStart(6)); };
  show('Scan', count);
  show('Sentence pool, by primary stratum', tally(poolS, 'primary'));
  show('Step pool, by primary stratum', tally(poolT, 'primary'));
  show('Sentence cases, by primary stratum', tally(sentences, 'primary'));
  show('Sentence cases, by tag (a case can carry several)', tally(sentences, 'strata'));
  show('Step cases, by primary stratum', tally(steps, 'primary'));
  show('Step cases, by tag (a case can carry several)', tally(steps, 'strata'));
  show('Totals', { 'sentence cases': sentences.length, 'step cases': steps.length, 'planted sentence cases': plantedS.length, 'planted step cases': plantedT.length, 'sessions in the set': new Set(sentences.concat(steps).map((c) => c.session.key)).size });
  if (M.workarounds.server.length || M.workarounds.judge.length) console.log('Missing in src (fallbacks used): ' + M.workarounds.server.concat(M.workarounds.judge).join(', '));
  console.log('Written: ' + out);
}

// error text may quote session content (JSON parse errors do): only its type and where it was thrown
main().catch((e) => { console.error('extract failed: ' + ((e && e.name) || 'Error') + ' at ' + String((e && e.stack) || '').split('\n').slice(1, 3).map((l) => l.trim()).join(' / ')); process.exit(1); });
