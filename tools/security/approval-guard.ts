// PreToolUse hook: auto-approve routine workspace operations, deny dangerous ones, and say nothing about the rest (the normal prompt applies).
// Best-effort command parsing to cut approval prompts; it is not a security boundary.
import { win32 } from "node:path";
import { decide as secretDecide } from "./copilot-secret-guard.ts";
import { DOWNLOAD_DIR, readVerdict, sha256Of, workspaceRoot, type DownloadVerdict } from "./download-verdict.ts";
import {
  copilotStateRoot,
  keyOf,
  readAssignments,
  sessionKind,
  stateDirExistsIn,
  worktreeOf,
  type SessionKind,
} from "./worktree-access.ts";

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
export type Verdict = "deny" | "allow" | "ask";
export interface Decision {
  verdict: Verdict;
  reason: string;
}
export interface Ctx {
  main: string;
  roots: string[];
  top: string;
  cwd: string;
  shaOf: (abs: string) => string | undefined;
  verdictOf: (sha: string) => DownloadVerdict | undefined;
  sessionOf: (sessionId: string | undefined) => SessionKind;
  // Keys of the worktrees that handoff requests assign (lower-cased, see worktree-access.ts).
  assigned: () => string[];
}

const SHELL_TOOLS = new Set(["powershell", "bash", "run_in_terminal", "runinterminal", "shell"]);
const FILE_TOOLS = new Set([
  "edit",
  "create",
  "apply_patch",
  "create_file",
  "replace_string_in_file",
  "multi_replace_string_in_file",
  "insert_edit_into_file",
  "edit_file",
]);
const READ_TOOLS = new Set([
  "view",
  "read",
  "read_file",
  "read_text_file",
  "grep",
  "glob",
  "search",
  "list_dir",
  "file_search",
  "semantic_search",
]);
// Guard, hook and git files: an agent must not be able to switch its own guard off without a person's approval.
const PROTECTED = /[\\/](\.git|\.github[\\/]hooks|\.vscode|\.aidlc|tools[\\/]security)([\\/]|$)/i;

const deny = (reason: string): Decision => ({ verdict: "deny", reason: `[approval-guard] ${reason}` });
const ask = (reason: string): Decision => ({ verdict: "ask", reason });
const allow = (reason: string): Decision => ({ verdict: "allow", reason });

const key = (p: string) => win32.resolve(p).toLowerCase().replace(/[\\/]+$/, "");

function inside(path: string, cwd: string, roots: string[]): boolean {
  const abs = key(win32.resolve(cwd, path));
  return roots.some((r) => abs === key(r) || abs.startsWith(`${key(r)}\\`));
}

function parseInput(payload: Record<string, Json>): Json {
  const raw = payload.tool_input ?? payload.toolInput ?? payload.toolArgs ?? null;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as Json;
  } catch {
    return raw;
  }
}

function collectPaths(input: Json): string[] {
  if (typeof input === "string") {
    return [...input.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1]!.trim());
  }
  const out: string[] = [];
  const walk = (v: Json, k: string): void => {
    if (typeof v === "string") {
      if (/^(path|paths|filePath|file_path|file|uri)$/i.test(k)) out.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, k));
    else if (v && typeof v === "object") for (const [kk, x] of Object.entries(v)) walk(x, kk);
  };
  walk(input, "");
  return out;
}

// Text that is data, not commands (here-strings, heredocs, commit/PR messages) must not trigger command rules.
function blankData(cmd: string): string {
  return cmd
    .replace(/@(['"])[\s\S]*?\1@/g, "@X@")
    .replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g, "<<X")
    .replace(/(^|\s)(-m|-b|-t|-F|--message|--body|--title|--notes|--comment|--subject)(=|\s+)("[^"]*"|'[^']*')/g, "$1$2$3X");
}

// `powershell -Command "x"` / `cmd /c "x"` run x: analyse x as if it were typed directly.
function unwrap(text: string): string {
  return text.replace(
    /\b(?:powershell|pwsh|cmd)(?:\.exe)?\b(?:\s+-\w+(?:\s+(?![-/])[^\s"']+)?)*?\s+(?:-c(?:ommand)?|\/[ck])\s+(?:"([^"]*)"|'([^']*)')/gi,
    (_m, a: string | undefined, b: string | undefined) => `;${a ?? b ?? ""};`,
  );
}

const PRE = String.raw`(?:^|(?:^|\s)(?:\/[ck]|-c(?:ommand)?|start-process|start|invoke-expression|iex|call)\s+|&\s*)["']?\s*`;
const cmdRe = (body: string) => new RegExp(`${PRE}(?:${body})(?![\\w.-])`, "i");

const DENY_RULES: [RegExp, string, ((seg: string) => boolean)?][] = [
  [cmdRe(String.raw`Format-Volume|Clear-Disk|Remove-Partition|Initialize-Disk|diskpart|cipher\s+\/w|format(?:\.com)?\s+[a-z]:`), "disk operations are blocked"],
  [cmdRe(String.raw`reg(?:\.exe)?["']?\s+(?:-ArgumentList\s+["']?)?(?:add|delete|import|load|unload|restore)|regedit`), "registry changes are blocked"],
  [cmdRe(String.raw`(?:Set|New|Remove|Clear)-(?:ItemProperty|Item)\b[^|;\n]*(?:\bHK(?:LM|CU|CR|U|CC):|\bHKEY_)`), "registry changes are blocked"],
  [
    cmdRe(String.raw`bcdedit|shutdown|Restart-Computer|Stop-Computer|wmic|setx|Set-ExecutionPolicy|Set-MpPreference|Add-MpPreference|sc(?:\.exe)?\s+(?:delete|stop|config)|schtasks\s+\/(?:create|delete)|net\s+(?:user|localgroup)`),
    "system-level changes are blocked",
  ],
  [cmdRe(String.raw`pkill|killall`), "killing processes by name is blocked; use the process id"],
  [/\.Kill\(\)/, "killing processes by name is blocked; use the process id"],
  [cmdRe(String.raw`Stop-Process|spps|kill`), "killing processes by name is blocked; use Stop-Process -Id <pid>", (s) => !/-Id\b/i.test(s) && !/(^|\s)\d+(\s|$)/.test(s)],
  [cmdRe(String.raw`taskkill`), "killing processes by name is blocked; use taskkill /PID <pid>", (s) => /\/(IM|FI)\b/i.test(s) || !/\/PID\b/i.test(s)],
];

const FETCHER = /\b(iwr|irm|curl|wget|invoke-webrequest|invoke-restmethod|downloadstring|downloaddata|downloadfile|start-bitstransfer)\b/i;
const EXEC =
  /\b(iex|invoke-expression)\b|\|\s*(?:sh|bash|zsh|pwsh|powershell|cmd)(?:\.exe)?\b|\|\s*(?:python3?|node|bun)(?:\.exe)?\s*(?:-\s*)?(?:$|[|;&\n])/i;
const DELETE_CMD = /^(rm|rmdir|rd|del|erase|ri|remove-item)$/i;
const CD_CMD = /^(cd|chdir|set-location|sl|pushd|push-location)$/i;
const POP_CMD = /^(popd|pop-location)$/i;
const WRITERS = /^(set-content|sc|add-content|ac|out-file|tee-object|tee|copy-item|cp|copy|move-item|mv|move|remove-item|rm|del|erase|ri|rd|rmdir|new-item|ni|clear-content|rename-item|ren)$/i;
const SAFE_WITH_DOWNLOADS = new Set([
  "get-filehash", "get-content", "gc", "cat", "type", "test-path", "get-childitem", "ls", "dir", "gci", "remove-item", "rm", "del",
  "erase", "ri", "select-string", "sls", "get-item", "head", "tail", "echo", "write-output", "new-item", "mkdir", "md",
  "curl", "curl.exe", "wget", "iwr", "irm", "invoke-webrequest", "invoke-restmethod", "start-bitstransfer",
]);
const DOWNLOAD_ABS = /\\temp\\downloads\\(?!\.verdicts)/i;
const DOWNLOAD_DIR_ABS = /\\temp\\downloads$/i;
const PARTS = /['"=]|(?<=[A-Za-z]{2}):/;

function args(seg: string): string[] {
  const raw = (seg.replace(/^\s*(?:&\s*|call\s+|start\s+)/i, "").match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, ""));
  return raw.flatMap((t) => {
    const m = /^(-[A-Za-z]+):(.+)$/.exec(t);
    return m ? [m[1]!, m[2]!] : [t];
  });
}

function downloadRefs(tokens: string[], cwd: string): string[] {
  return tokens
    .flatMap((t) => t.split(PARTS))
    .filter(Boolean)
    .map((p) => win32.resolve(cwd, p.replace(/\//g, "\\")))
    .filter((abs) => DOWNLOAD_ABS.test(abs));
}

const isUnresolved = (t: string) => /[$%]|^~/.test(t);
const isKnownDangerous = (t: string) => /^~|^\$HOME\b|^\$env:|^\$PROFILE|%[A-Za-z]+%/i.test(t);

function checkDelete(tokens: string[], cwd: string, known: boolean, ctx: Ctx): Decision | undefined {
  if (!DELETE_CMD.test(tokens[0] ?? "")) return undefined;
  const rest = tokens.slice(1);
  const recursive = rest.some((t) => /^-(?:rec[a-z]*|r)$/i.test(t) || /^-[rRfFvi]*[rR][rRfFvi]*$/.test(t) || /^\/s$/i.test(t));
  const targets = rest.filter((t) => !t.startsWith("-") && !/^\/[a-z]$/i.test(t));
  if (targets.length === 0) return recursive ? ask("recursive delete without an explicit path cannot be verified") : undefined;
  for (const t of targets) {
    if (isUnresolved(t)) {
      if (!recursive) return ask("unresolved path");
      return isKnownDangerous(t) ? deny(`recursive delete of ${t} is blocked; use a path inside the workspace`) : ask("unresolved path in a recursive delete");
    }
    if (recursive && !known && !/^([A-Za-z]:|[\\/])/.test(t)) {
      return deny("recursive delete after changing to an unknown directory is blocked; use an absolute path inside the workspace");
    }
    const abs = key(win32.resolve(cwd, t.replace(/(^|[\\/])\*+$/, "$1.")));
    const driveRoot = /^[a-z]:$/.test(abs);
    const worktreeRoot = ctx.roots.some((r) => key(r).endsWith(".wt") && win32.dirname(abs).toLowerCase() === key(r));
    const isRoot = driveRoot || worktreeRoot || ctx.roots.some((r) => abs === key(r));
    const isGit = /(^|\\)\.git(\\|$)/.test(abs);
    if (recursive && (isRoot || isGit)) return deny(`recursive delete of ${t} is blocked (workspace root, drive root or .git)`);
    if (!inside(t, cwd, ctx.roots)) return recursive ? deny(`recursive delete outside the workspace is blocked: ${t}`) : ask("outside the workspace");
  }
  return undefined;
}

function checkFetch(tokens: string[], seg: string, cwd: string): Decision | undefined {
  const c0 = (tokens[0] ?? "").toLowerCase();
  const refs = (list: (string | undefined)[]) => downloadRefs(list.filter((x): x is string => !!x), cwd).length > 0;
  const where = `downloads should go to ${DOWNLOAD_DIR}/`;
  if (/downloadfile\(|certutil|bitsadmin/i.test(seg) && !refs(tokens)) return ask(where);
  if (c0 === "curl" || c0 === "curl.exe") {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (/^--remote-name(-all)?$/.test(t) || /^-[A-Za-z]*O[A-Za-z]*$/.test(t)) return ask(where);
      if (/^--output$/.test(t) || /^-[A-Za-z]*o$/.test(t)) {
        const v = tokens[i + 1];
        if (!v || !(["-", "nul", "/dev/null"].includes(v.toLowerCase()) || refs([v]))) return ask(where);
      }
    }
  } else if (c0 === "wget") {
    const toStdout = tokens.some((t, i) => /^-[A-Za-z]*O-$/.test(t) || (/^-[A-Za-z]*O$/.test(t) && tokens[i + 1] === "-"));
    if (!toStdout && !refs(tokens)) return ask(where);
  } else if (["iwr", "irm", "invoke-webrequest", "invoke-restmethod"].includes(c0)) {
    const i = tokens.findIndex((t) => /^-o(utfile)?$/i.test(t));
    if (i >= 0 && !refs([tokens[i + 1]])) return ask(where);
  } else if (c0 === "start-bitstransfer" && !refs(tokens)) return ask(where);
  return undefined;
}

function checkDownloadUse(tokens: string[], seg: string, cwd: string, execPipe: boolean, ctx: Ctx): Decision | undefined {
  const c0 = (tokens[0] ?? "").toLowerCase();
  const safe = SAFE_WITH_DOWNLOADS.has(c0) || seg.includes("inspect-download.ts");
  const refs = downloadRefs(tokens, cwd);
  if (refs.length === 0 && !(DOWNLOAD_DIR_ABS.test(key(cwd)) && !safe)) return undefined;
  if (refs.length === 0) return deny(`running files from ${DOWNLOAD_DIR}/ requires inspection first; run them from the workspace root by path`);
  if (safe && !execPipe) return undefined;
  for (const abs of new Set(refs)) {
    const sha = ctx.shaOf(abs);
    if (!sha) return deny(`cannot read ${abs} (does it exist?), so it cannot be verified`);
    const v = ctx.verdictOf(sha);
    const rel = `${DOWNLOAD_DIR}/${win32.basename(abs)}`;
    if (!v) return deny(`${rel} came from a download and has not been inspected. Run: bun tools/security/inspect-download.ts ${rel}`);
    if (!v.clean) return deny(`${rel} failed inspection (defender: ${v.defender}; ${v.findings.join(", ") || "no pattern findings"})`);
  }
  return undefined;
}

function nextCwd(tokens: string[], cwd: string): { cwd: string; known: boolean } {
  const target = tokens.slice(1).find((t) => !t.startsWith("-") && t.toLowerCase() !== "/d");
  if (!target || isUnresolved(target) || /^[\\/](?![\\/])/.test(target)) return { cwd, known: false };
  return { cwd: win32.resolve(cwd, target), known: true };
}

const OUTSIDE_ENV =
  /\$HOME\b|\$PROFILE\b|\$\{env:|\$env:(?:TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|HOME|HOMEDRIVE|HOMEPATH|SystemDrive|PUBLIC|windir|SystemRoot|ProgramFiles|ProgramData)\b|%(?:TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|windir|SystemRoot)%|\b(?:Cert|Env|HKLM|HKCU):|(?<![\w])\\\\[\w.-]+\\|(?:^|\s)~[\\/]/i;
const UNVERIFIABLE =
  /(?:^|\s)-(?:enc\w*|ec)\s+[A-Za-z0-9+/=]{4,}|IO\.Directory\]::Delete|rmtree|rimraf|\.rmSync\(|\bfs\.rm|git\s+config\s+--(?:global|system)|\bgh\s+(?:repo|release)\s+delete/i;

function classifyShell(command: string, cwd0: string, ctx: Ctx): Decision {
  const text = unwrap(blankData(command));
  const execPipe = EXEC.test(text);
  if (FETCHER.test(text) && execPipe) {
    return deny(`running downloaded code directly is blocked. Download to ${DOWNLOAD_DIR}/, run bun tools/security/inspect-download.ts on it, then run the file once the verdict is clean`);
  }
  const segments = text.split(/\r?\n|;|&&|\|\||\||[{}]/).map((s) => s.trim()).filter(Boolean);
  let pending: Decision | undefined;
  const note = (d: Decision | undefined): void => {
    if (d && !pending) pending = d;
  };
  if (!inside(cwd0, cwd0, ctx.roots)) note(ask("working directory is outside the workspace"));

  let cwd = cwd0;
  let known = true;
  for (const seg of segments) {
    for (const [re, why, extra] of DENY_RULES) if (re.test(seg) && (!extra || extra(seg))) return deny(why);
    const tokens = args(seg);
    const c0 = tokens[0] ?? "";
    if (CD_CMD.test(c0) || POP_CMD.test(c0)) {
      const n = POP_CMD.test(c0) ? { cwd, known: false } : nextCwd(tokens, cwd);
      cwd = n.cwd;
      known = n.known;
      if (!known) note(ask("cannot track the directory change"));
      else if (!inside(cwd, cwd, ctx.roots)) note(ask("directory outside the workspace"));
      continue;
    }
    const del = checkDelete(tokens, cwd, known, ctx);
    if (del?.verdict === "deny") return del;
    note(del);
    const use = checkDownloadUse(tokens, seg, cwd, execPipe, ctx);
    if (use) return use;
    if (WRITERS.test(c0) || />{1,2}\s*\S/.test(seg)) {
      const hit = tokens.flatMap((t) => t.split(PARTS)).some((p) => p && PROTECTED.test(win32.resolve(cwd, p.replace(/\//g, "\\"))));
      if (hit) note(ask("guard, hook or git internals need a person's approval"));
    }
    note(checkFetch(tokens, seg, cwd));
  }

  for (const m of text.matchAll(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`;|&<>()]*/g)) {
    if (!inside(m[0], cwd0, ctx.roots)) note(ask("path outside the workspace"));
  }
  if (OUTSIDE_ENV.test(text) || UNVERIFIABLE.test(text)) note(ask("path outside the workspace or cannot be verified"));
  for (const t of args(text)) {
    if (/^[\\/][\w.-]+[\\/]/.test(t)) note(ask("path outside the workspace"));
    for (const p of t.split(PARTS)) {
      if (/(^|[\\/])\.\.([\\/]|$)/.test(p) && !/^[a-z]+:\/\//i.test(p) && !inside(p, cwd0, ctx.roots)) note(ask("path outside the workspace"));
    }
  }
  return pending ?? allow("routine workspace command");
}

const HANDOFF_REQUEST = /[\\/]temp[\\/]handoff[\\/][^\\/]*\.request\.json$/i;

function classifyFiles(input: Json, cwd: string, ctx: Ctx, sessionId: string | undefined, write: boolean): Decision {
  const paths = collectPaths(input);
  if (paths.length === 0) return ask("no path to check");
  let assigned: string[] | undefined;
  const decisions = paths.map((p): Decision => {
    if (!inside(p, cwd, ctx.roots)) return deny(`outside the workspace: ${p}; use a path inside the workspace`);
    const abs = win32.resolve(cwd, p);
    if (write && PROTECTED.test(abs)) return ask("guard, hook or git internals need a person's approval");
    // A request file assigns a worktree, so a subagent must not write one for itself.
    if (write && HANDOFF_REQUEST.test(abs) && ctx.sessionOf(sessionId) !== "main") return ask("handoff requests are written by the main session or a person");
    const wt = worktreeOf(abs, ctx.main);
    if (!wt) return allow("inside the workspace");
    const name = wt.slice(wt.lastIndexOf("\\") + 1);
    const kind = ctx.sessionOf(sessionId);
    if (kind === "main") return ask(`worktree ${name} needs a person's approval`);
    if (kind === "unknown") return ask("session unknown; cannot check worktree ownership");
    assigned ??= ctx.assigned();
    if (assigned.includes(wt)) return allow("assigned worktree");
    return deny(`worktree ${name} is not assigned to this subagent; hand the work to its owner with a handoff request`);
  });
  return worst(decisions) ?? ask("no path to check");
}

const RANK: Record<Verdict, number> = { deny: 2, ask: 1, allow: 0 };
// The most restrictive decision; the first one wins among equals.
function worst(ds: Decision[]): Decision | undefined {
  return ds.reduce<Decision | undefined>((a, d) => (!a || RANK[d.verdict] > RANK[a.verdict] ? d : a), undefined);
}

function classifyOne(payload: Record<string, Json>, ctx: Ctx): Decision {
  try {
    const secret = secretDecide(payload);
    if (secret.deny) return { verdict: "deny", reason: secret.reason };
    const tool = String(payload.tool_name ?? payload.toolName ?? "").toLowerCase();
    const input = parseInput(payload);
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : ctx.cwd;
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : undefined;
    if (SHELL_TOOLS.has(tool)) {
      const command = input && typeof input === "object" && !Array.isArray(input) ? input.command : undefined;
      return typeof command === "string" ? classifyShell(command, cwd, ctx) : ask("no command to check");
    }
    if (FILE_TOOLS.has(tool)) return classifyFiles(input, cwd, ctx, sessionId, true);
    if (READ_TOOLS.has(tool)) return classifyFiles(input, cwd, ctx, sessionId, false);
    return ask("not a tool this hook decides");
  } catch {
    return ask("could not be analysed");
  }
}

// A payload is either one tool call (tool_name / toolName) or a batch under toolCalls[{name,args}].
export function classify(payload: Record<string, Json>, ctx: Ctx): Decision {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return ask("not a tool call");
  if (payload.tool_name === undefined && payload.toolName === undefined && Array.isArray(payload.toolCalls)) {
    const calls = payload.toolCalls;
    if (calls.length === 0) return ask("not a tool call");
    const one = (c: Json): Decision => {
      if (!c || typeof c !== "object" || Array.isArray(c)) return ask("not a tool call");
      const single: Record<string, Json> = { tool_name: c.name ?? null, tool_input: c.args ?? null };
      if (payload.cwd !== undefined) single.cwd = payload.cwd;
      if (payload.sessionId !== undefined) single.sessionId = payload.sessionId;
      return classifyOne(single, ctx);
    };
    return worst(calls.map(one)) ?? ask("not a tool call");
  }
  return classifyOne(payload, ctx);
}


async function main(): Promise<void> {
  const stdin = await new Response(Bun.stdin.stream()).text();
  let payload: Record<string, Json>;
  try {
    payload = JSON.parse(stdin) as Record<string, Json>;
  } catch {
    return;
  }
  const top = win32.resolve(import.meta.dir, "..", "..");
  const main = workspaceRoot(top);
  const ctx: Ctx = {
    main,
    roots: [main, `${main}.wt`],
    top: main,
    cwd: process.cwd(),
    shaOf: sha256Of,
    verdictOf: (sha) => readVerdict(top, sha),
    sessionOf: (id) => sessionKind(id, stateDirExistsIn(copilotStateRoot())),
    assigned: () => readAssignments(main),
  };
  const d = classify(payload, ctx);
  if (d.verdict === "ask") return;
  const decision = d.verdict === "allow" ? "allow" : "deny";
  process.stdout.write(
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: d.reason } })}\n`,
  );
}

if (import.meta.main) await main();
