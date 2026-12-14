import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { extractEvents, summarize } from "./events.ts";
import { DEFAULT_TEMPLATE, renderHtml } from "./html.ts";

// A minimal DOM stand-in: enough for the template's renderer, which only creates elements and appends text.
class FakeNode {
  children: (FakeNode | string)[] = [];
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  className = "";
  constructor(
    readonly tag: string,
    private readonly raw = "",
  ) {}
  append(...xs: (FakeNode | string)[]) {
    this.children.push(...xs);
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  get textContent(): string {
    return this.raw + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((c) => (typeof c === "string" ? [] : c.all()))];
  }
}

function renderPage(report: unknown): { app: FakeNode; toc: FakeNode; title: string } {
  const html = renderHtml(readFileSync(DEFAULT_TEMPLATE, "utf8"), report);
  const data = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(html)![1]!;
  const code = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  const app = new FakeNode("main");
  const toc = new FakeNode("nav");
  const doc = {
    title: "",
    createElement: (tag: string) => new FakeNode(tag),
    getElementById: (id: string) => (id === "app" ? app : id === "toc" ? toc : id === "report-data" ? new FakeNode("script", data) : null),
  };
  new Function("document", "Node", code)(doc, FakeNode);
  return { app, toc, title: doc.title };
}

const t = (s: number) => new Date(Date.UTC(2026, 10, 7) + s * 1000).toISOString();
const usage = (at: number, u: Record<string, unknown>) =>
  JSON.stringify({ type: "session.usage_record", timestamp: t(at), data: { usage: { model: "m1", requestBodyBytes: 4000, ...u } } });
const summary = summarize(
  extractEvents([
    JSON.stringify({ type: "session.start", timestamp: t(0), data: { sessionId: "s1", context: { cwd: "/r" } } }),
    usage(1, { inputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 100, outputTokens: 200, reasoningTokens: 150, copilotUsage: { totalNanoAiu: 2_500_000_000 } }),
    JSON.stringify({ type: "hook.start", timestamp: t(2), data: { hookInvocationId: "h", hookType: "preToolUse", input: {} } }),
    JSON.stringify({ type: "hook.end", timestamp: t(3), data: { hookInvocationId: "h", success: true, output: "x" } }),
  ]),
);
const iso = (s: number) => t(s);

describe("report template renderer", () => {
  test("renders a session report with totals and harness sections", () => {
    const { app, title } = renderPage({ kind: "session", id: "s1", summary, savedAt: iso(10) });
    expect(title).toContain("セッション s1");
    const text = app.textContent;
    expect(text).toContain("AI クレジット2.5");
    expect(text).toContain("ハーネス別");
    expect(text).toContain("preToolUse");
  });

  test("token composition counts reasoning inside output and stacks to 100%", () => {
    const { app } = renderPage({ kind: "session", id: "s1", summary });
    const stack = app.all().find((n) => n.className === "stack")!;
    const segs = stack.children as FakeNode[];
    expect(segs.map((s) => s.attrs.title)).not.toContain("推論");
    const widths = segs.map((s) => Number.parseFloat(s.style.width!));
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 5);
    // input 1000 (300 uncached + 600 read + 100 written) + output 200 = 1200.
    expect(widths[0]).toBeCloseTo((300 / 1200) * 100, 5);
    expect(widths.at(-1)).toBeCloseTo((200 / 1200) * 100, 5);
  });

  test("by-model and by-agent tables show a cache-write column that sums to the total card", () => {
    const { app } = renderPage({ kind: "session", id: "s1", summary });
    const tables = app.all().filter((n) => n.tag === "table");
    const sums = tables
      .map((tb) => {
        const rows = tb.all().filter((n) => n.tag === "tr");
        const col = rows[0]!.children.findIndex((h) => typeof h !== "string" && h.textContent === "キャッシュ書き込み");
        if (col < 0) return null;
        return rows.slice(1).reduce((a, r) => a + Number((r.children[col] as FakeNode).textContent.replace(/,/g, "")), 0);
      })
      .filter((x) => x !== null);
    expect(sums).toEqual([summary.totals.cacheWrite, summary.totals.cacheWrite]);
  });

  test("renders a ticket with children, overlaps and outside, and formats durations without 60-second carry errors", () => {
    const part = (id: string, from: number, to: number) => ({ id, own: true, from: iso(from), to: iso(to), overlaps: [], summary });
    const { app } = renderPage({
      kind: "ticket",
      id: "61",
      strict: false,
      interval: { id: "61", from: iso(0), to: null, status: "open", overlaps: [], derived: true },
      sessions: [{ id: "s1", boundary: true, totals: summary.totals }],
      summary: { ...summary, window: { from: iso(0), to: iso(300) } },
      breakdown: [part("62", 0, 119.6), { ...part("(rest)", 119.6, 300), own: false }],
      outside: ["70"],
      savedAt: iso(300),
    });
    const text = app.textContent;
    expect(text).toContain("子チケット別の内訳");
    expect(text).toContain("#62");
    expect(text).toContain("（残り）");
    expect(text).toContain("#70");
    expect(text).toContain("2 分 0 秒");
    expect(text).not.toMatch(/\b60 秒/);
  });

  test("renders a stage report with an open occurrence and a list of windows", () => {
    const { app } = renderPage({
      kind: "stage",
      id: "user-stories",
      summary: { ...summary, window: [{ from: iso(0), to: iso(5) }, { from: iso(10), to: iso(20) }] },
      occurrences: [
        { interval: { id: "user-stories", from: iso(0), to: iso(5), status: "closed" }, summary },
        { interval: { id: "user-stories", from: iso(10), to: null, status: "open" }, summary },
      ],
      savedAt: iso(20),
    });
    expect(app.textContent).toContain("2 回目");
    expect(app.textContent).toContain("未完了");
  });

  test("sidebar lists every section heading and links to its anchor (SSOT: derived from the headings)", () => {
    const { app, toc } = renderPage({ kind: "session", id: "s1", summary });
    const headings = app.all().filter((n) => n.tag === "h2");
    const links = toc.all().filter((n) => n.tag === "a");
    expect(links.map((a) => a.textContent)).toEqual(headings.map((h) => h.textContent));
    expect(links.map((a) => a.attrs.href)).toEqual(headings.map((h) => `#${h.attrs.id}`));
    expect(new Set(headings.map((h) => h.attrs.id)).size).toBe(headings.length);
    const names = links.map((a) => a.textContent);
    expect(names).toContain("トークン構成");
    expect(names).toContain("モデル別");
  });

  test("sidebar includes the time-breakdown section when time rows exist", () => {
    const time = [{ id: "ut", label: "テスト", ms: 60000 }, { id: "other", label: "その他", ms: 30000 }];
    const { app, toc } = renderPage({ kind: "session", id: "s1", summary: { ...summary, time } });
    const names = toc.all().filter((n) => n.tag === "a").map((a) => a.textContent);
    expect(names).toContain("時間内訳（延べ作業時間）");
    expect(app.all().filter((n) => n.tag === "h2").map((h) => h.textContent)).toContain("時間内訳（延べ作業時間）");
  });

  test("renders an empty or partial report without throwing", () => {
    expect(() => renderPage({ kind: "session", id: "x" })).not.toThrow();
    expect(renderPage({ kind: "session", id: "x" }).app.textContent).toContain("集計がありません");
  });
});
