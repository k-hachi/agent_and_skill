// Measure on-disk bytes for selected workspace context files without reading their contents.
// bun tools/token-usage/context.ts --workspace <dir> --file <relative-path> [--file <relative-path> ...]
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { isSensitivePath } from "../security/secret-rules.ts";

export interface FixedContextMeasurement {
  basis: "selected-files-on-disk";
  method: "filesystem-size";
  unit: "bytes";
  status: "exact";
  total: number;
  files: { path: string; bytes: number }[];
  tokens: { status: "unavailable"; reason: string };
}

function isWithin(root: string, target: string): boolean {
  const path = relative(root, target);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export function measureFixedContext(workspace: string, selectedFiles: readonly string[]): FixedContextMeasurement {
  if (selectedFiles.length === 0) throw new Error("at least one file is required");
  if (isSensitivePath(workspace)) throw new Error("sensitive path is not permitted");
  const root = realpathSync(workspace);
  if (!statSync(root).isDirectory()) throw new Error("workspace must be a directory");

  const seen = new Set<string>();
  const files: { path: string; bytes: number }[] = [];
  let total = 0;
  for (const file of selectedFiles) {
    if (!file.trim()) throw new Error("file path must not be empty");
    if (isSensitivePath(file)) throw new Error("sensitive path is not permitted");
    if (isAbsolute(file)) throw new Error("file path must be relative to the workspace");
    const candidate = resolve(root, file);
    if (!isWithin(root, candidate)) throw new Error("file is outside the workspace");
    const actual = realpathSync(candidate);
    if (isSensitivePath(actual)) throw new Error("sensitive path is not permitted");
    if (!isWithin(root, actual)) throw new Error("file is outside the workspace");
    if (seen.has(actual)) throw new Error("duplicate file");

    const info = statSync(actual);
    if (!info.isFile()) throw new Error("selected path must be a regular file");
    if (!Number.isSafeInteger(info.size) || !Number.isSafeInteger(total + info.size)) {
      throw new Error("file size exceeds the safe integer range");
    }
    seen.add(actual);
    total += info.size;
    files.push({ path: relative(root, actual), bytes: info.size });
  }
  return {
    basis: "selected-files-on-disk",
    method: "filesystem-size",
    unit: "bytes",
    status: "exact",
    total,
    files,
    tokens: { status: "unavailable", reason: "No model tokenizer was used." },
  };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        workspace: { type: "string" },
        file: { type: "string", multiple: true },
      },
    });
    const measurement = measureFixedContext(values.workspace ?? process.cwd(), values.file ?? []);
    console.log(JSON.stringify({ ok: true, ...measurement }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  }
}
