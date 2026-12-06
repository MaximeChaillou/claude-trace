'use strict';
// server.js: session fingerprint (change 7, D28) and labels of messages not typed by the user (change 8, D4, D5).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

/** A Claude Code session on disk: transcript + subagents folder, as scanIndex() describes it. */
function sessionOnDisk(h, name) {
  const dir = h.scratch(name);
  const file = path.join(dir, 'sess.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }) + '\n');
  const subDir = path.join(dir, 'sess', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const sub = path.join(subDir, 'agent-a1.jsonl');
  fs.writeFileSync(sub, '{"type":"user"}\n');
  const st = fs.statSync(file);
  return { entry: { key: 'p/sess', id: 'sess', projectDir: 'p', dir, file, mtimeMs: st.mtimeMs, size: st.size, source: 'code' }, sub, subDir };
}
const steps = (h, R) => h.mod('server').build(R.rows).turns.flatMap((t) => t.steps);

module.exports = [
  {
    id: 'SV-28a', change: 7, defects: ['D28'], desc: 'sessionStamp changes when a subagent file is touched, grows or is added; transcript unchanged',
    async run(h) {
      const { sessionStamp } = h.mod('server');
      assert.strictEqual(typeof sessionStamp, 'function', 'server.js exports sessionStamp');
      const { entry, sub, subDir } = sessionOnDisk(h, 'stamp-sub');
      const s0 = await sessionStamp(entry);
      assert.strictEqual(await sessionStamp(entry), s0, 'stable when nothing changes');
      const later = new Date(Date.now() + 60000);
      fs.utimesSync(sub, later, later);
      const s1 = await sessionStamp(entry);
      assert.notStrictEqual(s1, s0, 'subagent mtime change not seen');
      fs.appendFileSync(sub, '{"type":"assistant"}\n');
      fs.utimesSync(sub, later, later);
      const s2 = await sessionStamp(entry);
      assert.notStrictEqual(s2, s1, 'subagent size change not seen');
      fs.writeFileSync(path.join(subDir, 'agent-a2.meta.json'), '{}');
      fs.utimesSync(path.join(subDir, 'agent-a2.meta.json'), new Date(0), new Date(0));
      assert.notStrictEqual(await sessionStamp(entry), s2, 'new subagent file not seen');
    },
  },
  {
    id: 'SV-28b', change: 7, defects: ['D28'], desc: 'sessionStamp of a Desktop session changes with its metadata file; missing subagents folder is fine',
    async run(h) {
      const { sessionStamp } = h.mod('server');
      const dir = h.scratch('stamp-desktop');
      const file = path.join(dir, 'audit.jsonl');
      fs.writeFileSync(file, '{}\n');
      const metaFile = path.join(dir, 'local_x.json');
      fs.writeFileSync(metaFile, '{"title":"a"}');
      const st = fs.statSync(file);
      const entry = { key: 'd/x', id: 'x', dir, file, mtimeMs: st.mtimeMs, size: st.size, source: 'desktop', metaFile, subDir: path.join(dir, 'nope', 'subagents') };
      const s0 = await sessionStamp(entry);
      fs.writeFileSync(metaFile, '{"title":"a longer title"}');
      assert.notStrictEqual(await sessionStamp(entry), s0, 'Desktop metadata change not seen');
    },
  },
  {
    id: 'SV-03d', change: 8, defects: ['D4'], desc: 'interrupt rows (both variants) are log steps "interrupted", in no source; the turn continues',
    run(h) {
      const R = h.rows();
      R.user('Start the job'); R.text('Started.');
      R.user('[Request interrupted by user for tool use]');
      R.user([{ type: 'text', text: '[Request interrupted by user]' }]);
      R.text('Stopped.');
      const b = h.mod('server').build(R.rows);
      assert.strictEqual(b.turns.filter((t) => t.prompt).length, 1);
      const logs = b.turns.flatMap((t) => t.steps).filter((s) => s.kind === 'log' && s.subtype === 'interrupted');
      assert.strictEqual(logs.length, 2, 'interrupted log steps: ' + logs.length);
      assert.ok(logs.every((s) => s.label === 'Request interrupted by user' && s.uid));
      const sources = h.mod('attribution').attribute(b.turns, { keepText: true });
      assert.ok(!sources.some((S) => /Request interrupted/.test(S.text)), 'interrupt text used as a source');
    },
  },
  {
    id: 'SV-03e', change: 8, defects: ['D4'], desc: 'origins: meta task-notification, coordinator (kind as name), queued task notification, unknown kind counted',
    run(h) {
      const R = h.rows();
      R.user('Start the job'); R.text('Started.');
      R.user('Background task done: id 42', { isMeta: true, origin: { kind: 'task-notification' } });
      R.user('Coordinator says: stop after this step', { isMeta: true, origin: { kind: 'coordinator' } });
      R.user('Who knows what this is', { isMeta: true, origin: { kind: 'martian' } });
      R.rows.push({ type: 'attachment', __line: R.rows.length + 1, uuid: 'q1', attachment: { type: 'queued_command', prompt: '<task-notification><status>completed</status></task-notification>', origin: { kind: 'task-notification' } } });
      R.text('Noted.');
      const b = h.mod('server').build(R.rows);
      const all = b.turns.flatMap((t) => t.steps);
      const by = (m) => all.find((s) => typeof s.text === 'string' && s.text.includes(m));
      assert.strictEqual(by('Background task').label, 'Task notification');
      assert.strictEqual(by('Coordinator says').label, 'Message from another agent · coordinator');
      assert.strictEqual(by('Coordinator says').cat, 'agent');
      assert.strictEqual(by('<status>').label, 'Task notification');
      const u = by('Who knows');
      assert.strictEqual(u.label, 'Origin · martian');
      assert.strictEqual(u.unknownOrigin, true);
      assert.deepStrictEqual(b.info.unknownOrigin, { martian: 1 });
    },
  },
  {
    id: 'SV-05', change: 8, defects: ['D5'], desc: 'an API error answer is not a history source for later entries',
    run(h) {
      const R = h.rows();
      R.user('Run it');
      R.text('API Error: 529 overloaded_error zorblax_ident_77', { row: { isApiErrorMessage: true } });
      R.user('Run zorblax_ident_77 again');
      R.toolUse('t1', 'Bash', { command: 'run zorblax_ident_77' });
      R.toolResult('t1', 'ok');
      R.text('Done.');
      const b = h.mod('server').build(R.rows);
      const sources = h.mod('attribution').attribute(b.turns, { keepText: true });
      assert.ok(!sources.some((S) => S.cat === 'history' && /API Error/.test(S.text)), 'API error text is a history source');
      assert.ok(steps(h, R).some((s) => s.kind === 'text' && s.text === 'Done.' && s.final));
    },
  },
];
