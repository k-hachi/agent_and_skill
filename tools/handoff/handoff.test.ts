import { expect, test } from "bun:test";
import { checkEscalation, checkScope, handoffDir, HANDOFF_SUBDIR, MAX_REQUEST_BYTES, MAX_RESULT_BYTES, validateRequest, validateResult } from "./handoff.ts";

const request = {
  ticket: 86,
  goal: "bun test tools passes",
  verify: ["bun test tools/handoff"],
  scope: ["tools/handoff/"],
  worktree: "C:\\\\user\\\\my-game.wt\\\\86",
  refs: [{ path: "docs/agent-topology.md", lines: "54-90" }, { path: "tools/atdd/coverage.ts" }],
  limits: { minutes: 10, retries: 2 },
};

const result = {
  status: "done",
  commit: "a1b2c3d",
  verify: [{ command: "bun test tools/handoff", exitCode: 0 }],
  files: ["tools/handoff/handoff.ts"],
  summary: "Added the validator.\nTests pass.",
  log: "temp/handoff/86.log",
  questions: [],
};

test("accepts a well-formed request", () => {
  expect(validateRequest(request)).toEqual([]);
});

test("request: rejects missing, mistyped and unknown fields", () => {
  expect(validateRequest({})).toContain("ticket: must be a positive integer");
  expect(validateRequest({ ...request, ticket: 0 })).toContain("ticket: must be a positive integer");
  expect(validateRequest({ ...request, goal: " " })).toContain("goal: must be a non-empty string");
  expect(validateRequest({ ...request, verify: [] })).toContain("verify: must be a non-empty array of non-empty strings");
  expect(validateRequest({ ...request, extra: 1 })).toContain("extra: unknown field");
  expect(validateRequest(null)).toEqual(["root: must be an object"]);
});

test("request: scope and refs must be repository-relative paths without traversal", () => {
  expect(validateRequest({ ...request, scope: [] })).toContain("scope: must be a non-empty array of relative paths");
  expect(validateRequest({ ...request, scope: ["../x"] })).toContain("scope: must be a non-empty array of relative paths");
  expect(validateRequest({ ...request, scope: ["C:\\x"] })).toContain("scope: must be a non-empty array of relative paths");
  expect(validateRequest({ ...request, scope: ["/etc"] })).toContain("scope: must be a non-empty array of relative paths");
  expect(validateRequest({ ...request, refs: [{ path: "../x" }] })).toContain("refs[0].path: must be a relative path");
  expect(validateRequest({ ...request, refs: [{ path: "a.md", lines: "9-3" }] })).toContain("refs[0].lines: must look like 10 or 10-20 (start <= end)");
  expect(validateRequest({ ...request, refs: [{ path: "a.md", body: "x" }] })).toContain("refs[0].body: unknown field");
});

test("request: limits are capped at 10 minutes and 2 retries", () => {
  expect(validateRequest({ ...request, limits: { minutes: 11, retries: 2 } })).toContain("limits.minutes: must be an integer from 1 to 10");
  expect(validateRequest({ ...request, limits: { minutes: 10, retries: 3 } })).toContain("limits.retries: must be an integer from 0 to 2");
  expect(validateRequest({ ...request, limits: undefined })).toContain("limits: must be an object");
});

test("request: oversized requests are rejected by the byte budget", () => {
  const big = { ...request, goal: "x".repeat(MAX_REQUEST_BYTES) };
  expect(validateRequest(big).some((e) => e.startsWith("root: request is larger than"))).toBe(true);
});

test("accepts a well-formed result", () => {
  expect(validateResult(result)).toEqual([]);
});

test("result: status must be one of the four values", () => {
  expect(validateResult({ ...result, status: "ok" })).toContain("status: must be one of done, failed, blocked, escalate");
});

test("result: done needs a commit and every verify command exiting 0", () => {
  expect(validateResult({ ...result, commit: undefined })).toContain("commit: required when status is done");
  expect(validateResult({ ...result, verify: [] })).toContain("verify: status done needs at least one verify entry");
  expect(validateResult({ ...result, verify: [{ command: "x", exitCode: 1 }] })).toContain("verify: status done needs every exitCode to be 0");
});

test("result: failed and escalate may omit the commit and carry non-zero exit codes", () => {
  const failed = { ...result, status: "failed", commit: undefined, verify: [{ command: "x", exitCode: 1 }] };
  expect(validateResult(failed)).toEqual([]);
  expect(validateResult({ ...failed, status: "escalate" })).toEqual([]);
});

test("result: summary is at most 3 lines, log lives under temp/", () => {
  expect(validateResult({ ...result, summary: "a\nb\nc\nd" })).toContain("summary: must be 1 to 3 non-empty lines");
  expect(validateResult({ ...result, summary: "" })).toContain("summary: must be 1 to 3 non-empty lines");
  expect(validateResult({ ...result, log: "logs/x.log" })).toContain("log: must be a path under temp/");
  expect(validateResult({ ...result, log: "temp/../x" })).toContain("log: must be a path under temp/");
  expect(validateResult({ ...result, log: undefined })).toEqual([]);
});

test("result: files, questions and unknown fields are checked", () => {
  expect(validateResult({ ...result, files: ["../x"] })).toContain("files: must be an array of relative paths");
  expect(validateResult({ ...result, questions: [1] })).toContain("questions: must be an array of non-empty strings");
  expect(validateResult({ ...result, diff: "..." })).toContain("diff: unknown field");
  expect(validateResult([])).toEqual(["root: must be an object"]);
});

test("checkScope reports result files outside the request scope", () => {
  expect(checkScope(request, result)).toEqual([]);
  const out = { ...result, files: ["tools/handoff/handoff.ts", "src/Game.Domain/X.cs", "tools/handoff-evil/x.ts"] };
  expect(checkScope(request, out)).toEqual([
    "files: src/Game.Domain/X.cs is outside the request scope",
    "files: tools/handoff-evil/x.ts is outside the request scope",
  ]);
  expect(checkScope({ ...request, scope: ["tools/handoff/handoff.ts"] }, result)).toEqual([]);
});

test("result: commit must be a sha or a safe branch name, never an option or ref expression", () => {
  expect(validateResult({ ...result, commit: "feat/86-json" })).toEqual([]);
  for (const commit of ["--foo", "HEAD~1", "a b", "x;rm", "/abs", "a..b"]) {
    expect(validateResult({ ...result, commit })).toContain("commit: must be a sha or a branch name");
  }
});

test("request: line ranges are 1-based", () => {
  expect(validateRequest({ ...request, refs: [{ path: "a.md", lines: "0" }] })).toContain("refs[0].lines: must look like 10 or 10-20 (start <= end)");
  expect(validateRequest({ ...request, refs: [{ path: "a.md", lines: "0-3" }] })).toContain("refs[0].lines: must look like 10 or 10-20 (start <= end)");
});

test("result: Windows crash exit codes are accepted outside done", () => {
  for (const exitCode of [-1073741819, 3221225477]) {
    const failed = { ...result, status: "failed", commit: undefined, verify: [{ command: "dotnet test", exitCode }] };
    expect(validateResult(failed)).toEqual([]);
  }
  expect(validateResult({ ...result, status: "failed", verify: [{ command: "x", exitCode: 1.5 }] })).toContain("verify: exitCode must be an integer");
});

test("result: size is bounded so the orchestrator context stays small", () => {
  const long = { ...result, summary: "x".repeat(MAX_RESULT_BYTES) };
  expect(validateResult(long)).toContain("summary: each line must be at most 200 characters");
  const big = { ...result, questions: ["q".repeat(500), "q".repeat(500), "q".repeat(500), "q".repeat(500), "q".repeat(500), "q".repeat(500), "q".repeat(500), "q".repeat(500), "q".repeat(500)] };
  expect(validateResult(big).some((e) => e.startsWith("root: result is larger than"))).toBe(true);
});

test("checkScope ignores case, ./ and duplicate slashes", () => {
  expect(checkScope(request, { files: ["Tools/handoff/a.ts", "./tools//handoff/./b.ts", "tools\\handoff\\c.ts"] })).toEqual([]);
});
test("request: worktree must be an absolute path", () => {
  expect(validateRequest({ ...request, worktree: undefined })).toContain("worktree: must be an absolute path");
  for (const w of ["tools/x", "../x", "x", " ", 5]) expect(validateRequest({ ...request, worktree: w })).toContain("worktree: must be an absolute path");
  for (const w of ["C:\\user\\wt\\1", "C:/user/wt/1", "/home/u/wt/1", "\\\\host\\share\\wt"]) expect(validateRequest({ ...request, worktree: w })).toEqual([]);
  expect(validateRequest({ ...request, worktree: "C:\\a\\..\\b" })).toContain("worktree: must be an absolute path");
});

test("handoff files live in temp/handoff of the main checkout (single definition)", () => {
  expect(HANDOFF_SUBDIR).toBe("temp/handoff");
  expect(handoffDir("C:\\user\\my-game").replace(/\\/g, "/")).toBe("C:/user/my-game/temp/handoff");
  expect(() => handoffDir("relative/dir")).toThrow();
});

const spec = { api: ["fn parse(b: &[u8]) -> Eocd @crates/viewer-core/src/zip/eocd.rs"], tests: ["zip::eocd::tests::finds_eocd"], deps: [], loop: "cargo test -p viewer-core -q zip::eocd::tests::" };

test("request: spec is optional but checked when present", () => {
  expect(validateRequest({ ...request, spec })).toEqual([]);
  expect(validateRequest({ ...request, spec: { ...spec, tests: [] } })).toContain("spec.tests: must be a non-empty array of non-empty strings");
  expect(validateRequest({ ...request, spec: { ...spec, loop: " " } })).toContain("spec.loop: must be a non-empty string");
  expect(validateRequest({ ...request, spec: { ...spec, api: [1] } })).toContain("spec.api: must be an array of non-empty strings");
  expect(validateRequest({ ...request, spec: { ...spec, deps: "x" } })).toContain("spec.deps: must be an array of non-empty strings");
  expect(validateRequest({ ...request, spec: { ...spec, body: 1 } })).toContain("spec.body: unknown field");
  expect(validateRequest({ ...request, spec: 1 })).toContain("spec: must be an object");
});

test("request: ready mode (Haiku) needs refs, a spec with api and tests", () => {
  const ready = { ...request, spec };
  expect(validateRequest(ready, { ready: true })).toEqual([]);
  expect(validateRequest(request, { ready: true })).toContain("spec: required for a ready (Haiku) request");
  expect(validateRequest({ ...ready, refs: [] }, { ready: true })).toContain("refs: ready request needs at least one ref");
  expect(validateRequest({ ...ready, spec: { ...spec, api: [] } }, { ready: true })).toContain("spec.api: ready request needs at least one signature");
  expect(validateRequest({ ...request, refs: [] })).toEqual([]);
});

test("result: escalate with a request needs exhausted retries or exceeded minutes", () => {
  const esc = { ...result, status: "escalate", commit: undefined, verify: [{ command: "x", exitCode: 1 }] };
  const req = { limits: { minutes: 10, retries: 2 }, scope: ["tools/"] };
  expect(validateResult({ ...esc, attempts: 1, elapsedMinutes: 3 })).toEqual([]);
  expect(checkEscalation(req, { ...esc, attempts: 1, elapsedMinutes: 3 })).toEqual(["status: escalate needs attempts >= limits.retries (2) or elapsedMinutes > limits.minutes (10)"]);
  expect(checkEscalation(req, esc)).toHaveLength(1);
  expect(checkEscalation(req, { ...esc, attempts: 2 })).toEqual([]);
  expect(checkEscalation(req, { ...esc, attempts: 1, elapsedMinutes: 11 })).toEqual([]);
  expect(checkEscalation(req, { ...result })).toEqual([]);
  expect(validateResult({ ...esc, attempts: -1 })).toContain("attempts: must be a non-negative integer");
  expect(validateResult({ ...esc, elapsedMinutes: "x" })).toContain("elapsedMinutes: must be a non-negative number");
});