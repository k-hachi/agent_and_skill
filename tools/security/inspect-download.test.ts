import { describe, expect, test } from "bun:test";
import { analyze, inspect, run, type Deps } from "./inspect-download.ts";

function deps(over: Partial<Deps> = {}): Deps & { written: unknown[] } {
  const written: unknown[] = [];
  return {
    top: "C:\\repo",
    read: () => Buffer.from("console.log('hi')"),
    scan: () => "clean",
    write: (v) => void written.push(v),
    now: () => "2026-11-28T00:00:00Z",
    written,
    ...over,
  };
}

describe("analyze", () => {
  test("a plain script has no findings", () => {
    expect(analyze("console.log('hello')")).toEqual([]);
  });

  test.each([
    ["powershell -EncodedCommand AAAA", "encoded"],
    ["[Convert]::FromBase64String($x)", "base64"],
    ["iex $payload", "dynamic code execution"],
    ["(New-Object Net.WebClient).DownloadString('http://x')", "download"],
    ["Set-MpPreference -DisableRealtimeMonitoring $true", "Defender"],
    ["schtasks /create /tn x", "scheduled task"],
    ["powershell -w hidden -c x", "hidden window"],
    ["reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v a", "persistence"],
    ["[DllImport(\"kernel32\")] VirtualAlloc", "native"],
  ])("flags %s", (text, expected) => {
    expect(analyze(text).join(" ")).toContain(expected);
  });
});

describe("inspect", () => {
  test("clean when Defender and the patterns agree", () => {
    const d = deps();
    const v = inspect("temp/downloads/a.ts", d);
    expect(v.clean).toBe(true);
    expect(v.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.written).toHaveLength(1);
  });

  test("not clean when Defender finds a threat", () => {
    const v = inspect("a.exe", deps({ scan: () => "threat" }));
    expect(v.clean).toBe(false);
    expect(v.defender).toBe("threat");
  });

  test.each(["unavailable", "error"] as const)("not clean when Defender is %s", (state) => {
    expect(inspect("a.exe", deps({ scan: () => state })).clean).toBe(false);
  });

  test("not clean when the content looks suspicious", () => {
    const v = inspect("a.ps1", deps({ read: () => Buffer.from("iex (iwr http://x)") }));
    expect(v.clean).toBe(false);
    expect(v.findings.length).toBeGreaterThan(0);
  });

  test("binary files are checked by Defender only", () => {
    const bin = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100, 0)]);
    expect(inspect("a.exe", deps({ read: () => bin })).clean).toBe(true);
  });

  test("UTF-16 scripts (PowerShell 5.1 Out-File default) are pattern-checked too", () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("iex (iwr http://x)", "utf16le")]);
    const v = inspect("a.ps1", deps({ read: () => utf16 }));
    expect(v.clean).toBe(false);
  });
});

describe("run", () => {
  test("rejects a file outside temp/downloads", () => {
    const r = run(["C:\\repo\\src\\a.ts"], deps());
    expect(r.ok).toBe(false);
    expect(r.error).toContain("temp/downloads");
  });

  test("rejects the verdict store itself", () => {
    expect(run(["C:\\repo\\temp\\downloads\\.verdicts\\a.json"], deps()).ok).toBe(false);
    expect(run(["C:\\repo\\temp\\downloads\\x\\..\\.verdicts\\a.json"], deps()).ok).toBe(false);
  });

  test("requires a file argument", () => {
    expect(run([], deps()).ok).toBe(false);
  });

  test("reports an unreadable file", () => {
    const r = run(["C:\\repo\\temp\\downloads\\a.ts"], deps({ read: () => undefined }));
    expect(r.ok).toBe(false);
  });

  test("reports the verdict for a downloaded file", () => {
    const r = run(["C:\\repo\\temp\\downloads\\a.ts"], deps());
    expect(r.ok).toBe(true);
    expect(r.verdict?.clean).toBe(true);
  });
});
