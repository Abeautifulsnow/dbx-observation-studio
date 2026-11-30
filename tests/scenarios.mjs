// Sample host observation events in the shape the host taps emit them.
// Shared by the automated tests (panel.test.mjs) and the browser preview
// (harness.html). AI payloads are snake_case because the host serializes
// them from the agent event enum; everything else is camelCase.

const CONNECTION = "conn-1";
const DATABASE = "app";
const AI_CONTEXT = { sessionId: "session-1", provider: "claude", model: "example-model" };

function counter(startId) {
  let nextId = startId;
  return () => nextId++;
}

function queryEnvelope(id, tsMs, kind, payload) {
  return { id, tsMs, kind, connectionId: CONNECTION, database: DATABASE, payload };
}

export function queryRun({
  from,
  executionId = "exec-1",
  sql = "SELECT * FROM users",
  durationMs = 120,
  statementMs = 80,
  rows = 6,
  startId = 1,
} = {}) {
  const id = counter(startId);
  return [
    queryEnvelope(id(), from, "query.started", { executionId, sql, sqlTruncated: false, schema: null, catalog: null }),
    queryEnvelope(id(), from + durationMs, "query.finished", {
      executionId,
      sql,
      sqlTruncated: false,
      durationMs,
      status: "ok",
      rowCount: rows,
      affectedRows: 0,
      truncated: false,
      serverExecuteTimeUs: null,
      statementDurationMs: statementMs,
    }),
  ];
}

export function failedQuery({
  from,
  executionId = "exec-failed",
  sql = "SELECT * FROM `asset_device` as",
  durationMs = 15,
  error = "ERROR 1064 (42000): You have an error in your SQL syntax",
  startId = 1,
} = {}) {
  const id = counter(startId);
  return [
    queryEnvelope(id(), from, "query.started", { executionId, sql, sqlTruncated: false, schema: null, catalog: null }),
    queryEnvelope(id(), from + durationMs, "query.finished", {
      executionId,
      sql,
      sqlTruncated: false,
      durationMs,
      status: "error",
      error,
      errorTruncated: false,
    }),
  ];
}

// A native batch: one `query.started` for the whole batch, then one
// `query.finished` per statement. `count` limits how many statements report.
export function batchRun({
  from,
  executionId = "exec-batch",
  statements = ["UPDATE a SET x = 1", "UPDATE b SET x = 2", "UPDATE c SET x = 3"],
  count = statements.length,
  stepMs = 40,
  startId = 1,
} = {}) {
  const id = counter(startId);
  const events = [
    queryEnvelope(id(), from, "query.started", {
      executionId,
      sql: statements.join(";\n"),
      sqlTruncated: false,
      schema: null,
      statementCount: statements.length,
      batch: true,
    }),
  ];
  for (let index = 0; index < count; index += 1) {
    events.push(
      queryEnvelope(id(), from + stepMs * (index + 1), "query.finished", {
        executionId,
        statementIndex: index,
        statementTotal: statements.length,
        durationMs: stepMs,
        affectedRows: 1,
        batch: true,
        sql: statements[index],
        sqlTruncated: false,
        status: "ok",
      }),
    );
  }
  return events;
}

export function serverMessage({ from, message = "table is not analyzed", startId = 1 } = {}) {
  return [queryEnvelope(startId, from, "query.message", { severity: "NOTICE", message })];
}

export function textDelta({ from, delta = "你好", startId = 1 } = {}) {
  return [queryEnvelope(startId, from, "ai.text_delta", { type: "text_delta", delta, ...AI_CONTEXT })];
}

// One agent turn: text deltas, a built-in tool call and a plugin tool call
// that waits for an approval. Tool durations are 250 ms and 3,920 ms.
export function aiTurn({ from, deltas = 5, startId = 1 } = {}) {
  const id = counter(startId);
  const events = [];
  const push = (offset, kind, payload) => events.push(queryEnvelope(id(), from + offset, kind, { ...payload, ...AI_CONTEXT }));
  push(0, "ai.turn_started", { type: "turn_start", turn: 1 });
  for (let index = 0; index < deltas; index += 1) push(10 + index * 10, "ai.text_delta", { type: "text_delta", delta: "你好" });
  push(100, "ai.tool_call_started", {
    type: "tool_call_start",
    tool_call_id: "call_1",
    tool_name: "execute_query",
    args: { sql: "SELECT COUNT(*) FROM logs" },
  });
  push(350, "ai.tool_call_finished", {
    type: "tool_call_end",
    tool_call_id: "call_1",
    tool_name: "execute_query",
    result: "1194672",
    is_error: false,
  });
  push(400, "ai.tool_call_started", {
    type: "tool_call_start",
    tool_call_id: "call_2",
    tool_name: "kafka__kafka_topics_delete",
    args: { topics: ["orders"] },
  });
  push(410, "ai.approval_required", {
    type: "tool_approval_required",
    approval_id: "approval_1",
    tool_call_id: "call_2",
    tool_name: "kafka__kafka_topics_delete",
    plugin_id: "io.dbx.kafka",
    plugin_name: "Kafka Studio",
    plugin_tool: "delete",
    connection_id: "k1",
    connection_name: "prod-kafka",
    args: { topics: ["orders"] },
    timeout_secs: 60,
  });
  push(4310, "ai.approval_resolved", {
    type: "tool_approval_resolved",
    approval_id: "approval_1",
    tool_call_id: "call_2",
    outcome: "approved",
  });
  push(4320, "ai.tool_call_finished", {
    type: "tool_call_end",
    tool_call_id: "call_2",
    tool_name: "kafka__kafka_topics_delete",
    result: "deleted",
    is_error: false,
  });
  push(4400, "ai.turn_ended", { type: "turn_end", turn: 1 });
  push(4450, "ai.agent_finished", {
    type: "agent_end",
    input_tokens: 1200,
    output_tokens: 345,
    text: "已删除 orders",
    textTruncated: false,
  });
  return events;
}

export function transferRun({ from, taskId = "exp-1", startId = 1 } = {}) {
  const id = counter(startId);
  const steps = [
    { offset: 0, status: "Preparing", rowsExported: 0 },
    { offset: 400, status: "Running", rowsExported: 120 },
    { offset: 900, status: "Running", rowsExported: 640 },
    { offset: 1500, status: "Done", rowsExported: 1194 },
  ];
  return steps.map((step) => ({
    id: id(),
    tsMs: from + step.offset,
    kind: "transfer.progress",
    payload: {
      exportId: taskId,
      currentObject: "public.logs",
      objectIndex: 1,
      totalObjects: 1,
      rowsExported: step.rowsExported,
      totalRows: 1194,
      status: step.status,
      error: null,
      taskKind: "table-export",
      taskId,
    },
  }));
}

export function pluginLifecycle({ from, pluginId = "io.dbx.kafka", startId = 1 } = {}) {
  const id = counter(startId);
  return [
    { id: id(), tsMs: from, kind: "plugin.activated", payload: { pluginId, version: "1.2.0" } },
    { id: id(), tsMs: from + 60000, kind: "plugin.status_changed", payload: { pluginId, state: "stopping", message: null } },
    { id: id(), tsMs: from + 60100, kind: "plugin.stopped", payload: { pluginId, state: "stopped", message: null } },
  ];
}

// One event of every kind the host publishes today (28 in total), with the
// field names the current taps use.
export function everyKind({ from } = {}) {
  const id = counter(1);
  const onConnection = { connectionId: CONNECTION, database: DATABASE };
  const ai = (offset, kind, payload) => ({ id: id(), tsMs: from + offset, kind, ...onConnection, payload: { ...payload, ...AI_CONTEXT } });
  const plugin = { type: "tool_approval_required", approval_id: "ap1", tool_call_id: "c1", tool_name: "kafka__kafka_topics_delete", plugin_id: "io.dbx.kafka", plugin_name: "Kafka Studio", plugin_tool: "delete", connection_id: "k1", connection_name: "prod-kafka", args: { topics: ["orders"] }, timeout_secs: 60 };
  return [
    { id: id(), tsMs: from, kind: "query.started", ...onConnection, payload: { executionId: "e1", sql: "SELECT 1", sqlTruncated: false, schema: null, catalog: null } },
    { id: id(), tsMs: from + 1, kind: "query.finished", ...onConnection, payload: { executionId: "e1", sql: "SELECT 1", sqlTruncated: false, durationMs: 3, status: "ok", rowCount: 1, affectedRows: 0, truncated: false, serverExecuteTimeUs: null, statementDurationMs: 2 } },
    { id: id(), tsMs: from + 2, kind: "query.message", ...onConnection, payload: { severity: "NOTICE", message: "relation does not exist" } },
    { id: id(), tsMs: from + 3, kind: "connection.opened", connectionId: CONNECTION, payload: { dbType: "postgres", reason: "explicit", durationMs: 48 } },
    { id: id(), tsMs: from + 4, kind: "connection.open_failed", connectionId: "conn-x", payload: { dbType: "postgres", reason: "explicit", durationMs: 1002, error: "password authentication failed", errorTruncated: false } },
    { id: id(), tsMs: from + 5, kind: "connection.closed", connectionId: "conn-x", payload: { reason: "explicit" } },
    { id: id(), tsMs: from + 6, kind: "connection.liveness_lost", connectionId: CONNECTION, payload: { failureKind: "probe_failed" } },
    { id: id(), tsMs: from + 7, kind: "connection.idle_closed", connectionId: CONNECTION, payload: {} },
    ai(8, "ai.turn_started", { type: "turn_start", turn: 1 }),
    ai(9, "ai.text_delta", { type: "text_delta", delta: "你好" }),
    ai(10, "ai.reasoning_delta", { type: "reasoning_delta", delta: "thinking" }),
    ai(11, "ai.tool_call_started", { type: "tool_call_start", tool_call_id: "c1", tool_name: "execute_query", args: { sql: "SELECT 1" } }),
    ai(12, "ai.tool_call_finished", { type: "tool_call_end", tool_call_id: "c1", tool_name: "execute_query", result: "1", is_error: false }),
    ai(13, "ai.approval_required", plugin),
    ai(14, "ai.approval_resolved", { type: "tool_approval_resolved", approval_id: "ap1", tool_call_id: "c1", outcome: "approved" }),
    ai(15, "ai.write_sql_confirmation_required", { type: "write_sql_confirmation_required", sql: "UPDATE t SET x = 1" }),
    ai(16, "ai.production_write_blocked", { type: "production_write_blocked", sql: "DELETE FROM t" }),
    ai(17, "ai.response_complete", { type: "response_complete" }),
    ai(18, "ai.output_truncated", { type: "output_truncated", finish_reason: "length" }),
    ai(19, "ai.context_compacted", { type: "context_compacted", summary: "earlier turns", summary_tokens: 120, compacted_messages: 8, estimated_before: 90000, estimated_after: 20000 }),
    ai(20, "ai.turn_ended", { type: "turn_end", turn: 1 }),
    ai(21, "ai.agent_finished", { type: "agent_end", input_tokens: null, output_tokens: 345, text: "ok", textTruncated: false }),
    ai(22, "ai.error", { type: "error", cancelled: false, message: "boom", messageTruncated: false }),
    ...transferRun({ from: from + 23, taskId: "t1", startId: id() }),
    ...pluginLifecycle({ from: from + 24, pluginId: "io.dbx.kafka", startId: id() }),
    { id: id(), tsMs: from + 25, kind: "plugin.activate_failed", payload: { pluginId: "io.dbx.broken", error: "unsupported Host API" } },
  ];
}

// Everything a quick look at the panel needs, in arrival order.
export function mixedSession({ from }) {
  const events = [
    ...queryRun({ from, startId: 1 }),
    ...failedQuery({ from: from + 3000, startId: 3 }),
    ...serverMessage({ from: from + 3200, startId: 5 }),
    ...batchRun({ from: from + 4000, startId: 6 }),
    { id: 10, tsMs: from + 5000, kind: "connection.opened", connectionId: "conn-2", payload: { dbType: "mysql", reason: "on_demand", durationMs: 21 } },
    ...transferRun({ from: from + 6000, startId: 11 }),
    ...pluginLifecycle({ from: from + 9000, startId: 15 }),
    ...aiTurn({ from: from + 12000, startId: 18 }),
  ];
  return events.map((event, index) => ({ ...event, id: index + 1 }));
}
