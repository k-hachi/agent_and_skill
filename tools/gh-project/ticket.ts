#!/usr/bin/env bun
// Ticket CLI for GitHub Project #3. Pure functions take an injected Runner (see gh.ts) so tests run without network.
//
// Usage:
//   bun tools/gh-project/ticket.ts status <issue#> <Todo|In Progress|Done>
//   bun tools/gh-project/ticket.ts comment <issue#> <file>
//   bun tools/gh-project/ticket.ts close <issue#>
import { resolve } from "node:path";
import { statSync, readFileSync } from "node:fs";
import { OWNER, PROJECT_NUMBER, REPO, ghRunner, type Runner } from "./gh.ts";

export const STATUSES = ["Todo", "In Progress", "Done"] as const;
export type Status = (typeof STATUSES)[number];

const STATUS_FIELD_NAME = "Status";
const ITEM_LIST_LIMIT = 200;
const PROJECT_ARGS = [String(PROJECT_NUMBER), "--owner", OWNER, "--format", "json"];
const USAGE = [
  "usage:",
  "  bun tools/gh-project/ticket.ts status <issue#> <Todo|In Progress|Done>",
  "  bun tools/gh-project/ticket.ts comment <issue#> <file>",
  "  bun tools/gh-project/ticket.ts close <issue#>",
].join("\n");

export function parseIssueNumber(raw: string | undefined): number {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) {
    throw new Error(`invalid issue number: "${raw ?? ""}" (expected a positive integer)`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`invalid issue number: "${raw}" (out of range)`);
  return n;
}

export function parseStatus(raw: string | undefined): Status {
  const found = STATUSES.find((s) => s === raw);
  if (found === undefined) {
    throw new Error(`invalid status: "${raw ?? ""}" (expected one of: ${STATUSES.join(", ")})`);
  }
  return found;
}

function parseJsonObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`could not parse gh ${what} output as JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`unexpected gh ${what} output: expected a JSON object`);
  }
  return value as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Finds the Project #3 item id for an issue in this repository. */
export function findProjectItemId(run: Runner, issue: number): string {
  const data = parseJsonObject(run(["project", "item-list", ...PROJECT_ARGS, "--limit", String(ITEM_LIST_LIMIT)]), "project item-list");
  const items = Array.isArray(data.items) ? data.items : [];
  for (const raw of items) {
    const item = asRecord(raw);
    const content = asRecord(item?.content);
    if (!item || !content) continue;
    if (content.type !== "Issue" || content.number !== issue) continue;
    if (content.repository !== undefined && content.repository !== REPO) continue;
    if (typeof item.id !== "string" || item.id === "") throw new Error(`project item for issue #${issue} has no id`);
    return item.id;
  }
  const total = typeof data.totalCount === "number" ? data.totalCount : items.length;
  if (total > items.length) {
    throw new Error(`issue #${issue} not found in the first ${items.length} of ${total} project items (list is truncated)`);
  }
  throw new Error(`issue #${issue} is not on Project #${PROJECT_NUMBER} (${REPO})`);
}

/** Reads the Project node id (needed by item-edit). */
export function getProjectId(run: Runner): string {
  const data = parseJsonObject(run(["project", "view", ...PROJECT_ARGS]), "project view");
  if (typeof data.id !== "string" || data.id === "") throw new Error("gh project view output has no project id");
  return data.id;
}

/** Looks up the Status field id and the option id for the requested status. */
export function getStatusField(run: Runner, status: Status): { fieldId: string; optionId: string } {
  const data = parseJsonObject(run(["project", "field-list", ...PROJECT_ARGS]), "project field-list");
  const fields = Array.isArray(data.fields) ? data.fields : [];
  const field = fields.map(asRecord).find((f) => f?.name === STATUS_FIELD_NAME);
  if (!field || typeof field.id !== "string") {
    throw new Error(`Project #${PROJECT_NUMBER} has no "${STATUS_FIELD_NAME}" field`);
  }
  const options = Array.isArray(field.options) ? field.options : [];
  const option = options.map(asRecord).find((o) => o?.name === status);
  if (!option || typeof option.id !== "string") {
    throw new Error(`Status option "${status}" not found in Project #${PROJECT_NUMBER}`);
  }
  return { fieldId: field.id, optionId: option.id };
}

/** Sets the Project #3 Status of an issue. */
export function setStatus(run: Runner, issue: number, status: Status): void {
  const itemId = findProjectItemId(run, issue);
  const projectId = getProjectId(run);
  const { fieldId, optionId } = getStatusField(run, status);
  run([
    "project",
    "item-edit",
    "--id",
    itemId,
    "--project-id",
    projectId,
    "--field-id",
    fieldId,
    "--single-select-option-id",
    optionId,
  ]);
}

/** Posts the file contents as a comment on the issue. */
export function commentIssue(run: Runner, issue: number, file: string): void {
  const path = resolve(file);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`comment file not found: ${file}`);
  if (readFileSync(path, "utf8").trim() === "") throw new Error(`comment file is empty: ${file}`);
  run(["issue", "comment", String(issue), "--repo", REPO, "--body-file", path]);
}

/** Sets Status to Done, then closes the issue. */
export function closeIssue(run: Runner, issue: number): void {
  setStatus(run, issue, "Done");
  run(["issue", "close", String(issue), "--repo", REPO]);
}

/** Thin CLI dispatcher. Returns the success message; throws Error with a clear message on bad input. */
export function runCli(argv: string[], run: Runner = ghRunner): string {
  const [command, ...args] = argv;
  switch (command) {
    case "status": {
      if (args.length !== 2) throw new Error(`status expects 2 arguments, got ${args.length}\n${USAGE}`);
      const issue = parseIssueNumber(args[0]);
      const status = parseStatus(args[1]);
      setStatus(run, issue, status);
      return `#${issue} status -> ${status}`;
    }
    case "comment": {
      if (args.length !== 2) throw new Error(`comment expects 2 arguments, got ${args.length}\n${USAGE}`);
      const issue = parseIssueNumber(args[0]);
      commentIssue(run, issue, args[1] ?? "");
      return `#${issue} commented`;
    }
    case "close": {
      if (args.length !== 1) throw new Error(`close expects 1 argument, got ${args.length}\n${USAGE}`);
      const issue = parseIssueNumber(args[0]);
      closeIssue(run, issue);
      return `#${issue} closed (Status Done)`;
    }
    default:
      throw new Error(`unknown or missing command: "${command ?? ""}"\n${USAGE}`);
  }
}

if (import.meta.main) {
  try {
    console.log(runCli(process.argv.slice(2)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
