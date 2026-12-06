'use strict';
// Cases added after the stage-2 review.
const assert = require('assert');

module.exports = [
  {
    id: 'RV2-01', change: 10, defects: ['D10'], desc: 'two results that differ only by their numbers are both sent to the judge',
    async run(h) {
      const S = h.steps();
      const t = S.turn(1, 'Run the tests twice', () => [
        S.tool('Bash', { command: 'npm test' }, 'Tests: 5 failed, 10 passed, 15 total'),
        S.tool('Bash', { command: 'npm test' }, 'Tests: 0 failed, 15 passed, 15 total'),
        S.final('Initially 5 tests failed and 10 passed. After the fix, all 15 tests passed with 0 failed.'),
      ]);
      const r = await h.judgeRun([t], { sentences: [] });
      const ex = h.excerpts(r.prompt);
      assert.ok(ex.some((e) => /5 failed/.test(e.text)) && ex.some((e) => /0 failed/.test(e.text)), 'excerpts sent: ' + ex.length);
    },
  },
];
