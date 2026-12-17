import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { p95, summarize } from "./summarize.ts";

const fixturePath = join(import.meta.dir, "fixtures", "sample.log");
const script = join(import.meta.dir, "summarize.ts");
// Spawning bun per test is slow on Windows under a parallel test run.
const CLI_TIMEOUT_MS = 20_000;

async function fixture(): Promise<string> {
	return Bun.file(fixturePath).text();
}

function sectionLines(out: string, header: string): string[] {
	const start = out.indexOf(header);
	if (start < 0) return [];
	const rest = out.slice(start).split("\n").slice(1);
	const end = rest.findIndex((l) => l !== "" && !l.startsWith(" "));
	return (end < 0 ? rest : rest.slice(0, end)).filter((l) => l !== "");
}

describe("p95 (nearest rank)", () => {
	test("1..100 gives 95", () => {
		expect(p95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
	});

	test("single value is its own p95", () => {
		expect(p95([5])).toBe(5);
	});

	test("five values pick the largest", () => {
		expect(p95([1, 2, 3, 4, 5])).toBe(5);
	});
});

describe("summarize fixture", () => {
	test("counts per event and total line count", async () => {
		const out = summarize(await fixture());
		expect(out).toContain("lines: 14 (unparsed 0)");
		expect(out).toContain("  5  open_s3");
		expect(out).toContain("  2  page_load");
		expect(out).toContain("  1  cache_delete");
	});

	test("lists every result that is not ok, with line number and reason", async () => {
		const out = summarize(await fixture());
		expect(out).toContain("non-ok results: 2 (showing 2)");
		expect(out).toContain("  #7 open_s3 result=error reason=NoSuchKey");
		expect(out).toContain("  #9 open_local result=rejected reason=UnsupportedFormat");
	});

	test("p95 duration per event, events without duration are omitted", async () => {
		const out = summarize(await fixture());
		expect(out).toContain("  open_s3  p95=880 n=5");
		expect(out).toContain("  page_load  p95=180 n=2");
		expect(out).toContain("  open_local  p95=95 n=2");
		expect(out).not.toContain("prefetch  p95");
		expect(out).not.toContain("app_start  p95");
	});

	test("last 5 raw lines are shown", async () => {
		const out = summarize(await fixture());
		const tail = sectionLines(out, "last 5 lines:");
		expect(tail.length).toBe(5);
		expect(tail[0]).toContain('"op_id":"5"');
		expect(tail[4]).toContain('"op":"cache_delete"');
	});

	test("output stays within about 40 lines", async () => {
		const out = summarize(await fixture());
		expect(out.trimEnd().split("\n").length).toBeLessThanOrEqual(40);
	});
});

describe("summarize edge cases", () => {
	test("non-ok listing is capped at 10 and the total is reported", () => {
		const lines = Array.from(
			{ length: 25 },
			(_, i) => JSON.stringify({ op: "range_read", result: "error", reason: "Body", n: i }),
		);
		const out = summarize(lines.join("\n"));
		expect(out).toContain("non-ok results: 25 (showing 10)");
		expect(sectionLines(out, "non-ok results:").length).toBe(10);
	});

	test("non-JSON lines are counted as unparsed and do not fail", () => {
		const out = summarize('not json\n{"op":"x","result":"ok"}\n');
		expect(out).toContain("lines: 2 (unparsed 1)");
		expect(out).toContain("  1  x");
	});

	test("a line without op is counted under its message", () => {
		const out = summarize('{"level":"WARN","message":"disk cache: eviction failed"}\n');
		expect(out).toContain("  1  disk cache: eviction failed");
	});

	test("empty input yields empty sections", () => {
		const out = summarize("");
		expect(out).toContain("lines: 0 (unparsed 0)");
		expect(out).toContain("non-ok results: 0");
	});

	test("a large log still fits in about 40 lines", () => {
		const lines = Array.from({ length: 2000 }, (_, i) =>
			JSON.stringify({ op: i % 2 ? "page_load" : "range_read", result: i % 3 ? "ok" : "error", duration_ms: i, n: i }),
		);
		const out = summarize(lines.join("\n"));
		expect(out.trimEnd().split("\n").length).toBeLessThanOrEqual(40);
	});
});

describe("summarize CLI", () => {
	test("prints the summary for a log file", async () => {
		const proc = Bun.spawn([process.execPath, script, fixturePath], { stdout: "pipe", stderr: "pipe" });
		const stdout = await new Response(proc.stdout).text();
		expect(await proc.exited).toBe(0);
		expect(stdout).toContain("lines: 14 (unparsed 0)");
	}, CLI_TIMEOUT_MS);

	test("without a file argument it exits with usage code 2", async () => {
		const proc = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
		expect(await proc.exited).toBe(2);
	}, CLI_TIMEOUT_MS);

	test("a missing file exits with code 1", async () => {
		const proc = Bun.spawn([process.execPath, script, join(import.meta.dir, "missing.log")], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await proc.exited).toBe(1);
	}, CLI_TIMEOUT_MS);
});
