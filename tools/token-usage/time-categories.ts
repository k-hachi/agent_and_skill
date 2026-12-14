// Single definition of the time-breakdown categories and the command-string rules that classify tool runs.
export type CategoryId = "ai" | "wait" | "ut" | "test" | "hooks" | "other";

export const CATEGORIES: readonly { id: CategoryId; label: string }[] = [
  { id: "ai", label: "AI作業" },
  { id: "wait", label: "あなたの応答待ち" },
  { id: "ut", label: "UT" },
  { id: "test", label: "UT以外のテスト" },
  { id: "hooks", label: "hooks" },
  { id: "other", label: "その他" },
];

// First match wins, so the non-UT patterns come before the generic unit-test runners. Command position only (start or after ; & |).
const AT = String.raw`(?:^|[;&|]\s*)`;
const TEST_RULES: readonly { id: "ut" | "test"; pattern: RegExp }[] = [
  { id: "test", pattern: new RegExp(`${AT}dotnet\\s+test\\b.*(?:Category=|acceptance|@domain|@scene|@build)`, "i") },
  { id: "test", pattern: new RegExp(`${AT}(?:bun|node|python3?|py|tsx)\\s+tools/(?:godot/smoke|atdd/coverage|formal/)`, "i") },
  { id: "test", pattern: /--autotest\b|gdunit/i },
  { id: "ut", pattern: new RegExp(`${AT}dotnet\\s+test\\b`, "i") },
  { id: "ut", pattern: new RegExp(`${AT}bun\\s+test\\b`, "i") },
  { id: "ut", pattern: new RegExp(`${AT}(?:python3?|py)\\s+-m\\s+(?:unittest|pytest)\\b`, "i") },
  { id: "ut", pattern: new RegExp(`${AT}pytest\\b`, "i") },
];

const EDIT_TOOLS = new Set(["edit", "create", "apply_patch"]);

export function classifyCommand(command: string): "ut" | "test" | null {
  return TEST_RULES.find((r) => r.pattern.test(command))?.id ?? null;
}

export function classifyTool(toolName: string | null, command: string | undefined): "ai" | "ut" | "test" | "other" {
  if (toolName && EDIT_TOOLS.has(toolName)) return "ai";
  return (command ? classifyCommand(command) : null) ?? "other";
}
