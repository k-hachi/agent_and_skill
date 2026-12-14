// Copilot Stop/SessionStart/SessionEnd hook: register sessions and save token reports in the background. Never blocks or prints.
// Usage (from .github/hooks/token-usage.json): bun tools/token-usage/hook.ts <stop|session-start|session-end>  (payload on stdin)
import { spawn as spawnProcess } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { findTicketDone } from "./events.ts";
import { dataDir, defaultStateDir, readEntry, type RegistryEntry, repoRoot, SESSION_ID, writeEntry } from "./store.ts";

export interface Deps {
  root: string;
  stateDir: string;
  now: () => number;
  spawn: (reportArgs: string[]) => void;
  // A tool call that started this many bytes before the readable end is no longer waited for.
  carryLimitBytes?: number;
}

type Payload = Record<string, unknown>;
type HookEvent = "stop" | "session-start" | "session-end";

const NEWLINE = 0x0a;
const CARRY_LIMIT_BYTES = 4 * 1024 * 1024;
const MAX_REPORTED = 200;

const pick = (payload: Payload, ...keys: string[]): string | null => {
  for (const key of keys) if (typeof payload[key] === "string" && payload[key]) return payload[key] as string;
  return null;
};

function readChunk(path: string, from: number, to: number): Buffer {
  const buffer = Buffer.alloc(to - from);
  const fd = openSync(path, "r");
  try {
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, from + read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function handle(event: HookEvent, payload: Payload, deps: Deps): void {
  const id = pick(payload, "session_id", "sessionId");
  if (!id || !SESSION_ID.test(id)) return;
  const transcript = pick(payload, "transcript_path", "transcriptPath") ?? join(deps.stateDir, id, "events.jsonl");
  if (basename(transcript) !== "events.jsonl" || !existsSync(transcript)) return;

  const read = readEntry(deps.root, id);
  // Never overwrite an entry that cannot be read: its offset and reported tickets would be lost.
  if (read.status === "corrupt") return;
  const known = read.status === "ok" ? read.entry : null;
  const size = statSync(transcript).size;

  if (event === "session-end") {
    if (!known) writeEntry(deps.root, id, { transcriptPath: transcript, offset: size });
    deps.spawn(["session", "--session", id, "--save"]);
    return;
  }

  if (event === "session-start" || !known || known.offset > size) {
    // A newly seen session starts at its current end: its past is reported on demand, not replayed by the hook.
    const keep = known && known.offset <= size;
    if (!keep || known.transcriptPath !== transcript) {
      writeEntry(deps.root, id, { ...(keep ? known : {}), transcriptPath: transcript, offset: keep ? known.offset : size });
    }
    if (event === "session-start") deps.spawn(["pending", "--save", "--exclude", id]);
    return;
  }

  const chunk = readChunk(transcript, known.offset, size);
  const end = chunk.lastIndexOf(NEWLINE) + 1;
  if (end === 0) return;
  const lines: string[] = [];
  const running = new Map<string, number>();
  for (let pos = 0; pos < end; ) {
    const next = chunk.indexOf(NEWLINE, pos);
    const text = chunk.subarray(pos, next).toString("utf8");
    lines.push(text);
    if (text.includes('"tool.execution_')) {
      try {
        const e = JSON.parse(text) as { type?: unknown; data?: { toolCallId?: unknown } };
        const callId = typeof e.data?.toolCallId === "string" ? e.data.toolCallId : null;
        if (callId && e.type === "tool.execution_start") running.set(callId, pos);
        else if (callId && e.type === "tool.execution_complete") running.delete(callId);
      } catch {
        // malformed lines are ignored
      }
    }
    pos = next + 1;
  }
  // Resume from the earliest tool call still running, so its completion is matched with its command next time;
  // calls that started too far back are given up so the offset cannot stall.
  const limit = deps.carryLimitBytes ?? CARRY_LIMIT_BYTES;
  const waiting = [...running.values()].filter((pos) => end - pos <= limit);
  const nextOffset = known.offset + Math.min(end, ...waiting);
  const reported = new Set(known.reported ?? []);
  const tickets = findTicketDone(lines).filter((ticket) => !reported.has(ticket));
  const entry: RegistryEntry = { transcriptPath: transcript, offset: nextOffset };
  const allReported = [...reported, ...tickets].slice(-MAX_REPORTED);
  if (allReported.length > 0) entry.reported = allReported;
  if (!writeEntry(deps.root, id, entry)) return;
  for (const ticket of tickets) deps.spawn(["ticket", ticket, "--save"]);
}

export async function main(argv: string[], stdin: string, deps: Deps): Promise<number> {
  const started = deps.now();
  const event: HookEvent = argv[0] === "session-start" || argv[0] === "session-end" ? argv[0] : "stop";
  let ok = false;
  try {
    const payload = JSON.parse(stdin) as unknown;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      handle(event, payload as Payload, deps);
      ok = true;
    }
  } catch {
    // A measurement hook must never disturb the session.
  }
  try {
    mkdirSync(dataDir(deps.root), { recursive: true });
    appendFileSync(join(dataDir(deps.root), "hook-timings.jsonl"), `${JSON.stringify({ at: new Date(started).toISOString(), event, durationMs: deps.now() - started, ok })}\n`);
  } catch {
    // Timing is best effort.
  }
  return 0;
}

function detachedReport(root: string): (args: string[]) => void {
  const script = join(import.meta.dir, "report.ts");
  return (args) => {
    const child = spawnProcess(process.execPath, [script, ...args, "--root", root], { cwd: root, detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  };
}

if (import.meta.main) {
  let code = 0;
  try {
    const stdin = await new Response(Bun.stdin.stream()).text();
    const root = repoRoot();
    code = await main(process.argv.slice(2), stdin, { root, stateDir: defaultStateDir(), now: Date.now, spawn: detachedReport(root) });
  } catch {
    code = 0;
  }
  process.exit(code);
}
