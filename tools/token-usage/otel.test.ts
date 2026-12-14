import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeAgentHostUsage } from "./otel.ts";

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const TRACE_A = "a".repeat(32);
const TRACE_B = "b".repeat(32);
const CONTENT_SENTINEL = "private-content-must-not-be-returned";
const root = mkdtempSync(join(tmpdir(), "token-otel-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function createDatabase(path = ":memory:"): Database {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
    INSERT INTO schema_version (version) VALUES (1);
    CREATE TABLE spans (
      span_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, parent_span_id TEXT,
      name TEXT NOT NULL, start_time_ms INTEGER NOT NULL, end_time_ms INTEGER NOT NULL,
      status_code INTEGER NOT NULL DEFAULT 0, status_message TEXT,
      operation_name TEXT, provider_name TEXT, agent_name TEXT, conversation_id TEXT,
      request_model TEXT, response_model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER, reasoning_tokens INTEGER,
      tool_name TEXT, tool_call_id TEXT, tool_type TEXT, chat_session_id TEXT,
      turn_index INTEGER, ttft_ms REAL
    );
    CREATE TABLE span_attributes (
      span_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT, PRIMARY KEY (span_id, key)
    );
    CREATE TABLE span_events (
      id INTEGER PRIMARY KEY, span_id TEXT NOT NULL, name TEXT NOT NULL,
      timestamp_ms INTEGER NOT NULL, attributes TEXT
    );
  `);
  return db;
}

interface FixtureSpan {
  spanId: string;
  traceId: string;
  name: string;
  operation?: string;
  session?: string;
  chatSession?: string;
  model?: string;
  responseModel?: string;
  start?: number;
  end?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  reasoning?: number;
}

function addSpan(db: Database, span: FixtureSpan): void {
  db.query(`
    INSERT INTO spans (
      span_id, trace_id, name, operation_name, conversation_id, chat_session_id,
      request_model, response_model, start_time_ms, end_time_ms, input_tokens, output_tokens,
      cached_tokens, reasoning_tokens, status_message
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    span.spanId, span.traceId, span.name, span.operation ?? null, span.session ?? null,
    span.chatSession ?? null, span.model ?? null, span.responseModel ?? null,
    span.start ?? 1000, span.end ?? 2000, span.input ?? null, span.output ?? null,
    span.cacheRead ?? null, span.reasoning ?? null, CONTENT_SENTINEL,
  );
}

function addAttribute(db: Database, spanId: string, key: string, value: string): void {
  db.query("INSERT INTO span_attributes (span_id, key, value) VALUES (?, ?, ?)").run(spanId, key, value);
}

function addRepresentativeSpans(db: Database): void {
  addSpan(db, { spanId: "anchor-a", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_A });
  addSpan(db, {
    spanId: "chat-a1", traceId: TRACE_A, name: "chat requested-model", operation: "chat",
    model: "requested-model", responseModel: "actual-model", start: 1000, end: 2000,
    input: 20, output: 8, cacheRead: 5, reasoning: 2,
  });
  addAttribute(db, "chat-a1", "gen_ai.usage.cache_creation.input_tokens", "3");
  addAttribute(db, "chat-a1", "gen_ai.input.messages", CONTENT_SENTINEL);
  db.query("INSERT INTO span_events (span_id, name, timestamp_ms, attributes) VALUES (?, ?, ?, ?)")
    .run("chat-a1", "event", 1000, CONTENT_SENTINEL);
  addSpan(db, {
    spanId: "chat-a2", traceId: TRACE_A, name: "chat actual-model", operation: "chat",
    session: SESSION_A, responseModel: "actual-model", start: 3000, end: 4000,
    input: 30, output: 12, reasoning: 0,
  });
  addSpan(db, {
    spanId: "agent-a", traceId: TRACE_A, name: "invoke_agent", operation: "invoke_agent",
    session: SESSION_A, input: 999, output: 999,
  });
  addSpan(db, { spanId: "anchor-b", traceId: TRACE_B, name: "vscode.agent_host.session", session: SESSION_B });
  addSpan(db, {
    spanId: "chat-b", traceId: TRACE_B, name: "chat other", operation: "chat",
    session: SESSION_B, responseModel: "other-model", input: 999, output: 999,
  });
}

describe("summarizeAgentHostUsage", () => {
  test("selects only the requested session's model-call spans and never returns content", () => {
    const db = createDatabase();
    try {
      addRepresentativeSpans(db);
      const result = summarizeAgentHostUsage(db, [SESSION_A]);

      expect(result).toMatchObject({
        status: "available",
        source: "vscode-agent-host-otel-sqlite",
        scope: { kind: "selected-session-ids", requestedIds: 1, workspace: "unverified" },
        coverage: {
          records: 2,
          matchedIds: 1,
          unmatchedIds: 0,
          from: "1970-01-01T00:00:01.000Z",
          to: "1970-01-01T00:00:04.000Z",
          ambiguousTraces: 0,
        },
        usage: {
          input: { status: "complete", total: 50, reported: 2, missing: 0 },
          output: { status: "complete", total: 20, reported: 2, missing: 0 },
          cacheRead: { status: "partial", reportedSubtotal: 5, reported: 1, missing: 1 },
          cacheWrite: { status: "partial", reportedSubtotal: 3, reported: 1, missing: 1 },
          reasoning: { status: "complete", total: 2, reported: 2, missing: 0 },
        },
        models: [{ model: "actual-model", basis: "response", records: 2 }],
        stage: { status: "unavailable" },
        cost: { status: "unavailable" },
      });
      expect(JSON.stringify(result)).not.toContain(CONTENT_SENTINEL);
      expect(JSON.stringify(result)).not.toContain(SESSION_A);
      expect(JSON.stringify(result)).not.toContain(SESSION_B);
      expect(JSON.stringify(result)).not.toContain("other-model");
    } finally {
      db.close();
    }
  });

  test("includes direct session IDs without an anchor and reports unavailable numeric fields", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat requested", operation: "chat",
        chatSession: SESSION_A, model: "requested", input: 0,
      });
      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "partial",
        coverage: { records: 1 },
        usage: {
          input: { status: "complete", total: 0, reported: 1, missing: 0 },
          output: { status: "unavailable", reported: 0, missing: 1 },
          cacheRead: { status: "unavailable", reported: 0, missing: 1 },
          cacheWrite: { status: "unavailable", reported: 0, missing: 1 },
          reasoning: { status: "unavailable", reported: 0, missing: 1 },
        },
        models: [{ model: "requested", basis: "request", records: 1 }],
      });
    } finally {
      db.close();
    }
  });

  test("reads native cache-write and reasoning attributes only for the selected session", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "selected", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 20, output: 10,
      });
      addAttribute(db, "selected", "gen_ai.usage.cache_write.input_tokens", "6");
      addAttribute(db, "selected", "gen_ai.usage.reasoning.output_tokens", "3");
      addSpan(db, {
        spanId: "other", traceId: TRACE_B, name: "chat", operation: "chat",
        session: SESSION_B, input: 20, output: 10,
      });
      addAttribute(db, "other", "gen_ai.usage.cache_write.input_tokens", CONTENT_SENTINEL);
      addAttribute(db, "other", "gen_ai.usage.reasoning.output_tokens", CONTENT_SENTINEL);

      const result = summarizeAgentHostUsage(db, [SESSION_A]);
      expect(result).toMatchObject({
        status: "available",
        coverage: { records: 1 },
        usage: {
          cacheWrite: { status: "complete", total: 6, reported: 1, missing: 0 },
          reasoning: { status: "complete", total: 3, reported: 1, missing: 0 },
        },
      });
      expect(JSON.stringify(result)).not.toContain(CONTENT_SENTINEL);
    } finally {
      db.close();
    }
  });

  test("counts equivalent legacy and native attributes only once", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 20, output: 10, reasoning: 3,
      });
      addAttribute(db, "direct", "gen_ai.usage.cache_creation.input_tokens", "6");
      addAttribute(db, "direct", "gen_ai.usage.cache_write.input_tokens", "006");
      addAttribute(db, "direct", "gen_ai.usage.reasoning.output_tokens", "003");

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        coverage: { records: 1 },
        usage: {
          cacheWrite: { status: "complete", total: 6, reported: 1 },
          reasoning: { status: "complete", total: 3, reported: 1 },
        },
      });
    } finally {
      db.close();
    }
  });

  test("treats native zero-valued attributes as reported metrics", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "zero", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 0, output: 0,
      });
      addAttribute(db, "zero", "gen_ai.usage.cache_write.input_tokens", "0");
      addAttribute(db, "zero", "gen_ai.usage.reasoning.output_tokens", "0");

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        usage: {
          cacheWrite: { status: "complete", total: 0, reported: 1, missing: 0 },
          reasoning: { status: "complete", total: 0, reported: 1, missing: 0 },
        },
      });
    } finally {
      db.close();
    }
  });

  test("rejects conflicting legacy and native token values", () => {
    for (const field of ["cacheWrite", "reasoning"] as const) {
      const db = createDatabase();
      try {
        addSpan(db, {
          spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
          session: SESSION_A, input: 20, output: 10, reasoning: field === "reasoning" ? 3 : undefined,
        });
        if (field === "cacheWrite") {
          addAttribute(db, "direct", "gen_ai.usage.cache_creation.input_tokens", "6");
          addAttribute(db, "direct", "gen_ai.usage.cache_write.input_tokens", "7");
        } else {
          addAttribute(db, "direct", "gen_ai.usage.reasoning.output_tokens", "4");
        }
        expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow(`Conflicting ${field}`);
      } finally {
        db.close();
      }
    }
  });

  test("rejects malformed or unsafe native token attributes without echoing their values", () => {
    const cases = [
      ["gen_ai.usage.cache_write.input_tokens", "cacheWrite", CONTENT_SENTINEL],
      ["gen_ai.usage.cache_write.input_tokens", "cacheWrite", "9007199254740992"],
      ["gen_ai.usage.reasoning.output_tokens", "reasoning", "-1"],
      ["gen_ai.usage.reasoning.output_tokens", "reasoning", "1.5"],
    ] as const;
    for (const [attribute, field, value] of cases) {
      const db = createDatabase();
      try {
        addSpan(db, { spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat", session: SESSION_A });
        addAttribute(db, "direct", attribute, value);
        expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow(field);
        try {
          summarizeAgentHostUsage(db, [SESSION_A]);
        } catch (error) {
          expect(String(error)).not.toContain(value);
        }
      } finally {
        db.close();
      }
    }
  });

  test("combines only the explicitly selected sessions and groups them by model", () => {
    const db = createDatabase();
    try {
      addRepresentativeSpans(db);
      expect(summarizeAgentHostUsage(db, [SESSION_A, SESSION_B])).toMatchObject({
        status: "available",
        scope: { requestedIds: 2, workspace: "unverified" },
        coverage: { records: 3, matchedIds: 2, unmatchedIds: 0 },
        usage: { input: { status: "complete", total: 1049 } },
        models: [
          { model: "actual-model", basis: "response", records: 2 },
          { model: "other-model", basis: "response", records: 1 },
        ],
      });
    } finally {
      db.close();
    }
  });

  test("reports selected IDs without matching calls rather than implying full coverage", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 7,
      });
      expect(summarizeAgentHostUsage(db, [SESSION_A, SESSION_B])).toMatchObject({
        status: "partial",
        scope: { requestedIds: 2 },
        coverage: { records: 1, matchedIds: 1, unmatchedIds: 1 },
      });
    } finally {
      db.close();
    }
  });

  test("counts an unlabelled model call against its unique selected anchor", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_A });
      addSpan(db, { spanId: "unlabelled", traceId: TRACE_A, name: "chat", operation: "chat", input: 7 });
      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "partial",
        coverage: { records: 1, matchedIds: 1, unmatchedIds: 0 },
      });
    } finally {
      db.close();
    }
  });

  test("does not attribute unlabelled spans from an ambiguous trace", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor-a", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_A });
      addSpan(db, { spanId: "anchor-b", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
      addSpan(db, { spanId: "ambiguous", traceId: TRACE_A, name: "chat", operation: "chat", input: 999 });
      addSpan(db, { spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat", session: SESSION_A, input: 7 });

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "partial",
        coverage: { records: 1, ambiguousTraces: 1 },
        usage: { input: { status: "complete", total: 7 } },
      });
    } finally {
      db.close();
    }
  });

  test("does not attribute a span with a conflicting explicit session ID", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor-a", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_A });
      addSpan(db, {
        spanId: "other-session", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_B, input: 999,
      });
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 7,
      });

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "partial",
        coverage: { records: 1, conflictingSessionSpans: 1 },
        usage: { input: { status: "complete", total: 7 } },
      });
    } finally {
      db.close();
    }
  });

  test("does not attribute a direct conversation when its unique trace anchor disagrees", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor-b", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
      addSpan(db, {
        spanId: "wrong-trace", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 999, output: 999,
      });
      addSpan(db, {
        spanId: "direct", traceId: TRACE_B, name: "chat", operation: "chat",
        session: SESSION_A, input: 7, output: 3,
      });

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "partial",
        coverage: { records: 1, conflictingSessionSpans: 1 },
        usage: { input: { status: "complete", total: 7 }, output: { status: "complete", total: 3 } },
      });
    } finally {
      db.close();
    }
  });

  test("compares unique anchor conversation IDs without case sensitivity", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "anchor", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_A.toUpperCase(),
      });
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 7, output: 3,
      });

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "available",
        coverage: { records: 1, conflictingSessionSpans: 0 },
      });
    } finally {
      db.close();
    }
  });

  test("still reports a unique anchor conflict when both conversations were selected", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor-b", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
      addSpan(db, {
        spanId: "wrong-trace", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 999, output: 999,
      });
      addSpan(db, {
        spanId: "direct-a", traceId: TRACE_B, name: "chat", operation: "chat",
        session: SESSION_A, input: 7, output: 3,
      });
      addSpan(db, {
        spanId: "direct-b", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_B, input: 11, output: 5,
      });

      expect(summarizeAgentHostUsage(db, [SESSION_A, SESSION_B])).toMatchObject({
        status: "partial",
        coverage: { records: 2, matchedIds: 2, conflictingSessionSpans: 1 },
        usage: { input: { status: "complete", total: 18 }, output: { status: "complete", total: 8 } },
      });
    } finally {
      db.close();
    }
  });

  test("reports unavailable when every directly matched call has a conflicting anchor", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor-b", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
      addSpan(db, {
        spanId: "wrong-trace", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 999, output: 999,
      });

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "unavailable",
        coverage: { records: 0, matchedIds: 0, conflictingSessionSpans: 1 },
        usage: { input: { status: "unavailable", reported: 0, missing: 0 } },
      });
    } finally {
      db.close();
    }
  });

  test("reports multiple anchors on a directly selected trace even when none are selected", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor-b1", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
      addSpan(db, { spanId: "anchor-b2", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 7, output: 3,
      });

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "partial",
        coverage: { records: 1, ambiguousTraces: 1 },
        usage: { input: { status: "complete", total: 7 }, output: { status: "complete", total: 3 } },
      });
    } finally {
      db.close();
    }
  });

  test("does not equate an anchor conversation ID with a separately selected chat session ID", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "anchor", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
      addSpan(db, { spanId: "unlabelled", traceId: TRACE_A, name: "chat", operation: "chat", input: 999 });
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        chatSession: SESSION_A, input: 7, output: 3,
      });

      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "available",
        coverage: { records: 1, matchedIds: 1, conflictingSessionSpans: 0 },
        usage: { input: { status: "complete", total: 7 }, output: { status: "complete", total: 3 } },
      });
    } finally {
      db.close();
    }
  });

  test("reports an empty result as unavailable rather than a zero-valued success", () => {
    const db = createDatabase();
    try {
      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "unavailable",
        coverage: { records: 0, from: null, to: null },
        reason: expect.any(String),
      });
    } finally {
      db.close();
    }
  });

  test("reports model-call spans without any token counters as unavailable", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "no-usage", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, model: "requested",
      });
      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "unavailable",
        reason: "Matching model-call spans did not report token usage.",
        coverage: { records: 1, matchedIds: 1 },
        usage: { input: { status: "unavailable", reported: 0, missing: 1 } },
      });
    } finally {
      db.close();
    }
  });

  test("rejects malformed, duplicate, or absent session IDs", () => {
    const db = createDatabase();
    try {
      expect(() => summarizeAgentHostUsage(db, [])).toThrow("session");
      expect(() => summarizeAgentHostUsage(db, ["not-a-session"])).toThrow("session");
      expect(() => summarizeAgentHostUsage(db, [SESSION_A, SESSION_A.toUpperCase()])).toThrow("Duplicate");
    } finally {
      db.close();
    }
  });

  test("rejects malformed values without echoing them", () => {
    const db = createDatabase();
    try {
      addSpan(db, { spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat", session: SESSION_A, input: -1 });
      expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow("input");
      db.query("UPDATE spans SET input_tokens = 1 WHERE span_id = ?").run("direct");
      addAttribute(db, "direct", "gen_ai.usage.cache_creation.input_tokens", CONTENT_SENTINEL);
      expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow("cacheWrite");
      try {
        summarizeAgentHostUsage(db, [SESSION_A]);
      } catch (error) {
        expect(String(error)).not.toContain(CONTENT_SENTINEL);
      }
    } finally {
      db.close();
    }
  });

  test("rejects invalid time ranges and totals outside the safe integer range", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "first", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, start: 2000, end: 1000, input: Number.MAX_SAFE_INTEGER,
      });
      expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow("time range");
      db.query("UPDATE spans SET end_time_ms = 3000 WHERE span_id = ?").run("first");
      addSpan(db, {
        spanId: "second", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, input: 1,
      });
      expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow("input total");
    } finally {
      db.close();
    }
  });

  test("reports a conflicting direct session even when no session anchor is present", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "conflicting", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, chatSession: SESSION_B, input: 10,
      });
      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "unavailable",
        coverage: { records: 0, conflictingSessionSpans: 1 },
      });
    } finally {
      db.close();
    }
  });

  test("rejects unknown schemas and model strings that are not identifiers", () => {
    const db = createDatabase();
    try {
      db.query("UPDATE schema_version SET version = 2").run();
      expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow("schema");
      db.query("UPDATE schema_version SET version = 1").run();
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, model: "person@example.invalid",
      });
      expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow("model");
    } finally {
      db.close();
    }
  });

  test("does not emit credential-shaped values misreported as model identifiers", () => {
    const db = createDatabase();
    const dummyCredential = ["gh", "p_"].join("") + "x".repeat(36);
    try {
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, model: dummyCredential,
      });
      expect(() => summarizeAgentHostUsage(db, [SESSION_A])).toThrow("model");
      try {
        summarizeAgentHostUsage(db, [SESSION_A]);
      } catch (error) {
        expect(String(error)).not.toContain(dummyCredential);
      }
    } finally {
      db.close();
    }
  });

  test("does not read the requested model when an actual response model is present", () => {
    const db = createDatabase();
    try {
      addSpan(db, {
        spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
        session: SESSION_A, model: "unused-model", responseModel: "actual-model", input: 1, output: 2,
      });
      db.exec(`
        ALTER TABLE spans RENAME TO stored_spans;
        CREATE VIEW spans AS
        SELECT span_id, trace_id, name, operation_name, conversation_id, chat_session_id,
               start_time_ms, end_time_ms, json_extract('not-json', '$') AS request_model, response_model,
               input_tokens, output_tokens, cached_tokens, reasoning_tokens
        FROM stored_spans;
      `);
      expect(summarizeAgentHostUsage(db, [SESSION_A])).toMatchObject({
        status: "available",
        models: [{ model: "actual-model", basis: "response", records: 1 }],
      });
    } finally {
      db.close();
    }
  });
});

describe("otel CLI", () => {
  const script = join(import.meta.dir, "otel.ts");

  test("reads a synthetic database without changing it and prints one JSON line", () => {
    const path = join(root, "agent-host-traces.db");
    const db = createDatabase(path);
    addRepresentativeSpans(db);
    db.close();
    const before = readFileSync(path);

    const result = spawnSync(process.execPath, ["run", script, "--database", path, "--session", SESSION_A], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, status: "available", coverage: { records: 2 } });
    expect(result.stdout).not.toContain(CONTENT_SENTINEL);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("reports native token attributes through the read-only CLI", () => {
    const directory = join(root, "native-token-attributes");
    mkdirSync(directory);
    const path = join(directory, "agent-host-traces.db");
    const db = createDatabase(path);
    addSpan(db, {
      spanId: "direct", traceId: TRACE_A, name: "chat", operation: "chat",
      session: SESSION_A, input: 20, output: 10,
    });
    addAttribute(db, "direct", "gen_ai.usage.cache_write.input_tokens", "6");
    addAttribute(db, "direct", "gen_ai.usage.reasoning.output_tokens", "3");
    addAttribute(db, "direct", "gen_ai.input.messages", CONTENT_SENTINEL);
    db.close();
    const before = readFileSync(path);

    const result = spawnSync(process.execPath, ["run", script, "--database", path, "--session", SESSION_A], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      usage: {
        cacheWrite: { status: "complete", total: 6 },
        reasoning: { status: "complete", total: 3 },
      },
    });
    expect(result.stdout).not.toContain(CONTENT_SENTINEL);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("fails explicitly for a missing database without echoing its path", () => {
    const path = join(root, "missing-agent-host-traces.db");
    const result = spawnSync(process.execPath, ["run", script, "--database", path, "--session", SESSION_A], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: expect.any(String) });
    expect(result.stdout).not.toContain(path);
  });

  test("rejects sensitive paths before trying to open a database", () => {
    const path = join(root, ".env");
    const result = spawnSync(process.execPath, ["run", script, "--database", path, "--session", SESSION_A], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: "Sensitive source path is not permitted" });
    expect(result.stdout).not.toContain(path);
  });

  test("fails explicitly when the selected session has no recorded model calls", () => {
    const directory = join(root, "empty");
    mkdirSync(directory);
    const path = join(directory, "agent-host-traces.db");
    createDatabase(path).close();
    const result = spawnSync(process.execPath, ["run", script, "--database", path, "--session", SESSION_A], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      status: "unavailable",
      usage: { input: { status: "unavailable", reported: 0, missing: 0 } },
    });
  });

  test("fails explicitly when the only matching call conflicts with its trace anchor", () => {
    const directory = join(root, "conflicting-anchor");
    mkdirSync(directory);
    const path = join(directory, "agent-host-traces.db");
    const db = createDatabase(path);
    addSpan(db, { spanId: "anchor", traceId: TRACE_A, name: "vscode.agent_host.session", session: SESSION_B });
    addSpan(db, {
      spanId: "conflicting", traceId: TRACE_A, name: "chat", operation: "chat",
      session: SESSION_A, input: 999, output: 999,
    });
    db.close();

    const result = spawnSync(process.execPath, ["run", script, "--database", path, "--session", SESSION_A], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      status: "unavailable",
      coverage: { records: 0, conflictingSessionSpans: 1 },
    });
    expect(result.stdout).not.toContain(SESSION_A);
    expect(result.stdout).not.toContain(SESSION_B);
  });
});
