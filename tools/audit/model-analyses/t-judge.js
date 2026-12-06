'use strict';
const { A, J, P, reply, capture } = require('./harness');
const log = (...a) => console.log(...a);
let L = 0; const ln = () => ++L;
const tool = (name, input, result, extra) => { const l = ln(); return Object.assign({ kind: 'tool', cat: 'tool', name, input, result, line: l, resultLine: ln() }, extra || {}); };
const final = (text) => ({ kind: 'text', final: true, text, line: ln() });
const mk = (prompt, steps) => { L = 0; const p = { text: prompt, line: ln(), human: true }; const st = steps(); return [{ index: 1, prompt: p, steps: st }]; };
const run = async (turns, replyObj, tag) => {
  const sources = A.attribute(turns, { keepText: true });
  const step = turns[turns.length - 1].steps.filter((s) => s.final).pop();
  reply(replyObj || { sentences: [] });
  const out = await J.judge('test-' + tag + '-' + Date.now() + Math.random(), step, turns[turns.length - 1].index, sources, { model: 'haiku', force: true });
  return { out, cap: capture(), sources, step };
};
(async () => {
  // ---- J1a: English prose source, French answer, no shared content word
  const EN = 'The warranty covers water damage for two years. Customers must keep the receipt and send the device back within thirty days of the failure.';
  const FR = 'La garantie couvre les dégâts des eaux pendant deux ans. Les clients doivent conserver le ticket et renvoyer l\'appareil sous trente jours après la panne.';
  let r = await run(mk('Que dit la politique ?', () => [tool('Read', { file_path: '/tmp/policy.txt' }, EN), final(FR)]), { sentences: [{ n: 1, origin: 'model', chunk: null, quote: null, relation: 'knowledge', confidence: 'high' }] }, 'j1a');
  log('J1a prose EN->FR: chunks sent =', r.out.chunks, '| excerpts in prompt =', (r.cap.prompt.match(/<excerpt id=/g) || []).length, '| judged sentences =', r.out.judged, '| span0.src =', r.out.spans[0].src, 'conf =', r.out.spans[0].conf);
  // ---- J1b: technical EN source with identifiers, FR answer, small session
  const EN2 = 'Function parseConfig in src/config.js throws a TypeError when the timeout field is missing. Default retry count is 3.';
  const FR2 = 'La fonction lève une exception quand le champ de délai est absent. Le nombre de tentatives par défaut vaut trois.';
  const FR2b = 'La fonction parseConfig lève une TypeError quand le champ timeout est absent.';
  r = await run(mk('Explique', () => [tool('Read', { file_path: 'src/config.js' }, EN2), final(FR2)]), null, 'j1b');
  log('J1b technical EN->FR, identifiers translated away: chunks =', r.out.chunks);
  r = await run(mk('Explique', () => [tool('Read', { file_path: 'src/config.js' }, EN2), final(FR2b)]), null, 'j1b2');
  log('J1b2 technical EN->FR, identifiers kept: chunks =', r.out.chunks, '(judged', r.out.judged, 'of', r.out.sentences, 'sentences)');
  // ---- J1c: budget competition. One EN source sharing 1 cognate; 120k chars of French results sharing many answer words
  const frNoise = (i) => ('Le rapport ' + i + ' indique que la garantie, les clients, le ticket, la panne et les jours sont mentionnés dans la section ' + i + '. ').repeat(12);
  const EN3 = 'The warranty covers water damage for two years (see document garantie-2024). Customers must keep the receipt.';
  r = await run(mk('Que dit la politique ?', () => { const s = [tool('Read', { file_path: '/tmp/policy.txt' }, EN3)]; for (let i = 0; i < 90; i++) s.push(tool('Grep', { pattern: 'x' + i }, frNoise(i))); s.push(final(FR)); return s; }), null, 'j1c');
  const ids = [...r.cap.prompt.matchAll(/## Source (S\d+) — (\w+)/g)].map((m) => m[2]);
  log('J1c budget: chunks =', r.out.chunks, '| Read(policy) excerpt in prompt =', ids.includes('Read'), '| Grep noise sources in prompt =', ids.filter((x) => x === 'Grep').length);
  // ---- J1d: whole-answer query starves one sentence
  const A1 = Array.from({ length: 30 }, (_, i) => 'Le module alpha' + i + ' gère la synchronisation des commandes et des factures clients.').join(' ');
  const B1 = 'Le certificat expire le douze mars.';
  const bsrc = 'Certificat TLS: expiration douze mars prochain.';
  r = await run(mk('Résume', () => { const s = [tool('Read', { file_path: '/b' }, bsrc)]; for (let i = 0; i < 90; i++) s.push(tool('Grep', { pattern: 'a' + i }, ('Module alpha gère synchronisation commandes factures clients ' + i + '. ').repeat(20))); s.push(final(A1 + ' ' + B1)); return s; }), null, 'j1d');
  log('J1d one sentence (3 shared words, sole source) vs 29 others: its source in prompt =', /Certificat TLS/.test(r.cap.prompt), '| chunks =', r.out.chunks);

  // ---- J2: locate
  const ch = { text: 'Build finished. All of the tests passed on the second attempt after cache reset.', so: 0 };
  log('J2 locate 1 token:', J.locate('tests', ch), '| 2 stop words "of the":', JSON.stringify(J.locate('of the', ch)), '| 2 tokens "tests passed":', JSON.stringify(J.locate('tests passed', ch)));
  log('J2 locate case/accents/punct ignored "ALL OF, THE TÉSTS":', JSON.stringify(J.locate('ALL OF, THE TÉSTS', ch)));
  // end to end: a 2-word quote that does NOT support the sentence
  r = await run(mk('Status?', () => [tool('Bash', { command: 'npm test' }, 'Run 1: 3 of the 40 checks failed. Run 2 aborted.'), final('Toutes les vérifications réussissent désormais sans erreur. Run terminé, checks conformes.')]),
    { sentences: [{ n: 1, origin: 'context', chunk: 'S1.1', quote: 'of the', relation: 'summary', confidence: 'high' }] }, 'j2');
  log('J2 e2e: sentence contradicts source, quote "of the" -> verified =', r.out.spans[0] && r.out.spans[0].verified, 'conf =', r.out.spans[0] && r.out.spans[0].conf, '| chunks =', r.out.chunks);
  // chunk boundary: quote straddling two 1200-char excerpts
  const long = 'alpha beta gamma delta '.repeat(51) + 'the deployment failed because the quota was exceeded yesterday evening ' + 'omega '.repeat(100);
  const srcs = [{ idx: 0, line: 1, text: long, cat: 'tool', turn: 1 }];
  const cks = P.selectChunks(srcs, { line: 5 }, 1, 'deployment failed quota exceeded alpha omega');
  const q = 'the deployment failed because the quota was exceeded yesterday evening';
  log('J2 boundary: source has quote =', long.includes(q), '| chunks =', cks.length, '| chunk lengths =', cks.map((c) => c.text.length).join(','), '| located in any single chunk (full) =', cks.some((c) => { const l = J.locate(q, c); return l && !l.partial; }), '| overlap between chunks =', cks.length > 1 ? cks[0].so + cks[0].text.length - cks[1].so : 0);

  // ---- Missed: invalid chunk id, missing answers, duplicate n, inconsistent origin/relation
  r = await run(mk('Status?', () => [tool('Bash', { command: 'npm test' }, 'All 40 checks passed in 12 seconds on the staging runner.'), final('Les quarante vérifications réussissent. Le lancement a duré douze secondes. Staging runner utilisé pour checks.')]),
    { sentences: [
      { n: 1, origin: 'context', chunk: 'S7.3', quote: 'All 40 checks passed', relation: 'translation', confidence: 'high' }, // hallucinated id
      { n: 3, origin: 'model', chunk: null, quote: null, relation: 'translation', confidence: 'high' }, // inconsistent
      { n: 3, origin: 'context', chunk: 'S1.1', quote: 'staging runner', relation: 'knowledge', confidence: 'high' }, // duplicate + inconsistent
    ] }, 'm1');
  log('M invalid id: judged =', r.out.judged, '| spans =', r.out.spans.length, '|', r.out.spans.map((s) => 'src=' + s.src + ' rel=' + s.relation + ' conf=' + s.conf + ' verified=' + s.verified).join(' ; '));
  log('M sentence 2 has no span (silently unanswered) =', !r.out.spans.some((s) => s.s === J.sentences(r.step.text)[1].s));

  // ---- 0.6 coverage skip
  const t = mk('Check', () => [tool('Bash', { command: 'ls' }, 'src/services/billing/invoice-generator.service.ts\nsrc/other.ts'), final('`src/services/billing/invoice-generator.service.ts` est obsolète et dangereux. Le reste du dépôt semble correct selon moi.')]);
  r = await run(t, { sentences: [{ n: 1, origin: 'model', chunk: null, quote: null, relation: 'knowledge', confidence: 'high' }] }, 'cov');
  log('Coverage skip: sentences =', r.out.sentences, 'judged =', r.out.judged, '| prompt contains the "obsolète" claim =', /obsol/.test(r.cap.prompt), '| exact spans =', r.step.attr.spans.map((s) => s.kind + ':' + s.conf).join(','));

  // ---- J5: 70 sentences
  const many = Array.from({ length: 70 }, (_, i) => 'Affirmation numéro ' + i + ' concernant le système étudié.').join('\n');
  r = await run(mk('Go', () => [tool('Bash', { command: 'x' }, 'système étudié affirmation'), final(many)]), { sentences: [] }, 'j5');
  log('J5: sentences =', r.out.sentences, 'judged =', r.out.judged, '| keys exposing truncation =', Object.keys(r.out).filter((k) => /trunc|cut|skipp|budget/i.test(k)).join(',') || 'none');
  // ---- J4: args
  const a = r.cap.args;
  log('J4 args flags:', a.filter((x) => /^--/.test(x)).join(' '));
  // thinking / tool input / non-final text as sources?
  L = 0;
  const turns = [{ index: 1, prompt: { text: 'Fix it', line: ln(), human: true }, steps: [
    { kind: 'thinking', text: 'The root cause is the stale lockfile in vendor directory.', line: ln() },
    { kind: 'text', text: 'I will rewrite the cache invalidation routine now.', line: ln() },
    tool('Write', { file_path: '/x.js', content: 'function invalidateCache(){ purgeRedisNamespace("orders"); }' }, 'File written.'),
    final('La cause est le lockfile périmé. J\'ai réécrit la routine qui purge l\'espace Redis.') ] }];
  const S = A.attribute(turns, { keepText: true });
  log('Sources registry kinds:', S.map((s) => s.cat + '/' + s.part).join(', '), '| thinking is a source =', S.some((s) => /lockfile/.test(s.text)), '| tool input is a source =', S.some((s) => /purgeRedis/.test(s.text)), '| intermediate text is a source =', S.some((s) => /invalidation/.test(s.text)));
})();
