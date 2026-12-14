import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignedFrom, keyOf, readAssignments, sessionKind, worktreeOf } from "./worktree-access.ts";

const main = "C:\\repo";

describe("worktreeOf", () => {
  test("a path inside a worktree resolves to that worktree", () => {
    expect(worktreeOf("C:\\repo.wt\\5\\src\\a.ts", main)).toBe("c:\\repo.wt\\5");
    expect(worktreeOf("C:\\repo.wt\\5", main)).toBe("c:\\repo.wt\\5");
    expect(worktreeOf("C:\\REPO.wt\\5\\a", main)).toBe("c:\\repo.wt\\5");
  });

  test("the worktree directory itself, the main checkout and look-alikes are not worktrees", () => {
    expect(worktreeOf("C:\\repo.wt", main)).toBeUndefined();
    expect(worktreeOf("C:\\repo\\src\\a.ts", main)).toBeUndefined();
    expect(worktreeOf("C:\\repo.wt5\\a.ts", main)).toBeUndefined();
    expect(worktreeOf("C:\\other.wt\\5\\a.ts", main)).toBeUndefined();
  });

  test("dot segments are resolved before the check", () => {
    expect(worktreeOf("C:\\repo.wt\\5\\..\\6\\x", main)).toBe("c:\\repo.wt\\6");
    expect(worktreeOf("C:\\repo.wt\\5\\..\\..\\x", main)).toBeUndefined();
  });
});

describe("assignedFrom", () => {
  test("collects the worktree of each valid request under the main worktree root", () => {
    const requests = [
      JSON.stringify({ ticket: 1, worktree: "C:\\repo.wt\\5" }),
      JSON.stringify({ ticket: 2, worktree: "C:\\repo.wt\\6\\sub" }),
      JSON.stringify({ ticket: 3, worktree: "C:\\Users\\x" }),
      JSON.stringify({ ticket: 4 }),
      "not json",
      "null",
    ];
    expect(assignedFrom(requests, main)).toEqual(["c:\\repo.wt\\5"]);
  });
});

describe("sessionKind", () => {
  const exists = (ids: string[]) => (id: string) => ids.includes(id);

  test("no usable session id is unknown", () => {
    expect(sessionKind(undefined, exists([]))).toBe("unknown");
    expect(sessionKind("", exists([]))).toBe("unknown");
    expect(sessionKind("..\\x", exists(["..\\x"]))).toBe("unknown");
  });

  test("a session with a state directory is the main session, one without is a subagent", () => {
    expect(sessionKind("s-main", exists(["s-main"]))).toBe("main");
    expect(sessionKind("s-sub", exists(["s-main"]))).toBe("subagent");
  });
});

describe("readAssignments", () => {
  test("reads the worktrees from temp/handoff request files", () => {
    const root = mkdtempSync(join(tmpdir(), "wt-access-"));
    try {
      // Paths come from the platform module so the test runs on Windows and Linux (CI).
      const repo = join(root, "repo");
      const handoff = join(repo, "temp", "handoff");
      const wt5 = join(`${repo}.wt`, "5");
      mkdirSync(handoff, { recursive: true });
      writeFileSync(join(handoff, "5.request.json"), JSON.stringify({ worktree: wt5 }));
      writeFileSync(join(handoff, "6.request.json"), "{broken");
      writeFileSync(join(handoff, "7.result.json"), JSON.stringify({ worktree: join(`${repo}.wt`, "7") }));
      expect(readAssignments(repo)).toEqual([keyOf(wt5)]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a missing handoff folder assigns nothing", () => {
    expect(readAssignments(join(tmpdir(), "no-such-repo-for-120"))).toEqual([]);
  });
});
