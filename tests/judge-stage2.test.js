'use strict';
// The judge, stage 2 (changes 10, 11, 15): cases not covered by judge.test.js.
const assert = require('assert');
const fs = require('fs');

const ref = (text) => ({ $excerptWith: text });
const one = (h, prompt, fn) => { const S = h.steps(); return [S.turn(1, prompt, () => fn(S))]; };
const must = (r) => { if (r.error) throw r.error; assert.ok(r.calls.length > 0, 'the model was not called'); return r; };
const SRC = 'All 40 checks passed in 12 seconds on the staging runner.';
const SRC2 = 'Lint suite: zero warnings reported across the whole repository.';
const ANSWER = 'Les quarante vérifications réussissent en douze secondes. Le lint ne signale aucun avertissement sur le dépôt.';
const ctx = (n, find, quote, extra) => Object.assign({ n, origin: 'context', chunks: [ref(find)], quotes: [quote], relation: 'translation', confidence: 'high' }, extra || {});
const twoTools = (h) => one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, SRC), S.tool('Bash', { command: 'npm run lint' }, SRC2), S.final(ANSWER)]);
function propNames(schema) {
  const out = [];
  (function walk(x) { if (!x || typeof x !== 'object') return; if (x.properties) out.push(...Object.keys(x.properties)); for (const v of Object.values(x)) walk(v); })(schema);
  return out;
}

module.exports = [
  {
    id: 'J2-01', change: 11, defects: ['D11'], desc: 'entailment: all (sentence, excerpt) pairs of one answer in one call; schemas carry no reasoning field',
    async run(h) {
      const r = must(await h.judgeRun(twoTools(h), { sentences: [ctx(1, 'All 40 checks', 'All 40 checks passed in 12 seconds'), ctx(2, 'Lint suite', 'zero warnings reported across the whole repository')] }));
      assert.strictEqual(r.calls.length, 2, 'calls: ' + r.calls.length);
      const second = r.calls[1];
      assert.ok(/All 40 checks/.test(second.stdin) && /Lint suite/.test(second.stdin), 'both pairs not in the entailment call');
      assert.ok(/quarante/.test(second.stdin) && /avertissement/.test(second.stdin), 'both sentences not in the entailment call');
      for (const call of r.calls) {
        const names = propNames(h.stub.schemaOf(call));
        assert.ok(!names.some((n) => /reason|explan|rationale|justif|thought/i.test(n)), 'reasoning field in schema: ' + names.join(','));
      }
    },
  },
  {
    id: 'J2-02', change: 11, defects: ['D11'], desc: 'entailment results are cached: readCache gives them back without any model call',
    async run(h) {
      fs.rmSync(h.judgeCacheDir(), { recursive: true, force: true });
      const r = must(await h.judgeRun(twoTools(h), { sentences: [ctx(1, 'All 40 checks', 'All 40 checks passed in 12 seconds')] }, { chatKey: 'ent-cache', entailment: 'partially' }));
      assert.strictEqual(r.out.spans[0].entailment, 'partially');
      h.stub.reply({});
      const c = h.mod('judge').readCache('ent-cache', r.step, 'haiku', r.sources);
      assert.ok(c, 'cache miss');
      assert.strictEqual(h.stub.calls().length, 0, 'readCache called the model');
      assert.strictEqual(c.spans[0].entailment, 'partially', 'cached entailment = ' + c.spans[0].entailment);
      assert.strictEqual(c.spans[0].verified, false);
    },
  },
  {
    id: 'J2-03', change: 11, defects: ['D11'], desc: '"partially": located quote not verified, high confidence capped to medium',
    async run(h) {
      const r = must(await h.judgeRun(twoTools(h), { sentences: [ctx(1, 'All 40 checks', 'All 40 checks passed in 12 seconds')] }, { entailment: 'partially' }));
      const sp = r.out.spans[0];
      assert.strictEqual(sp.located, true, 'quote should be located');
      assert.strictEqual(sp.verified, false);
      assert.strictEqual(sp.conf, 'medium');
    },
  },
  {
    id: 'J2-04', change: 11, defects: ['D11'], desc: 'entailment answer missing for a pair: entailment null, not verified',
    async run(h) {
      const turns = twoTools(h);
      // second reply: an entailment answer for another item number only
      const r = await h.judgeRun(turns, { queue: [{ sentences: [ctx(1, 'All 40 checks', 'All 40 checks passed in 12 seconds')] }, { items: [{ n: 9, entailment: 'supports' }] }] }, { raw: true });
      if (r.error) throw r.error;
      const sp = r.out.spans[0];
      assert.strictEqual(sp.entailment, null);
      assert.strictEqual(sp.verified, false);
    },
  },
  {
    id: 'J2-05', change: 11, defects: ['D12'], desc: 'summary citations: cites[] with sk each, stored; srcs resolved again on read; a non-summary keeps one excerpt',
    async run(h) {
      fs.rmSync(h.judgeCacheDir(), { recursive: true, force: true });
      const r = must(await h.judgeRun(twoTools(h), { sentences: [
        { n: 1, origin: 'context', chunks: [ref('All 40 checks'), ref('Lint suite')], quotes: ['All 40 checks passed in 12 seconds', 'zero warnings reported across the whole repository'], relation: 'summary', confidence: 'high' },
        { n: 2, origin: 'context', chunks: [ref('Lint suite'), ref('All 40 checks')], quotes: ['zero warnings reported across the whole repository', 'All 40 checks passed in 12 seconds'], relation: 'translation', confidence: 'high' },
      ] }, { chatKey: 'cites' }));
      const [a, b] = r.out.spans;
      assert.strictEqual(a.srcs.length, 2, 'summary srcs = ' + JSON.stringify(a.srcs));
      assert.deepStrictEqual(a.cites.map((c) => c.sk), a.srcs.map((i) => r.sources[i].key));
      assert.ok(a.cites.every((c) => c.found === 'full'));
      assert.strictEqual(a.verified, true);
      assert.strictEqual(b.srcs.length, 1, 'translation srcs = ' + JSON.stringify(b.srcs));
      const stored = JSON.parse(fs.readFileSync(h.listFiles(h.judgeCacheDir())[0], 'utf8'));
      assert.ok(stored.spans.every((s) => !('srcs' in s) && !('src' in s)), 'registry indexes stored');
      const c = h.mod('judge').readCache('cites', r.step, 'haiku', r.sources);
      assert.deepStrictEqual(c.spans[0].srcs, a.srcs);
    },
  },
  {
    id: 'J2-06', change: 10, defects: ['D10'], desc: 'the same file read twice in the entry is sent once; out.candidates counts every excerpt considered',
    async run(h) {
      const file = Array.from({ length: 15 }, (_, i) => '   ' + (i + 1) + '\tconst retries_' + i + ' = computeBackoff(' + i + ');').join('\n');
      const reread = file.replace(/^ {3}(\d+)/gm, (_, n) => '   ' + (Number(n) + 4));
      const r = must(await h.judgeRun(one(h, 'Explain', (S) => [S.tool('Read', { file_path: '/a.js' }, file), S.tool('Read', { file_path: '/a.js' }, reread), S.final('Every retries_3 call goes through computeBackoff before running.')]), { sentences: [] }));
      const ex = h.excerpts(r.prompt);
      assert.strictEqual(ex.filter((e) => /retries_3 /.test(e.text)).length, 1, 'excerpts with the same text: ' + ex.length);
    },
  },
  {
    id: 'J2-07', change: 10, defects: ['D10'], desc: 'selectChunks: coverage fields (sent <= candidates), excerpts of the current entry first when nothing matches',
    run(h) {
      const { selectChunks } = h.privates('judge', ['selectChunks']);
      const srcs = [
        { idx: 0, line: 1, text: 'Ancienne note sans rapport avec la question posée aujourd\'hui.', cat: 'user', turn: 1, key: 'p1#prompt', part: 'prompt' },
        { idx: 1, line: 3, text: 'The warranty covers water damage for two years.', cat: 'tool', turn: 2, key: 't1#result', part: 'result' },
      ];
      const r = selectChunks(srcs, { line: 9 }, 2, ['La garantie couvre les dégâts des eaux pendant deux ans.']);
      assert.ok(Array.isArray(r.candidates) && r.candidates.length === 2, 'candidates: ' + (r.candidates && r.candidates.length));
      assert.ok(r.sent.length <= r.candidates.length);
      assert.ok(r.sent.some((c) => c.S.idx === 1), 'current-entry tool result not sent');
    },
  },
];
