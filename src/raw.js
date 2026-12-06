'use strict';
/*
 * Request bodies (phase 4) — what Claude Code actually sent to the model.
 *
 * With OTEL_LOG_RAW_API_BODIES=file:<folder>, Claude Code writes to <folder>, for each model call:
 *   <uuid>.request.json         the full Messages API request
 *   <request_id>.response.json  the response (content, usage, stop_reason)
 *   index.jsonl                 one line per successful response: timestamp, session_id, query_source, model,
 *                               request_id, message_id, message_uuid, request_file, response_file (relative names)
 *
 * Observations on a real folder (Claude Code 2.1.332):
 *   - session_id = the transcript's sessionId, including for a sub-agent's requests;
 *   - message_uuid = uuid of an "assistant" line in the main transcript or in subagents/agent-<id>.jsonl;
 *     message_id = message.id of those lines (fallback);
 *   - request threads: a request may carry thread = { type: "continue", previous_message_id } and contain
 *     only the new messages; the system prompt and tools then come from the start of the thread, and tools
 *     added along the way arrive in "tool_addition" blocks of "system"-role messages.
 *     A request's sizes and context are therefore accumulated along the thread.
 *
 * API (read-only on the raw folders, except compactRaw):
 *   configure({ dirs, compactDir, locate })   folders read; locate(sessionId) → { file, subDir } | null
 *   rawAvailable() → boolean                 at least one request in the raw or compacted folders
 *   async rawForSession(sessionId, opts?) → [summary]
 *       opts.transcriptFile, opts.subDir: main transcript and sub-agent folder (otherwise locate);
 *       opts.rows: lines already read from the main transcript (avoids rereading).
 *       summary = { request_id, message_uuid, message_id, query_source, timestamp, model,
 *                  match: { kind: 'step'|'subagent'|'none', agentId?, by? },
 *                  sizes: { tools, system, systemMsgs, history, toolResults, other, total, media }   thread's accumulated context
 *                         bytes of text (system = system field, systemMsgs = "system" role messages); total = text bytes;
 *                         media = { count, bytes }: image and document blocks with a binary source (base64, url, file),
 *                         counted apart, their payload excluded from every text part (no token estimate from base64);
 *                         tools = the effective tool set (top-level tools, tool_addition, tool_removal) = Σ toolSizes
 *                  sent:  same keys, bytes of the request file alone (total + media.bytes = file bytes)
 *                  toolSizes: [{ name, bytes }], usage: { input, cacheRead, cacheWrite, output } | null, stop_reason,
 *                  prev (previous_message_id of a thread continuation), threaded, chain (thread length),
 *                  complete (whole thread found), compacted }
 *   async requestDetail(requestId) → full detail (tools, system prompt, settings), for the page
 *   async requestContext(requestId) → { systemText, tools: [{ name, text }] } (highlighting sources, cached)
 *   rawSessions() → [sessionId] ; rawFolders() → [{ dir, exists, files, bytes }]
 *   async loadRequest(requestId) → the request (rebuilt if compacted), without metadata
 *   async compactEstimate() ; async compactRaw({ remove, onProgress })
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');

const cfg = {
  dirs: [path.join(os.homedir(), '.claude-trace', 'raw')],
  compactDir: process.env.CLAUDE_TRACE_RAW_COMPACT_DIR || path.join(os.homedir(), '.claude-trace', 'raw-compact'),
  locate: null,
};
function configure(o) {
  if (o && Array.isArray(o.dirs) && o.dirs.length) cfg.dirs = o.dirs.slice();
  if (o && o.compactDir) cfg.compactDir = o.compactDir;
  if (o && typeof o.locate === 'function') cfg.locate = o.locate;
  effCache.clear(); ctxCache.clear(); merged = null;
}

const INDEX_KEYS = ['timestamp', 'session_id', 'query_source', 'model', 'request_id', 'message_id', 'message_uuid', 'request_file', 'response_file'];
const SETTING_KEYS = ['model', 'max_tokens', 'thinking', 'context_management', 'betas', 'output_config', 'thread', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'tool_choice'];
const PARTS = ['tools', 'system', 'systemMsgs', 'history', 'toolResults'];
const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/;
const FORMAT = 'claude-trace-raw-compact';
// Version of the compacted record. 1: values of non-setting keys dropped (names only in otherKeys), a "create"
// thread kept only its last message. 2: non-setting keys kept in request.extra, a "create" thread keeps all its
// messages. Older records stay readable as they are (no migration).
const RECORD_VERSION = 2;
// Top-level request keys stored apart (blobs, messages) or deliberately not kept (metadata)
const STRUCT_KEYS = ['system', 'tools', 'messages', 'metadata'];
const B = (x) => (x === undefined ? 0 : Buffer.byteLength(JSON.stringify(x)));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const pick = (r, keys) => { const o = {}; for (const k of keys) if (r[k] !== undefined) o[k] = r[k]; return o; };
const isHeader = (t) => /^x-anthropic-billing-header:/.test(t);
const isHeaderBlock = (b) => !!(b && typeof b === 'object' && typeof b.text === 'string' && isHeader(b.text));
// Shape of computeParts' output; stored in compacted records, which are recomputed when it differs (no migration).
const PARTS_VERSION = 2;

// ---------- index ----------
const idxCache = new Map(); // file -> { stamp, rows }
function readIndex(file) {
  let st;
  try { st = fs.statSync(file); } catch { return { stamp: 'absent', rows: [] }; }
  const stamp = st.mtimeMs + ':' + st.size;
  const hit = idxCache.get(file);
  if (hit && hit.stamp === stamp) return hit;
  const rows = [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* unreadable */ }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r && typeof r === 'object' && typeof r.request_id === 'string' && SAFE_ID.test(r.request_id)) rows.push(r);
  }
  const rec = { stamp, rows };
  idxCache.set(file, rec);
  return rec;
}
let merged = null; // { stamp, list, byReq, byMsg, bySession }
function entries() {
  const files = [path.join(cfg.compactDir, 'index.jsonl'), ...cfg.dirs.map((d) => path.join(d, 'index.jsonl'))];
  const recs = files.map(readIndex);
  const stamp = recs.map((r) => r.stamp).join('|');
  if (merged && merged.stamp === stamp) return merged;
  const byReq = new Map();
  const recordPath = (id) => path.join(cfg.compactDir, 'requests', id + '.json');
  // compacted version first; the original files, if still there, take precedence (read with fallback)
  for (const r of recs[0].rows) byReq.set(r.request_id, { ...pick(r, INDEX_KEYS), source: 'compact', record: recordPath(r.request_id) });
  cfg.dirs.forEach((dir, i) => {
    for (const r of recs[i + 1].rows) {
      if (typeof r.request_file !== 'string') continue;
      const reqPath = path.join(dir, path.basename(r.request_file));
      const respPath = typeof r.response_file === 'string' ? path.join(dir, path.basename(r.response_file)) : null;
      const prev = byReq.get(r.request_id);
      // already compacted (verified before any deletion): the record is authoritative; a leftover original will be deleted at the next compaction
      if (prev && prev.source === 'compact') { Object.assign(prev, { dir, reqPath, respPath }); continue; }
      byReq.set(r.request_id, { ...pick(r, INDEX_KEYS), source: 'raw', dir, reqPath, respPath, record: recordPath(r.request_id) });
    }
  });
  const byMsg = new Map(), bySession = new Map();
  for (const e of byReq.values()) {
    if (typeof e.message_id === 'string') byMsg.set(e.message_id, e);
    const s = String(e.session_id || '');
    if (!bySession.has(s)) bySession.set(s, []);
    bySession.get(s).push(e);
  }
  for (const l of bySession.values()) l.sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  if (merged) { effCache.clear(); ctxCache.clear(); }
  merged = { stamp, list: [...byReq.values()], byReq, byMsg, bySession };
  return merged;
}

function rawAvailable() { return entries().list.length > 0; }
function rawStamp() { return entries().stamp; }
function rawSessions() { return [...entries().bySession.keys()].filter(Boolean); }
function rawFolders() {
  return cfg.dirs.concat([cfg.compactDir]).map((dir) => {
    const out = { dir, exists: fs.existsSync(dir), files: 0, bytes: 0, compact: dir === cfg.compactDir };
    const walk = (d, depth) => {
      let items = [];
      try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const it of items) {
        const p = path.join(d, it.name);
        if (it.isDirectory()) { if (depth < 2) walk(p, depth + 1); continue; }
        try { out.bytes += fs.statSync(p).size; out.files++; } catch { /* gone */ }
      }
    };
    walk(dir, 0);
    return out;
  });
}

// ---------- reading a request (original file or compacted record) ----------
const readJson = async (f) => JSON.parse(await fs.promises.readFile(f, 'utf8'));
async function readRecord(e) {
  const f = await readJson(e.record);
  if (!f || f.format !== FORMAT) throw new Error('unreadable compacted record');
  return f;
}
async function readBlob(hash) {
  if (!hash) return undefined;
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('invalid hash');
  return JSON.parse(await fs.promises.readFile(path.join(cfg.compactDir, 'blobs', hash + '.json'), 'utf8'));
}
/** Request rebuilt from a record: system prompt, tools, kept messages, settings. */
async function fromRecord(f) {
  const r = f.request || {};
  const q = {};
  for (const k of SETTING_KEYS) if (r[k] !== undefined) q[k] = r[k];
  if (r.extra && typeof r.extra === 'object') for (const [k, v] of Object.entries(r.extra)) if (q[k] === undefined && !STRUCT_KEYS.includes(k)) q[k] = v;
  if (r.systemHash) q.system = await readBlob(r.systemHash);
  if (r.toolsHash) q.tools = await readBlob(r.toolsHash);
  const sysMsgs = r.systemMessagesHash ? await readBlob(r.systemMessagesHash) : [];
  q.messages = [...(Array.isArray(sysMsgs) ? sysMsgs : []), ...(Array.isArray(r.messages) ? r.messages : [])];
  return q;
}
/** { q, resp, bytes, compacted }; q without metadata. */
async function loadEntry(e) {
  if (e.source === 'raw') {
    try {
      const text = await fs.promises.readFile(e.reqPath, 'utf8');
      const q = JSON.parse(text);
      let resp = null;
      if (e.respPath) { try { resp = await readJson(e.respPath); } catch { /* no response */ } }
      if (q && typeof q === 'object') delete q.metadata;
      return { q, resp, bytes: Buffer.byteLength(text), compacted: false };
    } catch (err) {
      if (!fs.existsSync(e.record)) throw err;
    }
  }
  const f = await readRecord(e);
  return { q: await fromRecord(f), resp: f.response || null, bytes: f.parts && f.parts.sent ? f.parts.sent.total : 0, compacted: true, record: f };
}
async function loadRequest(requestId) {
  const e = entries().byReq.get(requestId);
  if (!e) return null;
  return (await loadEntry(e)).q;
}

// ---------- sizes ----------
const toolDefOf = (b) => (b && b.tool && typeof b.tool === 'object' ? (b.tool.definition && typeof b.tool.definition === 'object' ? b.tool.definition : b.tool) : null);
const toolName = (t) => String((t && (t.name || t.type)) || '?');
function blocksOf(m) { return typeof m.content === 'string' ? [{ type: 'text', text: m.content, __str: true }] : Array.isArray(m.content) ? m.content.filter((b) => b && typeof b === 'object') : []; }
function usageOf(resp) {
  const u = resp && resp.usage;
  if (!u || typeof u !== 'object') return null;
  return { input: u.input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, output: u.output_tokens || 0 };
}
/**
 * Media blocks: image or document whose source is binary (base64 data, url, file id). A document with a text
 * or content source is text (its content is walked for nested media). Splits a value's JSON bytes into text
 * bytes and media payload bytes (the base64 data), with the media block count.
 */
const MEDIA_TYPES = new Set(['image', 'document']);
const MEDIA_HINT = /"type":"(image|document)"/;
function splitMedia(v) {
  if (v === undefined) return { text: 0, count: 0, bytes: 0 };
  const json = JSON.stringify(v);
  const all = Buffer.byteLength(json);
  if (!MEDIA_HINT.test(json)) return { text: all, count: 0, bytes: 0 };
  let count = 0;
  const strip = (x, depth) => {
    if (!x || typeof x !== 'object' || depth > 40) return x;
    if (Array.isArray(x)) return x.map((y) => strip(y, depth + 1));
    const src = x.source;
    if (MEDIA_TYPES.has(x.type) && src && typeof src === 'object' && !Array.isArray(src) && src.type !== 'text' && src.type !== 'content') {
      count++;
      return typeof src.data === 'string' ? { ...x, source: { ...src, data: '' } } : x;
    }
    const o = {};
    for (const [k, y] of Object.entries(x)) o[k] = strip(y, depth + 1);
    return o;
  };
  const text = B(strip(v, 0));
  return { text, count, bytes: all - text };
}
/**
 * Sizes of a single request, by part. Structural bytes (keys, settings, metadata) go into "other".
 * Media payloads go into sent.media, in no text part. Unknown blocks count in their message's part.
 */
function computeParts(q, fileBytes, resp) {
  // system: the request's system field; systemMsgs: "system" role messages (added mid-thread, e.g. tools that became available)
  const s = { tools: 0, system: 0, systemMsgs: 0, history: 0, toolResults: 0, other: 0, total: 0, media: { count: 0, bytes: 0 } };
  const add = (k, v) => { const x = splitMedia(v); s[k] += x.text; s.media.count += x.count; s.media.bytes += x.bytes; return x.text; };
  // toolDefs, in order: top-level tools, then tool_addition / tool_removal blocks (applied by applyTools)
  const toolDefs = [];
  let replaces = false;
  if (Array.isArray(q.tools)) { replaces = true; for (const t of q.tools) toolDefs.push({ name: toolName(t), bytes: add('tools', t) }); }
  if (q.system !== undefined) add('system', q.system);
  // system bytes without the billing header block: what a continuation adds to the thread's system prompt
  const sysBlocks = Array.isArray(q.system) ? q.system : null;
  const systemNoHeader = q.system === undefined ? 0
    : typeof q.system === 'string' ? (isHeader(q.system) ? 0 : s.system)
    : sysBlocks && sysBlocks.some(isHeaderBlock) ? (sysBlocks.some((b) => !isHeaderBlock(b)) ? splitMedia(sysBlocks.filter((b) => !isHeaderBlock(b))).text : 0)
    : s.system;
  for (const m of Array.isArray(q.messages) ? q.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const sys = m.role === 'system';
    if (typeof m.content === 'string') { s[sys ? 'systemMsgs' : 'history'] += B(m.content); continue; }
    for (const b of blocksOf(m)) {
      if (b.type === 'tool_addition') toolDefs.push({ name: toolName(toolDefOf(b)), bytes: add('tools', b), added: true });
      else if (b.type === 'tool_result') add('toolResults', b);
      else {
        // tool_removal: its bytes stay in the message's part; the tool leaves the effective set
        if (b.type === 'tool_removal') toolDefs.push({ name: toolName(toolDefOf(b)), bytes: 0, removed: true });
        add(sys ? 'systemMsgs' : 'history', b);
      }
    }
  }
  const measured = s.tools + s.system + s.systemMsgs + s.history + s.toolResults;
  s.other = Math.max(0, (fileBytes || 0) - measured - s.media.bytes);
  s.total = measured + s.other;
  const th = q.thread && typeof q.thread === 'object' ? q.thread : null;
  return {
    v: PARTS_VERSION, sent: s, toolDefs, replaces, threaded: !!th, systemNoHeader,
    prev: th && th.type === 'continue' && typeof th.previous_message_id === 'string' ? th.previous_message_id : null,
    respBytes: resp ? B(resp.content) : 0, usage: usageOf(resp), stop_reason: (resp && resp.stop_reason) || null, model: q.model || null,
  };
}
/** A record's parts; records written with another parts shape are recomputed from the rebuilt request. */
async function recordParts(f) {
  const p = f.parts;
  if (p && p.v === PARTS_VERSION && p.sent) return p;
  // a record compacted before parts v2 that dropped messages cannot be recomputed: the dropped history is gone.
  // Keep its stored sizes and say that media and the billing header were not measured.
  if (p && p.sent && f.request && f.request.keptAllMessages === false) {
    return { ...p, v: PARTS_VERSION, legacy: true, systemNoHeader: p.systemNoHeader != null ? p.systemNoHeader : p.sent.system || 0, sent: { ...p.sent, media: p.sent.media || { count: 0, bytes: 0, unmeasured: true } } };
  }
  return computeParts(await fromRecord(f), p && p.sent ? p.sent.total : 0, f.response || null);
}
const partsCache = new Map(); // request_id -> parts
async function partsOf(e) {
  const hit = partsCache.get(e.request_id);
  if (hit) return hit;
  let p;
  if (e.source === 'compact') {
    try { const f = await readRecord(e); p = await recordParts(f); } catch { p = null; }
  }
  if (!p) { const x = await loadEntry(e); p = x.record ? await recordParts(x.record) : computeParts(x.q, x.bytes, x.resp); }
  partsCache.set(e.request_id, p);
  if (partsCache.size > 20000) partsCache.delete(partsCache.keys().next().value);
  return p;
}
/** Effective tool set: base (unless the request re-sends tools), then the request's tools, additions and removals in order. */
function applyTools(base, defs, replaces) {
  let list = replaces ? [] : (base || []).slice();
  for (const d of defs) {
    if (d.removed) list = list.filter((t) => t.name !== d.name);
    else if (d.added) { list = list.filter((t) => t.name !== d.name); list.push(d); }
    else list.push(d);
  }
  return list;
}
/** Walks back up the thread to an already computed request or to the start of the thread. */
async function walkBack(e, memo) {
  const stack = [];
  const seen = new Set();
  let cur = e, base = null, broken = false;
  const idx = entries();
  while (cur) {
    const hit = memo.get(cur.request_id);
    if (hit) { base = hit; break; }
    if (seen.has(cur.request_id)) { broken = true; break; }
    seen.add(cur.request_id);
    const p = await partsOf(cur);
    stack.push([cur, p]);
    if (!p.prev) break;
    const prev = idx.byMsg.get(p.prev);
    if (!prev) { broken = true; break; }
    cur = prev;
  }
  return { stack, base, broken };
}
const effCache = new Map(); // request_id -> { sizes, toolSizes, chain, complete }
async function effectiveOf(e) {
  const { stack, base: b0, broken } = await walkBack(e, effCache);
  let base = b0;
  for (let i = stack.length - 1; i >= 0; i--) {
    const [x, p] = stack[i];
    const own = p.sent.media || { count: 0, bytes: 0 };
    const sizes = { ...p.sent, media: { count: own.count, bytes: own.bytes } };
    const linked = !!(base && p.prev);
    let chain = 1, complete = !(i === stack.length - 1 && broken);
    if (linked) {
      // the continuation's billing header is not added again: the start of the thread already carries one
      sizes.system = base.sizes.system + p.systemNoHeader;
      for (const k of ['systemMsgs', 'history', 'toolResults']) sizes[k] += base.sizes[k];
      sizes.history += base.respBytes;
      sizes.media.count += base.sizes.media.count; sizes.media.bytes += base.sizes.media.bytes;
      chain = base.chain + 1; complete = base.complete;
    }
    const tools = linked ? applyTools(base.toolSizes, p.toolDefs, p.replaces) : applyTools([], p.toolDefs, true);
    // tools part = the effective set (re-sent tools replace, removed tools leave), consistent with toolSizes
    if (linked || p.toolDefs.some((d) => d.added || d.removed)) sizes.tools = tools.reduce((n, t) => n + t.bytes, 0);
    sizes.total = PARTS.reduce((n, k) => n + sizes[k], 0) + sizes.other;
    const eff = { sizes, toolSizes: tools.map((t) => ({ name: t.name, bytes: t.bytes })), respBytes: p.respBytes, chain, complete };
    effCache.set(x.request_id, eff);
    base = eff;
  }
  return base;
}

// ---------- matching to the transcript ----------
const idsCache = new Map(); // file -> { stamp, uuids, msgIds }
function idsFromRows(rows, main) {
  const uuids = new Set(), msgIds = new Set();
  for (const r of rows) {
    // old transcripts: sub-agent turns mixed into the main file are not session steps
    if (!r || r.type !== 'assistant' || (main && r.isSidechain)) continue;
    if (typeof r.uuid === 'string') uuids.add(r.uuid);
    if (r.message && typeof r.message.id === 'string') msgIds.add(r.message.id);
  }
  return { uuids, msgIds };
}
async function idsOf(file, main) {
  let st;
  try { st = await fs.promises.stat(file); } catch { return null; }
  const stamp = st.mtimeMs + ':' + st.size;
  const hit = idsCache.get(file);
  if (hit && hit.stamp === stamp && hit.main === !!main) return hit;
  const rows = [];
  await new Promise((resolve) => {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => { if (line.includes('"assistant"')) { try { rows.push(JSON.parse(line)); } catch { /* corrupted line */ } } });
    rl.on('close', resolve);
    stream.on('error', resolve);
  });
  const rec = { stamp, main: !!main, ...idsFromRows(rows, main) };
  idsCache.set(file, rec);
  if (idsCache.size > 400) idsCache.delete(idsCache.keys().next().value);
  return rec;
}
async function matcher(sessionId, opts) {
  let file = opts && opts.transcriptFile, subDir = opts && opts.subDir;
  if (!file && !(opts && opts.rows) && cfg.locate) {
    const loc = await cfg.locate(sessionId);
    if (loc) { file = loc.file; subDir = subDir || loc.subDir; }
  }
  if (file && !subDir) subDir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  const main = opts && opts.rows ? idsFromRows(opts.rows, true) : file ? await idsOf(file, true) : null;
  const subs = [];
  if (subDir) {
    let names = [];
    try { names = (await fs.promises.readdir(subDir)).filter((f) => f.endsWith('.jsonl')); } catch { /* no sub-agents */ }
    for (const f of names.slice(0, 400)) { const ids = await idsOf(path.join(subDir, f)); if (ids) subs.push({ agentId: f.replace(/^agent-/, '').replace(/\.jsonl$/, ''), ids }); }
  }
  return (e) => {
    for (const [key, set] of [['message_uuid', 'uuids'], ['message_id', 'msgIds']]) {
      const v = e[key];
      if (typeof v !== 'string') continue;
      if (main && main[set].has(v)) return { kind: 'step', by: key };
      const s = subs.find((x) => x.ids[set].has(v));
      if (s) return { kind: 'subagent', agentId: s.agentId, by: key };
    }
    return { kind: 'none' };
  };
}

async function summaryOf(e, match) {
  const p = await partsOf(e);
  const eff = await effectiveOf(e);
  return {
    request_id: e.request_id, message_uuid: e.message_uuid || null, message_id: e.message_id || null,
    query_source: e.query_source || null, timestamp: e.timestamp || null, model: e.model || p.model || null,
    match, sizes: eff.sizes, sent: p.sent, toolSizes: eff.toolSizes, usage: p.usage, stop_reason: p.stop_reason || null, prev: p.prev || null,
    threaded: p.threaded, chain: eff.chain, complete: eff.complete, compacted: e.source === 'compact',
  };
}
async function rawForSession(sessionId, opts) {
  const list = entries().bySession.get(String(sessionId || '')) || [];
  if (!list.length) return [];
  const match = await matcher(sessionId, opts);
  const out = [];
  for (const e of list) {
    try { out.push(await summaryOf(e, match(e))); } catch { /* file gone or unreadable: skipped */ }
  }
  return out;
}

// ---------- content: system prompt and tools, along the thread ----------
function toolText(d) {
  const lines = [typeof d.description === 'string' ? d.description : ''];
  const walk = (props, prefix, depth) => {
    if (!props || typeof props !== 'object' || Array.isArray(props) || depth > 3) return;
    for (const [k, v] of Object.entries(props)) {
      if (!v || typeof v !== 'object') continue;
      const name = prefix + k;
      if (typeof v.description === 'string' && v.description) lines.push('', 'Parameter ' + name + ': ' + v.description);
      walk(v.properties, name + '.', depth + 1);
      if (v.items && typeof v.items === 'object') walk(v.items.properties, name + '[].', depth + 1);
    }
  };
  walk(d.input_schema && d.input_schema.properties, '', 0);
  return lines.join('\n').trim();
}
const ctxCache = new Map(); // request_id -> { sys: [{ text, from, header }], tools: [{ name, def, added, by }] }
async function contextChain(e) {
  const stack = [];
  const seen = new Set();
  let cur = e, base = null;
  const idx = entries();
  while (cur) {
    const hit = ctxCache.get(cur.request_id);
    if (hit) { base = hit; break; }
    if (seen.has(cur.request_id)) break;
    seen.add(cur.request_id);
    const x = await loadEntry(cur);
    const sys = [], ops = [];
    const sb = Array.isArray(x.q.system) ? x.q.system : typeof x.q.system === 'string' ? [{ type: 'text', text: x.q.system }] : [];
    for (const b of sb) if (b && typeof b.text === 'string') sys.push({ text: b.text, from: 'system', header: isHeader(b.text) });
    for (const m of Array.isArray(x.q.messages) ? x.q.messages : []) {
      if (!m || typeof m !== 'object') continue;
      for (const b of blocksOf(m)) {
        if (b.type === 'tool_addition') { const d = toolDefOf(b); if (d) ops.push({ name: toolName(d), def: d, added: true, by: cur.request_id }); }
        else if (b.type === 'tool_removal') { const d = toolDefOf(b); if (d) ops.push({ name: toolName(d), removed: true }); }
        else if (m.role === 'system' && b.type === 'text' && typeof b.text === 'string') sys.push({ text: b.text, from: 'message', header: false });
      }
    }
    const base0 = Array.isArray(x.q.tools) ? x.q.tools.filter((t) => t && typeof t === 'object').map((t) => ({ name: toolName(t), def: t, added: false, by: cur.request_id })) : null;
    const th = x.q.thread && typeof x.q.thread === 'object' ? x.q.thread : null;
    const prevId = th && th.type === 'continue' ? th.previous_message_id : null;
    stack.push({ id: cur.request_id, sys, ops, base0, prevId });
    if (!prevId) break;
    cur = idx.byMsg.get(prevId) || null;
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    const s = stack[i];
    // a continuation's billing header is not added to the thread's system prompt again
    const sys = base && s.prevId ? base.sys.concat(s.sys.filter((b) => !b.header)) : s.sys;
    const m = new Map();
    if (!s.base0 && base && s.prevId) for (const t of base.tools) m.set(t.name, t);
    for (const t of (s.base0 || []).concat(s.ops)) { m.delete(t.name); if (!t.removed) m.set(t.name, t); }
    const rec = { sys, tools: [...m.values()] };
    ctxCache.set(s.id, rec);
    while (ctxCache.size > 300) ctxCache.delete(ctxCache.keys().next().value);
    base = rec;
  }
  return base;
}
function systemTextOf(rec) {
  const seen = new Set(), parts = [];
  for (const b of rec.sys) { if (b.header || !b.text.trim() || seen.has(b.text)) continue; seen.add(b.text); parts.push(b.text); }
  return parts.join('\n\n');
}
async function requestContext(requestId) {
  const e = entries().byReq.get(requestId);
  if (!e) return null;
  const rec = await contextChain(e);
  if (!rec) return null;
  return { systemText: systemTextOf(rec), tools: rec.tools.map((t) => ({ name: t.name, text: toolText(t.def) })) };
}
/** Content of a logged response: text, tool calls, thinking (empty when redacted). */
function responseBlocks(resp) {
  if (!resp || !Array.isArray(resp.content)) return null;
  return resp.content.map((b) => b.type === 'text' ? { type: 'text', text: b.text || '' }
    : b.type === 'tool_use' ? { type: 'tool_use', name: b.name, input: b.input }
    : b.type === 'thinking' ? { type: 'thinking', text: b.thinking && b.thinking !== '<REDACTED>' ? b.thinking : '' }
    : { type: b.type });
}
/** Text of a tool_result's content (text parts; other parts named by type). */
function resultText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return c == null ? '' : JSON.stringify(c, null, 2);
  return c.map((x) => (x && x.type === 'text' ? x.text || '' : '[' + ((x && x.type) || '?') + ']')).join('\n');
}
/**
 * What the request itself carries, in order: its system field, its tools field, then each message's blocks.
 * A thread continuation only carries the new messages; a request starting a thread (or outside one) carries everything.
 */
async function sentContentOf(e, x, p) {
  const q = x.q;
  const sb = Array.isArray(q.system) ? q.system : typeof q.system === 'string' ? [{ type: 'text', text: q.system }] : [];
  const system = sb.filter((b) => b && typeof b.text === 'string' && !isHeader(b.text) && b.text.trim()).map((b) => b.text).join('\n\n');
  const tools = Array.isArray(q.tools) ? q.tools.filter((t) => t && typeof t === 'object').map((t) => ({ name: toolName(t), text: toolText(t), bytes: splitMedia(t).text })) : null;
  // calls behind tool_result blocks (name, input): in this request, or in the response it continues
  const names = new Map();
  const note = (blocks) => { for (const b of blocks || []) if (b && b.type === 'tool_use' && b.id) names.set(b.id, b); };
  for (const m of Array.isArray(q.messages) ? q.messages : []) if (m && typeof m === 'object') note(blocksOf(m));
  if (p.prev) { const pe = entries().byMsg.get(p.prev); if (pe) { try { const y = await loadEntry(pe); note(y.resp && y.resp.content); } catch { /* previous request unreadable */ } } }
  const messages = [];
  for (const m of Array.isArray(q.messages) ? q.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const blocks = blocksOf(m).map((b) => {
      // bytes: text bytes, media payload excluded; media: { count, bytes } when the block carries images or documents
      const sm = splitMedia(b.__str ? b.text : b);
      const bytes = sm.text;
      const media = sm.count ? { media: { count: sm.count, bytes: sm.bytes } } : null;
      if (b.type === 'text') return { type: 'text', text: b.text || '', bytes };
      if (b.type === 'tool_result') { const u = names.get(b.tool_use_id); return { type: 'tool_result', name: u ? u.name : null, input: u && u.input, text: resultText(b.content), error: !!b.is_error, bytes, ...media }; }
      if (b.type === 'tool_use') return { type: 'tool_use', name: b.name, input: b.input, bytes };
      if (b.type === 'thinking') return { type: 'thinking', text: b.thinking && b.thinking !== '<REDACTED>' ? b.thinking : '', bytes };
      if (b.type === 'tool_addition') { const d = toolDefOf(b); return { type: 'tool_addition', name: toolName(d), text: d ? toolText(d) : '', bytes }; }
      if (b.type === 'tool_removal') { const d = toolDefOf(b); return { type: 'tool_removal', name: toolName(d), bytes }; }
      return { type: b.type || '?', bytes, ...media };
    });
    messages.push({ role: m.role, blocks });
  }
  const r = x.record && x.record.request;
  return { system, systemBytes: splitMedia(q.system).text, tools, messages, dropped: r && !r.keptAllMessages ? r.droppedMessages || 0 : 0 };
}
async function requestDetail(requestId) {
  const e = entries().byReq.get(requestId);
  if (!e) return null;
  const x = await loadEntry(e);
  const p = await partsOf(e);
  const eff = await effectiveOf(e);
  const rec = await contextChain(e);
  const settings = {};
  for (const k of SETTING_KEYS) if (x.q[k] !== undefined && k !== 'model') settings[k] = x.q[k];
  return {
    ...pick(e, ['request_id', 'session_id', 'query_source', 'timestamp', 'message_id', 'message_uuid']),
    model: x.q.model || e.model || null, compacted: x.compacted, threaded: p.threaded, chain: eff.chain, complete: eff.complete,
    sizes: eff.sizes, sent: p.sent, usage: p.usage, stop_reason: p.stop_reason, settings,
    response: responseBlocks(x.resp),
    sentContent: await sentContentOf(e, x, p),
    systemText: systemTextOf(rec),
    systemBlocks: rec.sys.map((b) => ({ from: b.from, header: b.header, bytes: Buffer.byteLength(b.text) })),
    tools: rec.tools.map((t) => ({ name: t.name, text: toolText(t.def), added: t.added, bytes: B(t.def), description: typeof t.def.description === 'string' ? t.def.description : null, input_schema: t.def.input_schema || null, extra: t.def.input_schema ? null : t.def })),
  };
}

// ---------- compaction ----------
/**
 * A request's record and the blocks to store by hash. Keeps every top-level key except metadata; drops the history
 * (keeps the last message) unless the request is part of a thread ("create" or "continue"): then all its messages.
 */
function makeRecord(e, q, resp, parts) {
  const blobs = [];
  const blob = (v) => { if (v === undefined) return null; const content = JSON.stringify(v); const hash = sha(content); blobs.push({ hash, content }); return hash; };
  const msgs = Array.isArray(q.messages) ? q.messages : [];
  const th = q.thread && typeof q.thread === 'object' ? q.thread : null;
  // a thread's first request ("create") carries its whole history, e.g. the summary of a conversation compaction
  const keepAll = !!(th && (th.type === 'continue' || th.type === 'create'));
  const kept = keepAll ? msgs : msgs.slice(-1);
  const dropped = keepAll ? [] : msgs.slice(0, -1);
  const sysMsgs = dropped.filter((m) => m && (m.role === 'system' || blocksOf(m).some((b) => b.type === 'tool_addition')));
  const request = {};
  for (const k of SETTING_KEYS) if (q[k] !== undefined) request[k] = q[k];
  request.systemHash = blob(q.system);
  request.toolsHash = blob(q.tools);
  request.systemMessagesHash = sysMsgs.length ? blob(sysMsgs) : null;
  request.messages = kept;
  request.keptAllMessages = keepAll;
  request.droppedMessages = dropped.length - sysMsgs.length;
  const extra = {};
  for (const k of Object.keys(q)) if (!SETTING_KEYS.includes(k) && !STRUCT_KEYS.includes(k) && q[k] !== undefined) extra[k] = q[k];
  request.otherKeys = Object.keys(extra);
  if (request.otherKeys.length) request.extra = extra;
  const record = { format: FORMAT, version: RECORD_VERSION, compactedAt: new Date().toISOString(), index: pick(e, INDEX_KEYS), request, parts, response: resp };
  return { record, blobs };
}
async function fileSize(f) { try { return (await fs.promises.stat(f)).size; } catch { return 0; } }
function writeAtomic(file, content) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Rereads the record and its blocks from disk and checks they rebuild the original request. */
async function verifyCompacted(e, q, resp, recordText) {
  const disk = await fs.promises.readFile(e.record, 'utf8');
  if (disk !== recordText) throw new Error('compacted record differs when read back');
  const f = JSON.parse(disk);
  for (const h of [f.request.systemHash, f.request.toolsHash, f.request.systemMessagesHash]) {
    if (!h) continue;
    const c = await fs.promises.readFile(path.join(cfg.compactDir, 'blobs', h + '.json'), 'utf8');
    if (sha(c) !== h) throw new Error('blob ' + h.slice(0, 12) + ' is corrupted');
  }
  const r = await fromRecord(f);
  if (!same(r.system, q.system)) throw new Error('system prompt differs when read back');
  if (!same(r.tools, q.tools)) throw new Error('tools differ when read back');
  // every top-level key, not only the settings (metadata is not kept: absent from q here)
  const keys = new Set([...Object.keys(q), ...Object.keys(r)].filter((k) => k !== 'messages' && k !== 'metadata'));
  for (const k of keys) if (!same(r[k], q[k])) throw new Error((SETTING_KEYS.includes(k) ? 'setting ' : 'key ') + k + ' differs when read back');
  const msgs = Array.isArray(q.messages) ? q.messages : [];
  const keepAll = f.request.keptAllMessages;
  if (keepAll && !same(r.messages, msgs)) throw new Error('messages differ when read back');
  if (!same(r.messages.slice(r.messages.length - f.request.messages.length), keepAll ? msgs : msgs.slice(-1))) throw new Error('messages differ when read back');
  if (!same(f.response, resp)) throw new Error('response differs when read back');
  if (!same(computeParts(r, 0, resp).toolDefs.map((t) => t.name), computeParts(q, 0, resp).toolDefs.map((t) => t.name))) throw new Error('tool list differs when read back');
  return true;
}
/** Goes through the requests still in their original form. dry: write nothing. */
async function compactRun(opts) {
  const dry = !!(opts && opts.dry);
  const remove = !!(opts && opts.remove);
  const onProgress = (opts && opts.onProgress) || (() => {});
  const idx = entries();
  const todo = idx.list.filter((e) => e.reqPath && fs.existsSync(e.reqPath));
  const res = { requests: todo.length, done: 0, skipped: 0, errors: [], bytesBefore: 0, bytesAfter: 0, freed: 0, removed: 0, blobsNew: 0, blobsShared: 0, compactDir: cfg.compactDir };
  const blobDir = path.join(cfg.compactDir, 'blobs'), reqDir = path.join(cfg.compactDir, 'requests');
  if (!dry) { fs.mkdirSync(blobDir, { recursive: true }); fs.mkdirSync(reqDir, { recursive: true }); }
  const seenBlobs = new Set();
  let n = 0;
  for (const e of todo) {
    n++;
    if (n % 25 === 0) onProgress(n, todo.length);
    let text, resp = null;
    try { text = await fs.promises.readFile(e.reqPath, 'utf8'); } catch { res.skipped++; continue; }
    if (e.respPath) { try { resp = await readJson(e.respPath); } catch { /* no response */ } }
    let q;
    try { q = JSON.parse(text); } catch { res.skipped++; res.errors.push(e.request_id + ': unreadable request'); continue; }
    const before = Buffer.byteLength(text) + (e.respPath ? await fileSize(e.respPath) : 0);
    const parts = computeParts(q, Buffer.byteLength(text), resp);
    const metaless = { ...q }; delete metaless.metadata;
    const { record, blobs } = makeRecord(e, metaless, resp, parts);
    const recordText = JSON.stringify(record);
    let after = Buffer.byteLength(recordText);
    for (const b of blobs) {
      if (seenBlobs.has(b.hash)) { res.blobsShared++; continue; }
      seenBlobs.add(b.hash);
      const f = path.join(blobDir, b.hash + '.json');
      if (fs.existsSync(f)) { res.blobsShared++; continue; }
      after += Buffer.byteLength(b.content); res.blobsNew++;
      if (!dry) writeAtomic(f, b.content);
    }
    res.bytesBefore += before; res.bytesAfter += after;
    if (dry) { res.done++; continue; }
    try {
      writeAtomic(e.record, recordText);
      await verifyCompacted(e, metaless, resp, recordText);
      fs.appendFileSync(path.join(cfg.compactDir, 'index.jsonl'), JSON.stringify({ ...pick(e, INDEX_KEYS), record: 'requests/' + e.request_id + '.json' }) + '\n');
      res.done++;
    } catch (err) { res.errors.push(e.request_id + ': ' + err.message); continue; }
    if (remove) {
      try { await fs.promises.unlink(e.reqPath); if (e.respPath) await fs.promises.unlink(e.respPath).catch(() => {}); res.removed++; res.freed += before; } catch (err) { res.errors.push(e.request_id + ': could not delete (' + err.message + ')'); }
    }
  }
  if (dry) res.freed = Math.max(0, res.bytesBefore - res.bytesAfter);
  else res.freed = Math.max(0, res.freed - (remove ? res.bytesAfter : 0));
  partsCache.clear(); effCache.clear(); ctxCache.clear(); merged = null;
  return res;
}
let estimateCache = null;
async function compactEstimate() {
  const dirStamp = cfg.dirs.concat([cfg.compactDir]).map((d) => { try { return fs.statSync(d).mtimeMs; } catch { return 0; } }).join(',');
  const stamp = entries().stamp + '|' + dirStamp;
  if (estimateCache && estimateCache.stamp === stamp) return estimateCache.res;
  const res = await compactRun({ dry: true });
  estimateCache = { stamp, res };
  return res;
}
let running = false;
async function compactRaw(opts) {
  if (running) throw new Error('compaction already in progress');
  running = true;
  try { estimateCache = null; return await compactRun({ ...opts, dry: false }); } finally { running = false; }
}

module.exports = { configure, rawAvailable, rawStamp, rawForSession, rawSessions, rawFolders, requestDetail, requestContext, loadRequest, compactEstimate, compactRaw, toolText, computeParts };
