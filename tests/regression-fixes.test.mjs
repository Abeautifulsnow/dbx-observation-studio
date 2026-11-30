// Regression tests for three review findings on 0.3.0:
//   1. "Clear" on the in-flight table fabricated an unpaired-tool finding.
//   2. "Reset" discarded statistics and the audit buffer with no confirmation.
//   3. The events KPI used the green health dot to mean "something arrived".
//
// They live in their own file so the intent (and the bug each one pins) stays
// readable next to the panel behaviour they protect.
//
//   npm test
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

import { aiTurn, queryRun } from "./scenarios.mjs";

const START = Date.UTC(2026, 10, 19, 7, 42, 31);
const panelHtml = await readFile(fileURLToPath(new URL("../ui/index.html", import.meta.url)), "utf8");
const scriptMatch = panelHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, "ui/index.html must contain one inline script");

async function openPanel({ locale = "zh-CN" } = {}) {
  const window = new Window({ url: "http://localhost/" });
  let clock = START;
  window.Date.now = () => clock;
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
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

  const listeners = new Set();
  window.dbxPlugin = {
    locale,
    capabilities: { observations: true },
    onHostEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onHostGap() {
      return () => undefined;
    },
    copy: async () => undefined,
    reopenConnection: async () => undefined,
  };
  window.eval(scriptMatch[1]);

  const document = window.document;
  return {
    window,
    document,
    emit: (...events) => {
      for (const event of events) for (const listener of [...listeners]) listener(event);
    },
    text: (id) => document.getElementById(id).textContent,
    rows: (id) => [...document.querySelectorAll(`#${id} tr`)].map((row) => row.textContent),
    element: (id) => document.getElementById(id),
    click: (id) => document.getElementById(id).click(),
    refresh: () => document.querySelector('.tabs [data-view="analysis"]').click(),
    advance: (ms) => {
      clock += ms;
    },
    close: () => window.happyDOM.close(),
  };
}

const toolStart = (stamp, callId = "c1") => ({
  id: 1,
  tsMs: stamp,
  kind: "ai.tool_call_started",
  payload: { tool_call_id: callId, tool_name: "execute_query", sessionId: "s" },
});
const toolFinish = (stamp, callId = "c1") => ({
  id: 2,
  tsMs: stamp,
  kind: "ai.tool_call_finished",
  payload: { tool_call_id: callId, tool_name: "execute_query", sessionId: "s", is_error: false, result: "ok" },
});

test("clearing the in-flight table hides rows without faking an unpaired finding", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);

  panel.emit(toolStart(START));
  panel.refresh();
  assert.ok(panel.rows("inflight-rows")[0].includes("AI 工具调用"), "the running tool is listed");

  panel.click("clear-inflight");
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"), "Clear empties the table");

  panel.advance(1500);
  panel.emit(toolFinish(START + 1500));
  panel.refresh();

  // Pairing state survived the Clear, so the finish still pairs ...
  assert.equal(panel.text("k-tools-sub"), "1 次已配对，0 次结束事件没有对应的开始");
  // ... and no invented warning shows up in the findings.
  assert.ok(!panel.text("findings").includes("没有对应的开始"), panel.text("findings"));
  assert.equal(panel.text("k-ai"), "1 / 0 / 0");
});

test("a cleared query still counts when it finishes", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);

  const [started, finished] = queryRun({ from: START, durationMs: 900, statementMs: 800 });
  panel.emit(started);
  panel.refresh();
  assert.equal(panel.rows("inflight-rows").length, 1);

  panel.click("clear-inflight");
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"));

  panel.emit(finished);
  panel.refresh();
  assert.equal(panel.text("k-queries"), "1 / 0 / 0", "the query is still counted");
  assert.equal(panel.text("k-latency"), "900 / 900 / 900 ms", "and its duration is still recorded");
});

test("reset asks first, keeps the data when cancelled and clears it when confirmed", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);

  panel.emit(...queryRun({ from: START }));
  panel.refresh();
  assert.equal(panel.text("k-queries"), "1 / 0 / 0");

  panel.click("reset");
  const dialog = panel.element("reset-dialog");
  assert.ok(dialog.open || dialog.hasAttribute("open"), "a confirmation opens");
  assert.match(panel.text("reset-dialog-body"), /当前 \d+ 条事件/, "the dialog names what would be lost");
  assert.equal(panel.text("k-queries"), "1 / 0 / 0", "nothing is discarded before confirming");

  panel.click("reset-cancel");
  assert.ok(!dialog.open && !dialog.hasAttribute("open"));
  assert.equal(panel.text("k-queries"), "1 / 0 / 0", "cancel keeps everything");

  panel.click("reset");
  panel.click("reset-confirm");
  assert.ok(!dialog.open && !dialog.hasAttribute("open"));
  assert.equal(panel.text("k-queries"), "0 / 0 / 0", "confirming clears the statistics");
  assert.equal(panel.text("audit-buffered"), "0");
});

test("reset with nothing to lose does not nag", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.click("reset");
  const dialog = panel.element("reset-dialog");
  assert.ok(!dialog.open && !dialog.hasAttribute("open"), "an empty panel resets silently");
  assert.equal(panel.text("k-received"), "0");
});

test("the events card carries no health dot, a failing card still does", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);

  panel.emit(...queryRun({ from: START }));
  panel.refresh();
  assert.equal(panel.element("k-received-card").dataset.tone, "", "activity is not health");

  panel.emit({ id: 90, tsMs: START + 1000, kind: "query.finished", connectionId: "c", payload: { executionId: "e9", status: "error", durationMs: 1 } });
  panel.refresh();
  assert.equal(panel.element("k-queries-card").dataset.tone, "error", "a failed query still colours its own card");
  assert.equal(panel.element("k-received-card").dataset.tone, "");
});

test("the in-flight hint says Clear only hides rows", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  const hint = panel.document.querySelector('.card:has(#clear-inflight) .hint');
  assert.ok(hint && hint.textContent.includes("不会中断配对"), hint && hint.textContent);
});

test("an AI run hidden by Clear stays hidden while it keeps running", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);

  panel.emit({ id: 70, tsMs: START, kind: "ai.turn_started", payload: { sessionId: "session-9", turn: 1 } });
  panel.refresh();
  assert.ok(panel.rows("inflight-rows")[0].includes("AI 运行"), panel.rows("inflight-rows")[0]);

  panel.click("clear-inflight");
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"));

  // A later turn of the same run updates the age but must not resurrect the row.
  panel.emit({ id: 71, tsMs: START + 2000, kind: "ai.turn_started", payload: { sessionId: "session-9", turn: 2 } });
  panel.refresh();
  assert.ok(panel.rows("inflight-rows")[0].includes("暂无"), "the hidden run row stays hidden");

  // A run that starts after the Clear is a new row and must be visible.
  panel.emit({ id: 72, tsMs: START + 3000, kind: "ai.turn_started", payload: { sessionId: "session-10", turn: 1 } });
  panel.refresh();
  assert.ok(panel.rows("inflight-rows").some((row) => row.includes("AI 运行")), "a new run shows up");
});
