// Extract token usage, interval boundaries and per-harness timings from Copilot session events.jsonl lines.
// Pure functions only; the CLI lives in report.ts and the hook in hook.ts. Prompts, tool arguments and
// results are never copied into the output: only numbers, model/agent/skill/hook names and script paths.

import { type Invocation, parseInvocations } from "./commands.ts";
import { CATEGORIES, type CategoryId, classifyTool } from "./time-categories.ts";

type Json = unknown;
type UsageField = "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "nanoAiu" | "apiDurationMs";

const USAGE_FIELDS: readonly UsageField[] = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "nanoAiu", "apiDurationMs"];

export interface UsageRecord {
  at: number;
  sessionId: string | null;
  agentId: string | null;
  model: string | null;
  effort: string | null;
  values: Partial<Record<UsageField, number>>;
  requestBytes: number | null;
}

export interface Usage extends Record<UsageField, number> {
  calls: number;
  missing: Partial<Record<UsageField, number>>;
}

interface SubagentRun {
  agentId: string;
  name: string;
  startAt: number;
  durationMs: number | null;
  totalTokens: number | null;
}

interface HookRun {
  at: number;
  event: string;
  durationMs: number | null;
  success: boolean | null;
  outputBytes: number;
}

interface ToolRun {
  at: number;
  endAt: number | null;
  name: string;
  kind: "repo-tool" | "aidlc-cli";
  chained: boolean;
  success: boolean | null;
  resultBytes: number;
}

interface TimedRun {
  at: number;
  endAt: number;
  category: "ai" | "ut" | "test" | "other";
}

interface Wait {
  at: number;
  endAt: number;
}

interface SkillLoad {
  at: number;
  name: string;
  chars: number;
}

interface Shutdown {
  at: number;
  systemTokens: number | null;
  toolDefinitionsTokens: number | null;
}

export type BoundaryKind = "ticket-start" | "ticket-done" | "stage-activity" | "stage-report";

export interface Boundary {
  kind: BoundaryKind;
  id: string | null;
  at: number;
  sessionId: string | null;
}

export interface SessionMeta {
  id: string;
  cwd: string | null;
  gitRoot: string | null;
}

export interface Extracted {
  sessions: SessionMeta[];
  usage: UsageRecord[];
  subagents: SubagentRun[];
  hooks: HookRun[];
  tools: ToolRun[];
  timed: TimedRun[];
  waits: Wait[];
  skills: SkillLoad[];
  shutdowns: Shutdown[];
  boundaries: Boundary[];
  first: number | null;
  last: number | null;
  malformedLines: number;
}

export interface Window {
  from: number;
  to: number;
}

const obj = (v: Json): Record<string, Json> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Json>) : {});
const num = (v: Json): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: Json): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const bytes = (v: Json): number => (v === undefined || v === null ? 0 : Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v)));
const time = (v: Json): number | null => {
  const s = str(v);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
};

const START_TICKET_SCRIPT = "tools/git/start-ticket.ts";
const TICKET_SCRIPT = "tools/gh-project/ticket.ts";

// A sole repo script succeeds when its output reports ok:true and nothing reports ok:false.
const succeeded = (output: string): boolean => /"ok"\s*:\s*true/.test(output) && !/"ok"\s*:\s*false/.test(output);

// Repo scripts print one JSON verdict line each, so in a chain the n-th verdict belongs to the n-th repo script.
function verdicts(output: string): boolean[] {
  const result: boolean[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const text = raw.trim();
    if (!text.startsWith("{")) continue;
    try {
      const ok = obj(JSON.parse(text)).ok;
      if (typeof ok === "boolean") result.push(ok);
    } catch {
      // not a verdict line
    }
  }
  return result;
}

// The ticket number is the first plain integer argument that is not an option's value.
function ticketNumber(args: string[]): string | null {
  const free = args.find((a, i) => /^#?\d+$/.test(a) && (i === 0 || !args[i - 1]!.startsWith("-")));
  return free?.replace("#", "") ?? null;
}

const optionValue = (args: string[], name: string): string | null => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("-") ? args[i + 1]! : null;
};

function firstJson(output: string): Record<string, Json> {
  const start = output.indexOf("{");
  if (start < 0) return {};
  for (const candidate of [output.slice(start), output.slice(start).split(/\r?\n/)[0] ?? ""]) {
    try {
      return obj(JSON.parse(candidate));
    } catch {
      // try the next candidate
    }
  }
  return {};
}

function boundariesFor(invocations: Invocation[], output: string, startAt: number, endAt: number, sessionId: string | null): Boundary[] {
  const result: Boundary[] = [];
  const repoTools = invocations.filter((i) => i.kind === "repo-tool");
  const lines = repoTools.length > 1 ? verdicts(output) : [];
  // Pair verdicts only when every repo script printed exactly one; otherwise a shifted pairing could misjudge success.
  const paired = repoTools.length > 1 && lines.length === repoTools.length;
  repoTools.forEach((inv, n) => {
    const ok = repoTools.length === 1 ? succeeded(output) : paired && lines[n] === true;
    if (!ok) return;
    if (inv.name === START_TICKET_SCRIPT) {
      const id = ticketNumber(inv.args);
      if (id) result.push({ kind: "ticket-start", id, at: startAt, sessionId });
    } else if (inv.name === TICKET_SCRIPT && inv.args[0] === "done") {
      const id = ticketNumber(inv.args.slice(1));
      if (id) result.push({ kind: "ticket-done", id, at: endAt, sessionId });
    }
  });
  for (const inv of invocations) {
    if (inv.name !== "aidlc engine orchestrate") continue;
    const verb = inv.args[2];
    const directive = firstJson(output);
    const stage = str(directive.stage);
    if (verb === "report") {
      result.push({ kind: "stage-report", id: optionValue(inv.args, "--stage") ?? stage, at: endAt, sessionId });
    } else if (stage && (directive.kind === "run-stage" || directive.kind === "load-steering")) {
      result.push({ kind: "stage-activity", id: stage, at: endAt, sessionId });
    }
  }
  return result;
}

export function extractEvents(lines: Iterable<string>, sessionIdHint: string | null = null): Extracted {
  const extractor = createExtractor(sessionIdHint);
  for (const line of lines) extractor.push(line);
  return extractor.finish();
}

// Streaming form for large transcripts: feed one line at a time, then call finish() once.
export function createExtractor(sessionIdHint: string | null = null): { push(line: string): void; finish(): Extracted } {
  const ex: Extracted = {
    sessions: [],
    usage: [],
    subagents: [],
    hooks: [],
    tools: [],
    timed: [],
    waits: [],
    skills: [],
    shutdowns: [],
    boundaries: [],
    first: null,
    last: null,
    malformedLines: 0,
  };
  let sessionId = sessionIdHint;
  const pendingTools = new Map<string, { at: number; command: string | undefined; toolName: string | null }>();
  let turnEndedAt: number | null = null;
  const pendingHooks = new Map<string, { at: number; event: string }>();
  const subagents = new Map<string, SubagentRun>();
  // Fused models write tool.execution_* at commit time, so the real run is taken from the hooks around it:
  // it starts when the pre-tool hook ends (which names the call ids) and ends when the post-tool hook starts
  // (which names only the tool and its arguments, so calls are matched by those in order).
  const preHookCalls = new Map<string, string[]>();
  const realStart = new Map<string, number>();
  const realEnd = new Map<string, number>();
  const awaitingPost: { id: string; key: string; loose: string }[] = [];
  const callKey = (name: Json | undefined, args: Json | undefined) => `${str(name) ?? ""}\u0000${JSON.stringify(args ?? null)}`;
  // Pre-tool hooks may rewrite arguments (AI-DLC adds --aidlc-attempt-id, extends task prompts), so a post hook
  // that matches no call exactly is matched by tool name and description.
  const looseKey = (name: Json | undefined, args: Json | undefined) => `${str(name) ?? ""}\u0000${str(obj(args).description) ?? ""}`;

  const push = (raw: string): void => {
    if (!raw.trim()) return;
    let event: Record<string, Json>;
    try {
      event = obj(JSON.parse(raw));
    } catch {
      ex.malformedLines++;
      return;
    }
    const at = time(event.timestamp);
    if (at === null) return;
    ex.first = ex.first === null ? at : Math.min(ex.first, at);
    ex.last = ex.last === null ? at : Math.max(ex.last, at);
    const data = obj(event.data);
    const agentId = str(event.agentId);

    switch (event.type) {
      case "session.start":
      case "session.resume": {
        const context = obj(data.context);
        sessionId = str(data.sessionId) ?? sessionId;
        if (sessionId && !ex.sessions.some((s) => s.id === sessionId)) {
          ex.sessions.push({ id: sessionId, cwd: str(context.cwd), gitRoot: str(context.gitRoot) });
        }
        break;
      }
      case "session.usage_record": {
        const u = obj(data.usage);
        const values: Partial<Record<UsageField, number>> = {};
        const pairs: [UsageField, Json][] = [
          ["input", u.inputTokens],
          ["output", u.outputTokens],
          ["cacheRead", u.cacheReadTokens],
          ["cacheWrite", u.cacheWriteTokens],
          ["reasoning", u.reasoningTokens],
          ["nanoAiu", obj(u.copilotUsage).totalNanoAiu],
          ["apiDurationMs", u.duration],
        ];
        for (const [field, value] of pairs) {
          const n = num(value);
          if (n !== null) values[field] = n;
        }
        ex.usage.push({ at, sessionId, agentId, model: str(u.model), effort: str(u.reasoningEffort), values, requestBytes: num(u.requestBodyBytes) });
        break;
      }
      case "subagent.started":
        if (agentId) {
          const run: SubagentRun = { agentId, name: str(data.agentName) ?? "unknown", startAt: at, durationMs: null, totalTokens: null };
          subagents.set(agentId, run);
          ex.subagents.push(run);
        }
        break;
      case "subagent.completed": {
        const run = agentId ? subagents.get(agentId) : undefined;
        if (run) {
          run.durationMs = num(data.durationMs) ?? at - run.startAt;
          run.totalTokens = num(data.totalTokens);
        }
        break;
      }
      case "hook.start": {
        const id = str(data.hookInvocationId);
        const hookType = str(data.hookType);
        if (id) pendingHooks.set(id, { at, event: hookType ?? "unknown" });
        const input = obj(data.input);
        if (hookType === "preToolUse") {
          const ids: string[] = [];
          for (const call of Array.isArray(input.toolCalls) ? input.toolCalls : []) {
            const c = obj(call);
            const callId = str(c.id);
            if (!callId) continue;
            ids.push(callId);
            realStart.set(callId, at);
            awaitingPost.push({ id: callId, key: callKey(c.name, c.args), loose: looseKey(c.name, c.args) });
          }
          if (id && ids.length > 0) preHookCalls.set(id, ids);
        } else if (hookType === "postToolUse" || hookType === "postToolUseFailure") {
          const key = callKey(input.toolName, input.toolArgs);
          let i = awaitingPost.findIndex((w) => w.key === key);
          if (i < 0 && str(obj(input.toolArgs).description)) {
            // Only an unambiguous description match is trusted.
            const loose = looseKey(input.toolName, input.toolArgs);
            const candidates = awaitingPost.flatMap((w, n) => (w.loose === loose ? [n] : []));
            if (candidates.length === 1) i = candidates[0]!;
          }
          if (i >= 0) realEnd.set(awaitingPost.splice(i, 1)[0]!.id, at);
        }
        break;
      }
      case "hook.end": {
        const id = str(data.hookInvocationId);
        const start = id ? pendingHooks.get(id) : undefined;
        if (id) pendingHooks.delete(id);
        for (const callId of (id && preHookCalls.get(id)) || []) realStart.set(callId, at);
        if (id) preHookCalls.delete(id);
        ex.hooks.push({
          at: start?.at ?? at,
          event: start?.event ?? str(data.hookType) ?? "unknown",
          durationMs: start ? at - start.at : null,
          success: typeof data.success === "boolean" ? data.success : null,
          outputBytes: bytes(data.output),
        });
        break;
      }
      case "tool.execution_start": {
        const id = str(data.toolCallId);
        const command = str(obj(data.arguments).command);
        if (id) pendingTools.set(id, { at, command: command ?? undefined, toolName: str(data.toolName) });
        break;
      }
      case "tool.execution_complete": {
        const id = str(data.toolCallId);
        const start = id ? pendingTools.get(id) : undefined;
        if (!id) break;
        const hookedStart = realStart.get(id);
        const hookedEnd = realEnd.get(id);
        realStart.delete(id);
        realEnd.delete(id);
        const waiting = awaitingPost.findIndex((w) => w.id === id);
        if (waiting >= 0) awaitingPost.splice(waiting, 1);
        if (!start) break;
        pendingTools.delete(id);
        const hooked = hookedStart !== undefined && hookedEnd !== undefined && hookedStart <= hookedEnd;
        const runFrom = hooked ? hookedStart : start.at;
        const runTo = hooked ? hookedEnd : at;
        const content = obj(data.result).content;
        const output = typeof content === "string" ? content : JSON.stringify(content ?? "");
        ex.timed.push({ at: runFrom, endAt: runTo, category: classifyTool(start.toolName, start.command) });
        const found = start.command ? parseInvocations(start.command) : [];
        if (found.length > 0) {
          ex.tools.push({
            at: runFrom,
            endAt: runTo,
            name: found[0]!.name,
            kind: found[0]!.kind,
            chained: found.length > 1,
            success: typeof data.success === "boolean" ? data.success : null,
            resultBytes: bytes(content),
          });
        }
        ex.boundaries.push(...boundariesFor(found, output, runFrom, runTo, sessionId));
        break;
      }
      case "assistant.turn_start":
        if (!agentId) turnEndedAt = null;
        break;
      case "assistant.turn_end":
        if (!agentId) turnEndedAt = at;
        break;
      case "user.message":
        if (turnEndedAt !== null) ex.waits.push({ at: turnEndedAt, endAt: at });
        turnEndedAt = null;
        break;
      case "skill.invoked_ref":
        ex.skills.push({ at, name: str(data.name) ?? "unknown", chars: num(data.contentLength) ?? 0 });
        break;
      case "session.shutdown":
        ex.shutdowns.push({ at, systemTokens: num(data.systemTokens), toolDefinitionsTokens: num(data.toolDefinitionsTokens) });
        break;
    }
  };
  const finish = (): Extracted => {
    if (sessionIdHint && ex.sessions.length === 0) ex.sessions.push({ id: sessionIdHint, cwd: null, gitRoot: null });
    return ex;
  };
  return { push, finish };
}

export function mergeExtracted(parts: readonly Extracted[]): Extracted {
  const merged = extractEvents([]);
  for (const p of parts) {
    merged.sessions.push(...p.sessions);
    merged.usage.push(...p.usage);
    merged.subagents.push(...p.subagents);
    merged.hooks.push(...p.hooks);
    merged.tools.push(...p.tools);
    merged.timed.push(...p.timed);
    merged.waits.push(...p.waits);
    merged.skills.push(...p.skills);
    merged.shutdowns.push(...p.shutdowns);
    merged.boundaries.push(...p.boundaries);
    merged.malformedLines += p.malformedLines;
    if (p.first !== null) merged.first = merged.first === null ? p.first : Math.min(merged.first, p.first);
    if (p.last !== null) merged.last = merged.last === null ? p.last : Math.max(merged.last, p.last);
  }
  merged.boundaries.sort((a, b) => a.at - b.at);
  return merged;
}

function emptyUsage(): Usage {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, nanoAiu: 0, apiDurationMs: 0, missing: {} };
}

function addUsage(total: Usage, record: UsageRecord): void {
  total.calls++;
  for (const field of USAGE_FIELDS) {
    const value = record.values[field];
    if (value === undefined) total.missing[field] = (total.missing[field] ?? 0) + 1;
    else total[field] += value;
  }
}

const inWindow = (at: number, w?: Window | readonly Window[]): boolean =>
  !w || (Array.isArray(w) ? (w as readonly Window[]).some((x) => at >= x.from && at <= x.to) : at >= (w as Window).from && at <= (w as Window).to);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const isoWindow = (w: Window) => ({ from: iso(w.from)!, to: iso(w.to)! });

type Estimated = { status: "estimated"; value: number } | { status: "unavailable"; reason: string };

export interface Summary {
  session: { ids: string[]; from: string | null; to: string | null };
  window: { from: string; to: string } | { from: string; to: string }[] | null;
  coverage: { usageRecords: number; malformedLines: number };
  totals: Usage;
  byAgent: { agent: string; usage: Usage }[];
  byModel: { model: string | null; effort: string | null; usage: Usage }[];
  harness: {
    tokenEstimate: { status: "estimated"; tokensPerByte: number; basis: string; calls: number } | { status: "unavailable"; reason: string };
    subagents: { name: string; runs: number; durationMs: number; reportedTotalTokens: number | null; tokens: { status: "exact" } & Usage }[];
    hooks: { event: string; runs: number; failures: number; durationMs: number; avgMs: number; injected: { bytes: number; tokens: Estimated } }[];
    skills: { name: string; loads: number; injected: { chars: number; tokens: Estimated } }[];
    scripts: { name: string; kind: ToolRun["kind"]; runs: number; chained: number; failures: number; durationMs: number; result: { bytes: number; tokens: Estimated } }[];
    instructions: { status: "exact"; source: "session.shutdown"; systemTokens: number | null; toolDefinitionsTokens: number | null } | { status: "unavailable"; reason: string };
  };
  // Cumulative work time per category (never compared with wall-clock time); runs and average per run matter for tests and hooks.
  time: { id: CategoryId; label: string; ms: number; runs: number; avgMs: number }[];
}

export function summarize(ex: Extracted, window?: Window | readonly Window[]): Summary {
  const usage = ex.usage.filter((u) => inWindow(u.at, window));
  const totals = emptyUsage();
  const agentNames = new Map(ex.subagents.map((s) => [s.agentId, s.name]));
  const byAgent = new Map<string, Usage>();
  const byModel = new Map<string, { model: string | null; effort: string | null; usage: Usage }>();
  const byAgentId = new Map<string, Usage>();
  let estimateTokens = 0;
  let estimateBytes = 0;
  let estimateCalls = 0;

  for (const record of usage) {
    addUsage(totals, record);
    const agent = record.agentId ? (agentNames.get(record.agentId) ?? "unknown-subagent") : "main";
    if (!byAgent.has(agent)) byAgent.set(agent, emptyUsage());
    addUsage(byAgent.get(agent)!, record);
    const key = `${record.model}\u0000${record.effort}`;
    if (!byModel.has(key)) byModel.set(key, { model: record.model, effort: record.effort, usage: emptyUsage() });
    addUsage(byModel.get(key)!.usage, record);
    if (record.agentId) {
      if (!byAgentId.has(record.agentId)) byAgentId.set(record.agentId, emptyUsage());
      addUsage(byAgentId.get(record.agentId)!, record);
    }
    if (record.values.input !== undefined && record.requestBytes) {
      estimateTokens += record.values.input;
      estimateBytes += record.requestBytes;
      estimateCalls++;
    }
  }

  const ratio = estimateBytes > 0 ? estimateTokens / estimateBytes : null;
  const estimate = (size: number): Estimated =>
    ratio === null ? { status: "unavailable", reason: "no usage record reports both input tokens and request bytes" } : { status: "estimated", value: Math.round(size * ratio) };

  const subagents = new Map<string, Summary["harness"]["subagents"][number]>();
  for (const run of ex.subagents.filter((s) => inWindow(s.startAt, window))) {
    const entry = subagents.get(run.name) ?? { name: run.name, runs: 0, durationMs: 0, reportedTotalTokens: null, tokens: { status: "exact" as const, ...emptyUsage() } };
    entry.runs++;
    entry.durationMs += run.durationMs ?? 0;
    if (run.totalTokens !== null) entry.reportedTotalTokens = (entry.reportedTotalTokens ?? 0) + run.totalTokens;
    const u = byAgentId.get(run.agentId);
    if (u) {
      entry.tokens.calls += u.calls;
      for (const field of USAGE_FIELDS) {
        entry.tokens[field] += u[field];
        if (u.missing[field]) entry.tokens.missing[field] = (entry.tokens.missing[field] ?? 0) + u.missing[field]!;
      }
    }
    subagents.set(run.name, entry);
  }

  const hooks = new Map<string, { event: string; runs: number; failures: number; durationMs: number; bytes: number }>();
  for (const h of ex.hooks.filter((x) => inWindow(x.at, window))) {
    const entry = hooks.get(h.event) ?? { event: h.event, runs: 0, failures: 0, durationMs: 0, bytes: 0 };
    entry.runs++;
    if (h.success === false) entry.failures++;
    entry.durationMs += h.durationMs ?? 0;
    entry.bytes += h.outputBytes;
    hooks.set(h.event, entry);
  }

  const skills = new Map<string, { name: string; loads: number; chars: number }>();
  for (const s of ex.skills.filter((x) => inWindow(x.at, window))) {
    const entry = skills.get(s.name) ?? { name: s.name, loads: 0, chars: 0 };
    entry.loads++;
    entry.chars += s.chars;
    skills.set(s.name, entry);
  }

  const scripts = new Map<string, { name: string; kind: ToolRun["kind"]; runs: number; chained: number; failures: number; durationMs: number; bytes: number }>();
  for (const r of ex.tools.filter((x) => inWindow(x.at, window))) {
    const entry = scripts.get(r.name) ?? { name: r.name, kind: r.kind, runs: 0, chained: 0, failures: 0, durationMs: 0, bytes: 0 };
    entry.runs++;
    if (r.chained) entry.chained++;
    if (r.success === false) entry.failures++;
    entry.durationMs += r.endAt === null ? 0 : r.endAt - r.at;
    entry.bytes += r.resultBytes;
    scripts.set(r.name, entry);
  }

  const timeMs = new Map<CategoryId, { ms: number; runs: number }>(CATEGORIES.map((c) => [c.id, { ms: 0, runs: 0 }]));
  const addTime = (id: CategoryId, ms: number, runs: number) => {
    const e = timeMs.get(id)!;
    e.ms += Math.max(0, ms);
    e.runs += runs;
  };
  for (const r of ex.timed.filter((x) => inWindow(x.at, window))) addTime(r.category, r.endAt - r.at, 1);
  for (const w of ex.waits.filter((x) => inWindow(x.at, window))) addTime("wait", w.endAt - w.at, 1);
  for (const h of hooks.values()) addTime("hooks", h.durationMs, h.runs);
  addTime("ai", totals.apiDurationMs, 0);

  const shutdown = ex.shutdowns.filter((x) => inWindow(x.at, window)).reduce<Shutdown | undefined>((latest, x) => (!latest || x.at >= latest.at ? x : latest), undefined);
  const sortDesc = <T>(items: Iterable<T>, key: (x: T) => number): T[] => [...items].sort((a, b) => key(b) - key(a));
  const ids = window ? [...new Set(usage.map((u) => u.sessionId).filter((id): id is string => id !== null))] : [...new Set(ex.sessions.map((s) => s.id))];

  return {
    session: { ids, from: iso(ex.first), to: iso(ex.last) },
    window: window ? (Array.isArray(window) ? (window as readonly Window[]).map(isoWindow) : isoWindow(window as Window)) : null,
    coverage: { usageRecords: usage.length, malformedLines: ex.malformedLines },
    totals,
    time: CATEGORIES.map((c) => {
      const e = timeMs.get(c.id)!;
      return { id: c.id, label: c.label, ms: e.ms, runs: e.runs, avgMs: e.runs > 0 ? e.ms / e.runs : 0 };
    }),
    byAgent: [...byAgent].map(([agent, u]) => ({ agent, usage: u })).sort((a, b) => (a.agent === "main" ? -1 : b.agent === "main" ? 1 : b.usage.input - a.usage.input)),
    byModel: sortDesc(byModel.values(), (m) => m.usage.input),
    harness: {
      tokenEstimate:
        ratio === null
          ? { status: "unavailable", reason: "no usage record reports both input tokens and request bytes" }
          : { status: "estimated", tokensPerByte: ratio, basis: "sum(inputTokens)/sum(requestBodyBytes)", calls: estimateCalls },
      subagents: sortDesc(subagents.values(), (s) => s.durationMs),
      hooks: sortDesc(hooks.values(), (h) => h.durationMs).map((h) => ({
        event: h.event,
        runs: h.runs,
        failures: h.failures,
        durationMs: h.durationMs,
        avgMs: h.runs > 0 ? h.durationMs / h.runs : 0,
        injected: { bytes: h.bytes, tokens: estimate(h.bytes) },
      })),
      skills: sortDesc(skills.values(), (s) => s.chars).map((s) => ({ name: s.name, loads: s.loads, injected: { chars: s.chars, tokens: estimate(s.chars) } })),
      scripts: sortDesc(scripts.values(), (s) => s.durationMs).map((s) => ({
        name: s.name,
        kind: s.kind,
        runs: s.runs,
        chained: s.chained,
        failures: s.failures,
        durationMs: s.durationMs,
        result: { bytes: s.bytes, tokens: estimate(s.bytes) },
      })),
      instructions: shutdown
        ? { status: "exact", source: "session.shutdown", systemTokens: shutdown.systemTokens, toolDefinitionsTokens: shutdown.toolDefinitionsTokens }
        : { status: "unavailable", reason: "no session.shutdown event in range" },
    },
  };
}

export interface Interval {
  id: string;
  from: string;
  to: string | null;
  status: "closed" | "open";
}

export function intervals(ex: Extracted): {
  tickets: (Interval & { overlaps: string[] })[];
  stages: Interval[];
  unmatched: { kind: BoundaryKind; id: string | null; at: string }[];
} {
  const boundaries = [...ex.boundaries].sort((a, b) => a.at - b.at);
  const unmatched: { kind: BoundaryKind; id: string | null; at: string }[] = [];

  const tickets = new Map<string, { from: number; to: number | null }>();
  for (const b of boundaries) {
    if (!b.id) continue;
    if (b.kind === "ticket-start" && !tickets.has(b.id)) tickets.set(b.id, { from: b.at, to: null });
    if (b.kind === "ticket-done") {
      const open = tickets.get(b.id);
      if (!open) unmatched.push({ kind: b.kind, id: b.id, at: iso(b.at)! });
      else if (open.to === null) open.to = b.at;
    }
  }
  const ticketList = [...tickets].map(([id, v]) => ({ id, ...v }));
  const overlaps = (a: { from: number; to: number | null }, b: { from: number; to: number | null }) =>
    a.from <= (b.to ?? Number.POSITIVE_INFINITY) && b.from <= (a.to ?? Number.POSITIVE_INFINITY);

  const stages: Interval[] = [];
  const open: { current: { id: string; from: number } | null } = { current: null };
  const close = (at: number) => {
    if (open.current) stages.push({ id: open.current.id, from: iso(open.current.from)!, to: iso(at), status: "closed" });
    open.current = null;
  };
  for (const b of boundaries) {
    if (b.kind === "stage-activity" && b.id) {
      if (open.current?.id !== b.id) {
        close(b.at);
        open.current = { id: b.id, from: b.at };
      }
    } else if (b.kind === "stage-report") {
      if (open.current && (!b.id || b.id === open.current.id)) close(b.at);
      else unmatched.push({ kind: b.kind, id: b.id, at: iso(b.at)! });
    }
  }
  const tail = open.current;
  if (tail) stages.push({ id: tail.id, from: iso(tail.from)!, to: null, status: "open" });

  return {
    tickets: ticketList.map((x) => ({
      id: x.id,
      from: iso(x.from)!,
      to: iso(x.to),
      status: x.to === null ? ("open" as const) : ("closed" as const),
      overlaps: ticketList.filter((y) => y.id !== x.id && overlaps(x, y)).map((y) => y.id),
    })),
    stages,
    unmatched,
  };
}

export function windowOf(interval: Interval, now: number): Window {
  return { from: Date.parse(interval.from), to: interval.to === null ? now : Date.parse(interval.to) };
}

export interface SpanPart {
  id: string;
  own: boolean;
  from: number;
  to: number;
  overlaps: string[];
}

// A ticket's window and its split by children (clipped to that window; overlapping parts are flagged). A child with its own start keeps its own interval; a child
// closed without a start (a sub-task worked on the parent's branch) runs from the previous child's end to its done.
// A parent with no start of its own (a Unit) spans its children. Time after the last child is "(rest)".
export function ticketSpan(
  id: string,
  children: readonly string[],
  tickets: readonly (Interval & { overlaps: string[] })[],
  ex: Extracted,
  now: number,
): { error: string } | { interval: Interval & { overlaps: string[]; derived?: true }; window: Window; parts: SpanPart[]; outside: string[] } {
  const firstDone = (child: string) => {
    const at = ex.boundaries.filter((b) => b.kind === "ticket-done" && b.id === child).map((b) => b.at);
    return at.length > 0 ? Math.min(...at) : null;
  };
  const kids: { id: string; own: boolean; from: number | null; to: number | null }[] = [];
  for (const child of new Set(children)) {
    const own = tickets.find((x) => x.id === child);
    if (own) kids.push({ id: child, own: true, from: Date.parse(own.from), to: own.to === null ? null : Date.parse(own.to) });
    else {
      const done = firstDone(child);
      if (done === null) return { error: `child ticket ${child} has no successful start or done in this repository's sessions` };
      kids.push({ id: child, own: false, from: null, to: done });
    }
  }
  const own = tickets.find((x) => x.id === id);
  let interval: Interval & { overlaps: string[]; derived?: true };
  if (own) interval = own;
  else {
    const starts = kids.flatMap((k) => (k.from === null ? [] : [k.from]));
    if (starts.length === 0) {
      return { error: `ticket ${id} has no successful start, and its children have only a done, so its window cannot be derived` };
    }
    const open = kids.some((k) => k.to === null);
    const ends = kids.flatMap((k) => (k.to === null ? [] : [k.to]));
    const to = open || ends.length === 0 ? null : Math.max(...ends);
    interval = { id, from: iso(Math.min(...starts))!, to: iso(to), status: to === null ? "open" : "closed", overlaps: [], derived: true };
  }
  const window = windowOf(interval, now);
  const clip = (ms: number) => Math.min(Math.max(ms, window.from), window.to);
  const parts: SpanPart[] = [];
  let cursor = window.from;
  for (const k of [...kids].sort((a, b) => (a.to ?? Number.POSITIVE_INFINITY) - (b.to ?? Number.POSITIVE_INFINITY))) {
    // Parts are clipped to the parent window so the breakdown never counts usage outside the ticket.
    const to = clip(k.to ?? window.to);
    parts.push({ id: k.id, own: k.own, from: Math.min(clip(k.from ?? cursor), to), to, overlaps: [] });
    cursor = Math.max(cursor, to);
  }
  if (kids.length > 0 && cursor < window.to) parts.push({ id: "(rest)", own: false, from: cursor, to: window.to, overlaps: [] });
  // Overlapping parts double-count their shared time; they are flagged rather than silently split.
  for (const p of parts) p.overlaps = parts.filter((q) => q !== p && q.from < p.to && p.from < q.to).map((q) => q.id);
  // Children wholly outside the parent window are clipped to zero length; they are named so this is not silent.
  const outside = kids.filter((k) => (k.to ?? window.to) <= window.from || (k.from ?? window.from) >= window.to).map((k) => k.id);
  return { interval, window, parts, outside };
}

export function findTicketDone(lines: Iterable<string>): string[] {
  const ids = extractEvents(lines)
    .boundaries.filter((b) => b.kind === "ticket-done" && b.id)
    .map((b) => b.id!);
  return [...new Set(ids)];
}

type Delta = { before: number; after: number; delta: number; ratio: number | null };
const delta = (before: number, after: number): Delta => ({ before, after, delta: after - before, ratio: before === 0 ? null : after / before });

export function compareSummaries(before: Summary, after: Summary) {
  const fields = USAGE_FIELDS;
  // Average over calls that reported the field, so missing values are not counted as zero.
  const perCall = (s: Summary, f: UsageField) => {
    const reported = s.totals.calls - (s.totals.missing[f] ?? 0);
    return reported <= 0 ? 0 : s.totals[f] / reported;
  };
  const conditions = (s: Summary) => {
    const windows = s.window === null ? [] : Array.isArray(s.window) ? s.window : [s.window];
    return {
      from: windows.length > 0 ? windows.map((w) => w.from).sort()[0]! : s.session.from,
      to: windows.length > 0 ? windows.map((w) => w.to).sort().at(-1)! : s.session.to,
      windows: windows.length,
      calls: s.totals.calls,
      missing: s.totals.missing,
      models: [...new Set(s.byModel.map((m) => m.model).filter((m): m is string => m !== null))].sort(),
      efforts: [...new Set(s.byModel.map((m) => m.effort).filter((e): e is string => e !== null))].sort(),
    };
  };
  const harnessTotals = (s: Summary) => ({
    subagentMs: s.harness.subagents.reduce((n, x) => n + x.durationMs, 0),
    subagentInput: s.harness.subagents.reduce((n, x) => n + x.tokens.input, 0),
    hookMs: s.harness.hooks.reduce((n, x) => n + x.durationMs, 0),
    scriptMs: s.harness.scripts.reduce((n, x) => n + x.durationMs, 0),
    skillChars: s.harness.skills.reduce((n, x) => n + x.injected.chars, 0),
  });
  const hb = harnessTotals(before);
  const ha = harnessTotals(after);
  return {
    totals: Object.fromEntries(fields.map((f) => [f, delta(before.totals[f], after.totals[f])])) as Record<UsageField, Delta>,
    perCall: Object.fromEntries(fields.map((f) => [f, delta(perCall(before, f), perCall(after, f))])) as Record<UsageField, Delta>,
    harness: Object.fromEntries(Object.keys(hb).map((k) => [k, delta(hb[k as keyof typeof hb], ha[k as keyof typeof ha])])),
    conditions: { before: conditions(before), after: conditions(after) },
    note: "Conditions are not controlled; read differences as trends, not causal effects or costs.",
  };
}
