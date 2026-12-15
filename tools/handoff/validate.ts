// Validate a handoff file: bun tools/handoff/validate.ts <request|result> <file.json> [--request <request.json>] [--ready]
// Also: bun tools/handoff/validate.ts dir <main-checkout> prints the handoff directory (temp/handoff of the main checkout).
// Prints one JSON line { pass, kind, errors }; exit code 0 = valid, 1 = invalid or unreadable.
// With --request, a result is also checked against the request's scope and escalation limits.
// With --ready, a request must also carry refs and a spec (api, tests, loop): the contract for Haiku (docs/agent-routing.md).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkEscalation, checkScope, handoffDir, validateRequest, validateResult } from "./handoff.ts";

type Kind = "request" | "result";

function readJson(path: string): { value?: unknown; error?: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf-8").replace(/^\uFEFF/, "");
  } catch (e) {
    return { error: `root: cannot read ${path}: ${(e as Error).message}` };
  }
  try {
    return { value: JSON.parse(text) };
  } catch (e) {
    return { error: `root: not valid JSON: ${(e as Error).message}` };
  }
}

export function validateFile(kind: Kind, path: string, requestPath?: string, ready = false): string[] {
  const file = readJson(path);
  if (file.error) return [file.error];
  if (kind === "request") return validateRequest(file.value, { ready });
  const errors = validateResult(file.value);
  if (requestPath === undefined || errors.length > 0) return errors;
  // A blocked result may report that the request itself was unusable, so it never depends on the request.
  const blocked = (file.value as { status?: unknown }).status === "blocked";
  const noFiles = (file.value as { files: string[] }).files.length === 0 ? [] : ["files: a blocked result must not list changed files"];
  const req = readJson(requestPath);
  if (req.error) return blocked ? noFiles : [req.error];
  const reqErrors = validateRequest(req.value);
  if (reqErrors.length > 0) return blocked ? noFiles : reqErrors.map((e) => `request ${e}`);
  const typedReq = req.value as { scope: string[]; limits: { minutes: number; retries: number } };
  const res = file.value as { files: string[]; status: string; attempts?: number; elapsedMinutes?: number };
  return [...checkScope(typedReq, res), ...checkEscalation(typedReq, res)];
}

const USAGE = "usage: validate.ts dir <main-checkout> | validate.ts <request|result> <file.json> [--request <request.json>] [--ready] (--request only with result; --ready only with request: Haiku-ready fields required; a blocked result stays valid when the request is invalid)";

function fail(kind: string | null, error: string): never {
  console.log(JSON.stringify({ pass: false, kind, errors: [error] }));
  process.exit(1);
}

function parse(): { request?: string; ready: boolean; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({ options: { request: { type: "string" }, ready: { type: "boolean" } }, allowPositionals: true });
    return { request: values.request, ready: values.ready === true, positionals };
  } catch (e) {
    return fail(null, `${USAGE}: ${(e as Error).message}`);
  }
}

if (import.meta.main) {
  const { request, ready, positionals } = parse();
  const [kind, path] = positionals;
  if (kind === "dir") {
    try {
      if (positionals.length !== 2 || request !== undefined || ready) throw new Error(USAGE);
      console.log(JSON.stringify({ pass: true, kind, errors: [], dir: handoffDir(path) }));
      process.exit(0);
    } catch (e) {
      fail(kind, (e as Error).message);
    }
  }
  if ((kind !== "request" && kind !== "result") || !path || positionals.length > 2 || (kind === "request" && request !== undefined) || (kind === "result" && ready)) {
    fail(kind ?? null, USAGE);
  }
  const errors = validateFile(kind, path, request, ready);
  console.log(JSON.stringify({ pass: errors.length === 0, kind, errors }));
  process.exit(errors.length === 0 ? 0 : 1);
}
