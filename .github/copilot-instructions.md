# Copilot instructions

Read `AGENTS.md` at the repo root first. It holds the full project rules.

Five rules that matter most:

1. One ticket = one branch `t/<n>-slug`. Never push to `main`. Commit messages end with `Refs #<n>`.
2. ATDD, then TDD: write the acceptance test and a failing unit test before the code. Run the ticket's verify commands before each commit.
3. The UI uses only `viewer-core/src/api.rs`. Keep Windows-only crates out of `viewer-core`, and keep public API types uniffi-representable.
4. S3 is HTTPS only, with no presigned or public URLs. AWS credentials live only in the Windows Credential Manager via `SecretStore`, and are never logged.
5. Never write AWS account IDs, keys, session tokens, or ARNs with account IDs into files, Issues, PRs, or comments; use placeholders such as `<ACCOUNT_ID>`. Run `bun tools/security/scan-files.ts --staged` before every commit.

Code, comments, and commits are English. Replies to the human are Japanese.
