'use strict';
/*
 * Dashboard — figures aggregated over all sessions.
 *
 * Computing a session reuses a read without analysis (getChat: turns, steps, subagents) and summarize
 * (title, dates). No analysis (word-for-word, judge, links) is run here: those only cover the session
 * shown in the page. A compact summary is kept per session in ~/.claude-trace/stats-cache.json and
 * invalidated by the session stamp (deps.sessionStamp: transcript, subagent files and Desktop metadata;
 * transcript modification time and size when not provided), and by the tools targeted by the rules.
 * Only sessions that changed are reread.
 *
 * Side requests (D30): model calls recorded in the request bodies that match no main-thread step and no
 * subagent (compaction, summaries, suggestions…). They are not in the transcript, so they are added to the
 * totals from the response usage of the bodies, by query_source. A session without bodies is counted in
 * ctx.sideUnknown: its totals exclude side requests.
 *
 * Guideline-compliance rules live in ~/.claude-trace/rules.json (created with three examples if missing).
 *
 * This module reads nothing from Claude's folders on its own: everything goes through the server's functions.
 */
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
// one definition of a retry for the links and the dashboard (D29): same tool among the next RETRY_WINDOW calls of the entry
const { retries } = require('./flow');

const HOME = path.join(os.homedir(), '.claude-trace');
const CACHE_FILE = path.join(HOME, 'stats-cache.json');
const RULES_FILE = path.join(HOME, 'rules.json');
const CACHE_FORMAT = 'claude-trace-stats';
// bump whenever the content of a session record changes: the old cache is then ignored
const CACHE_VERSION = 10;
const estTok = (chars) => Math.round((chars || 0) / 4); // estimate: about 4 characters per token
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const base = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);

// ---------- rules ----------
const CORTEX_SEARCH = 'cortex(__|:)search$';
const DEFAULT_RULES = {
  version: 1,
  rules: [
    {
      id: 'cortex-first-search',
      name: 'First Cortex search without content',
      tool: CORTEX_SEARCH,
      when: 'first',
      expect: [{ arg: 'include_content', op: 'equals', value: false }],
      note: 'Cortex guideline: the first search of a turn uses include_content: false (titles and excerpts are enough to choose what to read). A missing include_content counts as a failure.',
    },
    {
      id: 'cortex-entity-alone',
      name: 'A named entity is searched on its own (4 words max)',
      tool: CORTEX_SEARCH,
      when: 'all',
      if: [{ arg: 'query', op: 'regex', value: '(^|\\s)#[\\w.-]+|"[^"]+"|«[^»]+»|\\b[a-z]+[A-Z][A-Za-z0-9]*\\b|\\b[A-Za-z0-9]+_[A-Za-z0-9_]+\\b|\\b[\\w-]+\\.(md|js|ts|tsx|py|json|ya?ml|sql|go|rb|java|kt|swift|php)\\b' }],
      expect: [{ arg: 'query', op: 'max_words', value: 4 }],
      note: 'Only partly checkable: "names an entity" is detected through markers (#channel, quoted text, camelCase or snake_case identifier, file name). An entity written in plain words is not detected, and only the length is checked, not the absence of other words.',
    },
    {
      id: 'cortex-system-map',
      name: 'System map search filtered on System map',
      tool: CORTEX_SEARCH,
      when: 'all',
      if: [{ arg: 'query', op: 'regex', flags: 'i', value: 'qui (tient|maintient|gère|g[eè]re|consomme|s\'occupe)|quelle [ée]quipe|r[ée]f[ée]rent|\\bbrique|\\bcomposant|ce qui casse|consommat|\\bowner|ownership' }],
      expect: [{ arg: 'sources', op: 'equals', value: ['System map'] }],
      note: 'A "system map search" is detected from French keywords in the query (who owns, which team, point of contact, building block, component, what breaks, consumers) and owner/ownership. An architecture question phrased otherwise is missed.',
    },
  ],
};
const OPS = ['equals', 'regex', 'max_words'];

/** Validates and normalizes a rules file. Returns { rules, errors }. */
function validateRules(data) {
  const errors = [];
  if (!data || typeof data !== 'object' || !Array.isArray(data.rules)) return { rules: null, errors: ['the file must be an object { "version": 1, "rules": [ … ] }'] };
  const ids = new Set();
  const rules = [];
  data.rules.forEach((r, i) => {
    const at = 'rule ' + (i + 1);
    if (!r || typeof r !== 'object') { errors.push(at + ': must be an object'); return; }
    if (typeof r.name !== 'string' || !r.name.trim()) errors.push(at + ': "name" is missing');
    const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : norm(r.name || 'rule-' + (i + 1)).replace(/_/g, '-');
    if (ids.has(id)) errors.push(at + ': duplicate id "' + id + '"');
    ids.add(id);
    if (typeof r.tool !== 'string' || !r.tool) errors.push(at + ': "tool" (regular expression on the tool name) is missing');
    else if (r.tool.length > 500) errors.push(at + ': "tool" is too long');
    else { try { new RegExp(r.tool); } catch (e) { errors.push(at + ': "tool" is not a valid regular expression (' + e.message + ')'); } }
    const when = r.when == null ? 'all' : r.when;
    if (when !== 'first' && when !== 'all') errors.push(at + ': "when" must be "first" or "all"');
    const conds = (list, what) => {
      if (list == null) return [];
      if (!Array.isArray(list)) { errors.push(at + ': "' + what + '" must be a list'); return []; }
      return list.map((c, j) => {
        const cat = at + ' · ' + what + ' ' + (j + 1);
        if (!c || typeof c !== 'object') { errors.push(cat + ': must be an object'); return null; }
        if (typeof c.arg !== 'string' || !c.arg) errors.push(cat + ': "arg" (argument name, a.b path allowed) is missing');
        if (!OPS.includes(c.op)) errors.push(cat + ': "op" must be one of ' + OPS.join(', '));
        if (c.op === 'regex') {
          if (typeof c.value !== 'string' || c.value.length > 500) errors.push(cat + ': "value" must be a regular expression (500 characters max)');
          else if (c.flags != null && !/^[imsu]*$/.test(String(c.flags))) errors.push(cat + ': "flags" accepts i, m, s, u');
          else { try { new RegExp(c.value, c.flags || ''); } catch (e) { errors.push(cat + ': invalid regular expression (' + e.message + ')'); } }
        }
        if (c.op === 'max_words' && !(Number.isInteger(c.value) && c.value > 0)) errors.push(cat + ': "value" must be a positive integer');
        if (c.op === 'equals' && !('value' in c)) errors.push(cat + ': "value" is missing');
        const out = { arg: c.arg, op: c.op, value: c.value };
        if (c.flags) out.flags = String(c.flags);
        if (c.not) out.not = true;
        return out;
      });
    };
    const cond = conds(r.if, 'if');
    const expect = conds(r.expect, 'expect');
    if (!expect.length) errors.push(at + ': at least one expectation ("expect") is required');
    rules.push({ id, name: String(r.name || '').trim(), tool: r.tool, when, if: cond, expect, note: typeof r.note === 'string' ? r.note : '' });
  });
  return { rules: errors.length ? null : rules, errors };
}

function loadRules() {
  let raw = null, created = false;
  try { raw = fs.readFileSync(RULES_FILE, 'utf8'); } catch { /* absent */ }
  if (raw == null) {
    try { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(RULES_FILE, JSON.stringify(DEFAULT_RULES, null, 2) + '\n'); created = true; } catch { /* read-only: keep the examples in memory */ }
    raw = JSON.stringify(DEFAULT_RULES);
  }
  let data;
  try { data = JSON.parse(raw); } catch (e) { return { file: RULES_FILE, created, text: raw, rules: [], errors: ['Invalid JSON: ' + e.message] }; }
  const v = validateRules(data);
  return { file: RULES_FILE, created, text: raw, rules: v.rules || [], errors: v.errors };
}

function saveRules(text) {
  let data;
  try { data = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return { ok: false, errors: ['Invalid JSON: ' + e.message] }; }
  const v = validateRules(data);
  if (!v.rules) return { ok: false, errors: v.errors };
  const out = JSON.stringify({ version: 1, rules: data.rules }, null, 2) + '\n';
  fs.mkdirSync(HOME, { recursive: true });
  const tmp = RULES_FILE + '.tmp';
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, RULES_FILE);
  return { ok: true, rules: v.rules, text: out };
}

const argAt = (input, p) => { let v = input; for (const k of String(p).split('.')) { if (v == null || typeof v !== 'object') return undefined; v = v[k]; } return v; };
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, key) => { o[key] = x[key]; return o; }, {}) : x));
function testCond(c, input) {
  const v = argAt(input, c.arg);
  let ok;
  if (c.op === 'equals') ok = v !== undefined && stable(v) === stable(c.value);
  else if (c.op === 'regex') { const s = typeof v === 'string' ? v : v == null ? null : JSON.stringify(v); ok = s != null && new RegExp(c.value, c.flags || '').test(s.slice(0, 4000)); }
  else if (c.op === 'max_words') ok = typeof v === 'string' && v.trim().split(/\s+/).filter(Boolean).length <= c.value;
  else ok = false;
  return c.not ? !ok : ok;
}

// ---------- session record ----------
const ruleTools = (rules) => [...new Set(rules.map((r) => r.tool))].sort();
const fileStamp = (entry) => entry.mtimeMs + ':' + entry.size;
function computeSession(entry, rec, summary, ctx) {
  const turns = rec.turns;
  const out = {
    v: CACHE_VERSION, stamp: ctx.stamp || fileStamp(entry), key: entry.key, sid: ctx.sessionId,
    source: entry.source || 'code', projectDir: entry.projectDir, projectName: entry.projectName || null,
    cwd: (summary && summary.cwd) || entry.projectCwd || null, title: (summary && summary.title) || entry.title || null,
    first: summary && summary.first, last: (summary && summary.last) || new Date(entry.mtimeMs).toISOString(),
    ctx: { req: [], sum: 0, out: 0, cacheRead: 0, max: null, sub: [], subSum: 0, subOut: 0, subCacheRead: 0 },
    loaded: { skill: {}, mcp: {}, memory: {}, tool: {} }, used: { skill: [], mcp: [], memory: [], tool: [] },
    toolNames: [], ruleTools: ctx.ruleTools, ruleCalls: [],
    waste: { reread: [], retry: [] },
    compactions: 0,        // compact_boundary rows of the main thread
    rereadCompacted: 0,    // repeated reads not counted as waste: the previous one was compacted out of the context
  };
  const used = { skill: new Set(), mcp: new Set(), memory: new Set(), tool: new Set() };
  const load = (kind, name, label) => { if (!name) return; const k = kind === 'mcp' ? norm(name) : String(name); if (!(k in out.loaded[kind])) out.loaded[kind][k] = String(label || name); };
  const use = (kind, name, label) => { if (!name) return; load(kind, name, label); used[kind].add(kind === 'mcp' ? norm(name) : String(name)); };
  const ruleRes = ctx.ruleRes;
  const toolNames = new Set();
  const reads = new Map(); // path|offset|limit -> previous Read step in the session, with no known change since
  // a step whose liveTo is before the epoch of the current step is no longer in the context (build: compaction contract)
  const compactedOut = (prev, s) => prev && typeof prev.liveTo === 'number' && typeof s.epoch === 'number' && prev.liveTo < s.epoch;

  const onCall = (s, t, agentId, navLine) => {
    toolNames.add(s.name);
    use('tool', s.name);
    if (s.cat === 'mcp') use('mcp', s.server, s.server);
    if (s.name === 'Skill' && s.input && typeof s.input.skill === 'string') use('skill', s.input.skill);
    const fp = s.input && (s.input.file_path || s.input.path);
    if (typeof fp === 'string') {
      const sk = /[\\/]skills?[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(fp);
      if (sk) use('skill', sk[1]);
      if (s.cat === 'memory') use('memory', base(fp));
    }
    if (ruleRes.length && ruleRes.some((re) => re.test(s.name))) {
      out.ruleCalls.push({ n: s.name, t: t.index, a: agentId || null, l: navLine, ts: s.ts || null, i: s.input == null ? null : JSON.parse(JSON.stringify(s.input, (k, v) => (typeof v === 'string' && v.length > 4000 ? v.slice(0, 4000) : v))) });
    }
  };

  const subSeen = new Set();
  const addSub = (sa) => {
    if (!sa || subSeen.has(sa)) return; subSeen.add(sa);
    for (const c of Object.values(sa.calls || {})) { if (!c.ctx) continue; out.ctx.sub.push(c.ctx); out.ctx.subSum += c.ctx; out.ctx.subOut += c.out || 0; out.ctx.subCacheRead += c.cr || 0; }
  };
  for (const sa of rec.orphanSubagents || []) addSub(sa);
  for (const t of turns) {
    // context cost: one value per model request (usage deduplicated by message.id in build)
    const firstLine = {};
    for (const s of t.steps) if (s.msg && !(s.msg in firstLine)) firstLine[s.msg] = s.line;
    for (const [msg, c] of Object.entries(t.calls || {})) {
      if (!c.ctx) continue;
      out.ctx.req.push(c.ctx);
      out.ctx.sum += c.ctx;
      out.ctx.out += c.out || 0;
      if (!out.ctx.max || c.ctx > out.ctx.max.v) out.ctx.max = { v: c.ctx, t: t.index, l: firstLine[msg] || null };
    }
    out.ctx.cacheRead += (t.usage && t.usage.cacheRead) || 0;
    // subagents: separate series, their contexts are a different size from the main thread's
    for (const s of t.steps) if (s.subagent) addSub(s.subagent);

    const tools = t.steps.filter((s) => s.kind === 'tool');
    const retried = new Set(retries(tools).map((x) => x.failed));
    for (const s of t.steps) {
      if (s.kind === 'log' && s.subtype === 'compact_boundary') out.compactions++;
      // only context steps count as loaded context: journal rows (kind 'log') never reach the model
      if (s.kind === 'context') {
        const items = Array.isArray(s.items) ? s.items : [];
        if (s.attachmentType === 'skill_listing') items.forEach((n) => load('skill', n));
        else if (s.attachmentType === 'mcp_instructions_delta' || s.attachmentType === 'desktop_mcp_servers') items.forEach((n) => load('mcp', n));
        else if (s.attachmentType === 'deferred_tools_delta' || s.attachmentType === 'session_init' || s.attachmentType === 'desktop_mcp_tools') {
          for (const n of items) { load('tool', n); const p = /^mcp__([^_].*?)__/.exec(n); if (p) load('mcp', p[1], p[1]); }
        }
        if (s.cat === 'memory') load('memory', String(s.label || '').replace(/^Memory · /, ''));
        continue;
      }
      if (s.kind !== 'tool') continue;
      onCall(s, t, null, s.line);
      // subagent: its calls count as usage and for the rules (attached to the subagent call)
      if (s.subagent && Array.isArray(s.subagent.steps)) for (const x of s.subagent.steps) if (x.kind === 'tool') onCall(x, t, s.subagent.agentId || s.agentId || 'agent', s.line);
      const len = s.resultLen || 0;
      // waste
      const fp = s.input && s.input.file_path;
      if (s.name === 'Read' && typeof fp === 'string' && !s.isError) {
        const k = fp + '|' + (s.input.offset || '') + '|' + (s.input.limit || '');
        const prev = reads.get(k);
        if (!prev) reads.set(k, s);
        else if (compactedOut(prev, s)) { out.rereadCompacted++; reads.set(k, s); } // re-read after compaction: not waste
        else out.waste.reread.push({ t: t.index, l: s.line, k: estTok(len), n: base(fp) });
      } else if (EDIT_TOOLS.has(s.name) && typeof (fp || (s.input && s.input.notebook_path)) === 'string') {
        const p = fp || s.input.notebook_path;
        for (const k of [...reads.keys()]) if (k.startsWith(p + '|')) reads.delete(k);
      }
      if (retried.has(s)) out.waste.retry.push({ t: t.index, l: s.line, k: estTok(len + JSON.stringify(s.input || '').length), n: s.name });
    }
  }
  for (const kind of Object.keys(used)) out.used[kind] = [...used[kind]];
  // loaded lists repeat from one session to the next: keys only, labels kept separately when they differ
  out.labels = {};
  for (const kind of Object.keys(out.loaded)) {
    const o = out.loaded[kind];
    for (const k in o) if (o[k] !== k) (out.labels[kind] = out.labels[kind] || {})[k] = o[k];
    out.loaded[kind] = ctx.intern(Object.keys(o).sort());
  }
  out.toolNames = [...toolNames];
  return out;
}

// ---------- aggregation ----------
const pctl = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))] : 0);
function weekOf(ts) {
  const d = new Date(ts); if (isNaN(d)) return null;
  const day = (d.getUTCDay() + 6) % 7;
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return m.toISOString().slice(0, 10);
}
function projectLabel(r) { return r.projectName || (r.cwd ? base(r.cwd) : r.projectDir); }

/** Result of a rule on a session: one evaluation per matching call. */
function evalRule(rule, rec) {
  const re = new RegExp(rule.tool);
  const out = [];
  const seen = new Set();
  for (const c of rec.ruleCalls) {
    if (!re.test(c.n)) continue;
    const unit = c.t + '|' + (c.a || '');
    if (rule.when === 'first') { if (seen.has(unit)) continue; seen.add(unit); }
    if (!rule.if.every((x) => testCond(x, c.i))) continue;
    const failed = rule.expect.filter((x) => !testCond(x, c.i));
    out.push({ ok: !failed.length, t: c.t, l: c.l, a: c.a, ts: c.ts, why: failed.map((x) => x.arg + ' ' + (x.op === 'equals' ? '≠ ' + JSON.stringify(x.value) : x.op === 'regex' ? (x.not ? 'matches' : 'does not match') + ' the expression' : '> ' + x.value + ' words')).join(', ') });
  }
  return out;
}

// ---------- side requests (D30) ----------
/** Sessions that can have side requests: Claude Code sessions (chat conversations from claude.ai have none). */
const canHaveSide = (r) => r.source !== 'chat' && ((r.ctx && r.ctx.req.length) || (r.ctx && r.ctx.sub && r.ctx.sub.length));
/**
 * Side requests of a session from its request-body rows: requests that match no main-thread step and no subagent.
 * Tokens come from the response usage only (a request without usage is counted in noUsage, never estimated).
 * mainMatched: requests matched to a main-thread step (fewer than the transcript's requests = bodies cover part of the session).
 */
function sideOf(rows) {
  const out = { requests: 0, ctx: 0, out: 0, noUsage: 0, mainMatched: 0, bySource: {} };
  for (const x of rows || []) {
    const kind = x && x.match && x.match.kind;
    if (kind === 'step') { out.mainMatched++; continue; }
    if (kind !== 'none') continue;
    const src = x.query_source || 'unknown';
    // an unmatched main-thread or subagent request is not a side request (its tokens are counted elsewhere or lost)
    if (/^(repl_main_thread|agent:)/.test(src)) { out.unmatchedMain = (out.unmatchedMain || 0) + 1; continue; }
    const b = out.bySource[src] || (out.bySource[src] = { requests: 0, ctx: 0, out: 0 });
    out.requests++; b.requests++;
    const u = x.usage;
    if (!u) { out.noUsage++; continue; }
    const c = (+u.input || 0) + (+u.cacheRead || 0) + (+u.cacheWrite || 0), o = +u.output || 0;
    out.ctx += c; out.out += o; b.ctx += c; b.out += o;
  }
  return out;
}

function createStats(deps) {
  const { scanIndex, getChat, summarize } = deps;
  // session stamp: deps.sessionStamp(entry) covers subagent files and Desktop metadata; transcript only otherwise
  async function stampOf(entry) {
    if (typeof deps.sessionStamp === 'function') {
      try { const v = await deps.sessionStamp(entry); if (v != null && v !== '') return String(v); } catch { /* fall back */ }
    }
    return fileStamp(entry);
  }
  let cache = null;          // key -> record
  let dirty = false;
  let running = null;
  const progress = { running: false, done: 0, total: 0, recomputed: 0, ms: 0, at: null };
  const rawMemo = new Map(); // key -> { stamp, rows }

  // lists identical across sessions (deferred tools, skills): a single copy, in memory as in the file
  const sets = new Map(); // hash -> list
  const setId = new WeakMap(); // list -> hash
  function intern(list) {
    const id = crypto.createHash('sha1').update(list.join('\n')).digest('hex').slice(0, 16);
    const hit = sets.get(id);
    if (hit) return hit;
    sets.set(id, list); setId.set(list, id);
    return list;
  }
  function loadCache() {
    if (cache) return;
    cache = new Map();
    try {
      const d = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (d && d.format === CACHE_FORMAT && d.version === CACHE_VERSION && d.sessions && typeof d.sessions === 'object') {
        const table = d.sets && typeof d.sets === 'object' ? d.sets : {};
        for (const [k, v] of Object.entries(d.sessions)) {
          if (!v || v.v !== CACHE_VERSION) continue;
          if (v.loaded) for (const kind of Object.keys(v.loaded)) v.loaded[kind] = intern(Array.isArray(table[v.loaded[kind]]) ? table[v.loaded[kind]] : []);
          cache.set(k, v);
        }
      }
    } catch { /* no cache or unreadable cache: everything will be recomputed */ }
  }
  function saveCache() {
    if (!dirty) return;
    try {
      fs.mkdirSync(HOME, { recursive: true });
      const tmp = CACHE_FILE + '.tmp';
      const table = {};
      const sessions = {};
      for (const [k, v] of cache) {
        if (!v.loaded) { sessions[k] = v; continue; }
        const loaded = {};
        for (const kind of Object.keys(v.loaded)) { const id = setId.get(v.loaded[kind]) || setId.get(intern(v.loaded[kind])); table[id] = v.loaded[kind]; loaded[kind] = id; }
        sessions[k] = { ...v, loaded };
      }
      fs.writeFileSync(tmp, JSON.stringify({ format: CACHE_FORMAT, version: CACHE_VERSION, savedAt: new Date().toISOString(), sets: table, sessions }));
      fs.renameSync(tmp, CACHE_FILE);
      dirty = false;
    } catch { /* cache is optional */ }
  }
  async function refresh(rules) {
    loadCache();
    const t0 = Date.now();
    const index = await scanIndex();
    const tools = ruleTools(rules);
    const ruleRes = tools.map((x) => new RegExp(x));
    Object.assign(progress, { running: true, done: 0, total: index.length, recomputed: 0, at: null });
    const keys = new Set();
    for (const entry of index) {
      keys.add(entry.key);
      const stamp = await stampOf(entry);
      const old = cache.get(entry.key);
      let valid = old && old.v === CACHE_VERSION && old.stamp === stamp;
      if (valid && stable(old.ruleTools) !== stable(tools)) {
        // new tool expressions: reread only if a tool called in the session now matches and was not tracked before
        const oldRes = (old.ruleTools || []).map((x) => new RegExp(x));
        valid = !(old.toolNames || []).some((n) => ruleRes.some((re) => re.test(n)) && !oldRes.some((re) => re.test(n)));
        if (valid) { old.ruleTools = tools; old.ruleCalls = old.ruleCalls.filter((c) => ruleRes.some((re) => re.test(c.n))); dirty = true; }
      }
      if (!valid) {
        try {
          const rec = await getChat(entry);
          let summary = null;
          try { summary = await summarize(entry); } catch { /* default title */ }
          const sessionId = entry.format === 'audit' ? null : path.basename(entry.file, '.jsonl');
          cache.set(entry.key, computeSession(entry, rec, summary, { ruleTools: tools, ruleRes, sessionId, intern, stamp }));
        } catch (e) {
          cache.set(entry.key, { v: CACHE_VERSION, stamp, key: entry.key, error: String((e && e.message) || e), source: entry.source || 'code', projectDir: entry.projectDir, ruleTools: tools, toolNames: [] });
        }
        dirty = true;
        progress.recomputed++;
        if (progress.recomputed % 100 === 0) saveCache();
      }
      progress.done++;
    }
    for (const k of [...cache.keys()]) if (!keys.has(k)) { cache.delete(k); dirty = true; }
    saveCache();
    Object.assign(progress, { running: false, ms: Date.now() - t0, at: new Date().toISOString() });
    return index;
  }
  async function ensure(rules) {
    if (!running) running = refresh(rules).finally(() => { running = null; });
    return running;
  }

  function filterRecs(q) {
    const days = parseInt(q.days, 10);
    const since = days > 0 ? Date.now() - days * 86400000 : null;
    return [...cache.values()].filter((r) => !r.error
      && (!q.source || r.source === q.source)
      && (!q.project || r.projectDir === q.project)
      && (!since || Date.parse(r.last || 0) >= since));
  }

  async function rawFor(recs) {
    const raw = deps.getRaw();
    if (!raw || typeof raw.rawAvailable !== 'function' || typeof raw.rawForSession !== 'function') return { available: false, bySession: new Map() };
    let ok = false;
    try { ok = !!raw.rawAvailable(); } catch { ok = false; }
    if (!ok) return { available: false, bySession: new Map() };
    const bySession = new Map();
    let withRaw = null;
    try { if (typeof raw.rawSessions === 'function') withRaw = new Set(raw.rawSessions()); } catch { withRaw = null; }
    // request bodies change without the transcript changing: the memo also depends on the raw folder's stamp
    let rawStamp = '';
    try { if (typeof raw.rawStamp === 'function') rawStamp = String(raw.rawStamp()); } catch { rawStamp = ''; }
    for (const r of recs) {
      if (!r.sid || (withRaw && !withRaw.has(r.sid))) continue;
      const hit = rawMemo.get(r.key);
      const memoStamp = r.stamp + '|' + rawStamp;
      let rows;
      if (hit && hit.stamp === memoStamp) rows = hit.rows;
      else {
        try { rows = await raw.rawForSession(r.sid); } catch { rows = []; }
        rows = Array.isArray(rows) ? rows.map((x) => ({ sizes: x && x.sizes, toolSizes: x && Array.isArray(x.toolSizes) ? x.toolSizes : [], match: x && x.match, message_uuid: x && x.message_uuid, message_id: x && x.message_id, query_source: (x && x.query_source) || null, usage: (x && x.usage) || null })) : [];
        rawMemo.set(r.key, { stamp: memoStamp, rows });
      }
      if (rows.length) bySession.set(r.key, rows);
    }
    return { available: true, bySession };
  }

  async function stats(q) {
    const rulesInfo = loadRules();
    const rules = rulesInfo.rules;
    await ensure(rules);
    const all = [...cache.values()];
    const recs = filterRecs(q);
    const errors = all.filter((r) => r.error).length;
    // available filters
    const projects = new Map();
    for (const r of all) { if (r.error || (q.source && r.source !== q.source)) continue; const p = projects.get(r.projectDir) || { projectDir: r.projectDir, name: projectLabel(r), source: r.source, count: 0 }; p.count++; projects.set(r.projectDir, p); }

    // 1. context cost
    const req = []; let ctxSum = 0, cacheRead = 0, maxRec = null;
    for (const r of recs) { for (const v of r.ctx.req) req.push(v); ctxSum += r.ctx.sum; cacheRead += r.ctx.cacheRead; if (r.ctx.max && (!maxRec || r.ctx.max.v > maxRec.ctx.max.v)) maxRec = r; }
    req.sort((a, b) => a - b);
    const sub = []; let subSum = 0, subCacheRead = 0, subSessions = 0;
    for (const r of recs) { const v = r.ctx.sub || []; if (v.length) subSessions++; for (const x of v) sub.push(x); subSum += r.ctx.subSum || 0; subCacheRead += r.ctx.subCacheRead || 0; }
    sub.sort((a, b) => a - b);
    const BUCKETS = [0, 10000, 25000, 50000, 100000, 150000, 200000, 500000, Infinity];
    const hist = BUCKETS.slice(0, -1).map((lo, i) => ({ lo, hi: BUCKETS[i + 1] === Infinity ? null : BUCKETS[i + 1], n: 0 }));
    for (const v of req) { const i = BUCKETS.findIndex((b, j) => v >= b && v < BUCKETS[j + 1]); if (i >= 0) hist[i].n++; }
    const raw = await rawFor(recs);
    let breakdown = null;
    if (raw.available) {
      const parts = { tools: 0, system: 0, systemMsgs: 0, history: 0, toolResults: 0, other: 0, total: 0 };
      const toolDefs = new Map();
      let n = 0;
      for (const [key, rows] of raw.bySession) for (const x of rows) {
        if (!x.sizes) continue;
        n++;
        for (const k of Object.keys(parts)) parts[k] += +x.sizes[k] || 0;
        for (const t of x.toolSizes) {
          if (!t || !t.name) continue;
          const d = toolDefs.get(t.name) || { name: t.name, bytes: 0, sessions: new Set() };
          d.bytes = Math.max(d.bytes, +t.bytes || 0); d.sessions.add(key);
          toolDefs.set(t.name, d);
        }
      }
      breakdown = n ? {
        requests: n, sessions: raw.bySession.size,
        mean: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v / n)])),
        topTools: [...toolDefs.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 10).map((d) => ({ name: d.name, bytes: d.bytes, sessions: d.sessions.size })),
      } : null;
    }
    // side requests: from the bodies when they exist; the sessions without bodies are counted, their totals exclude them
    const side = { requests: 0, ctx: 0, out: 0, sessions: 0, noUsage: 0, bySource: {} };
    let sideUnknown = 0, sidePartial = 0, outSum = 0, subOut = 0;
    for (const r of recs) {
      outSum += r.ctx.out || 0; subOut += r.ctx.subOut || 0;
      if (!canHaveSide(r)) continue;
      const rows = raw.bySession.get(r.key);
      if (!rows) { sideUnknown++; continue; }
      const x = sideOf(rows);
      if (x.mainMatched < r.ctx.req.length) sidePartial++;
      if (!x.requests) continue;
      side.sessions++; side.requests += x.requests; side.ctx += x.ctx; side.out += x.out; side.noUsage += x.noUsage;
      for (const [k, v] of Object.entries(x.bySource)) { const b = side.bySource[k] || (side.bySource[k] = { requests: 0, ctx: 0, out: 0 }); b.requests += v.requests; b.ctx += v.ctx; b.out += v.out; }
    }
    side.bySource = Object.entries(side.bySource).map(([source, v]) => ({ source, ...v })).sort((a, b) => b.ctx - a.ctx || b.requests - a.requests);
    const ctx = {
      requests: req.length, out: outSum, sessions: recs.filter((r) => r.ctx.req.length).length,
      mean: req.length ? Math.round(ctxSum / req.length) : 0, median: pctl(req, 0.5), p90: pctl(req, 0.9), max: req.length ? req[req.length - 1] : 0,
      maxAt: maxRec ? { key: maxRec.key, t: maxRec.ctx.max.t, l: maxRec.ctx.max.l } : null,
      cacheReadShare: ctxSum ? cacheRead / ctxSum : 0, hist,
      sub: { requests: sub.length, sessions: subSessions, out: subOut, mean: sub.length ? Math.round(subSum / sub.length) : 0, median: pctl(sub, 0.5), max: sub.length ? sub[sub.length - 1] : 0, cacheReadShare: subSum ? subCacheRead / subSum : 0 },
      raw: { available: raw.available, sessions: raw.bySession.size, breakdown },
      // main thread + subagents + side requests; sideUnknown sessions have no bodies: their side requests are not in these totals
      total: { requests: req.length + sub.length + side.requests, ctx: ctxSum + subSum + side.ctx, out: outSum + subOut + side.out },
      side, sideUnknown, sidePartial,
    };

    // 2. loaded context vs used context
    const loadedUsedById = new Map();
    for (const r of recs) {
      const rawRows = raw.bySession.get(r.key);
      const extraTools = new Set();
      if (rawRows) for (const x of rawRows) for (const t of x.toolSizes) if (t && t.name) extraTools.add(t.name);
      for (const kind of ['skill', 'mcp', 'memory', 'tool']) {
        const usedSet = new Set(r.used[kind]);
        const lab = (r.labels && r.labels[kind]) || {};
        const names = r.loaded[kind].map((k) => [k, lab[k] || k]);
        if (kind === 'tool') { const have = new Set(r.loaded.tool); for (const n of extraTools) if (!have.has(n)) names.push([n, n]); }
        for (const [k, label] of names) {
          const id = kind + ':' + k;
          const e = loadedUsedById.get(id) || { kind, key: k, label, loaded: 0, used: 0 };
          e.loaded++; if (usedSet.has(k)) e.used++;
          loadedUsedById.set(id, e);
        }
      }
    }
    const loadedUsed = [...loadedUsedById.values()].map((e) => ({ ...e, gap: e.loaded - e.used })).sort((a, b) => b.gap - a.gap || b.loaded - a.loaded).slice(0, 400);

    // 3. guideline compliance
    const ruleStats = rules.map((rule) => {
      let n = 0, ok = 0; const weeks = new Map(); const failing = new Set();
      for (const r of recs) for (const x of evalRule(rule, r)) {
        n++; if (x.ok) ok++; else failing.add(r.key);
        const w = weekOf(x.ts || r.last);
        if (w) { const e = weeks.get(w) || { week: w, n: 0, ok: 0 }; e.n++; if (x.ok) e.ok++; weeks.set(w, e); }
      }
      return { id: rule.id, name: rule.name, tool: rule.tool, when: rule.when, note: rule.note, n, ok, rate: n ? ok / n : null, failingSessions: failing.size, weeks: [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)) };
    });

    // 4. waste
    const waste = {};
    for (const cat of ['reread', 'retry']) {
      let count = 0, tokens = 0, sessions = 0;
      for (const r of recs) { const l = r.waste[cat]; if (!l.length) continue; sessions++; count += l.length; for (const x of l) tokens += x.k; }
      waste[cat] = { count, tokens, sessions };
    }
    // compaction: sessions compacted, boundaries, repeated reads left out of reread because they follow a compaction
    waste.compaction = { sessions: 0, boundaries: 0, rereads: 0 };
    for (const r of recs) { if (r.compactions) { waste.compaction.sessions++; waste.compaction.boundaries += r.compactions; } waste.compaction.rereads += r.rereadCompacted || 0; }

    return {
      computed: { sessions: all.length, errors, recomputed: progress.recomputed, ms: progress.ms, at: progress.at },
      filter: { days: parseInt(q.days, 10) || null, source: q.source || null, project: q.project || null, sessions: recs.length },
      projects: [...projects.values()].sort((a, b) => b.count - a.count),
      rules: { file: rulesInfo.file, errors: rulesInfo.errors },
      ctx, loadedUsed, ruleStats, waste,
    };
  }

  /** Sessions behind a figure, with the entry and line to jump to. */
  async function sessions(q) {
    const rules = loadRules().rules;
    await ensure(rules);
    const recs = filterRecs(q);
    const out = [];
    const row = (r, t, l, value, detail) => out.push({ key: r.key, title: r.title || r.key, source: r.source, project: projectLabel(r), last: r.last, t: t == null ? null : t, l: l || null, value, detail: detail || '' });
    const m = q.metric;
    if (m === 'ctx') {
      const raw = await rawFor(recs);
      for (const r of recs) if (r.ctx.max) {
        row(r, r.ctx.max.t, r.ctx.max.l, r.ctx.max.v, 'mean ' + Math.round(r.ctx.sum / r.ctx.req.length) + ' tokens over ' + r.ctx.req.length + ' requests');
        const rows = raw.bySession.get(r.key);
        // side: null when the session has no request bodies (its side requests are unknown)
        if (canHaveSide(r)) { const x = rows ? sideOf(rows) : null; out[out.length - 1].side = x ? { requests: x.requests, ctx: x.ctx, out: x.out } : null; }
      }
    } else if (m === 'side') {
      // item: a query_source (optional); mode 'unknown': sessions without request bodies
      const raw = await rawFor(recs);
      for (const r of recs) {
        if (!canHaveSide(r)) continue;
        const rows = raw.bySession.get(r.key);
        if (q.mode === 'unknown') { if (!rows) row(r, null, null, r.ctx.req.length, 'no request bodies'); continue; }
        if (!rows) continue;
        const x = sideOf(rows);
        const b = q.item ? x.bySource[q.item] : x;
        if (!b || !b.requests) continue;
        row(r, null, null, b.ctx, b.requests + ' side request' + (b.requests > 1 ? 's' : '') + ' · ' + Object.entries(x.bySource).sort((p, q2) => q2[1].requests - p[1].requests).slice(0, 4).map(([k, v]) => k + ' ' + v.requests).join(', '));
      }
    } else if (m === 'loaded') {
      const [kind, ...rest] = String(q.item || '').split(':'); const key = rest.join(':');
      const raw = kind === 'tool' ? await rawFor(recs) : { bySession: new Map() };
      for (const r of recs) {
        if (!r.loaded[kind]) continue;
        let loaded = r.loaded[kind].includes(key);
        if (!loaded && kind === 'tool') loaded = (raw.bySession.get(r.key) || []).some((x) => x.toolSizes.some((t) => t && t.name === key));
        if (!loaded) continue;
        const isUsed = r.used[kind].includes(key);
        if ((q.mode === 'used' && !isUsed) || (q.mode === 'unused' && isUsed)) continue;
        row(r, null, null, isUsed ? 1 : 0, isUsed ? 'used' : 'loaded, not used');
      }
    } else if (m === 'rule') {
      const rule = rules.find((x) => x.id === q.item);
      if (rule) for (const r of recs) {
        const res = evalRule(rule, r);
        const bad = res.filter((x) => !x.ok);
        if (q.mode === 'all' ? !res.length : !bad.length) continue;
        const f = bad[0] || res[0];
        row(r, f.t, f.l, bad.length, bad.length + ' failing out of ' + res.length + (bad[0] && bad[0].why ? ' · ' + bad[0].why : '') + (f.a ? ' · in a subagent' : ''));
      }
    } else if (m === 'waste') {
      for (const r of recs) {
        const l = (r.waste[q.item] || []); if (!l.length) continue;
        const tokens = l.reduce((a, x) => a + x.k, 0);
        row(r, l[0].t, l[0].l, tokens, l.length + (l.length > 1 ? ' cases · ' : ' case · ') + [...new Set(l.map((x) => x.n))].slice(0, 4).join(', '));
      }
    } else if (m === 'raw') {
      const raw = await rawFor(recs);
      for (const r of recs) {
        const rows = raw.bySession.get(r.key); if (!rows) continue;
        if (q.item && !rows.some((x) => x.toolSizes.some((t) => t && t.name === q.item))) continue;
        row(r, null, null, rows.length, rows.length + ' request' + (rows.length > 1 ? 's' : '') + ' recorded');
      }
    }
    out.sort((a, b) => b.value - a.value || String(b.last).localeCompare(String(a.last)));
    return { total: out.length, sessions: out.slice(0, 300) };
  }

  return { stats, sessions, progress: () => ({ ...progress }), loadRules, saveRules };
}

module.exports = { createStats, validateRules, evalRule, loadRules, saveRules, DEFAULT_RULES, RULES_FILE, CACHE_FILE };
