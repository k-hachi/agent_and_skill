// Apply a batch of issues to a GitHub repository and project.
// Usage: bun tools/gh-project/apply.ts <batch.json> [--dry-run]
//
// Batch format (JSON):
//   {
//     "labels": { "<label name>": "<hex color without #>" },
//     "epics":   [{ "id": "M0", "title": "...", "body": "...", "deps": ["<id>"] }],
//     "tickets": [{ "id": "T1", "title": "...", "body": "...", "labels": ["<label>"],
//                   "epic": "<epic id>", "deps": ["<id of blocking item>"] }]
//   }
// Epics get the `type:epic` label automatically. `deps` lists items that block the item (epics or tickets).
//
// Steps: ensure labels -> create Issues + add to Project -> link tickets as sub-issues of their epic
// -> add blocked-by links. State is kept in `<batch>.map.json` (created issues and completed links),
// so re-running skips finished work. `--dry-run` prints the planned gh calls and runs nothing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ghRunner, projectTarget, type ProjectTarget, type Runner } from "./gh.ts";

export type Epic = { id: string; title: string; body: string; deps: string[] };
export type Ticket = Epic & { labels: string[]; epic: string };
export type Batch = { labels: Record<string, string>; epics: Epic[]; tickets: Ticket[] };
export type Item = Epic & { labels: string[] };
export type IssueRef = { number: number; id: number; url: string };
export type State = { items: Record<string, IssueRef>; links: string[] };

export function emptyState(): State {
  return { items: {}, links: [] };
}

// Accepts the legacy flat map (id -> ref) as well as the current format.
export function parseState(text: string): State {
  const raw = JSON.parse(text);
  if (raw && typeof raw.items === "object" && Array.isArray(raw.links)) return raw as State;
  return { items: raw ?? {}, links: [] };
}

export function allItems(batch: Batch): Item[] {
  return [...batch.epics.map((e) => ({ ...e, labels: ["type:epic"] })), ...batch.tickets];
}

export function labelArgs(repo: string, name: string, color: string): string[] {
  return ["label", "create", name, "-R", repo, "--color", color, "--force"];
}

export function createIssueArgs(repo: string, it: Item): string[] {
  const args = ["issue", "create", "-R", repo, "-t", it.title, "-b", it.body];
  for (const l of it.labels) args.push("-l", l);
  return args;
}

export const issueIdArgs = (repo: string, number: number): string[] => ["api", `repos/${repo}/issues/${number}`, "--jq", ".id"];
export const projectAddArgs = (target: ProjectTarget, url: string): string[] => ["project", "item-add", String(target.number), "--owner", target.owner, "--url", url];
export const subIssueArgs = (repo: string, epicNumber: number, subId: number): string[] =>
  ["api", "-X", "POST", `repos/${repo}/issues/${epicNumber}/sub_issues`, "-F", `sub_issue_id=${subId}`];
export const blockedByArgs = (repo: string, number: number, blockerId: number): string[] =>
  ["api", "-X", "POST", `repos/${repo}/issues/${number}/dependencies/blocked_by`, "-F", `issue_id=${blockerId}`];

export type LinkPlan = { key: string; kind: "sub" | "dep"; from: string; to: string };

// Pure: link operations still to do, in execution order (sub-issues first, then blocked-by).
export function planLinks(batch: Batch, state: State): LinkPlan[] {
  const plan: LinkPlan[] = [];
  for (const t of batch.tickets) plan.push({ key: `sub:${t.epic}>${t.id}`, kind: "sub", from: t.epic, to: t.id });
  for (const it of allItems(batch)) for (const d of it.deps) plan.push({ key: `dep:${it.id}<${d}`, kind: "dep", from: it.id, to: d });
  return plan.filter((p) => !state.links.includes(p.key));
}

// Pure: validates references and returns problems (empty when the batch is consistent).
export function validateBatch(batch: Batch): string[] {
  const ids = new Set<string>();
  const problems: string[] = [];
  for (const it of allItems(batch)) {
    if (ids.has(it.id)) problems.push(`duplicate id ${it.id}`);
    ids.add(it.id);
  }
  for (const t of batch.tickets) if (!batch.epics.some((e) => e.id === t.epic)) problems.push(`${t.id}: unknown epic ${t.epic}`);
  for (const it of allItems(batch)) for (const d of it.deps) if (!ids.has(d)) problems.push(`${it.id}: unknown dep ${d}`);
  return problems;
}

export type Deps = {
  target: ProjectTarget;
  run: Runner;
  save: (state: State) => void;
  log: (line: string) => void;
  dryRun: boolean;
};

export function applyBatch(batch: Batch, state: State, deps: Deps): { created: number; failures: string[] } {
  const problems = validateBatch(batch);
  if (problems.length) throw new Error(`invalid batch: ${problems.join("; ")}`);
  const { target, run, save, log, dryRun } = deps;
  for (const { url, number } of Object.values(state.items)) {
    const savedPath = URL.parse(url)?.pathname.toLowerCase();
    if (savedPath !== `/${target.repo.toLowerCase()}/issues/${number}`) {
      throw new Error("saved batch contains issues from a different repository; use a separate batch file");
    }
  }
  const exec = (args: string[]): string => {
    if (dryRun) {
      log(`gh ${args.join(" ")}`);
      return "";
    }
    return run(args);
  };

  for (const [name, color] of Object.entries(batch.labels)) exec(labelArgs(target.repo, name, color));

  for (const it of allItems(batch)) {
    if (state.items[it.id]) continue;
    const url = exec(createIssueArgs(target.repo, it));
    if (dryRun) {
      log(`gh ${projectAddArgs(target, `<url of ${it.id}>`).join(" ")}`);
      continue;
    }
    const number = Number(url.split("/").pop());
    const id = Number(exec(issueIdArgs(target.repo, number)));
    state.items[it.id] = { number, id, url };
    save(state);
    exec(projectAddArgs(target, url));
    log(`${it.id} -> #${number}`);
  }

  const failures: string[] = [];
  for (const p of planLinks(batch, state)) {
    if (dryRun) {
      const label = p.kind === "sub" ? `sub_issues ${p.from} <- ${p.to}` : `blocked_by ${p.from} <- ${p.to}`;
      log(`gh api -X POST ... ${label}`);
      continue;
    }
    try {
      const from = state.items[p.from];
      const to = state.items[p.to];
      exec(p.kind === "sub" ? subIssueArgs(target.repo, from.number, to.id) : blockedByArgs(target.repo, from.number, to.id));
      state.links.push(p.key);
      save(state);
    } catch (e) {
      failures.push(`${p.kind} ${p.from}<-${p.to}: ${(e as Error).message}`);
    }
  }
  return { created: Object.keys(state.items).length, failures };
}

if (import.meta.main) {
  const [file, flag] = process.argv.slice(2);
  if (!file) {
    console.error("usage: bun tools/gh-project/apply.ts <batch.json> [--dry-run]");
    process.exit(2);
  }
  const batch = JSON.parse(readFileSync(file, "utf8")) as Batch;
  const mapFile = file.replace(/\.json$/, "") + ".map.json";
  const state = existsSync(mapFile) ? parseState(readFileSync(mapFile, "utf8")) : emptyState();
  const result = applyBatch(batch, state, {
    target: projectTarget(),
    run: ghRunner,
    save: (s) => writeFileSync(mapFile, JSON.stringify(s, null, 1)),
    log: console.log,
    dryRun: flag === "--dry-run",
  });
  console.log(JSON.stringify(result));
  if (result.failures.length) process.exit(1);
}
