import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide, LIMIT_BYTES } from "./read-guard.ts";

const scratch = join(import.meta.dir, "..", "..", "temp", "read-guard-test");

const big = LIMIT_BYTES + 1;
const sizes = (bytes: number) => () => bytes;

describe("decide", () => {
  test("stays silent for a small file", () => {
    const r = decide({ tool_name: "view", tool_input: { path: "a.md" } }, { sizeOf: sizes(100) });
    expect(r.warn).toBe(false);
  });

  test("warns when a large file is read without a range", () => {
    const r = decide({ tool_name: "view", tool_input: { path: "big.md" } }, { sizeOf: sizes(big) });
    expect(r.warn).toBe(true);
    expect(r.message).toContain("big.md");
    expect(r.message).toContain("view_range");
  });

  test("does not warn when a line range is given", () => {
    const r = decide(
      { tool_name: "view", tool_input: { path: "big.md", view_range: [1, 50] } },
      { sizeOf: sizes(big) },
    );
    expect(r.warn).toBe(false);
  });

  test("does not warn for a VS Code style read with a line range", () => {
    const r = decide(
      { tool_name: "read_file", tool_input: { filePath: "big.md", startLine: 1, endLine: 50 } },
      { sizeOf: sizes(big) },
    );
    expect(r.warn).toBe(false);
  });

  test("ignores tools that do not read files", () => {
    const r = decide({ tool_name: "edit", tool_input: { path: "big.md" } }, { sizeOf: sizes(big) });
    expect(r.warn).toBe(false);
  });

  test("handles CLI toolArgs given as a JSON string", () => {
    const r = decide({ toolName: "view", toolArgs: JSON.stringify({ path: "big.md" }) }, { sizeOf: sizes(big) });
    expect(r.warn).toBe(true);
  });

  test("measures real files on disk", () => {
    mkdirSync(scratch, { recursive: true });
    try {
      writeFileSync(join(scratch, "big.txt"), "x".repeat(big));
      writeFileSync(join(scratch, "small.txt"), "x");
      const root = scratch;
      expect(decide({ tool_name: "view", tool_input: { path: "big.txt" } }, { root }).warn).toBe(true);
      expect(decide({ tool_name: "view", tool_input: { path: "small.txt" } }, { root }).warn).toBe(false);
      expect(decide({ tool_name: "view", tool_input: { path: "missing.txt" } }, { root }).warn).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("does not warn when the path is missing or not a file", () => {
    const r = decide({ tool_name: "view", tool_input: { path: "somedir" } }, { sizeOf: () => undefined });
    expect(r.warn).toBe(false);
  });
});
