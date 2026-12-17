// Work summary of a GitHub project: bun tools/gh-project/summary.ts [--epic <issue number>]
// Prints one JSON line { ready, inProgress, blocked }. Pure logic is in summarize(); loadInput() does the gh calls through an injected Runner.
import { parseArgs } from "node:util";
import { ghRunner, projectTarget, type ProjectTarget, type Runner } from "./gh.ts";

export type Item = { number: number; status?: string; state?: string; assignees?: string[]; labels?: string[] };
export type Blocker = { number: number; state: string };
export type Summary = { ready: number[]; inProgress: number[]; blocked: { n: number; by: number[] }[] };

const EPIC_LABEL = "type:epic";
const HUMAN_LABEL = "human";
const USAGE = "usage: summary.ts [--epic <issue number>]";

// A missing item state is treated as open: the project lists only issues that still carry a Status.
function isOpen(state: string | undefined): boolean {
  return state === undefined || state.toLowerCase() === "open";
}

// Pure classification. blockers maps an issue number to its blocked_by issues; a missing entry means no blockers.
// With epicChildren, every list is restricted to those issue numbers.
export function summarize(items: Item[], blockers: Record<number, Blocker[]>, epicChildren?: number[]): Summary {
  const scope = epicChildren === undefined ? undefined : new Set(epicChildren);
  const pool = items.filter((it) => scope === undefined || scope.has(it.number)).sort((a, b) => a.number - b.number);
  const summary: Summary = { ready: [], inProgress: [], blocked: [] };

  for (const it of pool) {
    if (it.status === "In Progress") summary.inProgress.push(it.number);
    if (it.status !== "Todo" || !isOpen(it.state)) continue;

    const by = (blockers[it.number] ?? []).filter((b) => isOpen(b.state)).map((b) => b.number).sort((a, b) => a - b);
    if (by.length > 0) {
      summary.blocked.push({ n: it.number, by });
      continue;
    }
    const labels = it.labels ?? [];
    const unassigned = (it.assignees ?? []).length === 0;
    if (unassigned && !labels.includes(EPIC_LABEL) && !labels.includes(HUMAN_LABEL)) summary.ready.push(it.number);
  }
  return summary;
}

type ItemListJson = {
  items?: { status?: string; labels?: string[]; assignees?: string[]; content?: { type?: string; number?: number; state?: string; repository?: string } }[];
};

// Parses `gh project item-list --format json`. Only issues are kept; drafts and pull requests have no issue number to plan with.
export function parseItems(json: string, repo?: string): Item[] {
  const parsed = JSON.parse(json) as ItemListJson;
  const out: Item[] = [];
  for (const it of parsed.items ?? []) {
    const c = it.content;
    if (c?.type !== "Issue" || !Number.isInteger(c.number)) continue;
    if (repo !== undefined && c.repository?.toLowerCase() !== repo.toLowerCase()) continue;
    out.push({ number: c.number as number, status: it.status, state: c.state, assignees: it.assignees, labels: it.labels });
  }
  return out;
}

function parseBlockers(json: string): Blocker[] {
  return (JSON.parse(json) as { number: number; state: string }[]).map((b) => ({ number: b.number, state: b.state }));
}

// Reads the project and, with an epic, its sub-issues. Blockers are fetched only for open Todo issues, the only ones summarize() looks at.
export function loadInput(target: ProjectTarget, run: Runner, epic?: number): { items: Item[]; blockers: Record<number, Blocker[]>; epicChildren?: number[] } {
  const items = parseItems(run(["project", "item-list", String(target.number), "--owner", target.owner, "--format", "json", "--limit", "200"]), target.repo);
  const epicChildren =
    epic === undefined
      ? undefined
      : (JSON.parse(run(["api", `repos/${target.repo}/issues/${epic}/sub_issues`])) as { number: number }[]).map((i) => i.number);

  const blockers: Record<number, Blocker[]> = {};
  for (const it of items) {
    if (it.status !== "Todo" || !isOpen(it.state)) continue;
    if (epicChildren !== undefined && !epicChildren.includes(it.number)) continue;
    blockers[it.number] = parseBlockers(run(["api", `repos/${target.repo}/issues/${it.number}/dependencies/blocked_by`]));
  }
  return epicChildren === undefined ? { items, blockers } : { items, blockers, epicChildren };
}

// Accepts only `--epic <positive integer>`; returns undefined when the option is absent.
export function parseEpic(args: string[]): number | undefined {
  const { values } = parseArgs({ args, options: { epic: { type: "string" } }, strict: true });
  if (values.epic === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(values.epic)) throw new Error(USAGE);
  return Number(values.epic);
}

if (import.meta.main) {
  try {
    const epic = parseEpic(process.argv.slice(2));
    const input = loadInput(projectTarget(), ghRunner, epic);
    console.log(JSON.stringify(summarize(input.items, input.blockers, input.epicChildren)));
  } catch (e) {
    console.error(`summary: ${(e as Error).message}`);
    process.exit(1);
  }
}
