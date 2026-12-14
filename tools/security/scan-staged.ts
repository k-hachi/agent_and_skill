// git pre-commit: blocks staged secrets / sensitive files. Exit 1 = blocked.
import { spawnSync } from "node:child_process";
import { isSensitivePath, scanText } from "./secret-rules.ts";

function git(args: string[]): string {
  const r = spawnSync("git", args, { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function stagedFiles(): string[] {
  return git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]).split("\0").filter(Boolean);
}

function isBinary(content: string): boolean {
  return content.includes("\0");
}

export function main(): number {
  const problems: string[] = [];
  for (const file of stagedFiles()) {
    if (isSensitivePath(file)) {
      problems.push(`${file}: sensitive file must not be committed`);
      continue;
    }
    const content = git(["show", `:${file}`]);
    if (isBinary(content)) continue;
    for (const f of scanText(content)) problems.push(`${file}:${f.line}: ${f.description} (${f.excerpt})`);
  }

  const gitleaks = spawnSync("gitleaks", ["git", "--pre-commit", "--staged", "--redact", "--no-banner"], {
    encoding: "utf-8",
  });
  if (gitleaks.error === undefined && gitleaks.status === 1) {
    problems.push(`gitleaks: ${gitleaks.stdout}${gitleaks.stderr}`.trim());
  }

  if (problems.length > 0) {
    console.error("[secret-scan] commit blocked:\n" + problems.map((p) => `  - ${p}`).join("\n"));
    console.error("False positive? append 'secret-scan:allow' to the line, and explain it in the PR.");
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(main());
