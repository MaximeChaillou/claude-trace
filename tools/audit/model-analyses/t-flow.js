'use strict';
const { A, J, F, P, reply, capture } = require('./harness');
const log = (...a) => console.log(...a);
let L = 0; const ln = () => ++L;
const tool = (name, input, result, extra) => { const l = ln(); return Object.assign({ kind: 'tool', cat: 'tool', name, input, result, line: l, resultLine: ln() }, extra || {}); };
const prep = (turns) => { const src = A.attribute(turns, { keepText: true }); F.staticLinks(turns, src); return src; };
const V = (r, sid) => r[sid] && (r[sid].verdict + (r[sid].corrected ? ' [code: ' + r[sid].corrected + ']' : '') + (r[sid].doubt ? ' [doubt]' : ''));

// ---- J7: 50,000-char result, useful line in the middle
L = 0;
const filler = (n) => Array.from({ length: n }, (_, i) => 'log line ' + i + ' nothing to see here').join('\n');
const key = 'FATAL: connection pool exhausted because max_conn is set to seven';
const big = filler(700) + '\n' + key + '\n' + filler(700);
let turns = [{ index: 1, prompt: { text: 'Why does it crash?', line: ln(), human: true }, steps: [
  tool('Bash', { command: 'cat app.log' }, big),
  { kind: 'text', final: true, text: 'The pool runs out of connections since the limit is too small.', line: ln() } ] }];
prep(turns);
let items = F.digestTurn(turns[0]);
const e1 = items.find((x) => x.id === 'E1');
log('J7 result length =', big.length, '| digest body length =', e1.body.length, '| key line in digest =', e1.body.includes(key));
let r = F.resolve(items, { steps: [
  { id: 'E1', uses: [{ id: 'P', kind: 'decision', quote: 'Why does it crash' }], verdict: 'served', why: 'x', same_as: null },
  { id: 'E2', uses: [{ id: 'E1', kind: 'content', quote: key }], verdict: null, why: null, same_as: null } ] }, turns[0].steps, []);
log('J7 correct link + correct quote from the middle: link conf =', r[2].uses[0].conf, '| E1 verdict =', V(r, 1), '| exactUses on answer =', JSON.stringify(turns[0].steps[1].exactUses || null));

// context item: 6,000-char CLAUDE.md, instruction in the middle
L = 0;
const rule = 'Always answer in French and never use emojis in commit messages';
const md = 'Project notes. '.repeat(150) + rule + '. ' + 'More notes. '.repeat(150);
turns = [{ index: 1, prompt: { text: 'Commit the change', line: ln(), human: true }, steps: [
  { kind: 'context', cat: 'memory', label: 'CLAUDE.md', text: md, line: ln() },
  tool('Bash', { command: 'git commit -m "corrige le bug"' }, '[main abc1234] corrige le bug'),
  { kind: 'text', final: true, text: 'C\'est fait, le correctif est enregistré.', line: ln() } ] }];
prep(turns); items = F.digestTurn(turns[0]);
log('J8 CLAUDE.md length =', md.length, '| digest body =', items[1].body.length, '| obeyed rule visible to the flow model =', items[1].body.includes(rule), '| exactUses pointing at it =', turns[0].steps.some((s) => (s.exactUses || []).some((u) => u.sid === 1)));
r = F.resolve(items, { steps: [
  { id: 'E1', uses: [], verdict: 'served', why: 'answer is in French as instructed', same_as: null },
  { id: 'E2', uses: [{ id: 'E1', kind: 'decision', quote: rule }], verdict: 'action', why: 'x', same_as: null },
  { id: 'E3', uses: [{ id: 'E1', kind: 'decision', quote: rule }], verdict: null, why: null, same_as: null } ] }, turns[0].steps, []);
log('J8 model says served + quotes the rule exactly: link conf =', r[2].uses[0].conf, '| E1 verdict =', V(r, 1));

// ---- J9: sibling calls of one assistant message
L = 0;
turns = [{ index: 1, prompt: { text: 'Inspect the config', line: ln(), human: true }, steps: [
  { kind: 'tool', cat: 'tool', name: 'Bash', input: { command: 'ls conf/' }, result: 'conf/production-eu-west.yaml\nconf/staging.yaml', line: 2, resultLine: 4, msg: 'msg_A' },
  { kind: 'tool', cat: 'tool', name: 'Read', input: { file_path: 'conf/production-eu-west.yaml' }, result: 'replicas: 3', line: 3, resultLine: 5, msg: 'msg_A' },
  { kind: 'text', final: true, text: 'Three replicas are configured.', line: 6 } ] }];
prep(turns); items = F.digestTurn(turns[0]);
r = F.resolve(items, { steps: [
  { id: 'E1', uses: [], verdict: 'no_effect', why: 'x', same_as: null },
  { id: 'E2', uses: [{ id: 'E1', kind: 'arguments', quote: 'conf/production-eu-west.yaml' }], verdict: 'served', why: 'x', same_as: null },
  { id: 'E3', uses: [{ id: 'E2', kind: 'content', quote: 'replicas: 3' }], verdict: null, why: null, same_as: null } ] }, turns[0].steps, []);
log('J9 sibling (same msg, call line 3 < sibling result line 4): link kept =', r[2].uses.length === 1, 'conf =', r[2].uses[0] && r[2].uses[0].conf, '| E1:', V(r, 1), '| exactUses(E2) =', JSON.stringify(turns[0].steps[1].exactUses || null), '(attribution uses result order: not a source)');

// ---- J11 and neighbours
L = 0;
turns = [{ index: 1, prompt: { text: 'Find the handler', line: ln(), human: true }, steps: [
  tool('Grep', { pattern: 'handleUpload' }, 'src/upload_handler.js:12: function handleUpload(req)\nsrc/legacy_upload.js:3: // handleUpload moved'),
  tool('Read', { file_path: 'src/upload_handler.js' }, 'function handleUpload(req) { return store(req.body); }'),
  { kind: 'text', final: true, text: 'handleUpload lives in src/upload_handler.js and stores the body.', line: ln() } ] }];
prep(turns); items = F.digestTurn(turns[0]);
log('J11 exactUses: E2 =', JSON.stringify(turns[0].steps[1].exactUses || null), '| E3 =', JSON.stringify(turns[0].steps[2].exactUses || null));
r = F.resolve(items, { steps: [
  { id: 'E1', uses: [], verdict: 'served', why: 'x', same_as: null }, { id: 'E2', uses: [], verdict: 'served', why: 'x', same_as: null }, { id: 'E3', uses: [], verdict: null, why: null, same_as: null } ] }, turns[0].steps, []);
log('J11 "served", zero model links at all: E1 =', V(r, 1), '| E2 =', V(r, 2));
// a quote taken from the ARGUMENTS of the cited call "verifies" a dependency on its RESULT; 2-token quote; flips no_effect
r = F.resolve(items, { steps: [
  { id: 'E1', uses: [], verdict: 'no_effect', why: 'x', same_as: null },
  { id: 'E2', uses: [{ id: 'E1', kind: 'arguments', quote: 'arguments: {"pattern"' }], verdict: 'no_effect', why: 'x', same_as: null },
  { id: 'E3', uses: [{ id: 'E2', kind: 'content', quote: 'result (54' }], verdict: null, why: null, same_as: null } ] }, turns[0].steps, []);
log('M quote from digest scaffolding ("arguments: {pattern" / "result (54"): conf =', r[2].uses[0].conf, r[3].uses[0].conf, '| E1 =', V(r, 1), '| E2 =', V(r, 2));
// dedup keeps the first (unverified) quote and drops a later verified one for the same source
r = F.resolve(items, { steps: [
  { id: 'E1', uses: [], verdict: 'served', why: 'x', same_as: null },
  { id: 'E2', uses: [{ id: 'E1', kind: 'decision', quote: 'the grep showed the file' }, { id: 'E1', kind: 'arguments', quote: 'src/upload_handler.js:12: function handleUpload(req)' }], verdict: 'action', why: 'x', same_as: null } ] }, [turns[0].steps[0], Object.assign({}, turns[0].steps[1], { exactUses: undefined })], []);
log('M dedup: uses kept =', r[2].uses.length, 'conf =', r[2].uses[0].conf, '| E1 =', V(r, 1));
// verdict given to a non-result step / unknown ids / steps the model skipped
r = F.resolve(items, { steps: [{ id: 'E2', uses: [{ id: 'E99', kind: 'content', quote: 'x y z' }, { id: 'E3', kind: 'content', quote: 'handleUpload lives' }], verdict: 'served', why: 'x', same_as: null }] }, turns[0].steps, []);
log('M unknown/forward ids silently dropped: uses =', r[2].uses.length, '| steps with no model answer present in output =', Object.keys(r).length, 'of', items.length - 1);

// ---- crossResolve: partial (>=5-token run) quote from a later entry flips no_effect, labelled "quote verified"
L = 0;
const t1 = { index: 1, prompt: { text: 'List deps', line: ln(), human: true }, steps: [tool('Bash', { command: 'npm ls' }, 'express 4.18.2 is installed and lodash 4.17.21 is installed and deduped everywhere'), { kind: 'text', final: true, text: 'Done.', line: ln() }] };
const t2 = { index: 2, prompt: { text: 'Upgrade express', line: ln(), human: true }, steps: [tool('Bash', { command: 'npm i express@5' }, 'added 1 package'), { kind: 'text', final: true, text: 'Upgraded.', line: ln() }] };
turns = [t1, t2]; prep(turns);
t1.flow = { steps: F.resolve(F.digestTurn(t1), { steps: [{ id: 'E1', uses: [], verdict: 'no_effect', why: 'x', same_as: null }] }, t1.steps, []) };
const prior = F.priorItems(turns, t2);
t2.flow = { steps: F.resolve(F.digestTurn(t2), { steps: [{ id: 'E3', uses: [{ id: 'E1', kind: 'decision', quote: 'express 4.18.2 is installed and it is old' }], verdict: 'action', why: 'x', same_as: null }] }, t2.steps, prior) };
F.crossResolve(turns);
log('crossResolve: prior items =', prior.map((p) => p.id).join(','), '| link conf =', t2.flow.steps[3].uses[0] && t2.flow.steps[3].uses[0].conf, '| E1 =', V(t1.flow.steps, 1));

// ---- priorItems is lexical too (EN result, FR follow-up entry)
L = 0;
const u1 = { index: 1, prompt: { text: 'Check', line: ln(), human: true }, steps: [tool('Bash', { command: 'run' }, 'The warranty covers water damage for two years; customers must keep the receipt.'), { kind: 'text', final: true, text: 'Ok.', line: ln() }] };
const u2 = { index: 2, prompt: { text: 'Rédige un courriel sur la garantie dégâts des eaux', line: ln(), human: true }, steps: [{ kind: 'text', final: true, text: 'Voici le courriel: la garantie couvre les dégâts des eaux pendant deux ans.', line: ln() }] };
prep([u1, u2]);
log('priorItems EN result for FR entry: picked ids =', F.priorItems([u1, u2], u2).map((p) => p.id + ':' + p.head.split(' ')[0]).join(', '));

// ---- J1c2: saturated budget, the true EN source shares one low-idf cognate only
const frNoise = (i) => ('La configuration ' + i + ' de la garantie mentionne les clients, le ticket, la panne et les jours dans la section ' + i + '. ').repeat(12);
const srcs = [{ idx: 0, line: 1, turn: 1, cat: 'tool', text: 'Configuration note: the warranty covers water damage for two years. Customers must keep the receipt.' }];
for (let i = 0; i < 90; i++) srcs.push({ idx: i + 1, line: i + 2, turn: 1, cat: 'tool', text: frNoise(i) });
const picked = P.selectChunks(srcs, { line: 999 }, 1, 'La configuration de la garantie couvre les dégâts des eaux pendant deux ans. Les clients doivent conserver le ticket.');
log('J1c2 saturated budget: candidates =', srcs.length, '| picked =', picked.length, '| chars =', picked.reduce((n, c) => n + c.text.length, 0), '| true EN source picked =', picked.some((c) => c.S.idx === 0));
