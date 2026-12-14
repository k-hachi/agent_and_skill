// Shared contract between inspect-download.ts (writes verdicts) and approval-guard.ts (reads them).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DOWNLOAD_DIR = "temp/downloads";
export const VERDICT_DIR = `${DOWNLOAD_DIR}/.verdicts`;

export interface DownloadVerdict {
  sha256: string;
  file: string;
  clean: boolean;
  defender: "clean" | "threat" | "unavailable" | "error";
  findings: string[];
  checkedAt: string;
}

export function sha256Of(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

export function verdictPath(top: string, sha256: string): string {
  return join(workspaceRoot(top), VERDICT_DIR, `${sha256}.json`);
}

// Worktrees live at <repo>.wt/<issue>; verdicts are shared through the main checkout so every worktree sees them.
export function workspaceRoot(top: string): string {
  return /^(.*)\.wt[\\/]\d+[\\/]?$/i.exec(top)?.[1] ?? top;
}

export function readVerdict(top: string, sha256: string): DownloadVerdict | undefined {
  const path = verdictPath(top, sha256);
  if (!existsSync(path)) return undefined;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as DownloadVerdict;
    return v.sha256 === sha256 ? v : undefined;
  } catch {
    return undefined;
  }
}
