// Handoff contract between the orchestrator and executor agents (docs/agent-topology.md section 4).
// The validators below are the single definition of the request (依頼票) and result (結果票) schemas; the CLI is validate.ts.
export const MAX_REQUEST_BYTES = 4096;
export const MAX_RESULT_BYTES = 4096;
export const MAX_SUMMARY_LINE = 200;
// Handoff files are written under the MAIN checkout, not a worktree: temp/ differs per worktree, so one fixed place keeps both sides in agreement.
export const HANDOFF_SUBDIR = "temp/handoff";
export const STATUSES = ["done", "failed", "blocked", "escalate"] as const;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isText(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

// Repository-relative, forward or back slashes, no drive letter, no absolute root, no ".." segment.
export function isRelativePath(v: unknown): v is string {
  if (!isText(v)) return false;
  if (/^([a-zA-Z]:|[\\/])/.test(v)) return false;
  return !v.split(/[\\/]/).includes("..");
}

// Absolute: drive letter + slash, UNC, or POSIX root; ".." segments are rejected.
export function isAbsolutePath(v: unknown): v is string {
  if (!isText(v)) return false;
  if (!/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(v)) return false;
  return !v.split(/[\\/]/).includes("..");
}

// The one place that defines where handoff request/result files go; mainCheckout must be absolute.
export function handoffDir(mainCheckout: string): string {
  if (!isAbsolutePath(mainCheckout)) throw new Error("mainCheckout must be an absolute path");
  return `${mainCheckout.replace(/[\\/]+$/, "")}/${HANDOFF_SUBDIR}`;
}

function isPathList(v: unknown, nonEmpty: boolean): v is string[] {
  return Array.isArray(v) && (!nonEmpty || v.length > 0) && v.every(isRelativePath);
}

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

function unknownFields(o: Obj, known: readonly string[], prefix = ""): string[] {
  return Object.keys(o)
    .filter((k) => !known.includes(k) && o[k] !== undefined)
    .map((k) => `${prefix}${k}: unknown field`);
}

function checkLines(lines: unknown): boolean {
  if (typeof lines !== "string") return false;
  const m = /^(\d+)(?:-(\d+))?$/.exec(lines);
  return m !== null && Number(m[1]) >= 1 && (m[2] === undefined || Number(m[1]) <= Number(m[2]));
}

function isTextList(v: unknown, nonEmpty: boolean): v is string[] {
  return Array.isArray(v) && (!nonEmpty || v.length > 0) && v.every(isText);
}

function checkSpec(spec: unknown, ready: boolean): string[] {
  if (!isObj(spec)) return ["spec: must be an object"];
  const errors: string[] = [];
  if (!isTextList(spec.api, false)) errors.push("spec.api: must be an array of non-empty strings");
  else if (ready && spec.api.length === 0) errors.push("spec.api: ready request needs at least one signature");
  if (!isTextList(spec.tests, true)) errors.push("spec.tests: must be a non-empty array of non-empty strings");
  if (!isTextList(spec.deps, false)) errors.push("spec.deps: must be an array of non-empty strings");
  if (!isText(spec.loop)) errors.push("spec.loop: must be a non-empty string");
  errors.push(...unknownFields(spec, ["api", "tests", "deps", "loop"], "spec."));
  return errors;
}

// ready = a request for the cheap executor (Haiku): every decision is already in the request.
export function validateRequest(input: unknown, opts: { ready?: boolean } = {}): string[] {
  if (!isObj(input)) return ["root: must be an object"];
  const errors: string[] = [];
  if (!isInt(input.ticket, 1, Number.MAX_SAFE_INTEGER)) errors.push("ticket: must be a positive integer");
  if (!isText(input.goal)) errors.push("goal: must be a non-empty string");
  if (!Array.isArray(input.verify) || input.verify.length === 0 || !input.verify.every(isText)) {
    errors.push("verify: must be a non-empty array of non-empty strings");
  }
  if (!isPathList(input.scope, true)) errors.push("scope: must be a non-empty array of relative paths");

  if (!isAbsolutePath(input.worktree)) errors.push("worktree: must be an absolute path");

  if (!Array.isArray(input.refs)) errors.push("refs: must be an array");
  else {
    if (opts.ready && input.refs.length === 0) errors.push("refs: ready request needs at least one ref");
    input.refs.forEach((ref, i) => {
      const at = `refs[${i}]`;
      if (!isObj(ref)) return void errors.push(`${at}: must be an object`);
      if (!isRelativePath(ref.path)) errors.push(`${at}.path: must be a relative path`);
      if (ref.lines !== undefined && !checkLines(ref.lines)) errors.push(`${at}.lines: must look like 10 or 10-20 (start <= end)`);
      errors.push(...unknownFields(ref, ["path", "lines"], `${at}.`));
    });
  }

  if (input.spec !== undefined) errors.push(...checkSpec(input.spec, opts.ready === true));
  else if (opts.ready) errors.push("spec: required for a ready (Haiku) request");

  if (!isObj(input.limits)) errors.push("limits: must be an object");
  else {
    if (!isInt(input.limits.minutes, 1, 10)) errors.push("limits.minutes: must be an integer from 1 to 10");
    if (!isInt(input.limits.retries, 0, 2)) errors.push("limits.retries: must be an integer from 0 to 2");
    errors.push(...unknownFields(input.limits, ["minutes", "retries"], "limits."));
  }

  errors.push(...unknownFields(input, ["ticket", "goal", "verify", "scope", "worktree", "refs", "spec", "limits"]));
  // The request is paths and short text only; a large one means context is being pasted instead of referenced.
  const bytes = new TextEncoder().encode(JSON.stringify(input)).length;
  if (bytes > MAX_REQUEST_BYTES) errors.push(`root: request is larger than ${MAX_REQUEST_BYTES} bytes (pass refs, not content)`);
  return errors;
}

export function validateResult(input: unknown): string[] {
  if (!isObj(input)) return ["root: must be an object"];
  const errors: string[] = [];
  const status = input.status;
  if (!STATUSES.includes(status as (typeof STATUSES)[number])) errors.push(`status: must be one of ${STATUSES.join(", ")}`);

  // A sha or a plain branch name: never an option ("--x"), a ref expression ("HEAD~1") or a path escape.
  if (input.commit !== undefined && !(typeof input.commit === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(input.commit) && !input.commit.includes(".."))) {
    errors.push("commit: must be a sha or a branch name");
  } else if (status === "done" && input.commit === undefined) errors.push("commit: required when status is done");

  const verifyShape =
    Array.isArray(input.verify) &&
    input.verify.every((v) => isObj(v) && isText(v.command) && typeof v.exitCode === "number" && unknownFields(v, ["command", "exitCode"]).length === 0);
  // Windows crash codes are either negative (int32) or large unsigned (uint32), so accept both ranges.
  if (!verifyShape) errors.push("verify: must be an array of { command, exitCode }");
  else if (!(input.verify as { exitCode: number }[]).every((v) => isInt(v.exitCode, -(2 ** 31), 2 ** 32 - 1))) {
    errors.push("verify: exitCode must be an integer");
  } else if (status === "done") {
    const entries = input.verify as { exitCode: number }[];
    if (entries.length === 0) errors.push("verify: status done needs at least one verify entry");
    else if (entries.some((v) => v.exitCode !== 0)) errors.push("verify: status done needs every exitCode to be 0");
  }

  if (!isPathList(input.files, false)) errors.push("files: must be an array of relative paths");

  const lines = typeof input.summary === "string" ? input.summary.split(/\r?\n/) : [];
  if (typeof input.summary !== "string" || lines.length > 3 || lines.some((l) => l.trim() === "")) {
    errors.push("summary: must be 1 to 3 non-empty lines");
  } else if (lines.some((l) => l.length > MAX_SUMMARY_LINE)) errors.push(`summary: each line must be at most ${MAX_SUMMARY_LINE} characters`);

  if (input.log !== undefined && !(isRelativePath(input.log) && /^temp[\\/]/.test(input.log))) {
    errors.push("log: must be a path under temp/");
  }

  if (!Array.isArray(input.questions) || !input.questions.every(isText)) errors.push("questions: must be an array of non-empty strings");

  if (input.attempts !== undefined && !isInt(input.attempts, 0, Number.MAX_SAFE_INTEGER)) errors.push("attempts: must be a non-negative integer");
  if (input.elapsedMinutes !== undefined && !(typeof input.elapsedMinutes === "number" && Number.isFinite(input.elapsedMinutes) && input.elapsedMinutes >= 0)) {
    errors.push("elapsedMinutes: must be a non-negative number");
  }

  errors.push(...unknownFields(input, ["status", "commit", "verify", "files", "summary", "log", "questions", "attempts", "elapsedMinutes"]));
  // The orchestrator reads only this; details belong in the log file.
  const bytes = new TextEncoder().encode(JSON.stringify(input)).length;
  if (bytes > MAX_RESULT_BYTES) errors.push(`root: result is larger than ${MAX_RESULT_BYTES} bytes (put details in the log file)`);
  return errors;
}

// Windows paths are case-insensitive, so compare lower-cased with "./" and duplicate slashes collapsed.
function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/(^|\/)\.(?=\/)/g, "$1").replace(/^\//, "").toLowerCase();
}

// Both inputs must already be valid. A scope entry ending in "/" covers its directory; any other entry is one file.
export function checkScope(request: { scope: string[] }, result: { files: string[] }): string[] {
  const scope = request.scope.map(norm);
  const inScope = (file: string) => scope.some((s) => (s.endsWith("/") ? file.startsWith(s) : file === s || file.startsWith(`${s}/`)));
  return result.files.filter((f) => !inScope(norm(f))).map((f) => `files: ${f} is outside the request scope`);
}

// Escalation is only allowed once the failed attempts reach limits.retries or the time limit is exceeded (docs/agent-topology.md 4.3).
export function checkEscalation(
  request: { limits: { minutes: number; retries: number } },
  result: { status: string; attempts?: number; elapsedMinutes?: number },
): string[] {
  if (result.status !== "escalate") return [];
  const { minutes, retries } = request.limits;
  const exhausted = result.attempts !== undefined && result.attempts >= retries;
  const late = result.elapsedMinutes !== undefined && result.elapsedMinutes > minutes;
  return exhausted || late ? [] : [`status: escalate needs attempts >= limits.retries (${retries}) or elapsedMinutes > limits.minutes (${minutes})`];
}
