import { expect, test } from "bun:test";
import type { Runner } from "./gh.ts";
import { loadInput, parseEpic, parseItems, summarize, type Blocker, type Item } from "./summary.ts";

const target = { repo: "example-org/sample", owner: "example-team", number: 17 };

test("loadInput ignores issues in other repositories on the same project", () => {
  const calls: string[][] = [];
  const run: Runner = (args) => {
    calls.push(args);
    return JSON.stringify({ items: [
      { status: "Todo", content: { type: "Issue", number: 41, repository: "example-org/other" } },
    ] });
  };
  expect(loadInput(target, run).items).toEqual([]);
  expect(calls).toHaveLength(1);
});

const items: Item[] = [
  { number: 1, status: "Todo", state: "open" },
  { number: 2, status: "Todo", state: "open" },
  { number: 3, status: "Todo", state: "open" },
  { number: 4, status: "In Progress", state: "open", assignees: ["someone"] },
  { number: 5, status: "Todo", state: "open", assignees: ["someone"] },
  { number: 6, status: "Todo", state: "open", labels: ["type:epic"] },
  { number: 7, status: "Todo", state: "open", labels: ["human"] },
  { number: 8, status: "Done", state: "closed" },
  { number: 10, status: "Todo", state: "closed" },
];

const blockers: Record<number, Blocker[]> = {
  2: [{ number: 1, state: "closed" }],
  3: [
    { number: 9, state: "open" },
    { number: 1, state: "closed" },
  ],
};

test("summarize classifies ready, inProgress and blocked issues", () => {
  expect(summarize(items, blockers)).toEqual({
    ready: [1, 2],
    inProgress: [4],
    blocked: [{ n: 3, by: [9] }],
  });
});

test("summarize excludes epics, human issues, assigned issues and closed issues from ready", () => {
  const out = summarize(items, {});
  expect(out.ready).toEqual([1, 2, 3]);
  expect(out.blocked).toEqual([]);
});

test("summarize lists only open blockers in blocked and treats a closed blocker as satisfied", () => {
  const out = summarize(
    [
      { number: 20, status: "Todo", state: "open" },
      { number: 21, status: "Todo", state: "open" },
    ],
    {
      20: [
        { number: 30, state: "open" },
        { number: 31, state: "closed" },
        { number: 29, state: "open" },
      ],
      21: [{ number: 31, state: "closed" }],
    },
  );
  expect(out).toEqual({ ready: [21], inProgress: [], blocked: [{ n: 20, by: [29, 30] }] });
});

test("summarize keeps an open Todo issue out of ready when any blocker is open", () => {
  const out = summarize([{ number: 5, status: "Todo", state: "open" }], { 5: [{ number: 6, state: "open" }] });
  expect(out.ready).toEqual([]);
  expect(out.blocked).toEqual([{ n: 5, by: [6] }]);
});

test("summarize treats a missing blockers entry as no blockers", () => {
  expect(summarize([{ number: 7, status: "Todo", state: "open" }], {}).ready).toEqual([7]);
});

test("summarize compares states case-insensitively and treats a missing item state as open", () => {
  const out = summarize(
    [
      { number: 1, status: "Todo", state: "OPEN" },
      { number: 2, status: "Todo", state: "CLOSED" },
      { number: 3, status: "Todo" },
    ],
    { 1: [{ number: 9, state: "CLOSED" }] },
  );
  expect(out).toEqual({ ready: [1, 3], inProgress: [], blocked: [] });
});

test("summarize sorts every list by issue number", () => {
  const out = summarize(
    [
      { number: 9, status: "In Progress" },
      { number: 4, status: "In Progress" },
      { number: 7, status: "Todo", state: "open" },
      { number: 2, status: "Todo", state: "open" },
    ],
    { 7: [{ number: 12, state: "open" }, { number: 3, state: "open" }], 2: [] },
  );
  expect(out).toEqual({ ready: [2], inProgress: [4, 9], blocked: [{ n: 7, by: [3, 12] }] });
});

test("summarize restricts every list to epic children when given", () => {
  expect(summarize(items, blockers, [1, 4, 9])).toEqual({ ready: [1], inProgress: [4], blocked: [] });
  expect(summarize(items, blockers, [])).toEqual({ ready: [], inProgress: [], blocked: [] });
});

test("parseItems keeps issues with a number and skips drafts and items without content", () => {
  const json = JSON.stringify({
    items: [
      { assignees: ["a"], content: { number: 1, state: "OPEN", type: "Issue" }, labels: ["human"], status: "Todo" },
      { content: { type: "DraftIssue" }, status: "Todo" },
      { status: "Todo" },
      { content: { number: 5, type: "PullRequest" }, status: "Todo" },
    ],
    totalCount: 4,
  });
  expect(parseItems(json)).toEqual([{ number: 1, state: "OPEN", status: "Todo", assignees: ["a"], labels: ["human"] }]);
});

test("loadInput fetches items, then blockers only for open Todo issues", () => {
  const calls: string[] = [];
  const run: Runner = (args) => {
    const key = args.join(" ");
    calls.push(key);
    const out: Record<string, string> = {
      "project item-list 17 --owner example-team --format json --limit 200": JSON.stringify({
        items: [
          { content: { number: 1, state: "OPEN", type: "Issue", repository: target.repo }, status: "Todo" },
          { content: { number: 2, state: "OPEN", type: "Issue", repository: target.repo }, status: "In Progress" },
          { content: { number: 3, state: "CLOSED", type: "Issue", repository: target.repo }, status: "Todo" },
        ],
      }),
      "api repos/example-org/sample/issues/1/dependencies/blocked_by": JSON.stringify([{ number: 9, state: "open" }]),
    };
    if (!(key in out)) throw new Error(`unexpected call: ${key}`);
    return out[key];
  };
  const input = loadInput(target, run);
  expect(calls).toEqual([
    "project item-list 17 --owner example-team --format json --limit 200",
    "api repos/example-org/sample/issues/1/dependencies/blocked_by",
  ]);
  expect(input.blockers).toEqual({ 1: [{ number: 9, state: "open" }] });
  expect(input.epicChildren).toBeUndefined();
});

test("loadInput with an epic reads sub-issues and fetches blockers only for its open Todo children", () => {
  const calls: string[] = [];
  const run: Runner = (args) => {
    const key = args.join(" ");
    calls.push(key);
    const out: Record<string, string> = {
      "project item-list 17 --owner example-team --format json --limit 200": JSON.stringify({
        items: [
          { content: { number: 1, state: "OPEN", type: "Issue", repository: target.repo }, status: "Todo" },
          { content: { number: 2, state: "OPEN", type: "Issue", repository: target.repo }, status: "Todo" },
        ],
      }),
      "api repos/example-org/sample/issues/12/sub_issues": JSON.stringify([{ number: 2, state: "open" }]),
      "api repos/example-org/sample/issues/2/dependencies/blocked_by": JSON.stringify([]),
    };
    if (!(key in out)) throw new Error(`unexpected call: ${key}`);
    return out[key];
  };
  const input = loadInput(target, run, 12);
  expect(calls).toEqual([
    "project item-list 17 --owner example-team --format json --limit 200",
    "api repos/example-org/sample/issues/12/sub_issues",
    "api repos/example-org/sample/issues/2/dependencies/blocked_by",
  ]);
  expect(input.epicChildren).toEqual([2]);
  expect(input.blockers).toEqual({ 2: [] });
});

test("parseEpic reads --epic and rejects anything else", () => {
  expect(parseEpic([])).toBeUndefined();
  expect(parseEpic(["--epic", "12"])).toBe(12);
  expect(() => parseEpic(["--epic"])).toThrow();
  expect(() => parseEpic(["--epic", "x"])).toThrow();
  expect(() => parseEpic(["--epic", "0"])).toThrow();
  expect(() => parseEpic(["--unknown"])).toThrow();
});
