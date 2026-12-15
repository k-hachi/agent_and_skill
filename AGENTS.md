# AGENTS.md

Project rules for all agents and humans in this repo. `.github/copilot-instructions.md` points here.

## Project
- example-project: a read-only viewer for ZIP archives (local first, then S3). 7z later.
- `crates/viewer-core`: archive parsing, `RangeSource`, decoding, cache, S3 (core).
- `crates/windows-app`: eframe / egui UI on Windows. Android (M8) reuses the core later.
- S3 access uses HTTP Range reads: fetch only the bytes needed (ZIP tail, entry ranges).
- Plan and milestones: `docs/plan.md` (Japanese). Agent topology: `docs/agent-topology.md`.

## Language policy
- Human-facing docs (for example `docs/plan.md`) are Japanese.
- English: code, comments, commit messages, agent docs, ADRs, Issue bodies, handoff files.
- Issue titles are Japanese for the human board (plan section 11); Issue bodies are English.
- Agent-to-agent reports (handoffs, result files): English, minimal (verdict plus identifiers, no narration).
- Replies to the human: Japanese.

## Workflow
- 1 Bolt = 1 ticket = 1 branch `t/<n>-slug` (`<n>` = Issue number), worked in its own worktree.
- Never push to `main` directly. Once branch protection is on, changes land through PRs only.
- Order: ATDD first (acceptance scenario `@US-xxx`), then TDD (failing unit test, code, refactor).
- Harness scripts under `tools/` get tests first too.
- Small diffs: one concern per ticket. Tickets are sized XS/S (5-10 min) for Haiku.
- Before each commit: run the ticket's verify commands and `bun tools/security/scan-files.ts --staged`. Both must pass.
- CI is kept light (Ubuntu Rust job, Android check, Bun tests; docs-only PRs skip CI; new pushes cancel older runs). The Windows runner is used only for the .exe build (W-02, on main/tags). Run everything locally first, ideally in WSL2 to match CI (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`), and push once; local CPU is cheap, Actions minutes are not.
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

## Architecture invariants (plan section 5)
- The UI uses only `viewer-core/src/api.rs`. Nothing else in core is reachable from the UI.
- Platform capabilities go through traits in `platform.rs`, for example `SecretStore` and `ImageDecoder`.
- No Windows-only crates in `viewer-core`. CI checks `cargo check -p viewer-core` for `aarch64-linux-android` (R-02).
- Public API types must be uniffi-representable: `Arc` handles, records, flat enum errors, `Vec<u8>`. No generics, lifetimes, or egui types in public signatures.
- Core owns the tokio runtime. The API is async with callback listeners (for example `PageListener`).
- Archive code depends only on `RangeSource`. Caches and decryption are decorators on it.

## Security (plan sections 6.1 and 6.1.1)
- S3 traffic is HTTPS only; certificate verification cannot be disabled. Custom endpoints (including http) only in a test-only feature.
- Never create presigned or public URLs.
- AWS credentials (profile, SSO, access key) are never logged, printed in errors, or written to config or other files.
- Access keys are stored only in the Windows Credential Manager (DPAPI) through `SecretStore`. Profile and SSO credentials are read by the SDK and never copied.
- In memory: `secrecy` for secret values (redacted `Debug`), `zeroize` after use.
- SDK trace logging is off by default. If enabled, mask `Authorization` and `X-Amz-Security-Token`.
- Viewing IAM: `s3:ListBucket`, `s3:GetObject`, and `kms:Decrypt` on the bucket key only. No write or delete.
- Buckets: public access blocked, ACLs disabled, TLS-only bucket policy, SSE-KMS.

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
