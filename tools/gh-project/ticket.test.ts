import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Runner } from "./gh.ts";
import {
  closeIssue,
  commentIssue,
  parseIssueNumber,
  parseStatus,
  runCli,
  setStatus,
} from "./ticket.ts";

const target = { repo: "example-org/sample", owner: "example-team", number: 17 };
const REPO = target.repo;

// Fake Runner: records every call and answers from fixtures keyed by "<group> <verb>".
function fakeRunner(responses: Record<string, string> = {}) {
  const calls: string[][] = [];
  const run: Runner = (args) => {
    calls.push(args);
    const key = `${args[0]} ${args[1]}`;
    const response = responses[key];
    if (response === undefined) throw new Error(`unexpected gh call: ${args.join(" ")}`);
    return response;
  };
  return { run, calls };
}

const ITEMS = JSON.stringify({
  items: [
    { id: "PVTI_other", status: "Todo", content: { type: "Issue", number: 5, repository: REPO } },
    { id: "PVTI_17", status: "Todo", content: { type: "Issue", number: 17, repository: REPO } },
  ],
  totalCount: 2,
});
const VIEW = JSON.stringify({ id: "PVT_project", number: 3, title: "Board" });
const FIELDS = JSON.stringify({
  fields: [
    { id: "PVTF_title", name: "Title", type: "ProjectV2Field" },
    {
      id: "PVTSSF_status",
      name: "Status",
      type: "ProjectV2SingleSelectField",
      options: [
        { id: "opt_todo", name: "Todo" },
        { id: "opt_prog", name: "In Progress" },
        { id: "opt_done", name: "Done" },
      ],
    },
  ],
  totalCount: 2,
});
const HAPPY = { "project item-list": ITEMS, "project view": VIEW, "project field-list": FIELDS, "project item-edit": "" };

const EDIT_DONE = [
  "project", "item-edit",
  "--id", "PVTI_17",
  "--project-id", "PVT_project",
  "--field-id", "PVTSSF_status",
  "--single-select-option-id", "opt_done",
];

describe("argument parsing", () => {
  test("parseIssueNumber accepts positive integers", () => {
    expect(parseIssueNumber("17")).toBe(17);
  });

  test.each(["0", "-1", "1.5", "abc", "", "017x", "99999999999999999999"])("parseIssueNumber rejects %p", (raw) => {
    expect(() => parseIssueNumber(raw)).toThrow(/invalid issue number/);
  });

  test("parseIssueNumber rejects undefined", () => {
    expect(() => parseIssueNumber(undefined)).toThrow(/invalid issue number/);
  });

  test("parseStatus accepts the three statuses exactly", () => {
    expect(parseStatus("Todo")).toBe("Todo");
    expect(parseStatus("In Progress")).toBe("In Progress");
    expect(parseStatus("Done")).toBe("Done");
  });

  test.each(["done", "In progress", "Backlog", "", undefined])("parseStatus rejects %p", (raw) => {
    expect(() => parseStatus(raw)).toThrow(/invalid status/);
  });
});

describe("setStatus", () => {
  test("looks up the item, project, and field/option ids, then edits the item", () => {
    const { run, calls } = fakeRunner(HAPPY);
    setStatus(target, run, 17, "Done");
    expect(calls).toEqual([
      ["project", "item-list", "17", "--owner", "example-team", "--format", "json", "--limit", "200"],
      ["project", "view", "17", "--owner", "example-team", "--format", "json"],
      ["project", "field-list", "17", "--owner", "example-team", "--format", "json"],
      EDIT_DONE,
    ]);
  });

  test("uses the option id for the requested status", () => {
    const { run, calls } = fakeRunner(HAPPY);
    setStatus(target, run, 17, "In Progress");
    expect(calls.at(-1)).toContain("opt_prog");
  });

  test("ignores items from other repositories with the same number", () => {
    const items = JSON.stringify({
      items: [{ id: "PVTI_foreign", content: { type: "Issue", number: 17, repository: "other/repo" } }],
      totalCount: 1,
    });
    const { run, calls } = fakeRunner({ ...HAPPY, "project item-list": items });
    expect(() => setStatus(target, run, 17, "Done")).toThrow(/is not on Project #17/);
    expect(calls.some((c) => c[1] === "item-edit")).toBe(false);
  });

  test("fails clearly when the issue is not on the project and does not edit", () => {
    const { run, calls } = fakeRunner(HAPPY);
    expect(() => setStatus(target, run, 99, "Done")).toThrow(/issue #99 is not on Project #17/);
    expect(calls.some((c) => c[1] === "item-edit")).toBe(false);
  });

  test("fails when the item list is truncated", () => {
    const items = JSON.stringify({ items: [{ id: "PVTI_5", content: { type: "Issue", number: 5, repository: REPO } }], totalCount: 250 });
    const { run } = fakeRunner({ ...HAPPY, "project item-list": items });
    expect(() => setStatus(target, run, 17, "Done")).toThrow(/truncated/);
  });

  test("fails when the Status option is missing", () => {
    const fields = JSON.stringify({ fields: [{ id: "PVTSSF_status", name: "Status", options: [{ id: "opt_todo", name: "Todo" }] }] });
    const { run, calls } = fakeRunner({ ...HAPPY, "project field-list": fields });
    expect(() => setStatus(target, run, 17, "Done")).toThrow(/Status option "Done" not found/);
    expect(calls.some((c) => c[1] === "item-edit")).toBe(false);
  });

  test("fails when the Status field is missing", () => {
    const fields = JSON.stringify({ fields: [{ id: "PVTF_title", name: "Title" }] });
    const { run } = fakeRunner({ ...HAPPY, "project field-list": fields });
    expect(() => setStatus(target, run, 17, "Done")).toThrow(/no "Status" field/);
  });

  test("fails with a clear message on non-JSON gh output", () => {
    const { run } = fakeRunner({ ...HAPPY, "project item-list": "not json" });
    expect(() => setStatus(target, run, 17, "Done")).toThrow(/could not parse gh project item-list output/);
  });
});

describe("commentIssue", () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-test-"));
  const body = join(dir, "body.md");
  const empty = join(dir, "empty.md");
  beforeAll(() => {
    writeFileSync(body, "Hello from the ticket runner.\n");
    writeFileSync(empty, "   \n");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("posts the file as a comment via --body-file", () => {
    const { run, calls } = fakeRunner({ "issue comment": "" });
    commentIssue(target, run, 17, body);
    expect(calls).toEqual([["issue", "comment", "17", "--repo", REPO, "--body-file", resolve(body)]]);
  });

  test("rejects a missing file without calling gh", () => {
    const { run, calls } = fakeRunner({ "issue comment": "" });
    expect(() => commentIssue(target, run, 17, join(dir, "nope.md"))).toThrow(/comment file not found/);
    expect(calls).toEqual([]);
  });

  test("rejects an empty file without calling gh", () => {
    const { run, calls } = fakeRunner({ "issue comment": "" });
    expect(() => commentIssue(target, run, 17, empty)).toThrow(/comment file is empty/);
    expect(calls).toEqual([]);
  });
});

describe("closeIssue", () => {
  test("sets Status Done first, then closes the issue", () => {
    const { run, calls } = fakeRunner({ ...HAPPY, "issue close": "" });
    closeIssue(target, run, 17);
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual([
      "project item-list",
      "project view",
      "project field-list",
      "project item-edit",
      "issue close",
    ]);
    expect(calls.at(-1)).toEqual(["issue", "close", "17", "--repo", REPO]);
    expect(calls[3]).toEqual(EDIT_DONE);
  });

  test("does not close when the status update fails", () => {
    const { run, calls } = fakeRunner({ ...HAPPY, "project item-list": JSON.stringify({ items: [], totalCount: 0 }), "issue close": "" });
    expect(() => closeIssue(target, run, 17)).toThrow(/is not on Project #17/);
    expect(calls.some((c) => c[1] === "close")).toBe(false);
  });
});

describe("runCli", () => {
  test("status dispatches to setStatus", () => {
    const { run, calls } = fakeRunner(HAPPY);
    expect(runCli(target, ["status", "17", "Done"], run)).toBe("#17 status -> Done");
    expect(calls.at(-1)).toEqual(EDIT_DONE);
  });

  test("comment dispatches to commentIssue", () => {
    const dir = mkdtempSync(join(tmpdir(), "ticket-cli-"));
    const file = join(dir, "c.md");
    writeFileSync(file, "text");
    try {
      const { run, calls } = fakeRunner({ "issue comment": "" });
      expect(runCli(target, ["comment", "17", file], run)).toBe("#17 commented");
      expect(calls).toEqual([["issue", "comment", "17", "--repo", REPO, "--body-file", resolve(file)]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("close dispatches to closeIssue", () => {
    const { run, calls } = fakeRunner({ ...HAPPY, "issue close": "" });
    expect(runCli(target, ["close", "17"], run)).toBe("#17 closed (Status Done)");
    expect(calls.at(-1)).toEqual(["issue", "close", "17", "--repo", REPO]);
  });

  test("status with bad arguments throws before calling gh", () => {
    const { run, calls } = fakeRunner(HAPPY);
    expect(() => runCli(target, ["status", "17", "Backlog"], run)).toThrow(/invalid status/);
    expect(() => runCli(target, ["status", "x", "Done"], run)).toThrow(/invalid issue number/);
    expect(() => runCli(target, ["status", "17"], run)).toThrow(/status expects 2 arguments/);
    expect(calls).toEqual([]);
  });

  test("close rejects extra arguments", () => {
    const { run, calls } = fakeRunner(HAPPY);
    expect(() => runCli(target, ["close", "17", "Done"], run)).toThrow(/close expects 1 argument/);
    expect(calls).toEqual([]);
  });

  test("unknown or missing command prints usage", () => {
    const { run } = fakeRunner(HAPPY);
    expect(() => runCli(target, [], run)).toThrow(/unknown or missing command[\s\S]*usage:/);
    expect(() => runCli(target, ["merge", "17"], run)).toThrow(/unknown or missing command: "merge"/);
  });
});
