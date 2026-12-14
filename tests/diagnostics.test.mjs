// The three diagnostic surfaces added after 0.3.0:
//   1. Self-check strip (collapsed numbers, expanded popover with a verdict).
//   2. Pairing table (started vs finished per family).
//   3. Connection filter on the stream view.
//
// Each test pins the behaviour that makes a "0" explainable.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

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
    element: (id) => document.getElementById(id),
    click: (id) => document.getElementById(id).click(),
    refresh: () => document.querySelector('.tabs [data-view="analysis"]').click(),
    advance: (ms) => {
      clock += ms;
    },
    close: () => window.happyDOM.close(),
  };
}

test("an empty panel opens the strip and says the count starts now", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.click("diag-toggle");

  assert.equal(panel.element("diag-pop").hidden, false);
  assert.match(panel.text("diag-summary"), /已收 0 事件/);
  assert.match(panel.text("diag-arrivals"), /未收到/);
  assert.match(panel.text("diag-hint"), /面板刚打开/);
});

test("a category that never arrives is named instead of staying a bare 0", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit({
    id: 1,
    tsMs: START,
    kind: "connection.opened",
    connectionId: "c1",
    database: "db",
    payload: { reason: "on_demand", dbType: "sqlite", durationMs: 4 },
  });
  panel.advance(61_000);
  panel.refresh();
  panel.click("diag-toggle");

  // Connections arrived, queries did not: the hint must name queries and
  // mention the paths that are currently not observed.
  assert.match(panel.text("diag-hint"), /查询/);
  assert.match(panel.text("diag-hint"), /手动事务/);
  assert.equal(panel.element("diag-dot").dataset.tone, "warn");
});

test("pairing counts starts against finishes and flags the difference", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  for (const [index, executionId] of ["a", "b", "c"].entries()) {
    panel.emit({
      id: 10 + index,
      tsMs: START + index,
      kind: "query.started",
      connectionId: "c1",
      database: "db",
      payload: { executionId, sql: "select 1" },
    });
  }
  for (const [index, executionId] of ["a", "b"].entries()) {
    panel.emit({
      id: 20 + index,
      tsMs: START + 1000 + index,
      kind: "query.finished",
      connectionId: "c1",
      database: "db",
      payload: { executionId, status: "ok", durationMs: 5, sql: "select 1" },
    });
  }
  panel.refresh();

  const pairing = panel.text("pair-rows");
  // 2 of 3 closed: the two counts and the amber note must both be visible.
  assert.match(pairing, /3/);
  assert.match(pairing, /67%/);
  assert.match(pairing, /1 条未见结束/);
});

test("the connection filter narrows the stream and restores it", async (t) => {
  const panel = await openPanel();
  t.after(panel.close);
  panel.emit(
    {
      id: 1,
      tsMs: START,
      kind: "connection.opened",
      connectionId: "conn-a",
      database: "alpha",
      payload: { reason: "on_demand", dbType: "sqlite", durationMs: 3 },
    },
    {
      id: 2,
      tsMs: START + 1,
      kind: "connection.opened",
      connectionId: "conn-b",
      database: "beta",
      payload: { reason: "on_demand", dbType: "sqlite", durationMs: 4 },
    },
  );
  panel.document.querySelector('.tabs [data-view="stream"]').click();
  assert.equal(panel.element("stream-rows").children.length, 2);

  panel.click("conn-trigger");
  const option = panel.element("conn-menu").querySelector('[data-connection="conn-a"]');
  assert.ok(option, panel.text("conn-menu"));
  option.click();

  assert.equal(panel.element("stream-rows").children.length, 1);
  assert.match(panel.text("conn-label"), /conn-a/);

  panel.click("conn-trigger");
  panel.element("conn-menu").querySelector('[data-connection=""]').click();
  assert.equal(panel.element("stream-rows").children.length, 2);
});
