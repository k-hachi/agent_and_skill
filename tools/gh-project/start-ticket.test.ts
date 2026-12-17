import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateRequest } from "../handoff/handoff.ts";
import { type GitRunner, parseCli, parseVerify, slugify, startTicket } from "./start-ticket.ts";

let root: string;
let main: string;
let ghCalls: string[][];
let gitCalls: string[][];

const SCOPE_ERROR = "scope: must be a non-empty array of relative paths";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "start-ticket-"));
  main = path.join(root, "sample");
  mkdirSync(main, { recursive: true });
  ghCalls = [];
  gitCalls = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function issue(title: string, body: string | null) {
  return () => JSON.stringify({ title, body });
}

// Fake gh: returns the issue JSON for any call and records the arguments.
function fakeGh(json: () => string) {
  return (args: string[]) => {
    ghCalls.push(args);
    return json();
  };
}

// Fake git: answers `worktree list` with the main checkout, accepts everything else without touching disk.
const fakeGit: GitRunner = (args) => {
  gitCalls.push(args);
  if (args[0] === "worktree" && args[1] === "list") return `worktree ${main}\nHEAD 0000000\nbranch refs/heads/main\n`;
  return "";
};

const GOOD_BODY = "Summary text.\n\nGoal: Start tickets from one command.\nVerify: `bun test tools/gh-project`, `bunx tsc -p .`\n";

test("slugify lowercases ASCII, joins runs of other characters with '-', and falls back to ticket", () => {
  expect(slugify("H-08: Start Ticket")).toBe("h-08-start-ticket");
  expect(slugify("  Hello,   World!  ")).toBe("hello-world");
  expect(slugify("Fix Ünicode title")).toBe("fix-nicode-title");
  expect(slugify("日本語のみ")).toBe("ticket");
  expect(slugify("")).toBe("ticket");
});

test("parseVerify splits a backticked Verify value on ', ' and strips the backticks", () => {
  expect(parseVerify("`bun test a`, `bunx tsc -p .`")).toEqual(["bun test a", "bunx tsc -p ."]);
  expect(parseVerify("`bun test a`")).toEqual(["bun test a"]);
  expect(parseVerify("bun test a, bun run b")).toEqual(["bun test a, bun run b"]);
});

test("parseCli reads the issue number and --base (default main)", () => {
  expect(parseCli(["18"])).toEqual({ issue: 18, base: "main" });
  expect(parseCli(["18", "--base", "develop"])).toEqual({ issue: 18, base: "develop" });
  expect(() => parseCli([])).toThrow();
  expect(() => parseCli(["abc"])).toThrow();
  expect(() => parseCli(["0"])).toThrow();
  expect(() => parseCli(["18", "--unknown"])).toThrow();
});

test("startTicket reads the issue, creates the branch and worktree, and writes a request skeleton", () => {
  const result = startTicket(18, "main", { repo: "example-org/sample", gh: fakeGh(issue("H-08: Start Ticket", GOOD_BODY)), git: fakeGit });

  expect(ghCalls).toEqual([["issue", "view", "18", "--repo", "example-org/sample", "--json", "title,body"]]);
  expect(result.branch).toBe("t/18-h-08-start-ticket");
  expect(result.worktree).toBe(path.resolve(main, "..", "sample-wt", "18"));
  expect(path.isAbsolute(result.worktree)).toBe(true);
  expect(result.worktree.split(/[\\/]/)).not.toContain("..");
  expect(gitCalls).toContainEqual(["worktree", "add", "-b", "t/18-h-08-start-ticket", result.worktree, "main"]);

  expect(result.requestFile).toBe(path.join(main, "temp", "handoff", "18.request.json"));
  const request = JSON.parse(readFileSync(result.requestFile, "utf-8"));
  expect(request).toEqual({
    ticket: 18,
    goal: "Start tickets from one command.",
    verify: ["bun test tools/gh-project", "bunx tsc -p ."],
    scope: [],
    worktree: result.worktree,
    refs: [],
    limits: { minutes: 10, retries: 2 },
  });
  // The only validator error left is the scope, which the orchestrator fills in later.
  expect(validateRequest(request)).toEqual([SCOPE_ERROR]);
});

test("startTicket falls back to the ticket slug when the title has no ASCII letters or digits", () => {
  const result = startTicket(7, "main", { repo: "example-org/sample", gh: fakeGh(issue("日本語", GOOD_BODY)), git: fakeGit });
  expect(result.branch).toBe("t/7-ticket");
});

test("startTicket lists missing body fields, exits before creating anything", () => {
  const noGoal = "Verify: `bun test`\n";
  expect(() => startTicket(18, "main", { repo: "example-org/sample", gh: fakeGh(issue("T", noGoal)), git: fakeGit })).toThrow("missing: goal");
  expect(() => startTicket(18, "main", { repo: "example-org/sample", gh: fakeGh(issue("T", "Goal: x\n")), git: fakeGit })).toThrow("missing: verify");
  expect(() => startTicket(18, "main", { repo: "example-org/sample", gh: fakeGh(issue("T", null)), git: fakeGit })).toThrow("goal, verify");

  expect(gitCalls.filter((c) => c[0] === "worktree" && c[1] === "add")).toEqual([]);
  expect(existsSync(path.join(main, "temp"))).toBe(false);
});

test("startTicket refuses to overwrite an existing request file before creating anything", () => {
  mkdirSync(path.join(main, "temp", "handoff"), { recursive: true });
  const existing = path.join(main, "temp", "handoff", "18.request.json");
  writeFileSync(existing, "{}");

  expect(() => startTicket(18, "main", { repo: "example-org/sample", gh: fakeGh(issue("T", GOOD_BODY)), git: fakeGit })).toThrow("already exists");
  expect(gitCalls.filter((c) => c[0] === "worktree" && c[1] === "add")).toEqual([]);
  expect(readFileSync(existing, "utf-8")).toBe("{}");
});

test("startTicket rejects an option-like or unsafe base and a bad issue number before calling gh", () => {
  expect(() => startTicket(18, "--upload-pack=x", { repo: "example-org/sample", gh: fakeGh(issue("T", GOOD_BODY)), git: fakeGit })).toThrow("base");
  expect(() => startTicket(18, "a..b", { repo: "example-org/sample", gh: fakeGh(issue("T", GOOD_BODY)), git: fakeGit })).toThrow("base");
  expect(() => startTicket(0, "main", { repo: "example-org/sample", gh: fakeGh(issue("T", GOOD_BODY)), git: fakeGit })).toThrow("issue");
  expect(ghCalls).toEqual([]);
});
