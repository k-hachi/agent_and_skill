# agent_and_skill

Reusable pieces extracted from an AI-DLC based project (GitHub Copilot harness).

- `.github/agents/`: `task-planner`, `ticket-orchestrator`, `code-executor` (see `docs/agent-topology.md`).
- `.github/skills/grilling/`: interview skill.
- `tools/handoff/`: request/result schema and validator for agent handoffs (Bun).
- `tools/security/`: Copilot PreToolUse hooks (`approval-guard`, secret guard) and download inspection.
- `tools/token-usage/`: token usage measurement and HTML report.

Paths, user names and repository names in tests are placeholders. Some tools expect the original project layout (`tools/gh-project`, `tools/git`), which is not included.
