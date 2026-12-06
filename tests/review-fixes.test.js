'use strict';
// Cases added after the stage-1 review: situations the first suite did not cover.
const assert = require('assert');

module.exports = [
  {
    id: 'RV-01', change: 2, defects: ['D2'], desc: 'compaction inside an entry: a step after the boundary cannot cite an earlier-entry item that was dropped',
    run(h) {
      const A = h.mod('attribution'), F = h.mod('flow');
      const S = h.steps();
      const t1 = S.turn(1, 'Inspect the pool', () => [S.tool('Bash', { command: 'cat pool.conf' }, 'pool settings: max_conn_alpha = 7 and timeout_beta = 30 seconds for every worker'), S.final('The pool allows seven connections.')]);
      const t2 = S.turn(2, 'Raise the pool limit', () => [S.tool('Bash', { command: 'grep max_conn_alpha pool.conf' }, 'max_conn_alpha = 7'), S.final('Raised.')]);
      // the boundary falls inside entry 2, between its prompt and its call
      for (const t of [t1]) { for (const s of t.steps) { s.epoch = 0; s.liveTo = 0; } t.prompt.epoch = 0; t.prompt.liveTo = 0; }
      t2.prompt.epoch = 0; t2.prompt.liveTo = 0;
      for (const s of t2.steps) { s.epoch = 1; s.liveTo = 1; }
      const turns = [t1, t2];
      const src = A.attribute(turns, { keepText: true });
      F.staticLinks(turns, src);
      const prior = F.priorItems(turns, t2);
      const e1 = 'E' + t1.steps[0].sid;
      assert.ok(prior.some((p) => p.id === e1), 'test setup: entry-1 result offered (live at the start of entry 2)');
      const e3 = 'E' + t2.steps[0].sid;
      const r = F.resolve(F.digestTurn(t2), { steps: [{ id: e3, uses: [{ id: e1, kind: 'arguments', quote: 'pool settings: max_conn_alpha = 7 and timeout_beta' }], verdict: 'action', why: 'x', same_as: null }] }, t2.steps, prior);
      assert.strictEqual(r[t2.steps[0].sid].uses.length, 0, 'link to an item dropped by the compaction kept');
    },
  },
];
