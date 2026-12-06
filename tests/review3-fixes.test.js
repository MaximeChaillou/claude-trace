'use strict';
// Cases added after the stage-3 review.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const stableJson = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, key) => { o[key] = x[key]; return o; }, {}) : x));
const hashOf = (m) => crypto.createHash('sha256').update(stableJson(m)).digest('hex');
const V = '2.1.337';
const at = (i) => new Date(Date.UTC(2026, 11, 6, 11, 0, i)).toISOString();

/** Two requests: ar1 with a shape row and params.metadata, ar2 whose shape row is missing. */
function session(h, name) {
  const dir = h.scratch(name);
  const file = path.join(dir, 'sessr3.jsonl');
  const common = { sessionId: 'sessr3', version: V, cwd: '/x' };
  const u1 = { role: 'user', content: 'First question' };
  const a1 = { id: 'msg_r1', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'First answer.' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 3 } };
  const u2 = { role: 'user', content: 'Second question' };
  const a2 = { id: 'msg_r2', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'Second answer.' }], stop_reason: 'end_turn', usage: { input_tokens: 6, output_tokens: 3 } };
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: at(1), ...common, message: u1 },
    { type: 'api-request-shape', shapeHash: 'S1', version: V, shape: { system: [{ type: 'text', text: 'System RV3SYS' }], tools: [] } },
    { type: 'api-request', id: 'ar1', timestamp: at(2), version: V, querySource: 'repl_main_thread', shapeHash: 'S1', params: { model: 'claude-test', metadata: { user_id: 'account-secret' }, max_tokens: 100 }, thread: { type: 'create' }, keep: 0, tail: [hashOf(u1)] },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: at(3), ...common, requestRef: 'ar1', requestId: 'req_r1', message: a1 },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: at(4), ...common, message: u2 },
    { type: 'api-request', id: 'ar2', timestamp: at(5), version: V, querySource: 'repl_main_thread', shapeHash: 'S-missing', params: { model: 'claude-test' }, thread: { type: 'create' }, keep: 0, tail: [hashOf(u2)] },
    { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: at(6), ...common, requestRef: 'ar2', requestId: 'req_r2', message: a2 },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const st = fs.statSync(file);
  return { key: 'pr3/' + name, id: 'sessr3', projectDir: 'pr3', dir, file, mtimeMs: st.mtimeMs, size: st.size, source: 'code' };
}

module.exports = [
  {
    id: 'RV3-05', change: 16, defects: ['D35'], desc: 'incomplete transcript chain: the request body keeps serving the request; without a body the transcript sources stay',
    run(h) {
      const S = h.mod('server');
      const o = (via, line, text, req) => ({ cat: 'context', label: 'Exact system prompt (request)', part: 'rawsys', text, line, order: line, uid: 'req:' + req, req, via });
      const recorded = new Map([['r1', { complete: false }], ['r2', { complete: false }]]);
      const withBody = S.mergeRequestSources([o(undefined, 4.5, 'P + added tool', 'r1')], [o('transcript', 4.5, 'P', 'r1')], [], recorded);
      assert.deepStrictEqual(withBody.map((x) => [x.via, x.text]), [['raw', 'P + added tool']]);
      const noBody = S.mergeRequestSources([], [o('transcript', 4.5, 'P', 'r2')], [], recorded);
      assert.deepStrictEqual(noBody.map((x) => x.via), ['transcript']);
    },
  },
  {
    id: 'RV3-06', change: 16, defects: ['D35'], desc: 'a request without its shape row is not marked recorded (its body is not dropped) and is counted shapeMissing',
    async run(h) {
      const S = h.mod('server');
      const rec = await S.getChat(session(h, 'r3-06'));
      const chat = JSON.parse(rec.payload);
      assert.strictEqual(chat.requestContext.main.shapeMissing, 1);
      assert.ok(rec.trReq.has('req_r1') && !rec.trReq.has('req_r2'), 'only the request with a shape is recorded');
      const t2 = chat.turns.find((t) => t.calls && t.calls.msg_r2);
      assert.ok(t2 && !t2.calls.msg_r2.req, 'no transcript key for a request without shape');
      const body = { cat: 'context', label: 'Exact system prompt (request)', part: 'rawsys', text: 'B', line: 5.5, order: 5.5, uid: 'req:req_r2', req: 'req_r2' };
      assert.strictEqual(S.mergeRequestSources([body], [], [], rec.trReq).length, 1, 'body source of req_r2 kept');
    },
  },
  {
    id: 'RV3-07', change: 16, defects: [], desc: 'parsed transcript rows are released after loading (only the message hashes are kept)',
    async run(h) {
      const S = h.mod('server');
      const rec = await S.getChat(session(h, 'r3-07'));
      const api = rec.trReq.get('req_r1').api;
      assert.strictEqual(api.lines, null);
      assert.ok(api._lineHashes && api._lineHashes.size > 0);
    },
  },
  {
    id: 'RV3-09', change: 16, defects: [], desc: '/api/request detail from the transcript never carries params.metadata',
    async run(h) {
      const S = h.mod('server');
      const rec = await S.getChat(session(h, 'r3-09'));
      const d = S.transcriptRequestDetail(rec.trReq.get('req_r1'));
      assert.strictEqual(d.settings.max_tokens, 100);
      assert.ok(!('metadata' in d.settings) && !/account-secret/.test(JSON.stringify(d)));
    },
  },
  {
    id: 'RV3-08', change: 20, defects: ['D30'], desc: 'an unmatched main-thread or subagent request body is not counted as a side request',
    run(h) {
      const { sideOf } = h.privates('stats', ['sideOf']);
      const u = { input: 10, output: 2 };
      const r = sideOf([
        { match: { kind: 'none' }, query_source: 'compact', usage: u },
        { match: { kind: 'none' }, query_source: 'repl_main_thread', usage: u },
        { match: { kind: 'none' }, query_source: 'agent:custom', usage: u },
        { match: { kind: 'none' }, query_source: 'agent_summary', usage: u },
        { match: { kind: 'step' }, query_source: 'repl_main_thread', usage: u },
      ]);
      assert.strictEqual(r.requests, 2);
      assert.deepStrictEqual(Object.keys(r.bySource).sort(), ['agent_summary', 'compact']);
      assert.strictEqual(r.unmatchedMain, 2);
      assert.strictEqual(r.mainMatched, 1);
    },
  },
];
