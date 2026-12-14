import { describe, expect, test } from "bun:test";
import { decide } from "./copilot-secret-guard.ts";

const token = ["ghp_", "b".repeat(36)].join("");

describe("decide", () => {
  test("allows ordinary edits", () => {
    expect(decide({ tool_name: "create_file", tool_input: { filePath: "src/a.ts", content: "x" } }).deny).toBe(false);
  });

  test("denies writing a secret", () => {
    const d = decide({ tool_name: "create_file", tool_input: { filePath: "a.ts", content: `const t = "${token}"` } });
    expect(d.deny).toBe(true);
    expect(d.reason).not.toContain(token);
  });

  test("denies reading .env", () => {
    expect(decide({ tool_name: "read_file", tool_input: { filePath: "C:\\p\\.env" } }).deny).toBe(true);
  });

  test("denies shell access to Steam login cache", () => {
    expect(decide({ tool_name: "run_in_terminal", tool_input: { command: "Get-Content steam/config.vdf" } }).deny).toBe(true);
  });

  test("handles CLI toolArgs given as JSON string", () => {
    const d = decide({ toolName: "edit", toolArgs: JSON.stringify({ path: "x.ts", new_str: token }) });
    expect(d.deny).toBe(true);
  });

  test("nested multi-replace payloads are scanned", () => {
    const d = decide({ tool_input: { replacements: [{ filePath: "a.ts", newString: token }] } });
    expect(d.deny).toBe(true);
  });
});
