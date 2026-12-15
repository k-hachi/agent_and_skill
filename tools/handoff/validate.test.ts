import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const CLI = join(import.meta.dir, "validate.ts");

function run(args: string[]): { code: number; out: any } {
  const p = Bun.spawnSync(["bun", CLI, ...args]);
  const lines = p.stdout.toString().trim().split("\n");
  return { code: p.exitCode, out: JSON.parse(lines[lines.length - 1]) };
}

function tmpFile(name: string, content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "handoff-")), name);
  writeFileSync(path, content);
  return path;
}

const request = { ticket: 1, goal: "g", verify: ["bun test"], scope: ["tools/"], worktree: "C:\\user\\wt\\1", refs: [], limits: { minutes: 10, retries: 2 } };
const result = { status: "done", commit: "abc1234", verify: [{ command: "bun test", exitCode: 0 }], files: ["tools/a.ts"], summary: "ok", questions: [] };

test("cli: a valid request exits 0 with one JSON line", () => {
  const r = run(["request", tmpFile("r.json", JSON.stringify(request))]);
  expect(r.code).toBe(0);
  expect(r.out).toEqual({ pass: true, kind: "request", errors: [] });
});

test("cli: --ready requires the Haiku-ready fields on a request", () => {
  const plain = tmpFile("p.json", JSON.stringify(request));
  const bad = run(["request", plain, "--ready"]);
  expect(bad.code).toBe(1);
  expect(bad.out.errors).toContain("spec: required for a ready (Haiku) request");
  const spec = { api: ["fn f() @tools/a.ts"], tests: ["a::tests::f"], deps: [], loop: "bun test tools/a" };
  const ok = run(["request", tmpFile("q.json", JSON.stringify({ ...request, refs: [{ path: "tools/a.ts" }], spec })), "--ready"]);
  expect(ok.code).toBe(0);
  expect(run(["result", tmpFile("rr.json", JSON.stringify(result)), "--ready"]).code).toBe(1);
});

test("cli: an invalid result exits 1 and lists the errors", () => {
  const r = run(["result", tmpFile("r.json", JSON.stringify({ ...result, status: "ok" }))]);
  expect(r.code).toBe(1);
  expect(r.out.pass).toBe(false);
  expect(r.out.errors).toContain("status: must be one of done, failed, blocked, escalate");
});

test("cli: --request also checks that result files stay in scope", () => {
  const req = tmpFile("req.json", JSON.stringify(request));
  const ok = run(["result", tmpFile("a.json", JSON.stringify(result)), "--request", req]);
  expect(ok.code).toBe(0);
  const bad = run(["result", tmpFile("b.json", JSON.stringify({ ...result, files: ["src/x.cs"] })), "--request", req]);
  expect(bad.code).toBe(1);
  expect(bad.out.errors).toEqual(["files: src/x.cs is outside the request scope"]);
});

test("cli: unreadable files, bad JSON and bad usage fail with one JSON line", () => {
  expect(run(["request", "no-such-file.json"]).code).toBe(1);
  const badJson = run(["request", tmpFile("x.json", "{")]);
  expect(badJson.code).toBe(1);
  expect(badJson.out.errors[0]).toStartWith("root: not valid JSON");
  expect(run(["nope", "x.json"]).code).toBe(1);
});

test("cli: unknown or valueless options still print one JSON line", () => {
  const unknown = run(["request", "x.json", "--foo"]);
  expect(unknown.code).toBe(1);
  expect(unknown.out.pass).toBe(false);
  const valueless = run(["result", "x.json", "--request"]);
  expect(valueless.code).toBe(1);
  expect(valueless.out.pass).toBe(false);
});

test("cli: --request is only valid for results", () => {
  const req = tmpFile("req.json", JSON.stringify(request));
  const r = run(["request", req, "--request", req]);
  expect(r.code).toBe(1);
  expect(r.out.errors[0]).toStartWith("usage:");
});

test("cli: a UTF-8 BOM does not make valid JSON fail", () => {
  const r = run(["request", tmpFile("bom.json", "\uFEFF" + JSON.stringify(request))]);
  expect(r.code).toBe(0);
});
test("cli: a blocked result is valid even when the request is invalid or missing", () => {
  const blocked = { ...result, status: "blocked", commit: undefined, verify: [], files: [], summary: "request is invalid" };
  const badReq = tmpFile("bad.json", JSON.stringify({ ticket: 1 }));
  expect(run(["result", tmpFile("b.json", JSON.stringify(blocked)), "--request", badReq]).code).toBe(0);
  expect(run(["result", tmpFile("b2.json", JSON.stringify(blocked)), "--request", "no-such.json"]).code).toBe(0);
  expect(run(["result", tmpFile("b3.json", JSON.stringify(blocked))]).code).toBe(0);
  const done = run(["result", tmpFile("d.json", JSON.stringify(result)), "--request", badReq]);
  expect(done.code).toBe(1);
  expect(done.out.errors[0]).toStartWith("request ");
});

test("cli: escalate with --request must match limits", () => {
  const req = tmpFile("req.json", JSON.stringify(request));
  const esc = { ...result, status: "escalate", commit: undefined, verify: [{ command: "x", exitCode: 1 }] };
  const early = run(["result", tmpFile("e1.json", JSON.stringify({ ...esc, attempts: 1 })), "--request", req]);
  expect(early.code).toBe(1);
  expect(early.out.errors[0]).toStartWith("status: escalate needs");
  expect(run(["result", tmpFile("e2.json", JSON.stringify({ ...esc, attempts: 2 })), "--request", req]).code).toBe(0);
});
test("cli: a blocked result with an invalid request must not claim changed files", () => {
  const blocked = { ...result, status: "blocked", commit: undefined, verify: [], files: ["src/x.cs"], summary: "stuck" };
  const { worktree, ...noWorktree } = request;
  const bad = run(["result", tmpFile("bf.json", JSON.stringify(blocked)), "--request", tmpFile("nw.json", JSON.stringify(noWorktree))]);
  expect(bad.code).toBe(1);
  expect(bad.out.errors).toEqual(["files: a blocked result must not list changed files"]);
  const noFile = run(["result", tmpFile("bf2.json", JSON.stringify(blocked)), "--request", "no-such.json"]);
  expect(noFile.code).toBe(1);
});

test("cli: dir prints the handoff directory of the main checkout", () => {
  const r = run(["dir", "C:\\user\\my-game"]);
  expect(r.code).toBe(0);
  expect(r.out).toEqual({ pass: true, kind: "dir", errors: [], dir: "C:\\user\\my-game/temp/handoff" });
  expect(run(["dir", "relative"]).code).toBe(1);
  expect(run(["dir"]).code).toBe(1);
});