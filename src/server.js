#!/usr/bin/env node
'use strict';
/*
 * claude-trace — local viewer for Claude Code sessions, attributing responses to their sources.
 *
 *   node claude-trace.js            reads ~/.claude/projects and opens http://127.0.0.1:4747
 *   node claude-trace.js --dir <path> [--dir <other>] [--port 4747] [--no-open] [--judge-model haiku]
 *
 * The judge (the "analyze rephrasings" button) calls `claude -p` with the signed-in Claude account.
 *
 * No dependencies, read-only, listens on 127.0.0.1 only.
 * The transcript format is internal to Claude Code and may change:
 * the parser ignores what it does not recognize instead of failing.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');

const INDEX_HTML = null; /*__INDEX_HTML__*/
const THREE_JS = null; /*__THREE_JS__*/ // { 'three.module.js': …, 'three.core.js': … } in the bundle
const { attribute, compactionModel } = require('./attribution'); /*__ATTRIBUTION__*/
const { judge, readCache, setParallel } = require('./judge'); /*__JUDGE__*/
const { staticLinks, analyzeTurn, analyzeSub, readFlow, readSubFlow, crossResolve } = require('./flow'); /*__FLOW__*/
const RAW = require('./raw'); /*__RAW__*/
const { createStats } = require('./stats'); /*__STATS__*/

// ---------- configuration ----------
const args = process.argv.slice(2);
const opt = { dirs: [], desktopDirs: [], desktop: true, port: 4747, open: true, judgeModel: 'haiku', flowModel: 'opus', parallel: 4, rawDirs: [], rawCompactDir: null, compactRaw: false, yes: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dir') opt.dirs.push(args[++i]);
  else if (a === '--port') opt.port = parseInt(args[++i], 10) || 4747;
  else if (a === '--no-open') opt.open = false;
  else if (a === '--judge-model') opt.judgeModel = args[++i] || 'haiku';
  else if (a === '--flow-model') opt.flowModel = args[++i] || 'opus';
  else if (a === '--parallel') opt.parallel = Math.max(1, parseInt(args[++i], 10) || 4);
  else if (a === '--desktop-dir') opt.desktopDirs.push(args[++i]);
  else if (a === '--no-desktop') opt.desktop = false;
  else if (a === '--raw-dir') opt.rawDirs.push(args[++i]);
  else if (a === '--raw-compact-dir') opt.rawCompactDir = args[++i];
  else if (a === '--compact-raw') opt.compactRaw = true;
  else if (a === '--yes') opt.yes = true;
  else if (a === '-h' || a === '--help') {
    console.log('Usage: node claude-trace.js [--dir <projects dir>]... [--desktop-dir <dir>]... [--no-desktop] [--port 4747] [--no-open] [--judge-model haiku] [--flow-model opus] [--parallel 4] [--raw-dir <dir>]... [--raw-compact-dir <dir>]\n       node claude-trace.js --compact-raw [--raw-dir <dir>]... [--raw-compact-dir <dir>] [--yes]');
    process.exit(0);
  }
}
setParallel(opt.parallel);
function expand(p) {
  if (!p) return p;
  if (p === '~' || p.startsWith('~/')) return path.join(os.homedir(), p.slice(1));
  return path.resolve(p);
}
if (!opt.dirs.length) {
  const base = process.env.CLAUDE_CONFIG_DIR ? expand(process.env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
  opt.dirs.push(path.join(base, 'projects'));
}
const ROOTS = opt.dirs.map(expand);
// imported sessions (a colleague's export, for example): always read in addition to the given folders
const IMPORT_ROOT = path.join(os.homedir(), '.claude-trace', 'imports');
if (!ROOTS.includes(IMPORT_ROOT)) ROOTS.push(IMPORT_ROOT);
// chat conversations (claude.ai and the desktop app), imported from the claude.ai data export
const CHAT_ROOT = path.join(os.homedir(), '.claude-trace', 'claude-ai');
if (!ROOTS.includes(CHAT_ROOT)) ROOTS.push(CHAT_ROOT);

// local sessions of the Claude Desktop app (Cowork and conversations held on the device)
function defaultDesktopRoots() {
  const home = os.homedir();
  const apps = process.platform === 'darwin' ? [path.join(home, 'Library', 'Application Support')]
    : process.platform === 'win32' ? [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)
    : [process.env.XDG_CONFIG_HOME || path.join(home, '.config')];
  const out = [];
  for (const a of apps) for (const name of ['Claude', 'Claude-3p']) out.push(path.join(a, name, 'local-agent-mode-sessions'));
  return out;
}
const DESKTOP_ROOTS = !opt.desktop ? [] : (opt.desktopDirs.length ? opt.desktopDirs.map(expand) : defaultDesktopRoots());
// request bodies (phase 4): written by Claude Code with OTEL_LOG_RAW_API_BODIES=file:<dir>
const RAW_DIRS = opt.rawDirs.length ? opt.rawDirs.map(expand) : [path.join(os.homedir(), '.claude-trace', 'raw')];
const RAW_COMPACT_DIR = expand(opt.rawCompactDir || process.env.CLAUDE_TRACE_RAW_COMPACT_DIR || path.join(os.homedir(), '.claude-trace', 'raw-compact'));
RAW.configure({ dirs: RAW_DIRS, compactDir: RAW_COMPACT_DIR, locate: async (sessionId) => {
  const e = (await scanIndex()).find((x) => x.id === sessionId || path.basename(x.file, '.jsonl') === sessionId);
  return e ? { file: e.file, subDir: e.subDir || path.join(e.dir, path.basename(e.file, '.jsonl'), 'subagents') } : null;
} });

const BLOB_LIMIT = 6000;   // beyond this, the text is served on demand
const BLOB_PREVIEW = 1500;

// ---------- reading files ----------
function readLines(file, onLine) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let n = 0;
    rl.on('line', (line) => { n++; if (line.trim()) onLine(line, n); });
    rl.on('close', () => resolve(n));
    stream.on('error', reject);
  });
}

async function scanIndex() {
  const out = [];
  for (const root of ROOTS) {
    let projects;
    try { projects = await fs.promises.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const p of projects) {
      if (!p.isDirectory()) continue;
      const dir = path.join(root, p.name);
      let files;
      try { files = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
      let projectName = null;
      if (root === CHAT_ROOT) { try { projectName = JSON.parse(await fs.promises.readFile(path.join(dir, '_project.json'), 'utf8')).name || null; } catch { /* no name */ } }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.startsWith('agent-')) continue;
        const file = path.join(dir, f.name);
        let st;
        try { st = await fs.promises.stat(file); } catch { continue; }
        if (!st.size) continue;
        const id = f.name.slice(0, -6);
        out.push({ key: p.name + '/' + id, id, projectDir: p.name, dir, file, mtimeMs: st.mtimeMs, size: st.size, imported: root === IMPORT_ROOT, source: root === IMPORT_ROOT ? 'import' : root === CHAT_ROOT ? 'chat' : 'code', projectName });
      }
    }
  }
  for (const root of DESKTOP_ROOTS) await scanDesktop(root, out);
  await attachDesktopCode(out);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/*
 * Claude Desktop stores each session under local-agent-mode-sessions/<org>/<account>/:
 *   local_<id>.json                                  metadata (title, selected folders, model…)
 *   local_<id>/.claude/projects/<dir>/<uuid>.jsonl   transcript, in the same format as Claude Code
 *   local_<id>/.claude/projects/<dir>/<uuid>/subagents/agent-*.jsonl
 * This layout is not documented for the consumer app: anything that does not fit is ignored.
 */
const desktopMetaCache = new Map(); // file -> { mtimeMs, meta }
async function readDesktopMeta(file) {
  let st;
  try { st = await fs.promises.stat(file); } catch { return null; }
  const hit = desktopMetaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.meta;
  let meta = null;
  try { const m = JSON.parse(await fs.promises.readFile(file, 'utf8')); if (m && typeof m === 'object') meta = m; } catch { /* unreadable */ }
  desktopMetaCache.set(file, { mtimeMs: st.mtimeMs, meta });
  return meta;
}
const desktopSlug = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'x';
function desktopGroup(meta, space) {
  const folders = meta && (meta.userSelectedFolders || meta.selectedFolders);
  const folder = Array.isArray(folders) && typeof folders[0] === 'string' ? folders[0] : null;
  if (folder) return { projectDir: 'desktop~' + desktopSlug(folder), name: folder.split(/[\\/]/).filter(Boolean).pop() || folder, cwd: folder };
  const spaceName = meta && (meta.spaceName || meta.projectName);
  if (typeof spaceName === 'string' && spaceName) return { projectDir: 'desktop~space-' + desktopSlug(spaceName), name: spaceName, cwd: null };
  const puids = meta && meta.userSelectedProjectUuids;
  const sp = space || (Array.isArray(puids) && typeof puids[0] === 'string' ? puids[0] : null) || (meta && (meta.spaceId || meta.projectId));
  if (typeof sp === 'string' && sp) return { projectDir: 'desktop~space-' + desktopSlug(sp), name: 'Project ' + sp.slice(0, 8), cwd: null };
  return { projectDir: 'desktop~sessions', name: 'No project', cwd: null };
}
/**
 * A Desktop session's metadata file holds part of the context the transcript does not record:
 * the full system prompt, enabled connector tools, remote MCP servers and a few settings.
 * They are added at the start of the session as context items (line 0), for highlighting and the comparator.
 */
function desktopContextRows(meta) {
  if (!meta) return [];
  const rows = [];
  const at = typeof meta.createdAt === 'number' ? new Date(meta.createdAt).toISOString() : null;
  const add = (attachment) => rows.push({ type: 'attachment', timestamp: at, __line: 0, attachment });
  if (typeof meta.systemPrompt === 'string' && meta.systemPrompt) add({ type: 'desktop_system_prompt', content: meta.systemPrompt });
  // "<server uuid>:<tool>-<hash>": keep the tool name
  const tools = meta.enabledMcpTools && typeof meta.enabledMcpTools === 'object'
    ? Object.entries(meta.enabledMcpTools).filter(([, on]) => on).map(([k]) => k.replace(/^[0-9a-f-]{36}:/i, '').replace(/-[0-9a-f]{32}$/i, '')).sort() : [];
  if (tools.length) add({ type: 'desktop_mcp_tools', names: tools, content: tools.join('\n') });
  if (Array.isArray(meta.remoteMcpServersConfig) && meta.remoteMcpServersConfig.length) {
    const servers = meta.remoteMcpServersConfig.map((x) => (x && (x.name || x.displayName || x.url)) || '?').map(String);
    add({ type: 'desktop_mcp_servers', names: servers, content: JSON.stringify(meta.remoteMcpServersConfig, null, 2) });
  }
  const settings = {};
  for (const k of ['model', 'effortOverride', 'memoryEnabled', 'skillsEnabled', 'pluginsEnabled', 'hostLoopMode', 'isArchived']) if (meta[k] != null) settings[k] = meta[k];
  if (Object.keys(settings).length) add({ type: 'desktop_settings', content: JSON.stringify(settings, null, 2) });
  if (typeof meta.memoryGuidelinesTemplate === 'string' && meta.memoryGuidelinesTemplate) add({ type: 'desktop_memory_guidelines', content: meta.memoryGuidelinesTemplate });
  return rows;
}
/*
 * Claude Desktop's Code tab (change 20, D36): claude-code-sessions/<org>/<account>/local_<id>.json holds the
 * app's metadata (title, model, permission mode, dates) of sessions whose transcript is a Claude Code transcript
 * in ~/.claude/projects. Read-only. A metadata file is attached to a transcript only when one of its top-level
 * string values is that transcript's session id (a "local_" prefix removed); nothing is matched by folder or date.
 * desktopCodeStats counts what matched and what did not.
 */
const desktopCodeRoots = () => [...new Set(DESKTOP_ROOTS.map((r) => path.join(path.dirname(r), 'claude-code-sessions')))];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let desktopCodeStats = { metaFiles: 0, matched: 0, unmatched: 0, transcriptUnavailable: 0 };
async function attachDesktopCode(out) {
  const files = [];
  const walk = async (dir, depth) => {
    let items;
    try { items = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory() && depth < 4 && !it.name.startsWith('.')) await walk(full, depth + 1);
      else if (it.isFile() && /^local_.*\.json$/.test(it.name)) files.push(full);
    }
  };
  for (const root of desktopCodeRoots()) await walk(root, 0);
  const stats = { metaFiles: 0, matched: 0, unmatched: 0, transcriptUnavailable: 0 };
  const byId = new Map();
  for (const file of files) {
    const meta = await readDesktopMeta(file);
    if (!meta) continue;
    stats.metaFiles++;
    const rec = { file, meta, hit: false };
    for (const v of Object.values(meta)) if (typeof v === 'string') { const id = v.replace(/^local_/, ''); if (UUID_RE.test(id) && !byId.has(id)) byId.set(id, rec); }
  }
  for (const e of out) {
    if (e.source !== 'code') continue;
    const rec = byId.get(e.id);
    if (!rec) continue;
    rec.hit = true;
    const m = rec.meta;
    const d = {};
    for (const k of ['title', 'model', 'permissionMode', 'createdAt', 'lastActivityAt', 'isArchived']) if (m[k] != null && typeof m[k] !== 'object') d[k] = m[k];
    e.desktopCode = d;
    e.codeMetaFile = rec.file;
    if (typeof m.title === 'string' && m.title.trim()) e.title = m.title.trim();
  }
  for (const rec of new Set(byId.values())) if (rec.hit) stats.matched++;
  stats.unmatched = stats.metaFiles - stats.matched;
  for (const rec of new Set(byId.values())) if (!rec.hit && rec.meta.transcriptUnavailable === true) stats.transcriptUnavailable++;
  desktopCodeStats = stats;
}
async function scanDesktop(root, out) {
  // space: the app's project id when the session is stored under spaces/<id>/
  const walk = async (dir, depth, space) => {
    let items;
    try { items = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (!it.isDirectory() || it.name.startsWith('.')) continue;
      const full = path.join(dir, it.name);
      if (it.name.startsWith('local_')) await addDesktopSession(full, it.name, dir, out, space);
      else if (depth < 5 && !['memory', 'uploads', 'outputs', 'node_modules'].includes(it.name)) await walk(full, depth + 1, it.name === 'spaces' ? null : depth >= 1 && path.basename(dir) === 'spaces' ? it.name : space);
    }
  };
  await walk(root, 0, null);
}
async function addDesktopSession(sessionDir, sid, parent, out, space) {
  const meta = await readDesktopMeta(path.join(parent, sid + '.json'));
  const group = desktopGroup(meta, space);
  const title = meta && typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : null;
  const common = { source: 'desktop', projectDir: group.projectDir, projectName: group.name, projectCwd: group.cwd, title, metaFile: path.join(parent, sid + '.json'), auditFile: path.join(sessionDir, 'audit.jsonl') };
  let found = 0;
  const projects = path.join(sessionDir, '.claude', 'projects');
  let dirs = [];
  try { dirs = await fs.promises.readdir(projects, { withFileTypes: true }); } catch { /* no Claude Code transcript */ }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(projects, d.name);
    let files;
    try { files = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    const transcripts = files.filter((f) => f.isFile() && f.name.endsWith('.jsonl') && !f.name.startsWith('agent-'));
    for (const f of transcripts) {
      const file = path.join(dir, f.name);
      let st;
      try { st = await fs.promises.stat(file); } catch { continue; }
      if (!st.size) continue;
      const cli = f.name.slice(0, -6);
      // a Desktop session usually has a single transcript; otherwise each one gets its own key
      const id = transcripts.length > 1 ? sid + '.' + cli : sid;
      out.push({ ...common, key: group.projectDir + '/' + id, id, dir, file, mtimeMs: st.mtimeMs, size: st.size, subDir: path.join(dir, cli, 'subagents'), format: 'transcript' });
      found++;
    }
  }
  if (found) return;
  // conversation without a Claude Code transcript (the app's chat, for example): its audit.jsonl log
  // holds the messages, tool calls and their results, in the same message format
  let st;
  try { st = await fs.promises.stat(common.auditFile); } catch { return; }
  if (!st.size) return;
  out.push({ ...common, key: group.projectDir + '/' + sid, id: sid, dir: sessionDir, file: common.auditFile, mtimeMs: st.mtimeMs, size: st.size, subDir: path.join(sessionDir, 'subagents'), format: 'audit' });
}

// ---------- interpreting a line ----------
const REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/g;

/** An entry with no declared origin (older transcripts) is treated as human. */
const isHuman = (origin) => !(origin && origin.kind && origin.kind !== 'human');
// origin.kind values whose sender is known; any other kind is shown as is and counted (info.unknownOrigin)
const AGENT_ORIGINS = new Set(['peer', 'coordinator']);
const TASK_ORIGIN = 'task-notification';
const INTERRUPT_RE = /^\[Request interrupted by user( for tool use)?\]$/;
/**
 * Label of a message that did not come from the user: task notification, another agent, or an unknown origin.
 * Returns null for a human (or undeclared) origin. unknown: the kind is not recognised (never guessed).
 */
function originLabel(origin, text) {
  const kind = origin && typeof origin.kind === 'string' ? origin.kind : null;
  if (kind === TASK_ORIGIN || /^<task-notification>/.test(text || '')) return { label: 'Task notification', cat: 'context', kind: kind || TASK_ORIGIN };
  if (!kind || kind === 'human') return null;
  if (AGENT_ORIGINS.has(kind)) return { label: 'Message from another agent · ' + clip(typeof origin.name === 'string' && origin.name ? origin.name : kind, 40), cat: 'agent', kind };
  return { label: 'Origin · ' + clip(kind, 40), cat: 'context', kind, unknown: true };
}

function blocksOf(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : [];
}

/** Separates, in a "user" line, the typed text from the injected context. */
function readUserLine(r) {
  const blocks = blocksOf(r.message && r.message.content);
  const toolResults = blocks.filter((b) => b.type === 'tool_result');
  const injected = [];
  const texts = [];
  let images = 0;
  for (const b of blocks) {
    if (b.type === 'image' || b.type === 'document') { images++; continue; }
    if (b.type !== 'text' || typeof b.text !== 'string') continue;
    let rest = b.text.replace(REMINDER_RE, (_, inner) => { injected.push(inner.trim()); return ''; }).trim();
    if (rest) texts.push(rest);
  }
  let text = texts.join('\n\n');
  let command = null;
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (cmd) {
    const a = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
    command = (cmd[1].trim() + ' ' + (a ? a[1].trim() : '')).trim();
  }
  const taskNotification = /^<task-notification>/.test(text) || !!(r.origin && r.origin.kind === TASK_ORIGIN);
  const localOutput = !taskNotification && /^<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|bash-input)>/.test(text);
  // "[Request interrupted by user]" is written by Claude Code when the user stops a turn: not an entry
  const interrupted = !toolResults.length && !images && INTERRUPT_RE.test(text);
  const isPrompt = !toolResults.length && !r.isMeta && !r.isCompactSummary && !localOutput && !taskNotification && !interrupted && (text.length > 0 || images > 0);
  return { blocks, toolResults, injected, text, images, command, isPrompt, localOutput, taskNotification, interrupted };
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content, null, 2);
  return content.map((b) => {
    if (!b || typeof b !== 'object') return String(b);
    if (b.type === 'text') return b.text || '';
    if (b.type === 'image') {
      const src = b.source || {};
      const kb = src.data ? Math.round((src.data.length * 3) / 4 / 1024) : 0;
      return '[image ' + (src.media_type || '') + (kb ? ', ' + kb + ' KB' : '') + ']';
    }
    if (b.type === 'tool_reference') return '[tool loaded: ' + (b.tool_name || '') + ']';
    return '[' + (b.type || 'block') + '] ' + JSON.stringify(b).slice(0, 2000);
  }).join('\n');
}

function isMemoryPath(p) {
  return /(^|[\\/])(CLAUDE(\.local)?\.md|AGENTS\.md|MEMORY\.md)$/i.test(p) || /[\\/]\.claude[\\/]rules[\\/]/.test(p) || /[\\/]memory[\\/][^\\/]+\.md$/i.test(p);
}
function isSkillPath(p) {
  return /[\\/]skills?[\\/].*SKILL\.md$/i.test(p) || /[\\/]\.claude[\\/](skills|commands)[\\/]/.test(p);
}

/** Origin of a tool call: where the information it brings into the context comes from. */
function categorize(name, input) {
  if (!name) return { cat: 'internal' };
  // claude.ai chat names: "server:tool" for a connector, web_search / web_fetch for the web
  if (/^(web_search|web_fetch|fetch|brave_search)$/.test(name)) return { cat: 'web' };
  const colon = /^([^:\s]+):(.+)$/.exec(name);
  if (colon) return { cat: 'mcp', server: colon[1], tool: colon[2] };
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    return { cat: 'mcp', server: parts[1] || '', tool: parts.slice(2).join('__') };
  }
  const fp = (input && (input.file_path || input.path || input.notebook_path)) || '';
  if (['Read', 'Glob', 'Grep', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'NotebookRead', 'LS'].includes(name)) {
    if (typeof fp === 'string' && isMemoryPath(fp)) return { cat: 'memory' };
    if (typeof fp === 'string' && isSkillPath(fp)) return { cat: 'skill' };
    return { cat: 'file' };
  }
  if (['Bash', 'BashOutput', 'KillShell', 'KillBash', 'Monitor'].includes(name)) return { cat: 'shell' };
  if (['WebSearch', 'WebFetch'].includes(name)) return { cat: 'web' };
  if (name === 'Skill' || name === 'SlashCommand') return { cat: 'skill' };
  if (name === 'Agent' || name === 'Task') return { cat: 'agent' };
  // the answer to a question asked by the model is written by the user
  if (name === 'AskUserQuestion') return { cat: 'user' };
  return { cat: 'internal' };
}

const ATTACHMENT_LABELS = {
  prompt_snapshot: 'System prompt',
  skill_listing: 'Available skills',
  mcp_instructions_delta: 'MCP server instructions',
  deferred_tools_delta: 'Deferred tools',
  agent_listing_delta: 'Subagent types',
  environment: 'Environment',
  model: 'Model',
  date: 'Date',
  session_context: 'Session context',
  credential_org: 'Organization',
  remote_session_change: 'Remote session',
  edited_text_file: 'File changed on disk',
  deferred_tools_record: 'Deferred tools record',
  queued_command: 'Message sent during the turn',
  attached_file: 'Attachment',
  desktop_system_prompt: 'System prompt (Claude Desktop)',
  desktop_mcp_tools: 'Enabled connector tools',
  desktop_mcp_servers: 'Remote MCP servers',
  desktop_settings: 'Session settings',
  desktop_memory_guidelines: 'Memory guidelines',
  instructions: 'Instructions',
  output_style: 'Output style',
  output_style_instructions: 'Output style instructions',
  total_tokens_reminder: 'Token budget reminder',
  task_reminder: 'Task list reminder',
  task_status: 'Background task status',
  silent_turn_reminder: 'Silent turn reminder',
  command_permissions: 'Command permissions',
  auto_mode: 'Auto mode',
  auto_mode_exit: 'Auto mode exit',
};
/** Path of a memory file (CLAUDE.md, rules, notes) mentioned in a context item, whatever its type. */
function memoryPathOf(a, depth) {
  if (!a || typeof a !== 'object') return null;
  for (const v of Array.isArray(a) ? a.slice(0, 20) : Object.values(a)) {
    if (typeof v === 'string') { if (v.length < 400 && isMemoryPath(v)) return v; }
    else if (v && typeof v === 'object' && (depth || 0) < 2) { const p = memoryPathOf(v, (depth || 0) + 1); if (p) return p; }
  }
  return null;
}
function attachmentCat(a) {
  const t = String((a && a.type) || '').toLowerCase();
  if (/memory|claude_md|claudemd|instructions_loaded|rules/.test(t) && !/mcp/.test(t)) return 'memory';
  if (!/edited|snapshot|listing|delta/.test(t) && memoryPathOf(a)) return 'memory';
  if (/skill/.test(t)) return 'skill';
  if (/file|directory|selected_lines|opened/.test(t)) return 'file';
  return 'context';
}
function attachmentLabel(a) {
  const memory = attachmentCat(a) === 'memory';
  const p = (memory && memoryPathOf(a)) || a.path || a.filename || a.file_path || (a.content && a.content.path);
  const name = typeof p === 'string' ? p.split(/[\\/]/).pop() : null;
  if (memory) return 'Memory' + (name ? ' · ' + name : '');
  return (ATTACHMENT_LABELS[a.type] || a.type || 'Context item') + (name ? ' · ' + name : '');
}
function attachmentText(a, r) {
  if (Array.isArray(r.rendered) && r.rendered.length) {
    return r.rendered.map((x) => (x && typeof x.content === 'string' ? x.content : x && Array.isArray(x.content) ? resultText(x.content) : JSON.stringify(x))).join('\n\n')
      .replace(/^<system-reminder>\n?/, '').replace(/\n?<\/system-reminder>$/, '');
  }
  if (Array.isArray(a.systemPrompt)) return a.systemPrompt.join('\n\n────────\n\n');
  if (typeof a.content === 'string') return a.content;
  if (a.content && typeof a.content.content === 'string') return a.content.content;
  if (typeof a.text === 'string') return a.text;
  const { type, ...rest } = a;
  return Object.keys(rest).length ? JSON.stringify(rest, null, 2) : '';
}
const clip = (s, n) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s; };
const shortHash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);

// ---------- building a chat ----------
/*
 * Contracts shared by attribution, judge, flow and stats (see AUDIT.md, plan step 1):
 *
 * 1. Journal rows. A "system" row whose subtype is in SYSTEM_LOG is application bookkeeping that never
 *    reaches the model (measured: no away_summary text in any later request). It becomes a step of
 *    kind 'log': never a source, never judged, never given a verdict. Subtypes in SYSTEM_CONTEXT stay
 *    context steps. Any other subtype is not guessed: it becomes a 'log' step with unknown: true and is
 *    counted in info.unknownSystem.
 * 2. Compaction. A compact_boundary row starts a new epoch. Every step and prompt carries
 *    epoch (when it entered) and liveTo (last epoch in which it is still in the context: its own epoch,
 *    extended for the messages Claude Code preserves across the boundary, compactMetadata.preservedMessages).
 *    Claude Desktop session metadata carries permanent: true. The summary row carries compactSummary: true.
 *    Eligibility of a source for a target: attribution.eligible(S, T). info.compactions lists the boundaries.
 * 3. Stable identifier. Every step carries uid, derived from the row uuid (or tool_use id) and the block
 *    position, never from its rank in the session: prepending rows (Desktop metadata) or re-importing
 *    leaves it unchanged. A source is identified by attribution.sourceKey(S) = uid + '#' + part.
 *    sid stays a per-read sequence number for display and must not be stored in a cache.
 * 4. Messages not typed by the user (change 8). "[Request interrupted by user]" rows are 'log' steps
 *    (subtype 'interrupted'), never entries. Task notifications and messages from another agent keep
 *    their origin in the label (originLabel); an unrecognised origin.kind is shown as is, flagged
 *    unknownOrigin and counted in info.unknownOrigin. An API error or <synthetic> text is never final.
 * 5. Model requests (changes 16, 18). t.calls[msg] (and subagent.calls) keeps ctx, out, cr and adds, only when
 *    recorded: cw, cw5m, cw1h, think, stop, stopDetails, requestedModel, effort, perTurnEffort, thinkingDisplay,
 *    cacheMiss, appliedEdits, requestId; then req (key of the request recorded in the transcript, served by
 *    /api/request?req=<req>&id=<chat key>), exact (its system prompt and tools are recorded) and chainIncomplete.
 *    Sources taken from a request carry via: 'transcript' (preferred) or 'raw' (request body).
 */
const SYSTEM_LOG = new Set(['turn_duration', 'api_error', 'away_summary', 'informational', 'bridge_status', 'compact_boundary']);
const SYSTEM_CONTEXT = new Set(['init', 'local_command']);
const uidOf = (r, suffix) => (r.uuid || 'L' + r.__line) + (suffix != null ? ':' + suffix : '');

/*
 * Format layer (change 17). The transcript format is internal to Claude Code and changes between releases.
 * FORMAT lists every name this parser knows, per category: what it reads and what it knowingly ignores
 * (observed on Claude Code 2.1.45 to 2.1.337 and on Claude Desktop's audit.jsonl). Anything else is not
 * guessed: it is counted per Claude Code version (row.version, else the last version seen in the file)
 * in info.formatUnknown = { '<version>': { <category>: { <name>: count } } }, exposed as chat.formatUnknown.
 * System subtypes follow contract 1 (SYSTEM_LOG ∪ SYSTEM_CONTEXT); origin kinds follow contract 4.
 */
const FORMAT = {
  row: new Set([
    // read
    'user', 'assistant', 'attachment', 'system', 'summary', 'custom-title', 'ai-title', 'api-request', 'api-request-shape', 'api-request-blob',
    // known, not read: application bookkeeping
    'atis-latch', 'last-prompt', 'session-owner', 'queue-operation', 'mode', 'agent-setting', 'permission-mode', 'agent-name', 'worktree-state',
    'cost-state', 'relocated', 'tools-used', 'file-history-snapshot', 'file-history-delta', 'pr-link', 'api-request-route', 'artifact-autoreact-ledger',
    'isolation-latch', 'artifact-comment-monitor', 'frame-link', 'bridge-session',
    // known, not read: Claude Desktop audit.jsonl (Agent SDK stream messages)
    'result', 'rate_limit_event', 'tool_use_summary', 'command_lifecycle',
  ]),
  attachment: new Set([
    'output_style', 'deferred_tools_record', 'prompt_snapshot', 'environment', 'date', 'model', 'session_context', 'credential_org', 'output_style_instructions',
    'task_reminder', 'task_status', 'deferred_tools_delta', 'queued_command', 'mcp_instructions_delta', 'edited_text_file', 'skill_listing', 'remote_session_change',
    'agent_listing_delta', 'instructions', 'silent_turn_reminder', 'auto_mode', 'auto_mode_exit', 'total_tokens_reminder', 'read_truncation_notice',
    'command_permissions', 'structured_output', 'compact_file_reference', 'file',
    // written by claude-trace itself (Desktop metadata, claude.ai import)
    'desktop_system_prompt', 'desktop_mcp_tools', 'desktop_mcp_servers', 'desktop_settings', 'desktop_memory_guidelines', 'attached_file',
  ]),
  userBlock: new Set(['text', 'tool_result', 'image', 'document']),
  assistantBlock: new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use', 'mcp_tool_use',
    // documented server-tool results: shown as raw blocks
    'web_search_tool_result', 'web_fetch_tool_result', 'mcp_tool_result', 'code_execution_tool_result', 'bash_code_execution_tool_result',
    'text_editor_code_execution_tool_result', 'tool_search_tool_result']),
  resultBlock: new Set(['text', 'image', 'document', 'tool_reference', 'search_result']),
  // messages recorded in api-request-blob rows (wire format)
  blobRole: new Set(['user', 'assistant', 'system']),
  blobBlock: new Set(['text', 'image', 'document', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'tool_addition', 'tool_removal', 'server_tool_use', 'mcp_tool_use', 'tool_reference']),
  origin: new Set(['human', 'peer', 'coordinator', 'task-notification']),
};
/** Counts, in acc, every name of row r that FORMAT does not know. Returns acc. */
function countFormat(r, version, acc) {
  const v = String(version || '?');
  const add = (cat, name) => { const o = acc[v] || (acc[v] = {}); const c = o[cat] || (o[cat] = {}); name = String(name); c[name] = (c[name] || 0) + 1; };
  const type = typeof r.type === 'string' ? r.type : '(none)';
  if (!FORMAT.row.has(type)) add('row', type);
  if (r.origin && r.origin.kind != null && !FORMAT.origin.has(r.origin.kind)) add('origin', r.origin.kind);
  if (type === 'system') { const sub = r.subtype || '(none)'; if (!SYSTEM_LOG.has(sub) && !SYSTEM_CONTEXT.has(sub)) add('system', sub); }
  if (type === 'attachment' && r.attachment && typeof r.attachment === 'object') {
    if (!FORMAT.attachment.has(r.attachment.type)) add('attachment', r.attachment.type == null ? '(none)' : r.attachment.type);
    const o = r.attachment.origin;
    if (o && o.kind != null && !FORMAT.origin.has(o.kind)) add('origin', o.kind);
  }
  const blocks = (m, known, cat) => {
    if (!m || typeof m !== 'object' || typeof m.content === 'string' || m.content == null) return;
    if (!Array.isArray(m.content)) { add(cat, '(' + typeof m.content + ')'); return; }
    for (const b of m.content) {
      if (!b || typeof b !== 'object') continue;
      if (!known.has(b.type)) add(cat, b.type == null ? '(none)' : b.type);
      if (b.type === 'tool_result' && Array.isArray(b.content)) for (const x of b.content) if (x && typeof x === 'object' && !FORMAT.resultBlock.has(x.type)) add('resultBlock', x.type == null ? '(none)' : x.type);
    }
  };
  if (type === 'user') blocks(r.message, FORMAT.userBlock, 'userBlock');
  else if (type === 'assistant') blocks(r.message, FORMAT.assistantBlock, 'assistantBlock');
  else if (type === 'api-request-blob' && r.message && typeof r.message === 'object') {
    if (!FORMAT.blobRole.has(r.message.role)) add('blobRole', r.message.role == null ? '(none)' : r.message.role);
    blocks(r.message, FORMAT.blobBlock, 'blobBlock');
  }
  return acc;
}
/** Adds the counts of b into a (both { version: { category: { name: n } } }). */
function mergeFormat(a, b) {
  for (const [v, cats] of Object.entries(b || {})) for (const [cat, names] of Object.entries(cats)) for (const [n, c] of Object.entries(names)) {
    const o = a[v] || (a[v] = {}); const x = o[cat] || (o[cat] = {}); x[n] = (x[n] || 0) + c;
  }
  return a;
}
const formatTotal = (f) => Object.values(f || {}).reduce((n, cats) => n + Object.values(cats).reduce((m, names) => m + Object.values(names).reduce((k, c) => k + c, 0), 0), 0);

/*
 * Tool result spilled to <session>/tool-results/ (change 18): Claude Code keeps a large result on disk and
 * the model only sees a preview. Observed markers: the result text starts with <persisted-output> and names
 * the file ("Full output saved to: <path>"), and Bash results carry toolUseResult.persistedOutputPath /
 * persistedOutputSize. Flagged only on one of these markers, never from the size alone.
 */
function spillOf(text, tur) {
  const field = tur && typeof tur === 'object' && typeof tur.persistedOutputPath === 'string' ? tur.persistedOutputPath : null;
  const marker = /^\s*<persisted-output>/.test(text || '');
  if (!field && !marker) return null;
  const m = marker ? /Full output saved to:\s*(\S+)/.exec(text) : null;
  const p = field || (m ? m[1] : null);
  const out = { via: field ? 'field' : 'marker', previewLen: (text || '').length };
  if (p) { out.path = p; out.inToolResults = /[\\/]tool-results[\\/]/.test(p); }
  if (tur && typeof tur.persistedOutputSize === 'number') out.size = tur.persistedOutputSize;
  else { const s = marker ? /Output too large \(([\d.]+)\s*(B|KB|MB)\)/.exec(text) : null; if (s) out.size = Math.round(parseFloat(s[1]) * (s[2] === 'MB' ? 1048576 : s[2] === 'KB' ? 1024 : 1)); }
  return out;
}

function build(rows) {
  const turns = [];
  let cur = null;
  let pending = [];           // context that arrived just before a user entry
  const toolById = new Map();
  const other = {};
  const sidechain = [];
  const info = { cwd: null, version: null, entrypoint: null, gitBranch: null, title: null, models: new Set(), first: null, last: null, compactions: [], unknownSystem: {}, unknownOrigin: {}, formatUnknown: {}, spilled: 0 };
  // request rows (change 16): kept out of the payload, read by transcriptContext()
  const api = { reqs: new Map(), shapes: new Map(), blobs: new Map(), refOfMsg: new Map(), ridOfMsg: new Map(), lines: rows };
  let lastContextHash = {};
  let epoch = 0;

  function newTurn(prompt) {
    const t = { index: turns.length + (prompt ? 1 : 0), prompt, steps: [], usage: {}, _msgs: new Map(), _meta: new Map() };
    if (!prompt) t.index = 0;
    turns.push(t);
    return t;
  }
  function turn() { return cur || (cur = newTurn(null)); }
  function flushPending() { if (pending.length) { turn().steps.push(...pending); pending = []; } }
  const base = (r) => ({ ts: r.timestamp || null, line: r.__line, uuid: r.uuid || null, epoch });

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    if (r.cwd && !info.cwd) info.cwd = r.cwd;
    if (r.version) info.version = r.version;
    if (r.entrypoint) info.entrypoint = r.entrypoint;
    if (r.gitBranch && r.gitBranch !== 'HEAD') info.gitBranch = r.gitBranch;
    if (r.timestamp) { info.first = info.first || r.timestamp; info.last = r.timestamp; }
    if (r.isSidechain) { sidechain.push(r); continue; }
    countFormat(r, info.version, info.formatUnknown);

    switch (r.type) {
      case 'user': {
        const u = readUserLine(r);
        for (const [bi, b] of u.toolResults.entries()) {
          const step = toolById.get(b.tool_use_id);
          const text = resultText(b.content);
          if (step) {
            step.result = text;
            step.resultLen = text.length;
            step.isError = !!b.is_error;
            step.resultTs = r.timestamp || null;
            step.resultLine = r.__line;
            if (step.ts && r.timestamp) {
              const d = Date.parse(r.timestamp) - Date.parse(step.ts);
              if (d > 0) step.durationMs = d;
            }
            const meta = {};
            if (r.toolUseResult && typeof r.toolUseResult === 'object') meta.toolUseResult = r.toolUseResult;
            if (r.mcpMeta) meta.mcpMeta = r.mcpMeta;
            if (r.permissionDecision) meta.permission = r.permissionDecision;
            if (r.sandboxed != null) meta.sandboxed = r.sandboxed;
            if (Object.keys(meta).length) step.meta = meta;
            if (r.toolUseResult && r.toolUseResult.agentId) step.agentId = r.toolUseResult.agentId;
            const spill = spillOf(text, r.toolUseResult);
            if (spill) { step.spilled = spill; info.spilled++; }
          } else {
            flushPending();
            turn().steps.push({ kind: 'tool', cat: 'internal', name: '(result without call)', input: null, result: text, resultLen: text.length, isError: !!b.is_error, ...base(r), uid: uidOf(r, 'r' + bi) });
          }
        }
        if (u.interrupted) {
          flushPending();
          turn().steps.push({ kind: 'log', cat: 'context', subtype: 'interrupted', label: 'Request interrupted by user', text: u.text, hash: shortHash(u.text), ...base(r), uid: uidOf(r, 'i') });
        }
        if (u.isPrompt) {
          const prompt = {
            text: u.command ? u.command : u.text, raw: u.command ? u.text : null,
            images: u.images, injected: u.injected, typed: !r.textNotTyped,
            origin: (r.origin && r.origin.kind) || null, human: isHuman(r.origin), platform: r.clientPlatform || null,
            permissionMode: r.permissionMode || null, ...base(r), uid: uidOf(r, 'p'),
          };
          cur = newTurn(prompt);
          if (pending.length) { cur.steps.push(...pending); pending = []; }
        } else if (!u.toolResults.length || u.text || u.injected.length) {
          const text = [u.interrupted ? '' : u.text, ...u.injected].filter(Boolean).join('\n\n');
          if (text) {
            const from = r.isCompactSummary || u.interrupted ? null : originLabel(r.origin, u.text);
            const step = {
              kind: 'context', cat: from ? from.cat : 'context',
              label: r.isCompactSummary ? 'Compaction summary' : from ? from.label : u.localOutput ? 'Local command output' : 'System reminder',
              text, hash: shortHash(text), ...base(r), uid: uidOf(r, 'c'),
            };
            if (from) step.origin = from.kind;
            if (from && from.unknown) { step.unknownOrigin = true; info.unknownOrigin[from.kind] = (info.unknownOrigin[from.kind] || 0) + 1; }
            if (r.isCompactSummary) step.compactSummary = true;
            if (u.toolResults.length) { flushPending(); turn().steps.push(step); } else pending.push(step);
          }
        }
        break;
      }
      case 'assistant': {
        flushPending();
        const t = turn();
        const m = r.message || {};
        if (m.model && m.model !== '<synthetic>') info.models.add(m.model);
        if (m.id && m.usage) t._msgs.set(m.id, m.usage);
        if (m.id) {
          // per model request (change 18): the last row of a message carries the final values
          const x = t._meta.get(m.id) || {};
          if (m.stop_reason) x.stop = m.stop_reason;
          if (m.stop_details != null) x.stopDetails = m.stop_details;
          if (typeof r.requestedModel === 'string') x.requestedModel = r.requestedModel;
          if (r.effort != null) x.effort = r.effort;
          if (r.perTurnEffort != null) x.perTurnEffort = r.perTurnEffort;
          if (typeof r.thinkingDisplay === 'string') x.thinkingDisplay = r.thinkingDisplay;
          if (m.diagnostics && m.diagnostics.cache_miss_reason != null) x.cacheMiss = m.diagnostics.cache_miss_reason;
          if (m.context_management && Array.isArray(m.context_management.applied_edits) && m.context_management.applied_edits.length) x.appliedEdits = m.context_management.applied_edits;
          if (typeof r.requestRef === 'string') { x.ref = r.requestRef; api.refOfMsg.set(m.id, r.requestRef); }
          if (typeof r.requestId === 'string') { x.requestId = r.requestId; api.ridOfMsg.set(m.id, r.requestId); }
          t._meta.set(m.id, x);
        }
        for (const [bi, b] of blocksOf(m.content).entries()) {
          if (b.type === 'thinking' || b.type === 'redacted_thinking') {
            t.steps.push({ kind: 'thinking', cat: 'model', text: b.thinking || '', durationMs: r.thinkingDurationMs || null, model: m.model, msg: m.id || null, ...base(r), uid: uidOf(r, bi) });
          } else if (b.type === 'text') {
            if (!b.text || !b.text.trim()) continue;
            t.steps.push({ kind: 'text', cat: 'model', text: b.text, model: m.model, msg: m.id || null, apiError: !!r.isApiErrorMessage, ...base(r), uid: uidOf(r, bi) });
          } else if (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'mcp_tool_use') {
            const c = categorize(b.name, b.input);
            const step = {
              kind: 'tool', id: b.id, name: b.name, input: b.input, ...c, model: m.model,
              requestId: r.requestId || null, effort: r.effort || null, msg: m.id || null, ...base(r), uid: b.id ? 'tool:' + b.id : uidOf(r, bi),
            };
            if (b.id) toolById.set(b.id, step);
            t.steps.push(step);
          } else {
            t.steps.push({ kind: 'other', cat: 'internal', label: b.type || 'block', text: JSON.stringify(b, null, 2), msg: m.id || null, ...base(r), uid: uidOf(r, bi) });
          }
        }
        break;
      }
      case 'attachment': {
        const a = r.attachment || {};
        if (a.type === 'queued_command' && a.prompt) {
          // message that arrived while the turn was running: typed by the user, or sent by another agent or a task
          const q = readUserLine({ message: { content: a.prompt } });
          const from = originLabel(a.origin, q.text);
          const human = !a.isMeta && !from;
          // isMeta without a declared origin: sent by another agent, sender unknown
          const label = human ? ATTACHMENT_LABELS.queued_command : from ? from.label : 'Message from another agent';
          const step = { kind: 'context', cat: human ? 'user' : from ? from.cat : 'agent', label, origin: (a.origin && a.origin.kind) || null, attachmentType: a.type, text: q.command || q.text, hash: shortHash(q.text), ...base(r), ts: a.timestamp || r.timestamp || null, uid: uidOf(r, 'q') };
          if (from && from.unknown) { step.unknownOrigin = true; info.unknownOrigin[from.kind] = (info.unknownOrigin[from.kind] || 0) + 1; }
          (cur ? cur.steps : pending).push(step);
          break;
        }
        const text = attachmentText(a, r);
        const hash = shortHash(text);
        const step = {
          kind: 'context', cat: attachmentCat(a), label: attachmentCat(a) === 'memory' || a.type === 'attached_file' ? attachmentLabel(a) : ATTACHMENT_LABELS[a.type] || attachmentLabel(a),
          attachmentType: a.type || null, text, hash, role: r.renderedRole || null, ...base(r),
          uid: r.__line === 0 && !r.uuid ? 'desktop:' + a.type : uidOf(r, 'a'),
        };
        // Claude Desktop session metadata: part of every request of the session, not of one epoch
        if (r.__line === 0 && /^desktop_/.test(String(a.type))) step.permanent = true;
        if (lastContextHash[a.type] === hash) step.unchanged = true;
        lastContextHash[a.type] = hash;
        if (a.type === 'skill_listing' && Array.isArray(a.names)) step.items = a.names;
        if ((a.type === 'desktop_mcp_tools' || a.type === 'desktop_mcp_servers') && Array.isArray(a.names)) step.items = a.names;
        if (a.type === 'mcp_instructions_delta' && Array.isArray(a.addedNames)) step.items = a.addedNames;
        if (a.type === 'deferred_tools_delta' && Array.isArray(a.addedNames)) step.items = a.addedNames;
        (cur ? cur.steps : pending).push(step);
        break;
      }
      case 'system': {
        let text = typeof r.content === 'string' ? r.content : r.content ? JSON.stringify(r.content, null, 2) : '';
        if (!text) { const { type, subtype, uuid, timestamp, __line, session_id, sessionId, ...rest } = r; delete rest._audit_timestamp; delete rest._audit_hmac; text = Object.keys(rest).length ? JSON.stringify(rest, null, 2) : ''; }
        const sub = r.subtype || '(none)';
        if (sub === 'compact_boundary') {
          const cm = r.compactMetadata && typeof r.compactMetadata === 'object' ? r.compactMetadata : {};
          const pm = cm.preservedMessages && Array.isArray(cm.preservedMessages.uuids) ? cm.preservedMessages.uuids.filter((x) => typeof x === 'string') : [];
          info.compactions.push({ line: r.__line, uuid: r.uuid || null, ts: r.timestamp || null, trigger: cm.trigger || null, preTokens: cm.preTokens ?? null, postTokens: cm.postTokens ?? null, preserved: pm });
          epoch++;
        }
        const context = SYSTEM_CONTEXT.has(sub);
        const known = context || SYSTEM_LOG.has(sub);
        if (!known) info.unknownSystem[sub] = (info.unknownSystem[sub] || 0) + 1;
        const step = { kind: context ? 'context' : 'log', cat: 'context', subtype: sub, label: 'System' + (r.subtype ? ' · ' + r.subtype : ''), attachmentType: r.subtype === 'init' ? 'session_init' : null, text, hash: shortHash(text), ...base(r), uid: uidOf(r, 's') };
        if (!known) step.unknown = true;
        if (sub === 'compact_boundary') step.compact = info.compactions[info.compactions.length - 1];
        if (r.subtype === 'init' && Array.isArray(r.tools)) step.items = r.tools.map(String);
        (cur ? cur.steps : pending).push(step);
        break;
      }
      case 'api-request':
        if (typeof r.id === 'string') api.reqs.set(r.id, r);
        break;
      case 'api-request-shape':
        if (typeof r.shapeHash === 'string' && r.shape && typeof r.shape === 'object') api.shapes.set(r.shapeHash, r.shape);
        break;
      case 'api-request-blob':
        if (typeof r.hash === 'string' && r.message && typeof r.message === 'object') api.blobs.set(r.hash, r.message);
        break;
      case 'summary':
        if (r.summary) info.title = r.summary;
        break;
      case 'custom-title':
      case 'ai-title':
        info.title = r.customTitle || r.aiTitle || r.title || info.title;
        break;
      default:
        other[r.type || '?'] = (other[r.type || '?'] || 0) + 1;
    }
  }
  flushPending();

  // compaction: liveTo of every step and prompt (messages preserved across a boundary stay live)
  const cm = compactionModel(info.compactions);
  for (const t of turns) {
    if (t.prompt) t.prompt.liveTo = cm.liveTo(t.prompt);
    for (const s of t.steps) s.liveTo = cm.liveTo(s);
  }

  for (const t of turns) {
    // final response = texts after the last tool call; an API error or <synthetic> text is not an answer
    let lastTool = -1;
    t.steps.forEach((s, i) => { if (s.kind === 'tool') lastTool = i; });
    t.steps.forEach((s, i) => { if (s.kind === 'text' && i > lastTool && !s.apiError && s.model !== '<synthetic>') s.final = true; });
    // usage: once per model request (lines of the same request repeat the usage)
    const u = { requests: t._msgs.size, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, maxContext: 0 };
    for (const x of t._msgs.values()) {
      const ctx = (x.input_tokens || 0) + (x.cache_read_input_tokens || 0) + (x.cache_creation_input_tokens || 0);
      u.input += x.input_tokens || 0; u.output += x.output_tokens || 0;
      u.cacheRead += x.cache_read_input_tokens || 0; u.cacheWrite += x.cache_creation_input_tokens || 0;
      if (ctx > u.maxContext) u.maxContext = ctx;
      // change 18: thinking tokens and cache writes by lifetime, summed only when the API reports them
      const think = x.output_tokens_details && x.output_tokens_details.thinking_tokens;
      if (typeof think === 'number') u.thinking = (u.thinking || 0) + think;
      const cc = x.cache_creation && typeof x.cache_creation === 'object' ? x.cache_creation : null;
      if (cc && typeof cc.ephemeral_5m_input_tokens === 'number') u.cacheWrite5m = (u.cacheWrite5m || 0) + cc.ephemeral_5m_input_tokens;
      if (cc && typeof cc.ephemeral_1h_input_tokens === 'number') u.cacheWrite1h = (u.cacheWrite1h || 0) + cc.ephemeral_1h_input_tokens;
    }
    // usage per model request, for the header of each thinking → tools loop
    t.calls = {};
    for (const [id, x] of t._msgs) t.calls[id] = callOf(x, t._meta.get(id));
    for (const [id, m] of t._meta) {
      if (m.stop && t.calls[id]) (u.stops = u.stops || {})[m.stop] = (u.stops[m.stop] || 0) + 1;
    }
    t.usage = u; delete t._msgs; delete t._meta;
    const start = t.prompt && t.prompt.ts ? Date.parse(t.prompt.ts) : NaN;
    let end = NaN;
    for (const s of t.steps) { const x = Date.parse(s.resultTs || s.ts || ''); if (!isNaN(x)) end = x; }
    if (!isNaN(start) && !isNaN(end) && end > start) t.durationMs = end - start;
  }
  const out = { turns, other, sidechain, info: { ...info, models: [...info.models] } };
  // the parsed rows are only needed to hash the transcript's own messages: hash now, then release them
  if (api.reqs.size) lineHashes(api);
  api.lines = null;
  Object.defineProperty(out, 'api', { value: api, enumerable: false });
  return out;
}

/** One model request: usage (ctx, out, cr as before) and the change-18 fields, present only when recorded. */
function callOf(x, m) {
  const c = { ctx: (x.input_tokens || 0) + (x.cache_read_input_tokens || 0) + (x.cache_creation_input_tokens || 0), out: x.output_tokens || 0, cr: x.cache_read_input_tokens || 0, cw: x.cache_creation_input_tokens || 0 };
  const think = x.output_tokens_details && x.output_tokens_details.thinking_tokens;
  if (typeof think === 'number') c.think = think;
  const cc = x.cache_creation && typeof x.cache_creation === 'object' ? x.cache_creation : null;
  if (cc && typeof cc.ephemeral_5m_input_tokens === 'number') c.cw5m = cc.ephemeral_5m_input_tokens;
  if (cc && typeof cc.ephemeral_1h_input_tokens === 'number') c.cw1h = cc.ephemeral_1h_input_tokens;
  if (m) for (const k of ['stop', 'stopDetails', 'requestedModel', 'effort', 'perTurnEffort', 'thinkingDisplay', 'cacheMiss', 'appliedEdits', 'requestId']) if (m[k] != null) c[k] = m[k];
  return c;
}

/** Maps a line of Claude Desktop's audit.jsonl log to the field names of Claude Code transcripts. */
function normalizeRow(r) {
  if (!r.timestamp && r._audit_timestamp != null) r.timestamp = typeof r._audit_timestamp === 'number' ? new Date(r._audit_timestamp).toISOString() : r._audit_timestamp;
  if (!r.toolUseResult && r.tool_use_result) r.toolUseResult = r.tool_use_result;
  if (!r.cwd && r.type === 'system' && typeof r.cwd_path === 'string') r.cwd = r.cwd_path;
  return r;
}
async function loadRows(file) {
  const rows = []; let bad = 0;
  await readLines(file, (line, n) => {
    try { const r = JSON.parse(line); if (r && typeof r === 'object') { normalizeRow(r); r.__line = n; rows.push(r); } } catch { bad++; }
  });
  return { rows, bad };
}

const subPrompt = (p) => ({ kind: 'context', cat: 'agent', label: 'Subagent prompt', text: p.text, ts: p.ts, line: p.line, uuid: p.uuid, uid: p.uid, epoch: p.epoch, liveTo: p.liveTo });
// agent-<id>.meta.json, written by Claude Code next to each subagent transcript (observed, not documented)
const SUB_META_KEYS = ['agentType', 'description', 'toolUseId', 'model', 'spawnDepth', 'finished'];
async function readSubMeta(file) {
  let m;
  try { m = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  const out = {};
  for (const k of SUB_META_KEYS) if (m[k] != null && (typeof m[k] !== 'object')) out[k] = m[k];
  return out;
}
function subagentOf(agentId, file, b) {
  const sa = { agentId, file, steps: b.turns.flatMap((t) => (t.prompt ? [subPrompt(t.prompt)] : []).concat(t.steps)), calls: Object.assign({}, ...b.turns.map((t) => t.calls)), compactions: b.info.compactions };
  if (b.info.spilled) sa.spilled = b.info.spilled;
  // kept out of the payload: request rows and unknown format names, merged at the session level
  Object.defineProperty(sa, 'api', { value: b.api, enumerable: false });
  Object.defineProperty(sa, 'formatUnknown', { value: b.info.formatUnknown, enumerable: false });
  return sa;
}
async function loadSubagents(entry, mainSidechain) {
  const out = {};
  const dir = entry.subDir || path.join(entry.dir, entry.id, 'subagents');
  let files = [];
  try { files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { /* no subagents */ }
  for (const f of files.slice(0, 200)) {
    const agentId = f.replace(/^agent-/, '').replace(/\.jsonl$/, '');
    try {
      const { rows } = await loadRows(path.join(dir, f));
      rows.forEach((r) => { r.isSidechain = false; });
      out[agentId] = subagentOf(agentId, f, build(rows));
      const meta = await readSubMeta(path.join(dir, f.replace(/\.jsonl$/, '.meta.json')));
      if (meta) out[agentId].meta = meta;
    } catch { /* unreadable file */ }
  }
  // older transcripts: subagent turns mixed into the main file
  const byAgent = {};
  for (const r of mainSidechain) { const id = r.agentId || 'inline'; (byAgent[id] = byAgent[id] || []).push({ ...r, isSidechain: false }); }
  for (const [id, rows] of Object.entries(byAgent)) {
    if (out[id]) continue;
    out[id] = subagentOf(id, null, build(rows));
  }
  return out;
}
/**
 * Links each subagent to the call that started it: toolUseResult.agentId, else (change 18) the toolUseId
 * of its meta.json. Returns the set of linked agent ids.
 */
function linkSubagents(turns, subagents) {
  const used = new Set();
  const byToolUse = new Map();
  for (const sa of Object.values(subagents)) if (sa.meta && typeof sa.meta.toolUseId === 'string') byToolUse.set(sa.meta.toolUseId, sa);
  for (const t of turns) for (const s of t.steps) {
    if (s.kind !== 'tool') continue;
    let sa = s.agentId ? subagents[s.agentId] : null;
    if (!sa && !s.agentId && s.id && byToolUse.has(s.id)) { sa = byToolUse.get(s.id); if (used.has(sa.agentId)) sa = null; else s.agentId = sa.agentId; }
    if (sa) { s.subagent = sa; used.add(sa.agentId); }
  }
  return used;
}

/**
 * Request bodies (phase 4): attaches each model request to its loop (t.requests[message.id]) or to its
 * subagent, and prepares the highlighting sources (exact system prompt, description of each tool) for two
 * requests per entry: the first one (tool call arguments) and the one for the final response.
 * Only a light summary goes into the chat payload; the content is served by /api/request.
 */
async function attachRaw(b, rows, entry, subagents) {
  const out = { extra: [], unmatched: [], count: 0, matched: 0 };
  if (!RAW.rawAvailable()) return out;
  const first = rows.find((r) => r && typeof r.sessionId === 'string' && !r.isSidechain);
  const sessionId = first ? first.sessionId : entry.id;
  let list;
  try { list = await RAW.rawForSession(sessionId, { rows, subDir: entry.subDir || path.join(entry.dir, path.basename(entry.file, '.jsonl'), 'subagents') }); } catch { return out; }
  out.count = list.length;
  const light = (s) => ({ request_id: s.request_id, query_source: s.query_source, timestamp: s.timestamp, model: s.model, sizes: s.sizes, sent: s.sent, prev: s.prev, usage: s.usage, stop_reason: s.stop_reason, threaded: s.threaded, chain: s.chain, complete: s.complete, compacted: s.compacted, tools: s.toolSizes.length });
  const index = (steps) => {
    const msgOfUuid = new Map(), minLine = new Map();
    for (const s of steps) {
      if (!s.msg) continue;
      if (s.uuid) msgOfUuid.set(s.uuid, s.msg);
      if (s.line != null && !(minLine.get(s.msg) <= s.line)) minLine.set(s.msg, s.line);
    }
    return { msgOfUuid, minLine };
  };
  const main = index(b.turns.flatMap((t) => t.steps));
  const turnOfMsg = new Map();
  for (const t of b.turns) for (const s of t.steps) if (s.msg && !turnOfMsg.has(s.msg)) turnOfMsg.set(s.msg, t);
  const subIdx = {};
  for (const s of list) {
    let placed = false;
    if (s.match.kind === 'step') {
      const msg = main.msgOfUuid.get(s.message_uuid) || s.message_id;
      const t = turnOfMsg.get(msg);
      if (t) { (t.requests = t.requests || {})[msg] = light(s); placed = true; }
    } else if (s.match.kind === 'subagent' && subagents[s.match.agentId]) {
      const sa = subagents[s.match.agentId];
      const ix = subIdx[sa.agentId] || (subIdx[sa.agentId] = index(sa.steps));
      const msg = ix.msgOfUuid.get(s.message_uuid) || s.message_id;
      if (msg && ix.minLine.has(msg)) { (sa.requests = sa.requests || {})[msg] = light(s); placed = true; }
    }
    if (placed) out.matched++; else out.unmatched.push({ ...light(s), match: s.match.kind });
  }
  // sources: exact system prompt and tool definitions, just before the request that received them
  const seen = new Set();
  const cmodel = compactionModel(b.info.compactions);
  for (const t of b.turns) {
    if (!t.requests) continue;
    const msgs = [...new Set(t.steps.map((s) => s.msg).filter((m) => m && t.requests[m]))];
    const finals = t.steps.filter((s) => s.final && s.msg && t.requests[s.msg]);
    // first request of the entry, and of each compaction epoch inside it, plus the request of the final answer
    const firstOfEpoch = msgs.filter((m, i) => i === 0 || cmodel.epochOf(main.minLine.get(m)) !== cmodel.epochOf(main.minLine.get(msgs[i - 1])));
    const want = [...new Set([...firstOfEpoch, finals.length ? finals[finals.length - 1].msg : null].filter(Boolean))];
    for (const msg of want) {
      const req = t.requests[msg];
      let ctx = null;
      try { ctx = await RAW.requestContext(req.request_id); } catch { /* file gone */ }
      if (!ctx) continue;
      const line = main.minLine.get(msg) - 0.5;
      // one copy per compaction epoch: after a boundary the request carries it again and the old copy is gone
      const ep = cmodel.epochOf(line);
      const add = (o) => { const k = ep + '\u0000' + o.cat + '\u0000' + o.label + '\u0000' + o.text; if (seen.has(k)) return; seen.add(k); out.extra.push({ ...o, turn: t.index, sid: 'req:' + req.request_id, uid: 'req:' + req.request_id, req: req.request_id, line, order: line, static: true }); };
      if (ctx.systemText) add({ cat: 'context', label: 'Exact system prompt (request)', sub: clip(ctx.systemText, 90), part: 'rawsys', text: ctx.systemText });
      for (const x of ctx.tools) if (x.text) add({ cat: 'tooldef', label: 'Tool description · ' + x.name, sub: clip(x.text, 90), part: 'rawtool', tool: x.name, text: x.text });
    }
  }
  return out;
}

/*
 * Requests recorded in the transcript (change 16, Claude Code ≥ 2.1.300, main thread and subagents):
 *   api-request        { id, querySource, params, thread, shapeHash, base, keep, tail[], … }
 *   api-request-shape  { shapeHash, shape: { system: [blocks], tools: [definitions] } }
 *   api-request-blob   { hash, message }   one message per sha256 of its key-sorted JSON
 *   assistant rows carry requestRef = api-request.id (and requestId, the API's request id).
 * Messages of a request = messages(base)[:keep] + tail. A tail hash without a blob is one of the transcript's own
 * user/assistant messages (hashed here the same way); any other hash is counted as unresolved, never guessed.
 * Exact system prompt of a request = shape.system without the billing header block (cache_control is not text),
 * then the text of the mid-conversation system messages among its messages; tools = shape.tools, then the
 * tool_addition / tool_removal blocks of its messages. Same rules as raw.js contextChain on a request body.
 * Measured limits (AUDIT.md): system prompt equal to the body 1 815/1 815, tools 1 168/1 815 (body log placeholders
 * for nested MCP schemas, tools added before logging started); no rows for side requests
 * (compact, away_summary, prompt_suggestion, agent_summary, web_fetch_apply) nor for Desktop sessions (≤ 2.1.219).
 */
const stableJson = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, key) => { o[key] = x[key]; return o; }, {}) : x));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const isBillingHeader = (t) => /^x-anthropic-billing-header:/.test(t);
const toolDefOfBlock = (b) => (b && b.tool && typeof b.tool === 'object' ? (b.tool.definition && typeof b.tool.definition === 'object' ? b.tool.definition : b.tool) : null);
const toolNameOf = (d) => String((d && (d.name || d.type)) || '?');
const msgBlocks = (m) => (!m || typeof m !== 'object' ? [] : typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content.filter((b) => b && typeof b === 'object') : []);
const hidden = (o, k, v) => { Object.defineProperty(o, k, { value: v, enumerable: false }); return v; };

/** Hashes of the transcript's own user/assistant messages (assistant rows of one message merged). Memoised on api. */
function lineHashes(api) {
  if (api._lineHashes) return api._lineHashes;
  const set = new Set();
  const merged = new Map();
  for (const r of api.lines || []) {
    if (!r || (r.type !== 'user' && r.type !== 'assistant') || !r.message || typeof r.message !== 'object') continue;
    const m = r.message;
    try {
      set.add(sha256(stableJson({ role: m.role, content: m.content })));
      if (typeof m.content === 'string') set.add(sha256(stableJson({ role: m.role, content: [{ type: 'text', text: m.content }] })));
      if (r.type === 'assistant' && m.id && Array.isArray(m.content)) { if (!merged.has(m.id)) merged.set(m.id, []); merged.get(m.id).push(...m.content); }
    } catch { /* unserialisable row */ }
  }
  for (const c of merged.values()) set.add(sha256(stableJson({ role: 'assistant', content: c })));
  return hidden(api, '_lineHashes', set);
}
/** 'ctx' (system message or tool change), 'blob', 'line' or 'unresolved'. */
function hashKind(api, h) {
  const m = api.blobs.get(h);
  if (m) return m.role === 'system' || msgBlocks(m).some((b) => b.type === 'tool_addition' || b.type === 'tool_removal') ? 'ctx' : 'blob';
  return lineHashes(api).has(h) ? 'line' : 'unresolved';
}
/**
 * Logical messages of a request, reduced to what matters here: their count and the positions of context
 * messages and unresolved hashes ([pos, hash, kind]). null when the base chain breaks (missing base, base
 * shorter than keep, keep without base). Iterative and memoised: chains run to thousands of requests.
 */
function logicalOf(api, id) {
  const memo = api._lists || hidden(api, '_lists', new Map());
  if (memo.has(id)) return memo.get(id);
  const stack = [];
  const seen = new Set();
  for (let cur = id; cur && !memo.has(cur) && !seen.has(cur);) {
    seen.add(cur);
    const q = api.reqs.get(cur);
    if (!q) { memo.set(cur, null); break; }
    stack.push(q);
    cur = typeof q.base === 'string' ? q.base : null;
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    const q = stack[i];
    const tail = Array.isArray(q.tail) ? q.tail : null;
    const keep = Number.isInteger(q.keep) && q.keep >= 0 ? q.keep : null;
    let res = null;
    if (tail && keep != null) {
      let prev = null;
      if (typeof q.base === 'string') { const p = memo.get(q.base); if (p && p.len >= keep) prev = p.marks.filter((x) => x[0] < keep); }
      else if (keep === 0) prev = [];
      if (prev) {
        const marks = prev;
        tail.forEach((h, j) => { const k = hashKind(api, h); if (k === 'ctx' || k === 'unresolved') marks.push([keep + j, h, k]); });
        res = { len: keep + tail.length, marks };
      }
    }
    memo.set(q.id, res);
  }
  return memo.has(id) ? memo.get(id) : null;
}
/** Exact system prompt and tool definitions of one recorded request, with how completely they were resolved. */
function transcriptContext(api, id) {
  const q = api && api.reqs.get(id);
  if (!q) return null;
  const shape = api.shapes.get(q.shapeHash) || null;
  const sys = [];
  const tools = new Map();
  if (shape) {
    const sb = Array.isArray(shape.system) ? shape.system : typeof shape.system === 'string' ? [shape.system] : [];
    for (const b of sb) { const t = typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : null; if (t != null && !isBillingHeader(t)) sys.push({ text: t, from: 'system' }); }
    for (const d of Array.isArray(shape.tools) ? shape.tools : []) if (d && typeof d === 'object') tools.set(toolNameOf(d), { def: d, added: false });
  }
  const lg = logicalOf(api, id);
  const tail = Array.isArray(q.tail) ? q.tail : [];
  const tailKinds = tail.map((h) => hashKind(api, h));
  // chain broken: only this request's own new messages can be read
  const marks = lg ? lg.marks : tail.map((h, j) => [j, h, tailKinds[j]]).filter((x) => x[2] === 'ctx' || x[2] === 'unresolved');
  let sysMsgs = 0;
  for (const [, h, kind] of marks) {
    if (kind !== 'ctx') continue;
    const m = api.blobs.get(h);
    for (const b of msgBlocks(m)) {
      if (b.type === 'tool_addition') { const d = toolDefOfBlock(b); if (d) tools.set(toolNameOf(d), { def: d, added: true }); }
      else if (b.type === 'tool_removal') { const d = toolDefOfBlock(b); if (d) tools.delete(toolNameOf(d)); }
      else if (m.role === 'system' && b.type === 'text' && typeof b.text === 'string') { sys.push({ text: b.text, from: 'message' }); sysMsgs++; }
    }
  }
  const seen = new Set(), parts = [];
  for (const b of sys) { if (!b.text.trim() || seen.has(b.text)) continue; seen.add(b.text); parts.push(b.text); }
  const count = (k) => tailKinds.filter((x) => x === k).length;
  const unresolved = lg ? lg.marks.filter((x) => x[2] === 'unresolved').length : null;
  return {
    id, shape: !!shape, systemText: parts.join('\n\n'), systemBlocks: sys.map((b) => ({ from: b.from, bytes: Buffer.byteLength(b.text) })), sysMsgs,
    tools: [...tools].map(([name, t]) => ({ name, def: t.def, added: t.added })),
    // chain: whole message list known (base chain intact, every hash resolved); tail: this request's own new messages
    chain: { complete: !!lg && !unresolved, broken: !lg, len: lg ? lg.len : null, unresolved },
    tail: { n: tail.length, blob: count('blob') + count('ctx'), line: count('line'), unresolved: count('unresolved') },
    keep: Number.isInteger(q.keep) ? q.keep : null, querySource: q.querySource || null, timestamp: q.timestamp || null, version: q.version || null,
    params: q.params && typeof q.params === 'object' ? q.params : null, thread: q.thread && typeof q.thread === 'object' ? q.thread : null,
  };
}
/** What annotate needs for every call, without building the system text and tool map. */
function transcriptStatus(api, id) {
  const q = api && api.reqs.get(id);
  if (!q) return null;
  const lg = logicalOf(api, id);
  const tail = Array.isArray(q.tail) ? q.tail : [];
  const unresolvedTail = tail.filter((h) => hashKind(api, h) === 'unresolved').length;
  const unresolved = lg ? lg.marks.filter((x) => x[2] === 'unresolved').length : null;
  return { shape: api.shapes.has(q.shapeHash), complete: !!lg && !unresolved, unresolvedTail };
}
const ctxStats = () => ({ requests: 0, rawBody: 0, withRef: 0, refMissing: 0, exact: 0, shapeMissing: 0, chainComplete: 0, tailResolved: 0, unresolvedHashes: 0 });
/**
 * Change 16: for every model request of the main thread and of each subagent, calls[msg].req names its recorded
 * request (the API request id when the row has one, as request bodies do, else the api-request id) and
 * calls[msg].exact says whether its system prompt and tools are fully known (shape row present and the whole message
 * chain resolved; a request without shape row gets no req and keeps its body). Highlighting sources ("Exact system
 * prompt (request)", "Tool description · X") are prepared for the main thread exactly as attachRaw does:
 * first request of each entry and of each compaction epoch inside it, plus the request of the final answer.
 * When a request also has a request body, the transcript record is preferred (see mergeRequestSources).
 */
function attachTranscriptContext(b, subagents) {
  const out = { extra: [], byKey: new Map(), stats: { main: ctxStats(), sub: ctxStats() } };
  const cache = new Map();
  const ctxOf = (api, id) => {
    if (!cache.has(api)) cache.set(api, new Map());
    const m = cache.get(api);
    if (!m.has(id)) m.set(id, transcriptContext(api, id));
    return m.get(id);
  };
  const annotate = (api, calls, requests, st) => {
    for (const msg of Object.keys(calls || {})) {
      st.requests++;
      if (requests && requests[msg]) st.rawBody++;
      const ref = api && api.refOfMsg.get(msg);
      if (!ref) continue;
      st.withRef++;
      const ctx = transcriptStatus(api, ref);
      if (!ctx) { st.refMissing++; continue; }
      if (ctx.complete) st.chainComplete++;
      if (!ctx.unresolvedTail) st.tailResolved++;
      st.unresolvedHashes += ctx.unresolvedTail;
      // a request without its shape row has no recorded system prompt or tools: its body (if any) keeps serving it
      if (!ctx.shape) { st.shapeMissing++; continue; }
      st.exact++;
      const key = api.ridOfMsg.get(msg) || ref;
      calls[msg].req = key;
      calls[msg].exact = ctx.complete;
      if (!ctx.complete) calls[msg].chainIncomplete = true;
      out.byKey.set(key, { api, id: ref, msg, complete: ctx.complete });
    }
  };
  for (const t of b.turns) annotate(b.api, t.calls, t.requests, out.stats.main);
  for (const sa of Object.values(subagents || {})) annotate(sa.api, sa.calls, sa.requests, out.stats.sub);
  if (!b.api || !b.api.reqs.size) return out;
  const minLine = new Map();
  for (const t of b.turns) for (const s of t.steps) if (s.msg && s.line != null && !(minLine.get(s.msg) <= s.line)) minLine.set(s.msg, s.line);
  const cmodel = compactionModel(b.info.compactions);
  const seen = new Set();
  for (const t of b.turns) {
    const msgs = [...new Set(t.steps.map((s) => s.msg).filter((m) => m && t.calls[m] && t.calls[m].req && out.byKey.has(t.calls[m].req)))];
    if (!msgs.length) continue;
    const finals = t.steps.filter((s) => s.final && s.msg && msgs.includes(s.msg));
    const firstOfEpoch = msgs.filter((m, i) => i === 0 || cmodel.epochOf(minLine.get(m)) !== cmodel.epochOf(minLine.get(msgs[i - 1])));
    const want = [...new Set([...firstOfEpoch, finals.length ? finals[finals.length - 1].msg : null].filter(Boolean))];
    for (const msg of want) {
      const key = t.calls[msg].req;
      const ctx = ctxOf(b.api, b.api.refOfMsg.get(msg));
      if (!ctx || !ctx.shape) continue;
      const line = minLine.get(msg) - 0.5;
      const ep = cmodel.epochOf(line);
      const add = (o) => { const k = ep + '\u0000' + o.cat + '\u0000' + o.label + '\u0000' + o.text; if (seen.has(k)) return; seen.add(k); out.extra.push({ ...o, turn: t.index, sid: 'req:' + key, uid: 'req:' + key, req: key, line, order: line, static: true, via: 'transcript' }); };
      if (ctx.systemText) add({ cat: 'context', label: 'Exact system prompt (request)', sub: clip(ctx.systemText, 90), part: 'rawsys', text: ctx.systemText });
      for (const x of ctx.tools) { const text = RAW.toolText(x.def); if (text) add({ cat: 'tooldef', label: 'Tool description · ' + x.name, sub: clip(text, 90), part: 'rawtool', tool: x.name, text }); }
    }
  }
  return out;
}
/**
 * Request-derived sources from both origins. A request recorded in the transcript takes its sources from the
 * transcript only (via 'transcript'); request bodies (via 'raw') serve the requests the transcript does not record
 * (side requests, Claude Desktop, Claude Code before 2.1.300). Measured on this machine (1 815 requests with both):
 * system prompt identical 1 815/1 815; tools differ because Claude Code's body log replaces nested schemas of MCP
 * tools added mid-conversation with "[account memory text not recorded]" (1 118 definitions) and because body
 * chains miss tools added before logging started (111). Then one copy per compaction epoch, the earliest.
 * recorded: attachTranscriptContext().byKey (requests with a shape row; complete = whole message chain resolved).
 */
function mergeRequestSources(rawExtra, trExtra, compactions, recorded) {
  const cmodel = compactionModel(compactions);
  const complete = (k) => { const r = recorded && recorded.get(k); return !!(r && r.complete !== false); };
  const rawKeys = new Set(rawExtra.map((o) => o.req));
  // complete chain: the transcript replaces the body; incomplete chain (broken base, unresolved hash): the body,
  // when there is one, is kept and the transcript sources of that request are dropped
  const all = rawExtra.filter((o) => !complete(o.req)).map((o) => ({ ...o, via: o.via || 'raw' }))
    .concat(trExtra.filter((o) => complete(o.req) || !rawKeys.has(o.req)));
  all.sort((a, b) => a.line - b.line || (a.via === 'transcript' ? 0 : 1) - (b.via === 'transcript' ? 0 : 1));
  const seen = new Set();
  return all.filter((o) => { const k = cmodel.epochOf(o.line) + '\u0000' + o.cat + '\u0000' + o.label + '\u0000' + o.text; if (seen.has(k)) return false; seen.add(k); return true; });
}
/** A recorded request served by /api/request when it has no request body (same field names as raw.js requestDetail where they exist). */
function transcriptRequestDetail(ref) {
  const ctx = transcriptContext(ref.api, ref.id);
  if (!ctx) return null;
  const p = ctx.params || {};
  const settings = {};
  for (const [k, v] of Object.entries(p)) if (k !== 'model' && k !== 'metadata') settings[k] = v;
  if (ctx.thread) settings.thread = ctx.thread;
  return {
    source: 'transcript', request_id: ref.api.ridOfMsg.get(ref.msg) || null, api_request_id: ctx.id, message_id: ref.msg, query_source: ctx.querySource,
    timestamp: ctx.timestamp, version: ctx.version, model: typeof p.model === 'string' ? p.model : null, settings, exact: ctx.shape && ctx.chain.complete,
    systemText: ctx.systemText, systemBlocks: ctx.systemBlocks,
    tools: ctx.tools.map((t) => ({ name: t.name, text: RAW.toolText(t.def), added: t.added, deferred: !!t.def.defer_loading, bytes: Buffer.byteLength(JSON.stringify(t.def)), description: typeof t.def.description === 'string' ? t.def.description : null, input_schema: t.def.input_schema || null, extra: t.def.input_schema ? null : t.def })),
    chain: ctx.chain, tail: ctx.tail, keep: ctx.keep,
  };
}

/** Replaces long texts with a preview + a reference served on demand. */
function blobify(node, blobs) {
  if (typeof node === 'string') {
    if (node.length <= BLOB_LIMIT) return node;
    blobs.push(node);
    return { __blob: blobs.length - 1, len: node.length, preview: node.slice(0, BLOB_PREVIEW) };
  }
  if (Array.isArray(node)) return node.map((x) => blobify(x, blobs));
  if (node && typeof node === 'object') {
    const o = {};
    // model texts and user entries stay whole: highlighting needs them
    const whole = node.kind === 'text' || 'injected' in node;
    for (const k of Object.keys(node)) o[k] = whole && k === 'text' ? node[k] : blobify(node[k], blobs);
    return o;
  }
  return node;
}

/**
 * Fingerprint of everything a session read depends on, request bodies excepted: the transcript, the
 * subagents folder (file count, latest mtime, total size) and, for Claude Desktop, the metadata file.
 * Shared with the dashboard (stats.js, deps.sessionStamp) so both caches expire on the same changes.
 */
async function sessionStamp(entry) {
  const parts = [entry.mtimeMs, entry.size];
  const dir = entry.subDir || path.join(entry.dir, entry.id, 'subagents');
  let n = 0, latest = 0, bytes = 0;
  let files = [];
  try { files = await fs.promises.readdir(dir); } catch { /* no subagents */ }
  for (const f of files) {
    let st;
    try { st = await fs.promises.stat(path.join(dir, f)); } catch { continue; }
    if (!st.isFile()) continue;
    n++; bytes += st.size; if (st.mtimeMs > latest) latest = st.mtimeMs;
  }
  parts.push('s' + n, latest, bytes);
  if (entry.source === 'desktop' && entry.metaFile) {
    let st = null;
    try { st = await fs.promises.stat(entry.metaFile); } catch { /* metadata gone */ }
    parts.push('m' + (st ? st.mtimeMs + ':' + st.size : '-'));
  }
  if (entry.codeMetaFile) {
    let st = null;
    try { st = await fs.promises.stat(entry.codeMetaFile); } catch { /* metadata gone */ }
    parts.push('c' + (st ? st.mtimeMs + ':' + st.size : '-'));
  }
  return parts.join(':');
}
const chatStamp = async (entry) => (await sessionStamp(entry)) + ':' + RAW.rawStamp();

const chatCache = new Map(); // key -> { stamp, payload, blobs }
/**
 * Read without analysis, for the dashboard: turns, steps and subagents only.
 * No word-for-word attribution, request bodies or links: those analyses only cover the displayed session.
 */
async function getChatLite(entry) {
  const { rows } = await loadRows(entry.file);
  if (entry.source === 'desktop' && entry.metaFile) rows.unshift(...desktopContextRows(await readDesktopMeta(entry.metaFile)));
  const b = build(rows);
  const subagents = await loadSubagents(entry, b.sidechain);
  const used = linkSubagents(b.turns, subagents);
  return { turns: b.turns, orphanSubagents: Object.values(subagents).filter((s) => !used.has(s.agentId)) };
}
// concurrent analysis requests share one read of the session instead of each re-reading it
const chatLoading = new Map(); // key -> { stamp, promise }
async function getChat(entry) {
  // computed before reading: a file changed during the read gives a different stamp next time
  const stamp = await chatStamp(entry);
  const hit = chatCache.get(entry.key);
  if (hit && hit.stamp === stamp) return Promise.resolve(hit);
  const cur = chatLoading.get(entry.key);
  if (cur && cur.stamp === stamp) return cur.promise;
  const promise = loadChat(entry, stamp).finally(() => { if (chatLoading.get(entry.key) === job) chatLoading.delete(entry.key); });
  const job = { stamp, promise };
  chatLoading.set(entry.key, job);
  return promise;
}
/** Drops the parsed session, and any read in progress (it started before the change), so the next read sees new results. */
function dropChat(key) { chatCache.delete(key); chatLoading.delete(key); }
async function loadChat(entry, stamp) {
  if (stamp == null) stamp = await chatStamp(entry);
  const hit = chatCache.get(entry.key);
  if (hit && hit.stamp === stamp) return hit;
  const { rows, bad } = await loadRows(entry.file);
  if (entry.source === 'desktop' && entry.metaFile) rows.unshift(...desktopContextRows(await readDesktopMeta(entry.metaFile)));
  const b = build(rows);
  const subagents = await loadSubagents(entry, b.sidechain);
  const used = linkSubagents(b.turns, subagents);
  const raw = await attachRaw(b, rows, entry, subagents);
  const tr = attachTranscriptContext(b, subagents);
  const reqSources = mergeRequestSources(raw.extra, tr.extra, b.info.compactions, tr.byKey);
  const fullSources = attribute(b.turns, { keepText: true, extraSources: reqSources, compactions: b.info.compactions });
  const sources = fullSources.map(({ text, ...rest }) => rest);
  for (const t of b.turns) for (const s of t.steps) {
    if (s.kind === 'text' && s.final) { const j = readCache(entry.key, s, opt.judgeModel, fullSources); if (j) s.judge = j; }
  }
  // links between steps: exact computation on every read, model analysis reloaded from its cache
  staticLinks(b.turns, fullSources);
  for (const t of b.turns) for (const s of t.steps) {
    if (!s.subagent) continue;
    // subagent steps: their own ids (S<call>.<rank>), exact signals and cached analysis
    s.subagent.steps.forEach((x, i) => { x.sid = 'S' + s.sid + '.' + (i + 1); });
    staticLinks([{ index: t.index, steps: s.subagent.steps }], []);
    const f = readSubFlow(entry.key, s, opt.flowModel);
    if (f) s.subagent.flow = f;
  }
  for (const t of b.turns) {
    const f = readFlow(entry.key, t, opt.flowModel, b.turns);
    if (f) t.flow = f;
    const subs = t.steps.filter((s) => s.subagent);
    if (t.flow) t.flow.subPending = subs.filter((s) => !s.subagent.flow || s.subagent.flow.missing).length;
  }
  crossResolve(b.turns);
  const firstPrompt = (b.turns.find((t) => t.prompt) || {}).prompt;
  const chat = {
    key: entry.key, id: entry.id, projectDir: entry.projectDir, file: entry.file, size: entry.size, mtimeMs: entry.mtimeMs, source: entry.source || 'code',
    ...b.info,
    title: entry.title || b.info.title || (firstPrompt ? clip(firstPrompt.text, 110) : '(no user prompt)'),
    lines: rows.length, badLines: bad, otherLines: b.other,
    turns: b.turns, sources, judgeModel: opt.judgeModel, flowModel: opt.flowModel, parallel: opt.parallel,
    orphanSubagents: Object.values(subagents).filter((s) => !used.has(s.agentId)),
    raw: raw.count ? { count: raw.count, matched: raw.matched, unmatched: raw.unmatched } : null,
    // change 16: how many model requests have their exact system prompt and tools recorded in the transcript;
    // highlighting sources prefer the transcript record when a request body also exists for the same request
    requestContext: { preferred: 'transcript', sources: { raw: reqSources.filter((o) => o.via === 'raw').length, transcript: reqSources.filter((o) => o.via === 'transcript').length }, main: tr.stats.main, subagents: tr.stats.sub },
    // change 17: names this parser does not know, per Claude Code version (subagents included)
    formatUnknown: Object.values(subagents).reduce((acc, sa) => mergeFormat(acc, sa.formatUnknown), mergeFormat({}, b.info.formatUnknown)),
    // change 18: tool results spilled to tool-results/ (the model saw a preview), subagents with their meta.json
    spilled: b.info.spilled + Object.values(subagents).reduce((n, sa) => n + (sa.spilled || 0), 0),
    subagentMeta: { subagents: Object.keys(subagents).length, withMeta: Object.values(subagents).filter((sa) => sa.meta).length },
    desktopCode: entry.desktopCode || undefined,
  };
  const blobs = [];
  const payload = JSON.stringify(blobify(chat, blobs));
  const rec = { stamp, payload, blobs, turns: b.turns, fullSources, trReq: tr.byKey };
  chatCache.set(entry.key, rec);
  while (chatCache.size > 4) chatCache.delete(chatCache.keys().next().value);
  return rec;
}

const cwdCache = new Map(); // project dir -> real path
async function projectCwd(entry) {
  if (entry.source === 'desktop') return entry.projectCwd || null;
  if (cwdCache.has(entry.projectDir)) return cwdCache.get(entry.projectDir);
  let cwd = null;
  const stream = fs.createReadStream(entry.file, { encoding: 'utf8', end: 256 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
      if (m) { try { cwd = JSON.parse('"' + m[1] + '"'); } catch { cwd = m[1]; } break; }
    }
  } catch { /* unreadable file */ }
  rl.close(); stream.destroy();
  cwdCache.set(entry.projectDir, cwd);
  return cwd;
}

const summaryCache = new Map(); // file -> { stamp, summary }
async function summarize(entry) {
  const stamp = entry.mtimeMs + ':' + entry.size + ':' + (entry.title || '');
  const hit = summaryCache.get(entry.file);
  if (hit && hit.stamp === stamp) return hit.summary;
  const s = { key: entry.key, id: entry.id, projectDir: entry.projectDir, size: entry.size, mtimeMs: entry.mtimeMs, title: null, cwd: null, first: null, last: null, turns: 0, tools: 0, version: null, models: [], origins: {} };
  const fmt = {};
  const models = new Set();
  let named = null;
  await readLines(entry.file, (line) => {
    let r; try { r = JSON.parse(line); } catch { return; }
    if (!r || typeof r !== 'object') return;
    normalizeRow(r);
    if (r.cwd && !s.cwd) s.cwd = r.cwd;
    if (r.version) s.version = r.version;
    if (r.timestamp) { s.first = s.first || r.timestamp; s.last = r.timestamp; }
    if (r.type === 'summary' && r.summary) named = r.summary;
    if (r.type === 'custom-title' || r.type === 'ai-title') named = r.customTitle || r.aiTitle || r.title || named;
    if (r.isSidechain) return;
    countFormat(r, s.version, fmt);
    if (r.type === 'user') {
      const u = readUserLine(r);
      if (u.isPrompt) { s.turns++; if (!s.title) s.title = clip(u.command || u.text, 110); }
    } else if (r.type === 'assistant') {
      const m = r.message || {};
      if (m.model && m.model !== '<synthetic>') models.add(m.model);
      for (const b of blocksOf(m.content)) if (b.type === 'tool_use') {
        s.tools++;
        const c = categorize(b.name, b.input).cat;
        s.origins[c] = (s.origins[c] || 0) + 1;
      }
    }
  });
  s.title = entry.title || named || s.title || '(no user prompt)';
  s.source = entry.source || 'code';
  s.models = [...models];
  // change 17: names unknown to the parser in this transcript (main file only), per Claude Code version
  const unknown = formatTotal(fmt);
  if (unknown) { s.formatUnknown = fmt; s.unknownFormat = unknown; }
  if (entry.desktopCode) s.desktopCode = entry.desktopCode;
  summaryCache.set(entry.file, { stamp, summary: s });
  return s;
}

async function rawLine(file, n) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let i = 0, found = null;
    rl.on('line', (line) => { if (++i === n) { found = line; rl.close(); stream.destroy(); } });
    rl.on('close', () => resolve(found));
    stream.on('error', reject);
  });
}

// ---------- server ----------
// ---------- export / import ----------
const EXPORT_FORMAT = 'claude-trace-session';
const slug = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
const SAFE = /^[A-Za-z0-9._-]{1,120}$/;
/** A session as recorded by Claude Code: the main transcript and its subagents' transcripts, untransformed. */
async function exportBundle(entry) {
  const main = await fs.promises.readFile(entry.file, 'utf8');
  const subagents = {};
  const dir = entry.subDir || path.join(entry.dir, entry.id, 'subagents');
  let files = [];
  try { files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { /* no subagents */ }
  for (const f of files) subagents[f] = await fs.promises.readFile(path.join(dir, f), 'utf8');
  const s = await summarize(entry);
  return { format: EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(), exportedBy: 'claude-trace', id: entry.id, projectDir: entry.projectDir, cwd: s.cwd, title: s.title, main, subagents };
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n > max) { reject(new Error('file too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
/** Minimal zip archive reader ("stored" and "deflate" methods), with no dependency. */
function unzip(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('unreadable zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), loc = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + elen + clen;
    const base = name.split('/').pop();
    if (!wanted.includes(base)) continue;
    if (buf.readUInt32LE(loc) !== 0x04034b50) continue;
    const start = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28);
    const data = buf.slice(start, start + csize);
    out[base] = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : null;
    if (out[base] == null) throw new Error('unsupported compression method for ' + base);
  }
  return out;
}
async function importAny(buf) {
  if (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const files = unzip(buf, ['conversations.json', 'projects.json']);
    if (!files['conversations.json']) throw new Error('this archive has no conversations.json, so it is not a claude.ai data export');
    return importClaudeAi(parseJson(files['conversations.json']), files['projects.json'] ? parseJson(files['projects.json']) : null);
  }
  const data = parseJson(buf);
  if (data && data.format === EXPORT_FORMAT) return importBundle(data);
  if (Array.isArray(data) && (!data.length || data[0].chat_messages)) return importClaudeAi(data, null);
  if (data && Array.isArray(data.chat_messages)) return importClaudeAi([data], null);
  throw new Error('unrecognized format: neither a claude-trace export nor a claude.ai data export');
}
function parseJson(buf) {
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('invalid JSON'); }
}

/*
 * claude.ai data export (Settings → Privacy → Export): conversations.json, an array of
 * { uuid, name, created_at, chat_messages: [{ uuid, sender, created_at, text, content: [blocks], attachments }] }.
 * Each conversation becomes a transcript in Claude Code format. The export contains neither the system prompt,
 * nor memory, nor connector descriptions: only messages, tool calls and results.
 * This format is not documented by Anthropic; anything unrecognized is kept as text.
 */
async function importClaudeAi(conversations, projects) {
  if (!Array.isArray(conversations)) throw new Error('conversations.json should be a list');
  const projName = new Map();
  for (const p of Array.isArray(projects) ? projects : []) if (p && p.uuid) projName.set(p.uuid, p.name || null);
  let count = 0, skipped = 0;
  for (const c of conversations) {
    if (!c || !SAFE.test(String(c.uuid || '')) || !Array.isArray(c.chat_messages) || !c.chat_messages.length) { skipped++; continue; }
    const pid = c.project_uuid || (c.project && c.project.uuid) || null;
    const pname = (c.project && c.project.name) || (pid && projName.get(pid)) || null;
    const projectDir = pid && SAFE.test(String(pid)) ? 'claude-ai~' + pid : 'claude-ai~chats';
    const dir = path.join(CHAT_ROOT, projectDir);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, '_project.json'), JSON.stringify({ name: pid ? (pname || 'Project ' + String(pid).slice(0, 8)) : 'Chats without a project' }));
    await fs.promises.writeFile(path.join(dir, c.uuid + '.jsonl'), claudeAiToTranscript(c).map((r) => JSON.stringify(r)).join('\n') + '\n');
    count++;
  }
  return { count, skipped, key: null };
}
function claudeAiToTranscript(c) {
  const rows = [];
  const sid = c.uuid;
  if (c.name) rows.push({ type: 'ai-title', aiTitle: c.name, sessionId: sid });
  let n = 0;
  const id = () => sid.slice(0, 8) + '-' + (n++);
  const pending = []; // tool calls waiting for their result, in order
  for (const m of c.chat_messages) {
    const ts = m.created_at || c.created_at || null;
    const blocks = Array.isArray(m.content) && m.content.length ? m.content : typeof m.text === 'string' ? [{ type: 'text', text: m.text }] : [];
    const human = m.sender === 'human' || m.sender === 'user';
    // attachments: their extracted text enters the context, before the message
    for (const a of [...(m.attachments || []), ...(m.files || [])]) {
      if (!a || typeof a !== 'object') continue;
      const name = a.file_name || a.name || 'attachment';
      rows.push({ type: 'attachment', uuid: id(), timestamp: ts, sessionId: sid, attachment: { type: 'attached_file', path: name, content: typeof a.extracted_content === 'string' ? a.extracted_content : '(content not included in the export)' } });
    }
    if (human) {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('\n\n');
      const results = blocks.filter((b) => b.type === 'tool_result');
      for (const r of results) rows.push(toolResultRow(r, pending, ts, sid, id));
      if (text || !results.length) rows.push({ type: 'user', uuid: m.uuid || id(), timestamp: ts, sessionId: sid, message: { role: 'user', content: text } });
      continue;
    }
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_result') { rows.push(toolResultRow(b, pending, ts, sid, id)); continue; }
      let block;
      if (b.type === 'text') block = { type: 'text', text: b.text || '' };
      else if (b.type === 'thinking') block = { type: 'thinking', thinking: b.thinking || '' };
      else if (b.type === 'tool_use') { block = { type: 'tool_use', id: b.id || 'tu_' + id(), name: b.name || 'tool', input: b.input || {} }; pending.push(block); }
      else block = { type: 'text', text: '[' + (b.type || 'block') + '] ' + JSON.stringify(b) };
      rows.push({ type: 'assistant', uuid: id(), timestamp: b.start_timestamp || ts, sessionId: sid, message: { id: m.uuid || sid, role: 'assistant', model: c.model || undefined, content: [block] } });
    }
  }
  return rows;
}
function toolResultRow(b, pending, ts, sid, id) {
  // the export does not always link a result to its call: first pending call with the same name
  let i = b.tool_use_id ? pending.findIndex((p) => p.id === b.tool_use_id) : -1;
  if (i < 0) i = pending.findIndex((p) => p.name === b.name);
  if (i < 0) i = 0;
  const call = pending.splice(i, 1)[0];
  const toolUseId = call ? call.id : 'tu_' + id();
  if (!call) pending.length = 0;
  let content = b.content;
  if (Array.isArray(content)) content = content.map((x) => (x && x.type === 'text' ? x : { type: 'text', text: typeof x === 'string' ? x : JSON.stringify(x) }));
  else if (typeof content !== 'string') content = JSON.stringify(content == null ? '' : content);
  const row = { type: 'user', uuid: id(), timestamp: b.stop_timestamp || ts, sessionId: sid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: !!b.is_error }] } };
  if (!call) row.message.content.unshift({ type: 'text', text: '(result of ' + (b.name || 'tool') + ' with no matching call in the export)' });
  return row;
}
async function importBundle(data) {
  const b = data;
  if (!b || b.format !== EXPORT_FORMAT || typeof b.main !== 'string') throw new Error('this file is not a claude-trace export');
  if (!SAFE.test(String(b.id))) throw new Error('invalid session id');
  // the transcript must be made of JSON lines
  const lines = b.main.split('\n').filter((l) => l.trim());
  if (!lines.length) throw new Error('empty session');
  let ok = 0;
  for (const l of lines.slice(0, 50)) { try { JSON.parse(l); ok++; } catch { /* corrupt line */ } }
  if (ok < Math.min(lines.length, 50) / 2) throw new Error('the transcript in this export is unreadable');
  const projectDir = ('import-' + String(b.projectDir || 'session').replace(/[^A-Za-z0-9._-]+/g, '-')).slice(0, 120);
  const dir = path.join(IMPORT_ROOT, projectDir);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, b.id + '.jsonl'), b.main);
  const subs = Object.entries(b.subagents || {}).filter(([f, c]) => SAFE.test(f) && f.endsWith('.jsonl') && typeof c === 'string');
  if (subs.length) {
    const sd = path.join(dir, b.id, 'subagents');
    await fs.promises.mkdir(sd, { recursive: true });
    for (const [f, c] of subs) await fs.promises.writeFile(path.join(sd, f), c);
  }
  return { key: projectDir + '/' + b.id, title: b.title || null, subagents: subs.length };
}

function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:",
  });
  res.end(body);
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj));

// dashboard: per-session records cached in ~/.claude-trace/stats-cache.json, rules in rules.json
const STATS = createStats({ scanIndex, getChat: getChatLite, summarize, getRaw: () => RAW, sessionStamp });
const statsQuery = (url) => ({ days: url.searchParams.get('days') || '', source: url.searchParams.get('source') || '', project: url.searchParams.get('project') || '',
  metric: url.searchParams.get('metric') || '', item: url.searchParams.get('item') || '', mode: url.searchParams.get('mode') || '', group: url.searchParams.get('group') || '' });

async function handle(req, res) {
  // read-only, and only from this machine
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return json(res, 403, { error: 'host not allowed' });
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/api/judge') {
    // the only action that is not a read: it calls the model. Reserved for the page itself.
    const origin = req.headers.origin;
    if (req.headers['x-claude-trace'] !== '1' || (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin))) return json(res, 403, { error: 'request refused' });
    const index = await scanIndex();
    const entry = index.find((e) => e.key === url.searchParams.get('id'));
    if (!entry) return json(res, 404, { error: 'chat not found' });
    const rec = await getChat(entry);
    const line = parseInt(url.searchParams.get('line'), 10);
    let found = null;
    for (const t of rec.turns) for (const s of t.steps) if (s.kind === 'text' && s.final && s.line === line) found = { t, s };
    if (!found) return json(res, 404, { error: 'response not found' });
    try {
      const out = await judge(entry.key, found.s, found.t.index, rec.fullSources, { model: opt.judgeModel, force: url.searchParams.get('force') === '1' });
      found.s.judge = out;
      dropChat(entry.key);
      return json(res, 200, out);
    } catch (err) {
      return json(res, 502, { error: String((err && err.message) || err) });
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/flow') {
    // calls the model: reserved for the page itself, like the judge
    const origin = req.headers.origin;
    if (req.headers['x-claude-trace'] !== '1' || (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin))) return json(res, 403, { error: 'request refused' });
    const index = await scanIndex();
    const entry = index.find((e) => e.key === url.searchParams.get('id'));
    if (!entry) return json(res, 404, { error: 'chat not found' });
    const rec = await getChat(entry);
    const t = rec.turns.find((x) => x.index === parseInt(url.searchParams.get('turn'), 10));
    if (!t) return json(res, 404, { error: 'turn not found' });
    try {
      const force = url.searchParams.get('force') === '1';
      // &sub=<call id>: this subagent's transcript only; otherwise the entry itself
      const sub = url.searchParams.get('sub');
      let out;
      if (sub) {
        const s = t.steps.find((x) => String(x.sid) === sub && x.subagent);
        if (!s) return json(res, 404, { error: 'subagent not found' });
        out = s.subagent.flow = await analyzeSub(entry.key, s, { model: opt.flowModel, force });
      } else out = t.flow = await analyzeTurn(entry.key, t, { model: opt.flowModel, force, turns: rec.turns });
      dropChat(entry.key);
      return json(res, 200, out);
    } catch (err) {
      return json(res, 502, { error: String((err && err.message) || err) });
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/import') {
    const origin = req.headers.origin;
    if (req.headers['x-claude-trace'] !== '1' || (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin))) return json(res, 403, { error: 'request refused' });
    let body;
    try { body = await readBody(req, 300 * 1024 * 1024); } catch (e) { return json(res, 413, { error: e.message }); }
    try { return json(res, 200, await importAny(body)); } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/raw-compact') {
    // writes the compacted version then deletes the original bodies once reread and verified: reserved for the page, after confirmation
    const origin = req.headers.origin;
    if (req.headers['x-claude-trace'] !== '1' || (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin))) return json(res, 403, { error: 'request refused' });
    try { const r = await RAW.compactRaw({ remove: true }); chatCache.clear(); return json(res, 200, r); } catch (e) { return json(res, 409, { error: e.message }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/rules') {
    // writes ~/.claude-trace/rules.json: reserved for the page itself, like the judge
    const origin = req.headers.origin;
    if (req.headers['x-claude-trace'] !== '1' || (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin))) return json(res, 403, { error: 'request refused' });
    let body;
    try { body = await readBody(req, 512 * 1024); } catch (e) { return json(res, 413, { error: e.message }); }
    const r = STATS.saveRules(body.toString('utf8'));
    return r.ok ? json(res, 200, { ok: true, rules: r.rules, text: r.text }) : json(res, 400, { error: 'rules rejected', errors: r.errors });
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'read-only' });
  if (url.pathname === '/api/request') {
    // one model request, on demand: tools, system prompt, settings, sizes and usage (never metadata)
    const id = url.searchParams.get('req') || '';
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(id)) return json(res, 400, { error: 'invalid id' });
    // change 16: with &id=<chat key>, a request recorded in the transcript is served from it (preferred, as for the
    // highlighting sources); &via=raw asks for the request body instead
    const chatKey = url.searchParams.get('id');
    if (chatKey && url.searchParams.get('via') !== 'raw') {
      const entry = (await scanIndex()).find((e) => e.key === chatKey);
      const ref = entry ? (await getChat(entry)).trReq.get(id) : null;
      if (ref) return json(res, 200, transcriptRequestDetail(ref));
    }
    const d = await RAW.requestDetail(id).catch((e) => ({ error: e.message }));
    if (!d) return json(res, 404, { error: 'request not found' });
    if (d.error) return json(res, 500, d);
    // origin of each call and result, as in the steps: the page colors them the same way
    for (const m of (d.sentContent && d.sentContent.messages) || []) for (const b of m.blocks) {
      if (b.type !== 'tool_use' && b.type !== 'tool_result') continue;
      if (b.cat == null) b.cat = categorize(b.name, b.input).cat;
      if (b.type === 'tool_result') delete b.input;
    }
    return json(res, 200, d);
  }
  if (url.pathname === '/api/raw-compact') {
    // estimate, for the compaction confirmation text
    const estimate = await RAW.compactEstimate();
    return json(res, 200, { ...estimate, errors: estimate.errors.slice(0, 20), folders: RAW.rawFolders() });
  }
  if (url.pathname === '/api/stats') return json(res, 200, await STATS.stats(statsQuery(url)));
  if (url.pathname === '/api/stats/sessions') return json(res, 200, await STATS.sessions(statsQuery(url)));
  if (url.pathname === '/api/stats/progress') return json(res, 200, STATS.progress());
  if (url.pathname === '/api/rules') { const r = STATS.loadRules(); return json(res, 200, { file: r.file, created: r.created, text: r.text, rules: r.rules, errors: r.errors }); }
  if (url.pathname === '/api/export') {
    const index = await scanIndex();
    const entry = index.find((e) => e.key === url.searchParams.get('id'));
    if (!entry) return json(res, 404, { error: 'chat not found' });
    const bundle = await exportBundle(entry);
    const name = (slug(bundle.title) || 'session') + '-' + entry.id.slice(0, 8) + '.trace.json';
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(JSON.stringify(bundle));
  }

  if (url.pathname === '/') {
    const html = INDEX_HTML || fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    return send(res, 200, html, 'text/html; charset=utf-8');
  }
  const vendor = /^\/vendor\/(three\.(?:module|core)\.js)$/.exec(url.pathname);
  if (vendor) {
    // three.js (MIT), served locally: loaded by the page when the graph opens; three.module.js imports ./three.core.js
    return send(res, 200, THREE_JS ? THREE_JS[vendor[1]] : fs.readFileSync(path.join(__dirname, 'vendor', vendor[1]), 'utf8'), 'text/javascript; charset=utf-8');
  }
  if (url.pathname === '/api/projects') {
    // one project per folder; its real path is read from its most recent session
    const index = await scanIndex();
    const by = new Map();
    for (const e of index) {
      let p = by.get(e.projectDir);
      if (!p) by.set(e.projectDir, (p = { projectDir: e.projectDir, count: 0, last: e.mtimeMs, newest: e, imported: e.imported, source: e.source, name: e.projectName || null }));
      p.count++;
    }
    const projects = [];
    for (const p of by.values()) projects.push({ projectDir: p.projectDir, count: p.count, last: p.last, imported: !!p.imported, source: p.source || 'code', name: p.name, cwd: await projectCwd(p.newest) });
    const exists = ROOTS.map((r) => ({ path: r, exists: fs.existsSync(r) }));
    const desktop = DESKTOP_ROOTS.map((r) => ({ path: r, exists: fs.existsSync(r) }));
    return json(res, 200, { roots: exists, desktopRoots: desktop, total: index.length, projects, raw: { available: RAW.rawAvailable(), dir: RAW_DIRS[0] }, desktopCode: desktopCodeStats });
  }
  if (url.pathname === '/api/chats') {
    let index = await scanIndex();
    const project = url.searchParams.get('project');
    if (project) index = index.filter((e) => e.projectDir === project);
    const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit'), 10) || 40));
    const chats = [];
    for (const e of index.slice(0, limit)) {
      try { chats.push(await summarize(e)); } catch (err) { chats.push({ key: e.key, id: e.id, projectDir: e.projectDir, title: '(unreadable: ' + err.message + ')', mtimeMs: e.mtimeMs, size: e.size, turns: 0, tools: 0, models: [], origins: {} }); }
    }
    const exists = ROOTS.map((r) => ({ path: r, exists: fs.existsSync(r) }));
    return json(res, 200, { roots: exists, total: index.length, chats });
  }
  if (url.pathname === '/api/chat' || url.pathname === '/api/blob' || url.pathname === '/api/raw') {
    const index = await scanIndex();
    const entry = index.find((e) => e.key === url.searchParams.get('id'));
    if (!entry) return json(res, 404, { error: 'chat not found' });
    if (url.pathname === '/api/raw') {
      const line = await rawLine(entry.file, parseInt(url.searchParams.get('line'), 10));
      if (line == null) return json(res, 404, { error: 'line not found' });
      let pretty = line;
      try { pretty = JSON.stringify(JSON.parse(line), null, 2); } catch { /* non-JSON line, served as is */ }
      return send(res, 200, pretty, 'text/plain; charset=utf-8');
    }
    const rec = await getChat(entry);
    if (url.pathname === '/api/chat') return send(res, 200, rec.payload);
    const blob = rec.blobs[parseInt(url.searchParams.get('i'), 10)];
    if (blob == null) return json(res, 404, { error: 'content not found' });
    return send(res, 200, blob, 'text/plain; charset=utf-8');
  }
  return json(res, 404, { error: 'not found' });
}

function start(port, attempt) {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => { try { json(res, 500, { error: String((err && err.message) || err) }); } catch { /* response already sent */ } });
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 20) return start(port + 1, attempt + 1);
    console.error('Could not start: ' + err.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + port + '/';
    console.log('claude-trace — Claude Code session viewer');
    for (const r of ROOTS) console.log('  folder:         ' + r + (fs.existsSync(r) ? '' : '   (not found)'));
    for (const r of DESKTOP_ROOTS) if (fs.existsSync(r)) console.log('  Claude Desktop: ' + r);
    console.log('  page:           ' + url);
    console.log('  Press Ctrl+C to stop.');
    if (opt.open) {
      const cmd = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
      try { const c = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }); c.on('error', () => {}); c.unref(); } catch { /* open manually */ }
    }
  });
}

/** node claude-trace.js --compact-raw: estimates, asks for confirmation (or --yes), compacts, verifies, then deletes the originals. */
async function compactCli() {
  const fmtBytes = (n) => (n < 1e6 ? (n / 1e3).toFixed(1) + ' KB' : (n / 1e6).toFixed(1) + ' MB');
  console.log('Request bodies: ' + RAW_DIRS.join(', '));
  console.log('Compacted copy: ' + RAW_COMPACT_DIR);
  const estimate = await RAW.compactEstimate();
  if (!estimate.requests) { console.log('No requests to compact.'); return 0; }
  console.log(estimate.requests + ' request(s) to compact: ' + fmtBytes(estimate.bytesBefore) + ' now, ' + fmtBytes(estimate.bytesAfter) + ' once compacted.');
  console.log('Space freed: ' + fmtBytes(estimate.freed) + '. Originals are deleted only after their compacted copy has been reread and verified.');
  if (!opt.yes) {
    const answer = await new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question('Compact and delete the verified originals? (yes/no) ', (a) => { rl.close(); resolve(a); });
      rl.on('close', () => resolve(''));
    });
    if (!/^(o|oui|y|yes)$/i.test(String(answer).trim())) { console.log('Nothing was changed.'); return 0; }
  }
  const r = await RAW.compactRaw({ remove: true, onProgress: (n, t) => process.stdout.write('\r' + n + ' / ' + t) });
  process.stdout.write('\r');
  console.log(r.done + ' request(s) compacted, ' + r.removed + ' original(s) deleted, ' + fmtBytes(r.freed) + ' freed.');
  for (const e of r.errors.slice(0, 20)) console.log('  not compacted: ' + e);
  return r.errors.length ? 1 : 0;
}

if (require.main === module) {
  if (opt.compactRaw) compactCli().then((code) => process.exit(code), (e) => { console.error('Compaction failed: ' + e.message); process.exit(1); });
  else start(opt.port, 0);
}
module.exports = { build, countFormat, FORMAT, spillOf, transcriptContext, attachTranscriptContext, mergeRequestSources, transcriptRequestDetail, attachDesktopCode, desktopCodeStats: () => desktopCodeStats, getChat, categorize, readUserLine, sessionStamp, scanIndex, DESKTOP_ROOTS, attachRaw, loadSubagents, RAW, RAW_DIRS, RAW_COMPACT_DIR };
