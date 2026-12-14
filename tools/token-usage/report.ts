// Token and harness usage reports from Copilot session events.jsonl, kept local under <repo>/.token-usage/.
// Usage: bun tools/token-usage/report.ts <sessions | session [--session <id>] | ticket <n> [--strict] [--children <a,b>] | stage <slug> |
//        pending [--exclude <id>] | compare <before.json> <after.json>> [--save] [--state-dir <dir>] [--root <dir>]
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { compareSummaries, createExtractor, type Extracted, intervals, mergeExtracted, summarize, type Summary, ticketSpan, type Window, windowOf } from "./events.ts";
import { writeHtml } from "./html.ts";
import { dataDir, defaultStateDir, listRegistry, repoRoot, SESSION_ID } from "./store.ts";

export interface Context {
  stateDir: string;
  root: string;
  now: number;
}

export interface SessionFile {
  id: string;
  path: string;
  cwd: string | null;
  mtimeMs: number;
  bytes: number;
}

export type Result = { ok: boolean; error?: string; [k: string]: unknown };

const HEADER_LINES = 50;

const iso = (ms: number) => new Date(ms).toISOString();

const norm = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

export function belongsToRepo(path: string | null, root: string): boolean {
  if (!path) return false;
  const p = norm(path);
  const r = norm(root);
  return p === r || p.startsWith(`${r}/`) || p.startsWith(`${r}.wt/`);
}

async function* readLines(path: string, maxLines = Number.POSITIVE_INFINITY): AsyncGenerator<string> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  let count = 0;
  try {
    for await (const line of reader) {
      yield line;
      if (++count >= maxLines) break;
    }
  } finally {
    reader.close();
    stream.destroy();
  }
}

export async function readSession(path: string, id: string): Promise<Extracted> {
  const extractor = createExtractor(id);
  for await (const line of readLines(path)) extractor.push(line);
  return extractor.finish();
}

async function sessionCwd(path: string): Promise<string | null> {
  for await (const line of readLines(path, HEADER_LINES)) {
    if (!line.includes('"session.start"') && !line.includes('"session.resume"')) continue;
    try {
      const context = (JSON.parse(line) as { data?: { context?: { cwd?: unknown; gitRoot?: unknown } } }).data?.context;
      const value = context?.gitRoot ?? context?.cwd;
      if (typeof value === "string") return value;
    } catch {
      // keep scanning the header
    }
  }
  return null;
}

export async function listRepoSessions(ctx: Context): Promise<SessionFile[]> {
  const candidates = new Map<string, string>();
  if (existsSync(ctx.stateDir)) {
    for (const entry of readdirSync(ctx.stateDir, { withFileTypes: true })) {
      if (entry.isDirectory() && SESSION_ID.test(entry.name)) candidates.set(entry.name, join(ctx.stateDir, entry.name, "events.jsonl"));
    }
  }
  for (const [id, info] of Object.entries(listRegistry(ctx.root))) {
    if (SESSION_ID.test(id)) candidates.set(id, info.transcriptPath);
  }
  const sessions: SessionFile[] = [];
  // Several ids can name the same transcript (subagent runs); each file is one session, counted once.
  const seenPaths = new Set<string>();
  for (const [id, path] of candidates) {
    if (!existsSync(path) || seenPaths.has(norm(path))) continue;
    seenPaths.add(norm(path));
    const cwd = await sessionCwd(path);
    if (!belongsToRepo(cwd, ctx.root)) continue;
    const st = statSync(path);
    sessions.push({ id, path, cwd, mtimeMs: st.mtimeMs, bytes: st.size });
  }
  return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
}


async function readParts(sessions: SessionFile[]): Promise<{ id: string; ex: Extracted }[]> {
  const parts: { id: string; ex: Extracted }[] = [];
  for (const s of sessions) parts.push({ id: s.id, ex: await readSession(s.path, s.id) });
  return parts;
}

// The json is the source of truth; the html is derived from it, so a rendering failure never loses the saved report.
function save(ctx: Context, kind: "sessions" | "tickets" | "stages", id: string, report: Record<string, unknown>): { saved: string; html?: string; htmlError?: string } {
  const dir = join(dataDir(ctx.root), kind);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  writeFileSync(path, `${JSON.stringify({ ...report, savedAt: new Date(ctx.now).toISOString() }, null, 2)}\n`);
  try {
    return { saved: path, html: writeHtml(path) };
  } catch (error) {
    return { saved: path, htmlError: error instanceof Error ? error.message : "html rendering failed" };
  }
}

function loadSummary(path: string): Summary {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { summary?: Summary; totals?: unknown };
  if (parsed.summary) return parsed.summary;
  if (parsed.totals) return parsed as unknown as Summary;
  throw new Error(`no summary in ${path}`);
}

async function sessionReport(ctx: Context, session: SessionFile, doSave: boolean): Promise<Result> {
  const summary = summarize(await readSession(session.path, session.id));
  const report = { kind: "session", id: session.id, summary };
  return { ok: true, ...report, ...(doSave ? save(ctx, "sessions", session.id, report) : {}) };
}

export async function run(argv: string[], ctx: Context): Promise<Result> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        session: { type: "string" },
        exclude: { type: "string" },
        save: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        children: { type: "string" },
        "state-dir": { type: "string" },
        root: { type: "string" },
      },
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "invalid arguments" };
  }
  const { values, positionals } = parsed;
  const [command, arg, arg2] = positionals;
  const doSave = values.save === true;

  switch (command) {
    case "sessions": {
      const sessions = await listRepoSessions(ctx);
      return { ok: true, sessions: sessions.map((s) => ({ id: s.id, cwd: s.cwd, modified: new Date(s.mtimeMs).toISOString(), bytes: s.bytes })) };
    }
    case "session": {
      if (values.session !== undefined && !SESSION_ID.test(values.session)) return { ok: false, error: "invalid session id" };
      const sessions = await listRepoSessions(ctx);
      const session = values.session ? sessions.find((s) => s.id === values.session) : sessions[0];
      if (!session) return { ok: false, error: values.session ? "session not found in this repository" : "no session found for this repository" };
      return sessionReport(ctx, session, doSave);
    }
    case "ticket":
    case "stage": {
      const pattern = command === "ticket" ? /^\d+$/ : /^[a-z0-9][a-z0-9-]{0,63}$/;
      if (!arg || !pattern.test(arg)) return { ok: false, error: `invalid ${command} id` };
      const sessions = await listRepoSessions(ctx);
      const parts = await readParts(sessions);
      const all = mergeExtracted(parts.map((p) => p.ex));
      const found = intervals(all);
      if (command === "ticket") {
        const children = values.children === undefined ? [] : values.children.split(",").map((c) => c.trim().replace(/^#/, ""));
        if (children.some((c) => !/^\d+$/.test(c))) return { ok: false, error: "invalid --children (comma-separated ticket numbers)" };
        const span = ticketSpan(arg, children, found.tickets, all, ctx.now);
        if ("error" in span) return { ok: false, error: span.error };
        const { interval, window } = span;
        const ids = new Set([arg, ...children]);
        // Parallel sessions in the same time range are included unless --strict keeps only sessions that ran this ticket's commands.
        const shares = parts
          .map((p) => ({
            id: p.id,
            ex: p.ex,
            boundary: p.ex.boundaries.some((b) => b.id !== null && ids.has(b.id) && (b.kind === "ticket-start" || b.kind === "ticket-done")),
            totals: summarize(p.ex, window).totals,
          }))
          .filter((s) => s.boundary || (!values.strict && s.totals.calls > 0));
        const scope = values.strict ? mergeExtracted(shares.map((s) => s.ex)) : all;
        const report = {
          kind: "ticket",
          id: arg,
          strict: values.strict === true,
          interval,
          sessions: shares.map(({ id, boundary, totals }) => ({ id, boundary, totals })),
          summary: summarize(scope, window),
          ...(children.length > 0
            ? {
                outside: span.outside,
                breakdown: span.parts.map((p) => ({ id: p.id, own: p.own, from: iso(p.from), to: iso(p.to), overlaps: p.overlaps, summary: summarize(scope, { from: p.from, to: p.to }) })),
              }
            : {}),
        };
        return { ok: true, ...report, ...(doSave ? save(ctx, "tickets", arg, report) : {}) };
      }
      const occurrences = found.stages.filter((x) => x.id === arg);
      if (occurrences.length === 0) return { ok: false, error: `stage ${arg} has no recorded start in this repository's sessions` };
      const windows: Window[] = occurrences.map((interval) => windowOf(interval, ctx.now));
      const report = {
        kind: "stage",
        id: arg,
        summary: summarize(all, windows),
        occurrences: occurrences.map((interval, i) => ({ interval, summary: summarize(all, windows[i]) })),
      };
      return { ok: true, ...report, ...(doSave ? save(ctx, "stages", arg, report) : {}) };
    }
    case "pending": {
      if (values.exclude !== undefined && !SESSION_ID.test(values.exclude)) return { ok: false, error: "invalid session id" };
      const registered = new Set(Object.keys(listRegistry(ctx.root)));
      const sessions = (await listRepoSessions(ctx)).filter((s) => registered.has(s.id) && s.id !== values.exclude);
      const saved: string[] = [];
      for (const s of sessions) {
        const target = join(dataDir(ctx.root), "sessions", `${s.id}.json`);
        if (existsSync(target) && statSync(target).mtimeMs >= s.mtimeMs) continue;
        const r = await sessionReport(ctx, s, true);
        if (r.ok) saved.push(r.saved as string);
      }
      return { ok: true, saved };
    }
    case "compare": {
      if (!arg || !arg2) return { ok: false, error: "compare needs two report files" };
      try {
        return { ok: true, comparison: compareSummaries(loadSummary(arg), loadSummary(arg2)) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "unreadable report" };
      }
    }
    default:
      return { ok: false, error: "usage: report.ts <sessions|session|ticket <n> [--strict] [--children <a,b>]|stage <slug>|pending|compare <a> <b>> [--save]" };
  }
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const { values } = parseArgs({ args: argv, allowPositionals: true, strict: false, options: { "state-dir": { type: "string" }, root: { type: "string" } } });
    const ctx: Context = {
      stateDir: typeof values["state-dir"] === "string" ? values["state-dir"] : defaultStateDir(),
      root: typeof values.root === "string" ? values.root : repoRoot(),
      now: Date.now(),
    };
    const result = await run(argv, ctx);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "report failed" }));
    process.exitCode = 1;
  }
}
