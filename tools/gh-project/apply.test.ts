import { expect, test } from "bun:test";
import { applyBatch, emptyState, parseState, planLinks, type Batch, type State } from "./apply.ts";

const target = { repo: "example-org/sample", owner: "example-team", number: 17 };
const REPO = target.repo;

const batch: Batch = {
  labels: { "type:epic": "3e4b9e" },
  epics: [{ id: "M0", title: "E", body: "b", deps: [] }],
  tickets: [
    { id: "T1", title: "t1", body: "b", labels: ["human"], epic: "M0", deps: [] },
    { id: "T2", title: "t2", body: "b", labels: [], epic: "M0", deps: ["T1"] },
  ],
};

function fake() {
  const calls: string[][] = [];
  let n = 100;
  const run = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "issue") return `https://github.com/${REPO}/issues/${++n}`;
    if (args[0] === "api" && args.includes("--jq")) return String(Number(args[1].split("/").pop()) * 10);
    return "";
  };
  return { calls, run };
}

const quiet = { log: () => {}, save: () => {} };

test("runs labels, creates, project add, sub-issue and blocked-by in order", () => {
  const f = fake();
  const state = emptyState();
  const r = applyBatch(batch, state, { target, ...quiet, run: f.run, dryRun: false });
  expect(r).toEqual({ created: 3, failures: [] });
  const kinds = f.calls.map((c) => c.slice(0, 2).join(" "));
  expect(kinds.slice(0, 5)).toEqual(["label create", "issue create", "api repos/example-org/sample/issues/101", "project item-add", "issue create"]);
  expect(f.calls[3]).toEqual(["project", "item-add", "17", "--owner", "example-team", "--url", `https://github.com/${REPO}/issues/101`]);
  expect(f.calls.at(-3)).toEqual(["api", "-X", "POST", `repos/${REPO}/issues/101/sub_issues`, "-F", "sub_issue_id=1020"]);
  expect(f.calls.at(-1)).toEqual(["api", "-X", "POST", `repos/${REPO}/issues/103/dependencies/blocked_by`, "-F", "issue_id=1020"]);
  expect(state.links).toHaveLength(3);
});

test("is idempotent when re-run with saved state", () => {
  const f = fake();
  const state = emptyState();
  applyBatch(batch, state, { target, ...quiet, run: f.run, dryRun: false });
  const reloaded: State = parseState(JSON.stringify(state));
  const f2 = fake();
  applyBatch(batch, reloaded, { target, ...quiet, run: f2.run, dryRun: false });
  expect(f2.calls.every((c) => c[0] === "label")).toBe(true);
  expect(planLinks(batch, reloaded)).toEqual([]);
});

test("failed link is retried on next run", () => {
  const f = fake();
  const state = emptyState();
  let failOnce = true;
  const run = (args: string[]) => {
    if (args.some((a) => a.endsWith("blocked_by")) && failOnce) {
      failOnce = false;
      throw new Error("boom");
    }
    return f.run(args);
  };
  const r = applyBatch(batch, state, { target, ...quiet, run, dryRun: false });
  expect(r.failures).toHaveLength(1);
  expect(planLinks(batch, state)).toHaveLength(1);
});

test("dry-run executes nothing and prints planned calls", () => {
  const f = fake();
  const lines: string[] = [];
  const state = emptyState();
  applyBatch(batch, state, { target, run: f.run, save: () => { throw new Error("no save"); }, log: (l) => lines.push(l), dryRun: true });
  expect(f.calls).toEqual([]);
  expect(state).toEqual(emptyState());
  expect(lines.some((l) => l.startsWith("gh issue create"))).toBe(true);
  expect(lines.some((l) => l.includes("blocked_by T2 <- T1"))).toBe(true);
});

test("rejects unknown references", () => {
  const bad = { ...batch, tickets: [{ ...batch.tickets[0], epic: "NOPE" }] };
  expect(() => applyBatch(bad, emptyState(), { target, ...quiet, run: fake().run, dryRun: true })).toThrow(/unknown epic/);
});

test("rejects a saved batch from another repository before running commands", () => {
  const f = fake();
  const state = { items: { M0: { number: 101, id: 1010, url: "https://github.com/example-org/other/issues/101" } }, links: [] };
  expect(() => applyBatch(batch, state, { target, ...quiet, run: f.run, dryRun: false })).toThrow("different repository");
  expect(f.calls).toEqual([]);
});
