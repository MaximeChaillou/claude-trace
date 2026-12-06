# Evaluation set (AUDIT.md, change 14)

A hand-labelled, blind evaluation of the two model analyses: the judge (`src/judge.js`) and the link analysis (`src/flow.js`). The scripts draw cases from your sessions, give you a screen to label them, run the models on them, and compare. The scripts never create labels. Every label comes from you.

All data stays outside the repo, in `~/.claude-trace/eval/` (folder mode 700, files 600):

| File | Written by | Content |
|---|---|---|
| `cases.jsonl` | `extract.js` | cases, with session excerpts |
| `labels.jsonl` | `label.js` | your labels, appended, latest row per case wins |
| `runs/<judge\|flow>-<model>-r<k>.jsonl` | `run-models.js` | one model output per case and run |
| `runs/manifest.jsonl` | `run-models.js` | what was run, when |
| `runs/cache-home/` | `run-models.js` | judge and flow caches during evaluation runs; `~/.claude-trace/judge` and `/flow` are never touched |

The scripts print counters and figures only, never session content. Do not commit or share the files above.

## Commands, in order

```sh
node tools/eval/extract.js --seed 1             # about 1 min: 150 sentences, 100 steps
node tools/eval/label.js                        # http://127.0.0.1:4848/ ; Ctrl+C to stop, resume later
node tools/eval/metrics.js                      # works at any point; selection recall needs no model
node tools/eval/run-models.js --runs 3          # prints the number of `claude -p` calls, calls nothing
node tools/eval/run-models.js --runs 3 --yes-call-claude
node tools/eval/run-models.js --model sonnet --yes-call-claude   # second model, kept apart by name
node tools/eval/metrics.js --second-judge-model sonnet --second-flow-model sonnet
node tools/eval/selftest.js                     # synthetic sessions, temporary HOME, stubbed claude
```

`run-models.js` uses your subscription, so it refuses to run without `--yes-call-claude`. Each judged answer costs 1 or 2 calls (attribution, then the entailment pass when an excerpt is cited). Each entry costs 1 link call. Options: `--kind judge|flow`, `--judge-model haiku`, `--flow-model opus`, `--model <alias>` (both kinds), `--limit N`, `--parallel 4`.

If `extract.js` is rerun with the same seed on unchanged sessions, it writes the same cases (ids are content hashes). A different seed draws a new set. That set does not match labels made on the old one, except for cases that happen to be in both.

## Cases

**Sentence**: one sentence of a final answer, plus up to 13 candidate excerpts (windows of 1,000 characters of earlier sources, 200 characters of overlap). `extract.js` picks the excerpts with its own scoring (identifiers, content words, character 4-grams), independent of `selectChunks`. It adds the best window of each tool result from the same entry and two random distractors. After a compaction, it also adds the best pre-boundary windows, tagged "before compaction". Sentences the judge never sees (fully covered by an exact match) are left out.

**Step**: one tool call, plus:
- the earlier items of its entry (prompt, context, texts, calls with their full result, each capped at 60,000 characters);
- up to 10 items from previous entries, picked by the script's own scoring;
- the call's own result and the next 30 steps, to judge its verdict.

Steps with more than 60 earlier items are skipped. In entries that cross a compaction boundary, such steps are kept with the entry prompt and the 59 latest items.

**Strata**: tags from text heuristics, not labels. The page never shows them. Each case has one primary stratum, which sets the quotas:

| Kind | Stratum | Heuristic |
|---|---|---|
| sentence | `compaction` | the answer comes after a compaction boundary |
| sentence | `mid_result` | one of the 3 best windows is in the middle (20–80 %) of a tool result of 8,000+ characters and shares an identifier with the sentence |
| sentence | `translation` | the sentence and its best window are in different languages (fr/en by function words) |
| sentence | `possible_contradiction` | the sentence shares 3+ words with its best window, which has numbers, but none of the sentence's numbers appear in the candidates |
| sentence | `no_source` | no window shares an identifier, at most one word, and few 4-grams |
| step | `compaction` | the entry crosses a boundary |
| step | `mid_result` | an identifier of the arguments sits, in an earlier result, in the part flow.js cuts out (head 75 % / tail 25 % of 2,500 characters) |
| step | `sibling` | an earlier call is in the same model message |
| step | `context_dep` | the arguments share an identifier or 4+ words with a context item |
| step | `error` | the call failed |
| both | `random` | everything else |

**Planted**: synthetic variants, marked `planted: true` with their `transform`, and reported apart in the metrics:
- `number_swap` (about 13 % of sentences): a number in the sentence that also appears in a candidate is replaced by another number of the same shape, absent from every candidate, so the sentence contradicts its excerpt. If no such number exists, the case is not planted;
- `move_line_to_middle` (about 10 % of steps): the one line of an earlier long result (6,000+ characters, 30+ lines, in its first 30 %) that holds an identifier of the call's arguments is moved to the middle of the result. The identifier must match as a whole token, and it must not appear in the user entry, in any other earlier item of the entry, or in any previous-entry item. The call's dependency on that result is still a heuristic, not a label: the model may know the identifier from elsewhere.

A planted case never comes from an answer or entry that is also in the set, so you never see the original next to its variant. `run-models.js` and `metrics.js` apply the same transformation to the freshly read session. If the session no longer matches, the case is marked `stale` and skipped. When too few cases can be planted, real cases fill the gap.

## Labelling screen

The page is blind: it shows no model output, no attribution highlight, no stratum and no planted flag. Each case is reduced to a whitelist of fields before it is sent.

| Case | Field | Values | Keys |
|---|---|---|---|
| Sentence | origin | context / model / unknown | `c` `m` `u` |
| Sentence | support | excerpts, in order (the first is the best) | `1`–`9` `0` `-` `=` |
| Sentence | not shown | the source exists but is not among the excerpts | `n` |
| Sentence | relation | verbatim / paraphrase / translation / summary / inference | `q` `w` `e` `r` `t` |
| Sentence | entailment | of the best excerpt: supports / partially / contradicts / unrelated | `a` `s` `d` `f` |
| Step | depends on | earlier items | `1`–`9` `0` `-` `=` |
| Step | none | no dependency | `x` |
| Step | verdict | served / dead_end / no_later_use / redundant / action / not_assessable | `q` `w` `e` `r` `t` `y` |
| All | save and next | | `Enter` |
| All | skip | | `k` |
| All | prev / next | | `←` `→` |
| All | next unlabelled | | `]` |

The screen opens on the first case without a label. A label stores the stable references of what you chose: the source key and character range of each excerpt, or the item uid. The server listens on 127.0.0.1 only. It refuses any request whose Host header is not `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding), and refuses writes from another origin.

## Metrics

| Metric | Needs |
|---|---|
| Selection recall at budget: one of your support excerpts (any, or the best) overlaps an excerpt the current `prepare`/`selectChunks` would send | labels, sessions |
| Precision and recall per origin (context, model, unknown) | labels, run 1 |
| Cited excerpt is one of your supports; entailment accuracy (same best excerpt); "verified" is right | labels, run 1 |
| Abstention rate (unknown), model and human | run 1 / labels |
| Cohen's kappa, origin and verdict, human vs model | labels, run 1 |
| Links: dependency precision and recall (all links, verified links), verdict accuracy before and after post-processing | labels, run 1 |
| Links: verdicts filled from a computed signal (the model gave none), left out of verdict accuracy and scored apart; computed-signal agreement with the human verdict | labels, run 1 |
| Previous-entry dependencies offered by `priorItems` | labels, sessions |
| Consistency over runs (same origin and source; same verdict; dependency Jaccard) | 2+ runs |
| Disagreement with a second model, and how often the primary model is wrong when the two disagree or agree (a signal, not a truth) | second model run |
| Per stratum: origin accuracy, selection recall, dependency recall, verdict accuracy | labels |
| Planted: model says "verified" or "contradicts" on number swaps; model links the call to the result holding the planted line (heuristic dependency, not a label) | run 1 |

A metric without labels prints `n/a (0 labels)`. A metric that needs a model run that does not exist prints `n/a (no model run)`. `--no-sessions` skips the metrics that reread sessions.

## Limits

- The candidate excerpts come from a lexical and identifier-based pick. If the true source of a translated sentence shares no identifier with it and is not a tool result of the same entry, it may be missing: label it "not shown". The metrics report how often that happens.
- Selection recall is measured on the human supports, which are drawn from the candidates. It is therefore an upper bound on what the judge misses.
- Real data has a single compacted session (entries 16–18). The compaction strata are small and come from that one session.
- Strata are heuristics. Read them as "rich in", not "is".
- `extract.js`, `run-models.js` and `metrics.js` reach `server.js` (`loadRows`, `desktopContextRows`, `readDesktopMeta`) and `judge.js` (`prepare`, `selectChunks`) by compiling the real source again with extra exports, as `tests/harness.js` does. If those functions are renamed, the scripts fall back (plain line reading, `selectChunks`) or print which ones are missing.
