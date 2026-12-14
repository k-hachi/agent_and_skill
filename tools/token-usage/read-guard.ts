// Copilot PreToolUse hook: warn (never block) when a large file is read without a line range.
import { statSync } from "node:fs";
import { resolve } from "node:path";

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

export const LIMIT_BYTES = 20 * 1024;
const READ_TOOLS = new Set(["view", "read_file"]);
const RANGE_KEYS = ["view_range", "startLine", "endLine"];

export interface Warning {
  warn: boolean;
  message: string;
}

interface Options {
  root?: string;
  sizeOf?: (path: string) => number | undefined;
}

function parseToolInput(payload: Record<string, Json>): Record<string, Json> {
  const raw = payload.tool_input ?? payload.toolInput ?? payload.toolArgs ?? null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, Json>;
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, Json>) : {};
}

function defaultSizeOf(root: string): (path: string) => number | undefined {
  return (path) => {
    try {
      const s = statSync(resolve(root, path));
      return s.isFile() ? s.size : undefined;
    } catch {
      return undefined;
    }
  };
}

export function decide(payload: Record<string, Json>, options: Options = {}): Warning {
  const none = { warn: false, message: "" };
  const toolName = String(payload.tool_name ?? payload.toolName ?? "");
  if (!READ_TOOLS.has(toolName)) return none;

  const input = parseToolInput(payload);
  if (RANGE_KEYS.some((k) => input[k] !== undefined && input[k] !== null)) return none;

  const path = input.path ?? input.filePath ?? input.file_path;
  if (typeof path !== "string") return none;

  const sizeOf = options.sizeOf ?? defaultSizeOf(options.root ?? process.cwd());
  const bytes = sizeOf(path);
  if (bytes === undefined || bytes <= LIMIT_BYTES) return none;

  const kb = Math.round(bytes / 1024);
  return {
    warn: true,
    message:
      `[read-guard] ${path} is ${kb} KB. Read only the lines you need with view_range, ` +
      "or delegate the search to a subagent, so the whole file does not stay in context and get re-sent on every turn.",
  };
}

async function main(): Promise<void> {
  const stdin = await new Response(Bun.stdin.stream()).text();
  let payload: Record<string, Json>;
  try {
    payload = JSON.parse(stdin) as Record<string, Json>;
  } catch {
    return;
  }
  const w = decide(payload);
  if (!w.warn) return;
  process.stdout.write(
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: w.message } })}\n`,
  );
}

if (import.meta.main) await main();
