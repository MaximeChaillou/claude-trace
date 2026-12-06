#!/usr/bin/env node
'use strict';
/*
 * Blind labelling screen for the evaluation cases. Local only (127.0.0.1).
 *
 *   node tools/eval/label.js [--port 4848] [--cases <file>] [--labels <file>]
 *
 * The page never receives model output, attribution highlights, strata or the planted flag: each case is
 * reduced to a whitelist of fields before it is sent (blind()). Labels are appended to labels.jsonl
 * ({ id, at, labeller: "human", type, label } or { id, at, labeller: "human", skipped: true }); the latest
 * row of a case wins. Prints the address only.
 */
const http = require('http');
const L = require('./lib');

const opt = L.parseArgs(process.argv.slice(2), { port: 4848, cases: '', labels: '', help: false });
if (opt.help) { console.log('Usage: node tools/eval/label.js [--port 4848] [--cases file] [--labels file]'); process.exit(0); }
const P = L.paths();
const CASES = opt.cases || P.cases;
const LABELS = opt.labels || P.labels;

const ORIGINS = ['context', 'model', 'unknown'];
const RELATIONS = ['verbatim', 'paraphrase', 'translation', 'summary', 'inference'];
const ENTAILMENTS = ['supports', 'partially', 'contradicts', 'unrelated'];
const VERDICTS = ['served', 'dead_end', 'no_later_use', 'redundant', 'action', 'not_assessable'];

const cases = L.readJsonl(CASES);
const byId = new Map(cases.map((c) => [c.id, c]));
const labels = L.latestLabels(L.readJsonl(LABELS).filter((r) => r.labeller === 'human'));

/** What the page may see: whitelisted fields only (no strata, planted flag, scores, source keys, model output). */
function blind(c) {
  if (c.type === 'sentence') {
    return { id: c.id, type: 'sentence', answer: c.answer, sentence: { s: c.sentence.s, e: c.sentence.e }, candidates: c.candidates.map((x) => ({ cid: x.cid, label: x.label, sub: x.sub || '', turn: x.turn, text: x.text, beforeCompaction: !!x.beforeCompaction })) };
  }
  return { id: c.id, type: 'step', target: { head: c.target.head, args: c.target.args, result: c.target.result, isError: !!c.target.isError }, candidates: c.candidates.map((x) => ({ cid: x.cid, head: x.head, text: x.text, prior: !!x.prior, beforeCompaction: !!x.beforeCompaction })), later: (c.later || []).map((x) => ({ head: x.head, text: x.text })), laterMore: c.laterMore || 0 };
}

/** Checks a label against its case; returns the stored form or an error string. */
function check(c, l) {
  if (!l || typeof l !== 'object') return 'label missing';
  const cids = new Map(c.candidates.map((x) => [x.cid, x]));
  if (c.type === 'sentence') {
    if (!ORIGINS.includes(l.origin)) return 'origin';
    const support = Array.isArray(l.support) ? l.support.filter((x) => cids.has(x)) : [];
    if (new Set(support).size !== support.length) return 'support';
    const notShown = !!l.notShown;
    if (l.origin === 'context') {
      if (!support.length && !notShown) return 'support';
      if (!RELATIONS.includes(l.relation)) return 'relation';
      if (support.length && !ENTAILMENTS.includes(l.entailment)) return 'entailment';
    }
    const ctx = l.origin === 'context';
    return { origin: l.origin, support: ctx ? support.map((x) => ({ cid: x, sk: cids.get(x).sk, so: cids.get(x).so, eo: cids.get(x).eo })) : [], notShown: ctx ? notShown : false, relation: ctx ? l.relation : null, entailment: ctx && support.length ? l.entailment : null };
  }
  const deps = Array.isArray(l.deps) ? l.deps.filter((x) => cids.has(x)) : [];
  if (!deps.length && !l.none) return 'deps';
  if (!VERDICTS.includes(l.verdict)) return 'verdict';
  return { deps: deps.map((x) => ({ cid: x, uid: cids.get(x).uid })), none: !deps.length, verdict: l.verdict };
}
/** The stored label in the page's form (cids only). */
function forPage(row) {
  if (!row) return null;
  if (row.skipped) return { skipped: true };
  const l = row.label || {};
  return { ...l, support: (l.support || []).map((x) => x.cid), deps: (l.deps || []).map((x) => x.cid) };
}

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (d) => { n += d.length; if (n > 1e6) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // DNS rebinding: a page on another name resolved to 127.0.0.1 sends its own Host; refused before anything is served
    const port = server.address().port;
    const host = req.headers.host;
    if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) return send(res, 403, { error: 'host' });
    const url = new URL(req.url, 'http://127.0.0.1');
    // local page only: a write from another origin (a web page in the same browser) is refused
    const origin = req.headers.origin;
    if (req.method === 'POST' && origin && origin !== 'http://' + req.headers.host) return send(res, 403, { error: 'origin' });
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, PAGE, 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/api/meta') {
      const state = cases.map((c) => { const r = labels.get(c.id); return r ? (r.skipped ? 's' : 'l') : ''; });
      return send(res, 200, { total: cases.length, state });
    }
    if (req.method === 'GET' && url.pathname === '/api/case') {
      const i = parseInt(url.searchParams.get('i'), 10);
      const c = cases[i];
      if (!c) return send(res, 404, { error: 'not found' });
      return send(res, 200, { index: i, case: blind(c), label: forPage(labels.get(c.id)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/label') {
      let b;
      try { b = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'json' }); }
      const c = b && byId.get(b.id);
      if (!c) return send(res, 404, { error: 'case' });
      const row = { id: c.id, at: new Date().toISOString(), labeller: 'human', type: c.type };
      if (b.skip) row.skipped = true;
      else {
        const l = check(c, b.label);
        if (typeof l === 'string') return send(res, 422, { error: l });
        row.label = l;
      }
      L.appendJsonl(LABELS, row);
      labels.set(c.id, row);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 500, { error: 'server' }); }
});
server.listen(opt.port, '127.0.0.1', () => {
  console.log('Labelling: http://127.0.0.1:' + server.address().port + '/  (' + cases.length + ' cases, ' + labels.size + ' labelled or skipped)');
});

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Eval labelling</title>
<style>
:root { --fg:#1d1d1f; --mute:#6e6e73; --line:#d2d2d7; --bg:#fff; --soft:#f5f5f7; --on:#0a66c2; --bad:#c62828; }
* { box-sizing:border-box; }
body { margin:0; font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; color:var(--fg); background:var(--bg); }
header { position:sticky; top:0; z-index:2; display:flex; gap:12px; align-items:center; padding:8px 16px; background:var(--soft); border-bottom:1px solid var(--line); }
header .grow { flex:1; }
main { max-width:1100px; margin:0 auto; padding:12px 16px 80px; }
h3 { margin:16px 0 6px; font-size:12px; text-transform:uppercase; letter-spacing:.04em; color:var(--mute); }
pre { white-space:pre-wrap; word-break:break-word; margin:0; font:12px/1.45 ui-monospace,Menlo,monospace; }
.box { border:1px solid var(--line); border-radius:6px; padding:8px 10px; background:var(--bg); }
.answer { max-height:28vh; overflow:auto; }
.answer mark { background:#ffe58f; padding:1px 0; }
.sentence { font-size:16px; padding:10px 12px; background:var(--soft); border-radius:6px; }
.row { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin:4px 0; }
.row .name { width:96px; color:var(--mute); font-size:12px; }
button { font:inherit; border:1px solid var(--line); background:var(--bg); border-radius:5px; padding:3px 9px; cursor:pointer; }
button.on { background:var(--on); border-color:var(--on); color:#fff; }
button.need { border-color:var(--bad); }
kbd { font:11px ui-monospace,Menlo,monospace; color:var(--mute); margin-right:4px; }
button.on kbd { color:#dbe9f7; }
.cand { margin:8px 0; }
.cand .head { display:flex; gap:8px; align-items:center; font-size:12px; color:var(--mute); margin-bottom:3px; }
.cand .head b { color:var(--fg); font-weight:600; }
.cand pre { max-height:38vh; overflow:auto; }
.cand.sel .box { border-color:var(--on); box-shadow:0 0 0 1px var(--on); }
.rank { display:inline-block; min-width:18px; text-align:center; background:var(--on); color:#fff; border-radius:9px; font-size:11px; }
.tag { font-size:11px; border:1px solid var(--line); border-radius:4px; padding:0 4px; }
details > summary { cursor:pointer; color:var(--mute); font-size:12px; }
.dots { display:flex; flex-wrap:wrap; gap:2px; max-width:420px; }
.dots i { width:6px; height:6px; border-radius:1px; background:var(--line); cursor:pointer; }
.dots i.l { background:#6e6e73; } .dots i.s { background:#d2d2d7; outline:1px solid #6e6e73; } .dots i.cur { background:var(--on); }
.err { color:var(--bad); }
</style></head><body>
<header>
  <button id="prev"><kbd>←</kbd>prev</button>
  <button id="next"><kbd>→</kbd>next</button>
  <button id="resume"><kbd>]</kbd>next unlabelled</button>
  <span id="pos"></span>
  <span class="grow"><span class="dots" id="dots"></span></span>
  <button id="skip"><kbd>k</kbd>skip</button>
  <button id="save"><kbd>↵</kbd>save</button>
</header>
<main id="main"></main>
<script>
const KEYS = ['1','2','3','4','5','6','7','8','9','0','-','='];
const S = { meta: null, i: 0, c: null, l: null };
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' })[c]);
async function api(p, body) {
  const r = await fetch(p, body ? { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify(body) } : {});
  return { ok: r.ok, data: await r.json() };
}
async function meta() { S.meta = (await api('/api/meta')).data; }
function firstOpen(from) {
  const st = S.meta.state;
  for (let k = 0; k < st.length; k++) { const j = (from + k) % st.length; if (!st[j]) return j; }
  return -1;
}
async function go(i) {
  if (i < 0 || i >= S.meta.total) return;
  const r = await api('/api/case?i=' + i);
  if (!r.ok) return;
  S.i = i; S.c = r.data.case;
  const prev = r.data.label && !r.data.label.skipped ? r.data.label : null;
  S.l = S.c.type === 'sentence'
    ? { origin: prev ? prev.origin : null, support: prev ? prev.support : [], notShown: prev ? !!prev.notShown : false, relation: prev ? prev.relation : null, entailment: prev ? prev.entailment : null }
    : { deps: prev ? prev.deps : [], none: prev ? !!prev.none : false, verdict: prev ? prev.verdict : null };
  S.need = null;
  render();
  window.scrollTo(0, 0);
  const m = document.querySelector('.answer mark'); if (m) m.scrollIntoView({ block:'center' });
}
function dots() {
  return S.meta.state.map((s, k) => '<i class="' + (k === S.i ? 'cur' : s) + '" data-go="' + k + '"></i>').join('');
}
function btns(field, values, keys, cur) {
  return values.map((v, k) => '<button data-f="' + field + '" data-v="' + v + '" class="' + (cur === v ? 'on' : '') + (S.need === field ? ' need' : '') + '"><kbd>' + keys[k] + '</kbd>' + v.replace(/_/g, ' ') + '</button>').join('');
}
function render() {
  const c = S.c, l = S.l;
  $('#pos').textContent = (S.i + 1) + ' / ' + S.meta.total + ' · ' + S.meta.state.filter(Boolean).length + ' done';
  $('#dots').innerHTML = dots();
  let h = '';
  if (c.type === 'sentence') {
    const a = c.answer;
    h += '<h3>Answer</h3><div class="box answer"><pre>' + esc(a.slice(0, c.sentence.s)) + '<mark>' + esc(a.slice(c.sentence.s, c.sentence.e)) + '</mark>' + esc(a.slice(c.sentence.e)) + '</pre></div>';
    h += '<h3>Sentence</h3><div class="sentence">' + esc(a.slice(c.sentence.s, c.sentence.e)) + '</div>';
    h += '<div class="row"><span class="name">origin</span>' + btns('origin', ['context','model','unknown'], ['c','m','u'], l.origin) + '</div>';
    h += '<div class="row"><span class="name">relation</span>' + btns('relation', ['verbatim','paraphrase','translation','summary','inference'], ['q','w','e','r','t'], l.relation) + '</div>';
    h += '<div class="row"><span class="name">entailment</span>' + btns('entailment', ['supports','partially','contradicts','unrelated'], ['a','s','d','f'], l.entailment) + '</div>';
    h += '<div class="row"><span class="name">support</span><button data-ns="1" class="' + (l.notShown ? 'on' : '') + (S.need === 'support' ? ' need' : '') + '"><kbd>n</kbd>not shown</button></div>';
    h += '<h3>Excerpts</h3>';
    c.candidates.forEach((x, k) => {
      const r = l.support.indexOf(x.cid);
      h += '<div class="cand' + (r >= 0 ? ' sel' : '') + '"><div class="head"><button data-sup="' + x.cid + '" class="' + (r >= 0 ? 'on' : '') + '"><kbd>' + (KEYS[k] || '') + '</kbd>support</button>' + (r >= 0 ? '<span class="rank">' + (r + 1) + '</span>' : '') +
        '<b>' + esc(x.label) + '</b><span>entry ' + esc(x.turn) + '</span>' + (x.beforeCompaction ? '<span class="tag">before compaction</span>' : '') + (x.sub ? '<span>' + esc(x.sub) + '</span>' : '') + '</div><div class="box"><pre>' + esc(x.text) + '</pre></div></div>';
    });
  } else {
    const t = c.target;
    h += '<h3>Step</h3><div class="box"><b>' + esc(t.head) + '</b>' + (t.isError ? ' <span class="tag">error</span>' : '') + '<h3>arguments</h3><pre>' + esc(t.args) + '</pre><h3>result</h3><pre style="max-height:30vh;overflow:auto">' + esc(t.result == null ? '(none)' : t.result) + '</pre></div>';
    h += '<div class="row"><span class="name">verdict</span>' + btns('verdict', ['served','dead_end','no_later_use','redundant','action','not_assessable'], ['q','w','e','r','t','y'], l.verdict) + '</div>';
    h += '<div class="row"><span class="name">depends on</span><button data-none="1" class="' + (l.none ? 'on' : '') + (S.need === 'deps' ? ' need' : '') + '"><kbd>x</kbd>none</button></div>';
    h += '<h3>Earlier items</h3>';
    c.candidates.forEach((x, k) => {
      const on = l.deps.includes(x.cid);
      h += '<div class="cand' + (on ? ' sel' : '') + '"><div class="head"><button data-dep="' + x.cid + '" class="' + (on ? 'on' : '') + '"><kbd>' + (KEYS[k] || '') + '</kbd>depends</button><b>' + esc(x.head) + '</b>' + (x.prior ? '<span class="tag">previous entry</span>' : '') + (x.beforeCompaction ? '<span class="tag">before compaction</span>' : '') +
        '</div><details' + (x.text.length < 1500 ? ' open' : '') + '><summary>' + x.text.length + ' chars</summary><div class="box"><pre>' + esc(x.text) + '</pre></div></details></div>';
    });
    h += '<h3>Later steps</h3>';
    for (const x of c.later) h += '<details class="cand"><summary><b>' + esc(x.head) + '</b></summary><div class="box"><pre>' + esc(x.text) + '</pre></div></details>';
    if (c.laterMore) h += '<div class="head">+' + c.laterMore + '</div>';
  }
  $('#main').innerHTML = h;
}
function set(f, v) {
  const l = S.l;
  if (f === 'sup') { const k = l.support.indexOf(v); if (k >= 0) l.support.splice(k, 1); else l.support.push(v); if (l.support.length) l.notShown = false; if (!l.origin && l.support.length) l.origin = 'context'; }
  else if (f === 'dep') { const k = l.deps.indexOf(v); if (k >= 0) l.deps.splice(k, 1); else l.deps.push(v); if (l.deps.length) l.none = false; }
  else if (f === 'ns') { l.notShown = !l.notShown; }
  else if (f === 'none') { l.none = !l.none; if (l.none) l.deps = []; }
  else l[f] = l[f] === v ? null : v;
  S.need = null;
  render();
}
async function save() {
  const r = await api('/api/label', { id: S.c.id, label: S.l });
  if (!r.ok) { S.need = r.data.error; render(); return; }
  S.meta.state[S.i] = 'l';
  next();
}
async function skip() { const r = await api('/api/label', { id: S.c.id, skip: true }); if (r.ok) { S.meta.state[S.i] = 's'; next(); } }
function next() { const j = firstOpen(S.i + 1); go(j >= 0 && j > S.i ? j : Math.min(S.i + 1, S.meta.total - 1)); }
document.addEventListener('click', (e) => {
  const b = e.target.closest('button, i[data-go]');
  if (!b) return;
  if (b.dataset.go) return go(+b.dataset.go);
  if (b.id === 'prev') return go(S.i - 1);
  if (b.id === 'next') return go(S.i + 1);
  if (b.id === 'resume') { const j = firstOpen(S.i + 1); if (j >= 0) go(j); return; }
  if (b.id === 'save') return save();
  if (b.id === 'skip') return skip();
  if (b.dataset.f) return set(b.dataset.f, b.dataset.v);
  if (b.dataset.sup) return set('sup', b.dataset.sup);
  if (b.dataset.dep) return set('dep', b.dataset.dep);
  if (b.dataset.ns) return set('ns');
  if (b.dataset.none) return set('none');
});
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || !S.c) return;
  const k = e.key;
  const map = S.c.type === 'sentence'
    ? { c:['origin','context'], m:['origin','model'], u:['origin','unknown'], q:['relation','verbatim'], w:['relation','paraphrase'], e:['relation','translation'], r:['relation','summary'], t:['relation','inference'], a:['entailment','supports'], s:['entailment','partially'], d:['entailment','contradicts'], f:['entailment','unrelated'] }
    : { q:['verdict','served'], w:['verdict','dead_end'], e:['verdict','no_later_use'], r:['verdict','redundant'], t:['verdict','action'], y:['verdict','not_assessable'] };
  let done = true;
  if (map[k]) set(map[k][0], map[k][1]);
  else if (KEYS.includes(k)) { const x = S.c.candidates[KEYS.indexOf(k)]; if (x) set(S.c.type === 'sentence' ? 'sup' : 'dep', x.cid); }
  else if (k === 'n' && S.c.type === 'sentence') set('ns');
  else if (k === 'x' && S.c.type === 'step') set('none');
  else if (k === 'Enter') save();
  else if (k === 'k') skip();
  else if (k === 'ArrowRight') go(S.i + 1);
  else if (k === 'ArrowLeft') go(S.i - 1);
  else if (k === ']') { const j = firstOpen(S.i + 1); if (j >= 0) go(j); }
  else done = false;
  if (done) e.preventDefault();
});
(async () => { await meta(); if (!S.meta.total) { $('#main').textContent = 'No cases.'; return; } const j = firstOpen(0); go(j >= 0 ? j : 0); })();
</script></body></html>`;
