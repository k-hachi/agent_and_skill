// Summarize selected Agent Host model-call spans without reading message or event contents.
// bun tools/token-usage/otel.ts --database <agent-host-traces.db> --session <uuid> [--session <uuid> ...]
import { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { isSensitivePath, SECRET_RULES } from "../security/secret-rules.ts";

type MetricName = "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning";
type ModelBasis = "response" | "request" | "unavailable";

type MetricSummary =
  | { status: "complete"; total: number; reported: number; missing: 0 }
  | { status: "partial"; reportedSubtotal: number; reported: number; missing: number }
  | { status: "unavailable"; reported: 0; missing: number };

type UsageSummary = Record<MetricName, MetricSummary>;

interface ModelSummary {
  model: string | null;
  basis: ModelBasis;
  records: number;
  usage: UsageSummary;
}

interface MeasurementBase {
  source: "vscode-agent-host-otel-sqlite";
  scope: { kind: "selected-session-ids"; requestedIds: number; workspace: "unverified" };
  coverage: {
    records: number;
    matchedIds: number;
    unmatchedIds: number;
    from: string | null;
    to: string | null;
    ambiguousTraces: number;
    conflictingSessionSpans: number;
  };
  usage: UsageSummary;
  models: ModelSummary[];
  stage: { status: "unavailable"; reason: string };
  cost: { status: "unavailable"; reason: string };
}

export type AgentHostUsage =
  | (MeasurementBase & { status: "available" | "partial" })
  | (MeasurementBase & { status: "unavailable"; reason: string });

interface RawSpan {
  start_time_ms: unknown;
  end_time_ms: unknown;
  conversation_id: unknown;
  chat_session_id: unknown;
  anchor_session_id: unknown;
  request_model: unknown;
  response_model: unknown;
  input_tokens: unknown;
  output_tokens: unknown;
  cached_tokens: unknown;
  reasoning_tokens: unknown;
  cache_creation_tokens: unknown;
  cache_write_tokens: unknown;
  reasoning_output_tokens: unknown;
}

interface MeasuredSpan {
  start: number;
  end: number;
  matchedIds: string[];
  model: string | null;
  basis: ModelBasis;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
}

class MeasurementError extends Error {}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_SESSIONS = 100;
const MAX_DATE_MS = 8_640_000_000_000_000;

function normalizeSessionIds(sessionIds: readonly string[]): string[] {
  if (sessionIds.length === 0 || sessionIds.length > MAX_SESSIONS) {
    throw new MeasurementError(`Provide between 1 and ${MAX_SESSIONS} session IDs`);
  }
  const normalized = sessionIds.map((id) => {
    if (!SESSION_ID.test(id)) throw new MeasurementError("Invalid session ID");
    return id.toLowerCase();
  });
  if (new Set(normalized).size !== normalized.length) throw new MeasurementError("Duplicate session ID");
  return normalized;
}

function integer(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new MeasurementError(`Invalid ${field}`);
  }
  return value;
}

function numericAttribute(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d{1,16}$/.test(value)) {
    throw new MeasurementError(`Invalid ${field}`);
  }
  return integer(Number(value), field);
}

function consistentMetric(first: number | null, second: number | null, field: string): number | null {
  if (first !== null && second !== null && first !== second) {
    throw new MeasurementError(`Conflicting ${field} values`);
  }
  return first ?? second;
}

function timestamp(value: unknown, field: string): number {
  const number = integer(value, field);
  if (number === null || number > MAX_DATE_MS) throw new MeasurementError(`Invalid ${field}`);
  return number;
}

function modelId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !MODEL_ID.test(value) || SECRET_RULES.some((rule) => rule.pattern.test(value))) {
    throw new MeasurementError("Invalid model identifier");
  }
  return value;
}

function measureSpan(row: RawSpan, selectedIds: ReadonlySet<string>): MeasuredSpan {
  const start = timestamp(row.start_time_ms, "start time");
  const end = timestamp(row.end_time_ms, "end time");
  if (end < start) throw new MeasurementError("Invalid span time range");
  const matchedIds = new Set<string>();
  for (const value of [row.conversation_id, row.chat_session_id, row.anchor_session_id]) {
    if (value === null) continue;
    if (typeof value !== "string" || !SESSION_ID.test(value) || !selectedIds.has(value.toLowerCase())) {
      throw new MeasurementError("Invalid span session identifier");
    }
    matchedIds.add(value.toLowerCase());
  }
  if (matchedIds.size === 0) throw new MeasurementError("Missing span session identifier");
  const response = modelId(row.response_model);
  const request = response === null ? modelId(row.request_model) : null;
  return {
    start,
    end,
    matchedIds: [...matchedIds],
    model: response ?? request,
    basis: response !== null ? "response" : request !== null ? "request" : "unavailable",
    input: integer(row.input_tokens, "input"),
    output: integer(row.output_tokens, "output"),
    cacheRead: integer(row.cached_tokens, "cacheRead"),
    cacheWrite: consistentMetric(
      numericAttribute(row.cache_creation_tokens, "cacheWrite"),
      numericAttribute(row.cache_write_tokens, "cacheWrite"),
      "cacheWrite",
    ),
    reasoning: consistentMetric(
      integer(row.reasoning_tokens, "reasoning"),
      numericAttribute(row.reasoning_output_tokens, "reasoning"),
      "reasoning",
    ),
  };
}

function summarizeMetric(spans: readonly MeasuredSpan[], field: MetricName): MetricSummary {
  let total = 0;
  let reported = 0;
  for (const span of spans) {
    const value = span[field];
    if (value === null) continue;
    if (!Number.isSafeInteger(total + value)) throw new MeasurementError(`${field} total exceeds safe integer range`);
    total += value;
    reported++;
  }
  const missing = spans.length - reported;
  if (reported === 0) return { status: "unavailable", reported: 0, missing };
  if (missing > 0) return { status: "partial", reportedSubtotal: total, reported, missing };
  return { status: "complete", total, reported, missing: 0 };
}

function summarizeUsage(spans: readonly MeasuredSpan[]): UsageSummary {
  return {
    input: summarizeMetric(spans, "input"),
    output: summarizeMetric(spans, "output"),
    cacheRead: summarizeMetric(spans, "cacheRead"),
    cacheWrite: summarizeMetric(spans, "cacheWrite"),
    reasoning: summarizeMetric(spans, "reasoning"),
  };
}

function summarizeModels(spans: readonly MeasuredSpan[]): ModelSummary[] {
  const groups = new Map<string, { model: string | null; basis: ModelBasis; spans: MeasuredSpan[] }>();
  for (const span of spans) {
    const key = JSON.stringify([span.basis, span.model]);
    let group = groups.get(key);
    if (!group) {
      group = { model: span.model, basis: span.basis, spans: [] };
      groups.set(key, group);
    }
    group.spans.push(span);
  }
  return [...groups.values()]
    .map((group) => ({
      model: group.model,
      basis: group.basis,
      records: group.spans.length,
      usage: summarizeUsage(group.spans),
    }))
    .sort((a, b) => (a.model ?? "").localeCompare(b.model ?? "") || a.basis.localeCompare(b.basis));
}

function countValue(value: unknown): number {
  const count = integer(value, "coverage count");
  if (count === null) throw new MeasurementError("Invalid coverage count");
  return count;
}

export function summarizeAgentHostUsage(database: Database, sessionIds: readonly string[]): AgentHostUsage {
  const ids = normalizeSessionIds(sessionIds);
  const selectedIds = new Set(ids);
  const selectedQuery = ids.map(() => "SELECT ?").join(" UNION ALL ");
  const scopedTraces = `
    WITH selected_sessions(id) AS (${selectedQuery}),
    matching_traces AS (
      SELECT DISTINCT trace_id FROM spans
      WHERE name = 'vscode.agent_host.session'
        AND LOWER(conversation_id) IN (SELECT id FROM selected_sessions)
    ),
    relevant_traces AS (
      SELECT trace_id FROM matching_traces
      UNION
      SELECT trace_id FROM spans
      WHERE operation_name = 'chat'
        AND (
          LOWER(conversation_id) IN (SELECT id FROM selected_sessions)
          OR LOWER(chat_session_id) IN (SELECT id FROM selected_sessions)
        )
    ),
    anchor_counts AS (
      SELECT a.trace_id, COUNT(*) AS anchors, MIN(LOWER(a.conversation_id)) AS conversation_id
      FROM spans AS a JOIN relevant_traces AS r ON r.trace_id = a.trace_id
      WHERE a.name = 'vscode.agent_host.session'
      GROUP BY a.trace_id
    )
  `;
  const anchorConflict = `(
    s.conversation_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM anchor_counts AS anchor
      WHERE anchor.trace_id = s.trace_id AND anchor.anchors = 1
        AND anchor.conversation_id IS NOT NULL
        AND anchor.conversation_id <> LOWER(s.conversation_id)
    )
  )`;
  const snapshot = database.transaction(() => {
    const schema = database.query<{ version: unknown }, []>("SELECT MAX(version) AS version FROM schema_version").get();
    if (!schema || schema.version !== 1) throw new MeasurementError("Unsupported OpenTelemetry database schema");

    const ambiguous = database.query<{ count: unknown }, string[]>(`
      ${scopedTraces}
      SELECT COUNT(*) AS count FROM anchor_counts WHERE anchors > 1
    `).get(...ids);
    const conflicting = database.query<{ count: unknown }, string[]>(`
      ${scopedTraces}
      SELECT COUNT(*) AS count FROM spans AS s
      WHERE s.operation_name = 'chat'
        AND (
          s.trace_id IN (SELECT trace_id FROM matching_traces)
          OR LOWER(s.conversation_id) IN (SELECT id FROM selected_sessions)
          OR LOWER(s.chat_session_id) IN (SELECT id FROM selected_sessions)
        )
        AND (
          (s.conversation_id IS NOT NULL AND LOWER(s.conversation_id) NOT IN (SELECT id FROM selected_sessions))
          OR (s.chat_session_id IS NOT NULL AND LOWER(s.chat_session_id) NOT IN (SELECT id FROM selected_sessions))
          OR ${anchorConflict}
        )
    `).get(...ids);
    const rows = database.query<RawSpan, string[]>(`
      ${scopedTraces}
      SELECT s.start_time_ms, s.end_time_ms, s.conversation_id, s.chat_session_id,
             CASE WHEN s.conversation_id IS NULL AND s.chat_session_id IS NULL THEN (
               SELECT anchor.conversation_id FROM spans AS anchor
               WHERE anchor.trace_id = s.trace_id AND anchor.name = 'vscode.agent_host.session'
               LIMIT 1
             ) ELSE NULL END AS anchor_session_id,
             CASE WHEN s.response_model IS NULL THEN s.request_model ELSE NULL END AS request_model,
             s.response_model,
             s.input_tokens, s.output_tokens, s.cached_tokens, s.reasoning_tokens,
             (SELECT value FROM span_attributes
               WHERE span_id = s.span_id AND key = 'gen_ai.usage.cache_creation.input_tokens') AS cache_creation_tokens,
             (SELECT value FROM span_attributes
               WHERE span_id = s.span_id AND key = 'gen_ai.usage.cache_write.input_tokens') AS cache_write_tokens,
             (SELECT value FROM span_attributes
               WHERE span_id = s.span_id AND key = 'gen_ai.usage.reasoning.output_tokens') AS reasoning_output_tokens
      FROM spans AS s
      WHERE s.operation_name = 'chat'
        AND NOT ${anchorConflict}
        AND (
          (
            (s.conversation_id IS NOT NULL OR s.chat_session_id IS NOT NULL)
            AND (s.conversation_id IS NULL OR LOWER(s.conversation_id) IN (SELECT id FROM selected_sessions))
            AND (s.chat_session_id IS NULL OR LOWER(s.chat_session_id) IN (SELECT id FROM selected_sessions))
          )
          OR (
            s.conversation_id IS NULL AND s.chat_session_id IS NULL
            AND s.trace_id IN (SELECT trace_id FROM matching_traces)
            AND s.trace_id IN (SELECT trace_id FROM anchor_counts WHERE anchors = 1)
          )
        )
      ORDER BY s.start_time_ms, s.span_id
    `).all(...ids);
    if (!ambiguous || !conflicting) throw new MeasurementError("Coverage query returned no result");
    return {
      spans: rows.map((row) => measureSpan(row, selectedIds)),
      ambiguousTraces: countValue(ambiguous.count),
      conflictingSessionSpans: countValue(conflicting.count),
    };
  })();

  const { spans, ambiguousTraces, conflictingSessionSpans } = snapshot;
  const matchedIds = new Set<string>();
  let firstStart: number | null = null;
  let lastEnd: number | null = null;
  for (const span of spans) {
    for (const id of span.matchedIds) matchedIds.add(id);
    if (firstStart === null || span.start < firstStart) firstStart = span.start;
    if (lastEnd === null || span.end > lastEnd) lastEnd = span.end;
  }
  const unmatchedIds = ids.length - matchedIds.size;
  const from = firstStart === null ? null : new Date(firstStart).toISOString();
  const to = lastEnd === null ? null : new Date(lastEnd).toISOString();
  const usage = summarizeUsage(spans);
  const result: MeasurementBase = {
    source: "vscode-agent-host-otel-sqlite",
    scope: { kind: "selected-session-ids", requestedIds: ids.length, workspace: "unverified" },
    coverage: {
      records: spans.length,
      matchedIds: matchedIds.size,
      unmatchedIds,
      from,
      to,
      ambiguousTraces,
      conflictingSessionSpans,
    },
    usage,
    models: summarizeModels(spans),
    stage: { status: "unavailable", reason: "The source does not establish an AI-DLC stage." },
    cost: { status: "unavailable", reason: "No verified model-specific price is configured." },
  };
  if (spans.length === 0) {
    return { ...result, status: "unavailable", reason: "No matching model-call spans were found." };
  }
  if (Object.values(usage).every((metric) => metric.status === "unavailable")) {
    return { ...result, status: "unavailable", reason: "Matching model-call spans did not report token usage." };
  }
  return {
    ...result,
    status: unmatchedIds > 0 || ambiguousTraces > 0 || conflictingSessionSpans > 0
      || usage.input.status !== "complete" || usage.output.status !== "complete" ? "partial" : "available",
  };
}

function openSource(path: string): Database {
  if (isSensitivePath(path)) throw new MeasurementError("Sensitive source path is not permitted");
  if (basename(path).toLowerCase() !== "agent-host-traces.db") {
    throw new MeasurementError("Expected an Agent Host telemetry database");
  }
  const actual = realpathSync(path);
  if (isSensitivePath(actual)) throw new MeasurementError("Sensitive source path is not permitted");
  if (basename(actual).toLowerCase() !== "agent-host-traces.db") {
    throw new MeasurementError("Expected an Agent Host telemetry database");
  }
  return new Database(actual, { readonly: true });
}

function errorMessage(error: unknown): string {
  if (error instanceof MeasurementError) return error.message;
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string"
      && /^[A-Z0-9_]{1,64}$/.test(error.code)) {
    return `Unable to read OpenTelemetry source (${error.code})`;
  }
  return "Unable to read OpenTelemetry source";
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        database: { type: "string" },
        session: { type: "string", multiple: true },
      },
    });
    if (!values.database) throw new MeasurementError("The OpenTelemetry database path is required");
    const sessions = normalizeSessionIds(values.session ?? []);
    const database = openSource(values.database);
    try {
      const result = summarizeAgentHostUsage(database, sessions);
      if (result.status === "unavailable") {
        console.log(JSON.stringify({ ok: false, ...result }));
        process.exitCode = 2;
      } else {
        console.log(JSON.stringify({ ok: true, ...result }));
      }
    } finally {
      database.close();
    }
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: errorMessage(error) }));
    process.exitCode = 1;
  }
}
