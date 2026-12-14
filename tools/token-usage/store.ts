// Local, Git-ignored storage shared by report.ts and hook.ts: repository root, Copilot state dir and the session registry.
// The registry keeps one file per session, replaced atomically, so hooks of parallel sessions never overwrite each other.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface RegistryEntry {
  transcriptPath: string;
  offset: number;
  reported?: string[];
}

export type Registry = Record<string, RegistryEntry>;
export type EntryRead = { status: "ok"; entry: RegistryEntry } | { status: "missing" } | { status: "corrupt" };

export const dataDir = (root: string) => join(root, ".token-usage");
export const registryDir = (root: string) => join(dataDir(root), "registry");
const legacyPath = (root: string) => join(dataDir(root), "sessions.json");
const entryPath = (root: string, id: string) => join(registryDir(root), `${id}.json`);

function validEntry(value: unknown): RegistryEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.transcriptPath !== "string" || typeof v.offset !== "number" || !Number.isFinite(v.offset) || v.offset < 0) return null;
  if (v.reported !== undefined && !(Array.isArray(v.reported) && v.reported.every((x) => typeof x === "string"))) return null;
  return { transcriptPath: v.transcriptPath, offset: v.offset, ...(v.reported ? { reported: v.reported as string[] } : {}) };
}

function readLegacy(root: string): Registry {
  try {
    const parsed = JSON.parse(readFileSync(legacyPath(root), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Registry = {};
    for (const [id, value] of Object.entries(parsed)) {
      const entry = validEntry(value);
      if (SESSION_ID.test(id) && entry) result[id] = entry;
    }
    return result;
  } catch {
    return {};
  }
}

export function readEntry(root: string, id: string): EntryRead {
  if (!SESSION_ID.test(id)) return { status: "missing" };
  const path = entryPath(root, id);
  if (!existsSync(path)) {
    const legacy = readLegacy(root)[id];
    return legacy ? { status: "ok", entry: legacy } : { status: "missing" };
  }
  try {
    const entry = validEntry(JSON.parse(readFileSync(path, "utf8")));
    return entry ? { status: "ok", entry } : { status: "corrupt" };
  } catch {
    return { status: "corrupt" };
  }
}

export function writeEntry(root: string, id: string, entry: RegistryEntry): boolean {
  if (!SESSION_ID.test(id)) return false;
  const path = entryPath(root, id);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(registryDir(root), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`);
    renameSync(tmp, path);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  }
}

export function listRegistry(root: string): Registry {
  const result = readLegacy(root);
  const dir = registryDir(root);
  if (!existsSync(dir)) return result;
  for (const name of readdirSync(dir)) {
    const id = name.endsWith(".json") ? name.slice(0, -5) : "";
    const read = SESSION_ID.test(id) ? readEntry(root, id) : null;
    if (read?.status === "ok") result[id] = read.entry;
  }
  return result;
}

// The main checkout root, also when run from a worktree, so all data lands in one Git-ignored folder.
export function repoRoot(cwd = process.cwd()): string {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" });
  if (r.status !== 0 || !r.stdout.trim()) throw new Error("not inside a git repository");
  return dirname(resolve(r.stdout.trim()));
}

export function defaultStateDir(): string {
  return join(process.env.COPILOT_HOME ?? join(homedir(), ".copilot"), "session-state");
}
