# Agent routing and handoff templates

Agent-facing document, hence English. Goal: give as much coding as possible to the cheap executor (Haiku, `code-executor`) without paying for extra agents, re-reads or repeated test runs. Schemas live in `tools/handoff/handoff.ts`; the roles are in `docs/agent-topology.md`.

## 1. Principles

1. One ticket = one agent, start to finish. Never hand over mid-run except on `escalate` (section 5).
2. The model is chosen when the ticket is written (Opus planning), not at run time. A ticket is cheap-executable only if every decision is already in the request.
3. Every extra agent costs about 18.8k ambient input tokens (agent-topology 4.5 U7), no cache sharing with the parent (U5), a re-read of the code, and a request/result round trip. Do not split a ticket to save model price; the fixed cost can exceed the saving.
4. Cost of tool output: an output of T tokens that stays in context for k more turns costs about `T * (1.25 + 0.1 * k)`. Keep loop output small and the number of test runs low.

## 2. Routing: Haiku or Sonnet

Decide by open decisions, not by size.

A ticket goes to **Haiku** only if all hold (`validate.ts request <file> --ready` checks the `scope` (non-empty), `refs`, `spec.api` and `spec.tests` rows; the rest is the planner's job):

| Check | Where |
|---|---|
| `scope` non-empty (at most 3 files) | request |
| `refs` non-empty, points at code to imitate or the types to use | request |
| `spec.api` lists every public signature and its file | request |
| `spec.tests` names the tests to write or pass (a bare filter that may match 0 tests is not enough) | request |
| New crates are named with versions in `spec.deps`, or `[]` | request |
| No design choice is left (async/lifetime/error model, public API shape, security boundary) | planner |

Otherwise the ticket goes to **Sonnet** (`general-purpose`), or back to the planner to be rewritten so it passes the table. Always Sonnet:

- spikes, ADRs, dependency choice
- async, concurrency, lifetime and error-model design
- shape of `viewer-core/src/api.rs`
- security boundary design
- debugging with an unknown cause (real S3, Windows API, CI failure)
- refactoring across two or more modules

Tie-break: when unsure and the ticket passes the table, try Haiku first. The loss on failure is bounded by `limits` (2 retries or 10 minutes).

Merge adjacent XS tickets that touch the same files into one ticket; the fixed cost per ticket dominates tiny work.

Split tests and code across two agents (Sonnet writes red, Haiku makes green) only when the green work is long and mechanical, Haiku needs at most 2-3 files, and the tests fully specify it. This is the exception, not the default.

## 3. Templates

Style for all agent-to-agent text: English, imperative, no articles or greetings, no reasons, no file contents (paths and line ranges only). Fixed part first, ticket-specific part last, so sibling agents started together share the cache prefix.

### 3.1 Launch prompt: orchestrator -> `code-executor`

```text
RUN handoff
REQ <ABS_MAIN>/temp/handoff/<n>.request.json
```

### 3.2 Launch prompt: `escalate` -> `general-purpose`

```text
RUN handoff-continue
RULES .github/agents/code-executor.agent.md#Result
REQ <ABS_MAIN>/temp/handoff/<n>.request.json
PREV <ABS_MAIN>/temp/handoff/<n>.result.json
Keep branch. Read PREV.log tail only. Fix failing part. Overwrite result.
```

### 3.3 Request (`<n>.request.json`, one line of JSON)

```json
{"ticket":<n>,"goal":"<imperative change>. Done: <observable condition>.","verify":["<final cmd>"],"scope":["<rel path>"],"worktree":"<ABS_WT>","refs":[{"path":"<rel>","lines":"<a-b>"}],"spec":{"api":["<signature> @<rel file>"],"tests":["<mod::tests::name>"],"deps":[],"loop":"<narrow cmd>"},"limits":{"minutes":10,"retries":2}}
```

| Field | Rule |
|---|---|
| `goal` | One sentence, about 200 characters at most (not enforced): `<change>. Done: <condition>.` |
| `verify` | Final commands, run once at the end |
| `scope` | Repository-relative files or directories ending in `/`; the only paths that may change |
| `refs` | Paths and line ranges to read; nothing else is explored |
| `spec.api` | Public signatures, each with its file (`<signature> @<file>`) |
| `spec.tests` | Test names to write or pass |
| `spec.deps` | Crates to add with versions, or `[]` |
| `spec.loop` | Narrow command used while iterating (for example `cargo test -p viewer-core -q zip::eocd::tests::`) |
| `limits` | `minutes` at most 10, `retries` at most 2 |

`spec` is optional for Sonnet tickets (validated when present). `--ready` makes `refs`, `spec`, a non-empty `spec.api` and `spec.tests` mandatory.

### 3.4 Result (`<n>.result.json`, at most 4096 bytes)

```json
{"status":"done","commit":"<sha>","verify":[{"command":"<cmd>","exitCode":0}],"files":["<rel>"],"summary":"<what changed>; <decision|none>","log":"temp/<n>.log","questions":[]}
```

- `summary`: one line, `<what changed>; <decision made, or none>`.
- `questions`: one item per line, `NEED <file|decision>: <reason, at most 15 words>`.
- `escalate` also sets `attempts` and `elapsedMinutes`.

### 3.5 Reply in chat: executor -> orchestrator

```text
RESULT <ABS_MAIN>/temp/handoff/<n>.result.json <status>
```

## 4. Test-loop rules (every executor)

- Order: `cargo check` first, then `spec.loop` (a narrow, named test run with `-q`), then `verify` once at the end.
- Redirect output to `temp/<n>.log`; show only lines matching `FAILED|panicked|error\[` plus the last 30 lines.
- The same error twice in a row: stop fixing and return `escalate` (the validator needs `attempts >= limits.retries` or `elapsedMinutes > limits.minutes`).
- Never run the whole workspace test suite inside the loop; CI and the pre-commit verify cover it.
- Do not re-read a file already read unless it changed.

## 5. Escalation

`escalate` hands the branch to `general-purpose` with template 3.2. The continuing agent reads only the result, the log tail and the files in `files`, fixes the failing part, and overwrites the result. It does not restart the ticket.

## 6. Measure and adjust

Record per ticket: executor model, `area:*` label, `status`, `attempts`, tokens (from `session_usage`). Review per milestone: categories with a Haiku `done` rate of 80% or more move into the Haiku list; categories with frequent `escalate` get a better request, not a bigger model. The numeric thresholds above are estimates until measured.
