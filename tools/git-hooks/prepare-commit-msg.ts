// Appends "Refs #<n>" to a commit message when committing on a ticket branch t/<n>-*.
// Usage (from the git hook): bun tools/git-hooks/prepare-commit-msg.ts <message-file>
import { readFileSync, writeFileSync } from "node:fs";

const TICKET_BRANCH = /^t\/(\d+)-/;

export function addRef(message: string, branch: string): string {
  const match = TICKET_BRANCH.exec(branch);
  if (!match) return message;
  const ref = `Refs #${match[1]}`;

  const lines = message.split("\n");
  const content = lines.find((line) => line.trim() !== "" && !line.startsWith("#"));
  if (content === undefined) return message; // empty or comment-only
  if (content.startsWith("Merge ")) return message;
  if (lines.some((line) => line.trim() === ref)) return message; // idempotent

  // Git comment block (lines starting with '#') at the end of the message stays at the end.
  let start = lines.length;
  while (start > 0 && (lines[start - 1].startsWith("#") || lines[start - 1].trim() === "")) start--;
  const body = lines.slice(0, start).join("\n").trimEnd();
  const comments = lines.slice(start).filter((line) => line.startsWith("#"));

  const out = `${body}\n\n${ref}\n`;
  return comments.length > 0 ? `${out}\n${comments.join("\n")}\n` : out;
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: prepare-commit-msg.ts <commit-message-file>");
    process.exit(1);
  }
  const head = Bun.spawnSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  if (head.exitCode !== 0) process.exit(0); // never block a commit on lookup failure
  const branch = head.stdout.toString().trim();
  const message = readFileSync(file, "utf8");
  const next = addRef(message, branch);
  if (next !== message) writeFileSync(file, next);
}
