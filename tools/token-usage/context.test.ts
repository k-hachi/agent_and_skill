import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureFixedContext } from "./context.ts";

const root = mkdtempSync(join(tmpdir(), "token-context-"));
mkdirSync(join(root, "rules"));
writeFileSync(join(root, "instructions.md"), "context-only-sentinel\n");
writeFileSync(join(root, "rules", "stage.md"), "\u3042\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("measureFixedContext", () => {
  test("counts the exact bytes of the selected files without reporting their contents", () => {
    const result = measureFixedContext(root, ["instructions.md", join("rules", "stage.md")]);

    expect(result).toEqual({
      basis: "selected-files-on-disk",
      method: "filesystem-size",
      unit: "bytes",
      status: "exact",
      total: Buffer.byteLength("context-only-sentinel\n") + Buffer.byteLength("\u3042\n"),
      files: [
        { path: "instructions.md", bytes: Buffer.byteLength("context-only-sentinel\n") },
        { path: join("rules", "stage.md"), bytes: Buffer.byteLength("\u3042\n") },
      ],
      tokens: { status: "unavailable", reason: "No model tokenizer was used." },
    });
    expect(JSON.stringify(result)).not.toContain("context-only-sentinel");
  });

  test("requires at least one selected file", () => {
    expect(() => measureFixedContext(root, [])).toThrow("at least one file");
  });

  test("rejects missing files instead of counting zero bytes", () => {
    expect(() => measureFixedContext(root, ["missing.md"])).toThrow();
  });

  test("rejects sensitive paths before opening or inspecting the file", () => {
    expect(() => measureFixedContext(root, [join("rules", ".env")])).toThrow("sensitive path");
  });

  test("rejects paths outside the workspace", () => {
    expect(() => measureFixedContext(root, [join("..", "outside.md")])).toThrow("outside the workspace");
  });

  test("rejects directories and duplicate files", () => {
    expect(() => measureFixedContext(root, ["rules"])).toThrow("regular file");
    expect(() => measureFixedContext(root, ["instructions.md", "instructions.md"])).toThrow("duplicate file");
  });
});

describe("context CLI", () => {
  const script = join(import.meta.dir, "context.ts");

  test("prints exactly one JSON line for a successful measurement", () => {
    const result = spawnSync(process.execPath, ["run", script, "--workspace", root, "--file", "instructions.md"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, total: Buffer.byteLength("context-only-sentinel\n") });
    expect(result.stdout).not.toContain("context-only-sentinel");
  });

  test("prints exactly one explicit JSON error and fails for a missing file", () => {
    const result = spawnSync(process.execPath, ["run", script, "--workspace", root, "--file", "missing.md"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: expect.any(String) });
  });
});
