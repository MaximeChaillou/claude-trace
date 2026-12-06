'use strict';
// server.js stage 3: requests recorded in the transcript (change 16, D35), format layer (change 17),
// per-request fields, subagent meta.json and spilled results (change 18, D34), Desktop Code-tab metadata (change 20, D36).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const stableJson = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, key) => { o[key] = x[key]; return o; }, {}) : x));
const hashOf = (m) => crypto.createHash('sha256').update(stableJson(m)).digest('hex');
const V = '2.1.337';
const at = (i) => new Date(Date.UTC(2026, 11, 6, 10, 0, i)).toISOString();

const SHAPE = {
  system: [
    { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.337' },
    { type: 'text', text: 'You are Claude Code. Exact system marker QWERTYSYS.', cache_control: { type: 'ephemeral', ttl: '1h' } },
  ],
  tools: [{ name: 'Zorblax', description: 'Zorblax tool description marker ZBDESC77', input_schema: { type: 'object', properties: { target: { type: 'string', description: 'Target of zorblax' } } } }],
};
const SYS_MSG = { role: 'system', content: [{ type: 'text', text: 'Mid-conversation system note MIDSYS11' }] };

/** A ≥ 2.1.300 session: api-request trio + requestRef, a spilled result, a subagent linked by its meta.json only, unknown names. */
function session(h, name) {
  const dir = h.scratch(name);
  const file = path.join(dir, 'sess3.jsonl');
  const userMsg = { role: 'user', content: 'Run zorblax on the repo' };
  const asst1 = { id: 'msg_a1', type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: { prompt: 'look around' } }], stop_reason: 'tool_use',
    usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300, output_tokens: 50, output_tokens_details: { thinking_tokens: 42 }, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } },
    diagnostics: { cache_miss_reason: { type: 'tools_changed' } }, context_management: { applied_edits: [] } };
  const resultMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '<persisted-output>\nOutput too large (48.8KB). Full output saved to: /x/sess3/tool-results/t1.txt\n\nPreview (first 2KB):\nabc\n</persisted-output>' }] };
  const asst2 = { id: 'msg_a2', type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'Zorblax done, see QWERTYSYS.' }], stop_reason: 'end_turn',
    usage: { input_tokens: 5, cache_read_input_tokens: 1300, cache_creation_input_tokens: 0, output_tokens: 20, output_tokens_details: { thinking_tokens: 0 }, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } } };
  const common = { sessionId: 'sess3', version: V, cwd: '/x' };
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: at(1), ...common, message: userMsg },
    { type: 'api-request-shape', sessionId: 'sess3', shapeHash: 'S1', timestamp: at(2), version: V, shape: SHAPE },
    { type: 'api-request-blob', sessionId: 'sess3', hash: hashOf(SYS_MSG), message: SYS_MSG },
    { type: 'api-request', sessionId: 'sess3', id: 'ar1', timestamp: at(2), version: V, querySource: 'repl_main_thread', shapeHash: 'S1', params: { model: 'claude-test', output_config: { effort: 'medium' } }, thread: { type: 'create' }, keep: 0, tail: [hashOf(userMsg), hashOf(SYS_MSG)] },
    { type: 'assistant', uuid: 'a1', timestamp: at(3), ...common, requestRef: 'ar1', requestId: 'req_1', requestedModel: 'claude-test', effort: 'medium', perTurnEffort: 'medium', thinkingDisplay: 'omitted', message: asst1 },
    { type: 'user', uuid: 'u2', timestamp: at(4), ...common, message: resultMsg, toolUseResult: { stdout: 'abc', persistedOutputPath: '/x/sess3/tool-results/t1.txt', persistedOutputSize: 50000 } },
    { type: 'api-request', sessionId: 'sess3', id: 'ar2', timestamp: at(5), version: V, querySource: 'repl_main_thread', shapeHash: 'S1', params: { model: 'claude-test' }, thread: { type: 'continue', previous_message_id: 'msg_a1' }, base: 'ar1', keep: 2,
      tail: [hashOf({ role: 'assistant', content: asst1.content }), hashOf({ role: 'user', content: resultMsg.content }), 'f'.repeat(64)] },
    { type: 'assistant', uuid: 'a2', timestamp: at(6), ...common, requestRef: 'ar2', requestId: 'req_2', message: asst2 },
    // a future Claude Code: a new row type and a new assistant block
    { type: 'zz-new-row', timestamp: at(7), sessionId: 'sess3', version: '2.1.999' },
    { type: 'assistant', uuid: 'a3', timestamp: at(8), sessionId: 'sess3', version: '2.1.999', message: { id: 'msg_a3', role: 'assistant', model: 'claude-test', content: [{ type: 'fancy_block', x: 1 }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  // subagent: its own trio; linked to call t1 only through agent-sub1.meta.json (no toolUseResult.agentId)
  const subDir = path.join(dir, 'sess3', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const sp = { role: 'user', content: 'look around' };
  const subRows = [
    { type: 'user', uuid: 's1', timestamp: at(3), sessionId: 'sess3', version: V, isSidechain: true, message: sp },
    { type: 'api-request-shape', shapeHash: 'S2', version: V, shape: { system: [{ type: 'text', text: 'Subagent system SUBSYS5' }], tools: [] } },
    { type: 'api-request', id: 'sr1', version: V, querySource: 'agent:custom', shapeHash: 'S2', params: { model: 'claude-haiku' }, thread: { type: 'create' }, keep: 0, tail: [hashOf(sp)] },
    { type: 'assistant', uuid: 's2', timestamp: at(3), sessionId: 'sess3', version: V, isSidechain: true, requestRef: 'sr1', requestId: 'req_s1', message: { id: 'msg_s1', role: 'assistant', model: 'claude-haiku', content: [{ type: 'text', text: 'Looked.' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } } },
  ];
  fs.writeFileSync(path.join(subDir, 'agent-sub1.jsonl'), subRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(subDir, 'agent-sub1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'look around', toolUseId: 't1', model: 'haiku', spawnDepth: 1, finished: true, extra: { no: 1 } }));
  const st = fs.statSync(file);
  return { key: 'p3/' + name, id: 'sess3', projectDir: 'p3', dir, file, mtimeMs: st.mtimeMs, size: st.size, source: 'code' };
}
async function loaded(h, name) {
  const S = h.mod('server');
  const entry = session(h, name);
  const rec = await S.getChat(entry);
  return { S, entry, rec, chat: JSON.parse(rec.payload) };
}

module.exports = [
  {
    id: 'SV3-16a', change: 16, defects: ['D35'], desc: 'api-request trio + requestRef give "Exact system prompt (request)" and "Tool description" sources without request bodies',
    async run(h) {
      const { rec, chat } = await loaded(h, 's3-16a');
      const sys = rec.fullSources.filter((S) => S.part === 'rawsys');
      const tool = rec.fullSources.filter((S) => S.part === 'rawtool');
      assert.ok(sys.length >= 1, 'no exact system prompt source');
      assert.ok(tool.length >= 1, 'no tool description source');
      const S0 = sys[0];
      assert.strictEqual(S0.label, 'Exact system prompt (request)');
      assert.strictEqual(S0.via, 'transcript');
      assert.strictEqual(S0.uid, 'req:req_1', 'uid built from the API request id, as for request bodies');
      assert.ok(S0.static && S0.cat === 'context');
      assert.ok(/QWERTYSYS/.test(S0.text) && /MIDSYS11/.test(S0.text), 'shape.system and mid-conversation system message expected');
      assert.ok(!/x-anthropic-billing-header/.test(S0.text), 'billing header block kept');
      const T0 = tool.find((S) => S.tool === 'Zorblax');
      assert.ok(T0 && T0.label === 'Tool description · Zorblax' && /ZBDESC77/.test(T0.text) && /Parameter target/.test(T0.text));
      // placed just before the request's first step
      const first = chat.turns.flatMap((t) => t.steps).find((s) => s.msg === 'msg_a1');
      assert.strictEqual(S0.line, first.line - 0.5);
      // one copy per epoch: the second request carries the same prompt, no second source
      assert.strictEqual(sys.filter((S) => /QWERTYSYS/.test(S.text)).length, 1);
      // payload: same fields, via exposed
      assert.ok(chat.sources.some((S) => S.part === 'rawsys' && S.via === 'transcript' && S.req === 'req_1'));
    },
  },
  {
    id: 'SV3-16b', change: 16, defects: ['D35'], desc: 'per-request resolution is counted (unresolved hash never guessed); subagent requests resolved; /api/request detail from the transcript',
    async run(h) {
      const { S, rec, chat } = await loaded(h, 's3-16b');
      const m = chat.requestContext.main;
      assert.strictEqual(chat.requestContext.preferred, 'transcript');
      assert.strictEqual(m.requests, 3, 'three main-thread requests with usage');
      assert.strictEqual(m.withRef, 2);
      assert.strictEqual(m.exact, 2);
      assert.strictEqual(m.chainComplete, 1, 'ar2 has an unresolved tail hash');
      assert.strictEqual(m.tailResolved, 1);
      assert.strictEqual(m.unresolvedHashes, 1);
      assert.strictEqual(chat.requestContext.subagents.exact, 1);
      const t = chat.turns.find((x) => x.calls && x.calls.msg_a1);
      assert.strictEqual(t.calls.msg_a1.req, 'req_1');
      assert.strictEqual(t.calls.msg_a1.exact, true);
      assert.strictEqual(t.calls.msg_a2.chainIncomplete, true);
      const d = S.transcriptRequestDetail(rec.trReq.get('req_1'));
      assert.strictEqual(d.source, 'transcript');
      assert.ok(/QWERTYSYS/.test(d.systemText));
      assert.deepStrictEqual(d.tools.map((x) => x.name), ['Zorblax']);
      assert.strictEqual(d.query_source, 'repl_main_thread');
      const ds = S.transcriptRequestDetail(rec.trReq.get('req_s1'));
      assert.ok(ds && /SUBSYS5/.test(ds.systemText), 'subagent request served');
    },
  },
  {
    id: 'SV3-16c', change: 16, defects: ['D35'], desc: 'request body and transcript record of the same request: the transcript record wins; bodies serve unrecorded requests',
    run(h) {
      const S = h.mod('server');
      const o = (via, line, text, req) => ({ cat: 'context', label: 'Exact system prompt (request)', part: 'rawsys', text, line, order: line, uid: 'req:' + req, req, via });
      const recorded = new Map([['r1', {}]]);
      const same = S.mergeRequestSources([o(undefined, 4.5, 'P', 'r1')], [o('transcript', 4.5, 'P', 'r1')], [], recorded);
      assert.deepStrictEqual(same.map((x) => x.via), ['transcript']);
      // a body whose text differs (redacted schema) is still dropped when the request is recorded
      const redacted = S.mergeRequestSources([o(undefined, 4.5, 'P [redacted]', 'r1')], [o('transcript', 4.5, 'P', 'r1')], [], recorded);
      assert.deepStrictEqual(redacted.map((x) => x.text), ['P']);
      // an unrecorded request (side request, Desktop) keeps its body source
      const side = S.mergeRequestSources([o(undefined, 2.5, 'Q', 'r9')], [o('transcript', 4.5, 'P', 'r1')], [], recorded);
      assert.deepStrictEqual(side.map((x) => x.via), ['raw', 'transcript']);
      const earlier = S.mergeRequestSources([o(undefined, 2.5, 'P', 'r9')], [o('transcript', 4.5, 'P', 'r1')], [], recorded);
      assert.deepStrictEqual(earlier.map((x) => x.via), ['raw'], 'same text, same epoch: the earliest copy');
      const epochs = S.mergeRequestSources([o(undefined, 9.5, 'P', 'r9')], [o('transcript', 4.5, 'P', 'r1')], [{ line: 6, preserved: [] }], recorded);
      assert.strictEqual(epochs.length, 2, 'a copy per compaction epoch');
    },
  },
  {
    id: 'SV3-16d', change: 16, defects: ['D35'], desc: '/api/request?req=<id>&id=<chat> serves a recorded request from the transcript; without the chat id it stays 404 with no body',
    async run(h) {
      session(h, path.join('.claude', 'projects', 'p3api'));
      const { handle } = h.privates('server', ['handle']);
      const call = async (u) => {
        let code = 0, body = '';
        await handle({ method: 'GET', url: u, headers: { host: '127.0.0.1' } }, { writeHead(c) { code = c; }, end(b) { body = String(b || ''); } });
        return { code, body: body ? JSON.parse(body) : null };
      };
      try {
        const r = await call('/api/request?req=req_1&id=' + encodeURIComponent('p3api/sess3'));
        assert.strictEqual(r.code, 200);
        assert.strictEqual(r.body.source, 'transcript');
        assert.ok(/QWERTYSYS/.test(r.body.systemText) && r.body.tools.some((t) => t.name === 'Zorblax'));
        assert.strictEqual((await call('/api/request?req=req_1')).code, 404);
      } finally {
        // other suites scan ~/.claude/projects of the test home
        fs.rmSync(path.join(h.HOME, '.claude', 'projects', 'p3api'), { recursive: true, force: true });
      }
    },
  },
  {
    id: 'SV3-17', change: 17, defects: [], desc: 'unknown row type and assistant block counted per Claude Code version, in the chat payload and the session list',
    async run(h) {
      const { S, entry, chat } = await loaded(h, 's3-17');
      assert.deepStrictEqual(chat.formatUnknown, { '2.1.999': { row: { 'zz-new-row': 1 }, assistantBlock: { fancy_block: 1 } } });
      // known names, including request rows, are not counted
      const acc = {};
      S.countFormat({ type: 'api-request-blob', version: V, message: { role: 'system', content: [{ type: 'tool_addition' }] } }, V, acc);
      S.countFormat({ type: 'attachment', attachment: { type: 'brand_new_attachment', origin: { kind: 'alien' } } }, V, acc);
      S.countFormat({ type: 'system', subtype: 'mystery' }, V, acc);
      S.countFormat({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'hologram' }] }, { type: 'sticker' }] } }, V, acc);
      assert.deepStrictEqual(acc, { [V]: { attachment: { brand_new_attachment: 1 }, origin: { alien: 1 }, system: { mystery: 1 }, resultBlock: { hologram: 1 }, userBlock: { sticker: 1 } } });
      const s = await (h.privates('server', ['summarize']).summarize)(entry);
      assert.strictEqual(s.unknownFormat, 2);
      assert.deepStrictEqual(s.formatUnknown['2.1.999'].row, { 'zz-new-row': 1 });
    },
  },
  {
    id: 'SV3-18a', change: 18, defects: ['D34'], desc: 'stop_reason, thinking_tokens, cache writes 5 min / 1 h, requestedModel, effort, cache_miss_reason exposed per request and summed per entry',
    async run(h) {
      const { chat } = await loaded(h, 's3-18a');
      const t = chat.turns.find((x) => x.calls && x.calls.msg_a1);
      const c = t.calls.msg_a1;
      assert.strictEqual(c.stop, 'tool_use');
      assert.strictEqual(c.think, 42);
      assert.strictEqual(c.cw5m, 100);
      assert.strictEqual(c.cw1h, 200);
      assert.strictEqual(c.cw, 300);
      assert.strictEqual(c.requestedModel, 'claude-test');
      assert.strictEqual(c.effort, 'medium');
      assert.strictEqual(c.perTurnEffort, 'medium');
      assert.strictEqual(c.thinkingDisplay, 'omitted');
      assert.deepStrictEqual(c.cacheMiss, { type: 'tools_changed' });
      assert.strictEqual(c.appliedEdits, undefined, 'an empty applied_edits list is not stored');
      assert.strictEqual(c.requestId, 'req_1');
      assert.strictEqual(c.ctx, 1310, 'existing fields unchanged');
      assert.strictEqual(t.calls.msg_a2.stop, 'end_turn');
      assert.strictEqual(t.usage.thinking, 42);
      assert.strictEqual(t.usage.cacheWrite5m, 100);
      assert.strictEqual(t.usage.cacheWrite1h, 200);
      assert.deepStrictEqual(t.usage.stops, { tool_use: 1, end_turn: 1 });
    },
  },
  {
    id: 'SV3-18b', change: 18, defects: ['D34'], desc: 'subagent meta.json attached (and links the subagent to its call); spilled result flagged and counted',
    async run(h) {
      const { S, chat } = await loaded(h, 's3-18b');
      const call = chat.turns.flatMap((t) => t.steps).find((s) => s.id === 't1');
      assert.ok(call.subagent, 'subagent linked through meta.json toolUseId');
      assert.deepStrictEqual(call.subagent.meta, { agentType: 'Explore', description: 'look around', toolUseId: 't1', model: 'haiku', spawnDepth: 1, finished: true });
      assert.deepStrictEqual(chat.subagentMeta, { subagents: 1, withMeta: 1 });
      assert.strictEqual(call.spilled.via, 'field');
      assert.strictEqual(call.spilled.inToolResults, true);
      assert.strictEqual(call.spilled.size, 50000);
      assert.strictEqual(chat.spilled, 1);
      // marker only (WebFetch-style result), and an ordinary long result is not flagged
      const m = S.spillOf('<persisted-output>\nOutput too large (2.5KB). Full output saved to: /p/s/tool-results/x.txt\n\nPreview\n</persisted-output>', { url: 'u' });
      assert.deepStrictEqual(m, { via: 'marker', previewLen: 119, path: '/p/s/tool-results/x.txt', inToolResults: true, size: 2560 });
      assert.strictEqual(S.spillOf('x'.repeat(100000), { stdout: 'x' }), null);
    },
  },
  {
    id: 'SV3-20', change: 20, defects: ['D36'], desc: 'Desktop claude-code-sessions metadata attached to the matching Code-tab session by id; the rest counted',
    async run(h) {
      const S = h.mod('server');
      const root = path.join(path.dirname(S.DESKTOP_ROOTS[0]), 'claude-code-sessions', 'org', 'acct');
      fs.mkdirSync(root, { recursive: true });
      const id = '0f0e0d0c-1111-4222-8333-444455556666';
      try {
        fs.writeFileSync(path.join(root, 'local_' + id + '.json'), JSON.stringify({ sessionId: 'local_' + id, title: 'Desktop title', model: 'claude-test', permissionMode: 'default', createdAt: 1, lastActivityAt: 2, isArchived: false, remoteMcpServersConfig: [] }));
        fs.writeFileSync(path.join(root, 'local_99999999-1111-4222-8333-444455556666.json'), JSON.stringify({ sessionId: 'local_99999999-1111-4222-8333-444455556666', title: 'No transcript', transcriptUnavailable: true }));
        const out = [{ source: 'code', id, key: 'p/' + id, title: undefined }, { source: 'code', id: 'other' }];
        await S.attachDesktopCode(out);
        assert.strictEqual(out[0].title, 'Desktop title');
        assert.deepStrictEqual(out[0].desktopCode, { title: 'Desktop title', model: 'claude-test', permissionMode: 'default', createdAt: 1, lastActivityAt: 2, isArchived: false });
        assert.ok(!out[1].desktopCode);
        assert.deepStrictEqual(S.desktopCodeStats(), { metaFiles: 2, matched: 1, unmatched: 1, transcriptUnavailable: 1 });
      } finally {
        fs.rmSync(path.dirname(path.dirname(root)), { recursive: true, force: true });
      }
    },
  },
];
