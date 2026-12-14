import { describe, expect, test } from "bun:test";
import { parseInvocations } from "./commands.ts";

const names = (command: string) => parseInvocations(command).map((i) => `${i.kind}:${i.name}`);

describe("parseInvocations", () => {
  test("counts scripts that a runner actually executes, by repo-relative path", () => {
    expect(names("bun tools/gh-project/ticket.ts done 62 --basis x")).toEqual(["repo-tool:tools/gh-project/ticket.ts"]);
    expect(names("python tools\\formal\\check_smt.py spec/formal")).toEqual(["repo-tool:tools/formal/check_smt.py"]);
    expect(names("bun C:\\user\\my-game.wt\\62\\tools\\token-usage\\report.ts session")).toEqual(["repo-tool:tools/token-usage/report.ts"]);
    expect(names("bun run --silent tools/ci/ci.ts")).toEqual(["repo-tool:tools/ci/ci.ts"]);
    expect(names("./tools/git/start-ticket.ts 5")).toEqual(["repo-tool:tools/git/start-ticket.ts"]);
  });

  test("finds every command of a chain, pipeline or block", () => {
    expect(names("Set-Location C:\\x; bun tools/a.ts && bun tools/b.ts")).toEqual(["repo-tool:tools/a.ts", "repo-tool:tools/b.ts"]);
    expect(names('"{}" | bun tools/token-usage/hook.ts stop')).toEqual(["repo-tool:tools/token-usage/hook.ts"]);
    expect(names("if ($?) { bun tools/a.ts }")).toEqual(["repo-tool:tools/a.ts"]);
    expect(names("$o = bun tools/a.ts | ConvertFrom-Json")).toEqual(["repo-tool:tools/a.ts"]);
    expect(names("& bun tools/a.ts\nbun tools/b.ts")).toEqual(["repo-tool:tools/a.ts", "repo-tool:tools/b.ts"]);
  });

  test("ignores commands that only mention a script or aidlc", () => {
    expect(names("git --no-pager diff 744aeec..HEAD -- tools/token-usage/hook.ts")).toEqual([]);
    expect(names("Get-Content tools/gh-project/ticket.ts")).toEqual([]);
    expect(names('rg -n "bun tools/gh-project/ticket.ts done 71" docs')).toEqual([]);
    expect(names("rg -n foo aidlc tools")).toEqual([]);
    expect(names('git commit -m "note: run aidlc secret-word later"')).toEqual([]);
    expect(names("bun test tools")).toEqual([]);
  });

  test("names aidlc calls only with known subcommands", () => {
    expect(names("aidlc engine orchestrate next --stage user-stories")).toEqual(["aidlc-cli:aidlc engine orchestrate"]);
    expect(names("aidlc engine secret-word")).toEqual(["aidlc-cli:aidlc engine <other>"]);
    expect(names("aidlc secret-word")).toEqual(["aidlc-cli:aidlc <other>"]);
    expect(names("aidlc --doctor")).toEqual(["aidlc-cli:aidlc <other>"]);
    expect(parseInvocations("aidlc engine orchestrate report --stage x")[0]!.args).toEqual(["engine", "orchestrate", "report", "--stage", "x"]);
  });

  test("keeps quoted arguments whole and exposes them as args", () => {
    const [inv] = parseInvocations('bun tools/gh-project/ticket.ts done 62 --basis "a; b | c 7"');
    expect(inv!.args).toEqual(["done", "62", "--basis", "a; b | c 7"]);
    const [ps] = parseInvocations('"{`"session_id`":`"x`"}" | bun tools/token-usage/hook.ts stop');
    expect(ps!.args).toEqual(["stop"]);
  });

  test("treats heredoc and here-string bodies as text, not commands", () => {
    expect(names("cat <<EOF > f.md\nbun tools/gh-project/ticket.ts done 9\nEOF\nbun tools/a.ts")).toEqual(["repo-tool:tools/a.ts"]);
    expect(names("cat <<'END'\nbun tools/x.ts\nEND")).toEqual([]);
    expect(names("@'\nbun tools/gh-project/ticket.ts done 9\n'@ | Set-Content f.txt; bun tools/a.ts")).toEqual(["repo-tool:tools/a.ts"]);
    expect(names('@"\nbun tools/x.ts\n"@ | python -')).toEqual([]);
  });

  test("does not treat a backslash before a closing quote as an escape (PowerShell paths)", () => {
    expect(names('Write-Output "C:\\dir\\" ; bun tools/git/start-ticket.ts 5')).toEqual(["repo-tool:tools/git/start-ticket.ts"]);
  });

  test("accepts a quoted program after the call operator", () => {
    expect(names('& "C:\\Program Files\\bun\\bun.exe" tools/git/start-ticket.ts 3')).toEqual(["repo-tool:tools/git/start-ticket.ts"]);
  });
});
