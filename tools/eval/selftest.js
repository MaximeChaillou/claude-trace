#!/usr/bin/env node
'use strict';
/*
 * Self-test of the evaluation tools, without the user's data and without calling claude.
 *
 *   node tools/eval/selftest.js [--keep]
 *
 * Builds synthetic sessions in a temporary HOME (as tests/harness.js does), then:
 *   extract.js (twice, same seed: identical cases), label.js (page, blind case payload, label POST,
 *   refused POSTs), run-models.js (refusal without --yes-call-claude, then 2 runs on tests/stub-claude.js),
 *   metrics.js on no labels and on SYNTHETIC labels written in the temporary folder only.
 * Nothing is read from or written to the real ~/.claude or ~/.claude-trace.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');

const HERE = __dirname;
const REPO = path.join(HERE, '..', '..');
const keep = process.argv.includes('--keep');
const show = process.argv.includes('--show'); // print what the tools printed (synthetic data only)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-trace-eval-selftest-'));
const EVAL = path.join(TMP, '.claude-trace', 'eval');
const STUB_DIR = path.join(TMP, 'stub');
fs.mkdirSync(STUB_DIR, { recursive: true });
const MARK = 'QZXV'; // in every synthetic text: must never appear in what the tools print
const env = { ...process.env, HOME: TMP, USERPROFILE: TMP, CLAUDE_CONFIG_DIR: path.join(TMP, '.claude'), CLAUDE_TRACE_RAW_COMPACT_DIR: path.join(TMP, '.claude-trace', 'raw-compact'), CLAUDE_TRACE_JUDGE_CMD: path.join(REPO, 'tests', 'stub-claude.js'), STUB_DIR, CLAUDE_TRACE_EVAL_DIR: EVAL };
delete env.OTEL_LOG_RAW_API_BODIES;
delete env.CLAUDE_TRACE_SRC;

const realEval = path.join(os.homedir(), '.claude-trace', 'eval');
const snapshot = (d) => { try { return fs.readdirSync(d).map((f) => f + ':' + fs.statSync(path.join(d, f)).mtimeMs).sort().join('|'); } catch { return '(none)'; } };
const realBefore = snapshot(realEval);

// ---------- synthetic sessions ----------
function rowsBuilder(sessionId) {
  const out = [];
  let n = 0, msg = 0;
  const push = (r) => { r.uuid = r.uuid || sessionId + '-u' + (++n); r.sessionId = sessionId; r.timestamp = new Date(Date.UTC(2026, 11, 1, 10, 0, out.length)).toISOString(); out.push(r); return r; };
  const am = (content) => ({ id: sessionId + '-m' + (++msg), role: 'assistant', model: 'claude-test', content, usage: { input_tokens: 10, output_tokens: 5 } });
  return {
    out,
    user: (text, extra) => push(Object.assign({ type: 'user', message: { role: 'user', content: text } }, extra || {})),
    text: (t) => push({ type: 'assistant', message: am([{ type: 'text', text: t }]) }),
    tools: (calls) => push({ type: 'assistant', message: am(calls.map(([id, name, input]) => ({ type: 'tool_use', id, name, input }))) }),
    result: (id, content, isError) => push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: !!isError }] } }),
    system: (subtype, content, extra) => push(Object.assign({ type: 'system', subtype, content }, extra || {})),
  };
}
function bigResult(k, hitLine, hitAt, lines) {
  const out = [];
  for (let i = 0; i < lines; i++) out.push(i === hitAt ? hitLine : 'ok  ' + MARK + ' suite-' + k + ' case ' + i + ' passed in ' + (10 + (i * 7) % 90) + ' ms with fixture alpha' + i + ' and stable output');
  return out.join('\n');
}
function session(k, opts) {
  const id = 'sess-' + k;
  const R = rowsBuilder(id);
  const file = 'src/payments/checkout' + k + '.test.js';
  // entry 1: French question, English results, French answer with numbers (translation, numbers to swap)
  R.user('Combien de tests passent dans le module de paiement ' + k + ' ? ' + MARK);
  R.tools([['t' + k + 'a', 'Bash', { command: 'npm test -- payments' + k }]]);
  R.result('t' + k + 'a', bigResult(k, 'Summary ' + MARK + ': ' + (40 + k) + ' passed, ' + (3 + k) + ' failed in ' + file + ' after timeout of 2000 ms in processRefund' + k, opts.early ? 3 : 60, 120));
  R.tools([['t' + k + 'b', 'Read', { file_path: file }], ['t' + k + 'c', 'Grep', { pattern: 'processRefund' + k }]]);
  R.result('t' + k + 'b', 'const timeout = 2000; // ' + MARK + '\nfunction processRefund' + k + '(order) {\n  return gateway.refund(order.id, { timeout });\n}\n');
  R.result('t' + k + 'c', file + ':2: function processRefund' + k + '(order) { ' + MARK);
  R.tools([['t' + k + 'd', 'Edit', { file_path: file, old_string: 'const timeout = 2000;', new_string: 'const timeout = 5000;' }]]);
  R.result('t' + k + 'd', 'The file ' + file + ' has been updated. ' + MARK);
  R.text('Le module de paiement compte ' + (40 + k) + ' tests qui passent et ' + (3 + k) + ' tests en échec dans le fichier ' + file + ' ' + MARK + '. ' +
    'La cause probable est un délai trop court dans la fonction de remboursement, fixé à 2000 millisecondes. ' +
    'J\'ai porté ce délai à 5000 millisecondes pour stabiliser la suite de tests. ' +
    'Il faudra relancer la suite complète pour confirmer que les échecs ont disparu. ' +
    'Une approche plus robuste consisterait à injecter une horloge simulée dans les tests de remboursement.');
  // entry 2: English, with an error and a retry
  R.user('Now check the lint status of the payments package and tell me what is wrong ' + MARK);
  R.tools([['t' + k + 'e', 'Bash', { command: 'npm run lint -- payments' + k }]]);
  R.result('t' + k + 'e', 'Error: ' + MARK + ' eslint config not found in packages/payments' + k, true);
  R.tools([['t' + k + 'f', 'Bash', { command: 'npx eslint packages/payments' + k + ' --config .eslintrc.cjs' }]]);
  R.result('t' + k + 'f', MARK + ' packages/payments' + k + '/refund.js 12:5 error no-unused-vars "legacyGateway" is defined but never used\n1 problem (1 error, 0 warnings)');
  R.text('The lint run found 1 error in packages/payments' + k + '/refund.js at line 12 ' + MARK + '. The variable legacyGateway is declared but never used and can be removed safely. Lint configuration lives in the file .eslintrc.cjs at the root of the repository. Removing unused variables keeps the bundle smaller and the code easier to read.');
  if (opts.early) {
    // entry with a plantable step: the Read path is, as a whole token, on one early line of the log only
    const cfg = 'config/retry' + k + '.yaml';
    R.user('Why do the payment retries stop early? ' + MARK);
    R.tools([['t' + k + 'h', 'Bash', { command: 'tail -n 200 logs/payments.log' }]]);
    R.result('t' + k + 'h', bigResult('log' + k, 'WARN ' + MARK + ' retry policy loaded from ' + cfg + ' with maxAttempts=2', 4, 150));
    R.tools([['t' + k + 'i', 'Read', { file_path: cfg }]]);
    R.result('t' + k + 'i', 'maxAttempts: 2 # ' + MARK + '\nbackoff: linear\n');
    R.text('Retries stop after two attempts because the retry policy sets maxAttempts to 2 ' + MARK + '. Raising it to 5 with exponential backoff would cover the transient gateway errors seen in the log.');
  }
  if (opts.compact) {
    R.system('compact_boundary', 'Conversation compacted', { compactMetadata: { trigger: 'auto', preTokens: 5000 } });
    R.user('This session is being continued from a previous conversation. Summary: the payments' + k + ' timeout was raised from 2000 to 5000 ms and one lint error remains in refund.js ' + MARK, { isCompactSummary: true });
    R.user('Can you summarise where we are on the payments work? ' + MARK);
    R.tools([['t' + k + 'g', 'Bash', { command: 'git diff --stat packages/payments' + k }]]);
    R.result('t' + k + 'g', MARK + ' ' + file + ' | 2 +-\n1 file changed, 1 insertion(+), 1 deletion(-)');
    R.text('The refund timeout in ' + file + ' was raised from 2000 to 5000 milliseconds ' + MARK + '. One lint error remains in refund.js because of the unused variable legacyGateway. The diff touches a single file with one insertion and one deletion. Next step would be to run the full payments suite again.');
  }
  const dir = path.join(TMP, '.claude', 'projects', '-synthetic-project-' + (k % 2));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), R.out.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
for (let k = 1; k <= 8; k++) session(k, { compact: k % 3 === 0, early: k % 2 === 0 });

// ---------- helpers ----------
const node = (script, args) => {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], { env, cwd: TMP, encoding: 'utf8', timeout: 300000 });
  if (show) console.log('$ ' + script + ' ' + args.join(' ') + '\n' + r.stdout + r.stderr);
  return r;
};
const noLeak = (name, text) => assert.ok(!String(text).includes(MARK), name + ' printed session content');
const results = [];
function check(name, fn) { try { fn(); results.push(['ok', name]); } catch (e) { results.push(['FAIL', name + ': ' + e.message]); } }
async function checkAsync(name, fn) { try { await fn(); results.push(['ok', name]); } catch (e) { results.push(['FAIL', name + ': ' + e.message]); } }
const readJsonl = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
function request(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

async function main() {
  // 1. extract
  const ex = node('extract.js', ['--seed', '7', '--sentences', '16', '--steps', '10', '--max-sessions', '20']);
  const cases = readJsonl(path.join(EVAL, 'cases.jsonl'));
  check('extract exits 0', () => assert.strictEqual(ex.status, 0, ex.stderr));
  check('extract prints counters only', () => { noLeak('extract', ex.stdout + ex.stderr); assert.ok(/Sentence cases, by primary stratum/.test(ex.stdout)); });
  check('extract writes cases under the eval folder', () => assert.ok(cases.length > 0));
  check('sentence and step cases present', () => { assert.ok(cases.some((c) => c.type === 'sentence')); assert.ok(cases.some((c) => c.type === 'step')); });
  check('planted cases are flagged with their transformation', () => {
    const pl = cases.filter((c) => c.planted);
    assert.ok(pl.length > 0, 'no planted case');
    for (const c of pl) assert.ok(c.transform && c.transform.type, 'planted without transform');
    for (const c of cases.filter((x) => !x.planted)) assert.strictEqual(c.transform, null);
  });
  check('planted number swap changes the sentence; new number absent from every candidate', () => {
    const c = cases.find((x) => x.planted && x.transform.type === 'number_swap');
    assert.ok(c, 'no number swap');
    assert.ok(c.sentence.text.includes(c.transform.to) && c.answer.slice(c.transform.at, c.transform.at + c.transform.to.length) === c.transform.to);
    for (const x of cases.filter((y) => y.planted && y.transform.type === 'number_swap')) for (const k of x.candidates) assert.ok(!new RegExp('(?<![\\w.])' + x.transform.to.replace(/[.]/g, '\\.') + '(?![\\w])').test(k.text), 'new number found in a candidate');
  });
  check('planted moved line: identifier is a whole token of that line only, absent from the other items', () => {
    const pl = cases.filter((x) => x.planted && x.transform.type === 'move_line_to_middle');
    assert.ok(pl.length, 'no planted moved line');
    const idents = require('./lib').idents;
    for (const c of pl) {
      const src = c.candidates.find((x) => x.uid === String(c.transform.sourceUid));
      assert.ok(src, 'source item missing');
      const args = idents(c.target.args);
      const lines = src.text.split('\n');
      const moved = lines.find((l, k) => k > 0 && [...args].some((a) => a.length >= 5 && idents(l).has(a)));
      assert.ok(moved, 'no line holds an argument identifier');
      const id = [...args].find((a) => a.length >= 5 && idents(moved).has(a));
      for (const x of c.candidates) if (x !== src) assert.ok(!idents(x.text).has(id), 'identifier also in another item');
    }
  });
  check('strata present: translation, compaction', () => {
    const tags = new Set(cases.flatMap((c) => c.strata));
    assert.ok(tags.has('translation'), 'no translation');
    assert.ok(tags.has('compaction'), 'no compaction');
  });
  check('candidates carry stable source references', () => {
    for (const c of cases.filter((x) => x.type === 'sentence')) for (const x of c.candidates) assert.ok(x.sk && x.eo > x.so);
    for (const c of cases.filter((x) => x.type === 'step')) for (const x of c.candidates) assert.ok(x.uid);
  });
  const ex2 = node('extract.js', ['--seed', '7', '--sentences', '16', '--steps', '10', '--max-sessions', '20', '--out', path.join(TMP, 'cases-again.jsonl')]);
  check('extract is deterministic for a seed', () => {
    assert.strictEqual(ex2.status, 0, ex2.stderr);
    const strip = (l) => l.map(({ extractedAt, ...r }) => r);
    assert.deepStrictEqual(strip(readJsonl(path.join(TMP, 'cases-again.jsonl'))), strip(cases));
  });

  // 2. label server
  const child = spawn(process.execPath, [path.join(HERE, 'label.js'), '--port', '0'], { env, cwd: TMP });
  let out = '';
  const port = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('label.js did not start')), 15000);
    child.stdout.on('data', (d) => { out += d; const m = /127\.0\.0\.1:(\d+)/.exec(out); if (m) { clearTimeout(t); resolve(+m[1]); } });
    child.on('exit', () => reject(new Error('label.js exited')));
  });
  try {
    await checkAsync('label page served', async () => { const r = await request(port, 'GET', '/'); assert.strictEqual(r.status, 200); assert.ok(r.body.includes('<title>Eval labelling</title>')); });
    await checkAsync('label meta', async () => { const r = JSON.parse((await request(port, 'GET', '/api/meta')).body); assert.strictEqual(r.total, cases.length); });
    await checkAsync('case payload is blind (no planted flag, strata, scores, source keys, model output)', async () => {
      for (let i = 0; i < cases.length; i++) {
        const r = await request(port, 'GET', '/api/case?i=' + i);
        assert.strictEqual(r.status, 200);
        const j = JSON.parse(r.body);
        const keys = new Set();
        const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { keys.add(k); walk(v); } };
        walk(j.case);
        for (const k of ['planted', 'transform', 'strata', 'primary', 'score', 'sk', 'uid', 'offered', 'distractor', 'bestCid', 'judge', 'flow', 'attr', 'verdict', 'origin', 'session', 'lang']) assert.ok(!keys.has(k), 'case ' + i + ' exposes ' + k);
      }
    });
    const si = cases.findIndex((c) => c.type === 'sentence');
    const ti = cases.findIndex((c) => c.type === 'step');
    const sc = cases[si], tc = cases[ti];
    await checkAsync('label POST accepted (sentence and step)', async () => {
      let r = await request(port, 'POST', '/api/label', { id: sc.id, label: { origin: 'context', support: [sc.candidates[0].cid], relation: 'paraphrase', entailment: 'supports' } });
      assert.strictEqual(r.status, 200, r.body);
      r = await request(port, 'POST', '/api/label', { id: tc.id, label: { deps: [tc.candidates[0].cid], verdict: 'served' } });
      assert.strictEqual(r.status, 200, r.body);
    });
    await checkAsync('incomplete label refused', async () => { const r = await request(port, 'POST', '/api/label', { id: sc.id, label: { origin: 'context', support: [], relation: null } }); assert.strictEqual(r.status, 422); });
    await checkAsync('POST from another origin refused', async () => { const r = await request(port, 'POST', '/api/label', { id: sc.id, skip: true }, { Origin: 'http://evil.example' }); assert.strictEqual(r.status, 403); });
    await checkAsync('request with a foreign Host refused before anything is served (DNS rebinding)', async () => {
      for (const [m, p, b] of [['GET', '/'], ['GET', '/api/meta'], ['GET', '/api/case?i=0'], ['POST', '/api/label', { id: sc.id, skip: true }]]) {
        const r = await request(port, m, p, b, { Host: 'evil.example:' + port });
        assert.strictEqual(r.status, 403, m + ' ' + p);
        assert.ok(!r.body.includes('<title>') && !r.body.includes('total'), 'content served to a foreign Host');
      }
      assert.strictEqual((await request(port, 'GET', '/', null, { Host: '127.0.0.1:' + (port + 1) })).status, 403, 'wrong port accepted');
      assert.strictEqual((await request(port, 'GET', '/', null, { Host: 'localhost:' + port })).status, 200, 'localhost refused');
      assert.strictEqual((await request(port, 'POST', '/api/label', { id: sc.id, skip: true }, { Host: 'localhost:' + port, Origin: 'http://127.0.0.1:' + port })).status, 403, 'cross-origin write accepted');
    });
    await checkAsync('skip recorded, resume state', async () => {
      const k = cases.findIndex((c, i) => i !== si && i !== ti);
      assert.strictEqual((await request(port, 'POST', '/api/label', { id: cases[k].id, skip: true })).status, 200);
      const m = JSON.parse((await request(port, 'GET', '/api/meta')).body);
      assert.strictEqual(m.state[si], 'l'); assert.strictEqual(m.state[k], 's');
      const prev = JSON.parse((await request(port, 'GET', '/api/case?i=' + si)).body);
      assert.deepStrictEqual(prev.label.support, [sc.candidates[0].cid]);
    });
    check('labels appended with labeller "human"', () => {
      const rows = readJsonl(path.join(EVAL, 'labels.jsonl'));
      assert.strictEqual(rows.length, 3);
      for (const r of rows) { assert.strictEqual(r.labeller, 'human'); assert.ok(r.at && r.id); }
      assert.ok(rows[0].label.support[0].sk, 'support stored with its source key');
    });
    check('label server prints no content', () => noLeak('label', out));
  } finally { child.kill(); }

  // 3. run-models
  // one reply valid for the three schemas (judge, entailment pass, links); unknown ids are dropped by the code under test
const N = Array.from({ length: 80 }, (_, i) => i + 1);
fs.writeFileSync(path.join(STUB_DIR, 'reply.json'), JSON.stringify({
  sentences: N.slice(0, 60).map((n) => (n % 3 ? { n, origin: 'context', chunks: ['S1.1'], quotes: [null], chunk: 'S1.1', quote: null, relation: 'paraphrase', confidence: 'high' } : { n, origin: 'model', chunks: [], quotes: [], chunk: null, quote: null, relation: 'knowledge', confidence: 'medium' })),
  items: N.map((n) => ({ n, entailment: n % 2 ? 'supports' : 'partially' })),
  steps: N.map((n) => ({ id: 'E' + n, uses: [{ id: 'P', kind: 'decision', quote: null }, { id: 'E' + (n - 1), kind: 'arguments', quote: null }], verdict: n % 2 ? 'served' : 'no_later_use', why: null, same_as: null })),
}));
  const r0 = node('run-models.js', ['--runs', '2']);
  check('run-models refuses without --yes-call-claude', () => {
    assert.strictEqual(r0.status, 2, r0.stderr);
    assert.ok(/claude -p` calls in all/.test(r0.stdout));
    assert.ok(!fs.existsSync(path.join(STUB_DIR, 'captures.jsonl')), 'a model was called');
    noLeak('run-models', r0.stdout + r0.stderr);
  });
  const r1 = node('run-models.js', ['--runs', '2', '--yes-call-claude']);
  const caps = readJsonl(path.join(STUB_DIR, 'captures.jsonl'));
  check('run-models runs on the stub', () => {
    assert.strictEqual(r1.status, 0, r1.stderr);
    noLeak('run-models', r1.stdout + r1.stderr);
    assert.ok(caps.length > 0, 'stub never called');
    assert.ok(caps.some((c) => c.args.includes('haiku')) && caps.some((c) => c.args.includes('opus')));
  });
  check('run outputs written per kind, model and run', () => {
    for (const f of ['judge-haiku-r1.jsonl', 'judge-haiku-r2.jsonl', 'flow-opus-r1.jsonl', 'flow-opus-r2.jsonl']) {
      const rows = readJsonl(path.join(EVAL, 'runs', f));
      assert.ok(rows.length > 0, f + ' empty');
      for (const x of rows) assert.ok(cases.some((c) => c.id === x.id));
    }
    assert.ok(readJsonl(path.join(EVAL, 'runs', 'judge-haiku-r1.jsonl')).some((x) => x.status === 'ok'), 'no judged sentence');
  });
  check('flow run records carry computed, filled, disagree', () => {
    const rows = readJsonl(path.join(EVAL, 'runs', 'flow-opus-r1.jsonl')).filter((x) => x.status === 'ok');
    assert.ok(rows.length, 'no ok flow record');
    for (const x of rows) for (const k of ['computed', 'filled', 'disagree']) assert.ok(k in x, 'missing ' + k);
    assert.ok(rows.some((x) => x.computed), 'no computed signal recorded (synthetic sessions have an Edit and a failed call)');
  });
  check('real-cache paths untouched (caches redirected under runs/cache-home)', () => {
    assert.ok(!fs.existsSync(path.join(TMP, '.claude-trace', 'judge')), 'judge cache written to HOME/.claude-trace/judge');
    assert.ok(!fs.existsSync(path.join(TMP, '.claude-trace', 'flow')), 'flow cache written to HOME/.claude-trace/flow');
  });
  node('run-models.js', ['--kind', 'judge', '--model', 'sonnet', '--yes-call-claude']);

  // 4. metrics: first with no labels, then with SYNTHETIC labels (temporary folder only)
  const empty = path.join(TMP, 'no-labels.jsonl');
  fs.writeFileSync(empty, '');
  const m0 = node('metrics.js', ['--labels', empty]);
  check('metrics with no labels prints n/a (0 labels)', () => { assert.strictEqual(m0.status, 0, m0.stderr); assert.ok(m0.stdout.includes('n/a (0 labels)')); noLeak('metrics', m0.stdout); });
  const synth = path.join(TMP, 'SYNTHETIC-labels-not-human.jsonl');
  const rows = cases.map((c, i) => {
    const base = { id: c.id, at: new Date().toISOString(), labeller: 'human', synthetic: true, type: c.type };
    if (c.type === 'sentence') {
      const x = c.candidates[i % c.candidates.length];
      const origin = ['context', 'context', 'model', 'unknown'][i % 4];
      return { ...base, label: origin === 'context' ? { origin, support: [{ cid: x.cid, sk: x.sk, so: x.so, eo: x.eo }], notShown: false, relation: 'paraphrase', entailment: ['supports', 'contradicts'][i % 2] } : { origin, support: [], notShown: false, relation: null, entailment: null } };
    }
    const x = c.candidates[i % c.candidates.length];
    return { ...base, label: { deps: [{ cid: x.cid, uid: x.uid }], none: false, verdict: ['served', 'no_later_use', 'dead_end'][i % 3] } };
  });
  fs.writeFileSync(synth, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const m1 = node('metrics.js', ['--labels', synth, '--second-judge-model', 'sonnet']);
  check('metrics with synthetic labels computes every figure', () => {
    assert.strictEqual(m1.status, 0, m1.stderr);
    noLeak('metrics', m1.stdout);
    for (const re of [/selection recall at budget \(any support sent\)\s+\d+\s+[\d.]+ %/, /precision, origin context\s+\d+\s+[\d.]+ %/, /Cohen's kappa, origin, human vs model\s+\d+\s+-?[\d.]+/, /consistency over 2 runs, same origin\s+\d+\s+[\d.]+ %/, /disagreement with sonnet/, /dependency recall \(all links\)\s+\d+\s+[\d.]+ %/, /verdict accuracy \(after post-processing, filled verdicts excluded\)\s+\d+\s+[\d.]+ %/, /previous-entry dependencies offered/, /entailment accuracy/, /abstention rate, model/]) assert.ok(re.test(m1.stdout), 'missing ' + re);
  });
  // filled verdicts: a crafted flow run where every filled verdict is wrong and every model verdict right
  const fdir = path.join(TMP, 'runs-filled');
  fs.mkdirSync(fdir, { recursive: true });
  const stepRows = rows.filter((r) => r.type === 'step' && !cases.find((c) => c.id === r.id).planted);
  const signal = { dead_end: 'dead_end_candidate', no_later_use: 'dead_end_candidate', served: 'action' };
  fs.writeFileSync(path.join(fdir, 'flow-opus-r1.jsonl'), stepRows.map((r, i) => {
    const h = r.label.verdict, filled = i % 2 === 0;
    return JSON.stringify({ id: r.id, kind: 'flow', model: 'opus', run: 1, status: 'ok', verdict: filled ? 'redundant' : h, modelVerdict: filled ? null : h, computed: signal[h], filled: filled ? 'computed: ' + signal[h] : null, disagree: null, uses: [] });
  }).join('\n') + '\n');
  const nFilled = Math.ceil(stepRows.length / 2), nModel = stepRows.length - nFilled;
  const m2 = node('metrics.js', ['--labels', synth, '--runs-dir', fdir, '--no-sessions']);
  check('filled verdicts excluded from verdict accuracy, reported apart', () => {
    assert.strictEqual(m2.status, 0, m2.stderr);
    assert.ok(nFilled > 0 && nModel > 0, 'too few labelled steps');
    assert.ok(new RegExp('verdict accuracy \\(after post-processing, filled verdicts excluded\\)\\s+' + nModel + '\\s+100\\.0 %').test(m2.stdout), 'filled verdicts counted in accuracy');
    assert.ok(new RegExp('filled verdicts .* matching the human\\s+' + nFilled + '\\s+0\\.0 %').test(m2.stdout), 'filled verdicts not reported apart');
    assert.ok(new RegExp('verdicts filled from a computed signal / model verdicts disagreeing with one\\s+\\d+\\s+' + nFilled + ' / 0').test(m2.stdout), 'filled count');
    // computed signal: action never matches "served", dead_end_candidate matches dead_end / no_later_use
    const agree = stepRows.filter((r) => r.label.verdict !== 'served').length;
    assert.ok(new RegExp('computed signal agrees with the human verdict\\s+' + stepRows.length + '\\s+[\\d.]+ %\\s+\\(' + agree + '/' + stepRows.length + '\\)').test(m2.stdout), 'computed-signal agreement');
  });
  const m3 = node('metrics.js', ['--labels', empty, '--runs-dir', fdir, '--no-sessions']);
  check('computed-signal agreement is n/a with 0 labels', () => { assert.strictEqual(m3.status, 0, m3.stderr); assert.ok(/computed signal agrees with the human verdict\s+0\s+n\/a \(0 labels\)/.test(m3.stdout)); });
  check('real ~/.claude-trace/eval untouched', () => assert.strictEqual(snapshot(realEval), realBefore));

  for (const [s, n] of results) console.log((s === 'ok' ? 'ok    ' : 'FAIL  ') + n);
  const failed = results.filter((r) => r[0] !== 'ok').length;
  console.log(failed ? failed + ' failed' : 'all ' + results.length + ' checks passed');
  if (keep) console.log('kept: ' + TMP); else fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); if (!keep) fs.rmSync(TMP, { recursive: true, force: true }); process.exit(1); });
