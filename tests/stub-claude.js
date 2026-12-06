#!/usr/bin/env node
'use strict';
/*
 * Deterministic stand-in for `claude -p` (selected through CLAUDE_TRACE_JUDGE_CMD). No model call.
 *
 * Every call appends { args, stdin } to <STUB_DIR>/captures.jsonl.
 * The reply comes from <STUB_DIR>/reply.json:
 *   - a plain object: used as structured_output for every call;
 *   - { "queue": [r1, r2, …] }: r1 for the first call, r2 for the second…, the last one repeated;
 * and each reply r may be:
 *   - { "omitStructuredOutput": true, "result": "…" }: subtype success, no structured_output, optional result text;
 *   - { "fromSchema": { "enumPick": ["supports"], "count": 1, "strings": { field: value } } }: an object built from
 *     the --json-schema argument of this call (enum fields take the first enumPick value they allow, integer
 *     fields of array items are numbered 1, 2…, arrays get `count` items);
 *   - anything else: the structured_output itself, where any { "$excerptWith": "text" } is replaced by the id
 *     of the first <excerpt> of the prompt that contains that text ("S0.0" if none).
 */
const fs = require('fs');
const path = require('path');

const DIR = process.env.STUB_DIR;
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  fs.appendFileSync(path.join(DIR, 'captures.jsonl'), JSON.stringify({ args, stdin }) + '\n');
  // call number: first free slot, claimed atomically (calls may run in parallel)
  let n = 0;
  for (;; n++) { try { fs.closeSync(fs.openSync(path.join(DIR, 'call-' + n), 'wx')); break; } catch { /* taken */ } }
  let spec = {};
  try { spec = JSON.parse(fs.readFileSync(path.join(DIR, 'reply.json'), 'utf8')); } catch { /* no reply configured */ }
  let r = spec && Array.isArray(spec.queue) ? spec.queue[Math.min(n, spec.queue.length - 1)] : spec;
  if (r == null) r = {};
  const out = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0, modelUsage: { 'stub-model': {} } };
  if (r.omitStructuredOutput) {
    if (r.result !== undefined) out.result = r.result;
  } else if (r.fromSchema) {
    const i = args.indexOf('--json-schema');
    let schema = {};
    try { schema = JSON.parse(args[i + 1]); } catch { /* no schema */ }
    out.structured_output = fill(schema, r.fromSchema, null, 0);
  } else out.structured_output = refs(r, stdin);
  process.stdout.write(JSON.stringify(out));
});

/** { "$excerptWith": "text" } anywhere in a reply: replaced by the id of the first excerpt of the prompt containing that text. */
function refs(x, prompt) {
  if (Array.isArray(x)) return x.map((y) => refs(y, prompt));
  if (!x || typeof x !== 'object') return x;
  if (typeof x.$excerptWith === 'string') {
    const norm = (s) => s.replace(/\s+/g, ' ');
    const re = /<excerpt id="([^"]+)">\n([\s\S]*?)\n<\/excerpt>/g;
    let m;
    while ((m = re.exec(prompt))) if (norm(m[2]).includes(norm(x.$excerptWith))) return m[1];
    return 'S0.0';
  }
  const o = {};
  for (const [k, v] of Object.entries(x)) o[k] = refs(v, prompt);
  return o;
}

function fill(s, o, key, idx) {
  if (!s || typeof s !== 'object') return null;
  const types = [].concat(s.type || []);
  if (o.strings && key && Object.prototype.hasOwnProperty.call(o.strings, key)) return o.strings[key];
  if (Array.isArray(s.enum)) {
    const pick = (o.enumPick || []).find((v) => s.enum.includes(v));
    if (pick !== undefined) return pick;
    const first = s.enum.find((v) => v !== null);
    return first === undefined ? null : first;
  }
  if (types.includes('object') || s.properties) {
    const x = {};
    for (const [k, v] of Object.entries(s.properties || {})) x[k] = fill(v, o, k, idx);
    return x;
  }
  if (types.includes('array')) return Array.from({ length: o.count || 1 }, (_, j) => fill(s.items, o, key, j + 1));
  if (types.includes('integer') || types.includes('number')) return idx || 1;
  if (types.includes('boolean')) return true;
  if (types.includes('string')) return 'x';
  return null;
}
