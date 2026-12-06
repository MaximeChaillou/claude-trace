'use strict';
// The judge (changes 5, 7, 10, 11, 15). Built from tools/audit/model-analyses/t-judge.js and t-cache.js.
const assert = require('assert');
const fs = require('fs');

const ref = (text) => ({ $excerptWith: text });
/** One entry: the steps are built by fn(S) where S = h.steps(). */
const one = (h, prompt, fn) => { const S = h.steps(); return [S.turn(1, prompt, () => fn(S))]; };
/** First property named `name` with an enum, anywhere in a JSON schema. */
function enumOf(schema, name) {
  let found = null;
  (function walk(x) {
    if (found || !x || typeof x !== 'object') return;
    if (x.properties && x.properties[name] && Array.isArray(x.properties[name].enum)) { found = x.properties[name].enum; return; }
    for (const v of Object.values(x)) walk(v);
  })(schema);
  return found;
}
function propOf(schema, name) {
  let found = null;
  (function walk(x) {
    if (found || !x || typeof x !== 'object') return;
    if (x.properties && x.properties[name]) { found = x.properties[name]; return; }
    for (const v of Object.values(x)) walk(v);
  })(schema);
  return found;
}
const must = (r) => { if (r.error) throw r.error; assert.ok(r.calls.length > 0, 'the model was not called'); return r; };

const EN = 'The warranty covers water damage for two years. Customers must keep the receipt and send the device back within thirty days of the failure.';
const FR = 'La garantie couvre les dégâts des eaux pendant deux ans. Les clients doivent conserver le ticket et renvoyer l\'appareil sous trente jours après la panne.';

module.exports = [
  {
    id: 'J-09a', change: 10, defects: ['D10'], desc: 'French answer from an English prose source: the source excerpt is sent',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Que dit la politique ?', (S) => [S.tool('Read', { file_path: '/tmp/policy.txt' }, EN), S.final(FR)]), { sentences: [] }));
      assert.ok(/water damage/.test(r.prompt), 'English source not in the prompt (' + h.excerpts(r.prompt).length + ' excerpts)');
    },
  },
  {
    id: 'J-09b', change: 10, defects: ['D10'], desc: 'technical English source, identifiers translated away: excerpt still sent',
    async run(h) {
      const EN2 = 'Function parseConfig in src/config.js throws a TypeError when the timeout field is missing. Default retry count is 3.';
      const FR2 = 'La fonction lève une exception quand le champ de délai est absent. Le nombre de tentatives par défaut vaut trois.';
      const r = must(await h.judgeRun(one(h, 'Explique', (S) => [S.tool('Read', { file_path: 'src/config.js' }, EN2), S.final(FR2)]), { sentences: [] }));
      assert.ok(/parseConfig/.test(r.prompt), 'technical source not in the prompt');
    },
  },
  {
    id: 'J-09c', change: 10, defects: ['D10'], desc: 'saturated budget (J1c): the true English source is selected over 90 French noise results',
    async run(h) {
      const frNoise = (i) => ('Le rapport ' + i + ' indique que la garantie, les clients, le ticket, la panne et les jours sont mentionnés dans la section ' + i + '. ').repeat(12);
      // longer than what the noise leaves of the budget: it must be chosen, not slipped into the leftover
      const EN3 = 'The warranty covers water damage for two years (see document garantie-2024). Customers must keep the receipt. ' + 'This applies to every device sold in stores or online, refurbished units, accessories and spare parts bought from authorized resellers in any region. '.repeat(3);
      const r = must(await h.judgeRun(one(h, 'Que dit la politique ?', (S) => { const s = [S.tool('Read', { file_path: '/tmp/policy.txt' }, EN3)]; for (let i = 0; i < 90; i++) s.push(S.tool('Grep', { pattern: 'x' + i }, frNoise(i))); s.push(S.final(FR)); return s; }), { sentences: [] }));
      assert.ok(/water damage/.test(r.prompt), 'true source not selected');
    },
  },
  {
    id: 'J-09d', change: 10, defects: ['D10'], desc: 'saturated budget (J1c2): source sharing one low-idf cognate is selected',
    async run(h) {
      const frNoise = (i) => ('La configuration ' + i + ' de la garantie mentionne les clients, le ticket, la panne et les jours dans la section ' + i + '. ').repeat(12);
      const answer = 'La configuration de la garantie couvre les dégâts des eaux pendant deux ans. Les clients doivent conserver le ticket.';
      const r = must(await h.judgeRun(one(h, 'Résume', (S) => { const s = [S.tool('Read', { file_path: '/n' }, 'Configuration note: the warranty covers water damage for two years. Customers must keep the receipt.')]; for (let i = 0; i < 90; i++) s.push(S.tool('Grep', { pattern: 'c' + i }, frNoise(i))); s.push(S.final(answer)); return s; }), { sentences: [] }));
      assert.ok(/water damage/.test(r.prompt), 'true source not selected');
    },
  },
  {
    id: 'J-09e', change: 10, defects: ['D10'], desc: 'starved sentence (J1d): its sole source is in the prompt',
    async run(h) {
      // 59 sentences with rarer words than the certificate sentence, each backed by one 1,200-char result:
      // ranked on the whole answer, those results fill the 60,000-char budget exactly
      const ids = (i) => ['alpha', 'beta', 'gamma', 'delta'].map((w) => w + i);
      const A1 = Array.from({ length: 59 }, (_, i) => 'Le module ' + ids(i).join(' ') + ' gère la synchronisation.').join(' ');
      const noise = (i) => (ids(i).reverse().join(' ') + ' . ' + 'Synchronisation des commandes et des factures clients. '.repeat(30)).slice(0, 1200);
      const B1 = 'Le certificat expire le douze mars.';
      const r = must(await h.judgeRun(one(h, 'Résume', (S) => { const s = [S.tool('Read', { file_path: '/b' }, 'Certificat TLS: expiration douze mars prochain. ' + 'Issued by the internal authority for the public gateway, renewed by the operations team through the usual change process. '.repeat(4))]; for (let i = 0; i < 59; i++) s.push(S.tool('Grep', { pattern: 'a' + i }, noise(i))); s.push(S.final(B1 + ' ' + A1)); return s; }), { sentences: [] }));
      assert.ok(/Certificat TLS/.test(r.prompt), 'sole source of the certificate sentence not sent (' + h.excerpts(r.prompt).length + ' excerpts)');
    },
  },
  {
    id: 'J-10', change: 10, defects: ['D16'], desc: 'quote straddling the 1,200-char boundary is located in full in one chunk; chunks overlap >= 200 chars',
    run(h) {
      const { selectChunks } = h.privates('judge', ['selectChunks']);
      const J = h.mod('judge');
      const long = 'alpha beta gamma delta '.repeat(51) + 'the deployment failed because the quota was exceeded yesterday evening ' + 'omega '.repeat(100);
      const q = 'the deployment failed because the quota was exceeded yesterday evening';
      const srcs = [{ idx: 0, line: 1, text: long, cat: 'tool', turn: 1, key: 's0#result', part: 'result', sid: 1, uid: 's0' }];
      const { candidates, sent } = h.chunkLists(selectChunks(srcs, { line: 5 }, 1, 'The deployment failed because the quota was exceeded yesterday evening, alpha and omega.'));
      const all = candidates.length >= sent.length ? candidates : sent;
      assert.ok(all.some((c) => { const l = J.locate(q, c); return l && !l.partial; }), 'quote not located in full in any chunk (' + all.length + ' chunks)');
      const mine = all.filter((c) => c.S.idx === 0).sort((a, b) => a.so - b.so);
      assert.ok(mine.length >= 2, 'source cut into ' + mine.length + ' chunk(s)');
      for (let i = 1; i < mine.length; i++) {
        const ov = mine[i - 1].so + mine[i - 1].text.length - mine[i].so;
        assert.ok(ov >= 200, 'overlap between chunks ' + (i - 1) + ' and ' + i + ' = ' + ov);
      }
    },
  },
  {
    id: 'J-11a', change: 5, defects: ['D11'], desc: 'locate rejects quotes under 5 tokens or under 3 content words',
    run(h) {
      const J = h.mod('judge');
      const ch = { text: 'Build finished. All of the tests passed on the second attempt after cache reset.', so: 0 };
      assert.ok(J.locate('tests passed on the second attempt', ch), 'control: a 6-token quote must be located');
      assert.strictEqual(J.locate('of the', ch), null, '"of the" located');
      assert.strictEqual(J.locate('tests passed on second', ch), null, '4-token quote located');
      assert.strictEqual(J.locate('the tests passed on the', ch), null, '5 tokens with 2 content words located');
    },
  },
  {
    id: 'J-11b', change: 5, defects: ['D11'], desc: 'end to end: quote "of the" on a contradicting sentence is not verified',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, 'Run 1: 3 of the 40 checks failed. Run 2 aborted.'), S.final('Toutes les vérifications réussissent désormais sans erreur. Run terminé, checks conformes.')]),
        { sentences: [{ n: 1, origin: 'context', chunk: ref('checks failed'), quote: 'of the', relation: 'summary', confidence: 'high' }] }));
      assert.ok(r.out.spans.length > 0, 'no span');
      assert.notStrictEqual(r.out.spans[0].verified, true, 'verified on "of the"');
    },
  },
  {
    id: 'J-12a', change: 11, defects: ['D11'], desc: 'entailment pass "supports": verified, span.entailment = supports',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, 'All 40 checks passed in 12 seconds on the staging runner.'), S.final('Les quarante vérifications réussissent en douze secondes.')]),
        { sentences: [{ n: 1, origin: 'context', chunk: ref('All 40 checks'), quote: 'All 40 checks passed in 12 seconds', relation: 'translation', confidence: 'high' }] }, { entailment: 'supports' }));
      const sp = r.out.spans[0];
      assert.ok(sp, 'no span');
      assert.strictEqual(r.calls.length >= 2, true, 'no entailment call (calls: ' + r.calls.length + ')');
      assert.strictEqual(sp.entailment, 'supports', 'span.entailment = ' + sp.entailment);
      assert.strictEqual(sp.verified, true, 'supported, located quote should be verified');
    },
  },
  {
    id: 'J-12b', change: 11, defects: ['D11'], desc: 'entailment pass "contradicts": located quote is not verified, span.entailment = contradicts',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, 'All 40 checks passed in 12 seconds on the staging runner.'), S.final('Les quarante vérifications échouent toutes en douze secondes.')]),
        { sentences: [{ n: 1, origin: 'context', chunk: ref('All 40 checks'), quote: 'All 40 checks passed in 12 seconds', relation: 'translation', confidence: 'high' }] }, { entailment: 'contradicts' }));
      const sp = r.out.spans[0];
      assert.ok(sp, 'no span');
      assert.ok(['supports', 'partially', 'contradicts', 'unrelated'].includes(sp.entailment), 'span.entailment = ' + sp.entailment);
      assert.strictEqual(sp.entailment, 'contradicts');
      assert.notStrictEqual(sp.verified, true, 'contradicted sentence verified');
    },
  },
  {
    id: 'J-12c', change: 11, defects: ['D11', 'D12'], desc: '"summary" may cite up to 3 excerpts: schema has chunks (maxItems <= 3), span.srcs lists them',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, 'Unit suite: 40 checks passed.'), S.tool('Bash', { command: 'npm run lint' }, 'Lint suite: zero warnings reported.'), S.final('Both the unit suite and the lint suite are clean overall.')]),
        { sentences: [{ n: 1, origin: 'context', chunk: ref('Unit suite'), chunks: [ref('Unit suite'), ref('Lint suite')], quote: 'Unit suite: 40 checks passed', quotes: ['Unit suite: 40 checks passed', 'Lint suite: zero warnings reported'], relation: 'summary', confidence: 'high' }] }));
      const p = propOf(r.schema, 'chunks');
      assert.ok(p && [].concat(p.type).includes('array'), 'schema has no `chunks` array');
      assert.ok(p.maxItems != null && p.maxItems <= 3, 'chunks.maxItems = ' + p.maxItems);
      const unit = r.sources.find((S) => S.text && S.text.startsWith('Unit suite')), lint = r.sources.find((S) => S.text && S.text.startsWith('Lint suite'));
      const sp = r.out.spans[0];
      assert.ok(sp && Array.isArray(sp.srcs), 'span.srcs missing');
      assert.ok(sp.srcs.includes(unit.idx) && sp.srcs.includes(lint.idx), 'span.srcs = ' + JSON.stringify(sp.srcs));
    },
  },
  {
    id: 'J-13', change: 5, defects: ['D12'], desc: '--json-schema origin enum includes "unknown"',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'x' }, 'All checks passed on the runner.'), S.final('Les vérifications réussissent sur la machine.')]), { sentences: [] }));
      const e = enumOf(r.schema, 'origin');
      assert.ok(e, 'no origin enum in schema');
      assert.ok(e.includes('unknown'), 'origin enum = ' + JSON.stringify(e));
    },
  },
  {
    id: 'J-14', change: 5, defects: ['D13'], desc: 'unknown chunk id with origin context gives span.origin = unknown',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Status?', (S) => [S.tool('Bash', { command: 'npm test' }, 'All 40 checks passed in 12 seconds on the staging runner.'), S.final('Les quarante vérifications réussissent sur la machine de recette.')]),
        { sentences: [{ n: 1, origin: 'context', chunk: 'S7.3', quote: 'All 40 checks passed in 12 seconds', relation: 'translation', confidence: 'high' }] }));
      const sp = r.out.spans[0];
      assert.ok(sp, 'no span');
      assert.strictEqual(sp.origin, 'unknown', 'span.origin = ' + sp.origin + ' (src ' + sp.src + ', conf ' + sp.conf + ')');
    },
  },
  {
    id: 'J-15', change: 5, defects: ['D15'], desc: '"`long/path.ts` est obsolète et dangereux" is sent to the judge',
    async run(h) {
      const r = await h.judgeRun(one(h, 'Check', (S) => [S.tool('Bash', { command: 'ls' }, 'src/services/billing/invoice-generator.service.ts\nsrc/other.ts'), S.final('`src/services/billing/invoice-generator.service.ts` est obsolète et dangereux. Le reste du dépôt semble correct selon moi.')]),
        { sentences: [{ n: 1, origin: 'model', chunk: null, quote: null, relation: 'knowledge', confidence: 'high' }] });
      if (r.error) throw r.error;
      assert.ok(/obsol/.test(r.prompt || ''), 'the "obsolète" claim was not sent (judged ' + (r.out && r.out.judged) + ' of ' + (r.out && r.out.sentences) + ')');
    },
  },
  {
    id: 'J-16', change: 5, defects: ['D17'], desc: '70 sentences: result reports truncated > 0',
    async run(h) {
      const many = Array.from({ length: 70 }, (_, i) => 'Affirmation numéro ' + i + ' concernant le système étudié.').join('\n');
      const r = must(await h.judgeRun(one(h, 'Go', (S) => [S.tool('Bash', { command: 'x' }, 'système étudié affirmation'), S.final(many)]), { sentences: [] }));
      assert.strictEqual(typeof r.out.truncated, 'number', 'out.truncated missing');
      assert.ok(r.out.truncated > 0, 'out.truncated = ' + r.out.truncated);
    },
  },
  {
    id: 'J-17a', change: 15, defects: [], desc: 'model call: --safe-mode, --disallowedTools mcp__*, no --max-turns',
    async run(h) {
      const r = must(await h.judgeRun(one(h, 'Go', (S) => [S.tool('Bash', { command: 'x' }, 'All checks passed on the runner.'), S.final('Les vérifications réussissent sur la machine.')]), { sentences: [] }));
      const a = r.args;
      assert.ok(a.includes('--safe-mode'), 'no --safe-mode');
      const i = a.findIndex((x) => x === '--disallowedTools' || x.startsWith('--disallowedTools='));
      assert.ok(i >= 0, 'no --disallowedTools');
      const v = a[i].includes('=') ? a[i].split('=').slice(1).join('=') : a[i + 1];
      assert.ok(/mcp__\*/.test(v), '--disallowedTools value: ' + v);
      assert.ok(!a.includes('--max-turns'), '--max-turns still passed');
    },
  },
  {
    id: 'J-17b', change: 15, defects: [], desc: 'subtype success without structured_output: judge rejects (no spans from result text)',
    async run(h) {
      const so = { sentences: [{ n: 1, origin: 'model', chunk: null, quote: null, relation: 'knowledge', confidence: 'high' }] };
      const r = await h.judgeRun(one(h, 'Go', (S) => [S.tool('Bash', { command: 'x' }, 'All checks passed on the runner.'), S.final('Les vérifications réussissent sur la machine.')]),
        { omitStructuredOutput: true, result: 'Here you go: ' + JSON.stringify(so) }, { raw: true });
      assert.ok(r.calls.length > 0, 'the model was not called');
      const spans = r.out && Array.isArray(r.out.spans) ? r.out.spans.length : 0;
      assert.ok(r.error || (r.out && r.out.error), 'judge accepted an answer without structured_output');
      assert.strictEqual(spans, 0, 'spans produced from the result text');
    },
  },
  {
    id: 'J-18', change: 7, defects: ['D14'], desc: 'judge cache survives a grown registry: span resolves to the same source; stored spans carry sk',
    async run(h) {
      const A = h.mod('attribution'), J = h.mod('judge');
      const mkTurns = (n) => { let l = 0; const ts = []; for (let i = 1; i <= n; i++) ts.push({ index: i, prompt: { text: 'Question ' + i + ' about retries', line: ++l, human: true }, steps: [{ kind: 'tool', cat: 'tool', name: 'Bash', input: { command: 'c' + i }, result: 'output number ' + i, line: ++l, resultLine: ++l, uid: 'tool:c' + i }, { kind: 'text', final: true, text: 'Les appels sont relancés trois fois avant abandon complet. Réponse ' + i + ' terminée ici.', line: ++l, uid: 'final' + i }] }); return ts; };
      const extra = [{ cat: 'tooldef', label: 'Tool description · Bash', part: 'rawtool', tool: 'Bash', text: 'Failed calls are retried three times before giving up (appels relancés).', turn: 1, sid: 'req:1', uid: 'req:1', line: 1, order: 1, static: true }];
      fs.rmSync(h.judgeCacheDir(), { recursive: true, force: true });
      let turns = mkTurns(1);
      const src1 = A.attribute(turns, { keepText: true, extraSources: extra });
      h.stub.reply(h.withEntailment({ sentences: [{ n: 1, origin: 'context', chunk: ref('retried three times'), quote: 'Failed calls are retried three times before giving up', relation: 'translation', confidence: 'high' }] }));
      const out = await J.judge('cache-test', turns[0].steps[1], 1, src1, { model: 'haiku', force: true });
      const sp0 = out.spans.find((s) => s.src != null && s.src >= 0);
      assert.ok(sp0, 'first run produced no sourced span');
      assert.strictEqual(src1[sp0.src].label, 'Tool description · Bash', 'first run cites ' + src1[sp0.src].label);
      const files = h.listFiles(h.judgeCacheDir());
      assert.ok(files.length >= 1, 'nothing cached');
      const stored = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))).find((x) => Array.isArray(x.spans));
      const st = stored.spans.find((s) => s.s === sp0.s);
      assert.strictEqual(typeof st.sk, 'string', 'cached span has no sk');
      assert.strictEqual(st.sk, src1[sp0.src].key, 'cached sk = ' + st.sk);
      turns = mkTurns(2);
      const src2 = A.attribute(turns, { keepText: true, extraSources: extra });
      const c = J.readCache('cache-test', turns[0].steps[1], 'haiku', src2);
      assert.ok(c, 'cache miss after the session grew');
      const sp = c.spans.find((s) => s.s === sp0.s);
      assert.ok(src2[sp.src], 'span.src ' + sp.src + ' does not resolve');
      assert.strictEqual(src2[sp.src].label, 'Tool description · Bash', 'cached span now points at ' + src2[sp.src].label);
    },
  },
  {
    id: 'J-19', change: 7, defects: ['D27'], desc: 'judge cache key includes the input sent: different excerpts for the same step, different cache files',
    async run(h) {
      fs.rmSync(h.judgeCacheDir(), { recursive: true, force: true });
      const mk = (policy) => { const S = h.steps(); return [S.turn(1, 'What happens on failure?', () => [S.tool('Read', { file_path: '/policy' }, policy), S.final('Failed calls get retried three times.')])]; };
      for (const p of ['Policy A: every failed call is retried three times, then logged.', 'Policy B: every failed call is retried three times, then dropped.']) {
        const r = must(await h.judgeRun(mk(p), { sentences: [] }, { chatKey: 'key-test' }));
        assert.ok(r.prompt.includes(p), 'excerpt not sent: ' + p);
      }
      const n = h.listFiles(h.judgeCacheDir()).length;
      assert.ok(n >= 2, 'cache files: ' + n + ' (same key for different inputs)');
    },
  },
];
