import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEMPLATE, htmlPathFor, PLACEHOLDER, renderHtml, run, writeHtml } from "./html.ts";

const TEMPLATE = `<html><script type="application/json" id="report-data">${PLACEHOLDER}</script></html>`;

const embedded = (html: string): unknown => {
  const m = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("no data block");
  return JSON.parse(m[1]!);
};

const report = { kind: "session", id: "abc", summary: { totals: { input: 1, output: 2 } }, savedAt: "2026-11-07T00:00:00.000Z" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "token-html-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("renderHtml", () => {
  test("embeds the report so the page reads back the same data", () => {
    expect(embedded(renderHtml(TEMPLATE, report))).toEqual(report);
  });

  test("escapes characters that could close the script block or break the page", () => {
    const hostile = { kind: "session", id: "</script><script>alert(1)</script>", note: "a&b>c\u2028d\u2029e" };
    const html = renderHtml(TEMPLATE, hostile);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).not.toContain("\u2028");
    expect(embedded(html)).toEqual(hostile);
  });

  test("rejects a template without exactly one placeholder", () => {
    expect(() => renderHtml("<html></html>", report)).toThrow(/placeholder/);
    expect(() => renderHtml(`${PLACEHOLDER}${PLACEHOLDER}`, report)).toThrow(/placeholder/);
  });

  test("the shipped template has one placeholder and loads no external resources", () => {
    const template = readFileSync(DEFAULT_TEMPLATE, "utf8");
    expect(template.split(PLACEHOLDER)).toHaveLength(2);
    expect(template).not.toMatch(/<(script|link|img)[^>]+(src|href)=["']?https?:/i);
    expect(embedded(renderHtml(template, report))).toEqual(report);
  });
});

describe("writeHtml and CLI", () => {
  const saveJson = (kind: string, id: string) => {
    const d = join(dir, ".token-usage", kind);
    mkdirSync(d, { recursive: true });
    const p = join(d, `${id}.json`);
    writeFileSync(p, JSON.stringify({ ...report, id }));
    return p;
  };

  test("writeHtml writes the html next to the json report", () => {
    const json = saveJson("tickets", "62");
    const out = writeHtml(json, TEMPLATE);
    expect(out).toBe(htmlPathFor(json));
    expect(out.endsWith(join("tickets", "62.html"))).toBe(true);
    expect(embedded(readFileSync(out, "utf8"))).toMatchObject({ id: "62" });
  });

  test("run renders the given files", () => {
    const json = saveJson("sessions", "s1");
    const r = run([json], { root: dir });
    expect(r).toEqual({ ok: true, written: [htmlPathFor(json)] });
  });

  test("run --all renders every saved session, ticket and stage report", () => {
    const files = [saveJson("sessions", "s1"), saveJson("tickets", "7"), saveJson("stages", "code-generation")];
    writeFileSync(join(dir, ".token-usage", "sessions.json"), "{}");
    const r = run(["--all"], { root: dir });
    expect(r.ok).toBe(true);
    expect((r.written as string[]).sort()).toEqual(files.map(htmlPathFor).sort());
    for (const f of files) expect(existsSync(htmlPathFor(f))).toBe(true);
  });

  test("run reports unreadable input with the file path and keeps rendering the rest", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{");
    const good = saveJson("sessions", "ok");
    const r = run([bad, good, join(dir, "missing.json")], { root: dir });
    expect(r.ok).toBe(false);
    expect(r.written).toEqual([htmlPathFor(good)]);
    expect(r.errors!.map((e) => e.file)).toEqual([bad, join(dir, "missing.json")]);
    expect(r.errors![0]!.error).toContain(bad);
    expect(run([], { root: dir })).toMatchObject({ ok: false });
  });

  test("--all with file arguments is rejected", () => {
    expect(run(["--all", saveJson("sessions", "x")], { root: dir })).toMatchObject({ ok: false });
  });

  test("a custom template can be chosen", () => {
    const json = saveJson("sessions", "s2");
    const tpl = join(dir, "tpl.html");
    writeFileSync(tpl, `<p>custom</p>${TEMPLATE}`);
    run([json, "--template", tpl], { root: dir });
    expect(readFileSync(htmlPathFor(json), "utf8")).toContain("<p>custom</p>");
  });
});
