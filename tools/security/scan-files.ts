// Scans files for secrets using the shared rules. Prints file:line:rule only, never the matched value.
// Usage: bun tools/security/scan-files.ts --staged | --tracked | <path>...
// Exit code 1 when anything is found.
import { readFileSync } from "node:fs";
import { isSensitivePath, scanText } from "./secret-rules.ts";

function git(args: string[]): string[] {
  const r = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout.toString().split("\0").filter(Boolean);
}

function listFiles(args: string[]): string[] {
  if (args[0] === "--staged") return git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]);
  if (args[0] === "--tracked") return git(["ls-files", "-z"]);
  return args;
}

export function scanFiles(files: string[]): string[] {
  const problems: string[] = [];
  for (const file of files) {
    if (isSensitivePath(file)) problems.push(`${file}: sensitive file path`);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const f of scanText(text)) problems.push(`${file}:${f.line}: ${f.ruleId}`);
  }
  return problems;
}

if (import.meta.main) {
  const problems = scanFiles(listFiles(process.argv.slice(2)));
  if (problems.length > 0) {
    console.error(`secret scan failed (${problems.length}):\n${problems.join("\n")}`);
    process.exit(1);
  }
}
