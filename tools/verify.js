#!/usr/bin/env node
'use strict';
/*
 * Checks attribution on real sessions, without displaying any of their content.
 *   node tools/verify.js                 all sessions: ~/.claude/projects, Claude Desktop, imported
 *   node tools/verify.js <file.jsonl>    one session
 *   page options accepted: --dir, --desktop-dir, --no-desktop, --raw-dir, --raw-compact-dir
 * For each highlighted passage, checks that the text really exists, at the stated position, in the stated source,
 * and that this source was in the context before the text (same compaction epoch, or preserved across it).
 *
 * Also displays the shape of the data (field names, types, lengths — never the values, except the file
 * name of path fields) for context items and sub-agent calls.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { build, scanIndex, attachRaw, attachTranscriptContext, mergeRequestSources, RAW } = require('../src/server.js');
const { attribute, tokenize, eligible } = require('../src/attribution.js');

// page options (--dir, --desktop-dir, --no-desktop) are read by src/server.js; the rest is a path
const rest = []; for (let i = 2; i < process.argv.length; i++) { const a = process.argv[i]; if (a === '--dir' || a === '--desktop-dir' || a === '--raw-dir' || a === '--raw-compact-dir') i++; else if (!a.startsWith('--')) rest.push(a); }
const arg = rest[0];
let files = [];
if (arg && arg.endsWith('.jsonl')) files = [arg];
else {
  const root = arg || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, d);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl') && !f.startsWith('agent-')) files.push(path.join(dir, f));
  }
}
const desktop = { sessions: 0, withMetadata: 0, withTitle: 0, withFolder: 0, withAudit: 0, projects: 0, metadataShape: null };
(async () => {
if (!arg) {
  // same folders as the page, Claude Desktop included
  const idx = await scanIndex();
  const seen = new Set(files);
  const projects = new Set();
  for (const e of idx) {
    if (!seen.has(e.file)) { files.push(e.file); seen.add(e.file); }
    if (e.source !== 'desktop') continue;
    desktop.sessions++; projects.add(e.projectDir);
    if (e.title) desktop.withTitle++;
    if (e.projectCwd) desktop.withFolder++;
    if (fs.existsSync(e.auditFile)) desktop.withAudit++;
    try { const m = JSON.parse(fs.readFileSync(e.metaFile, 'utf8')); desktop.withMetadata++; const f = shape(m, '', 0); desktop.metadataShape = desktop.metadataShape || {}; for (const k in f) if (!(k in desktop.metadataShape)) desktop.metadataShape[k] = f[k]; } catch { /* no metadata */ }
  }
  desktop.projects = projects.size;
}
const same = (a, b) => tokenize(a).n.join(' ') === tokenize(b).n.join(' ');
/** Shape of a value: fields and types, no content. */
function shape(v, key, depth) {
  if (typeof v === 'string') return /path|file|dir|cwd/i.test(key || '') && v.length < 400 ? 'path(…/' + v.split(/[\\/]/).pop() + ')' : 'text(' + v.length + ')';
  if (Array.isArray(v)) return 'list(' + v.length + ')' + (v.length && depth < 2 ? ' of ' + JSON.stringify(shape(v[0], key, depth + 1)) : '');
  if (v && typeof v === 'object') {
    const ks = Object.keys(v);
    // keys that are data (identifiers, tool names): only their count is shown
    if (ks.length > 12 || ks.some((k) => /[:\/]|^toolu_|^[0-9a-f-]{20,}/i.test(k))) return 'object(' + ks.length + ' keys)';
    if (depth >= 2) return 'object'; const o = {}; for (const k of Object.keys(v)) o[k] = shape(v[k], k, depth + 1); return o; }
  return v === null ? 'null' : typeof v;
}
const shapes = {};
const origins = { entries: {}, midTurnMessages: {} };
const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
const agents = { calls: 0, withAgentId: 0, transcriptFound: 0, subagentFiles: 0, legacyFiles: 0, sidechainLinesInMain: 0, resultShape: null };
const rawSessionIds = new Set(RAW.rawAvailable() ? RAW.rawSessions() : []);
const rawCheck = { sessions: 0, sources: 0 };
const sum = { sessions: 0, answers: 0, spans: 0, bad: 0, ms: 0, kinds: {}, cats: {}, attachments: {} };
for (const file of files) {
  let rows;
  try { rows = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l, i) => { try { const r = JSON.parse(l); r.__line = i + 1; return r; } catch { return null; } }).filter(Boolean); }
  catch (e) { console.log('unreadable:', path.basename(file), e.message); continue; }
  for (const r of rows) {
    if (r.isSidechain) agents.sidechainLinesInMain++;
    if (r.type !== 'attachment' || !r.attachment) continue;
    const ty = r.attachment.type;
    sum.attachments[ty] = (sum.attachments[ty] || 0) + 1;
    if (ty === 'queued_command') bump(origins.midTurnMessages, ((r.attachment.origin && r.attachment.origin.kind) || '(missing)') + (r.attachment.isMeta ? ' (meta)' : ''));
    if (!shapes[ty]) shapes[ty] = { ...shape(r.attachment, '', 0), '(rendered)': Array.isArray(r.rendered) ? 'yes' : 'no' };
  }
  const subDir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  const subFiles = fs.existsSync(subDir) ? fs.readdirSync(subDir).filter((f) => f.endsWith('.jsonl')) : [];
  agents.subagentFiles += subFiles.length;
  const t0 = Date.now();
  const b = build(rows);
  // request bodies: their sources (exact system prompt, tool descriptions) are checked like the others
  let extraSources = [];
  if (rawSessionIds.size) {
    const sidRow = rows.find((r) => typeof r.sessionId === 'string' && !r.isSidechain);
    if (sidRow && rawSessionIds.has(sidRow.sessionId)) {
      const id = path.basename(file, '.jsonl');
      const r = await attachRaw(b, rows, { id, dir: path.dirname(file), file, subDir: path.join(path.dirname(file), id, 'subagents') }, {});
      extraSources = r.extra; rawCheck.sessions++; rawCheck.sources += r.extra.length;
    }
  }
  // requests recorded in the transcript (Claude Code ≥ 2.1.300): their sources are checked too, merged as the page does
  const tr = attachTranscriptContext(b, {});
  rawCheck.transcriptSources = (rawCheck.transcriptSources || 0) + tr.extra.length;
  extraSources = mergeRequestSources(extraSources, tr.extra, b.info.compactions, tr.byKey);
  const sources = attribute(b.turns, { keepText: true, extraSources, compactions: b.info.compactions });
  sum.ms += Date.now() - t0; sum.sessions++;
  const check = (text, spans, step, what) => {
    const line = step.line;
    for (const sp of spans) {
      sum.spans++;
      const S = sources[sp.src];
      sum.kinds[sp.kind + '/' + sp.conf] = (sum.kinds[sp.kind + '/' + sp.conf] || 0) + 1;
      sum.cats[S.cat] = (sum.cats[S.cat] || 0) + 1;
      const ok = same(text.slice(sp.s, sp.e), S.text.slice(sp.so, sp.so + sp.sl)) && (S.line == null || eligible(S, { line, epoch: step.epoch }));
      if (!ok) { sum.bad++; if (sum.bad <= 10) console.log('MISMATCH', path.basename(file), what, 'line', line, sp.kind, '→ source line', S.line); }
    }
  };
  for (const t of b.turns) if (t.prompt) bump(origins.entries, t.prompt.origin || '(missing)');
  for (const t of b.turns) for (const s of t.steps) {
    if (s.kind === 'tool' && s.cat === 'agent') {
      agents.calls++;
      if (s.agentId) { agents.withAgentId++; if (subFiles.includes('agent-' + s.agentId + '.jsonl')) agents.transcriptFound++; }
      if (!agents.resultShape && s.meta && s.meta.toolUseResult) agents.resultShape = shape(s.meta.toolUseResult, '', 0);
    }
    if (s.kind === 'text' && s.attr) { sum.answers++; check(s.text, s.attr.spans, s, 'answer'); }
    if (s.kind === 'tool' && s.argAttr) for (const a of s.argAttr) check(a.text, a.spans, s, 'argument');
  }
}
if (!arg || !arg.endsWith('.jsonl')) {
  const root = arg || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) { try { agents.legacyFiles += fs.readdirSync(path.join(root, d)).filter((f) => f.startsWith('agent-') && f.endsWith('.jsonl')).length; } catch { /* not a folder */ } }
}
console.log(JSON.stringify(sum, null, 2));
console.log('\nSub-agents:', JSON.stringify(agents, null, 2));
console.log('\nDeclared origin of entries:', JSON.stringify(origins, null, 2));
console.log('\nShape of context items (fields and types, no content):');
for (const ty of Object.keys(shapes).sort()) console.log('  ' + ty + ' ' + JSON.stringify(shapes[ty]));
console.log('\nClaude Desktop:', JSON.stringify(desktop, null, 2));
await rawReport(rawCheck);
console.log(sum.bad ? '✗ ' + sum.bad + ' mismatched passage(s)' : '✓ ' + sum.spans + ' passages verified in ' + sum.sessions + ' session(s)');
process.exit(sum.bad ? 1 : 0);
})();

/** Request bodies: counts, matching, folder sizes, shape of one request (field names and sizes, never the values). */
async function rawReport(rawCheck) {
  const B = (x) => (x === undefined ? 0 : Buffer.byteLength(JSON.stringify(x)));
  const out = { requests: 0, compacted: 0, sessions: 0, sessionsWithoutTranscript: 0, step: 0, subagent: 0, unmatched: 0, byQuerySource: {}, threads: 0, incompleteThreads: 0, verifiedSources: rawCheck };
  const sids = RAW.rawAvailable() ? RAW.rawSessions() : [];
  const idx = sids.length ? await scanIndex() : [];
  const known = new Set(idx.map((e) => path.basename(e.file, '.jsonl')).concat(idx.map((e) => e.id)));
  let sample = null;
  for (const sid of sids) {
    out.sessions++;
    if (!known.has(sid)) out.sessionsWithoutTranscript++;
    const list = await RAW.rawForSession(sid);
    for (const r of list) {
      out.requests++;
      if (r.compacted) out.compacted++;
      if (r.match.kind === 'step') out.step++; else if (r.match.kind === 'subagent') out.subagent++; else out.unmatched++;
      const qs = String(r.query_source || '(missing)').replace(/^agent:.*/, 'agent:…');
      out.byQuerySource[qs] = (out.byQuerySource[qs] || 0) + 1;
      if (r.threaded) { out.threads++; if (!r.complete) out.incompleteThreads++; }
      if (!sample || (!sample.compacted && r.compacted === false && r.toolSizes.length > sample.toolSizes.length)) sample = r;
    }
  }
  const pct = (n) => (out.requests ? Math.round((n / out.requests) * 1000) / 10 + '%' : '—');
  out.shares = { step: pct(out.step), subagent: pct(out.subagent), unmatched: pct(out.unmatched) };
  out.folders = RAW.rawFolders().map((f) => ({ folder: f.compact ? 'compacted' : 'raw', exists: f.exists, files: f.files, size: (f.bytes / 1e6).toFixed(2) + ' MB' }));
  console.log('\nRequest bodies:', JSON.stringify(out, null, 2));
  if (!sample) return;
  const q = await RAW.loadRequest(sample.request_id); // without metadata
  const shape = {};
  for (const k of Object.keys(q)) {
    const v = q[k];
    if (k === 'messages' && Array.isArray(v)) {
      const roles = {}, blocks = {};
      for (const m of v) { roles[m && m.role] = (roles[m && m.role] || 0) + 1; for (const b of Array.isArray(m && m.content) ? m.content : []) blocks[b && b.type] = (blocks[b && b.type] || 0) + 1; }
      shape[k] = { count: v.length, bytes: B(v), roles, blocks: blocks };
    } else if (k === 'system' && Array.isArray(v)) shape[k] = { count: v.length, bytes: B(v), fields: [...new Set(v.flatMap((b) => Object.keys(b || {})))] };
    else if (k === 'tools' && Array.isArray(v)) shape[k] = { count: v.length, bytes: B(v), fields: [...new Set(v.flatMap((t) => Object.keys(t || {})))] };
    else if (Array.isArray(v)) shape[k] = { count: v.length, bytes: B(v) };
    else if (v && typeof v === 'object') shape[k] = { fields: Object.keys(v), bytes: B(v) };
    else shape[k] = typeof v;
  }
  shape.metadata = 'removed on read, never shown';
  console.log('\nShape of one request (' + (sample.threaded ? 'thread, ' : '') + 'fields and sizes, no values):', JSON.stringify(shape, null, 2));
  console.log('Cumulative sizes of this request (bytes):', JSON.stringify(sample.sizes));
}
