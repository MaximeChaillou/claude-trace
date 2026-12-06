const { A, J, reply } = require('./harness');
const mkTurns = (n) => { let l = 0; const ts = []; for (let i = 1; i <= n; i++) ts.push({ index: i, prompt: { text: 'Question ' + i + ' about retries', line: ++l, human: true }, steps: [{ kind: 'tool', cat: 'tool', name: 'Bash', input: { command: 'c' + i }, result: 'output number ' + i, line: ++l, resultLine: ++l }, { kind: 'text', final: true, text: 'Les appels sont relancés trois fois avant abandon complet. Réponse ' + i + ' terminée ici.', line: ++l }] }); return ts; };
const extra = [{ cat: 'tooldef', label: 'Tool description · Bash', part: 'rawtool', text: 'Failed calls are retried three times before giving up (appels relancés).', turn: 1, sid: 'req:1', line: 1, order: 1, static: true }];
(async () => {
  let turns = mkTurns(1); let src = A.attribute(turns, { keepText: true, extraSources: extra });
  const step = turns[0].steps[1];
  reply({ sentences: [{ n: 1, origin: 'context', chunk: 'S1.1', quote: 'retried three times before giving up', relation: 'translation', confidence: 'high' }] });
  const out = await J.judge('cache-test', step, 1, src, { model: 'haiku', force: true });
  console.log('first run: span.src =', out.spans[0].src, '->', src[out.spans[0].src].label);
  turns = mkTurns(2); src = A.attribute(turns, { keepText: true, extraSources: extra });
  const c = J.readCache('cache-test', turns[0].steps[1], 'haiku');
  console.log('session grew by one entry, cache hit =', !!c, '| same span.src =', c.spans[0].src, 'now ->', src[c.spans[0].src].label, '| cat =', src[c.spans[0].src].cat);
})();
