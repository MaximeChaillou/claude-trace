'use strict';
// The judge, stage 1 (changes 2, 5, 7): cases not covered by judge.test.js.
const assert = require('assert');
const fs = require('fs');

const ref = (text) => ({ $excerptWith: text });
const one = (h, prompt, fn) => { const S = h.steps(); return [S.turn(1, prompt, () => fn(S))]; };
const must = (r) => { if (r.error) throw r.error; assert.ok(r.calls.length > 0, 'the model was not called'); return r; };
const SRC = 'All 40 checks passed in 12 seconds on the staging runner.';
// English on purpose: a French answer gets no excerpt until change 10 (D10)
const ANSWER = 'All forty checks passed in twelve seconds on the staging runner.';

module.exports = [
  {
    id: 'JX-01', change: 2, defects: ['D2'], desc: 'after compaction: no excerpt holds the non-preserved pre-boundary result (excerpt bodies, not headers)',
    async run(h) {
      const R = h.rows();
      R.user('Investigate the outage');
      R.toolUse('t1', 'Bash', { command: 'cat outage.log' });
      R.toolResult('t1', 'The storage cluster quorum failed because the heartbeat timed out repeatedly. Nodes lost_ident_5150 stopped answering.');
      const keepUse = R.toolUse('t2', 'Read', { file_path: '/srv/conf.yaml' });
      const keepRes = R.toolResult('t2', 'storage cluster replicas: kept_ident_4471');
      R.text('Outage analysed.');
      R.system('compact_boundary', 'Conversation compacted', { compactMetadata: { trigger: 'auto', preTokens: 5000, preservedMessages: { uuids: [keepUse.uuid, keepRes.uuid] } } });
      R.user('Summary of the earlier conversation: the storage cluster timed out.', { isCompactSummary: true });
      R.user('Restart the failing nodes');
      R.toolUse('t3', 'Bash', { command: 'restart nodes' });
      R.toolResult('t3', 'restarted');
      R.text('The storage cluster quorum failed because heartbeats timed out repeatedly, so the nodes were restarted.');
      const b = h.mod('server').build(R.rows);
      const r = must(await h.judgeRun(b.turns, { sentences: [] }, { attrOpts: { compactions: b.info.compactions } }));
      const ex = h.excerpts(r.prompt);
      assert.ok(!ex.some((e) => /lost_ident_5150/.test(e.text)), 'pre-boundary result sent as an excerpt');
      assert.ok(ex.some((e) => /kept_ident_4471/.test(e.text)), 'preserved result should stay eligible');
    },
  },
  {
    id: 'JX-02', change: 5, defects: ['D12'], desc: 'origin per span: model+high -> model, model+low -> unknown, unknown -> unknown, located context -> context with sk',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, SRC),
        S.final(ANSWER + ' I recommend rerunning the suite tomorrow morning. That should be enough for acceptance testing. The rest depends on the internal network.')]),
      { sentences: [
        { n: 1, origin: 'context', chunk: ref('All 40 checks'), quote: 'All 40 checks passed in 12 seconds', relation: 'translation', confidence: 'high' },
        { n: 2, origin: 'model', chunk: null, quote: null, relation: 'knowledge', confidence: 'high' },
        { n: 3, origin: 'model', chunk: null, quote: null, relation: 'inference', confidence: 'low' },
        { n: 4, origin: 'unknown', chunk: null, quote: null, relation: 'knowledge', confidence: 'medium' },
      ] }));
      const by = (n) => r.out.spans[n - 1];
      assert.strictEqual(r.out.spans.length, 4, 'spans: ' + r.out.spans.length);
      assert.strictEqual(by(1).origin, 'context');
      assert.strictEqual(by(1).verified, true);
      assert.strictEqual(by(1).sk, r.sources[by(1).src].key);
      assert.strictEqual(by(2).origin, 'model');
      assert.strictEqual(by(3).origin, 'unknown', 'model + low confidence');
      assert.strictEqual(by(4).origin, 'unknown');
      for (const n of [2, 3, 4]) assert.strictEqual(by(n).src, -1);
    },
  },
  {
    id: 'JX-03', change: 7, defects: ['D14'], desc: 'cached span whose source key is gone: unresolved, never re-pointed to another source',
    async run(h) {
      fs.rmSync(h.judgeCacheDir(), { recursive: true, force: true });
      const turns = one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, SRC), S.final(ANSWER)]);
      const r = must(await h.judgeRun(turns, { sentences: [{ n: 1, origin: 'context', chunk: ref('All 40 checks'), quote: 'All 40 checks passed in 12 seconds', relation: 'translation', confidence: 'high' }] }, { chatKey: 'gone-key' }));
      const J = h.mod('judge');
      const hit = J.readCache('gone-key', r.step, 'haiku', r.sources);
      assert.ok(hit, 'cache miss with the same registry');
      assert.strictEqual(hit.spans[0].src, r.out.spans[0].src, 'same registry, same source');
      // same texts, but the cited source now has another identity: the key is gone
      const moved = r.sources.map((S) => (S.key === r.out.spans[0].sk ? { ...S, key: 'other#result', uid: 'other' } : S));
      const c = J.readCache('gone-key', r.step, 'haiku', moved);
      assert.ok(c, 'cache miss');
      assert.strictEqual(c.spans[0].src, -1, 'span re-pointed to ' + c.spans[0].src);
      assert.strictEqual(c.spans[0].unresolved, true);
      assert.strictEqual(c.spans[0].origin, 'unknown');
    },
  },
  {
    id: 'JX-04', change: 7, defects: ['D27'], desc: 'entry stores the resolved model and the alias; no registry index on disk; readCache needs the registry',
    async run(h) {
      fs.rmSync(h.judgeCacheDir(), { recursive: true, force: true });
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, SRC), S.final(ANSWER)]),
        { sentences: [{ n: 1, origin: 'context', chunk: ref('All 40 checks'), quote: 'All 40 checks passed in 12 seconds', relation: 'translation', confidence: 'high' }] }, { chatKey: 'model-key' }));
      const files = h.listFiles(h.judgeCacheDir());
      assert.strictEqual(files.length, 1);
      const stored = JSON.parse(fs.readFileSync(files[0], 'utf8'));
      assert.strictEqual(stored.model, 'stub-model', 'resolved model: ' + stored.model);
      assert.strictEqual(stored.alias, 'haiku');
      assert.ok(stored.spans.every((s) => !('src' in s)), 'registry index stored');
      assert.ok(stored.candidates >= stored.chunks && stored.chunks > 0, 'chunks ' + stored.chunks + ' / candidates ' + stored.candidates);
      assert.strictEqual(stored.truncated, 0);
      const J = h.mod('judge');
      assert.strictEqual(J.readCache('model-key', r.step, 'haiku'), null, 'read without a registry');
      assert.strictEqual(J.readCache.file('model-key', r.step, 'haiku', r.sources), files[0]);
    },
  },
  {
    id: 'JX-05', change: 5, defects: ['D11'], desc: 'mangled quote: the tolerated common run must itself carry 3 content words',
    run(h) {
      const J = h.mod('judge');
      const ch = { text: 'It is in the of the to the and of the a test.', so: 0 };
      assert.strictEqual(J.locate('so it is in the of the to the xyz', ch), null, 'stop-word run accepted');
      const ch2 = { text: 'The deployment failed because the quota was exceeded yesterday.', so: 0 };
      const l = J.locate('deployment failed because the quota was exceeded today', ch2);
      assert.ok(l && l.partial, 'content-rich run should be located as partial');
    },
  },
];
