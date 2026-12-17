# agent_and_skill

Reusable pieces extracted from an AI-DLC based project (GitHub Copilot harness).

- `.github/agents/`: `task-planner`, `ticket-orchestrator`, `orchestrator`, `code-executor` (see `docs/agent-routing.md`).
- `tools/gh-project/`: register ticket batches, summarize project work, start ticket worktrees, and update issues.
- `.githooks/` and `tools/git-hooks/`: install repository hooks with `bun tools/git-hooks/install.ts`.
- `tools/handoff/`: request/result schema and validator for agent handoffs (Bun).
- `.github/hooks/` and `tools/security/`: Copilot hooks and download inspection.
- `tools/token-usage/`: token usage measurement and HTML report.

## GitHub ticket operations

Install Bun, Git and GitHub CLI. Authenticate `gh` with access to the target repository and project.
Set these environment variables in the shell that runs the tools:

| Variable | Value |
| --- | --- |
| `GH_TICKET_REPO` | Target repository as `OWNER/REPO` |
| `GH_PROJECT_NUMBER` | Target project number |
| `GH_PROJECT_OWNER` | Project owner, if different from the repository owner |

Run the tools from the target checkout when working with Git worktrees.

| Command | Purpose |
| --- | --- |
| `bun tools/gh-project/apply.ts <batch.json> --dry-run` | Preview registration without calling GitHub. Remove `--dry-run` to apply. |
| `bun tools/gh-project/summary.ts [--epic <issue>]` | List ready, in-progress and blocked issues. |
| `bun tools/gh-project/start-ticket.ts <issue> [--base main]` | Create a branch, worktree and handoff request skeleton. |
| `bun tools/gh-project/ticket.ts status <issue> "In Progress"` | Set a project item's status. Other supported values are `Todo` and `Done`. |
| `bun tools/gh-project/ticket.ts comment <issue> <file>` | Post the file as an issue comment. |
| `bun tools/gh-project/ticket.ts close <issue>` | Set the status to `Done` and close the issue after merge. |

The batch format is documented at the top of `tools/gh-project/apply.ts`. Keep batches and their generated `.map.json` files in the ignored `.ticket-batches/` directory, and use a separate batch for each target.
For issue inspection and PR creation, use GitHub CLI rather than a project-specific wrapper.
