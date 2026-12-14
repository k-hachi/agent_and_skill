// Inspects a file in temp/downloads (Defender scan + suspicious-pattern check) and records a verdict that approval-guard.ts requires before the file may run.
// Usage: bun tools/security/inspect-download.ts temp/downloads/<file>   (prints one JSON line; exit 0 only when clean)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { spawnSync } from "node:child_process";
import { DOWNLOAD_DIR, verdictPath, type DownloadVerdict } from "./download-verdict.ts";

const MAX_TEXT_BYTES = 2 * 1024 * 1024;

const PATTERNS: [RegExp, string][] = [
  [/-enc(odedcommand)?\s/i, "encoded PowerShell command"],
  [/FromBase64String/i, "base64 decoding"],
  [/\b(iex|invoke-expression)\b/i, "dynamic code execution"],
  [/DownloadString|DownloadFile|DownloadData|Invoke-WebRequest|\biwr\b|Start-BitsTransfer|certutil\s+-urlcache|bitsadmin/i, "downloads more code"],
  [/(Set|Add)-MpPreference|Disable-WindowsDefender/i, "tampers with Defender"],
  [/reg(\.exe)?\s+add\s+\S*\\Run\b/i, "registry persistence"],
  [/schtasks\s+\/create/i, "creates a scheduled task"],
  [/-w(indowstyle)?\s+hidden/i, "hidden window"],
  [/VirtualAlloc|WriteProcessMemory|CreateRemoteThread/i, "native code injection APIs"],
];

export function analyze(text: string): string[] {
  return PATTERNS.filter(([re]) => re.test(text)).map(([, label]) => label);
}

type Defender = DownloadVerdict["defender"];

export interface Deps {
  top: string;
  read: (path: string) => Buffer | undefined;
  scan: (path: string) => Defender;
  write: (verdict: DownloadVerdict) => void;
  now: () => string;
}

export function inspect(path: string, deps: Deps): DownloadVerdict {
  const data = deps.read(path);
  if (!data) throw new Error(`cannot read ${path}`);
  const isUtf16 = data[0] === 0xff && data[1] === 0xfe;
  const isText = isUtf16 || !data.subarray(0, 4096).includes(0);
  const text = isUtf16 ? data.toString("utf16le") : data.toString("latin1");
  const findings = isText && data.length <= MAX_TEXT_BYTES ? analyze(text) : [];
  const defender = deps.scan(path);
  const verdict: DownloadVerdict = {
    sha256: createHash("sha256").update(data).digest("hex"),
    file: path,
    clean: defender === "clean" && findings.length === 0,
    defender,
    findings,
    checkedAt: deps.now(),
  };
  deps.write(verdict);
  return verdict;
}

export interface RunResult {
  ok: boolean;
  error?: string;
  verdict?: DownloadVerdict;
}

export function run(argv: string[], deps: Deps): RunResult {
  const file = argv[0];
  if (!file) return { ok: false, error: `usage: inspect-download.ts ${DOWNLOAD_DIR}/<file>` };
  const abs = win32.resolve(deps.top, file).toLowerCase();
  const dir = win32.resolve(deps.top, DOWNLOAD_DIR).toLowerCase();
  if (!abs.startsWith(`${dir}\\`) || abs.startsWith(`${dir}\\.verdicts\\`)) {
    return { ok: false, error: `only files under ${DOWNLOAD_DIR}/ (not its .verdicts store) can be inspected` };
  }
  try {
    return { ok: true, verdict: inspect(win32.resolve(deps.top, file), deps) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function findMpCmdRun(): string | undefined {
  const classic = `${process.env.ProgramFiles ?? "C:\\Program Files"}\\Windows Defender\\MpCmdRun.exe`;
  if (existsSync(classic)) return classic;
  const platform = `${process.env.ProgramData ?? "C:\\ProgramData"}\\Microsoft\\Windows Defender\\Platform`;
  try {
    const newest = readdirSync(platform).sort().at(-1);
    const exe = newest ? `${platform}\\${newest}\\MpCmdRun.exe` : undefined;
    return exe && existsSync(exe) ? exe : undefined;
  } catch {
    return undefined;
  }
}

export function defenderScan(path: string): Defender {
  if (process.platform !== "win32") return "unavailable";
  const exe = findMpCmdRun();
  if (!exe) return "unavailable";
  const r = spawnSync(exe, ["-Scan", "-ScanType", "3", "-File", path, "-DisableRemediation"], { timeout: 180_000 });
  if (r.error) return "error";
  return r.status === 0 ? "clean" : r.status === 2 ? "threat" : "error";
}

export function defaultDeps(top: string): Deps {
  return {
    top,
    read: (p) => {
      try {
        return readFileSync(p);
      } catch {
        return undefined;
      }
    },
    scan: defenderScan,
    write: (v) => {
      const out = verdictPath(top, v.sha256);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, `${JSON.stringify(v)}\n`);
    },
    now: () => new Date().toISOString(),
  };
}

if (import.meta.main) {
  const top = win32.resolve(import.meta.dir, "..", "..");
  const r = run(process.argv.slice(2), defaultDeps(top));
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exit(r.ok && r.verdict?.clean ? 0 : 1);
}
