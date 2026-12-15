// Copilot PreToolUse hook: deny destructive or guard-bypassing shell commands, with the reason returned to the agent.
type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

const RULES: { re: RegExp; reason: string }[] = [
  { re: /\bgit\s+push\b[^\n]*(--force\b|--force-with-lease|\s-f\b|\s\+\S)/, reason: "force push is forbidden; push normally" },
  { re: /\bgit\s+(commit|push)\b[^\n]*--no-verify\b/, reason: "--no-verify bypasses the secret scan; run the scan and fix findings" },
  { re: /\bgit\s+config\b[^\n]*core\.hooksPath\s+(?!\.githooks\b)\S/, reason: "core.hooksPath must stay .githooks" },
  { re: /\bgit\s+reset\s+--hard\b[^\n]*origin/, reason: "hard reset to remote discards work; use a branch or stash" },
  { re: /\bgh\s+repo\s+(delete|archive|edit)\b/, reason: "repository-level changes are not allowed for agents" },
  { re: /\bgh\s+api\b[^\n]*-X\s*DELETE[^\n]*(repos\/[^/\s]+\/[^/\s]+)(\s|$)/i, reason: "deleting the repository is forbidden" },
  { re: /\b(Remove-Item|rm|del)\b[^\n]*(\.git\b|\.githooks\b)(\s|$|[\\/])/i, reason: "do not delete .git or .githooks" },
  { re: /\.aidlc|aidlc-/, reason: "AI-DLC files must not be modified (AGENTS.md)" },
];

export function decide(payload: Record<string, Json>): { deny: boolean; reason: string } {
  let input = payload.tool_input ?? payload.toolInput ?? payload.toolArgs ?? null;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input) as Json;
    } catch {
      input = { command: input };
    }
  }
  const command = input && typeof input === "object" && !Array.isArray(input) ? input.command : null;
  if (typeof command !== "string") return { deny: false, reason: "" };
  const hit = RULES.find((r) => r.re.test(command));
  return hit
    ? { deny: true, reason: `[command-guard] Blocked: ${hit.reason}. Command: ${command.slice(0, 120)}` }
    : { deny: false, reason: "" };
}

async function main(): Promise<void> {
  const stdin = await new Response(Bun.stdin.stream()).text();
  let payload: Record<string, Json>;
  try {
    payload = JSON.parse(stdin) as Record<string, Json>;
  } catch {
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
