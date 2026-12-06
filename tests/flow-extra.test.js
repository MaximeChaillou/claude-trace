'use strict';
// Links between steps: extra cases for changes 2, 3, 4, 7 (beyond tests/flow.test.js).
const assert = require('assert');

const prep = (h, turns) => { const src = h.mod('attribution').attribute(turns, { keepText: true }); h.mod('flow').staticLinks(turns, src); return src; };
const step = (id, uses, verdict) => ({ id, uses: uses || [], verdict: verdict === undefined ? null : verdict, why: verdict ? 'x' : null, same_as: null });

function serviceTurn(h, prepend, index) {
  const S = h.steps();
  return S.turn(index || 1, 'Check the service', () => [
    ...(prepend ? [S.tool('Bash', { command: 'date' }, 'Sat Dec  6 10:00:00 UTC 2026', { uid: 'tool:z' })] : []),
    S.tool('Bash', { command: 'systemctl status app' }, 'app.service failed: exit code 3', { uid: 'tool:a' }),
    S.tool('Edit', { file_path: 'app.conf', old_string: 'port=1', new_string: 'port=2' }, 'File edited.', { uid: 'tool:b' }),
    S.final('The service failed; the port was changed.', { uid: 'final' }),
  ]);
}

module.exports = [
  {
    id: 'FX-01', change: 7, defects: ['D26'], desc: 'flow cache: grown entry keeps verdicts of unchanged steps by uid, new step reported missing',
    async run(h) {
      const F = h.mod('flow');
      const chatKey = 'fx-grow-' + Date.now();
      const t1 = serviceTurn(h, false);
      prep(h, [t1]);
      h.stub.reply({ steps: [step('E1', [], 'dead_end'), step('E2', [{ id: 'E1', kind: 'decision', quote: 'app.service failed: exit code 3' }], 'action'), step('E3', [])] });
      await F.analyzeTurn(chatKey, t1, { model: 'opus', force: true, turns: [t1] });
      const same = serviceTurn(h, false);
      prep(h, [same]);
      const c0 = F.readFlow(chatKey, same, 'opus', [same]);
      assert.ok(c0 && c0.missing === 0, 'identical content: full cache hit');
      const t2 = serviceTurn(h, true);
      prep(h, [t2]);
      const c = F.readFlow(chatKey, t2, 'opus', [t2]);
      assert.ok(c, 'anchor fallback: the previous analysis is reused');
      assert.strictEqual(c.missing, 1, 'the new step is still to analyze');
      const a = t2.steps.find((s) => s.uid === 'tool:a'), b = t2.steps.find((s) => s.uid === 'tool:b');
      assert.strictEqual(c.steps[a.sid].verdict, 'dead_end', 'verdict follows the uid');
      assert.strictEqual(c.steps[b.sid].uses[0].sid, a.sid, 'link remapped to the current sid');
      assert.strictEqual(c.steps[b.sid].uses[0].conf, 'high');
    },
  },
  {
    id: 'FX-02', change: 3, defects: ['D18'], desc: 'context items: not processed, listed without verdict, resolve marks them assessable: false',
    async run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t = S.turn(1, 'List files', () => [S.context('Output style', 'Be concise.'), S.tool('Bash', { command: 'ls' }, 'a.txt b.txt'), S.final('Two files.')]);
      prep(h, [t]);
      h.stub.reply({ steps: [] });
      const r = await F.analyzeTurn('fx-ctx-' + Date.now(), t, { model: 'opus', force: true, turns: [t] });
      const prompt = h.stub.calls()[0].stdin;
      const list = prompt.slice(prompt.indexOf('# Steps to process'));
      assert.ok(!/\bE1\b/.test(list), 'context item listed in steps to process');
      assert.ok(/E2 \(verdict expected\)/.test(list), 'tool result expects a verdict');
      assert.strictEqual(r.steps[1].assessable, false);
      assert.strictEqual(r.steps[1].verdict, null);
    },
  },
  {
    id: 'FX-03', change: 4, defects: ['D19', 'D25'], desc: 'quote copied from the arguments of the cited call is unverified; served kept on a copied identifier only',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t = S.turn(1, 'Find it', () => [
        S.tool('Bash', { command: 'find . -name settings_prod.yaml' }, './conf/settings_prod.yaml'),
        S.tool('Read', { file_path: './conf/settings_prod.yaml' }, 'debug: false'),
        S.final('Debug is off.'),
      ]);
      prep(h, [t]);
      const items = F.digestTurn(t);
      const r = F.resolve(items, { steps: [step('E1', [], 'served'), step('E2', [{ id: 'E1', kind: 'arguments', quote: 'find . -name settings_prod.yaml' }], 'served'), step('E3', [{ id: 'E2', kind: 'content', quote: 'debug: false' }])] }, t.steps, []);
      assert.strictEqual(r[2].uses[0].conf, 'low', 'arguments quote verified');
      assert.strictEqual(r[1].verdict, 'served', 'copied path keeps served');
      assert.strictEqual(r[2].verdict, 'served', 'cited by a verified 2-token quote');
    },
  },
  {
    id: 'FX-04', change: 1, defects: ['D1'], desc: 'log steps: no digest item, no resolve entry, ignored when cited',
    run(h) {
      const F = h.mod('flow');
      const S = h.steps();
      const t = S.turn(1, 'Go', () => [
        S.tool('Bash', { command: 'make' }, 'build ok'),
        { kind: 'log', cat: 'context', label: 'System · turn_duration', text: 'Turn took 12 seconds', line: S.ln() },
        S.final('Built.'),
      ]);
      prep(h, [t]);
      const items = F.digestTurn(t);
      assert.ok(!items.some((x) => x.sid === t.steps[1].sid), 'log step digested');
      const r = F.resolve(items, { steps: [step('E3', [{ id: 'E2', kind: 'content', quote: 'Turn took 12 seconds' }])] }, t.steps, []);
      assert.ok(!r[2], 'log step in resolve output');
      assert.strictEqual(r[3].uses.length, 0, 'link to a log step kept');
    },
  },
];
