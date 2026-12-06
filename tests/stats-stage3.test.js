'use strict';
// Dashboard (stats.js), change 20: one retry definition (D29), side requests in the totals (D30).
const assert = require('assert');

const ctxOf = () => ({ ruleTools: [], ruleRes: [], sessionId: 's', intern: (l) => l });
const entryOf = (key, source) => ({ key, file: '/x/' + key + '.jsonl', mtimeMs: 1000, size: 10, projectDir: 'p', source: source || 'code' });
const call = (id, name, line, isError) => ({ kind: 'tool', cat: 'command', name, id, input: { command: id }, line, isError: !!isError, resultLen: 40 });
/** Two main-thread requests: context 1 000 + 3 000 tokens, output 50 + 70. */
const turnsOf = () => [{ index: 0, steps: [{ kind: 'text', msg: 'm1', line: 1, text: 'a' }, { kind: 'text', msg: 'm2', line: 2, text: 'b' }], calls: { m1: { ctx: 1000, out: 50, cr: 800 }, m2: { ctx: 3000, out: 70, cr: 2500 } } }];
const sideRow = (src, usage) => ({ match: { kind: 'none' }, query_source: src, usage, sizes: null, toolSizes: [] });
const stepRow = (uuid) => ({ match: { kind: 'step', by: 'message_uuid' }, message_uuid: uuid, query_source: 'repl_main_thread', usage: { input: 1, cacheRead: 999, cacheWrite: 0, output: 50 }, sizes: null, toolSizes: [] });

function fakeStats(h, sessions, bodies) {
  const { createStats } = h.mod('stats');
  const raw = { rawAvailable: () => true, rawStamp: () => 'r1', rawSessions: () => Object.keys(bodies), rawForSession: async (sid) => bodies[sid] || [] };
  return createStats({ scanIndex: async () => sessions.map((s) => s.entry), getChat: async (e) => ({ turns: turnsOf(), key: e.key }), summarize: async () => null, getRaw: () => raw, sessionStamp: async (e) => 'S-' + e.key });
}

module.exports = [
  {
    id: 'S3-29', change: 20, defects: ['D29'], desc: 'stats: retries counted with flow\'s definition (same tool among the next 3 calls of the entry)',
    run(h) {
      const { computeSession } = h.privates('stats', ['computeSession']);
      const { retries, RETRY_WINDOW } = h.mod('flow');
      assert.strictEqual(RETRY_WINDOW, 3);
      const steps = [
        call('a', 'Bash', 1, true), call('b', 'Read', 2), call('c', 'Bash', 3),            // retried 2 calls later: counted (window 3)
        call('d', 'Grep', 4, true), call('e', 'Grep', 5),                                  // retried by the next call
        call('f', 'Edit', 6, true), call('g', 'Read', 7), call('h', 'Read', 8), call('i', 'Read', 9), call('j', 'Edit', 10), // outside the window
        call('k', 'Glob', 11, true),                                                       // never retried
      ];
      const turns = [{ index: 0, steps, calls: {} }];
      const rec = computeSession(entryOf('k'), { turns }, null, ctxOf());
      const flowCount = turns.reduce((n, t) => n + retries(t.steps.filter((s) => s.kind === 'tool')).length, 0);
      assert.strictEqual(flowCount, 2);
      assert.strictEqual(rec.waste.retry.length, flowCount, 'stats and flow agree');
      assert.deepStrictEqual(rec.waste.retry.map((x) => x.l), [1, 4]);
    },
  },
  {
    id: 'S3-30', change: 20, defects: ['D30'], desc: 'stats: side requests from the bodies are added to the totals by query_source; a session without bodies is flagged',
    async run(h) {
      const sessions = [{ entry: entryOf('proj/s-body') }, { entry: entryOf('proj/s-none') }, { entry: entryOf('chat/c1', 'chat') }];
      const bodies = {
        's-body': [
          stepRow('u1'), stepRow('u2'),
          { match: { kind: 'subagent', agentId: 'x' }, query_source: 'agent:custom', usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 5 }, toolSizes: [] },
          sideRow('compact', { input: 100, cacheRead: 9000, cacheWrite: 900, output: 2000 }),
          sideRow('away_summary', { input: 10, cacheRead: 400, cacheWrite: 0, output: 30 }),
          sideRow('away_summary', { input: 10, cacheRead: 500, cacheWrite: 0, output: 40 }),
          sideRow('prompt_suggestion', null), // no usage: counted, never estimated
        ],
      };
      const st = fakeStats(h, sessions, bodies);
      const r = await st.stats({});
      const c = r.ctx;
      assert.strictEqual(c.side.requests, 4);
      assert.strictEqual(c.side.ctx, 10000 + 410 + 510);
      assert.strictEqual(c.side.out, 2070);
      assert.strictEqual(c.side.noUsage, 1);
      assert.strictEqual(c.side.sessions, 1);
      const by = Object.fromEntries(c.side.bySource.map((x) => [x.source, x]));
      assert.deepStrictEqual(by.compact, { source: 'compact', requests: 1, ctx: 10000, out: 2000 });
      assert.deepStrictEqual(by.away_summary, { source: 'away_summary', requests: 2, ctx: 920, out: 70 });
      assert.deepStrictEqual(by.prompt_suggestion, { source: 'prompt_suggestion', requests: 1, ctx: 0, out: 0 });
      // main thread from the transcripts (3 sessions x 2 requests), plus side requests
      assert.strictEqual(c.requests, 6);
      assert.strictEqual(c.out, 3 * 120);
      assert.deepStrictEqual(c.total, { requests: 6 + 4, ctx: 3 * 4000 + 10920, out: 3 * 120 + 2070 });
      // the code session without bodies is flagged; the claude.ai chat is not (no side requests there)
      assert.strictEqual(c.sideUnknown, 1);
      assert.strictEqual(c.sidePartial, 0, 'bodies match both main-thread requests');
      // per session
      const unk = await st.sessions({ metric: 'side', mode: 'unknown' });
      assert.deepStrictEqual(unk.sessions.map((x) => x.key), ['proj/s-none']);
      const sideRows = await st.sessions({ metric: 'side', item: 'away_summary' });
      assert.deepStrictEqual(sideRows.sessions.map((x) => [x.key, x.value]), [['proj/s-body', 920]]);
      const ctxRows = Object.fromEntries((await st.sessions({ metric: 'ctx' })).sessions.map((x) => [x.key, x]));
      assert.deepStrictEqual(ctxRows['proj/s-body'].side, { requests: 4, ctx: 10920, out: 2070 });
      assert.strictEqual(ctxRows['proj/s-none'].side, null, 'no bodies: side unknown');
      assert.ok(!('side' in ctxRows['chat/c1']), 'chat: no side field');
    },
  },
  {
    id: 'S3-30b', change: 20, defects: ['D30'], desc: 'stats: without any request bodies, every Claude Code session is flagged and totals equal the transcripts',
    async run(h) {
      const { createStats } = h.mod('stats');
      const st = createStats({ scanIndex: async () => [entryOf('q/a'), entryOf('q/b')], getChat: async () => ({ turns: turnsOf() }), summarize: async () => null, getRaw: () => null, sessionStamp: async (e) => 'T-' + e.key });
      const c = (await st.stats({})).ctx;
      assert.strictEqual(c.sideUnknown, 2);
      assert.strictEqual(c.side.requests, 0);
      assert.deepStrictEqual(c.total, { requests: 4, ctx: 8000, out: 240 });
    },
  },
];
