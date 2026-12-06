'use strict';
// Reading the transcript: system rows, compaction, labels, final answers (changes 1, 2, 8).
const assert = require('assert');

const LOG_SUBTYPES = ['turn_duration', 'api_error', 'away_summary', 'informational', 'bridge_status', 'compact_boundary'];

/** A session with one row of each journal subtype, a local_command row and an unknown subtype. */
function journalSession(h) {
  const R = h.rows();
  R.user('Please check the zorblax pipeline status');
  R.toolUse('t1', 'Bash', { command: 'zorblax status' });
  R.toolResult('t1', 'zorblax pipeline healthy');
  LOG_SUBTYPES.forEach((sub) => R.system(sub, 'LOGMARK ' + sub + ' zorblax pipeline quuxfrob healthy status confirmed', sub === 'compact_boundary' ? { compactMetadata: { trigger: 'manual', preTokens: 10 } } : {}));
  R.system('local_command', '<local-command-stdout>LOCALMARK zorblax</local-command-stdout>');
  R.system('mystery_subtype', 'UNKMARK zorblax pipeline quuxfrob healthy status confirmed');
  R.text('The zorblax pipeline is healthy, quuxfrob status confirmed.');
  const b = h.mod('server').build(R.rows);
  const all = b.turns.flatMap((t) => t.steps);
  const byMark = (m) => all.find((s) => typeof s.text === 'string' && s.text.includes(m));
  return { b, all, byMark, compactions: b.info.compactions };
}
const hasMark = (t) => typeof t === 'string' && /LOGMARK|UNKMARK/.test(t);

/** Compaction session: a lost source, a preserved one, the summary, then a post-boundary entry. */
function compactSession(h) {
  const R = h.rows();
  R.user('Investigate the outage');                                                         // 1
  R.toolUse('t1', 'Bash', { command: 'cat outage.log' });                                   // 2
  R.toolResult('t1', 'The storage cluster quorum failed because the heartbeat timed out repeatedly. Nodes lost_ident_5150 and frob_ident_9931 stopped answering.'); // 3
  const keepUse = R.toolUse('t2', 'Read', { file_path: '/srv/conf.yaml' });                // 4
  const keepRes = R.toolResult('t2', 'replicas: kept_ident_4471');                         // 5
  R.text('Outage analysed.');                                                               // 6
  const boundary = R.system('compact_boundary', 'Conversation compacted', { compactMetadata: { trigger: 'auto', preTokens: 5000, preservedMessages: { uuids: [keepUse.uuid, keepRes.uuid] } } }); // 7
  R.user('Summary of the earlier conversation: the node frob_ident_9931 timed out.', { isCompactSummary: true }); // 8
  R.user('Restart the failing nodes');                                                      // 9
  R.toolUse('t3', 'Bash', { command: 'restart lost_ident_5150' });
  R.toolResult('t3', 'restarted');
  R.toolUse('t4', 'Bash', { command: 'scale kept_ident_4471' });
  R.toolResult('t4', 'scaled');
  R.toolUse('t5', 'Bash', { command: 'ping frob_ident_9931' });
  R.toolResult('t5', 'pong');
  R.text('The storage cluster quorum failed because heartbeats timed out repeatedly, so the nodes were restarted.');
  const b = h.mod('server').build(R.rows);
  const sources = h.mod('attribution').attribute(b.turns, { keepText: true, compactions: b.info.compactions });
  const all = b.turns.flatMap((t) => t.steps);
  const tool = (id) => all.find((s) => s.kind === 'tool' && s.id === id);
  const summary = all.find((s) => s.kind === 'context' && typeof s.text === 'string' && s.text.startsWith('Summary of the earlier'));
  return { b, sources, all, tool, summary, boundaryLine: boundary.__line, preserved: new Set([keepUse.uuid, keepRes.uuid]) };
}
const spanSources = (step, sources) => (step.argAttr || []).flatMap((a) => a.spans.map((sp) => sources[sp.src]));

module.exports = [
  {
    id: 'T-01a', change: 1, defects: ['D1'], desc: 'journal system subtypes become kind log; local_command stays context; unknown subtype is log + counted',
    run(h) {
      const { b, byMark } = journalSession(h);
      for (const sub of LOG_SUBTYPES) assert.strictEqual(byMark('LOGMARK ' + sub).kind, 'log', sub + ' should be a log step');
      assert.strictEqual(byMark('LOCALMARK').kind, 'context', 'local_command stays context');
      const u = byMark('UNKMARK');
      assert.strictEqual(u.kind, 'log', 'unknown subtype is a log step');
      assert.strictEqual(u.unknown, true, 'unknown subtype is flagged unknown');
      assert.strictEqual((b.info.unknownSystem || {}).mystery_subtype, 1, 'info.unknownSystem counts it');
    },
  },
  {
    id: 'T-01b', change: 1, defects: ['D1'], desc: 'journal rows are in no source of the attribution registry',
    run(h) {
      const { b, compactions } = journalSession(h);
      const sources = h.mod('attribution').attribute(b.turns, { keepText: true, compactions });
      const bad = sources.filter((S) => hasMark(S.text));
      assert.strictEqual(bad.length, 0, 'sources built from journal rows: ' + bad.map((S) => S.label).join(', '));
    },
  },
  {
    id: 'T-01c', change: 1, defects: ['D1', 'D18'], desc: 'flow.digestTurn yields no item for journal rows',
    run(h) {
      const { b, compactions } = journalSession(h);
      h.mod('attribution').attribute(b.turns, { keepText: true, compactions });
      const F = h.mod('flow');
      const bad = b.turns.flatMap((t) => F.digestTurn(t)).filter((x) => hasMark(x.body));
      assert.strictEqual(bad.length, 0, 'digest items for journal rows: ' + bad.map((x) => x.head).join(', '));
    },
  },
  {
    id: 'T-01d', change: 1, defects: ['D1'], desc: 'the judge never receives a journal row as an excerpt',
    async run(h) {
      const { b, compactions } = journalSession(h);
      const r = await h.judgeRun(b.turns, { sentences: [] }, { attrOpts: { compactions } });
      if (r.error) throw r.error;
      assert.ok(r.calls.length > 0, 'judge called the model');
      assert.ok(!/LOGMARK|UNKMARK/.test(r.prompt), 'journal text found in the judge prompt');
    },
  },
  {
    id: 'T-02a', change: 2, defects: ['D2', 'D3'], desc: 'after compaction: no argument span to a lost source; preserved source allowed; summary wins',
    run(h) {
      const { sources, tool, summary } = compactSession(h);
      const lostSrc = (S) => S && S.sid === tool('t1').sid && S.part === 'result';
      const t3 = spanSources(tool('t3'), sources);
      assert.ok(!t3.some(lostSrc), 'restart lost_ident_5150 is attributed to a pre-boundary result no longer in context');
      const t4 = spanSources(tool('t4'), sources);
      assert.ok(t4.some((S) => S && S.sid === tool('t2').sid), 'preserved result (kept_ident_4471) should stay a source');
      assert.ok(summary, 'compaction summary step exists');
      const t5 = spanSources(tool('t5'), sources);
      assert.ok(t5.length > 0, 'frob_ident_9931 should be attributed');
      assert.ok(t5.every((S) => S.sid === summary.sid), 'frob_ident_9931 should come from the summary, got: ' + t5.map((S) => S.label).join(', '));
      assert.ok(t5.every((S) => S.compactSummary === true), 'summary source carries compactSummary: true');
    },
  },
  {
    id: 'T-02b', change: 2, defects: ['D2'], desc: 'after compaction: the judge gets no excerpt from a non-preserved pre-boundary source',
    async run(h) {
      const { b } = compactSession(h);
      const r = await h.judgeRun(b.turns, { sentences: [] }, { attrOpts: { compactions: b.info.compactions } });
      if (r.error) throw r.error;
      assert.ok(r.calls.length > 0, 'judge called the model');
      // the identifier may appear in the header of a post-boundary call (its arguments); excerpt contents must not carry it
      assert.ok(!h.excerpts(r.prompt).some((e) => /lost_ident_5150/.test(e.text)), 'pre-boundary tool result sent to the judge for a post-boundary answer');
    },
  },
  {
    id: 'T-29', change: 2, defects: ['D2'], desc: 'flow.priorItems stops at the compaction boundary (preserved rows excepted)',
    run(h) {
      const { b, all, preserved, boundaryLine } = compactSession(h);
      const t2 = b.turns.find((t) => t.prompt && t.prompt.text === 'Restart the failing nodes');
      const items = h.mod('flow').priorItems(b.turns, t2);
      const lineOf = (it) => {
        if (typeof it.sid === 'number') { const s = all.find((x) => x.sid === it.sid); return s && { line: s.line, uuid: s.uuid }; }
        const t = b.turns.find((x) => 'P' + x.index === it.sid || x.prompt && x.prompt.sid === it.sid);
        return t && t.prompt && { line: t.prompt.line, uuid: t.prompt.uuid };
      };
      const bad = items.filter((it) => { const x = lineOf(it); return x && x.line < boundaryLine && !preserved.has(x.uuid); });
      assert.strictEqual(bad.length, 0, 'prior items from before the boundary: ' + bad.map((x) => x.id + ' ' + x.head).join(', '));
    },
  },
  {
    id: 'T-03a', change: 8, defects: ['D4'], desc: '<task-notification> row is labelled Task notification, not Local command output',
    run(h) {
      const R = h.rows();
      R.user('Start the job'); R.text('Started.');
      R.user('<task-notification><task-id>abc</task-id><status>completed</status></task-notification>');
      R.text('Noted.');
      const s = h.mod('server').build(R.rows).turns.flatMap((t) => t.steps).find((x) => typeof x.text === 'string' && x.text.includes('task-notification'));
      assert.ok(s, 'task notification step exists');
      assert.notStrictEqual(s.label, 'Local command output');
      assert.strictEqual(s.label, 'Task notification');
    },
  },
  {
    id: 'T-03b', change: 8, defects: ['D4'], desc: 'non-prompt message from another agent (origin peer) is labelled Message from another agent',
    run(h) {
      const R = h.rows();
      R.user('Start the job'); R.text('Started.');
      R.user('Peer report: build green on all targets', { isMeta: true, origin: { kind: 'peer', name: 'builder' } });
      R.text('Noted.');
      const s = h.mod('server').build(R.rows).turns.flatMap((t) => t.steps).find((x) => typeof x.text === 'string' && x.text.includes('Peer report'));
      assert.ok(s, 'peer message step exists');
      assert.notStrictEqual(s.label, 'System reminder');
      assert.ok(String(s.label).startsWith('Message from another agent'), 'label: ' + s.label);
    },
  },
  {
    id: 'T-03c', change: 8, defects: ['D4'], desc: '"[Request interrupted by user]" does not open a new entry',
    run(h) {
      const R = h.rows();
      R.user('Start the job'); R.text('Started.');
      R.user('[Request interrupted by user]');
      R.text('Stopped.');
      const n = h.mod('server').build(R.rows).turns.filter((t) => t.prompt).length;
      assert.strictEqual(n, 1, 'entries: ' + n);
    },
  },
  {
    id: 'T-04', change: 8, defects: ['D5'], desc: 'API error text and <synthetic> text after the last call are not final answers',
    run(h) {
      const R = h.rows();
      R.user('Run it');
      R.toolUse('t1', 'Bash', { command: 'make' });
      R.toolResult('t1', 'ok');
      R.text('API Error: 500 internal server error', { row: { isApiErrorMessage: true } });
      R.user('Again please');
      R.text('No response requested.', { model: '<synthetic>' });
      const all = h.mod('server').build(R.rows).turns.flatMap((t) => t.steps);
      const err = all.find((s) => s.kind === 'text' && s.text.startsWith('API Error'));
      const syn = all.find((s) => s.kind === 'text' && s.text.startsWith('No response'));
      assert.notStrictEqual(err.final, true, 'isApiErrorMessage text marked final');
      assert.notStrictEqual(syn.final, true, '<synthetic> text marked final');
    },
  },
];
