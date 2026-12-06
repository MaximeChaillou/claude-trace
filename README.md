# claude-trace

Local viewer for Claude Code sessions: what Claude received, what it called, and where each passage of its answers comes from.

## Run

```
node claude-trace.js
```

Reads `~/.claude/projects` read-only and opens `http://127.0.0.1:4747`. Nothing to install, nothing leaves the machine (three.js, for the graph, is bundled in `claude-trace.js` and served locally).

Options: `--dir <projects dir>` (repeatable; `~/.claude-trace/imports` is always read as well), `--port 4747`, `--no-open`, `--judge-model haiku`, `--flow-model opus`, `--parallel 4` (model calls run at once during an analysis), `--raw-dir <dir>` and `--raw-compact-dir <dir>` (request bodies, see below), `--compact-raw [--yes]`.

## What the page shows

- **One session at a time**: the page opens the latest session; the "Switch session" button, at the top, opens a popup with sessions grouped by source and project. The ☰ menu gives the dashboard, export and comparison.
- **Orange banner**: the displayed session has no request bodies (Claude Code started without `OTEL_LOG_RAW_API_BODIES`, or a Desktop/claude.ai session). When the transcript records the requests (Claude Code 2.1.300 and later), the banner says that only request sizes, the context sent and side requests are missing.
- **Analyses**: verbatim matching, judge and links only cover the displayed session, never the others.
- **User entries**: each chat is split into turns, one per typed message.
- **Steps** of each turn, colored by origin: system context, memory, skill, file, command, web, MCP connector, subagent. They are grouped into numbered loops; one loop = one model request (one API call), in time order:
  - **↻ Arrived during loop N**: what came back while the previous loop ran (tool results, context items such as MCP tools that finished connecting). It opens the next loop because it is sent with that loop's request. On the last loop of a turn, it stays at the end as "↻ Returned".
  - **Request sent**: the request of this loop (with request bodies, see below).
  - **Response**: what the model produced for that request (thinking, text, tool calls, subagents, final answer), with output tokens and stop reason.
  - **Context read by the model (from the transcript)**: without a request body, for Claude Code 2.1.300 and later: the exact system prompt and tools the transcript records for that request, rebuilt, not what the request sent. "message chain incomplete" when part of it is missing.
  - **Loop header**: context and output tokens, duration; also, when recorded: thinking tokens when the thinking text is not logged, a stop reason other than `tool_use` / `end_turn`, effort when it changes, the requested model when it differs, the cache miss reason; cache writes by lifetime (5 min, 1 h) on hover over the context.
  - **Side requests**: internal calls made by Claude Code while the loop ran (prompt suggestions, summaries, subagent summaries). Placed at their time inside the response, greyed out with a dashed border so they stand apart from the work that answers the question.
- **Journal steps** (grey): rows Claude Code writes for itself (turn duration, API error, away summary, compaction boundary, request interrupted by user…). They never reach the model: no source, no verdict, not counted as context.
- **"preview only"**: a tool result Claude Code saved to disk; the model saw a preview, the full size is on hover.
- **Images and documents**: counted apart in request sizes, never converted to tokens from their base64 payload.
- **Highlighted answer**: each information-bearing passage found verbatim in the context takes the color of its source. A click opens the source at the exact spot.
- **Highlighted arguments**: same principle for requests sent to tools (where the words of a Cortex query come from, for example).

## Sources read

- **Claude Code**: `~/.claude/projects`. Sessions from the desktop app's Code tab are there too.
- **Claude Desktop**: the sessions the app keeps on the machine (Cowork, and conversations held locally), in `~/Library/Application Support/Claude/local-agent-mode-sessions` on macOS (`%APPDATA%\Claude\…` on Windows, `~/.config/Claude/…` on Linux, and the `Claude-3p` variants). A Cowork session has a transcript in Claude Code format there; a conversation without a transcript is read from its `audit.jsonl` log (messages, tool calls, results, and the list of tools available at startup). claude-trace adds what the session record (`local_<id>.json`) contains on top: the title, the full system prompt, the enabled connector tools, remote MCP servers and settings (model, effort, memory). They appear as context items at the top of the session, serve as highlighting sources and are compared by the comparison view. Sessions are grouped by chosen folder, otherwise by app project. This layout is not documented by Anthropic for the consumer app and may change.
- **Imported**: `~/.claude-trace/imports`.

- **Chats (claude.ai and the app's Chat tab)**: these conversations are kept on Anthropic's servers, not on the machine. To see them, request your data export (claude.ai or the app: Settings → Privacy → Export data), then import the `.zip` received by email with "Import". They are stored in `~/.claude-trace/claude-ai`, by project. Re-importing a more recent export updates the conversations. The export contains messages, tool calls (connectors, web) with their results and the text of attachments, but not the system prompt, memory, or connector descriptions: highlighting and comparison work with what remains. Its format is not documented by Anthropic.

Options: `--desktop-dir <dir>` to point to another location, `--no-desktop` to not read the app.

## Export, import, compare

- **Export** (☰ menu, for the displayed session): "Full session (.json)" contains the raw transcript and those of subagents, re-importable into claude-trace. It contains everything the session saw (entries, files read, tool results, account email address): review it before sharing. "Readable summary (.md)" gives entries, steps, answers and the share of each origin.
- **Import** ("Switch session" popup): loads a claude-trace export (`.json`) or the claude.ai data export (`.zip`). The session is copied to `~/.claude-trace/imports` and appears in a project marked "imported".
- **Compare…** (☰ menu): then pick another conversation in the popup, or two entries of the same one. The page pairs the closest entries (editable) and shows:
  - the entries, word by word;
  - the settings (model, effort, permission mode, version) and the context in effect: identical, different or one-sided items, skills and tools added or removed, with line-by-line detail;
  - aligned tool calls, with the first divergence and the argument diff (the Cortex query, for example);
  - the answers, word by word.

The context is rebuilt from transcripts: tool descriptions are not in it. With request bodies (phase 4), the sent request is compared first.

## Analyze a session

A single button, under a session's header, runs everything left to analyze: the links between steps of each entry, each subagent, then the paraphrases of each answer. Its label follows the state: "Analyze session", "Continue analysis" when part is already done (interrupted analysis, entry that grew, new entry), "Rerun analysis" when everything is done (redoes all calls, after confirmation). Next to it, the number of remaining tasks and an estimated duration.

Tasks run in parallel (4 model calls at once, `--parallel` to change it), longest first. During analysis, a progress bar shows the running tasks, and "Task details" lists each one with its state. After an error, no new task starts; the running ones finish. Results are saved as they come: a stopped analysis (error, page closed) resumes where it left off with "Continue analysis".

## Analyze paraphrases (judge)

Exact matching sees neither paraphrases nor translations. Run by the session analysis button, the judge sends, for each answer, the sentences not found verbatim and the closest context excerpts to a small model. For each sentence, it says which excerpt it comes from, with a supporting quote, or that no source was found among the excerpts shown, or that its origin is unknown.

- **Account**: the call goes through `claude -p`, so through the Claude account logged into Claude Code. No API key. Usage counts against your subscription's usage limits.
- **Model**: Haiku by default (`--judge-model` to change it). About 20 to 40 seconds per answer.
- **Isolation**: `--safe-mode` (no `CLAUDE.md`, skills, plugins, hooks, MCP servers or output styles), no tools, no slash commands, no session saving (the call does not appear in the chat list).
- **Instructions**: a sentence without information (transition, announcement, politeness, offer) is classified as model formatting. A statement of result ("tests passed", "no errors") is attached to the tool result that shows it. When a sentence repeats a previous answer, the original source is preferred over that answer.
- **Verification**: each returned quote is searched in the cited excerpt. If not found, confidence drops to "low". A second pass checks whether the cited excerpt supports the sentence; "Quote present in the cited excerpt" is shown only when the quote is found and the excerpt supports the sentence. A sentence with no source among the excerpts shown to the judge is labelled with the number of excerpts shown and of candidates; a sentence the judge cannot place is shown apart as unknown.
- **Cache**: results are kept in `~/.claude-trace/judge` and reloaded on open. "Rerun analysis" redoes all calls.

The judge gives an opinion, not proof: its passages are hatched and its tooltip says so.

## Analyze a session's links

Run by the session analysis button, this analysis links each step to the steps it depends on and spots what was of no use. One model request per entry and one per subagent.

- **Without a model, on open**: duplicate call (same call, same result), file re-read with no change in between, tool loaded by ToolSearch then never called, failed call retried right after, words shared between two steps.
- **With the model** (Opus by default, `--flow-model` to change it; about 1 min per medium-size entry, via `claude -p` and your subscription, like the judge): for each step, the earlier steps it depends on (arguments, decision, reused content, verification), with a quote copied from the cited step. For each tool result, a verdict: used, dead end (empty result or error that guided what followed), no later use observed, redundant, action (call made for its effect). Context items are not assessable.
- **Across entries**: an entry's analysis receives excerpts from previous entries (entries and final answers, then the tool results closest to the analyzed entry, within a 40,000-character budget) and can cite them ("other entry" badge). A result judged "no later use" in its entry but cited, with a verified quote, by a later entry becomes "used".
- **Subagents**: each subagent transcript is analyzed separately, its instructions standing in for the entry. Its steps have their chips and links; a link to one of them opens the subagent call.
- **Verification**: each quote is searched in the cited step; if not found, the link is struck through. "No later use" contradicted by a verified link becomes "used"; "used" with no link at all becomes "unclear"; so does "redundant" with no original step found. Words shared with what follows do not contradict "no later use" but add a "?".
- **Computed signals**: without a model, a failed or empty call is a dead end candidate, an identical earlier call makes it redundant, an editing tool is an action. A model verdict that disagrees is shown with the computed signal next to it; a verdict missing from the model's answer is taken from the signal and marked "computed".
- **Display**: "no later use", "redundant", "duplicate", "never called" chips in the step's row, reason on hover; analysis state in the entry header (links not analyzed, steps added since analysis); "Links" section at the top of a step's detail (verdict, "Relies on", "Used by", each step clickable). Words shared without a confirmed link are not listed: the highlights already show them.
- **Cache**: the model's raw response is kept in `~/.claude-trace/flow`, per entry and per subagent; verification is redone on each read. An entry that has grown since (resumed session) keeps its analysis for the steps seen and is flagged as needing completion. The cache carries a version number: a change to the analysis prompt resets it.
- **Limits**: of previous entries, the model only sees excerpts chosen by word proximity (an old result not selected is only linked through highlighted shared words); a subagent does not see the session that launched it, only its instructions; a very long result is only shown as an excerpt (start and end). Two Opus runs on the same entry gave the same verdict for 58 steps out of 60: agreement between two runs; accuracy not measured.

## Session graph

The button to the left of "Switch session" opens a 3D view of the whole session on the right third of the screen (at the bottom of the screen on mobile). The cross closes it; the choice is remembered.

- **Elements**: each entry and each numbered loop (one model response, with its thinking, text and all its tool calls) is a sphere: one per loop, even with several calls. Entries have their own color (orange), as do loops containing the final answer (coral); the others take the color of their first tool call, otherwise the model's (legend at the bottom left of the graph); size follows the number of calls and content length. Context is not shown; a subagent is represented by the loop that calls it.
- **Layout**: each chat forms a constellation, its entry at the center (with its number) and its loops around it; constellations follow one another on a descending spiral (first entry at the top), well separated. Linked loops move closer.
- **Links**: loops are linked in order and, once the session is analyzed, each step to those it depends on ("relies on"), including in another chat, mapped to their loops; a cited context item is attached to the entry or loop that received it. All links, and the graph as a whole, look the same whether the session is analyzed or not: a thin, transparent curve, in the color of the cited element, with constant on-screen thickness.
- **Click** on a sphere: opens the step in the page and highlights its neighbors. Opening a step in the page selects its loop in the graph; switching entry moves the camera there and highlights the entry; category filters apply to it. Opening a subagent step selects the call that launched it.
- **Navigation**: drag to rotate, wheel or pinch to zoom, right-click or Shift + drag to pan, double-click to approach a sphere, "Fit view" button to see the whole session again.

## Reading the highlighting

| Style | Meaning |
| --- | --- |
| Solid background | Long identical word sequence, or identifier present in a single source |
| Light background | Short sequence, or identifier present in several sources |
| Dotted underline | Weak hint (tool arguments only): isolated word, present in several places |
| Hatched, dashed underline | Paraphrase linked to a source by the judge |
| Gray dashes | No source among the excerpts shown to the judge, or origin unknown |
| None | Unattributed |

In an answer, only what carries information is linked:

- an identifier, a path, a URL, a number or a code name (`stepBody`, `MAMA_DEPLOY_KEY`, a commit hash);
- a sequence of at least 5 different content words, or a passage the model quotes in quotation marks or backticks;
- an isolated word only if it looks like an identifier and appears in only one source.

Not linked: short phrases made of common words ("there is no JavaScript error", "the request bodies"), commonplace isolated words ("Chrome", "Steps") and repeats of the model's previous answers, which only restate what it already said.

Two limits to keep in mind:

- A paraphrase or a translation leaves no trace. An answer in French drawn from an English source will mostly be "unattributed".
- A match proves the text was in the context, not that the model took it from there.

When a passage appears in several sources, the source chosen is the first to arrive in the current turn, then the most recent previous turn, then the permanent context. The others are listed in the tooltip.

## Units

Every size related to the model's context is shown in tokens, with a single rule:

| Display | Meaning |
| --- | --- |
| `context 118.1k tokens` | Counted by the API: usage recorded in the transcript or the response (input, cache read, cache write, output). |
| `used 468.3k tokens` | Actual consumption: sum of all model requests of the entry (input, cache read, cache write, output), subagents included. The model reads its whole context on each request (mostly from cache), hence a total much larger than the context size. Detail on hover; session total at the top of the page. |
| `≈ 105 tokens` | Estimated from a length: 4 characters per token for text (step, tool result, answer, system prompt), 3 bytes per token for part of a request's JSON (request bodies). |

An estimate is an order of magnitude, not a count: the real number of tokens depends on the language, the code and the tokenizer. The exact size (characters or bytes) stays available on hover over each estimated figure.

Only exception: disk space (request body compaction) is shown in KB and MB, with the words "on disk".

## Request bodies (phase 4)

Since Claude Code 2.1.300, the transcript records each model request of the main thread and of subagents (`api-request`, `api-request-shape`, `api-request-blob` rows): claude-trace reads the exact system prompt and tool definitions from it, with no setup. Request bodies are still needed for request sizes, the context sent block by block, side requests (title, compaction, summaries) and sessions recorded by older versions or by Claude Desktop. Claude Code writes each request sent to the model, in full, if started with:

```
OTEL_LOG_RAW_API_BODIES=file:$HOME/.claude-trace/raw claude
```

For each model call, the folder receives `<uuid>.request.json` (the request), `<request_id>.response.json` (the response) and a line in `index.jsonl`. claude-trace reads `~/.claude-trace/raw` by default; `--raw-dir <dir>` (repeatable) adds others.

- **Matching.** Each request is matched to its session (`session_id`), then to its loop by `message_uuid` (the `uuid` of the transcript's `assistant` line), failing that by `message_id`. A subagent's requests are matched to its transcript. The others (title, compaction, internal calls) are shown as side requests in the main-thread loop running at their timestamp.
- **In the page.** Each matched loop has a collapsible "Request sent" block, loaded when opened. Its summary gives the thread status (see "Request threads"), the context read by the model and, on the right, the size actually sent. Opened: size per part (tools, system prompt, system messages, history, tool results, other; "system messages" are `system` role messages added mid-conversation, apart from the request's system prompt) in estimated tokens and as a share of the total, exact bytes on hover; the context split by cache status (cache read, cache write, input); "Context sent", block by block, in the same rows as the loops (a call and its result take the tool's category color: a command result stays in the Command color); settings (`max_tokens`, `thinking`, `context_management`, `betas`, `thread`…). Tools and messages are folded into group rows. The response is not repeated there: it is the loop's "Response" row. A side request has no such row, so its block shows its response. The chat payload only carries a summary per request. `metadata` (account and device identifiers) is never shown.
- **Cache.** The server caches the processed prefix of a request (5 min or 1 h). A request reads from cache what an earlier request already processed and writes what is new. Example: when MCP servers finish connecting after the first request, their tool list and instructions arrive as system messages with the next request, which then shows a large "cache write" once; the following loops read it back.
- **Highlighting and judge.** The exact system prompt and each tool's description, along with that of each of its parameters, become sources: "Exact system prompt (request)" and "Tool description · <name>", in the "Tool definition" category. They are read for the first request of each entry and of each compaction epoch inside it, plus the request of the final answer. Example: finding out whether the words of a Cortex query come from the `query` parameter's description. When a request is both recorded in the transcript and logged as a body, the transcript record is used: the body log replaces nested schemas of MCP tools added mid-conversation with a placeholder.
- **Comparison.** When both entries have a matched request, the comparison starts with the sent request: tools present on each side, differing descriptions (line by line), exact system prompt, settings.
- **Request threads.** Recent versions of Claude Code send a follow-up request (`thread.type: "continue"`) that only contains the new messages; the system prompt and tools remain those from the start of the thread, and tools added along the way arrive in "system" role messages. In the page, a request's summary says whether it starts a thread, continues one ("continues loop N") or sends the whole conversation, and its size is what it actually sent. Opened, it shows "Sent in this request" (new messages only), then "Context read by the model" (whole thread, rebuilt by walking back up to its start), then "Context sent": exactly what the request carries, block by block (tool results, tools added, system messages, text). A request that starts a thread or sends the whole conversation lists everything: its tools, system prompt and messages. A continuation's sent part can include tools and system messages added mid-thread (e.g. MCP servers that finished connecting). If that start is missing, the page says so. Highlighting that points to the system prompt or a tool description sent at the start of a thread opens the continuation's block without showing the passage, since that text is not part of what the continuation sent.

### Compact

A session can weigh from 1 to over 200 MB of request bodies. Compaction:

- stores each identical `system` and `tools` block only once, by hash, in `~/.claude-trace/raw-compact/blobs/`;
- keeps a record for each request (`raw-compact/requests/<request_id>.json`): the `index.jsonl` fields, the hashes, the per-part sizes, the settings, the last message sent (all messages for a follow-up request, which only sends the difference), the "system" role messages and the full response. `metadata` is not kept;
- re-reads each record and its blocks from disk, checks that they give back the original system prompt, tools, settings, last message and response, and only then deletes the request's two files. `index.jsonl` is not modified (Claude Code may be writing to it).

```
node claude-trace.js --compact-raw            # shows the space freed and asks for confirmation
node claude-trace.js --compact-raw --yes      # no question
```

`--raw-compact-dir <dir>` (or `CLAUDE_TRACE_RAW_COMPACT_DIR`) changes the folder of the compacted version. The page reads original files and the compacted version alike.

Limits:

- After compaction, each request's history can no longer be viewed: only its sizes remain. With request threads, the gain is small, since each request already carries only its difference.
- The format of these files is undocumented and changes with Claude Code: an unknown field is counted in "other", never an error. Per-part sizes are measured on the JSON sent, then shown in estimated tokens (about 3 bytes per token, see "Units").
- The model's thinking is masked in these files, as in the transcript.
- The judge is run without `OTEL_LOG_RAW_API_BODIES`: its calls are not recorded.
- Cost measured on the largest session (25 MB of transcript, 46 requests): opens in 0.18 s without request bodies, 0.27 s with chained requests (9 MB), 1.4 s with full history in each request (209 MB); 0.03 s afterwards (cache). A 4.5 MB "Request sent" block opens in 0.03 s.

## Dashboard

"Dashboard" in the ☰ menu. It aggregates all sessions (Claude Code, Desktop, imported), with three filters: period (a session counts in the period of its last activity), source and project. Each underlined figure opens the list of sessions concerned; each session opens at the entry and step in question.

| Metric | What it measures | Limit |
| --- | --- | --- |
| Context cost | Context tokens per request in the main thread (mean, median, max, distribution), share read from cache. With request bodies: average breakdown tools / system prompt / system messages / history / tool results, and the 10 tools with the heaviest definitions. | Computed from the usage recorded in the transcript (input + cache read + cache write, once per `message.id`). Subagent requests are counted separately (count, mean, median, max, share read from cache): each starts from a fresh context, mixing them would skew the main thread figures. Without request bodies, the view says so and shows no breakdown. "All requests" totals add subagents and side requests (from request bodies, by source); sessions without request bodies are counted and listed apart, their side requests are not in the totals. |
| Context loaded vs. context used | For each skill, MCP server, memory file and tool: sessions where it is loaded, sessions where it is used, sorted by gap. | "Used" means called (a memory file: read), not "influenced the model". Without request bodies, built-in tools only appear if called. Memory files are grouped by file name. |
| Rule compliance | For each rule in `rules.json`: checked calls, compliance rate, weekly trend, failing sessions. | A rule only sees the arguments sent. Subagent calls count, attached to the subagent call. |
| Waste | Same file re-read with no change in between; failed call followed by a retry of the same tool within the next 3 calls of the entry. Count, tokens, sessions. | Main thread only. Tokens estimated at 4 characters per token. A change made by a shell command is not seen. A re-read after a compaction is not waste: the count of those excluded is shown. |

**Computation and cache.** Computation happens server-side (`src/stats.js`), re-reading sessions without any analysis (turns, steps, subagents): verbatim matching, judge and links only cover the displayed session. The first time, each session is re-read: about 30 seconds for 1,500 sessions. A compact record per session is then kept in `~/.claude-trace/stats-cache.json`; it is recomputed when the transcript changes (modification date or size), or when a new rule targets a tool the session calls. The file carries a version number: a cache from another version is ignored and rebuilt. Request bodies are read on each display, only for the sessions that have them. The "Recompute" button re-reads what has changed.

**Rules.** `~/.claude-trace/rules.json`, created with three examples drawn from the Cortex guidelines if missing, editable in the page ("Edit rules") or by hand. Regular expressions are checked by the server before saving.

```json
{
  "version": 1,
  "rules": [
    {
      "id": "cortex-first-search",
      "name": "First Cortex search without content",
      "tool": "cortex(__|:)search$",
      "when": "first",
      "if": [],
      "expect": [{ "arg": "include_content", "op": "equals", "value": false }],
      "note": "What the rule checks, and its limit."
    }
  ]
}
```

- `tool`: regular expression on the tool name (`mcp__claude_ai_cortex__search`, `mcp__plugin_cortex_cortex__search`, `cortex:search` in chat).
- `when`: `first` (first call of this tool in the entry, or in each subagent) or `all` (all calls).
- `if` (optional): conditions for the rule to apply to a call. `expect`: expectations. Each item: `{ "arg": "query", "op": "equals" | "regex" | "max_words", "value": … }`, with `"flags": "i"` for a regular expression and `"not": true` to invert. `arg` accepts a path (`a.b`). A missing argument satisfies no expectation.

The three examples: first `search` of an entry with `include_content: false`; a query that names an entity is no longer than 4 words (the entity is detected through markers: `#channel`, quoted text, camelCase or snake_case identifier, file name; an entity in plain words is not detected, and only the length is checked); a system map search has `sources: ["System map"]` (detected from words in the query: who owns, which team, point of contact, building block, component, what breaks, consumers).

## Code

| File | Role |
| --- | --- |
| `src/server.js` | Reading transcripts, splitting into turns and steps, local server |
| `src/attribution.js` | Source registry and exact matching |
| `src/judge.js` | Judge: excerpt selection, `claude -p` call, quote verification, cache |
| `src/flow.js` | Links between steps: exact signals, model analysis of an entry, verification, cache |
| `src/raw.js` | Request bodies: reading `index.jsonl`, matching, per-part sizes, request threads, on-demand content, compaction |
| `src/stats.js` | Dashboard: per-session record, cache, `rules.json` rules, aggregation |
| `src/index.html` | The page |
| `src/vendor/three.module.js`, `three.core.js` | three.js 0.187.0 (MIT license), as published, for the 3D graph |
| `build.js` | Bundles everything into `claude-trace.js` |
| `dev.js` | Development mode: proxy with automatic reload (not bundled) |
| `tools/verify.js` | Checks attribution consistency on real sessions |

After a change in `src/`: `node build.js`. To develop without bundling: `node src/server.js`.

## Development

```
npm run dev        # or: node dev.js [--port 4747] [--no-open] [claude-trace.js options]
```

Runs `src/server.js` without bundling, behind a small proxy (`dev.js`) that reloads the page by itself: changing `src/index.html` reloads the page; changing a `src/*.js` restarts the server, then reloads the page as soon as it responds. The route (`#…`) and scroll position are kept. If the server no longer starts (syntax error), the page responds 503 until the next change.

The reload script is injected by `dev.js` when serving the page: neither `src/index.html` nor `src/server.js` contains development code, and neither does `claude-trace.js`. No dependencies: `package.json` is only used for `npm run dev` and `npm run build`.

`node tools/verify.js` goes through all sessions and checks that each highlighted passage really exists, at the stated location, in a source that arrived before it. It only displays counters and the shape of the data (field names, types, file names), never session content. Its "Request bodies" section gives the number of requests, the share matched to a step, to a subagent or unmatched, the size of the folders and the shape of a request (field names and sizes, never the values or `metadata`).

## Status

- Phase 1, viewer: done.
- Phase 2, exact attribution: done.
- Phase 3, paraphrase attribution by a judge model: done, on demand.
- Links between steps and unused items: done, on demand, per session.
- Phase 4, context outside the transcript (request bodies): done, if Claude Code is started with `OTEL_LOG_RAW_API_BODIES`.

The transcript format is internal to Claude Code and may change from one version to the next. The parser does not guess what it does not recognize: it counts it per Claude Code version and shows it under the session header ("Unknown format") and in the session list.
