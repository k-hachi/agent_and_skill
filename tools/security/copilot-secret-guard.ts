// Copilot (VS Code / CLI) PreToolUse hook: deny tool calls that would write secrets or touch sensitive files.
import { isSensitivePath, scanText } from "./secret-rules.ts";

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

export interface Decision {
  deny: boolean;
  reason: string;
}

const PATH_KEY = /path|file|uri/i;
const SHELL_TOKEN = /[^\s"'`;|&<>()]+/g;

function walk(value: Json, key: string, visit: (key: string, text: string) => void): void {
  if (typeof value === "string") visit(key, value);
  else if (Array.isArray(value)) value.forEach((v) => walk(v, key, visit));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k, visit);
}

function parseToolInput(payload: Record<string, Json>): Json {
  const raw = payload.tool_input ?? payload.toolInput ?? payload.toolArgs ?? null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Json;
    } catch {
      return raw;
    }
  }
  return raw;
}

export function decide(payload: Record<string, Json>): Decision {
  const input = parseToolInput(payload);
  const reasons: string[] = [];
  walk(input, "", (key, text) => {
    if (PATH_KEY.test(key) && isSensitivePath(text)) reasons.push(`sensitive path: ${text}`);
    if (key === "command") {
      for (const token of text.match(SHELL_TOKEN) ?? []) {
        if (isSensitivePath(token)) reasons.push(`command touches sensitive path: ${token}`);
      }
    }
    for (const f of scanText(text)) reasons.push(`${f.description} in '${key}' (${f.excerpt})`);
  });
  if (reasons.length === 0) return { deny: false, reason: "" };
  return {
    deny: true,
    reason:
      `[secret-guard] Blocked: ${[...new Set(reasons)].join("; ")}. ` +
      "Use environment variables / GitHub Secrets instead and never paste credentials into the workspace.",
  };
}

async function main(): Promise<void> {
  const stdin = await new Response(Bun.stdin.stream()).text();
  let payload: Record<string, Json>;
  try {
    payload = JSON.parse(stdin) as Record<string, Json>;
  } catch {
    console.error("[secret-guard] unparsable hook payload; allowing");
    return;
  }
  const d = decide(payload);
  if (!d.deny) return;
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason },
    })}\n`,
  );
}

if (import.meta.main) await main();
