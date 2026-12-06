'use strict';
// Disk compaction of request bodies (change 19): non-setting key values, "create" thread history, verification.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SAFEGUARDS = [{ type: 'dangerous_tool_use', classifier_context: { v: 1, permission_mode: 'auto', rules: { allow: ['Bash(ls)'], deny: [], ask: [] } } }];
const DIAGNOSTICS = { previous_message_id: 'msg_prev_diag' };
const FALLBACKS = 'default';

let seq = 0;
/** A raw folder (index.jsonl + request/response files) under tests/home, raw.js pointed at it. */
function rawFolder(h, name, reqs) {
  const RAW = h.mod('raw');
  h.mod('server'); // configures raw.js at load time: ours must come after
  const dir = h.scratch('raw3-' + name);
  const n = ++seq;
  const ids = [];
  const index = reqs.map((q, i) => {
    const rid = 'req3_' + name + '_' + n + '_' + i;
    ids.push(rid);
    const reqFile = 'r' + i + '.request.json', respFile = rid + '.response.json';
    fs.writeFileSync(path.join(dir, reqFile), JSON.stringify(q));
    fs.writeFileSync(path.join(dir, respFile), JSON.stringify({ id: 'msg3_' + n + '_' + i, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 3 } }));
    return { timestamp: new Date(Date.UTC(2026, 11, 6, 10, 0, i)).toISOString(), session_id: 'sess3-' + name + '-' + n, query_source: 'repl_main_thread', model: 'claude-test', request_id: rid, message_id: 'msg3_' + n + '_' + i, message_uuid: 'uuid-' + rid, request_file: reqFile, response_file: respFile };
  });
  fs.writeFileSync(path.join(dir, 'index.jsonl'), index.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const compactDir = path.join(dir, 'compact');
  RAW.configure({ dirs: [dir], compactDir });
  return { RAW, dir, compactDir, ids };
}
const history = () => [
  { role: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation. Summary: the parser was fixed.' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] },
  { role: 'user', content: [{ type: 'text', text: 'Now run the tests.' }] },
];
const base = (extra) => Object.assign({ model: 'claude-test', max_tokens: 100, system: [{ type: 'text', text: 'You are a test.' }], tools: [{ name: 'Bash', description: 'Runs a command.', input_schema: { type: 'object' } }] }, extra);

module.exports = [
  {
    id: 'R3-01', change: 19, defects: ['D32'], desc: 'compaction then read-back keeps the values of safeguards, diagnostics, fallbacks',
    async run(h) {
      const q = base({ safeguards: SAFEGUARDS, diagnostics: DIAGNOSTICS, fallbacks: FALLBACKS, metadata: { user_id: 'u' }, messages: history() });
      const f = rawFolder(h, 'values', [q]);
      const res = await f.RAW.compactRaw({ remove: true });
      assert.deepStrictEqual(res.errors, [], 'compaction errors');
      assert.strictEqual(res.removed, 1, 'original removed after verification');
      assert.ok(!fs.existsSync(path.join(f.dir, 'r0.request.json')), 'original request file still there');
      const back = await f.RAW.loadRequest(f.ids[0]);
      assert.deepStrictEqual(back.safeguards, SAFEGUARDS, 'safeguards value');
      assert.deepStrictEqual(back.diagnostics, DIAGNOSTICS, 'diagnostics value');
      assert.strictEqual(back.fallbacks, FALLBACKS, 'fallbacks value');
      assert.strictEqual(back.metadata, undefined, 'metadata is not kept');
      const rec = JSON.parse(fs.readFileSync(path.join(f.compactDir, 'requests', f.ids[0] + '.json'), 'utf8'));
      assert.ok(rec.version >= 2, 'record format version bumped (got ' + rec.version + ')');
    },
  },
  {
    id: 'R3-02', change: 19, defects: ['D33'], desc: 'a thread "create" request keeps all its messages after compaction',
    async run(h) {
      const q = base({ thread: { type: 'create' }, messages: history() });
      const f = rawFolder(h, 'create', [q]);
      const res = await f.RAW.compactRaw({ remove: true });
      assert.deepStrictEqual(res.errors, [], 'compaction errors');
      const back = await f.RAW.loadRequest(f.ids[0]);
      assert.deepStrictEqual(back.messages, q.messages, 'messages of the create request');
      const d = await f.RAW.requestDetail(f.ids[0]);
      assert.strictEqual(d.sentContent.dropped, 0, 'no dropped message reported');
      assert.strictEqual(d.compacted, true, 'read from the compacted record');
    },
  },
  {
    id: 'R3-03', change: 19, defects: ['D32'], desc: 'verifyCompacted rejects a record that lost a non-setting key value',
    async run(h) {
      const P = h.privates('raw', ['configure', 'makeRecord', 'verifyCompacted', 'computeParts']);
      const dir = h.scratch('raw3-verify');
      P.configure({ dirs: [dir], compactDir: dir });
      fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'requests'), { recursive: true });
      const q = base({ safeguards: SAFEGUARDS, diagnostics: DIAGNOSTICS, messages: history() });
      const resp = { id: 'msg_v', content: [{ type: 'text', text: 'ok' }] };
      const e = { request_id: 'req_v', record: path.join(dir, 'requests', 'req_v.json') };
      const write = (record, blobs) => {
        for (const b of blobs) fs.writeFileSync(path.join(dir, 'blobs', b.hash + '.json'), b.content);
        const text = JSON.stringify(record);
        fs.writeFileSync(e.record, text);
        return text;
      };
      const good = P.makeRecord(e, q, resp, P.computeParts(q, 0, resp));
      assert.strictEqual(await P.verifyCompacted(e, q, resp, write(good.record, good.blobs)), true, 'intact record verifies');
      const lost = P.makeRecord(e, q, resp, P.computeParts(q, 0, resp));
      delete lost.record.request.extra.safeguards; // as before change 19: only the name stays
      let err = null;
      try { await P.verifyCompacted(e, q, resp, write(lost.record, lost.blobs)); } catch (x) { err = x; }
      assert.ok(err, 'record without the safeguards value passed verification');
      assert.ok(/safeguards/.test(err.message), 'error names the key: ' + err.message);
    },
  },
  {
    id: 'R3-04', change: 19, defects: ['D32', 'D33'], desc: 'a version 1 record (names only, last message only) stays readable',
    async run(h) {
      const f = rawFolder(h, 'legacy', []);
      const rid = 'req3_legacy_old';
      fs.mkdirSync(path.join(f.compactDir, 'requests'), { recursive: true });
      const msg = { role: 'user', content: [{ type: 'text', text: 'last' }] };
      const rec = { format: 'claude-trace-raw-compact', version: 1, compactedAt: '2026-12-01T00:00:00.000Z', index: { request_id: rid, session_id: 's-old', model: 'claude-test' },
        request: { model: 'claude-test', max_tokens: 100, thread: { type: 'create' }, systemHash: null, toolsHash: null, systemMessagesHash: null, messages: [msg], keptAllMessages: false, droppedMessages: 4, otherKeys: ['safeguards'] },
        parts: { sent: { tools: 0, system: 0, systemMsgs: 0, history: 40, toolResults: 0, other: 10, total: 50 }, toolDefs: [], replaces: false, threaded: true, prev: null, usage: null }, response: { content: [] } };
      fs.writeFileSync(path.join(f.compactDir, 'requests', rid + '.json'), JSON.stringify(rec));
      fs.writeFileSync(path.join(f.compactDir, 'index.jsonl'), JSON.stringify({ ...rec.index, record: 'requests/' + rid + '.json' }) + '\n');
      f.RAW.configure({ dirs: [f.dir], compactDir: f.compactDir });
      const back = await f.RAW.loadRequest(rid);
      assert.deepStrictEqual(back.messages, [msg], 'messages of the old record');
      assert.strictEqual(back.safeguards, undefined, 'no value invented for an old record');
      const d = await f.RAW.requestDetail(rid);
      assert.strictEqual(d.sentContent.dropped, 4, 'old record still reports its dropped messages');
    },
  },
];
