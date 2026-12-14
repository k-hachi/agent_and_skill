import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle, main } from "./hook.ts";

const SID = "aaaaaaaa-0000-4000-8000-000000000001";
const t = (s: number) => new Date(Date.UTC(2026, 10, 7, 0, 0, s)).toISOString();
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const shell = (id: string, at: number, command: string, result: string) =>
  line({ type: "tool.execution_start", timestamp: t(at), data: { toolCallId: id, arguments: { command } } }) +
  line({ type: "tool.execution_complete", timestamp: t(at + 1), data: { toolCallId: id, success: true, result: { content: result } } });

let dir: string;
let root: string;
let stateDir: string;
let transcript: string;
let spawned: string[][];

const deps = (extra: Record<string, unknown> = {}) => ({ root, stateDir, now: () => Date.UTC(2026, 10, 8), spawn: (args: string[]) => void spawned.push(args), ...extra });
const registry = () => ({ [SID]: JSON.parse(readFileSync(join(root, ".token-usage", "registry", `${SID}.json`), "utf8")) });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "token-hook-"));
  root = join(dir, "repo");
  stateDir = join(dir, "session-state");
  mkdirSync(join(stateDir, SID), { recursive: true });
  mkdirSync(root, { recursive: true });
  transcript = join(stateDir, SID, "events.jsonl");
  writeFileSync(transcript, line({ type: "session.start", timestamp: t(0), data: { sessionId: SID } }) + shell("old", 1, "bun tools/gh-project/ticket.ts done 7", '{"ok":true}'));
  spawned = [];
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("handle", () => {
  test("first Stop registers the session at the current end without reporting past tickets", () => {
    handle("stop", { session_id: SID, transcript_path: transcript }, deps());
    expect(registry()[SID]).toEqual({ transcriptPath: transcript, offset: readFileSync(transcript).length });
    expect(spawned).toEqual([]);
  });

  test("later Stop reports tickets closed successfully since the last offset, once", () => {
    handle("stop", { sessionId: SID, transcriptPath: transcript }, deps());
    appendFileSync(transcript, shell("a", 10, "bun tools/gh-project/ticket.ts done 62 --basis x", '{"ok":false,"error":"open sub-issues"}'));
    appendFileSync(transcript, shell("b", 20, "bun tools/gh-project/ticket.ts done 62 --basis x", '{"ok":true}'));
    handle("stop", { sessionId: SID, transcriptPath: transcript }, deps());
    expect(spawned).toEqual([["ticket", "62", "--save"]]);
    handle("stop", { sessionId: SID, transcriptPath: transcript }, deps());
    expect(spawned).toHaveLength(1);
  });

  test("a partially written last line is kept for the next Stop", () => {
    handle("stop", { session_id: SID }, deps());
    const full = shell("c", 30, "bun tools/gh-project/ticket.ts done 63", '{"ok":true}');
    appendFileSync(transcript, full.slice(0, full.length - 20));
    handle("stop", { session_id: SID }, deps());
    expect(spawned).toEqual([]);
    appendFileSync(transcript, full.slice(full.length - 20));
    handle("stop", { session_id: SID }, deps());
    expect(spawned).toEqual([["ticket", "63", "--save"]]);
  });

  test("a command still running at Stop is matched when it completes, without re-reporting earlier tickets", () => {
    handle("stop", { session_id: SID }, deps());
    const [startLine, completeLine] = shell("long", 40, "bun tools/gh-project/ticket.ts done 64", '{"ok":true}').trimEnd().split("\n");
    appendFileSync(transcript, `${startLine}\n`);
    appendFileSync(transcript, shell("quick", 41, "bun tools/gh-project/ticket.ts done 65", '{"ok":true}'));
    handle("stop", { session_id: SID }, deps());
    expect(spawned).toEqual([["ticket", "65", "--save"]]);
    appendFileSync(transcript, `${completeLine}\n`);
    handle("stop", { session_id: SID }, deps());
    expect(spawned).toEqual([
      ["ticket", "65", "--save"],
      ["ticket", "64", "--save"],
    ]);
  });

  test("SessionEnd saves the ending session in the background", () => {
    handle("session-end", { session_id: SID }, deps());
    expect(spawned).toEqual([["session", "--session", SID, "--save"]]);
  });

  test("SessionStart registers the session and saves earlier sessions in the background", () => {
    handle("session-start", { session_id: SID }, deps());
    expect(registry()[SID].transcriptPath).toBe(transcript);
    expect(spawned).toEqual([["pending", "--save", "--exclude", SID]]);
  });

  test("SessionStart on a resumed session keeps its offset and reported tickets", () => {
    handle("stop", { session_id: SID }, deps());
    appendFileSync(transcript, shell("a", 10, "bun tools/gh-project/ticket.ts done 62", '{"ok":true}'));
    handle("stop", { session_id: SID }, deps());
    const before = registry()[SID];
    expect(before.reported).toEqual(["62"]);
    handle("session-start", { session_id: SID }, deps());
    expect(registry()[SID]).toEqual(before);
  });

  test("a command still running far behind the end is dropped so the offset keeps moving", () => {
    handle("stop", { session_id: SID }, deps());
    const [startLine] = shell("stuck", 40, "bun tools/gh-project/ticket.ts done 66", '{"ok":true}').trimEnd().split("\n");
    appendFileSync(transcript, `${startLine}\n${line({ type: "assistant.message", timestamp: t(41), data: { content: "x".repeat(500) } })}`);
    handle("stop", { session_id: SID }, deps({ carryLimitBytes: 200 }));
    expect(registry()[SID].offset).toBe(readFileSync(transcript).length);
  });

  test("a ticket reported once is not reported again after the offset moves past it", () => {
    handle("stop", { session_id: SID }, deps());
    const [startLine, completeLine] = shell("long", 40, "bun tools/gh-project/ticket.ts done 64", '{"ok":true}').trimEnd().split("\n");
    appendFileSync(transcript, shell("q", 30, "bun tools/gh-project/ticket.ts done 65", '{"ok":true}'));
    appendFileSync(transcript, `${startLine}\n`);
    handle("stop", { session_id: SID }, deps());
    appendFileSync(transcript, shell("q2", 45, "bun tools/gh-project/ticket.ts done 65", '{"ok":true}'));
    appendFileSync(transcript, `${completeLine}\n`);
    handle("stop", { session_id: SID }, deps());
    expect(spawned).toEqual([
      ["ticket", "65", "--save"],
      ["ticket", "64", "--save"],
    ]);
  });

  test("leaves a corrupt registry entry alone and does nothing", () => {
    mkdirSync(join(root, ".token-usage", "registry"), { recursive: true });
    writeFileSync(join(root, ".token-usage", "registry", `${SID}.json`), "{broken");
    handle("session-start", { session_id: SID }, deps());
    handle("stop", { session_id: SID }, deps());
    expect(readFileSync(join(root, ".token-usage", "registry", `${SID}.json`), "utf8")).toBe("{broken");
    expect(spawned).toEqual([]);
  });

  test("ignores unsafe ids and transcript paths that are not events.jsonl", () => {
    handle("stop", { session_id: "../evil" }, deps());
    handle("stop", { session_id: SID, transcript_path: join(dir, "secrets.txt") }, deps());
    expect(existsSync(join(root, ".token-usage", "registry"))).toBe(false);
    expect(spawned).toEqual([]);
  });
});

describe("main", () => {
  test("never fails on bad input and records its own duration without the session id", async () => {
    expect(await main(["stop"], "{not json", deps())).toBe(0);
    expect(await main(["stop"], JSON.stringify({ session_id: SID }), deps())).toBe(0);
    const timings = readFileSync(join(root, ".token-usage", "hook-timings.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(timings.map((x: { event: string; ok: boolean }) => [x.event, x.ok])).toEqual([
      ["stop", false],
      ["stop", true],
    ]);
    expect(typeof timings[1].durationMs).toBe("number");
    expect(JSON.stringify(timings)).not.toContain(SID);
  });
});

describe("hook process", () => {
  const runHook = (event: string, stdin: string) => {
    const repo = join(dir, "git-repo");
    mkdirSync(repo, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const r = spawnSync(process.execPath, [join(import.meta.dir, "hook.ts"), event], {
      cwd: repo,
      input: stdin,
      encoding: "utf8",
      env: { ...process.env, COPILOT_HOME: dir },
    });
    return { ...r, repo };
  };

  test("prints nothing and exits 0 for valid, invalid and empty payloads", () => {
    for (const [event, stdin] of [
      ["stop", JSON.stringify({ session_id: SID, transcript_path: transcript })],
      ["session-start", "{not json"],
      ["session-end", ""],
    ] as const) {
      const r = runHook(event, stdin);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    }
    const r = runHook("stop", JSON.stringify({ session_id: SID }));
    expect(existsSync(join(r.repo, ".token-usage", "registry", `${SID}.json`))).toBe(true);
  });
});
