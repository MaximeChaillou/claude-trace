'use strict';
/*
 * Shared helpers for the evaluation tools (change 14 of AUDIT.md).
 *
 * Loads the real src modules without modifying them. Two things src/ does not export are reached the way
 * tests/harness.js does it, by compiling the real source again with extra exports appended (nothing is
 * written to the repo):
 *   - server.js: loadRows, desktopContextRows, readDesktopMeta (a session read without the HTTP layer);
 *   - judge.js: prepare / selectChunks (the excerpts that would be sent to the judge).
 *
 * Session content never leaves this process except into the files under the eval folder
 * (~/.claude-trace/eval by default, outside the repo).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

const HERE = __dirname;
const evalDir = () => process.env.CLAUDE_TRACE_EVAL_DIR || path.join(os.homedir(), '.claude-trace', 'eval');
const paths = () => {
  const d = evalDir();
  return { dir: d, cases: path.join(d, 'cases.jsonl'), labels: path.join(d, 'labels.jsonl'), runs: path.join(d, 'runs') };
};
function ensureDir(d) { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); }

// ---------- arguments ----------
function parseArgs(argv, spec) {
  const out = {};
  for (const [k, v] of Object.entries(spec)) out[k] = v;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    if (!(k in spec)) throw new Error('unknown option ' + a);
    if (typeof spec[k] === 'boolean') out[k] = true;
    else if (typeof spec[k] === 'number') out[k] = Number(argv[++i]);
    else out[k] = argv[++i];
  }
  return out;
}

// ---------- jsonl ----------
function readJsonl(file) {
  let t;
  try { t = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of t.split('\n')) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
  return out;
}
function writeJsonl(file, rows) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function appendJsonl(file, row) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
}
/** Latest label row per case id (a later row replaces an earlier one). */
function latestLabels(rows) {
  const m = new Map();
  for (const r of rows) if (r && typeof r.id === 'string') m.set(r.id, r);
  return m;
}

// ---------- deterministic randomness ----------
function rng(seed) {
  let a = (typeof seed === 'number' ? seed : parseInt(crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 8), 16)) >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    shuffle(arr) { const a2 = arr.slice(); for (let i = a2.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [a2[i], a2[j]] = [a2[j], a2[i]]; } return a2; },
    pick(arr) { return arr[Math.floor(next() * arr.length)]; },
  };
}
const sha = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');

// ---------- src modules ----------
const srcDir = (o) => path.resolve((o && o.src) || process.env.CLAUDE_TRACE_SRC || path.join(HERE, '..', '..', 'src'));

/** Compiles a src file again with extra exports appended; missing names are simply absent. */
function compileWithExports(file, names) {
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const extra = names.map((n) => 'try { module.exports.__x_' + n + ' = ' + n + '; } catch (e) { /* gone */ }').join('\n');
  const saved = process.argv;
  process.argv = saved.slice(0, 2);
  try { m._compile(fs.readFileSync(file, 'utf8') + '\n' + extra + '\n', file); } finally { process.argv = saved; }
  const out = { mod: m.exports };
  for (const n of names) if (m.exports['__x_' + n] !== undefined) out[n] = m.exports['__x_' + n];
  return out;
}

let loaded = null;
/**
 * The src modules. o.cacheHome: folder that judge.js and flow.js take as home for their caches
 * (run-models.js points it under the eval folder so evaluation runs never touch ~/.claude-trace/judge or
 * /flow); os.homedir is only patched while those two modules load, so server.js still finds the real sessions.
 */
function srcModules(o) {
  if (loaded) return loaded;
  const dir = srcDir(o);
  const req = (n) => { const saved = process.argv; process.argv = saved.slice(0, 2); try { return require(path.join(dir, n + '.js')); } finally { process.argv = saved; } };
  let J, F;
  if (o && o.cacheHome) {
    const real = os.homedir;
    os.homedir = () => o.cacheHome;
    try { J = req('judge'); F = req('flow'); } finally { os.homedir = real; }
  } else { J = req('judge'); F = req('flow'); }
  const A = req('attribution');
  // server.js: same module instances for judge/flow (require cache), plus the session readers it keeps private
  const S = compileWithExports(path.join(dir, 'server.js'), ['loadRows', 'desktopContextRows', 'readDesktopMeta']);
  const Jx = compileWithExports(path.join(dir, 'judge.js'), ['prepare', 'selectChunks', 'sentences']);
  loaded = { dir, A, J, F, S: S.mod, loadRows: S.loadRows, desktopContextRows: S.desktopContextRows, readDesktopMeta: S.readDesktopMeta, prepare: Jx.prepare, selectChunks: Jx.selectChunks, workarounds: { server: ['loadRows', 'desktopContextRows', 'readDesktopMeta'].filter((n) => !S[n]), judge: ['prepare', 'selectChunks'].filter((n) => !Jx[n]) } };
  return loaded;
}

/** Fallback for loadRows if server.js no longer defines it: same parsing (line numbers from 1). */
async function readRowsFallback(file) {
  const rows = [];
  const t = await fs.promises.readFile(file, 'utf8');
  let n = 0;
  for (const line of t.split('\n')) {
    n++;
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && typeof r === 'object') { r.__line = n; rows.push(r); } } catch { /* bad line */ }
  }
  return { rows };
}

/**
 * Reads a session the way server.js loadChat does, minus the HTTP payload: rows, Desktop metadata, build,
 * request-body sources (attachRaw), attribution with text, staticLinks.
 * o.mutate(turns): applied after build and before attribution (planted variants).
 */
async function readSession(entry, o) {
  const M = srcModules();
  const { rows } = M.loadRows ? await M.loadRows(entry.file) : await readRowsFallback(entry.file);
  if (entry.source === 'desktop' && entry.metaFile && M.desktopContextRows && M.readDesktopMeta) rows.unshift(...M.desktopContextRows(await M.readDesktopMeta(entry.metaFile)));
  const b = M.S.build(rows);
  if (o && o.mutate) o.mutate(b.turns);
  let extra = [];
  if (!(o && o.noRaw) && M.S.attachRaw) { try { extra = (await M.S.attachRaw(b, rows, entry, {})).extra || []; } catch { /* no request bodies */ } }
  const sources = M.A.attribute(b.turns, { keepText: true, extraSources: extra, compactions: b.info.compactions });
  try { M.F.staticLinks(b.turns, sources); } catch { /* exact links are optional here */ }
  return { turns: b.turns, sources, info: b.info, entry };
}

async function sessionIndex() { return srcModules().S.scanIndex(); }

/** Step with this uid in a session's turns: { turn, step }. */
function findStep(turns, uid) {
  for (const t of turns) for (const s of t.steps) if (s.uid === uid) return { turn: t, step: s };
  return null;
}

function moveLine(text, from, to) {
  const lines = text.split('\n');
  const [l] = lines.splice(from, 1);
  lines.splice(to, 0, l);
  return lines.join('\n');
}
/**
 * A planted case's transformation, to apply to freshly built turns (readSession o.mutate).
 * ok() tells afterwards whether the session still matched (same text at the same place).
 */
function mutator(c) {
  if (!c || !c.planted || !c.transform) return { ok: () => true, fn: null };
  let ok = false;
  const tr = c.transform;
  const fn = (turns) => {
    if (tr.type === 'number_swap') {
      const f = findStep(turns, c.stepUid);
      if (f && typeof f.step.text === 'string' && f.step.text.slice(tr.at, tr.at + tr.from.length) === tr.from) { f.step.text = f.step.text.slice(0, tr.at) + tr.to + f.step.text.slice(tr.at + tr.from.length); ok = true; }
    } else if (tr.type === 'move_line_to_middle') {
      const f = findStep(turns, tr.sourceUid);
      if (f && typeof f.step.result === 'string' && sha(f.step.result) === tr.origHash) { f.step.result = moveLine(f.step.result, tr.fromLine, tr.toLine); f.step.resultLen = f.step.result.length; ok = true; }
    }
  };
  return { ok: () => ok, fn };
}
/** Session of a case, planted transformation applied: { sess, stale }. */
async function loadCaseSession(c) {
  const mu = mutator(c);
  const sess = await readSession(c.session, { mutate: mu.fn });
  return { sess, stale: !mu.ok() };
}

// ---------- text features ----------
const STOP = new Set(('le la les un une des du de et ou mais donc en dans sur sous par pour avec sans ce cet cette ces se sa son ses leur leurs que qui est sont pas plus tres comme aussi tout tous ' +
  'il elle on nous vous ils elles au aux the an and but of to in on at by for with from as is are was were be been have has had do does not no it its this that these those ' +
  'can could should would will may if then than so there here what which who when where how all any each some more also just only very').split(' '));
const WORDS = /[\p{L}\p{N}_]+/gu;
const normWord = (w) => w.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function contentWords(text) {
  const out = new Set();
  for (const m of String(text).matchAll(WORDS)) { const w = normWord(m[0]); if (w.length >= 3 && !STOP.has(w)) out.add(w); }
  return out;
}
/** Identifier-like tokens: paths, file names, snake/camel case, words with digits, long numbers. */
function idents(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/[A-Za-z0-9_./:#@-]{3,}/g)) {
    const w = m[0].replace(/^[.:/#@-]+|[.:/#@-]+$/g, '');
    if (w.length < 3) continue;
    if ((/\d/.test(w) && /[A-Za-z]/.test(w)) || /[_/]/.test(w) || /[a-z][A-Z]/.test(w) || /\.[A-Za-z]{1,5}$/.test(w) || /^\d{3,}$/.test(w)) out.add(w.toLowerCase());
  }
  return out;
}
/** Numbers as written (2+ digits, or with a decimal part). */
function numbers(text) {
  const out = [];
  for (const m of String(text).matchAll(/(?<![\w.])\d+(?:[.,]\d+)?(?![\w])/g)) if (m[0].length >= 2 || /[.,]/.test(m[0])) out.push({ v: m[0], at: m.index });
  return out;
}
const FR = new Set('le la les des du une est sont dans pour avec que qui pas sur cette ces mais donc nous vous ils elle au aux et ou je tu fait être avoir déjà très'.split(' '));
const EN = new Set('the and is are of to in for with that this not on it be as by from was were have has which you will can should would'.split(' '));
/** 'fr', 'en' or null (undecided: too few function words, or code). */
function lang(text) {
  let fr = 0, en = 0;
  for (const m of String(text).toLowerCase().matchAll(/\p{L}+/gu)) { if (FR.has(m[0])) fr++; if (EN.has(m[0])) en++; }
  if (fr + en < 3) return null;
  if (fr >= 2 * en) return 'fr';
  if (en >= 2 * fr) return 'en';
  return null;
}
function grams(text) {
  const t = normWord(String(text)).replace(/[^\p{L}\p{N}]+/gu, ' ');
  const out = new Set();
  for (let i = 0; i + 4 <= t.length; i++) { const g = t.slice(i, i + 4); if (!/ {2}/.test(g)) out.add(g); }
  return out;
}

// ---------- statistics ----------
function kappa(pairs) {
  // pairs: [[a, b]]; Cohen's kappa over the categories present
  const n = pairs.length;
  if (!n) return null;
  const cats = [...new Set(pairs.flat())];
  let agree = 0;
  const pa = new Map(), pb = new Map();
  for (const [a, b] of pairs) { if (a === b) agree++; pa.set(a, (pa.get(a) || 0) + 1); pb.set(b, (pb.get(b) || 0) + 1); }
  const po = agree / n;
  let pe = 0;
  for (const c of cats) pe += ((pa.get(c) || 0) / n) * ((pb.get(c) || 0) / n);
  return pe === 1 ? (po === 1 ? 1 : 0) : (po - pe) / (1 - pe);
}

module.exports = { moveLine, mutator, loadCaseSession, HERE, evalDir, paths, ensureDir, parseArgs, readJsonl, writeJsonl, appendJsonl, latestLabels, rng, sha, srcDir, srcModules, readSession, sessionIndex, findStep, contentWords, idents, numbers, lang, grams, kappa, normWord };
