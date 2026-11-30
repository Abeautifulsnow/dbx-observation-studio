// Loads the real panel script in happy-dom and drives it through the same
// surface the host uses (window.dbxPlugin), so the behaviour under test is
// the shipped ui/index.html rather than a copy of its logic.
//
//   npm test   # or: node --test tests/*.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

import { aiTurn, batchRun, everyKind, failedQuery, pluginLifecycle, queryRun, serverMessage, textDelta, transferRun } from "./scenarios.mjs";

const RENDER_INTERVAL_MS = 250;
const START = Date.UTC(2026, 10, 19, 7, 42, 31);
const panelHtml = await readFile(fileURLToPath(new URL("../ui/index.html", import.meta.url)), "utf8");
const scriptMatch = panelHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, "ui/index.html must contain one inline script");

async function openPanel({ locale = "zh-CN", gapApi = true, fileTransfer, absent = false, observations = true } = {}) {
  const window = new Window({ url: "http://localhost/" });
  let clock = START;
  window.Date.now = () => clock;
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  // Real browsers throw on an empty class name; happy-dom tolerates it, which
  // once hid a render abort from this suite. Patch the class list type as the
  // document exposes it (happy-dom has no window.DOMTokenList global).
  const tokenListPrototype = Object.getPrototypeOf(window.document.createElement("div").classList);
  const addClass = tokenListPrototype.add;
  tokenListPrototype.add = function patchedAdd(...tokens) {
    if (tokens.some((token) => typeof token !== "string" || token.trim() === "")) {
      throw new Error("The token provided must not be empty.");
    }
    return addClass.apply(this, tokens);
  };
  window.document.write(panelHtml.replace(scriptMatch[0], ""));
  window.document.close();

  const listeners = { event: new Set(), gap: new Set() };
  const copied = [];
  const reconnects = [];
  if (!absent) {
    window.dbxPlugin = {
      locale,
      capabilities: { observations },
      onHostEvent(listener) {
        listeners.event.add(listener);
        return () => listeners.event.delete(listener);
      },
      ...(gapApi
        ? {
            onHostGap(listener) {
              listeners.gap.add(listener);
              return () => listeners.gap.delete(listener);
            },
          }
        : {}),
      copy: async (value) => {
        copied.push(value);
      },
      reopenConnection: async (connectionId) => {
        reconnects.push(connectionId);
      },
      ...(fileTransfer ? { fileTransfer } : {}),
    };
  }
  window.eval(scriptMatch[1]);

  const document = window.document;
  const panel = {
    window,
    copied,
    reconnects,
    view: "analysis",
    emit: (...events) => {
      for (const event of events) for (const listener of [...listeners.event]) listener(event);
    },
    gap: (skipped) => {
      for (const listener of [...listeners.gap]) listener({ skipped });
    },
    text: (id) => document.getElementById(id).textContent,
    rows: (id) => [...document.querySelectorAll(`#${id} tr`)].map((row) => row.textContent),
    element: (id) => document.getElementById(id),
    click: (id) => document.getElementById(id).click(),
    showView: (name) => {
      panel.view = name;
      document.querySelector(`.tabs [data-view="${name}"]`).click();
    },
    // A user action re-renders immediately, without waiting for the timer.
    refresh: () => document.querySelector(`.tabs [data-view="${panel.view}"]`).click(),
    change: (input) => input.dispatchEvent(new window.Event("change")),
    type: (input, value) => {
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    },
    advance: (ms) => {
      clock += ms;
    },
    settle: () => new Promise((resolve) => setTimeout(resolve, RENDER_INTERVAL_MS + 120)),
    close: () => window.happyDOM.close(),
  };
  return panel;
}

const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));
// The panel formats local time, so expected values are derived the same way.
function local(ms, pattern) {
  const date = new Date(ms);
  const values = {
    Y: date.getFullYear(),
    M: date.getMonth() + 1,
    D: date.getDate(),
    H: date.getHours(),
    m: date.getMinutes(),
    s: date.getSeconds(),
    S: date.getMilliseconds(),
  };
  return pattern.replace(/Y+|M+|D+|H+|m+|s+|S+/g, (token) => String(values[token[0]]).padStart(token.length, "0"));
}

test("labels follow the host locale", async (t) => {
  // The label explains the metric; the legend explains a "a / b / c" trio.
  const labelOf = (panel, id) => panel.element(id).closest(".kpi").querySelector(".label").textContent;
  const legendOf = (panel, id) => panel.element(id).closest(".kpi").querySelector(".legend").textContent;

  const chinese = await openPanel({ locale: "zh-CN" });
  t.after(chinese.close);
  assert.equal(chinese.window.document.documentElement.lang, "zh-CN");
  assert.equal(chinese.window.document.title, "观测工作台");
  assert.equal(chinese.text("k-queries"), "0 / 0 / 0");
  assert.equal(labelOf(chinese, "k-queries"), "查询");
  assert.equal(legendOf(chinese, "k-queries"), "成功/出错/取消");
  assert.equal(chinese.text("pause"), "暂停刷新");

  const english = await openPanel({ locale: "en-US" });
  t.after(english.close);
  assert.equal(english.window.document.documentElement.lang, "en");
  assert.equal(english.window.document.title, "Observation Studio");
  assert.equal(labelOf(english, "k-queries"), "Queries");
  assert.equal(legendOf(english, "k-queries"), "ok/error/cancelled");
  assert.equal(english.text("pause"), "Pause refresh");
});

test("the scope line says the numbers only cover events since the panel opened", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  assert.ok(panel.text("scope").startsWith(`统计自 ${local(START, "HH:mm:ss.SSS")} 起`));
});

test("p50 is the lower median, not the maximum", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  // The two samples from a real session: one fast statement and one 27 s scan.
  panel.emit(...queryRun({ from: START, durationMs: 1198, statementMs: 1100 }));
  panel.emit(...queryRun({ from: START + 2000, durationMs: 27319, statementMs: 27000, executionId: "exec-2", startId: 3 }));
  panel.refresh();
  // Two samples cannot support a p95, so it reports the lower one; the
  // maximum is reported separately.
  assert.equal(panel.text("k-latency"), "1,198 / 1,198 / 27,319 ms");
  assert.equal(panel.text("k-latency-sub"), "2 个成功样本 · 最慢 27,319 ms · SELECT * FROM users");
});

test("latency statistics describe successful statements only", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...failedQuery({ from: START, durationMs: 5 }));
  panel.emit(...queryRun({ from: START + 1000, durationMs: 100, startId: 3 }));
  panel.refresh();
  assert.equal(panel.text("k-queries"), "1 / 1 / 0");
  assert.equal(panel.text("k-latency"), "100 / 100 / 100 ms");
});

test("pausing freezes the display but keeps counting", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...queryRun({ from: START }));
  panel.refresh();
  assert.equal(panel.text("k-queries"), "1 / 0 / 0");

  panel.click("pause");
  assert.equal(panel.text("pause"), "恢复刷新");
  assert.ok(panel.text("scope").includes("已暂停刷新"));
  panel.emit(...failedQuery({ from: START + 1000, startId: 3 }));
  await panel.settle();
  assert.equal(panel.text("k-queries"), "1 / 0 / 0", "a frozen display must not change");

  panel.click("pause");
  assert.equal(panel.text("k-queries"), "1 / 1 / 0", "events during the pause must still be aggregated");
  assert.equal(panel.rows("error-rows").length, 1);
  assert.equal(panel.text("pause"), "暂停刷新");
  assert.ok(!panel.text("scope").includes("已暂停刷新"));
});

test("the error table shows the newest errors, not the oldest ones", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  let nextId = 1;
  for (let index = 1; index <= 60; index += 1) {
    const events = failedQuery({ from: START + index, error: `failure #${index}`, startId: nextId });
    nextId += events.length;
    panel.emit(...events);
  }
  panel.refresh();
  const rows = panel.rows("error-rows");
  assert.equal(rows.length, 50);
  assert.ok(rows[0].includes("failure #60"), "newest first");
  assert.ok(rows[49].includes("failure #11"), "the oldest ones fall off");
  assert.ok(rows.every((row) => row.includes("query.finished")));
});

test("AI payloads are read in snake_case and tool calls are paired by id", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...aiTurn({ from: START }));
  panel.refresh();
  assert.equal(panel.text("k-ai"), "2 / 1 / 0");
  assert.equal(panel.text("k-tools"), "250 / 250 / 3,920 ms");
  assert.equal(panel.text("k-turns"), "4,400 / 4,400 / 4,400 ms");
  assert.equal(panel.text("k-turns-sub"), "1 个已完成轮次 · 0 个进行中");
  assert.match(panel.text("k-tools-sub"), /^2 次已配对，0 次结束事件/);
  assert.equal(panel.text("k-ai-sub"), "1,200 输入 / 345 输出 token，1 次运行，0 次取消，5 个增量");
  // The turn is over: nothing may be left in flight.
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"));

  const toolRows = panel.rows("tools-rows");
  assert.equal(toolRows.length, 2);
  assert.ok(toolRows.some((row) => row.startsWith("execute_query1")));
  assert.ok(toolRows.some((row) => row.startsWith("kafka__kafka_topics_delete1")));

  panel.showView("stream");
  const stream = panel.rows("stream-rows");
  assert.ok(
    stream.filter((row) => row.includes("ai.tool_call_started")).some((row) => row.includes("execute_query")),
    "tool names come from tool_name",
  );
  assert.ok(stream.find((row) => row.includes("ai.tool_call_finished") && row.includes("execute_query")).endsWith("execute_query · ok · 250 ms"));

  // camelCase is accepted too, and a finish without a start is reported.
  panel.emit(
    {
      id: 900,
      tsMs: START + 10000,
      kind: "ai.tool_call_started",
      payload: { toolCallId: "call-camel", toolName: "list_tables", sessionId: "session-2" },
    },
    {
      id: 901,
      tsMs: START + 10300,
      kind: "ai.tool_call_finished",
      payload: { toolCallId: "call-camel", toolName: "list_tables", isError: true, result: "boom", sessionId: "session-2" },
    },
    {
      id: 902,
      tsMs: START + 10400,
      kind: "ai.tool_call_finished",
      payload: { tool_call_id: "call-orphan", tool_name: "explain_query", result: "ok", is_error: false },
    },
  );
  panel.showView("analysis");
  assert.equal(panel.text("k-tools"), "300 / 300 / 3,920 ms");
  assert.match(panel.text("k-tools-sub"), /^3 次已配对，1 次结束事件/);
  assert.ok(panel.rows("error-rows")[0].includes("boom"), "a failed tool call is listed as an error");
});

test("host-side overhead is request time minus statement time", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...queryRun({ from: START, durationMs: 100, statementMs: 60 }));
  // Batch statements only report their own statement time: no overhead sample.
  panel.emit(...batchRun({ from: START + 1000, startId: 3 }));
  panel.refresh();
  assert.equal(panel.text("k-overhead"), "40 / 40 / 40 ms");
  assert.match(panel.text("k-overhead-sub"), /^1 个样本/);
});

test("in-flight work pairs start and finish events", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  const [started, finished] = queryRun({ from: START });
  panel.emit(started);
  panel.advance(5000);
  panel.refresh();
  let rows = panel.rows("inflight-rows");
  assert.equal(rows.length, 1);
  assert.ok(rows[0].includes("查询") && rows[0].includes("SELECT * FROM users") && rows[0].includes("5000 ms"));

  panel.emit(finished);
  panel.refresh();
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"), "a finished query leaves the list");

  const batch = batchRun({ from: START + 10000 });
  panel.emit(batch[0], batch[1], batch[2]);
  panel.refresh();
  assert.ok(panel.rows("inflight-rows")[0].includes("批量查询 2/3"), "a batch stays until every statement reported");
  panel.emit(batch[3]);
  panel.refresh();
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"));

  panel.emit({ id: 500, tsMs: START + 20000, kind: "ai.tool_call_started", payload: { tool_call_id: "c9", tool_name: "list_tables", sessionId: "s" } });
  panel.refresh();
  assert.ok(panel.rows("inflight-rows")[0].includes("AI 工具调用"));
  panel.click("clear-inflight");
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"), "stale entries can be cleared by hand");
});

test("the coverage checklist separates not triggered from not working", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  assert.equal(panel.text("coverage-summary"), "已覆盖 0/28 种事件");

  panel.emit(...queryRun({ from: START }));
  panel.refresh();
  assert.equal(panel.text("coverage-summary"), "已覆盖 2/28 种事件");
  assert.ok(panel.rows("coverage").includes("查询 · host.observe:queries · 2/3"));
  const unseen = panel.rows("coverage").find((row) => row.includes("connection.idle_closed"));
  assert.ok(unseen.endsWith("未出现"), "a kind that never arrived is marked as such");

  panel.emit(...aiTurn({ from: START, startId: 3 }));
  panel.refresh();
  assert.equal(panel.text("coverage-summary"), "已覆盖 10/28 种事件");
  assert.ok(panel.rows("coverage").find((row) => row.includes("ai.text_delta")).includes("仅界面"));

  panel.emit({ id: 999, tsMs: START, kind: "future.thing", payload: {} });
  panel.refresh();
  // A kind the panel does not know cannot count towards the 28 known ones.
  assert.equal(panel.text("coverage-summary"), "已覆盖 10/28 种事件，另有 1 种未登记事件");
  assert.ok(panel.rows("coverage").includes("未登记（宿主新增的事件）"));
});

test("drops come from host notices, never from id gaps", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  // Ids jump (other categories are filtered per permission): not a drop.
  panel.emit({ id: 4, tsMs: START, kind: "query.started", connectionId: "c", payload: { executionId: "e" } });
  panel.emit({ id: 900, tsMs: START, kind: "query.finished", connectionId: "c", payload: { executionId: "e", status: "ok", durationMs: 1 } });
  panel.refresh();
  assert.equal(panel.text("k-dropped"), "0");
  assert.equal(panel.text("k-dropped-sub"), "总线没有丢弃事件");

  panel.gap(7);
  panel.gap(3);
  panel.refresh();
  assert.equal(panel.text("k-dropped"), "10");
  assert.equal(panel.text("k-dropped-sub"), "2 次丢弃通知");
  assert.ok(panel.element("k-dropped-card").classList.contains("warn"));
  panel.showView("stream");
  assert.ok(panel.rows("stream-rows")[0].includes("宿主丢弃了 3 个事件"), "the newest notice is listed first");

  const legacy = await openPanel({ gapApi: false });
  t.after(legacy.close);
  assert.equal(legacy.text("k-dropped"), "–");
  assert.equal(legacy.text("k-dropped-sub"), "当前宿主不提供丢包通知");
});

test("reset restarts the event-rate window", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  const messages = (count, stamp, firstId) =>
    Array.from({ length: count }, (_, index) => ({
      id: firstId + index,
      tsMs: stamp,
      kind: "query.message",
      payload: { severity: "NOTICE", message: "x" },
    }));
  panel.advance(120000);
  panel.emit(...messages(120, START + 120000, 1));
  panel.refresh();
  assert.equal(panel.text("k-events-sub"), "60 条/分钟");

  // Reset discards data, so it asks first; the test drives the confirm step.
  panel.click("reset");
  panel.click("reset-confirm");
  panel.advance(60000);
  panel.emit(...messages(60, START + 180000, 500));
  panel.refresh();
  assert.equal(panel.text("k-events-sub"), "60 条/分钟");
  assert.equal(panel.text("k-received"), "60");
  assert.ok(panel.text("scope").startsWith(`统计自 ${local(START + 120000, "HH:mm:ss.SSS")} 起`), "the scope line moves with the reset");
});

test("rendering is coalesced and token deltas stay out of the way by default", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  let nextId = 1;
  const deltas = [];
  for (let index = 0; index < 500; index += 1) {
    const [event] = textDelta({ from: START, startId: nextId });
    nextId += 1;
    deltas.push(event);
  }
  panel.emit(...deltas);
  assert.equal(panel.text("k-received"), "0", "the event handler must not render synchronously");
  await panel.settle();
  assert.equal(panel.text("k-received"), "500");
  assert.match(panel.text("k-ai-sub"), /500 个增量$/);

  panel.showView("stream");
  assert.ok(panel.rows("stream-rows")[0].includes("还没有事件"), "deltas are hidden in the stream");
  panel.showView("audit");
  assert.equal(panel.text("audit-buffered"), "0");
  assert.equal(panel.text("audit-preview"), "");

  panel.change(Object.assign(panel.element("show-deltas"), { checked: true }));
  panel.emit(...textDelta({ from: START, delta: "可见", startId: 900 }));
  // Only the visible view is repainted, so read the stream from the stream tab.
  panel.showView("stream");
  assert.equal(panel.rows("stream-rows").length, 1, "only deltas after opting in are shown");
  assert.ok(panel.rows("stream-rows")[0].includes("可见"));

  const lateDelta = textDelta({ from: START, startId: 901 })[0];
  panel.change(Object.assign(panel.element("audit-deltas"), { checked: true }));
  panel.emit(lateDelta);
  panel.showView("audit");
  assert.equal(panel.text("audit-buffered"), "1", "the 500 earlier deltas were never buffered");
  assert.equal(panel.text("audit-preview"), JSON.stringify(lateDelta));
});

test("clipboard export writes a description line plus the raw events", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  const events = [...queryRun({ from: START }), ...textDelta({ from: START + 900, startId: 3 })];
  panel.emit(...events);
  panel.gap(4);
  panel.showView("audit");
  panel.click("export-copy");
  await flushPromises();

  const lines = panel.copied[0].trimEnd().split("\n");
  assert.equal(lines.length, 3);
  const header = JSON.parse(lines[0])._audit;
  assert.equal(header.format, "dbx-observation-studio/jsonl/1");
  assert.equal(header.eventsBuffered, 2);
  assert.equal(header.eventsReceived, 3);
  assert.equal(header.droppedByHost, 4);
  assert.equal(header.dropNotices, 1);
  assert.equal(header.dropsReportedByHost, true);
  assert.equal(header.tokenDeltasIncluded, false);
  assert.equal(header.countedFrom, new Date(START).toISOString());
  assert.equal(lines[1], JSON.stringify(events[0]));
  assert.equal(lines[2], JSON.stringify(events[1]));
  assert.equal(panel.text("audit-status"), "已复制 2 条事件");

  panel.change(Object.assign(panel.element("audit-deltas"), { checked: true }));
  panel.emit(...textDelta({ from: START + 1000, startId: 4 }));
  panel.click("export-copy");
  await flushPromises();
  const withDeltas = panel.copied[1].trimEnd().split("\n");
  assert.equal(withDeltas.length, 4);
  assert.equal(JSON.parse(withDeltas[0])._audit.tokenDeltasIncluded, true);
});

function recordingFileTransfer({ chunkBytes = 512, target = { handleId: "h1", chunkBytes }, failWrite = false } = {}) {
  const calls = { begin: [], writes: [], finish: [], cancel: [] };
  const fileTransfer = {
    beginSave: async (options) => {
      calls.begin.push(options);
      return target;
    },
    write: async (handleId, offset, bytes) => {
      calls.writes.push({ handleId, offset, text: Buffer.from(bytes).toString("utf8") });
      if (failWrite) throw new Error("disk full");
      return { written: bytes.byteLength, nextOffset: offset + bytes.byteLength };
    },
    finish: async (handleId) => {
      calls.finish.push(handleId);
    },
    cancel: async (handleId) => {
      calls.cancel.push(handleId);
    },
  };
  return { calls, fileTransfer };
}

test("file export streams the audit log in chunks", async (t) => {
  const { calls, fileTransfer } = recordingFileTransfer();
  const panel = await openPanel({ fileTransfer });
  t.after(panel.close);
  let nextId = 1;
  for (let index = 0; index < 12; index += 1) {
    const events = queryRun({ from: START + index, executionId: `exec-${index}`, sql: "SELECT * FROM logs WHERE request_id = ? ".repeat(4), startId: nextId });
    nextId += events.length;
    panel.emit(...events);
  }
  panel.showView("audit");
  panel.click("export-file");
  // The write is a one-way action, so the panel states the size first and
  // writes only after the confirm button is pressed.
  assert.match(panel.text("export-dialog-body"), /24/);
  assert.match(panel.text("export-dialog-body"), /KB|B/);
  panel.click("export-confirm");
  await flushPromises();

  assert.equal(calls.begin.length, 1);
  const fileName = `dbx-observation-${local(START, "YYYYMMDD-HHmmss")}.jsonl`;
  assert.equal(calls.begin[0].name, fileName);
  assert.ok(calls.writes.length >= 3, "the log is split into several chunks");
  assert.deepEqual(
    calls.writes.map((write) => write.offset),
    calls.writes.map((_, index) => index * 512),
  );
  assert.deepEqual(calls.finish, ["h1"]);
  assert.deepEqual(calls.cancel, []);
  const lines = calls.writes.map((write) => write.text).join("").trimEnd().split("\n");
  assert.equal(lines.length, 25, "one description line plus 24 events");
  assert.equal(panel.text("audit-status"), `已保存 24 条事件到 ${fileName}`);
  assert.equal(panel.element("export-file").disabled, false);
  assert.equal(panel.text("export-file"), "保存为文件");
});

test("file export handles cancel, failure and hosts without the API", async (t) => {
  const cancelled = recordingFileTransfer({ target: null });
  const first = await openPanel({ fileTransfer: cancelled.fileTransfer });
  t.after(first.close);
  first.showView("audit");
  first.click("export-file");
  await flushPromises();
  assert.equal(first.text("audit-status"), "已取消保存");
  assert.equal(cancelled.calls.writes.length, 0);

  const failing = recordingFileTransfer({ failWrite: true });
  const second = await openPanel({ fileTransfer: failing.fileTransfer });
  t.after(second.close);
  second.emit(...queryRun({ from: START }));
  second.showView("audit");
  second.click("export-file");
  second.click("export-confirm");
  await flushPromises();
  assert.equal(second.text("audit-status"), "导出失败：disk full");
  assert.deepEqual(failing.calls.cancel, ["h1"], "the half-written handle is released");
  assert.equal(second.element("export-copy").disabled, false);

  const bare = await openPanel();
  t.after(bare.close);
  bare.showView("audit");
  bare.click("export-file");
  await flushPromises();
  assert.equal(bare.text("audit-status"), "当前宿主不支持保存文件，请改用复制到剪贴板");
});

test("the stream filters by category and by text", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(
    ...queryRun({ from: START }),
    { id: 50, tsMs: START + 1000, kind: "connection.opened", connectionId: "conn-2", payload: { dbType: "mysql", reason: "on_demand", durationMs: 12 } },
    ...aiTurn({ from: START + 2000, startId: 51 }),
  );
  panel.showView("stream");
  const events = () => panel.rows("stream-rows").filter((row) => !row.includes("还没有事件"));
  assert.ok(events()[0].includes("ai.agent_finished"), "newest first");
  assert.equal(events().length, 12, "15 AI events minus the 5 hidden deltas, plus 3 others");

  panel.change(Object.assign(panel.window.document.querySelector('.filters [data-category="ai"]'), { checked: false }));
  assert.equal(events().length, 3);
  assert.ok(events().every((row) => !row.includes("ai.")));

  panel.type(panel.element("stream-filter"), "USERS");
  assert.equal(events().length, 2);
  assert.ok(events().every((row) => row.includes("query.")));

  panel.type(panel.element("stream-filter"), "nothing-matches");
  assert.ok(panel.rows("stream-rows")[0].includes("还没有事件"));

  panel.type(panel.element("stream-filter"), "");
  const messages = Array.from({ length: 250 }, (_, index) => ({
    id: 1000 + index,
    tsMs: START,
    kind: "query.message",
    payload: { severity: "NOTICE", message: `m${index}` },
  }));
  panel.emit(...messages);
  panel.refresh();
  assert.equal(events().length, 200, "the stream is capped");
  assert.equal(panel.text("stream-count"), "显示 200 条，缓冲 262 条");
});

test("transfers and plugins are tracked with bounded buffers", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...transferRun({ from: START }), ...pluginLifecycle({ from: START, startId: 5 }));
  panel.refresh();
  assert.equal(panel.text("k-transfers"), "1 / 1 / 0");
  assert.ok(panel.rows("transfer-rows")[0].includes("table-export") && panel.rows("transfer-rows")[0].includes("Done"));
  assert.equal(panel.text("k-plugins"), "1 / 0 / 1");
  assert.equal(panel.text("k-plugins-sub"), "–");

  panel.emit({ id: 77, tsMs: START, kind: "plugin.activate_failed", payload: { pluginId: "io.dbx.broken", error: "unsupported Host API" } });
  panel.emit({ id: 78, tsMs: START, kind: "transfer.progress", payload: { taskId: "t-fail", taskKind: "table-import", importId: "t-fail", status: "Cancelled" } });
  panel.refresh();
  assert.equal(panel.text("k-plugins"), "1 / 1 / 1");
  assert.ok(panel.text("k-plugins-sub").includes("io.dbx.broken"));
  assert.equal(panel.text("k-transfers"), "2 / 2 / 1");

  for (let index = 0; index < 250; index += 1) {
    panel.emit({
      id: 1000 + index,
      tsMs: START,
      kind: "transfer.progress",
      payload: { taskId: `t${index}`, taskKind: "transfer", transferId: `t${index}`, status: "running" },
    });
  }
  panel.refresh();
  assert.ok(panel.text("k-transfers").startsWith("200 / "), "only the most recent tasks are kept");
});

test("connection and AI counters", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(
    { id: 1, tsMs: START, kind: "connection.opened", connectionId: "a", payload: { dbType: "mysql", reason: "on_demand", durationMs: 20 } },
    { id: 2, tsMs: START, kind: "connection.open_failed", connectionId: "b", payload: { dbType: "mysql", reason: "explicit", durationMs: 1000, error: "access denied" } },
    { id: 3, tsMs: START, kind: "connection.liveness_lost", connectionId: "a", payload: { failureKind: "timed_out" } },
    { id: 4, tsMs: START, kind: "ai.error", payload: { type: "error", cancelled: true, message: "cancelled by user", sessionId: "s9" } },
    { id: 5, tsMs: START, kind: "ai.tool_call_started", payload: { tool_call_id: "c1", tool_name: "t", sessionId: "s10" } },
    { id: 6, tsMs: START, kind: "ai.error", payload: { type: "error", cancelled: false, message: "boom", sessionId: "s10" } },
  );
  panel.refresh();
  assert.equal(panel.text("k-connections"), "1 / 1 / 0");
  assert.equal(panel.text("k-connections-sub"), "平均打开 20 ms；活性丢失 1；空闲关闭 0");
  assert.equal(panel.text("k-ai"), "1 / 0 / 1");
  assert.equal(panel.text("k-ai-sub"), "0 输入 / 0 输出 token，0 次运行，1 次取消，0 个增量");
  assert.ok(panel.rows("error-rows").some((row) => row.includes("connection.open_failed") && row.includes("access denied")));
  assert.ok(panel.rows("inflight-rows").some((row) => row.includes("AI 工具调用")), "a tool call without a finish stays in flight");
});

test("the latency histogram is log-scaled", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  [5, 5, 5, 30000, 1].forEach((durationMs, index) => {
    panel.emit(...queryRun({ from: START + index * 100000, durationMs, statementMs: 1, executionId: `e${index}`, startId: 1 + index * 2 }));
  });
  panel.refresh();
  const bars = [...panel.window.document.querySelectorAll("#histogram .bar")];
  assert.equal(bars.length, 16);
  assert.deepEqual(
    bars.map((bar) => `${bar.title}|${bar.className}`),
    [
      "≤ 1 ms: 1|bar",
      "≤ 2 ms: 0|bar empty",
      "≤ 5 ms: 3|bar",
      "≤ 10 ms: 0|bar empty",
      "≤ 25 ms: 0|bar empty",
      "≤ 50 ms: 0|bar empty",
      "≤ 100 ms: 0|bar empty",
      "≤ 250 ms: 0|bar empty",
      "≤ 500 ms: 0|bar empty",
      "≤ 1 s: 0|bar empty",
      "≤ 2.5 s: 0|bar empty",
      "≤ 5 s: 0|bar empty",
      "≤ 10 s: 0|bar empty",
      "≤ 30 s: 1|bar",
      "≤ 60 s: 0|bar empty",
      "> 60 s: 0|bar empty",
    ],
  );
  assert.equal(panel.rows("slowest-rows").length, 5);
  assert.ok(panel.rows("slowest-rows")[0].includes("30,000 ms"));
  assert.ok(panel.rows("slowest-rows")[4].includes("1 ms"));
});

test("a host without the observation bus gets an explanation instead of zeros", async (t) => {
  const absent = await openPanel({ absent: true });
  t.after(absent.close);
  assert.ok(absent.window.document.body.classList.contains("unsupported"));
  assert.equal(absent.element("unsupported").hidden, false);
  // Without the SDK there is no host locale, so the notice falls back to the
  // browser language.
  assert.match(absent.text("unsupported"), /当前宿主没有提供观测事件流|This host does not provide the observation stream/);
  assert.equal(absent.text("k-received"), "0", "nothing renders behind the notice");

  const disabled = await openPanel({ observations: false });
  t.after(disabled.close);
  assert.ok(disabled.window.document.body.classList.contains("unsupported"));
  assert.ok(disabled.text("unsupported").includes("当前宿主没有提供观测事件流"), "with a host locale the notice is localized");
});

test("every published kind gets a readable summary and completes the checklist", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...everyKind({ from: START }));
  panel.refresh();
  assert.equal(panel.text("coverage-summary"), "已覆盖 28/28 种事件");

  panel.showView("stream");
  const rows = [...panel.window.document.querySelectorAll("#stream-rows tr")].map((row) => [...row.cells].map((cellNode) => cellNode.textContent));
  // Progress and plugin state arrive as several events of the same kind, and
  // the two delta kinds are hidden by default.
  assert.equal(new Set(rows.map(([, kind]) => kind)).size, 26, "28 kinds minus the two hidden delta kinds");
  const summaries = Object.fromEntries(rows.map(([, kind, , summary]) => [kind, summary]));
  assert.equal(summaries["ai.turn_ended"], "turn 1");
  assert.equal(summaries["ai.context_compacted"], "8 messages · 90,000 → 20,000 tokens");
  assert.equal(summaries["ai.agent_finished"], "– tokens in / 345 out");
  assert.equal(summaries["plugin.status_changed"], "io.dbx.kafka · stopping");
  assert.equal(summaries["connection.opened"], "explicit · postgres · 48 ms");
  assert.equal(summaries["ai.tool_call_finished"], "execute_query · ok · 1 ms");
  assert.equal(summaries["ai.approval_resolved"], "kafka__kafka_topics_delete · approved", "the result reuses the tool name of the request");
  // No kind may degrade to a dump of its payload.
  const raw = rows.filter(([, , , summary]) => summary.startsWith("{")).map(([, kind]) => kind);
  assert.deepEqual(raw, []);
});

test("English locale renders the in-flight batch row and tool durations", async (t) => {
  // Two messages once had only a Chinese string, so in English `t()` returned
  // undefined and the whole section render aborted (the tables then stayed
  // empty). Drive exactly those two paths in English.
  const panel = await openPanel({ locale: "en-US" });
  t.after(panel.close);

  panel.emit(...batchRun({ from: START, count: 0 }));
  panel.refresh();
  assert.deepEqual(panel.rows("inflight-rows"), ["Batch 0/3UPDATE a SET x = 1;\nUPDATE b SET x = 2;\nUPDATE c SET x = 3conn-1 / app0 ms"]);

  panel.emit(...aiTurn({ from: START + 1000, deltas: 0 }));
  panel.showView("stream");
  const summaries = [...panel.window.document.querySelectorAll("#stream-rows tr")].map((row) => row.cells[3].textContent);
  assert.ok(
    summaries.some((summary) => summary.startsWith("execute_query · ok · ")),
    `tool duration is formatted in English, got ${JSON.stringify(summaries)}`,
  );
  assert.ok(panel.text("stream-count").includes("shown"), "the stream header is localized");
});

test("every message key carries two non-empty translations", () => {
  // A one-language entry is not a compile error, so this static guard keeps
  // the next added string from disabling a section in the other language.
  const block = scriptMatch[1].match(/const MESSAGES = \{([\s\S]*?)\n        \};/);
  assert.ok(block, "MESSAGES object must be found");
  const entries = [...block[1].matchAll(/"([^"]+)":\s*\[([\s\S]*?)\],?\n/g)];
  assert.ok(entries.length > 100, `expected every message, parsed ${entries.length}`);
  const incomplete = entries
    .map(([, key, contents]) => ({ key, literals: contents.match(/"(?:[^"\\]|\\.)*"/g) || [] }))
    .filter((entry) => entry.literals.length !== 2 || entry.literals.some((literal) => literal === '""'))
    .map((entry) => entry.key);
  assert.deepEqual(incomplete, [], "these keys are missing one language");
});

test("findings classify slow work and thresholds re-classify existing samples", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  assert.equal(panel.text("findings"), "还没有事件到达");
  panel.emit(...queryRun({ from: START, durationMs: 1500, statementMs: 1400 }));
  panel.emit(...aiTurn({ from: START + 2000 }));
  panel.refresh();
  const findings = panel.text("findings");
  assert.ok(findings.includes("慢查询 1 条"), findings);
  assert.ok(findings.includes("慢工具调用 1 次"), findings);
  assert.ok(!findings.includes("没有发现问题"));
  assert.equal(panel.text("findings-summary"), "错误 0 · 警告 2 · 提示 1");

  // Raising the threshold re-labels samples already in the buffer.
  const input = panel.element("slow-query-ms");
  input.value = "5000";
  panel.change(input);
  const reclassified = panel.text("findings");
  assert.ok(!reclassified.includes("慢查询"), "no sample is above 5000 ms");
  assert.ok(reclassified.includes("慢工具调用 1 次"), "the tool threshold is independent");
  assert.ok(!reclassified.includes("没有发现问题"));
  assert.equal(panel.text("findings-summary"), "错误 0 · 警告 1 · 提示 1");
});

test("the diagnostic report copies and saves Markdown", async (t) => {
  const { calls, fileTransfer } = recordingFileTransfer();
  const panel = await openPanel({ fileTransfer });
  t.after(panel.close);
  panel.emit(...queryRun({ from: START }), ...failedQuery({ from: START + 1000, startId: 10 }));
  panel.refresh();

  panel.click("copy-report");
  await flushPromises();
  const report = panel.copied.at(-1);
  assert.match(report, /^# 观测诊断报告/);
  assert.ok(report.includes("SELECT * FROM users"));
  assert.ok(report.includes("查询出错 1 次"));
  assert.ok(report.includes("轮次耗时"), "AI turn latency is reported");
  assert.ok(report.includes("未出现的事件："), "coverage gaps are listed");

  panel.click("save-report");
  await flushPromises();
  assert.equal(calls.begin.length, 1);
  assert.match(calls.begin[0].name, /^dbx-observation-report-\d{8}-\d{6}\.md$/);
  assert.equal(calls.begin[0].contentType, "text/markdown");
  assert.deepEqual(calls.finish, ["h1"]);
  const saved = calls.writes.map((write) => write.text).join("");
  assert.ok(saved.includes("SELECT * FROM users"));
  assert.match(panel.text("toast"), /^诊断报告已保存到 /);
});

test("a dropped JSONL capture opens offline and live events stop counting", async (t) => {
  const capture = [...queryRun({ from: START }), ...failedQuery({ from: START + 1000, startId: 10 })];
  const jsonl = [
    JSON.stringify({ _audit: { countedFrom: new Date(START).toISOString(), format: "dbx-observation-studio/jsonl/1" } }),
    ...capture.map((event) => JSON.stringify(event)),
  ].join("\n");
  const bytes = Buffer.from(`${jsonl}\n`, "utf8");
  const fileTransfer = {
    pick: async () => ({ files: [{ handleId: "r1", name: "capture.jsonl", size: bytes.length }] }),
    read: async (handleId, offset, length) => {
      const slice = bytes.subarray(offset, offset + length);
      return { dataBase64: Buffer.from(slice).toString("base64"), length: slice.length, eof: offset + slice.length >= bytes.length };
    },
    cancel: async () => {},
  };
  const panel = await openPanel({ fileTransfer });
  t.after(panel.close);

  panel.click("import");
  await flushPromises();
  assert.ok(panel.text("scope").includes("离线：capture.jsonl · 4 条"), panel.text("scope"));
  assert.equal(panel.element("onboarding").hidden, true, "offline mode never shows the first-run card");
  assert.equal(panel.text("k-received"), "4");
  assert.equal(panel.text("k-queries"), "1 / 1 / 0");
  assert.equal(panel.element("back-to-live").hidden, false);
  // The audit header records the capture window from its own first event.
  assert.ok(panel.text("scope").includes(local(START, "HH:mm:ss")), panel.text("scope"));

  panel.emit(...queryRun({ from: START + 5000, executionId: "live-1", startId: 20 }));
  panel.refresh();
  assert.ok(panel.text("scope").includes("实时事件未计入（2 条）"), panel.text("scope"));
  assert.equal(panel.text("k-received"), "4", "the live events do not move the capture totals");

  panel.click("back-to-live");
  assert.equal(panel.element("back-to-live").hidden, true);
  assert.equal(panel.text("k-received"), "0");
  panel.emit(...queryRun({ from: START + 6000, executionId: "live-2", startId: 30 }));
  panel.refresh();
  assert.equal(panel.text("k-received"), "2", "live ingestion resumes");
});

test("event detail and slow-statement rows offer copy actions", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...queryRun({ from: START, sql: "SELECT 1 AS value" }));
  panel.refresh();

  const slowRow = panel.window.document.querySelector("#slowest-rows tr");
  slowRow.click();
  await flushPromises();
  assert.equal(panel.copied.at(-1), "SELECT 1 AS value");
  assert.equal(panel.text("toast"), "已复制 SQL");

  panel.showView("stream");
  const streamRow = panel.window.document.querySelector("#stream-rows tr");
  streamRow.click();
  assert.ok(panel.element("detail").hasAttribute("open") || panel.element("detail").open, "the detail dialog opens");
  panel.click("detail-copy-json");
  await flushPromises();
  assert.equal(JSON.parse(panel.copied.at(-1)).kind, "query.finished");
  panel.click("detail-copy-summary");
  await flushPromises();
  assert.ok(panel.copied.at(-1).includes("SELECT 1 AS value"));
});

test("the detail dialog closes from its button and the backdrop", async (t) => {
  // The host iframe sandbox omits allow-forms, so the close button must not
  // rely on form method="dialog" submission.
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...queryRun({ from: START }));
  panel.showView("stream");
  const row = panel.window.document.querySelector("#stream-rows tr");
  const dialog = panel.element("detail");
  row.click();
  assert.ok(dialog.open || dialog.hasAttribute("open"), "the dialog opens");
  panel.click("detail-close");
  assert.ok(!dialog.open && !dialog.hasAttribute("open"), "the close button closes it");

  row.click();
  assert.ok(dialog.open || dialog.hasAttribute("open"));
  dialog.click();
  assert.ok(!dialog.open && !dialog.hasAttribute("open"), "a backdrop click closes it");
});

test("a lost connection offers a one-click reconnect", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit({
    id: 99,
    tsMs: START + 1000,
    kind: "connection.liveness_lost",
    connectionId: "conn-9",
    database: "app",
    payload: { failureKind: "timeout" },
  });
  panel.refresh();
  const reconnect = panel.window.document.querySelector('#findings button[data-action="reconnect"]');
  assert.ok(reconnect, panel.text("findings"));
  reconnect.click();
  await flushPromises();
  assert.deepEqual(panel.reconnects, ["conn-9"]);
  assert.equal(panel.text("toast"), "已请求重连 conn-9");
});

test("the first-run card explains the panel and lists host capabilities", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  assert.equal(panel.element("onboarding").hidden, false);
  assert.ok(panel.text("onboarding").includes("开始观测"));
  const capabilities = [...panel.window.document.querySelectorAll("#onboarding-caps .cap")].map((chip) => chip.dataset.available);
  // drop notices, file read, file save, clipboard, reconnect: the fake host
  // has no fileTransfer by default.
  assert.deepEqual(capabilities, ["true", "false", "false", "true", "true"]);

  panel.emit(...queryRun({ from: START }));
  panel.refresh();
  assert.equal(panel.element("onboarding").hidden, true, "the card disappears after the first event");
});

test("the help dialog explains scope, metrics, capabilities and boundaries", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.click("help");
  const dialog = panel.element("help-dialog");
  assert.ok(dialog.open || dialog.hasAttribute("open"));
  const body = panel.text("help-body");
  for (const heading of ["数据范围", "指标口径", "三个视图", "只读边界"]) {
    assert.ok(body.includes(heading), heading);
  }
  assert.equal(panel.window.document.querySelectorAll("#help-body .cap").length, 5);
  assert.ok(body.includes("观测权限"));
  panel.click("help-close");
  assert.ok(!dialog.open && !dialog.hasAttribute("open"));
});

test("the AI tool table sorts by any column", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(...aiTurn({ from: START }));
  panel.refresh();
  assert.ok(panel.rows("tools-rows")[0].startsWith("execute_query"), "the default sorts by calls, name breaks ties");

  const header = panel.window.document.querySelector('#tools-table th[data-tool-sort="p95"]');
  header.click();
  assert.equal(header.getAttribute("aria-sort"), "descending");
  assert.ok(panel.rows("tools-rows")[0].startsWith("kafka__kafka_topics_delete"));
  header.click();
  assert.equal(header.getAttribute("aria-sort"), "ascending");
  assert.ok(panel.rows("tools-rows")[0].startsWith("execute_query"));
});
