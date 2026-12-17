#!/usr/bin/env bun
// Summarize a JSON-lines log for agents (ADR-0011 c.7). Agents run this instead of reading raw logs.
// Usage: bun tools/log/summarize.ts <logfile>

const MAX_FAILURES = 10;
const TAIL_LINES = 5;
const MAX_LINE_CHARS = 200;

type Entry = Record<string, unknown>;

/** Nearest-rank 95th percentile. Expects a non-empty array. */
export function p95(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.ceil(0.95 * sorted.length);
	return sorted[Math.max(rank, 1) - 1];
}

function parseEntry(line: string): Entry | null {
	try {
		const value: unknown = JSON.parse(line);
		return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Entry) : null;
	} catch {
		return null;
	}
}

/** Event name is `op`; plain-text messages (disk cache) fall back to `message`. */
function eventName(entry: Entry): string {
	if (typeof entry.op === "string") return entry.op;
	if (typeof entry.message === "string") return entry.message;
	return "(no op)";
}

function clip(line: string): string {
	return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 3)}...` : line;
}

export function summarize(text: string): string {
	const rawLines = text.split(/\r?\n/);
	const counts = new Map<string, number>();
	const durations = new Map<string, number[]>();
	const failures: string[] = [];
	const nonBlank: string[] = [];
	let total = 0;
	let unparsed = 0;
	let failureCount = 0;

	rawLines.forEach((line, index) => {
		if (line.trim() === "") return;
		total++;
		nonBlank.push(line);

		const entry = parseEntry(line);
		if (!entry) {
			unparsed++;
			return;
		}

		const name = eventName(entry);
		counts.set(name, (counts.get(name) ?? 0) + 1);

		if (typeof entry.duration_ms === "number" && Number.isFinite(entry.duration_ms)) {
			const list = durations.get(name) ?? [];
			list.push(entry.duration_ms);
			durations.set(name, list);
		}

		if (entry.result !== undefined && entry.result !== "ok") {
			failureCount++;
			if (failures.length < MAX_FAILURES) {
				const reason = entry.reason === undefined ? "-" : String(entry.reason);
				failures.push(`  #${index + 1} ${name} result=${String(entry.result)} reason=${reason}`);
			}
		}
	});

	const out: string[] = [];

	out.push(`lines: ${total} (unparsed ${unparsed})`);

	out.push("counts:");
	const countRows = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	if (countRows.length === 0) out.push("  (none)");
	for (const [name, count] of countRows) out.push(`  ${count}  ${name}`);

	out.push(`non-ok results: ${failureCount} (showing ${failures.length})`);
	out.push(...failures);

	out.push("p95 duration_ms:");
	const durationNames = [...durations.keys()].sort((a, b) => a.localeCompare(b));
	if (durationNames.length === 0) out.push("  (none)");
	for (const name of durationNames) {
		const values = durations.get(name) ?? [];
		out.push(`  ${name}  p95=${p95(values)} n=${values.length}`);
	}

	out.push("last 5 lines:");
	for (const line of nonBlank.slice(-TAIL_LINES)) out.push(`  ${clip(line)}`);

	return out.join("\n");
}

if (import.meta.main) {
	const file = process.argv[2];
	if (!file) {
		console.error("usage: bun tools/log/summarize.ts <logfile>");
		process.exit(2);
	}
	let text: string;
	try {
		text = await Bun.file(file).text();
	} catch (error) {
		console.error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
	process.stdout.write(`${summarize(text)}\n`);
}
