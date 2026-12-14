import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRegistry, readEntry, registryDir, writeEntry } from "./store.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "token-store-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("registry", () => {
  test("keeps one file per session so concurrent hooks for different sessions never overwrite each other", () => {
    expect(writeEntry(root, A, { transcriptPath: "a", offset: 1 })).toBe(true);
    expect(writeEntry(root, B, { transcriptPath: "b", offset: 2, reported: ["62"] })).toBe(true);
    expect(readEntry(root, A)).toEqual({ status: "ok", entry: { transcriptPath: "a", offset: 1 } });
    expect(listRegistry(root)).toEqual({ [A]: { transcriptPath: "a", offset: 1 }, [B]: { transcriptPath: "b", offset: 2, reported: ["62"] } });
    expect(readdirSync(registryDir(root)).sort()).toEqual([`${A}.json`, `${B}.json`].sort());
  });

  test("reports a missing entry and a corrupt entry differently", () => {
    expect(readEntry(root, A)).toEqual({ status: "missing" });
    mkdirSync(registryDir(root), { recursive: true });
    writeFileSync(join(registryDir(root), `${A}.json`), "{broken");
    expect(readEntry(root, A)).toEqual({ status: "corrupt" });
    writeFileSync(join(registryDir(root), `${B}.json`), JSON.stringify({ transcriptPath: 3, offset: "x" }));
    expect(readEntry(root, B)).toEqual({ status: "corrupt" });
  });

  test("rejects unsafe session ids", () => {
    expect(writeEntry(root, "../evil", { transcriptPath: "x", offset: 0 })).toBe(false);
    expect(readEntry(root, "../evil")).toEqual({ status: "missing" });
    expect(existsSync(registryDir(root))).toBe(false);
  });

  test("reads the legacy single sessions.json for sessions without their own file", () => {
    mkdirSync(join(root, ".token-usage"), { recursive: true });
    writeFileSync(join(root, ".token-usage", "sessions.json"), JSON.stringify({ [A]: { transcriptPath: "old", offset: 5 }, [B]: { transcriptPath: "old-b", offset: 6 } }));
    writeEntry(root, B, { transcriptPath: "new-b", offset: 7 });
    expect(listRegistry(root)).toEqual({ [A]: { transcriptPath: "old", offset: 5 }, [B]: { transcriptPath: "new-b", offset: 7 } });
    expect(readEntry(root, A)).toEqual({ status: "ok", entry: { transcriptPath: "old", offset: 5 } });
  });
});
