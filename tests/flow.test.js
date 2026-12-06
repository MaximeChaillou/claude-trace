'use strict';
// Links between steps (changes 3, 4, 7, 9, 12, 13). Built from tools/audit/model-analyses/t-flow.js.
const assert = require('assert');

/** Assigns sids/uids and exact reuse, as loadChat does. */
const prep = (h, turns) => { const src = h.mod('attribution').attribute(turns, { keepText: true }); h.mod('flow').staticLinks(turns, src); return src; };
/** The verdict meaning "nothing later uses it": no_later_use after change 3, no_effect before. */
const noUse = (h) => { const V = h.optionalPrivate('flow', 'VERDICTS'); return Array.isArray(V) && V.includes('no_later_use') ? 'no_later_use' : 'no_effect'; };
const step = (id, uses, verdict) => ({ id, uses: uses || [], verdict: verdict === undefined ? null : verdict, why: verdict ? 'x' : null, same_as: null });
function enumOf(schema, name) {
  let found = null;
  (function walk(x) {
    if (found || !x || typeof x !== 'object') return;
    if (x.properties && x.properties[name] && Array.isArray(x.properties[name].enum)) { found = x.properties[name].enum; return; }
    for (const v of Object.values(x)) walk(v);
  })(schema);
  return found;
}

/** J11: Grep then Read of the file it found, then the answer. */
function handlerTurn(h, grepInput) {
  const S = h.steps();
  const t = S.turn(1, 'Find the handler', () => [
    S.tool('Grep', grepInput || { pattern: 'handleUpload' }, 'src/upload_handler.js:12: function handleUpload(req)\nsrc/legacy_upload.js:3: // handleUpload moved'),
    S.tool('Read', { file_path: 'src/upload_handler.js' }, 'function handleUpload(req) { return store(req.body); }'),
    S.final('handleUpload lives in src/upload_handler.js and stores the body.'),
  ]);
  prep(h, [t]);
  return { t, items: h.mod('flow').digestTurn(t) };
}

module.exports = [
  {
    id: 'F-20', change: 12, defects: ['D22'], desc: '50,000-char result: the key line sharing an identifier with a later step is in the digest',
    run(h) {
      const S = h.steps();
      const filler = (n) => Array.from({ length: n }, (_, i) => 'log line ' + i + ' nothing to see here').join('\n');
      const key = 'FATAL: connection pool exhausted because max_conn is set to seven';
      const big = filler(1000) + '\n' + key + '\n' + filler(1000);
      const t = S.turn(1, 'Why does it crash?', () => [
        S.tool('Bash', { command: 'cat app.log' }, big),
        S.tool('Edit', { file_path: 'conf/db.yaml', old_string: 'max_conn: 7', new_string: 'max_conn: 50' }, 'File edited.'),
        S.final('The pool runs out of connections since max_conn is too small; raised to 50.'),
      ]);
      prep(h, [t]);
      const e1 = h.mod('flow').digestTurn(t).find((x) => x.id === 'E' + t.steps[0].sid);
      assert.ok(big.length >= 50000, 'result length ' + big.length);
      assert.ok(e1.body.includes(key), 'key line missing from the digest (' + e1.body.length + ' chars)');
    },
  },
  {
    id: 'F-21a', change: 3, defects: ['D18', 'D24'], desc: 'context items get no verdict: digest verdict false, resolve gives none',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const rule = 'Always answer in French and never use emojis in commit messages';
      const t = S.turn(1, 'Commit the change', () => [
        S.context('CLAUDE.md', 'Project notes. ' + rule + '. More notes.', { cat: 'memory' }),
        S.tool('Bash', { command: 'git commit -m "corrige le bug"' }, '[main abc1234] corrige le bug'),
        S.final('C\'est fait, le correctif est enregistré.'),
      ]);
      prep(h, [t]);
      const items = F.digestTurn(t);
      const ctx = items.find((x) => x.id === 'E1');
      assert.strictEqual(ctx.verdict, false, 'context digest item expects a verdict');
      const r = F.resolve(items, { steps: [step('E1', [], 'served'), step('E2', [{ id: 'E1', kind: 'decision', quote: rule }], 'action'), step('E3', [{ id: 'E1', kind: 'decision', quote: rule }])] }, t.steps, []);
      assert.ok(!r[1] || r[1].verdict == null, 'context item got verdict ' + (r[1] && r[1].verdict));
    },
  },
  {
    id: 'F-21b', change: 3, defects: ['D24'], desc: 'verdict enum: no "no_effect", has "no_later_use"',
    async run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t = S.turn(1, 'List files', () => [S.tool('Bash', { command: 'ls' }, 'a.txt b.txt'), S.final('Two files.')]);
      prep(h, [t]);
      h.stub.reply({ steps: [] });
      await F.analyzeTurn('flow-schema-' + Date.now(), t, { model: 'opus', force: true, turns: [t] });
      const calls = h.stub.calls();
      assert.ok(calls.length > 0, 'the model was not called');
      const e = enumOf(h.stub.schemaOf(calls[0]), 'verdict');
      assert.ok(e, 'no verdict enum');
      assert.ok(!e.includes('no_effect'), 'verdicts still contain no_effect: ' + JSON.stringify(e));
      assert.ok(e.includes('no_later_use'), 'verdicts lack no_later_use: ' + JSON.stringify(e));
    },
  },
  {
    id: 'F-22', change: 4, defects: ['D20'], desc: 'sibling call (same message, result after the citing call) is rejected as source',
    run(h) {
      const F = h.mod('flow');
      const t = { index: 1, prompt: { text: 'Inspect the config', line: 1, human: true }, steps: [
        { kind: 'tool', cat: 'tool', name: 'Bash', input: { command: 'ls conf/' }, result: 'conf/production-eu-west.yaml\nconf/staging.yaml', line: 2, resultLine: 4, msg: 'msg_A' },
        { kind: 'tool', cat: 'tool', name: 'Read', input: { file_path: 'conf/production-eu-west.yaml' }, result: 'replicas: 3', line: 3, resultLine: 5, msg: 'msg_A' },
        { kind: 'text', final: true, text: 'Three replicas are configured.', line: 6 } ] };
      prep(h, [t]);
      const items = F.digestTurn(t);
      const r = F.resolve(items, { steps: [step('E1', [], noUse(h)), step('E2', [{ id: 'E1', kind: 'arguments', quote: 'conf/production-eu-west.yaml\nconf/staging.yaml' }], 'served'), step('E3', [{ id: 'E2', kind: 'content', quote: 'replicas: 3' }])] }, t.steps, []);
      assert.ok(!(r[2].uses || []).some((u) => u.sid === 1), 'E2 depends on its sibling E1 whose result came after E2 was issued');
    },
  },
  {
    id: 'F-23', change: 4, defects: ['D19'], desc: 'quote found only in the digest scaffolding is not verified and does not make the step served',
    run(h) {
      const F = h.mod('flow');
      const input = { pattern: 'handleUpload', path: 'src', output_mode: 'content' };
      const { t, items } = handlerTurn(h, input);
      const argsQuote = 'arguments: ' + JSON.stringify(input);
      assert.ok(items[1].body.includes(argsQuote), 'test setup: scaffolding quote should be in the digest body');
      const r = F.resolve(items, { steps: [step('E1', [], noUse(h)), step('E2', [{ id: 'E1', kind: 'arguments', quote: argsQuote }], noUse(h)), step('E3', [{ id: 'E2', kind: 'content', quote: 'result (54' }])] }, t.steps, []);
      assert.strictEqual(r[2].uses[0] && r[2].uses[0].conf, 'low', 'quote from the arguments line verified');
      assert.ok(!r[3].uses[0] || r[3].uses[0].conf === 'low', 'quote from the "result (N" header verified');
      assert.notStrictEqual(r[1].verdict, 'served', 'scaffolding quote turned E1 into served');
    },
  },
  {
    id: 'F-24', change: 4, defects: ['D21'], desc: 'two uses of one source, first unverified then verified: the verified one is kept',
    run(h) {
      const F = h.mod('flow');
      const { t, items } = handlerTurn(h);
      const r = F.resolve(items, { steps: [step('E1', [], 'served'), step('E2', [{ id: 'E1', kind: 'decision', quote: 'the grep showed the file' }, { id: 'E1', kind: 'arguments', quote: 'src/upload_handler.js:12: function handleUpload(req)' }], 'action')] }, t.steps, []);
      const uses = r[2].uses.filter((u) => u.sid === 1);
      assert.strictEqual(uses.length, 1, 'uses of E1: ' + uses.length);
      assert.notStrictEqual(uses[0].conf, 'low', 'kept the unverified quote');
    },
  },
  {
    // Decision (D25): an exact reuse of an identifier or a phrase (path, compound name) is a real link and keeps
    // "served"; a single shared word (attribution kind 'token') is not enough.
    id: 'F-25', change: 4, defects: ['D25'], desc: '"served" with no verified model link is not kept on a single shared word; kept on a copied path',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t = S.turn(1, 'Find the handler', () => [
        S.tool('Grep', { pattern: 'upload' }, 'match: function handleUpload(req) defined in the upload module'),
        S.tool('Bash', { command: 'node -e "require(1).handleUpload"' }, 'ok'),
        S.final('Done.'),
      ]);
      prep(h, [t]);
      const sp = (t.steps[1].argAttr || []).flatMap((a) => a.spans).filter((x) => x.kind === 'token' && x.conf !== 'low');
      assert.ok(sp.length, 'test setup: a single-word (token) exact reuse links E2 to E1');
      const items = F.digestTurn(t);
      const e1 = 'E' + t.steps[0].sid, e2 = 'E' + t.steps[1].sid;
      const r = F.resolve(items, { steps: [step(e1, [], 'served'), step(e2, [], 'served')] }, t.steps, []);
      assert.notStrictEqual(r[t.steps[0].sid].verdict, 'served', 'E1 kept "served" on a single shared word');
      const { t: t2, items: items2 } = handlerTurn(h);
      const r2 = F.resolve(items2, { steps: [step('E1', [], 'served'), step('E2', [], 'served'), step('E3', [])] }, t2.steps, []);
      assert.strictEqual(r2[1].verdict, 'served', 'a copied path (identifier reuse) keeps "served"');
    },
  },
  {
    id: 'F-26', change: 9, defects: ['D23'], desc: 'crossResolve on a partial (medium) match writes "(partial match)"',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t1 = S.turn(1, 'List deps', () => [S.tool('Bash', { command: 'npm ls' }, 'express framework version 4.18.2 is installed globally and lodash 4.17.21 is installed and deduped everywhere'), S.final('Done.')]);
      const t2 = S.turn(2, 'Upgrade express', () => [S.tool('Bash', { command: 'npm i express@5' }, 'added 1 package'), S.final('Upgraded.')]);
      const turns = [t1, t2];
      prep(h, turns);
      const e1 = 'E' + t1.steps[0].sid;
      t1.flow = { steps: F.resolve(F.digestTurn(t1), { steps: [step(e1, [], noUse(h))] }, t1.steps, []) };
      const prior = F.priorItems(turns, t2);
      assert.ok(prior.some((p) => p.id === e1), 'test setup: npm ls result offered to entry 2');
      const e3 = 'E' + t2.steps[0].sid;
      t2.flow = { steps: F.resolve(F.digestTurn(t2), { steps: [step(e3, [{ id: e1, kind: 'decision', quote: 'express framework version 4.18.2 is installed globally and it is old' }], 'action')] }, t2.steps, prior) };
      const link = t2.flow.steps[t2.steps[0].sid].uses[0];
      assert.ok(link && link.conf === 'medium', 'test setup: partial link expected, got ' + (link && link.conf));
      F.crossResolve(turns);
      const x = t1.flow.steps[t1.steps[0].sid];
      assert.strictEqual(x.verdict, 'served', 'cited later: served');
      assert.ok(String(x.corrected).includes('(partial match)'), 'note: ' + x.corrected);
    },
  },
  {
    id: 'F-27', change: 13, defects: ['D23'], desc: 'computed without a model: dead_end_candidate (error/empty), redundant (same call+result), action (edit tools)',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t = S.turn(1, 'Fix the greeting', () => [
        S.tool('Bash', { command: 'greet --check' }, 'greet: command not found', { isError: true }),
        S.tool('Grep', { pattern: 'greeting' }, ''),
        S.tool('Read', { file_path: 'a.txt' }, 'hello world'),
        S.tool('Read', { file_path: 'a.txt' }, 'hello world'),
        S.tool('Edit', { file_path: 'a.txt', old_string: 'hello', new_string: 'hi' }, 'File edited.'),
        S.tool('Write', { file_path: 'b.txt', content: 'x' }, 'File written.'),
        S.final('Fixed.'),
      ]);
      prep(h, [t]);
      const r = F.resolve(F.digestTurn(t), { steps: t.steps.map((s) => step('E' + s.sid)) }, t.steps, []);
      const comp = (i) => t.steps[i].computed || (r[t.steps[i].sid] && r[t.steps[i].sid].computed);
      assert.strictEqual(comp(0), 'dead_end_candidate', 'error result');
      assert.strictEqual(comp(1), 'dead_end_candidate', 'empty result');
      assert.strictEqual(comp(3), 'redundant', 'identical call and result repeated');
      assert.strictEqual(comp(4), 'action', 'Edit');
      assert.strictEqual(comp(5), 'action', 'Write');
    },
  },
  {
    id: 'F-28', change: 7, defects: ['D26'], desc: 'flow cache after a prepended step: miss, or verdicts still on the same uid',
    async run(h) {
      const F = h.mod('flow');
      const mk = (prepend) => {
        const S = h.steps();
        return S.turn(1, 'Check the service', () => [
          ...(prepend ? [S.tool('Bash', { command: 'date' }, 'Sat Dec  6 10:00:00 UTC 2026', { uid: 'tool:z' })] : []),
          S.tool('Bash', { command: 'systemctl status app' }, 'app.service failed: exit code 3', { uid: 'tool:a' }),
          S.tool('Edit', { file_path: 'app.conf', old_string: 'port=1', new_string: 'port=2' }, 'File edited.', { uid: 'tool:b' }),
          S.final('The service failed; the port was changed.', { uid: 'final' }),
        ]);
      };
      const chatKey = 'flow-shift-' + Date.now();
      const t1 = mk(false);
      prep(h, [t1]);
      h.stub.reply({ steps: [step('E1', [], 'dead_end'), step('E2', [{ id: 'E1', kind: 'decision', quote: 'app.service failed: exit code 3' }], 'action'), step('E3', [])] });
      const a = await F.analyzeTurn(chatKey, t1, { model: 'opus', force: true, turns: [t1] });
      const before = {};
      for (const s of t1.steps) if (a.steps[s.sid] && a.steps[s.sid].verdict) before[s.uid] = a.steps[s.sid].verdict;
      assert.strictEqual(before['tool:a'], 'dead_end', 'test setup: first analysis');
      const t2 = mk(true);
      prep(h, [t2]);
      const c = F.readFlow(chatKey, t2, 'opus', [t2]);
      if (c === null) return;
      for (const [sid, x] of Object.entries(c.steps)) {
        if (!x.verdict) continue;
        const s = t2.steps.find((y) => String(y.sid) === sid);
        assert.strictEqual(before[s && s.uid], x.verdict, 'verdict ' + x.verdict + ' now on ' + (s && s.uid));
      }
    },
  },
];
