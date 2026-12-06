'use strict';
// Dashboard (stats.js): compaction and journal rows (changes 1, 2), session stamp (change 7).
const assert = require('assert');

/** Reads of the same file before and after a compaction boundary, plus a repeat in the same epoch. */
function rereadSession(h) {
  const R = h.rows();
  R.user('Look at the config');
  R.toolUse('r1', 'Read', { file_path: '/srv/a.yaml' });
  R.toolResult('r1', 'a: 1');
  R.toolUse('r2', 'Read', { file_path: '/srv/b.yaml' });
  R.toolResult('r2', 'b: 1');
  R.toolUse('r3', 'Read', { file_path: '/srv/b.yaml' });     // same epoch: waste
  R.toolResult('r3', 'b: 1');
  R.text('Done.');
  R.system('compact_boundary', 'Conversation compacted', { compactMetadata: { trigger: 'auto', preTokens: 5000 } });
  R.user('Summary of the earlier conversation.', { isCompactSummary: true });
  R.user('Check the config again');
  R.toolUse('r4', 'Read', { file_path: '/srv/a.yaml' });     // after compaction: not waste
  R.toolResult('r4', 'a: 1');
  R.toolUse('r5', 'Read', { file_path: '/srv/a.yaml' });     // same epoch as r4: waste
  R.toolResult('r5', 'a: 1');
  R.text('Still the same.');
  return h.mod('server').build(R.rows);
}
const ctxOf = (h) => ({ ruleTools: [], ruleRes: [], sessionId: 's', intern: (l) => l });
const entryOf = (key) => ({ key, file: '/x/' + key + '.jsonl', mtimeMs: 1000, size: 10, projectDir: 'p' });

module.exports = [
  {
    id: 'S-31', change: 2, defects: ['D31'], desc: 'stats: a re-read across a compaction boundary is not waste; a re-read in the same epoch is',
    run(h) {
      const { computeSession } = h.privates('stats', ['computeSession']);
      const b = rereadSession(h);
      const rec = computeSession(entryOf('k'), { turns: b.turns }, null, ctxOf(h));
      const lines = rec.waste.reread.map((x) => x.l);
      const all = b.turns.flatMap((t) => t.steps);
      const line = (id) => all.find((s) => s.kind === 'tool' && s.id === id).line;
      assert.ok(lines.includes(line('r3')), 'same-epoch re-read (r3) counted as waste');
      assert.ok(!lines.includes(line('r4')), 're-read after compaction (r4) not counted as waste');
      assert.ok(lines.includes(line('r5')), 'second read after compaction (r5) counted as waste');
      assert.strictEqual(rec.waste.reread.length, 2, 'waste rereads: ' + lines.join(','));
      assert.strictEqual(rec.compactions, 1, 'compactions counted');
      assert.strictEqual(rec.rereadCompacted, 1, 're-reads after compaction counted apart');
    },
  },
  {
    id: 'S-31b', change: 2, defects: ['D31'], desc: 'stats: a read preserved across the boundary (liveTo >= epoch) still makes the next read waste',
    run(h) {
      const { computeSession } = h.privates('stats', ['computeSession']);
      const tool = (id, line, epoch, liveTo) => ({ kind: 'tool', cat: 'file', name: 'Read', id, input: { file_path: '/srv/a' }, line, epoch, liveTo, resultLen: 40 });
      const turns = [{ index: 0, steps: [tool('a', 1, 0, 1), { kind: 'log', subtype: 'compact_boundary', line: 2, epoch: 1, liveTo: 1 }, tool('b', 3, 1, 1)], calls: {} }];
      const rec = computeSession(entryOf('k'), { turns }, null, ctxOf(h));
      assert.strictEqual(rec.waste.reread.length, 1, 'preserved read keeps the re-read as waste');
      assert.strictEqual(rec.rereadCompacted, 0);
    },
  },
  {
    id: 'S-01', change: 1, defects: ['D1'], desc: 'stats: log steps never count as loaded context',
    run(h) {
      const { computeSession } = h.privates('stats', ['computeSession']);
      const R = h.rows();
      R.user('hello');
      for (const sub of ['turn_duration', 'api_error', 'away_summary', 'informational', 'bridge_status', 'mystery_subtype']) R.system(sub, 'journal ' + sub);
      R.text('hi');
      const b = h.mod('server').build(R.rows);
      // synthetic log steps shaped like context ones: still not counted
      b.turns[0].steps.push(
        { kind: 'log', cat: 'memory', label: 'Memory · LOGMEM.md', line: 90 },
        { kind: 'log', cat: 'context', attachmentType: 'skill_listing', items: ['log-skill'], line: 91 },
        { kind: 'log', cat: 'context', attachmentType: 'session_init', items: ['mcp__logsrv__x', 'LogTool'], line: 92 },
      );
      const rec = computeSession(entryOf('k'), { turns: b.turns }, null, ctxOf(h));
      for (const kind of ['skill', 'mcp', 'memory', 'tool']) assert.deepStrictEqual([...rec.loaded[kind]], [], kind + ' loaded from log steps: ' + rec.loaded[kind]);
      // the same steps as context do count (control)
      for (const s of b.turns[0].steps.slice(-3)) s.kind = 'context';
      const rec2 = computeSession(entryOf('k'), { turns: b.turns }, null, ctxOf(h));
      assert.ok(rec2.loaded.skill.includes('log-skill') && rec2.loaded.tool.includes('LogTool') && rec2.loaded.mcp.includes('logsrv') && rec2.loaded.memory.includes('LOGMEM.md'), 'control: context steps load');
    },
  },
  {
    id: 'S-28', change: 7, defects: ['D28'], desc: 'stats: deps.sessionStamp invalidates a session record when only a subagent file changed',
    async run(h) {
      const { createStats } = h.mod('stats');
      const b = rereadSession(h);
      const entry = entryOf('stamp-test');
      let stamp = 'S1', reads = 0;
      const deps = { scanIndex: async () => [entry], getChat: async () => { reads++; return { turns: b.turns }; }, summarize: async () => null, getRaw: () => null, sessionStamp: async () => stamp };
      const st = createStats(deps);
      const r1 = await st.stats({});
      assert.strictEqual(reads, 1);
      assert.strictEqual(r1.waste.reread.count, 2);
      assert.deepStrictEqual(r1.waste.compaction, { sessions: 1, boundaries: 1, rereads: 1 });
      await st.stats({});
      assert.strictEqual(reads, 1, 'same stamp: no reread');
      stamp = 'S2';
      await st.stats({});
      assert.strictEqual(reads, 2, 'new stamp (subagent changed, transcript identical): session reread');
      // a failing sessionStamp falls back to the transcript stamp
      deps.sessionStamp = async () => { throw new Error('gone'); };
      await st.stats({});
      assert.strictEqual(reads, 3, 'fallback stamp differs from S2: reread');
      await st.stats({});
      assert.strictEqual(reads, 3, 'fallback stamp stable');
    },
  },
];
