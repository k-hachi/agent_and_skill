import { describe, expect, test } from "bun:test";
import { CATEGORIES, classifyCommand, classifyTool } from "./time-categories.ts";

describe("classifyCommand", () => {
  test.each([
    ["dotnet test Game.slnx -c Release --no-build", "ut"],
    ["cd tools; bun test tools", "ut"],
    ["python -m unittest discover -s tools/formal", "ut"],
    ["bun tools/godot/smoke.ts", "test"],
    ["dotnet test --filter Category=acceptance", "test"],
    ["bun tools/atdd/coverage.ts", "test"],
    ["git status", null],
    ["echo dotnet-test", null],
  ] as const)("%s -> %s", (command, expected) => {
    expect(classifyCommand(command)).toBe(expected);
  });
});

describe("classifyTool", () => {
  test("edits are AI work, tests keep their class, anything else is other", () => {
    expect(classifyTool("edit", undefined)).toBe("ai");
    expect(classifyTool("create", undefined)).toBe("ai");
    expect(classifyTool("powershell", "bun test tools")).toBe("ut");
    expect(classifyTool("powershell", "git log")).toBe("other");
    expect(classifyTool("grep", undefined)).toBe("other");
  });

  test("the six categories are defined once, in display order", () => {
    expect(CATEGORIES.map((c) => c.id)).toEqual(["ai", "wait", "ut", "test", "hooks", "other"]);
  });
});
