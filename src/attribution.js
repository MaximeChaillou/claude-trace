'use strict';
/*
 * Attribution (phase 2) — where each piece of text produced by the model comes from.
 *
 * Two layers, both exact:
 *   1. the inventory of sources that entered the context before the text;
 *   2. textual matching between the text and those sources:
 *      - "phrase": identical run of words;
 *      - "ident":  identical identifier, path or URL;
 *      - "token":  distinctive word (number, proper noun, code) present in the source.
 *
 * What it doesn't tell: a paraphrase or a translation leaves no trace here,
 * and a match proves the text was in the context, not that the model took it from there.
 */
const crypto = require('crypto');

// French and English stop words
const STOP = new Set(('le la les un une des du de d l et ou mais donc or ni car a au aux en dans sur sous par pour avec sans ce cet cette ces se sa son ses ' +
  'leur leurs mon ma mes ton ta tes notre nos votre vos je tu il elle on nous vous ils elles me te lui y que qui quoi dont est sont ete etre avoir ai as avons ' +
  'avez ont suis es sommes etes c s n ne pas plus moins tres si comme qu j m t aussi alors tout tous toute toutes cela ca ceci meme fait faire peut peux etc ' +
  'entre vers chez apres avant pendant depuis quand comment pourquoi quel quelle quels quelles ' +
  'the an and but of to in on at by for with from as is are was were be been being have has had do does did not no it its this that these those i you he she ' +
  'we they them his her our your their my can could should would will may might must if then than so such there here what which who whom when where why how ' +
  'all any each some more most other into over under about up out also just only very').split(' '));

const TOKEN_RE = /[\p{L}\p{N}_]+/gu;
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
const clip = (s, n) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s; };
const norm = (w) => { let x = w.toLowerCase(); if (/[^\x00-\x7f]/.test(x)) x = x.normalize('NFD').replace(/[̀-ͯ]/g, ''); return x; };
const isContent = (n) => n.length >= 3 && !STOP.has(n);

function tokenize(text) {
  const n = [], s = [], e = [];
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(text))) { n.push(norm(m[0])); s.push(m.index); e.push(m.index + m[0].length); }
  return { n, s, e };
}

/** Prepares a text produced by the model: tokens, compounds (a.b/c-d), distinctive tokens. */
function makeTarget(text, mode) {
  const tok = tokenize(text);
  const len = tok.n.length;
  const cs = new Array(len), ce = new Array(len);
  for (let i = 0; i < len;) {
    let j = i;
    while (j + 1 < len && /^[-./:@\\~#=?&%+]+$/.test(text.slice(tok.e[j], tok.s[j + 1]))) j++;
    for (let k = i; k <= j; k++) { cs[k] = i; ce[k] = j; }
    i = j + 1;
  }
  const code = [];
  const re = /```[\s\S]*?```|`[^`\n]+`/g;
  let m;
  while ((m = re.exec(text))) code.push([m.index, m.index + m[0].length]);
  const inCode = (p) => code.some(([a, b]) => p >= a && p < b);
  // passages quoted by the model: code, quotation marks
  const quoted = code.slice();
  const qre = /«[^»\n]{2,300}»|“[^”\n]{2,300}”|"[^"\n]{2,300}"/g;
  while ((m = qre.exec(text))) quoted.push([m.index, m.index + m[0].length]);
  const strong = new Array(len), elig = new Array(len);
  for (let i = 0; i < len; i++) {
    const raw = text.slice(tok.s[i], tok.e[i]);
    const n = tok.n[i];
    let d = false;
    if (isContent(n) || /^\d{3,}$/.test(raw)) {
      const pureNum = /^\d+$/.test(raw);
      if (pureNum) d = raw.length >= 3;
      else if (/\d/.test(raw) || raw.includes('_') || /\p{Ll}\p{Lu}/u.test(raw) || /^[\p{Lu}\d]{4,}$/u.test(raw)) d = true;
      // in an answer, only an identifier-shaped word carries information: a common word,
      // even capitalized or in backticks, turns up anywhere
      else if (mode === 'answer') d = false;
      else if (inCode(tok.s[i])) d = true;
      else if (raw.length >= 4 && /^\p{Lu}\p{Ll}/u.test(raw)) {
        // proper noun: capitalized somewhere other than at the start of a sentence
        let p = tok.s[i] - 1;
        while (p >= 0 && /[ \t*_"'«(\[]/.test(text[p])) p--;
        d = p >= 0 && !/[.!?:;|\n#>\-]/.test(text[p]);
      }
    }
    strong[i] = d;
    // isolated word in an answer: a short number or a common word matches by chance
    elig[i] = mode === 'arg' ? ((isContent(n) && cs[i] === ce[i]) || d) : d && !/^\d{1,3}$/.test(raw);
  }
  return { mode, text, tok, cs, ce, strong, elig, quoted, runs: new Map(), hits: new Map() };
}

/**
 * Is an answer passage found word for word worth a link?
 * Yes if it carries data (identifier, number, code name), if it is long (5 distinct content words),
 * or if the model quotes it in quotation marks or backticks. A short run of common words
 * ("the request bodies", "there is no error") turns up everywhere and tells nothing.
 */
function phraseValue(T, a, b) {
  const { n, s, e } = T.tok;
  const words = new Set();
  let data = false;
  for (let i = a; i <= b; i++) {
    if (T.strong[i]) data = true;
    if (isContent(n[i])) words.add(n[i]);
  }
  const cw = words.size;
  const quoted = T.quoted.some(([qa, qb]) => s[a] >= qa && e[b] <= qb);
  return { ok: data ? cw >= 1 : cw >= 5 || (quoted && cw >= 2), cw, data };
}

function toolSub(s) {
  const i = s.input;
  if (!i || typeof i !== 'object') return '';
  for (const k of ['query', 'file_path', 'path', 'url', 'command', 'pattern', 'skill', 'description', 'q', 'name', 'id', 'prompt']) {
    if (typeof i[k] === 'string' && i[k]) return clip(i[k], 90);
  }
  return clip(JSON.stringify(i), 90);
}

function stringLeaves(node, path, out) {
  if (out.length >= 12) return;
  if (typeof node === 'string') { if (node.length >= 2 && node.length <= 4000) out.push({ path, text: node }); return; }
  if (Array.isArray(node)) { node.forEach((x, i) => stringLeaves(x, path + '[' + i + ']', out)); return; }
  if (node && typeof node === 'object') for (const k of Object.keys(node)) stringLeaves(node[k], path ? path + '.' + k : k, out);
}

/**
 * Compaction model (contract 2, see server.js build). compactions: info.compactions, in file order.
 * Compaction i starts epoch i + 1. epochOf(line): epoch of a row at that line. liveTo(x): last epoch in
 * which x (a step or prompt with epoch and uuid) is still in the context: its own epoch, extended through
 * every boundary whose preserved messages include its row.
 */
function compactionModel(compactions) {
  const list = Array.isArray(compactions) ? compactions : [];
  const keep = new Map(); // uuid -> last epoch it is preserved into
  list.forEach((c, i) => { for (const u of c.preserved || []) keep.set(u, Math.max(keep.get(u) || 0, i + 1)); });
  const epochOf = (line) => { let e = 0; for (const c of list) if (line != null && c.line < line) e++; return e; };
  const liveTo = (x) => { const e = x.epoch != null ? x.epoch : epochOf(x.line); return x.uuid && keep.has(x.uuid) ? Math.max(e, keep.get(x.uuid)) : e; };
  return { epochOf, liveTo };
}

/**
 * Can source S have reached the context of target T (a step, a sentence's step, a later item)?
 * S came first, and is still in the context at T's epoch: same epoch, preserved across the boundaries
 * in between, or permanent session metadata. Objects without epoch information count as epoch 0.
 */
function eligible(S, T) {
  const so = S.order != null ? S.order : S.line, to = T.order != null ? T.order : T.line;
  if (!(so < to)) return false;
  if (S.permanent) return true;
  const te = T.epoch || 0;
  const live = S.liveTo != null ? S.liveTo : S.epoch || 0;
  return te <= live;
}

/** Stable identity of a source (contract 3): survives prepended rows, re-reads and re-imports. */
function sourceKey(S) {
  return String(S.uid != null ? S.uid : S.sid) + '#' + S.part + (S.part === 'rawtool' && S.tool ? ':' + S.tool : '');
}

/** Order of preference when a passage appears in several sources. */
function compareSources(a, b, T) {
  // after a compaction the summary is what the model has in front of it: it comes first
  const tier = (S) => (S.compactSummary ? -1 : S.static ? 2 : S.turn === T.turn ? 0 : 1);
  const ta = tier(a), tb = tier(b);
  if (ta !== tb) return ta - tb;
  const ha = a.cat === 'history' ? 1 : 0, hb = b.cat === 'history' ? 1 : 0;
  if (ha !== hb) return ha - hb;                                // the origin before its repetition in an answer
  if (ta === 0) return a.order - b.order;                       // same turn: the first to arrive
  if (ta === 1) return b.turn - a.turn || a.order - b.order;    // previous turns: the most recent
  const pr = (S) => ({ memory: 0, skill: 1 }[S.cat] ?? 2);      // permanent context: memory first
  return pr(a) - pr(b) || a.order - b.order;
}

function resolve(T, sources) {
  const { n: tn, s: ts, e: te } = T.tok;
  const len = tn.length;
  const cands = new Map(); // "pos:L:kind" -> { pos, L, kind, srcs }
  // srcs: (source, start, length) triplets of a found run; off/runL locate the kept passage within that run
  const add = (pos, L, kind, srcs, off, runL) => {
    const key = pos + ':' + L + ':' + kind;
    let c = cands.get(key);
    if (!c) cands.set(key, (c = { pos, L, kind, srcs: [] }));
    for (let i = 0; i < srcs.length; i += 3) c.srcs.push({ idx: srcs[i], so: srcs[i + 1], sl: srcs[i + 2], off, runL });
  };
  for (const [key, srcs] of T.runs) {
    const pos = Math.floor(key / 4096), L = key % 4096;
    let content = 0;
    for (let i = pos; i < pos + L; i++) if (isContent(tn[i])) content++;
    const chars = te[pos + L - 1] - ts[pos];
    const phrase = T.mode === 'arg' ? L >= 2 && content >= 1 : L >= 4 && content >= 2 && chars >= 20 && phraseValue(T, pos, pos + L - 1).ok;
    const oneCompound = T.cs[pos] === pos && T.ce[pos] === pos + L - 1 && /[./:@\\_~#=?&%+\d]/.test(T.text.slice(ts[pos], te[pos + L - 1]));
    if (phrase) { add(pos, L, oneCompound ? 'ident' : 'phrase', srcs, 0, L); continue; }
    for (let i = pos; i < pos + L;) {            // otherwise: fully covered identifiers
      const a = T.cs[i], b = T.ce[i];
      if (a >= pos && b < pos + L && b > a) {
        let c = 0;
        for (let k = a; k <= b; k++) if (isContent(tn[k]) || /\d/.test(tn[k])) c++;
        if (c >= 1 && te[b] - ts[a] >= 6 && /[./:@\\_~#=?&%+\d]/.test(T.text.slice(ts[a], te[b]))) add(a, b - a + 1, 'ident', srcs, a - pos, L);
      }
      i = b + 1;
    }
  }
  const covered = new Uint8Array(len);
  const spans = [];
  const emit = (pos, L, kind, srcs, shift) => {
    let conf;
    const seen = new Map();
    for (const e of srcs) if (!seen.has(e.idx)) seen.set(e.idx, e);
    const ranked = [...seen.keys()].sort((a, b) => compareSources(sources[a], sources[b], T));
    const src = ranked[0];
    // the kept passage may be only part of the found run: realign its position in the source
    const hit = seen.get(src);
    let so = hit.so, sl = hit.sl;
    const off = hit.off + shift;
    if (off > 0 || hit.runL !== L) {
      const k = tokenize(sources[src].text.slice(hit.so, hit.so + hit.sl));
      if (k.n.length === hit.runL) { so = hit.so + k.s[off]; sl = k.e[off + L - 1] - k.s[off]; }
    }
    const unique = ranked.length === 1;
    if (kind === 'identLong') { kind = 'ident'; conf = 'high'; }
    else if (kind === 'phrase' && T.mode === 'answer') { const v = phraseValue(T, pos, pos + L - 1); conf = v.cw >= 6 || (v.data && v.cw >= 3) ? 'high' : 'medium'; }
    else if (kind === 'phrase') conf = L >= 8 ? 'high' : 'medium';
    else if (kind === 'ident') conf = unique ? 'high' : 'medium';
    else conf = T.strong[pos] && unique ? 'medium' : 'low';
    for (let i = pos; i < pos + L; i++) covered[i] = 1;
    spans.push({ s: ts[pos], e: te[pos + L - 1], src, so, sl, conf, kind, n: L, also: ranked.slice(1, 6), more: Math.max(0, ranked.length - 6) });
  };
  const list = [...cands.values()].sort((a, b) => b.L - a.L || (a.kind === 'phrase' ? -1 : 1));
  for (const c of list) {
    let a = c.pos, b = c.pos + c.L - 1;
    while (a <= b && covered[a]) a++;
    while (b >= a && covered[b]) b--;
    if (a > b) continue;
    let clean = true;
    for (let i = a; i <= b; i++) if (covered[i]) { clean = false; break; }
    if (!clean) continue;
    const L = b - a + 1;
    if (L !== c.L && (c.kind === 'ident' || L < (T.mode === 'arg' ? 2 : 3))) continue;
    if (L !== c.L && T.mode === 'answer' && !phraseValue(T, a, b).ok) continue;   // the remaining part must still be worth a link
    if (c.kind === 'ident' && c.L >= 8) c.kind = 'identLong';
    emit(a, L, c.kind, c.srcs, a - c.pos);
  }
  for (const [pos, srcs] of T.hits) {
    if (covered[pos]) continue;
    // isolated word in an answer: link only if it comes from a single source
    if (T.mode === 'answer' && new Set(srcs.filter((_, i) => i % 3 === 0)).size > 1) continue;
    const list = [];
    for (let i = 0; i < srcs.length; i += 3) list.push({ idx: srcs[i], so: srcs[i + 1], sl: srcs[i + 2], off: 0, runL: 1 });
    emit(pos, 1, 'token', list, 0);
  }
  spans.sort((a, b) => a.s - b.s);
  let total = 0;
  for (let i = 0; i < len; i++) total += te[i] - ts[i];
  const byCat = {}, bySrc = {};
  let low = 0;
  for (const sp of spans) {
    let chars = 0;                                   // word characters, as for the total
    for (let i = 0; i < len; i++) if (ts[i] >= sp.s && te[i] <= sp.e) chars += te[i] - ts[i];
    if (sp.conf === 'low') { low += chars; continue; }
    const S = sources[sp.src];
    const key = S.cat === 'mcp' ? 'mcp:' + S.server : S.cat;
    byCat[key] = (byCat[key] || 0) + chars;
    bySrc[sp.src] = (bySrc[sp.src] || 0) + chars;
  }
  return { spans, stats: { total, low, byCat, bySrc } };
}

/**
 * Enriches a chat's turns: step.attr (model texts) and step.argAttr (tool arguments).
 * Returns the source registry.
 */
function attribute(turns, opts) {
  const cm = compactionModel(opts && opts.compactions);
  const sources = [];
  const targets = [];
  const seen = new Set();
  const addSource = (o) => {
    if (typeof o.text !== 'string' || o.text.length < 2 || o.order == null) return;
    // an identical copy of a long text is kept only once per entry: reread in a later entry,
    // it remains a source of that entry (the priority rule prefers the current entry)
    if (o.text.length > 200) { const h = o.cat + ':' + (o.static ? '' : o.turn) + ':' + (o.epoch || 0) + ':' + hash(o.text); if (seen.has(h)) return; seen.add(h); }
    if (o.epoch == null) o.epoch = cm.epochOf(o.order);
    if (o.liveTo == null) o.liveTo = o.epoch;
    o.idx = sources.length;
    sources.push(o);
  };
  // where a step-derived source lives in time (contract 2) and how it is identified (contract 3)
  const life = (x) => ({ uid: x.uid != null ? x.uid : undefined, epoch: x.epoch != null ? x.epoch : undefined, liveTo: x.liveTo != null ? x.liveTo : undefined, permanent: x.permanent || undefined });
  let sid = 0;
  for (const t of turns) {
    const ti = t.index;
    if (t.prompt) {
      const p = t.prompt;
      p.sid = 'p' + ti;
      if (p.uid == null) p.uid = 'p' + ti;
      addSource({ cat: p.human === false ? 'agent' : 'user', label: (p.human === false ? 'Message received, entry ' : 'User entry ') + ti, sub: clip(p.text, 90), turn: ti, sid: p.sid, part: 'prompt', line: p.line, order: p.line, text: p.text, ...life(p) });
      (p.injected || []).forEach((x, i) => addSource({ cat: 'context', label: 'Injected with entry ' + ti, sub: clip(x, 90), turn: ti, sid: p.sid, part: 'inj' + i, line: p.line, order: p.line, text: x, static: true, ...life(p) }));
    }
    for (const s of t.steps) {
      s.sid = ++sid;
      if (s.uid == null) s.uid = 'seq' + s.sid; // synthetic steps only: real ones get theirs in build()
      if (s.kind === 'context') {
        addSource({ cat: s.cat, label: s.label, sub: clip(s.text || '', 90), turn: ti, sid: s.sid, part: 'text', line: s.line, order: s.line, text: s.text, static: s.cat !== 'user' && s.cat !== 'agent' && s.attachmentType !== 'queued_command' && !s.compactSummary, compactSummary: s.compactSummary || undefined, attachmentType: s.attachmentType || null, guide: s.attachmentType === 'mcp_instructions_delta' || s.attachmentType === 'skill_listing', ...life(s) });
      } else if (s.kind === 'tool') {
        const leaves = [];
        stringLeaves(s.input, '', leaves);
        for (const leaf of leaves) {
          const T = makeTarget(leaf.text, 'arg');
          if (T.tok.n.length) targets.push(Object.assign(T, { order: s.line, epoch: s.epoch || 0, turn: ti, step: s, path: leaf.path }));
        }
        if (typeof s.result === 'string') {
          addSource({ cat: s.cat, server: s.server, label: s.cat === 'mcp' ? 'MCP ' + s.server + ' · ' + s.tool : s.cat === 'user' ? 'User answer · ' + s.name : s.name, sub: toolSub(s), turn: ti, sid: s.sid, part: 'result', line: s.resultLine || s.line, order: s.resultLine || s.line, text: s.result, ...life(s) });
        }
      } else if (s.kind === 'text' && typeof s.text === 'string') {
        const T = makeTarget(s.text, 'answer');
        if (T.tok.n.length) targets.push(Object.assign(T, { order: s.line, epoch: s.epoch || 0, turn: ti, step: s }));
        // an API error or <synthetic> text is not an answer (build() never marks it final; synthetic steps may)
        if (s.final && !s.apiError && s.model !== '<synthetic>') addSource({ cat: 'history', label: 'Answer to entry ' + ti, sub: clip(s.text, 90), turn: ti, sid: s.sid, part: 'final', line: s.line, order: s.line, text: s.text, ...life(s) });
      }
    }
  }

  // sources outside the transcript (request bodies): exact system prompt, tool descriptions
  for (const o of (opts && opts.extraSources) || []) addSource({ ...o });

  // index of tokens and token pairs to look for in the sources
  const uni = new Map(), bi = new Map();
  const push = (map, key, tid, pos) => { const l = map.get(key); if (l) l.push(tid, pos); else map.set(key, [tid, pos]); };
  targets.forEach((T, tid) => {
    const n = T.tok.n;
    for (let i = 0; i < n.length; i++) {
      if (T.elig[i]) push(uni, n[i], tid, i);
      if (i + 1 < n.length && (isContent(n[i]) || isContent(n[i + 1]))) push(bi, n[i] + ' ' + n[i + 1], tid, i);
    }
  });
  // an answer that repeats an earlier answer is only repeating itself: the information comes from elsewhere
  const usable = (S, T) => eligible(S, T) && !(S.cat === 'history' && (S.turn === T.turn || T.mode === 'answer'));

  for (const S of sources) {
    const k = tokenize(S.text);
    const n = k.n, len = n.length;
    const first = new Map();
    for (let j = 0; j < len; j++) if (!first.has(n[j])) first.set(n[j], j);
    for (const [w, j] of first) {
      const l = uni.get(w);
      if (!l) continue;
      for (let x = 0; x < l.length; x += 2) {
        const T = targets[l[x]], pos = l[x + 1];
        if (!usable(S, T)) continue;
        if (!T.strong[pos]) {
          // a common word from a tool description is a hint only for the call's arguments
          if (S.cat === 'tooldef' && T.mode !== 'arg') continue;
          if (S.static && S.cat === 'context' && !S.guide) continue;   // a common word from the system prompt is not a hint
          if (T.mode === 'arg' && !(S.cat === 'user' || S.cat === 'tooldef' || S.cat === 'memory' || S.cat === 'skill' || S.guide || (S.turn === T.turn && !S.static))) continue;
        }
        let h = T.hits.get(pos);
        if (!h) { h = []; T.hits.set(pos, h); }
        if (h.length < 60) h.push(S.idx, k.s[j], k.e[j] - k.s[j]);
      }
    }
    let budget = 2000000;
    for (let j = 0; j + 1 < len && budget > 0; j++) {
      const l = bi.get(n[j] + ' ' + n[j + 1]);
      if (!l) continue;
      for (let x = 0; x < l.length; x += 2) {
        const T = targets[l[x]];
        if (!usable(S, T)) continue;
        const tn = T.tok.n;
        let pos = l[x + 1], js = j, coveredEarlier = false;
        // run already found from an earlier pair?
        while (js > 0 && pos > 0 && n[js - 1] === tn[pos - 1]) {
          if (isContent(tn[pos - 1]) || isContent(tn[pos])) { coveredEarlier = true; break; }
          js--; pos--;
        }
        if (coveredEarlier) continue;
        let L = j - js + 2;
        while (pos + L < tn.length && js + L < len && L < 4095 && n[js + L] === tn[pos + L]) L++;
        budget -= L;
        const key = pos * 4096 + L;
        let r = T.runs.get(key);
        if (!r) { r = []; T.runs.set(key, r); }
        if (r.length < 60 && r[r.length - 3] !== S.idx) r.push(S.idx, k.s[js], k.e[js + L - 1] - k.s[js]);
      }
    }
  }

  for (const T of targets) {
    const res = resolve(T, sources);
    if (T.mode === 'answer') T.step.attr = res;
    else if (res.spans.length) (T.step.argAttr = T.step.argAttr || []).push({ path: T.path, text: T.text, spans: res.spans, stats: res.stats });
  }
  return sources.map((S) => ({ idx: S.idx, key: sourceKey(S), uid: S.uid != null ? S.uid : String(S.sid), attachmentType: S.attachmentType || null, cat: S.cat, server: S.server || null, label: S.label, sub: S.sub || '', turn: S.turn, sid: S.sid, part: S.part, line: S.line || null, order: S.order, epoch: S.epoch, liveTo: S.liveTo, permanent: S.permanent || undefined, compactSummary: S.compactSummary || undefined, static: S.static || undefined, req: S.req || undefined, via: S.via || undefined, tool: S.tool || undefined, len: S.text.length, text: opts && opts.keepText ? S.text : undefined }));
}

module.exports = { attribute, tokenize, compactionModel, eligible, sourceKey };
