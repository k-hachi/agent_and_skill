// Worktree ownership: a worktree <main>.wt\<n> belongs to the subagent that a handoff request under <main>\temp\handoff assigns it to.
// Pure helpers plus the file reads that feed them; approval-guard.ts decides.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

export type SessionKind = "main" | "subagent" | "unknown";

// Lower-cased absolute path without trailing separators: the comparison key used across the guard.
export const keyOf = (p: string): string => win32.resolve(p).toLowerCase().replace(/[\\/]+$/, "");

// The worktree directory (normalised key) that an absolute path lies in, or undefined outside <main>.wt\<n>.
export function worktreeOf(abs: string, main: string): string | undefined {
  const wtRoot = `${keyOf(main)}.wt`;
  const p = keyOf(abs);
  if (!p.startsWith(`${wtRoot}\\`)) return undefined;
  const name = p.slice(wtRoot.length + 1).split("\\")[0];
  return name ? `${wtRoot}\\${name}` : undefined;
}

// Worktrees named by handoff request texts. Only exact worktree directories under <main>.wt count.
export function assignedFrom(requestTexts: string[], main: string): string[] {
  const out: string[] = [];
  for (const text of requestTexts) {
    let wt: unknown;
    try {
      wt = (JSON.parse(text) as { worktree?: unknown }).worktree;
    } catch {
      continue;
    }
    if (typeof wt !== "string") continue;
    const k = worktreeOf(wt, main);
    if (k && k === keyOf(wt)) out.push(k);
  }
  return out;
}

// Reads <main>\temp\handoff\*.request.json and returns the worktrees they assign.
export function readAssignments(main: string): string[] {
  const dir = join(main, "temp", "handoff");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".request.json"));
  } catch {
    return [];
  }
  const texts: string[] = [];
  for (const n of names) {
    try {
      texts.push(readFileSync(join(dir, n), "utf8"));
    } catch {
      // unreadable request: assigns nothing
    }
  }
  return assignedFrom(texts, main);
}

const SESSION_ID = /^[\w-]+$/;

// A main session has a state directory under session-state; a subagent session does not.
export function sessionKind(sessionId: string | undefined, stateDirExists: (id: string) => boolean): SessionKind {
  if (!sessionId || !SESSION_ID.test(sessionId)) return "unknown";
  return stateDirExists(sessionId) ? "main" : "subagent";
}

export const copilotStateRoot = (): string =>
  join(process.env.COPILOT_HOME ?? join(homedir(), ".copilot"), "session-state");

export const stateDirExistsIn = (root: string) => (id: string) => existsSync(join(root, id));
