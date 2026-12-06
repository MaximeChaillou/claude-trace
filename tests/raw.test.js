'use strict';
// Request-body sizes (change 6): images, billing header, re-sent tools, tool_removal.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const B = (x) => Buffer.byteLength(JSON.stringify(x));
const PARTS = ['tools', 'system', 'systemMsgs', 'history', 'toolResults'];
const HEADER = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.337; cc_entrypoint=cli; cch=0a1b2c;' };
const tool = (name, words) => ({ name, description: (name + ' does something useful. ').repeat(words), input_schema: { type: 'object', properties: { x: { type: 'string', description: 'an argument' } } } });

let seq = 0;
/**
 * Writes a raw folder (index.jsonl + request/response files) under tests/home and points raw.js at it.
 * links: [{ q }] in order; each gets a response message id. thread fields can use prev(i) for link i's message id.
 */
function rawFolder(h, name, build) {
  const RAW = h.mod('raw');
  h.mod('server'); // loads first: it configures raw.js at load time, so ours must come after
  const dir = h.scratch('raw-' + name);
  const sid = 'sess-' + name + '-' + (++seq);
  const ids = [];
  const msgId = (i) => 'msg_' + name + '_' + seq + '_' + i;
  const links = build(msgId);
  const index = [];
  links.forEach((q, i) => {
    const rid = 'req_' + name + '_' + seq + '_' + i;
    ids.push(rid);
    const reqFile = 'r' + i + '.request.json', respFile = rid + '.response.json';
    fs.writeFileSync(path.join(dir, reqFile), JSON.stringify(q));
    fs.writeFileSync(path.join(dir, respFile), JSON.stringify({ id: msgId(i), type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok ' + i }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 3 } }));
    index.push({ timestamp: new Date(Date.UTC(2026, 11, 6, 10, 0, i)).toISOString(), session_id: sid, query_source: 'repl_main_thread', model: 'claude-test', request_id: rid, message_id: msgId(i), message_uuid: 'uuid-' + rid, request_file: reqFile, response_file: respFile });
  });
  fs.writeFileSync(path.join(dir, 'index.jsonl'), index.map((x) => JSON.stringify(x)).join('\n') + '\n');
  RAW.configure({ dirs: [dir], compactDir: path.join(dir, 'compact') });
  return { RAW, sid, ids, summaries: async () => { const l = await RAW.rawForSession(sid, { rows: [] }); return ids.map((id) => l.find((s) => s.request_id === id)); } };
}
const thread = (prev) => (prev ? { type: 'continue', previous_message_id: prev } : { type: 'create' });

module.exports = [
  {
    id: 'R-05', change: 6, defects: ['D6'], desc: 'base64 image/document payload counted in no text part, reported as media { count, bytes }',
    async run(h) {
      const payload = Buffer.alloc(150000, 7).toString('base64'); // 200,000 characters
      const doc = Buffer.alloc(90000, 3).toString('base64');
      const f = rawFolder(h, 'media', () => [{
        model: 'claude-test', max_tokens: 100, system: [{ type: 'text', text: 'You are a test.' }], tools: [tool('Read', 3)],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Look at this' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: payload } }] },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/a.pdf' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: doc } }] }] },
        ],
      }]);
      const [s] = await f.summaries();
      assert.ok(s, 'request summary found');
      for (const k of PARTS) {
        assert.ok(s.sent[k] < doc.length, 'sent.' + k + ' = ' + s.sent[k] + ' includes base64 payload');
        assert.ok(s.sizes[k] < doc.length, 'sizes.' + k + ' = ' + s.sizes[k] + ' includes base64 payload');
      }
      const media = s.sent.media || s.sizes.media;
      assert.ok(media && typeof media === 'object', 'media { count, bytes } missing on sent/sizes');
      assert.strictEqual(media.count, 2, 'media.count');
      assert.ok(media.bytes > 0, 'media.bytes');
    },
  },
  {
    id: 'R-06', change: 6, defects: ['D7'], desc: 'billing header of continuations is not accumulated in the effective system size',
    async run(h) {
      const sys = { type: 'text', text: 'You are Claude Code, a test assistant. '.repeat(40) };
      const f = rawFolder(h, 'header', (msgId) => [0, 1, 2, 3, 4].map((i) => ({
        model: 'claude-test', max_tokens: 100, thread: thread(i ? msgId(i - 1) : null),
        system: i ? [HEADER] : [HEADER, sys], ...(i ? {} : { tools: [tool('Bash', 5)] }),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'step ' + i }] }],
      })));
      const s = await f.summaries();
      assert.strictEqual(s[4].chain, 5, 'thread of 5 links resolved');
      assert.strictEqual(s[4].sizes.system, s[0].sizes.system, 'system size of link 5 (' + s[4].sizes.system + ') != link 1 (' + s[0].sizes.system + ')');
    },
  },
  {
    id: 'R-07', change: 6, defects: ['D8'], desc: 're-sent tools replace the base tools in sizes.tools, consistent with toolSizes',
    async run(h) {
      const resent = [tool('Bash', 7)];
      const f = rawFolder(h, 'tools', (msgId) => [
        { model: 'claude-test', max_tokens: 100, thread: thread(null), system: [HEADER], tools: [tool('Bash', 5), tool('Read', 9)], messages: [{ role: 'user', content: 'go' }] },
        { model: 'claude-test', max_tokens: 100, thread: thread(msgId(0)), tools: resent, messages: [{ role: 'user', content: 'again' }] },
      ]);
      const s = (await f.summaries())[1];
      const sum = s.toolSizes.reduce((n, t) => n + t.bytes, 0);
      assert.strictEqual(s.sizes.tools, B(resent[0]), 'sizes.tools = ' + s.sizes.tools + ', re-sent tools = ' + B(resent[0]));
      assert.strictEqual(s.sizes.tools, sum, 'sizes.tools != sum of toolSizes (' + sum + ')');
    },
  },
  {
    id: 'R-08', change: 6, defects: ['D9'], desc: 'a tool_removal block removes the tool from toolSizes and the request context',
    async run(h) {
      const f = rawFolder(h, 'removal', (msgId) => [
        { model: 'claude-test', max_tokens: 100, thread: thread(null), system: [HEADER], tools: [tool('Bash', 5), tool('Read', 9)], messages: [{ role: 'user', content: 'go' }] },
        { model: 'claude-test', max_tokens: 100, thread: thread(msgId(0)), messages: [
          { role: 'system', content: [{ type: 'tool_removal', tool: { type: 'tool_reference', name: 'Read' } }] },
          { role: 'user', content: 'again' },
        ] },
      ]);
      const s = (await f.summaries())[1];
      assert.ok(s.toolSizes.some((t) => t.name === 'Bash'), 'Bash still present');
      assert.ok(!s.toolSizes.some((t) => t.name === 'Read'), 'removed tool still in toolSizes');
      const ctx = await f.RAW.requestContext(f.ids[1]);
      assert.ok(!ctx.tools.some((t) => t.name === 'Read'), 'removed tool still in requestContext');
    },
  },
];
