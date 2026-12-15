import { expect, test } from "bun:test";
import { decide } from "./copilot-command-guard.ts";

const run = (command: string) => decide({ tool_input: { command } });

test("denies force push with a reason", () => {
  const d = run("git push --force origin main");
  expect(d.deny).toBe(true);
  expect(d.reason).toContain("force push");
});

test("denies --no-verify and foreign hooksPath", () => {
  expect(run("git commit --no-verify -m x").deny).toBe(true);
  expect(run("git config core.hooksPath /tmp/x").deny).toBe(true);
});

test("allows normal git, gh and bun commands", () => {
  for (const c of ["git push origin main", "git config core.hooksPath .githooks", "gh issue close 1", "bun test ./tools"]) {
    expect(run(c).deny).toBe(false);
  }
});
