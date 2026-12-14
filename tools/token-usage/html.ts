// Render saved token-usage reports (.json) into standalone HTML pages from a template; the page draws the charts itself.
// Usage: bun tools/token-usage/html.ts <report.json>... | --all [--template <file>] [--root <dir>]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { dataDir, repoRoot } from "./store.ts";

export const PLACEHOLDER = "/*@REPORT_DATA@*/";
export const DEFAULT_TEMPLATE = join(import.meta.dir, "report-template.html");
const KINDS = ["sessions", "tickets", "stages"] as const;

// JSON inside <script> must not contain "</script>", "<!--", or the line separators some parsers reject.
const escapeJson = (json: string) =>
  json.replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function renderHtml(template: string, report: unknown): string {
  const pieces = template.split(PLACEHOLDER);
  if (pieces.length !== 2) throw new Error(`template must contain the placeholder ${PLACEHOLDER} exactly once`);
  return pieces[0] + escapeJson(JSON.stringify(report)) + pieces[1];
}

export const htmlPathFor = (jsonPath: string) => jsonPath.replace(/\.json$/i, "") + ".html";

export function writeHtml(jsonPath: string, template = readFileSync(DEFAULT_TEMPLATE, "utf8")): string {
  let report: unknown;
  try {
    report = JSON.parse(readFileSync(jsonPath, "utf8"));
  } catch (error) {
    throw new Error(`${jsonPath}: ${error instanceof Error ? error.message : "unreadable report"}`);
  }
  const out = htmlPathFor(jsonPath);
  writeFileSync(out, renderHtml(template, report));
  return out;
}

function savedReports(root: string): string[] {
  return KINDS.flatMap((kind) => {
    const dir = join(dataDir(root), kind);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".json"))
      .map((f) => join(dir, f));
  });
}

type RunResult = { ok: boolean; error?: string; written?: string[]; errors?: { file: string; error: string }[] };

// Each file is rendered on its own, so one unreadable report does not stop the others.
export function run(argv: string[], ctx: { root: string }): RunResult {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { all: { type: "boolean", default: false }, template: { type: "string" }, root: { type: "string" } },
    });
    if (values.all && positionals.length > 0) return { ok: false, error: "--all takes no report files" };
    const files = values.all ? savedReports(ctx.root) : positionals;
    if (!values.all && files.length === 0) return { ok: false, error: "usage: html.ts <report.json>... | --all [--template <file>]" };
    const template = readFileSync(values.template ?? DEFAULT_TEMPLATE, "utf8");
    const written: string[] = [];
    const errors: { file: string; error: string }[] = [];
    for (const file of files) {
      try {
        written.push(writeHtml(file, template));
      } catch (error) {
        errors.push({ file, error: error instanceof Error ? error.message : "html rendering failed" });
      }
    }
    return errors.length === 0 ? { ok: true, written } : { ok: false, error: `${errors.length} report(s) failed`, written, errors };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "html rendering failed" };
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({ args: argv, allowPositionals: true, strict: false, options: { root: { type: "string" } } });
  let result;
  try {
    result = run(argv, { root: typeof values.root === "string" ? values.root : repoRoot() });
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : "html rendering failed" };
  }
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
