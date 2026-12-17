# AGENTS.md

Project rules for all agents and humans in this repo. `.github/copilot-instructions.md` points here.

## Project
- Reusable Copilot agents, GitHub ticket tools and agent handoff checks. See `README.md`.

## Language policy
- Human-facing docs (for example `docs/plan.md`) are Japanese.
- English: code, comments, commit messages, agent docs, ADRs, Issue bodies, handoff files.
- Issue titles are Japanese for the human board; Issue bodies are English.
- Agent-to-agent reports (handoffs, result files): English, minimal (verdict plus identifiers, no narration).
- Replies to the human: Japanese.

## Workflow
- 1 Bolt = 1 ticket = 1 branch `t/<n>-slug` (`<n>` = Issue number), worked in its own worktree.
- Never push to `main` directly. Once branch protection is on, changes land through PRs only.
- Order: ATDD first (acceptance scenario `@US-xxx`), then TDD (failing unit test, code, refactor).
- Harness scripts under `tools/` get tests first too.
- Small diffs: one concern per ticket. Tickets are sized XS/S (5-10 min) for Haiku.
- Before each commit: run the ticket's verify commands and `bun tools/security/scan-files.ts --staged`. Both must pass.
- Run the harness tests locally with `bun test` before opening a pull request.
- Commit message ends with `Refs #<n>` (the git hook adds it from the branch name).
- Stay inside the ticket's scope. If a file outside it is needed, stop and report it.
- AI-DLC is not used (plan section 2). Do not modify `.aidlc/` or `aidlc-*` files.

## Cost rules
- Route work to the cheapest capable agent: `code-executor` (Haiku) for any ticket whose request passes `validate.ts request <file> --ready` (no open decisions; see `docs/agent-routing.md`); Sonnet (general-purpose) for undecided design, spikes, and async/error-model work; Opus only for planning (ticket split, ADR approval).
- One ticket = one agent. Do not split a ticket across agents: each extra agent costs about 18.8k input tokens and a re-read. Handover happens only on `escalate`.
- Default to Haiku: the planner splits M work into XS/S tickets with an explicit spec (signatures, files, acceptance test) so `code-executor` can do it. Sonnet is for undecided design, spikes, and async/error-model work.
- `code-executor` commits only; push, PR, CI watch and merge are done by a Haiku delivery worker or the orchestrator. The orchestrator creates one worktree per parallel ticket via `start-ticket.ts`, never a shared checkout.
- Run independent tickets in parallel; aim for 3 or more at once where dependencies allow. Keep dependencies shallow.
- Keep context small: pass file paths and line ranges, never file contents.
- Orchestrators read status and verify exit codes only; they do not read or review code.
- Request and result files follow `tools/handoff` schemas (`handoff.ts`) and are checked by `validate.ts`.

## Security
- Do not publish private repository identifiers or project-specific configuration. Use generic test fixtures and supply real targets from the local shell.

## Absolute ban: account data and secrets
- Never put AWS account IDs, access key IDs, secret access keys, session tokens, or ARNs containing an account ID into the repo, Issues, PRs, comments, or the Project.
- Use placeholders: `<ACCOUNT_ID>`, `<ACCESS_KEY_ID>`, `<BUCKET>`, `<REGION>`.
- Do not read or print secret files (`.env*`, keys, credential files). Test fixtures use fake values only.

## Local secret files (temporary, git-ignored)
- A human may keep credentials, keys or account notes in files for temporary convenience, only under git-ignored paths: `.local/`, `secrets/`, `*.secret`, `*.secret.*`, `.env*`. Delete them when no longer needed.
- Agents never create, read, print, copy or reference the contents of these files. Pass secrets to programs via environment variables set by the human.
- Before creating such a file, confirm `git check-ignore <path>` lists it. Never `git add -f` it. The secret scan and CI still reject any secret that reaches a tracked file.
- Everything in the ban above still applies to the repo, Issues, PRs, comments and the Project.

## Verify
- Run the commands listed in the ticket's `verify`. Do not add or drop commands.
- Secret scan: `bun tools/security/scan-files.ts --staged` before every commit. For specific files: `bun tools/security/scan-files.ts <files>`.
- New file kinds: decide up front whether they are generated, per-machine, or secret; if so add them to `.gitignore` in the same ticket. Per-machine and generated files stay out of git (`.vscode/`, build outputs, local configs, keystores).
- `temp/` is git-ignored. Long logs go to `temp/<name>.log`. Handoff files live in the main checkout's `temp/handoff`.
