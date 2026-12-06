# Audit scripts (December 2026)

Scripts used to produce the figures in `AUDIT.md`. They are exploratory: written fast, mostly uncommented, with absolute paths to this checkout (`/Users/maxime/Dev/claude-trace/src/...`). Keep them as a baseline to re-measure after a fix, not as maintained tooling.

All of them are read-only and print counters, field names, types and lengths only, never session content. None calls a model.

## Shape scans (run from anywhere)

| Script | What it prints |
| --- | --- |
| `shape.js` | Row types, attachment types, system subtypes, block types, usage keys and top-level keys across transcripts of the last 45 days |
| `shape2.js` | Request and response shape in `~/.claude-trace/raw` (keys, thread types, betas, cache_control, roles, blocks), `api-request*` rows, sub-agent `meta.json` keys |
| `shape3.js` | Structure of `api-request` / `api-request-shape` / `api-request-blob` rows in one transcript, `requestRef` resolution, extra request/response fields |
| `measure.js` | Runs the real parser (`src/server.js`) on the 400 most recent sessions: turns, system rows shown as context, ignored row types, sub-agent linking, request matching per `query_source`. Its "abandoned rows/prompts" counters are wrong (they count parallel tool calls and pre-compaction turns); use `mechanics/s9.js` instead |

## `mechanics/` — parsing, requests, sizes (defects D1–D9, D26–D36)

Run `s1.js` first: it writes `files.json` (the 200 most recent transcripts) that several others read. `s11`–`s13` and `s20` read `compact_files.txt`, which is not kept in the repo: create it next to them with one line, the path of a transcript that contains a `compact_boundary`.

| Scripts | Topic |
| --- | --- |
| `s1`, `s2`, `s18` | System rows as context steps and sources; usage in transcript vs raw response; isMeta rows |
| `s9`, `s10` | Real forks vs parallel tool-call siblings |
| `s11`, `s12`, `s13`, `s20` | Compaction: boundary, preserved segment, spans pointing before the boundary, requests after it |
| `s3`, `s4`, `s5`, `s8`, `s21` | `api-request*` rows: coverage by version and querySource, `base`/`keep`/`tail` semantics, rebuild rate |
| `s14`, `s17`, `s19` | Bytes per token, deferred tools, billing header accumulated along a thread, side requests' share |
| `s15`, `s16` | `context_management` in requests and responses |
| `s6`, `s7` | Unlabelled exploration, kept as is |

## `model-analyses/` — judge and flow (defects D10–D25)

| Script | What it does |
| --- | --- |
| `harness.js`, `stub-claude.js` | Load `judge.js` / `flow.js` with `claude` replaced by a local stub and `HOME` redirected: no model call, nothing written to the real caches |
| `t-judge.js` | Synthetic cases: French answer from an English source gets no excerpt; a 2-token quote verifies; unknown excerpt id becomes "model"; 0.6 coverage skip; 60-sentence cap |
| `t-flow.js` | Synthetic cases: quote in the middle of a large result; obeyed instruction marked unused; sibling call accepted as source; quote matched on digest scaffolding; first-quote dedup |
| `t-cache.js` | Judge cache returns a span pointing at another source once the registry grows |
| `m-judge.js` | Distributions over `~/.claude-trace/judge`: origin, relation, quote length, share verified, excerpts per call |
| `m-flow3.js`, `m-flow-raw.js` | Distributions over `~/.claude-trace/flow`: verdicts before and after post-processing, link kinds, clipped bodies, where verified quotes land |

The three `t-*.js` files are the best candidates to turn into regression tests: each failing case should pass once the matching fix in `AUDIT.md` is done.
