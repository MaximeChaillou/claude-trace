'use strict';
// Links between steps, stage 2: excerpts of long results (change 12), computed signals checked against the
// model's verdicts (change 13), the shared retry definition (D29).
const assert = require('assert');

const prep = (h, turns) => { const src = h.mod('attribution').attribute(turns, { keepText: true }); h.mod('flow').staticLinks(turns, src); return src; };
const step = (id, uses, verdict, sameAs) => ({ id, uses: uses || [], verdict: verdict === undefined ? null : verdict, why: verdict ? 'x' : null, same_as: sameAs || null });
const filler = (n, tag) => Array.from({ length: n }, (_, i) => (tag || 'entry') + ' ' + i + ' nothing relevant here').join('\n');

module.exports = [
  {
    id: 'F2-01', change: 12, defects: ['D22'], desc: 'excerpt: head kept, identifier line from the middle added, cuts marked, counters on item and flow',
    async run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const big = filler(600) + '\nsrc/payments/refund_worker.ts:88 throws InvalidStateError\n' + filler(600);
      const t = S.turn(1, 'Why do refunds fail?', () => [
        S.tool('Bash', { command: 'npm test' }, big),
        S.tool('Read', { file_path: 'src/payments/refund_worker.ts' }, 'export function refund() {}'),
        S.final('The refund worker throws InvalidStateError.'),
      ]);
      prep(h, [t]);
      const e1 = F.digestTurn(t).find((x) => x.sid === t.steps[0].sid);
      assert.ok(e1.body.includes('entry 0 nothing relevant here'), 'head kept');
      assert.ok(e1.body.includes('refund_worker.ts:88 throws InvalidStateError'), 'identifier line added');
      assert.ok(/\[… \d+ characters omitted …\]/.test(e1.body), 'cut marked');
      assert.ok(e1.body.includes('characters, excerpt):'), 'header says excerpt');
      assert.ok(e1.body.length <= 2500 + 200, 'within the cap: ' + e1.body.length);
      assert.ok(e1.excerpt && e1.excerpt.keyLines >= 1 && e1.excerpt.total === big.length, 'excerpt counters ' + JSON.stringify(e1.excerpt));
      h.stub.reply({ steps: [step('E' + t.steps[0].sid, [], 'served'), step('E' + t.steps[1].sid, [{ id: 'E' + t.steps[0].sid, kind: 'arguments', quote: 'src/payments/refund_worker.ts:88 throws InvalidStateError' }], 'served'), step('E' + t.steps[2].sid, [])] });
      const r = await F.analyzeTurn('f2-excerpt-' + Date.now(), t, { model: 'opus', force: true, turns: [t] });
      assert.ok(r.checks && r.checks.excerpted === 1 && r.checks.keyLines >= 1, 'flow checks ' + JSON.stringify(r.checks));
      assert.ok(r.steps[t.steps[0].sid].excerpt, 'resolved step carries its excerpt');
      assert.strictEqual(r.steps[t.steps[1].sid].uses[0].conf, 'high', 'quote from the middle verified');
    },
  },
  {
    id: 'F2-02', change: 12, defects: ['D22'], desc: 'a short result is sent whole, without excerpt marker; identifiers of the call itself do not count',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const big = filler(800, 'row') + '\nhandleUpload_v2 defined here\n' + filler(800, 'row');
      const t = S.turn(1, 'Look', () => [
        S.tool('Grep', { pattern: 'handleUpload_v2' }, big),
        S.tool('Bash', { command: 'ls' }, 'a.txt'),
        S.final('Nothing.'),
      ]);
      prep(h, [t]);
      const items = F.digestTurn(t);
      const e1 = items.find((x) => x.sid === t.steps[0].sid), e2 = items.find((x) => x.sid === t.steps[1].sid);
      assert.ok(!e2.excerpt && !/omitted/.test(e2.body), 'short result whole');
      assert.strictEqual(e1.excerpt.keyLines, 0, 'the call\'s own pattern is not a later use');
    },
  },
  {
    id: 'F2-03', change: 12, defects: ['D22'], desc: 'priorItems: an earlier long result is excerpted around identifiers the analyzed entry uses',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const big = filler(400, 'pkg') + '\nlodash_custom 4.17.21 is pinned by vendor/patches\n' + filler(400, 'pkg');
      const t1 = S.turn(1, 'List deps', () => [S.tool('Bash', { command: 'npm ls --all' }, big), S.final('Many deps.')]);
      const t2 = S.turn(2, 'Upgrade lodash_custom', () => [S.tool('Bash', { command: 'npm i lodash_custom@5' }, 'added 1 package'), S.final('Upgraded.')]);
      prep(h, [t1, t2]);
      const p = F.priorItems([t1, t2], t2).find((x) => x.sid === t1.steps[0].sid);
      assert.ok(p, 'test setup: earlier result offered');
      assert.ok(p.body.includes('lodash_custom 4.17.21 is pinned'), 'identifier line in the prior excerpt');
      assert.ok(p.excerpt && p.excerpt.keyLines >= 1, 'prior excerpt counters');
    },
  },
  {
    id: 'F2-04', change: 13, defects: ['D23'], desc: 'disagreement recorded, model verdict kept; missing verdict filled from the computed signal',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t = S.turn(1, 'Fix it', () => [
        S.tool('Read', { file_path: 'a.txt' }, 'hello world'),
        S.tool('Read', { file_path: 'a.txt' }, 'hello world'),
        S.tool('Edit', { file_path: 'a.txt', old_string: 'hello', new_string: 'hi' }, 'File edited.'),
        S.tool('Bash', { command: 'greet' }, 'greet: command not found', { isError: true }),
        S.final('Fixed.'),
      ]);
      prep(h, [t]);
      const E = (i) => 'E' + t.steps[i].sid;
      const r = F.resolve(F.digestTurn(t), { steps: [step(E(0), [], 'no_later_use'), step(E(1), [], 'no_later_use'), step(E(2), [], 'served'), step(E(3)), step(E(4), [])] }, t.steps, []);
      const x = (i) => r[t.steps[i].sid];
      assert.strictEqual(x(0).computed, undefined, 'first read: no signal');
      assert.strictEqual(x(1).disagree, 'computed: redundant');
      assert.strictEqual(x(1).modelVerdict, 'no_later_use', 'model verdict kept');
      assert.strictEqual(x(1).verdict, 'no_later_use', 'verdict not overwritten');
      assert.strictEqual(x(2).disagree, 'computed: action');
      assert.strictEqual(x(3).verdict, 'dead_end', 'filled');
      assert.strictEqual(x(3).filled, 'computed: dead_end_candidate');
      assert.strictEqual(x(3).modelVerdict, null);
    },
  },
  {
    id: 'F2-05', change: 13, defects: ['D23', 'D2'], desc: 'redundant only while the earlier call is still in the context (compaction)',
    run(h) {
      const S = h.steps();
      const t = S.turn(1, 'Read twice', () => [S.tool('Read', { file_path: 'a.txt' }, 'hello world'), S.tool('Read', { file_path: 'a.txt' }, 'hello world'), S.final('Done.')]);
      t.prompt.epoch = 0; t.steps[0].epoch = 0; t.steps[0].liveTo = 0;
      t.steps[1].epoch = 1; t.steps[1].liveTo = 1; t.steps[2].epoch = 1; t.steps[2].liveTo = 1;
      prep(h, [t]);
      assert.strictEqual(t.steps[1].computed, undefined, 'repeat after compaction is not redundant');
      const S2 = h.steps();
      const t2 = S2.turn(1, 'Read twice', () => [S2.tool('Read', { file_path: 'a.txt' }, 'hello world'), S2.tool('Read', { file_path: 'a.txt' }, 'hello world'), S2.final('Done.')]);
      prep(h, [t2]);
      assert.strictEqual(t2.steps[1].computed, 'redundant');
      assert.strictEqual(t2.steps[1].computedOf, t2.steps[0].sid);
    },
  },
  {
    id: 'F2-06', change: 20, defects: ['D29'], desc: 'retryOf / retries: same tool within the window of the entry; window 1 = next call only',
    run(h) {
      const F = h.mod('flow');
      const c = [
        { kind: 'tool', name: 'Bash', isError: true, sid: 1 },
        { kind: 'tool', name: 'Read', sid: 2 },
        { kind: 'tool', name: 'Bash', sid: 3 },
        { kind: 'tool', name: 'Grep', isError: true, sid: 4 },
        { kind: 'tool', name: 'Grep', sid: 5 },
      ];
      assert.strictEqual(F.retryOf(c, 0).sid, 3);
      assert.strictEqual(F.retryOf(c, 0, 1), null);
      assert.strictEqual(F.retryOf(c, 1), null, 'not an error');
      assert.deepStrictEqual(F.retries(c).map((x) => [x.failed.sid, x.by.sid]), [[1, 3], [4, 5]]);
      assert.deepStrictEqual(F.retries(c, 1).map((x) => [x.failed.sid, x.by.sid]), [[4, 5]]);
      const S = h.steps();
      const t = S.turn(1, 'Run', () => [S.tool('Bash', { command: 'x' }, 'x: not found', { isError: true }), S.tool('Read', { file_path: 'a' }, 'a'), S.tool('Bash', { command: 'y' }, 'ok'), S.final('ok')]);
      prep(h, [t]);
      assert.deepStrictEqual((t.steps[0].flags || []).filter((f) => f.type === 'retried').map((f) => f.by), [t.steps[2].sid], 'staticLinks uses the same definition');
    },
  },
];
