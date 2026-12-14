import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { belongsToRepo, run } from "./report.ts";

const t = (s: number) => new Date(Date.UTC(2026, 10, 7, 0, 0, s)).toISOString();
const line = (o: unknown) => JSON.stringify(o);
const usage = (at: number, input: number) =>
  line({ type: "session.usage_record", timestamp: t(at), data: { usage: { model: "m1", inputTokens: input, outputTokens: 1, requestBodyBytes: input * 4 } } });
const shell = (id: string, at: number, command: string, result: string) => [
  line({ type: "tool.execution_start", timestamp: t(at), data: { toolCallId: id, arguments: { command } } }),
  line({ type: "tool.execution_complete", timestamp: t(at + 1), data: { toolCallId: id, success: true, result: { content: result } } }),
];
const start = (id: string, cwd: string, at = 0) => line({ type: "session.start", timestamp: t(at), data: { sessionId: id, context: { cwd, gitRoot: cwd } } });

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const OTHER = "cccccccc-0000-4000-8000-000000000003";

let dir: string;
let stateDir: string;
let root: string;

function writeSession(id: string, lines: string[], mtime?: number): string {
  mkdirSync(join(stateDir, id), { recursive: true });
  const path = join(stateDir, id, "events.jsonl");
  writeFileSync(path, `${lines.join("\n")}\n`);
  if (mtime) utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "token-report-"));
  stateDir = join(dir, "session-state");
  root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  // Ticket 62 starts in session A (main checkout) and is closed in session B (worktree).
  writeSession(A, [start(A, root), usage(1, 100), ...shell("s", 2, "bun tools/git/start-ticket.ts 62 --agent copilot", '{"ok":true}'), usage(5, 200)], Date.UTC(2026, 10, 7, 1));
  writeSession(
    B,
    [start(B, `${root}.wt/62`, 10), usage(11, 300), ...shell("d", 12, "bun tools/gh-project/ticket.ts done 62", '{"ok":true}'), usage(20, 1000)],
    Date.UTC(2026, 10, 7, 2),
  );
  writeSession(OTHER, [start(OTHER, join(dir, "elsewhere")), usage(1, 5000)], Date.UTC(2026, 10, 7, 3));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ctx = () => ({ stateDir, root, now: Date.UTC(2026, 10, 8) });

describe("belongsToRepo", () => {
  test("accepts the root, sub-folders and sibling worktrees, nothing else", () => {
    expect(belongsToRepo("C:\\user\\my-game", "C:/user/my-game")).toBe(true);
    expect(belongsToRepo("c:\\user\\my-game\\tools", "C:/user/my-game")).toBe(true);
    expect(belongsToRepo("C:\\user\\my-game.wt\\62", "C:/user/my-game")).toBe(true);
    expect(belongsToRepo("C:\\user\\my-game-old", "C:/user/my-game")).toBe(false);
    expect(belongsToRepo(null, "C:/user/my-game")).toBe(false);
  });
});

describe("run", () => {
  test("sessions lists only this repository's sessions, newest first", async () => {
    const r = await run(["sessions"], ctx());
    expect(r.ok).toBe(true);
    expect((r as unknown as { sessions: { id: string }[] }).sessions.map((s) => s.id)).toEqual([B, A]);
  });

  test("session defaults to the newest repository session", async () => {
    const r = (await run(["session"], ctx())) as { ok: boolean; id: string; summary: { totals: { input: number } } };
    expect(r.id).toBe(B);
    expect(r.summary.totals.input).toBe(1300);
  });

  test("ticket aggregates across sessions between its successful start and done", async () => {
    const r = (await run(["ticket", "62"], ctx())) as { ok: boolean; interval: { status: string }; summary: { totals: { input: number }; session: { ids: string[] } } };
    expect(r.ok).toBe(true);
    expect(r.interval.status).toBe("closed");
    // start at t2, done at t13: records at t5 (200) and t11 (300); t1 and t20 are outside.
    expect(r.summary.totals.input).toBe(500);
    expect(r.summary.session.ids.sort()).toEqual([A, B].sort());
  });

  test("a transcript registered under several ids is counted once in the ticket summary", async () => {
    // Subagent runs register their own ids against the parent's transcript, so one file can be listed many times.
    const shadows = ["f1000000-0000-4000-8000-000000000001", "f1000000-0000-4000-8000-000000000002", "f1000000-0000-4000-8000-000000000003", "f1000000-0000-4000-8000-000000000004"];
    const registry: Record<string, { transcriptPath: string; offset: number }> = {};
    for (const id of shadows) registry[id] = { transcriptPath: join(stateDir, A, "events.jsonl"), offset: 0 };
    registry[B] = { transcriptPath: join(stateDir, B, "events.jsonl"), offset: 0 };
    mkdirSync(join(root, ".token-usage"), { recursive: true });
    writeFileSync(join(root, ".token-usage", "sessions.json"), JSON.stringify(registry));

    type Ticket = { ok: boolean; sessions: { id: string; totals: { input: number } }[]; summary: { totals: { input: number } } };
    const r = (await run(["ticket", "62"], ctx())) as Ticket;
    expect(r.ok).toBe(true);
    // Each record is counted once: 200 (session A) + 300 (session B).
    expect(r.summary.totals.input).toBe(500);
    expect(r.sessions.reduce((sum, s) => sum + s.totals.input, 0)).toBe(r.summary.totals.input);
    expect(r.sessions.map((s) => s.id).sort()).toEqual([A, B].sort());
    const listed = (await run(["sessions"], ctx())) as unknown as { sessions: { id: string }[] };
    expect(listed.sessions.map((s) => s.id).sort()).toEqual([A, B].sort());
  });

  test("unknown ticket fails with ok:false", async () => {
    const r = await run(["ticket", "999"], ctx());
    expect(r).toMatchObject({ ok: false });
  });

  test("ticket --save also renders html", async () => {
    const r = (await run(["ticket", "62", "--save"], ctx())) as unknown as { html: string };
    expect(r.html).toBe(join(root, ".token-usage", "tickets", "62.html"));
    expect(existsSync(r.html)).toBe(true);
  });

  test("an html failure keeps the saved json and reports htmlError", async () => {
    // A directory where the html should go makes the html write fail.
    mkdirSync(join(root, ".token-usage", "sessions", `${A}.html`), { recursive: true });
    const r = (await run(["session", "--session", A, "--save"], ctx())) as { ok: boolean; saved: string; html?: string; htmlError?: string };
    expect(r.ok).toBe(true);
    expect(r.html).toBeUndefined();
    expect(r.htmlError).toBeString();
    expect(JSON.parse(readFileSync(r.saved, "utf8"))).toMatchObject({ kind: "session", id: A });
  });

  test("--save writes under .token-usage and compare reads two saved reports", async () => {
    const a = (await run(["session", "--session", A, "--save"], ctx())) as unknown as { saved: string };
    const b = (await run(["session", "--session", B, "--save"], ctx())) as unknown as { saved: string };
    expect(a.saved).toBe(join(root, ".token-usage", "sessions", `${A}.json`));
    expect(existsSync(b.saved)).toBe(true);
    // Every save also renders the visual report next to the json.
    expect((a as unknown as { html: string }).html).toBe(join(root, ".token-usage", "sessions", `${A}.html`));
    expect(readFileSync(join(root, ".token-usage", "sessions", `${A}.html`), "utf8")).toContain('id="report-data"');
    const c = (await run(["compare", a.saved, b.saved], ctx())) as { ok: boolean; comparison: { totals: { input: { before: number; after: number } } } };
    expect(c.ok).toBe(true);
    expect(c.comparison.totals.input).toMatchObject({ before: 300, after: 1300 });
  });

  test("pending saves registered sessions whose transcript changed, except the excluded one", async () => {
    mkdirSync(join(root, ".token-usage"), { recursive: true });
    writeFileSync(
      join(root, ".token-usage", "sessions.json"),
      JSON.stringify({ [A]: { transcriptPath: join(stateDir, A, "events.jsonl"), offset: 0 }, [B]: { transcriptPath: join(stateDir, B, "events.jsonl"), offset: 0 } }),
    );
    const r = (await run(["pending", "--exclude", B], ctx())) as { ok: boolean; saved: string[] };
    expect(r.saved).toEqual([join(root, ".token-usage", "sessions", `${A}.json`)]);
    const again = (await run(["pending", "--exclude", B], ctx())) as unknown as { saved: string[] };
    expect(again.saved).toEqual([]);
    expect(JSON.parse(readFileSync(r.saved[0]!, "utf8")).summary.totals.input).toBe(300);
  });

  test("stage reports every occurrence of the stage separately", async () => {
    writeSession(
      "dddddddd-0000-4000-8000-000000000004",
      [
        start("dddddddd-0000-4000-8000-000000000004", root, 100),
        ...shell("n", 101, "aidlc engine orchestrate next", '{"kind":"run-stage","stage":"user-stories"}'),
        usage(103, 40),
        ...shell("r", 104, "aidlc engine orchestrate report --stage user-stories", '{"kind":"done"}'),
        usage(106, 999),
        ...shell("n2", 110, "aidlc engine orchestrate next", '{"kind":"run-stage","stage":"user-stories"}'),
        usage(112, 2),
        ...shell("r2", 113, "aidlc engine orchestrate report --stage user-stories", '{"kind":"done"}'),
      ],
      Date.UTC(2026, 10, 7, 4),
    );
    const r = (await run(["stage", "user-stories", "--save"], ctx())) as {
      ok: boolean;
      saved: string;
      summary: { totals: { input: number } };
      occurrences: { interval: { status: string }; summary: { totals: { input: number } } }[];
    };
    expect(r.ok).toBe(true);
    expect(r.occurrences).toHaveLength(2);
    expect(r.occurrences[0]!.interval.status).toBe("closed");
    expect(r.occurrences[0]!.summary.totals.input).toBe(40);
    expect(r.summary.totals.input).toBe(42);
    expect(existsSync(join(root, ".token-usage", "stages", "user-stories.html"))).toBe(true);
    const c = (await run(["compare", r.saved, r.saved], ctx())) as { ok: boolean; comparison: { totals: { input: { before: number } } } };
    expect(c.comparison.totals.input.before).toBe(42);
    expect(await run(["stage", "missing-stage"], ctx())).toMatchObject({ ok: false });
  });

  test("ticket lists each session's share and --strict keeps only sessions holding its boundaries", async () => {
    const C = "eeeeeeee-0000-4000-8000-000000000005";
    writeSession(C, [start(C, root, 3), usage(6, 7)], Date.UTC(2026, 10, 7, 1, 30));
    type Ticket = { ok: boolean; sessions: { id: string; boundary: boolean; totals: { input: number } }[]; summary: { totals: { input: number } } };
    const loose = (await run(["ticket", "62"], ctx())) as Ticket;
    expect(loose.summary.totals.input).toBe(507);
    expect(loose.sessions.map((s) => [s.id, s.boundary, s.totals.input]).sort()).toEqual(
      [
        [A, true, 200],
        [B, true, 300],
        [C, false, 7],
      ].sort(),
    );
    const strict = (await run(["ticket", "62", "--strict"], ctx())) as Ticket;
    expect(strict.summary.totals.input).toBe(500);
    expect(strict.sessions.map((s) => s.id).sort()).toEqual([A, B].sort());
  });

  test("ticket --children splits the window at each child's done and keeps the rest", async () => {
    const D = "dddddddd-0000-4000-8000-000000000004";
    writeSession(D, [
      start(D, root, 30),
      usage(31, 10),
      ...shell("s70", 32, "bun tools/git/start-ticket.ts 70 --agent copilot", '{"ok":true}'),
      usage(34, 20),
      ...shell("d71", 35, "bun tools/gh-project/ticket.ts done 71 --basis b", '{"ok":true}'),
      usage(37, 40),
      ...shell("d72", 38, "bun tools/gh-project/ticket.ts done 72 --basis b", '{"ok":true}'),
      usage(40, 80),
      ...shell("d70", 41, "bun tools/gh-project/ticket.ts done 70 --basis b", '{"ok":true}'),
    ]);
    type Part = { id: string; own: boolean; from: string; to: string | null; summary: { totals: { input: number } } };
    type Ticket = { ok: boolean; summary: { totals: { input: number } }; breakdown: Part[] };
    const r = (await run(["ticket", "70", "--children", "72,71"], ctx())) as Ticket;
    expect(r.ok).toBe(true);
    expect(r.summary.totals.input).toBe(140);
    expect(r.breakdown.map((p) => [p.id, p.own, p.from, p.to, p.summary.totals.input])).toEqual([
      ["71", false, t(32), t(36), 20],
      ["72", false, t(36), t(39), 40],
      ["(rest)", false, t(39), t(42), 80],
    ]);

    // A parent with no start of its own (a Unit) spans its children.
    const unit = (await run(["ticket", "69", "--children", "70"], ctx())) as Ticket;
    expect(unit.ok).toBe(true);
    expect(unit.summary.totals.input).toBe(140);
    expect(unit.breakdown.map((p) => [p.id, p.own, p.from, p.to])).toEqual([["70", true, t(32), t(42)]]);
    expect(await run(["ticket", "69", "--children", "99"], ctx())).toMatchObject({ ok: false });
    expect(await run(["ticket", "70", "--children", "7x"], ctx())).toMatchObject({ ok: false });
  });

  test("rejects unknown commands and malformed ids without touching files", async () => {
    expect(await run(["bogus"], ctx())).toMatchObject({ ok: false });
    expect(await run(["session", "--session", "../x"], ctx())).toMatchObject({ ok: false });
    expect(await run(["ticket", "abc"], ctx())).toMatchObject({ ok: false });
  });
});
