'use strict';
/*
 * Test harness: isolates the process from the real machine BEFORE any src module is loaded.
 *   - HOME (and the Claude config dir) point to tests/home, a scratch folder emptied at every run:
 *     caches (judge, flow, stats) are written there, never to ~/.claude-trace; ~/.claude is never read.
 *   - `claude -p` is replaced by tests/stub-claude.js (CLAUDE_TRACE_JUDGE_CMD): no model is ever called.
 * Source directory: --src <dir>, or CLAUDE_TRACE_SRC, default ../src.
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');

const HERE = __dirname;
const argv = process.argv.slice(2);
const argOf = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const SRC = path.resolve(argOf('--src') || process.env.CLAUDE_TRACE_SRC || path.join(HERE, '..', 'src'));
const HOME = path.join(HERE, 'home');
const STUB_DIR = path.join(HOME, 'stub');

fs.rmSync(HOME, { recursive: true, force: true });
fs.mkdirSync(STUB_DIR, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CLAUDE_CONFIG_DIR = path.join(HOME, '.claude');
process.env.CLAUDE_TRACE_RAW_COMPACT_DIR = path.join(HOME, '.claude-trace', 'raw-compact');
process.env.CLAUDE_TRACE_JUDGE_CMD = path.join(HERE, 'stub-claude.js');
process.env.STUB_DIR = STUB_DIR;
delete process.env.OTEL_LOG_RAW_API_BODIES;
if (require('os').homedir() !== HOME) throw new Error('HOME redirection failed: os.homedir() = ' + require('os').homedir());

class MissingPrivate extends Error {}

/** A src module, loaded from SRC. server.js parses process.argv at load time: it gets a clean one. */
const loaded = new Map();
function mod(name) {
  if (loaded.has(name)) return loaded.get(name);
  const file = path.join(SRC, name + '.js');
  if (!fs.existsSync(file)) throw new MissingPrivate('module not found: ' + file);
  const saved = process.argv;
  process.argv = saved.slice(0, 2);
  try { loaded.set(name, require(file)); } finally { process.argv = saved; }
  return loaded.get(name);
}

/**
 * Private functions of a module: its real source compiled again with extra exports appended
 * (nothing is written to the repo). A name that no longer exists is reported when asked for.
 */
const privCache = new Map();
function privates(name, names) {
  const key = name + ':' + names.join(',');
  if (privCache.has(key)) return privCache.get(key);
  const file = path.join(SRC, name + '.js');
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(SRC);
  const extra = names.map((n) => 'try { module.exports.__priv_' + n + ' = ' + n + '; } catch (e) { /* gone */ }').join('\n');
  m._compile(fs.readFileSync(file, 'utf8') + '\n' + extra + '\n', file);
  const out = {};
  for (const n of names) {
    Object.defineProperty(out, n, {
      enumerable: true,
      get() {
        const f = m.exports['__priv_' + n];
        if (f === undefined) throw new MissingPrivate(name + '.js no longer defines `' + n + '`: update the test to the new internal API');
        return f;
      },
    });
  }
  privCache.set(key, out);
  return out;
}
/** Like privates(), but returns undefined instead of throwing for a missing name. */
function optionalPrivate(name, n) { try { return privates(name, [n])[n]; } catch (e) { if (e instanceof MissingPrivate) return undefined; throw e; } }

// ---------- stub control ----------
const stub = {
  /** Sets the reply (see stub-claude.js) and forgets previous calls. */
  reply(o) {
    for (const f of fs.readdirSync(STUB_DIR)) fs.rmSync(path.join(STUB_DIR, f), { force: true });
    fs.writeFileSync(path.join(STUB_DIR, 'reply.json'), JSON.stringify(o));
  },
  /** Every call since the last reply(): [{ args, stdin }]. */
  calls() {
    let t = '';
    try { t = fs.readFileSync(path.join(STUB_DIR, 'captures.jsonl'), 'utf8'); } catch { return []; }
    return t.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  },
  /** --json-schema of a captured call, parsed. */
  schemaOf(call) { const i = call.args.indexOf('--json-schema'); return i >= 0 ? JSON.parse(call.args[i + 1]) : null; },
};

/** A scratch folder under tests/home, emptied. */
function scratch(name) {
  const d = path.join(HOME, name);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const judgeCacheDir = () => path.join(HOME, '.claude-trace', 'judge');
const flowCacheDir = () => path.join(HOME, '.claude-trace', 'flow');
const listFiles = (d) => { try { return fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => path.join(d, f)); } catch { return []; } };

// ---------- synthetic steps (the shape build() produces) ----------
/** Line counter + step factories, as in tools/audit/model-analyses/t-*.js. */
function steps() {
  let L = 0;
  const api = {
    ln: () => ++L,
    reset: () => { L = 0; },
    tool(name, input, result, extra) { const l = ++L; return Object.assign({ kind: 'tool', cat: 'tool', name, input, result, line: l, resultLine: ++L }, extra || {}); },
    final(text, extra) { return Object.assign({ kind: 'text', final: true, text, line: ++L }, extra || {}); },
    context(label, text, extra) { return Object.assign({ kind: 'context', cat: 'context', label, text, line: ++L }, extra || {}); },
    prompt(text) { return { text, line: ++L, human: true }; },
    /** One entry: steps built by fn after the prompt. */
    turn(index, promptText, fn) { const prompt = api.prompt(promptText); return { index, prompt, steps: fn() }; },
  };
  return api;
}

// ---------- synthetic transcript rows (fed to server.build) ----------
function rows() {
  const out = [];
  let n = 0;
  const push = (r) => { r.__line = out.length + 1; r.uuid = r.uuid || 'u' + (++n); r.timestamp = r.timestamp || new Date(Date.UTC(2026, 11, 6, 10, 0, out.length)).toISOString(); out.push(r); return r; };
  let msg = 0;
  return {
    rows: out,
    user: (content, extra) => push(Object.assign({ type: 'user', message: { role: 'user', content } }, extra || {})),
    assistant: (blocks, extra) => push(Object.assign({ type: 'assistant', message: { id: 'msg_' + (++msg), role: 'assistant', model: (extra && extra.model) || 'claude-test', content: blocks, usage: { input_tokens: 10, output_tokens: 5 } } }, extra && extra.row)),
    text: (t, extra) => push(Object.assign({ type: 'assistant', message: { id: 'msg_' + (++msg), role: 'assistant', model: (extra && extra.model) || 'claude-test', content: [{ type: 'text', text: t }], usage: { input_tokens: 10, output_tokens: 5 } } }, extra && extra.row)),
    toolUse: (id, name, input, extra) => push(Object.assign({ type: 'assistant', message: { id: 'msg_' + (++msg), role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 10, output_tokens: 5 } } }, extra || {})),
    toolResult: (id, content, extra) => push(Object.assign({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } }, extra || {})),
    system: (subtype, content, extra) => push(Object.assign({ type: 'system', subtype, content }, extra || {})),
  };
}

// ---------- judge ----------
/** A reply queue where every call after the first gets an entailment-style "supports" answer built from its schema. */
const withEntailment = (first, pick) => ({ queue: [first, { fromSchema: { enumPick: [pick || 'supports'] } }] });
let judgeSeq = 0;
/**
 * Attributes the turns, judges the last final answer through the stub.
 * Returns { out, error, calls, prompt, args, schema, sources, step }.
 */
async function judgeRun(turns, replyObj, o) {
  const A = mod('attribution'), J = mod('judge');
  o = o || {};
  const sources = A.attribute(turns, Object.assign({ keepText: true }, o.attrOpts || {}));
  const last = turns[turns.length - 1];
  const step = o.step || last.steps.filter((s) => s.final).pop();
  stub.reply(o.raw ? replyObj : withEntailment(replyObj || { sentences: [] }, o.entailment));
  let out = null, error = null;
  try { out = await J.judge(o.chatKey || 'test-judge-' + (++judgeSeq), step, o.turnIndex || last.index, sources, { model: 'haiku', force: true }); } catch (e) { error = e; }
  const calls = stub.calls();
  const first = calls[0] || { args: [], stdin: '' };
  return { out, error, calls, prompt: first.stdin, args: first.args, schema: calls[0] ? stub.schemaOf(first) : null, sources, step };
}
/** Excerpts of a judge prompt: [{ id, text }]. */
function excerpts(prompt) {
  const out = [];
  const re = /<excerpt id="([^"]+)">\n([\s\S]*?)\n<\/excerpt>/g;
  let m;
  while ((m = re.exec(prompt || ''))) out.push({ id: m[1], text: m[2] });
  return out;
}
/** selectChunks result, whatever its shape: an array (initial code) or { candidates, sent } (change 10). */
function chunkLists(r) {
  if (Array.isArray(r)) return { sent: r, candidates: r };
  if (r && typeof r === 'object') return { sent: r.sent || r.picked || [], candidates: r.candidates || r.sent || [] };
  throw new Error('selectChunks returned ' + typeof r);
}

module.exports = { SRC, HOME, MissingPrivate, mod, privates, optionalPrivate, stub, scratch, judgeCacheDir, flowCacheDir, listFiles, steps, rows, judgeRun, withEntailment, excerpts, chunkLists };
