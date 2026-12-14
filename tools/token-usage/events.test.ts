import { describe, expect, test } from "bun:test";
import { compareSummaries, extractEvents, findTicketDone, intervals, mergeExtracted, summarize, ticketSpan } from "./events.ts";

const SID = "11111111-1111-4111-8111-111111111111";
const t = (s: number) => new Date(Date.UTC(2026, 10, 7, 0, 0, s)).toISOString();
const line = (o: unknown) => JSON.stringify(o);

function usage(at: number, extra: Record<string, unknown> = {}, agentId?: string) {
  return line({
    type: "session.usage_record",
    timestamp: t(at),
    ...(agentId ? { agentId } : {}),
    data: {
      usage: {
        model: "m1",
        reasoningEffort: "medium",
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
        reasoningTokens: 5,
        duration: 1000,
        requestBodyBytes: 400,
        copilotUsage: { totalNanoAiu: 7 },
        ...extra,
      },
    },
  });
}

function shell(id: string, at: number, end: number, command: string, result: string, success = true) {
  return [
    line({ type: "tool.execution_start", timestamp: t(at), data: { toolCallId: id, toolName: "powershell", arguments: { command } } }),
    line({ type: "tool.execution_complete", timestamp: t(end), data: { toolCallId: id, success, result: { content: result } } }),
  ];
}

const SECRET_PROMPT = "user-prompt-sentinel";

function fixture(): string[] {
  return [
    line({ type: "session.start", timestamp: t(0), data: { sessionId: SID, context: { cwd: "C:\\repo", gitRoot: "C:\\repo" } } }),
    line({ type: "user.message", timestamp: t(1), data: { content: SECRET_PROMPT } }),
    ...shell("c1", 2, 3, "bun tools/git/start-ticket.ts 62 --agent copilot", '{"ok":true,"issue":62}'),
    usage(10),
    line({ type: "hook.start", timestamp: t(11), data: { hookInvocationId: "h1", hookType: "preToolUse", input: { prompt: SECRET_PROMPT } } }),
    line({ type: "hook.end", timestamp: t(13), data: { hookInvocationId: "h1", hookType: "preToolUse", success: true, output: { additionalContext: "abcd" } } }),
    line({ type: "skill.invoked_ref", timestamp: t(14), data: { name: "ticket-ops", contentLength: 2000 } }),
    line({ type: "subagent.started", timestamp: t(15), agentId: "a1", data: { agentName: "adversarial-reviewer" } }),
    usage(16, { model: "m2", reasoningEffort: "high" }, "a1"),
    line({ type: "subagent.completed", timestamp: t(25), agentId: "a1", data: { agentName: "adversarial-reviewer", durationMs: 10000, totalTokens: 110 } }),
    ...shell("c2", 26, 28, 'aidlc engine orchestrate next --stage user-stories', '{"kind":"run-stage","stage":"user-stories"}'),
    usage(30),
    ...shell("c3", 31, 32, "aidlc engine orchestrate report --stage user-stories", '{"kind":"done"}'),
    ...shell("c4", 33, 34, "bun tools/gh-project/ticket.ts done 62 --basis x", '{"ok":false,"error":"open sub-issues"}'),
    ...shell("c5", 40, 41, "bun tools/gh-project/ticket.ts done 62 --basis x", '{"ok":true}'),
    usage(50, { inputTokens: undefined }),
    "{not json",
    line({ type: "session.shutdown", timestamp: t(60), data: { systemTokens: 9000, toolDefinitionsTokens: 15000, conversationTokens: 1234 } }),
  ];
}

describe("time breakdown", () => {
  const ex = extractEvents([
    line({ type: "session.start", timestamp: t(0), data: { sessionId: SID, context: {} } }),
    line({ type: "user.message", timestamp: t(1), data: { content: "x" } }),
    line({ type: "assistant.turn_start", timestamp: t(1), data: {} }),
    usage(2, { duration: 3000 }),
    ...shell("u1", 3, 7, "dotnet test Game.slnx", "ok"),
    ...shell("u2", 8, 10, "bun test tools", "ok"),
    ...shell("s1", 11, 12, "bun tools/godot/smoke.ts", "ok"),
    ...shell("o1", 13, 14, "git status", "ok"),
    line({ type: "tool.execution_start", timestamp: t(15), data: { toolCallId: "e1", toolName: "edit", arguments: { path: "a" } } }),
    line({ type: "tool.execution_complete", timestamp: t(16), data: { toolCallId: "e1", success: true, result: { content: "" } } }),
    line({ type: "hook.start", timestamp: t(17), data: { hookInvocationId: "h1", hookType: "preToolUse", input: {} } }),
    line({ type: "hook.end", timestamp: t(19), data: { hookInvocationId: "h1", success: true } }),
    line({ type: "assistant.turn_end", timestamp: t(20), data: {} }),
    line({ type: "user.message", timestamp: t(50), data: { content: "y" } }),
  ]);
  const by = Object.fromEntries(summarize(ex).time.map((c) => [c.id, c]));

  test("splits cumulative time into the six categories with runs and average per run", () => {
    expect(by.ut).toMatchObject({ ms: 6000, runs: 2, avgMs: 3000 });
    expect(by.test).toMatchObject({ ms: 1000, runs: 1 });
    expect(by.hooks).toMatchObject({ ms: 2000, runs: 1, avgMs: 2000 });
    expect(by.wait!.ms).toBe(30000);
    expect(by.ai!.ms).toBe(4000);
    expect(by.other!.ms).toBe(1000);
  });

  test("hook table rows carry the average per run", () => {
    expect(summarize(ex).harness.hooks[0]).toMatchObject({ runs: 1, avgMs: 2000 });
  });
});

describe("extractEvents + summarize", () => {
  const ex = extractEvents(fixture());

  test("totals token usage, AI credits and API time, reporting missing fields instead of zero", () => {
    const s = summarize(ex);
    expect(s.totals.calls).toBe(4);
    expect(s.totals.input).toBe(300);
    expect(s.totals.missing).toEqual({ input: 1 });
    expect(s.totals.output).toBe(40);
    expect(s.totals.nanoAiu).toBe(28);
    expect(s.totals.apiDurationMs).toBe(4000);
    expect(s.coverage.malformedLines).toBe(1);
    expect(s.session.ids).toEqual([SID]);
  });

  test("breaks usage down by agent and by model with effort", () => {
    const s = summarize(ex);
    expect(s.byAgent.map((a) => [a.agent, a.usage.calls])).toEqual([
      ["main", 3],
      ["adversarial-reviewer", 1],
    ]);
    expect(s.byModel).toContainEqual(expect.objectContaining({ model: "m2", effort: "high" }));
  });

  test("reports per-harness processing time and tokens, with estimates labelled", () => {
    const h = summarize(ex).harness;
    expect(h.tokenEstimate).toEqual({ status: "estimated", tokensPerByte: 0.25, basis: "sum(inputTokens)/sum(requestBodyBytes)", calls: 3 });
    expect(h.subagents).toEqual([
      expect.objectContaining({ name: "adversarial-reviewer", runs: 1, durationMs: 10000, reportedTotalTokens: 110, tokens: expect.objectContaining({ status: "exact" }) }),
    ]);
    expect(h.hooks).toEqual([
      { event: "preToolUse", runs: 1, failures: 0, durationMs: 2000, avgMs: 2000, injected: { bytes: Buffer.byteLength('{"additionalContext":"abcd"}'), tokens: { status: "estimated", value: 7 } } },
    ]);
    expect(h.skills).toEqual([{ name: "ticket-ops", loads: 1, injected: { chars: 2000, tokens: { status: "estimated", value: 500 } } }]);
    const ticket = h.scripts.find((x) => x.name === "tools/gh-project/ticket.ts");
    expect(ticket).toMatchObject({ kind: "repo-tool", runs: 2, durationMs: 2000 });
    expect(h.scripts.find((x) => x.name === "aidlc engine orchestrate")).toMatchObject({ kind: "aidlc-cli", runs: 2 });
    expect(h.instructions).toEqual({ status: "exact", source: "session.shutdown", systemTokens: 9000, toolDefinitionsTokens: 15000 });
  });

  test("never echoes prompts or hook inputs", () => {
    expect(JSON.stringify(summarize(ex))).not.toContain(SECRET_PROMPT);
  });

  test("restricts every section to a time window", () => {
    const s = summarize(ex, { from: Date.parse(t(29)), to: Date.parse(t(33)) });
    expect(s.totals.calls).toBe(1);
    expect(s.harness.subagents).toEqual([]);
    expect(s.harness.hooks).toEqual([]);
  });
});

describe("intervals", () => {
  const ex = extractEvents(fixture());

  test("derives ticket intervals from successful start and done commands only", () => {
    const iv = intervals(ex);
    expect(iv.tickets).toEqual([{ id: "62", from: t(2), to: t(41), status: "closed", overlaps: [] }]);
  });

  test("derives stage intervals from run-stage directives and report", () => {
    expect(intervals(ex).stages).toEqual([{ id: "user-stories", from: t(28), to: t(32), status: "closed" }]);
  });

  test("keeps an interval open when no successful done exists and flags overlaps", () => {
    const lines = [
      ...shell("a", 1, 2, "bun tools/git/start-ticket.ts 1 --agent x", '{"ok":true,"issue":1}'),
      ...shell("b", 3, 4, "bun tools/git/start-ticket.ts 2 --agent x", '{"ok":true,"issue":2}'),
      ...shell("c", 5, 6, "bun tools/gh-project/ticket.ts done 2 --basis y", '{"ok":true}'),
      ...shell("d", 7, 8, "bun tools/gh-project/ticket.ts done 3 --basis y", '{"ok":true}'),
    ];
    const iv = intervals(extractEvents(lines));
    expect(iv.tickets).toEqual([
      { id: "1", from: t(1), to: null, status: "open", overlaps: ["2"] },
      { id: "2", from: t(3), to: t(6), status: "closed", overlaps: ["1"] },
    ]);
    expect(iv.unmatched).toEqual([{ kind: "ticket-done", id: "3", at: t(8) }]);
  });
});

describe("command attribution", () => {
  const scripts = (lines: string[]) => summarize(extractEvents(lines)).harness.scripts.map((s) => s.name).sort();

  test("does not count commands that only mention a script or aidlc", () => {
    const lines = [
      ...shell("g", 1, 2, "git --no-pager diff HEAD -- tools/token-usage/hook.ts", ""),
      ...shell("r", 3, 4, 'rg -n "aidlc secret-word" docs', ""),
      ...shell("c", 5, 6, "Get-Content tools/gh-project/ticket.ts", ""),
    ];
    expect(scripts(lines)).toEqual([]);
  });

  test("names unknown aidlc subcommands generically", () => {
    expect(scripts(shell("a", 1, 2, "aidlc engine secret-word --x", "{}"))).toEqual(["aidlc engine <other>"]);
  });

  test("normalizes absolute script paths to the repository-relative path", () => {
    expect(scripts(shell("a", 1, 2, "bun C:\\user\\repo.wt\\62\\tools\\gh-project\\ticket.ts list", '{"ok":true}'))).toEqual(["tools/gh-project/ticket.ts"]);
  });
});

describe("ticket boundaries", () => {
  const ids = (lines: string[]) => extractEvents(lines).boundaries.map((b) => `${b.kind}:${b.id}`);

  test("ignores ticket commands that are only mentioned", () => {
    expect(ids(shell("a", 1, 2, 'rg -n "bun tools/gh-project/ticket.ts done 71" docs', '{"ok":true}'))).toEqual([]);
  });

  test("judges each chained ticket command by its own JSON line", () => {
    const lines = shell(
      "a",
      1,
      2,
      "bun tools/gh-project/ticket.ts done 70 --basis x; bun tools/gh-project/ticket.ts done 71 --basis y",
      '{"ok":true,"issue":70}\n{"ok":false,"error":"open sub-issues"}',
    );
    expect(ids(lines)).toEqual(["ticket-done:70"]);
  });

  test("records nothing from a chain whose verdict lines cannot be paired one to one", () => {
    const lines = shell(
      "a",
      1,
      2,
      "bun tools/atdd/coverage.ts; bun tools/git/start-ticket.ts 62 --agent a; bun tools/gh-project/ticket.ts done 61 --basis x",
      '{"pass":true}\n{"ok":false,"error":"claimed"}\n{"ok":true}',
    );
    expect(ids(lines)).toEqual([]);
  });

  test("ignores a ticket number that is only an option value", () => {
    expect(ids(shell("a", 1, 2, "bun tools/gh-project/ticket.ts done --project 7", '{"ok":true}'))).toEqual([]);
  });

  test("reads the ticket number after options and records the session", () => {
    const ex = extractEvents([
      line({ type: "session.start", timestamp: t(0), data: { sessionId: SID, context: {} } }),
      ...shell("a", 1, 2, "bun tools/git/start-ticket.ts --agent copilot 72 --worktree", '{"ok":true}'),
    ]);
    expect(ex.boundaries).toEqual([{ kind: "ticket-start", id: "72", at: Date.parse(t(1)), sessionId: SID }]);
  });
});

describe("tool times under fused (replayed) tool events", () => {
  const args = (command: string) => ({ command, description: "d" });
  const pre = (hook: string, at: number, end: number, calls: { id: string; command: string }[]) => [
    line({
      type: "hook.start",
      timestamp: t(at),
      data: { hookInvocationId: hook, hookType: "preToolUse", input: { toolCalls: calls.map((c) => ({ id: c.id, name: "powershell", args: args(c.command) })) } },
    }),
    line({ type: "hook.end", timestamp: t(end), data: { hookInvocationId: hook, hookType: "preToolUse", success: true } }),
  ];
  const post = (hook: string, at: number, end: number, command: string) => [
    line({ type: "hook.start", timestamp: t(at), data: { hookInvocationId: hook, hookType: "postToolUse", input: { toolName: "powershell", toolArgs: args(command) } } }),
    line({ type: "hook.end", timestamp: t(end), data: { hookInvocationId: hook, hookType: "postToolUse", success: true } }),
  ];
  const replayed = (id: string, at: number, command: string, result: string) => [
    line({ type: "tool.execution_start", timestamp: t(at), data: { toolCallId: id, toolName: "powershell", arguments: args(command) } }),
    line({ type: "tool.execution_complete", timestamp: t(at), data: { toolCallId: id, success: true, result: { content: result } } }),
  ];

  test("uses the end of the pre-tool hook and the start of the post-tool hook", () => {
    const cmd = "bun tools/git/start-ticket.ts 70 --agent copilot";
    const ex = extractEvents([...pre("h1", 10, 11, [{ id: "x", command: cmd }]), ...post("h2", 25, 26, cmd), ...replayed("x", 100, cmd, '{"ok":true}')]);
    expect(ex.tools[0]).toMatchObject({ at: Date.parse(t(11)), endAt: Date.parse(t(25)) });
    expect(ex.boundaries).toEqual([{ kind: "ticket-start", id: "70", at: Date.parse(t(11)), sessionId: null }]);
  });

  test("pairs identical commands with post-tool hooks in order", () => {
    const cmd = "bun tools/gh-project/ticket.ts done 71 --basis b";
    const ex = extractEvents([
      ...pre("h1", 1, 2, [{ id: "a", command: cmd }]),
      ...post("h2", 5, 6, cmd),
      ...pre("h3", 10, 11, [{ id: "b", command: cmd }]),
      ...post("h4", 20, 21, cmd),
      ...replayed("a", 50, cmd, '{"ok":true}'),
      ...replayed("b", 50, cmd, '{"ok":true}'),
    ]);
    expect(ex.tools.map((x) => [x.at, x.endAt])).toEqual([
      [Date.parse(t(2)), Date.parse(t(5))],
      [Date.parse(t(11)), Date.parse(t(20))],
    ]);
    expect(ex.boundaries.map((b) => b.at)).toEqual([Date.parse(t(5)), Date.parse(t(20))]);
  });

  test("matches a post-tool hook whose arguments a pre-tool hook rewrote, by tool name and description", () => {
    const cmd = "aidlc engine orchestrate report --stage s1";
    const ex = extractEvents([
      ...pre("h1", 1, 2, [{ id: "a", command: cmd }]),
      ...post("h2", 9, 10, "aidlc engine orchestrate report --aidlc-attempt-id x1 --stage s1"),
      ...replayed("a", 50, cmd, "{}"),
    ]);
    expect(ex.boundaries).toEqual([{ kind: "stage-report", id: "s1", at: Date.parse(t(9)), sessionId: null }]);
  });

  test("a failed call ends at its postToolUseFailure hook and does not steal the retry's post hook", () => {
    const cmd = "bun tools/git/start-ticket.ts 73";
    const ex = extractEvents([
      ...pre("h1", 1, 2, [{ id: "a", command: cmd }]),
      line({ type: "hook.start", timestamp: t(3), data: { hookInvocationId: "h2", hookType: "postToolUseFailure", input: { toolName: "powershell", toolArgs: args(cmd) } } }),
      ...pre("h3", 10, 11, [{ id: "b", command: cmd }]),
      ...post("h4", 20, 21, cmd),
      ...replayed("a", 100, cmd, '{"ok":false}'),
      ...replayed("b", 100, cmd, '{"ok":true}'),
    ]);
    expect(ex.tools.map((x) => [x.at, x.endAt])).toEqual([
      [Date.parse(t(2)), Date.parse(t(3))],
      [Date.parse(t(11)), Date.parse(t(20))],
    ]);
    expect(ex.boundaries.map((b) => b.at)).toEqual([Date.parse(t(11))]);
  });

  test("does not match by description when several waiting calls share it", () => {
    const y = "bun tools/git/start-ticket.ts 70";
    const x = "aidlc engine orchestrate next";
    const ex = extractEvents([
      ...pre("h1", 1, 2, [
        { id: "y", command: y },
        { id: "x", command: x },
      ]),
      ...post("h2", 5, 6, "aidlc engine orchestrate next --aidlc-attempt-id z"),
      ...post("h3", 40, 41, y),
      ...replayed("y", 100, y, '{"ok":true}'),
      ...replayed("x", 100, x, "{}"),
    ]);
    expect(ex.tools.map((v) => [v.name, v.endAt])).toEqual([
      ["tools/git/start-ticket.ts", Date.parse(t(40))],
      ["aidlc engine orchestrate", Date.parse(t(100))],
    ]);
  });

  test("falls back to the tool events when no hook was recorded for the call", () => {
    const cmd = "bun tools/git/start-ticket.ts 72";
    const ex = extractEvents([...pre("h1", 1, 2, [{ id: "other", command: "git status" }]), ...shell("y", 30, 31, cmd, '{"ok":true}')]);
    expect(ex.tools[0]).toMatchObject({ at: Date.parse(t(30)), endAt: Date.parse(t(31)) });
  });
});

describe("summarize windows and shutdowns", () => {
  test("accepts several windows and counts each record once", () => {
    const ex = extractEvents([usage(1), usage(5), usage(9)]);
    const s = summarize(ex, [
      { from: Date.parse(t(0)), to: Date.parse(t(2)) },
      { from: Date.parse(t(1)), to: Date.parse(t(6)) },
    ]);
    expect(s.totals.calls).toBe(2);
    expect(s.window).toEqual([
      { from: t(0), to: t(2) },
      { from: t(1), to: t(6) },
    ]);
  });

  test("uses the latest shutdown for instructions, whatever the input order", () => {
    const late = line({ type: "session.shutdown", timestamp: t(90), data: { systemTokens: 2, toolDefinitionsTokens: 3 } });
    const early = line({ type: "session.shutdown", timestamp: t(10), data: { systemTokens: 1, toolDefinitionsTokens: 1 } });
    expect(summarize(mergeExtracted([extractEvents([late]), extractEvents([early])])).harness.instructions).toMatchObject({ systemTokens: 2 });
  });
});

describe("findTicketDone", () => {
  test("returns tickets closed successfully in a chunk of events", () => {
    expect(findTicketDone(fixture())).toEqual(["62"]);
  });
});

describe("compareSummaries", () => {
  test("shows before/after deltas with conditions and does not claim causality", () => {
    const a = summarize(extractEvents(fixture()));
    const b = summarize(extractEvents([usage(1, { inputTokens: 50, model: "m3", reasoningEffort: "low" })]));
    const c = compareSummaries(a, b);
    expect(c.totals.input).toEqual({ before: 300, after: 50, delta: -250, ratio: 50 / 300 });
    expect(c.perCall.input.before).toBe(100);
    expect(c.conditions.after.models).toEqual(["m3"]);
    expect(c.conditions.after.efforts).toEqual(["low"]);
    expect(c.note).toContain("not controlled");
  });
});

describe("ticketSpan", () => {
  const iv = (id: string, from: number, to: number | null) => ({ id, from: t(from), to: to === null ? null : t(to), status: to === null ? ("open" as const) : ("closed" as const), overlaps: [] });
  const done = (id: string, at: number) => ({ kind: "ticket-done" as const, id, at: Date.parse(t(at)), sessionId: null });
  const ex = (...b: ReturnType<typeof done>[]) => ({ ...extractEvents([]), boundaries: b });
  const now = Date.parse(t(500));
  type Ok = { parts: { id: string; from: number; to: number; overlaps: string[] }[] };
  const parts = (r: unknown) => (r as Ok).parts.map((p) => [p.id, (p.from - Date.parse(t(0))) / 1000, (p.to - Date.parse(t(0))) / 1000, p.overlaps]);

  test("clips children to the parent window and flags children outside it", () => {
    expect(parts(ticketSpan("70", ["71"], [iv("70", 10, 50), iv("71", 40, 80)], ex(), now))).toEqual([["71", 40, 50, []]]);
    const r = ticketSpan("70", ["71"], [iv("70", 10, 50)], ex(done("71", 5)), now) as Ok & { outside: string[] };
    expect(parts(r)).toEqual([
      ["71", 10, 10, []],
      ["(rest)", 10, 50, []],
    ]);
    expect(r.outside).toEqual(["71"]);
  });

  test("drops duplicate children and flags overlapping parts", () => {
    expect(parts(ticketSpan("70", ["71", "71"], [iv("70", 10, 50), iv("71", 10, 30)], ex(), now))).toEqual([
      ["71", 10, 30, []],
      ["(rest)", 30, 50, []],
    ]);
    expect(parts(ticketSpan("70", ["71", "72"], [iv("70", 10, 50), iv("71", 10, 30), iv("72", 20, 40)], ex(), now))).toEqual([
      ["71", 10, 30, ["72"]],
      ["72", 20, 40, ["71"]],
      ["(rest)", 40, 50, []],
    ]);
  });

  test("explains why a parent whose children only have a done has no window", () => {
    const r = ticketSpan("69", ["71", "72"], [], ex(done("71", 20), done("72", 30)), now) as { error: string };
    expect(r.error).toContain("only a done");
  });
});