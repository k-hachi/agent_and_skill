// Start a ticket: bun tools/gh-project/start-ticket.ts <issue#> [--base main]
// Creates branch t/<n>-<slug> and a sibling worktree, then writes a request skeleton to the handoff dir.
// A body without its Goal: or Verify: line exits 1 before anything is created.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { handoffDir, validateRequest } from "../handoff/handoff.ts";
import { ghRunner, projectTarget, type Runner } from "./gh.ts";

export type GitRunner = (args: string[]) => string;

export const gitRunner: GitRunner = (args) => {
  const r = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.slice(0, 3).join(" ")} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
};

export type Deps = { repo: string; gh: Runner; git: GitRunner };

export type Started = { branch: string; worktree: string; requestFile: string };

const BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SCOPE_ERROR = "scope: must be a non-empty array of relative paths"; // filled in by the orchestrator later

// ASCII lowercase, runs of other characters become "-"; a title with no ASCII letters or digits gives "ticket".
export function slugify(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug === "" ? "ticket" : slug;
}

// Only a backticked value is split: "`a`, `b`" gives two commands; a bare value is one command.
export function parseVerify(value: string): string[] {
  if (!value.startsWith("`")) return [value];
  return value
    .split(", ")
    .map((c) => c.trim().replace(/^`+|`+$/g, ""))
    .filter((c) => c !== "");
}

// The first "Goal:" / "Verify:" line of the body; an empty value counts as missing.
function field(body: string, name: string): string | undefined {
  const m = new RegExp(`^[ \\t]*${name}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(body);
  return m && m[1] !== "" ? m[1] : undefined;
}

export function parseCli(argv: string[]): { issue: number; base: string } {
  const { values, positionals } = parseArgs({ args: argv, options: { base: { type: "string", default: "main" } }, allowPositionals: true });
  if (positionals.length !== 1) throw new Error("usage: start-ticket.ts <issue#> [--base main]");
  return { issue: parseIssue(positionals[0]), base: values.base ?? "main" };
}

function parseIssue(v: string | number): number {
  const n = typeof v === "number" ? v : /^[1-9]\d*$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`issue must be a positive integer: ${v}`);
  return n;
}

// The main checkout is the first entry of `git worktree list`; handoff files live there, not in a worktree.
function mainCheckout(git: GitRunner): string {
  const line = git(["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .find((l) => l.startsWith("worktree "));
  if (!line) throw new Error("cannot find the main checkout (git worktree list)");
  return line.slice("worktree ".length);
}

export function startTicket(issueNo: number, base: string, deps: Deps): Started {
  const n = parseIssue(issueNo);
  if (!BASE_RE.test(base) || base.includes("..")) throw new Error(`base must be a branch name: ${base}`);

  const data = JSON.parse(deps.gh(["issue", "view", String(n), "--repo", deps.repo, "--json", "title,body"])) as { title?: unknown; body?: unknown };
  const title = typeof data.title === "string" ? data.title : "";
  const body = typeof data.body === "string" ? data.body.replace(/\r\n?/g, "\n") : "";
  const goal = field(body, "Goal");
  const verifyLine = field(body, "Verify");
  const verify = verifyLine === undefined ? [] : parseVerify(verifyLine);
  const missing = [goal === undefined ? "goal" : "", verify.length === 0 ? "verify" : ""].filter((m) => m !== "");
  if (missing.length > 0) throw new Error(`issue #${n} body is missing: ${missing.join(", ")}`);

  const main = mainCheckout(deps.git);
  const dir = handoffDir(main);
  const requestFile = path.join(dir, `${n}.request.json`);
  if (existsSync(requestFile)) throw new Error(`${requestFile} already exists`);

  const branch = `t/${n}-${slugify(title)}`;
  const worktree = path.resolve(main, "..", `${path.basename(main)}-wt`, String(n));
  const skeleton = {
    ticket: n,
    goal: goal as string,
    verify,
    scope: [] as string[],
    worktree,
    refs: [] as unknown[],
    limits: { minutes: 10, retries: 2 },
  };
  // Everything except the empty scope must already pass the request validator, so the orchestrator only adds scope.
  const errors = validateRequest(skeleton).filter((e) => e !== SCOPE_ERROR);
  if (errors.length > 0) throw new Error(`request skeleton is invalid: ${errors.join("; ")}`);

  deps.git(["worktree", "add", "-b", branch, worktree, base]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(requestFile, `${JSON.stringify(skeleton, null, 2)}\n`, { flag: "wx" });
  return { branch, worktree, requestFile };
}

if (import.meta.main) {
  try {
    const { issue, base } = parseCli(process.argv.slice(2));
    const started = startTicket(issue, base, { repo: projectTarget().repo, gh: ghRunner, git: gitRunner });
    console.log(`started #${issue}: branch ${started.branch}, worktree ${started.worktree}, request ${started.requestFile}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
