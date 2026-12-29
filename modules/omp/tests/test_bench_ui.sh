#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
bun - "$repo_root/modules/omp/extensions/bench/render.ts" "$repo_root/modules/omp/extensions/bench/evidence.ts" <<'TS'
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { pathToFileURL } from "node:url";

mock.module("@oh-my-pi/pi-tui", () => ({
  jsx: (kind, props) => ({ kind, props }),
  computed: get => get,
  signal(initial) {
    let value = initial;
    return Object.assign(() => value, { set: next => { value = next; } });
  },
}));
mock.module("@oh-my-pi/pi-tui/text/width", () => ({ wrap: text => [text] }));
const { showDashboard, pinDashboard } = await import(pathToFileURL(process.argv[2]).href);
const { compare } = await import(pathToFileURL(process.argv[3]).href);

function nodes(node) {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  const children = node.props.children;
  return [node, ...nodes(typeof children === "function" ? children() : children)];
}
function screen(node) {
  return nodes(node).map(({ props }) => props.spans?.map(s => s.t).join("") ?? props.text ?? "").filter(Boolean).join("\n");
}
const pause = () => Promise.withResolvers();
async function open(model, size = { cols: 88, rows: 26 }) {
  const ready = pause();
  const events = [];
  let node;
  const result = showDashboard({ hasUI: true, ui: {
    custom: async factory => {
      const done = pause();
      node = factory({ size: () => size }, null, { matches: () => false }, callback => {
        events.push("overlay closed");
        done.resolve(callback);
      });
      ready.resolve();
      return done.promise;
    },
  } }, model, {
    select: ids => events.push(ids),
    exportMarkdown: () => events.push("exported"),
    close: () => events.push("unpinned"),
  });
  await Promise.race([ready.promise, result]);
  return {
    result, events, screen: () => screen(node),
    key: (id, text = id.length === 1 ? id : undefined) => assert.equal(node.props.onKey({ id, text }), true, `key ${id}`),
    paste: text => assert.equal(node.props.onPaste({ text }), true),
    click(label) {
      const control = nodes(node).find(n => n.kind === "button" && label.test(n.props.text));
      assert.ok(control && !control.props.disabled, `enabled button ${label} in:\n${screen(node)}`);
      node.props.onAction(control.props.actions.click);
    },
    tab(label) {
      const tabs = nodes(node).find(n => n.kind === "tabs");
      const tab = tabs.props.items.find(item => label.test(item.label));
      assert.ok(tab, String(label));
      tabs.props.onSelect(tab.id);
    },
  };
}

const mkRun = (id, day, label, metrics) => ({
  id, at: `2026-12-${day}T12:00:00Z`, revision: `abcdef1${day}`, suite: "uat", dataset: "v1", environment: "local", label, metrics,
});

const base = mkRun("run-base", "01", "baseline", [
  { name: "meets", scenario: "r01", unit: "%", direction: "higher", samples: [100, 100, 100] },
  { name: "meets", scenario: "r02", unit: "%", direction: "higher", samples: [100, 100, 100] },
  { name: "latency", scenario: "r01", unit: "ms", direction: "lower", samples: [200, 210, 190, 200, 205, 195, 200] },
  { name: "calls", unit: "calls", direction: "lower", samples: [4, 4, 4] },
]);
const cand = mkRun("run-cand", "02", "prompt-v2", [
  { name: "meets", scenario: "r01", unit: "%", direction: "higher", samples: [100, 100, 100] },
  { name: "meets", scenario: "r02", unit: "%", direction: "higher", samples: [0, 0, 0] },
  { name: "latency", scenario: "r01", unit: "ms", direction: "lower", samples: [120, 110, 115, 125, 120, 118, 122] },
  { name: "calls", unit: "calls", direction: "lower", samples: [4, 4, 4] },
]);
const comp = compare(base, cand);
const model = { title: "uat", history: [cand, base], selected: [base, cand], comparisons: [comp] };

// 1. Diff view shows headline, hides unchanged by default, sorts worse before better, drills into scenarios and samples.
{
  const ui = await open(model);
  const initial = ui.screen();
  assert.match(initial, /1 worse · 1 better · 1 same/);
  assert.match(initial, /▼ worse · meets[\s\S]*▲ better · latency/);
  assert.doesNotMatch(initial, /· same · calls/, "unchanged metrics start collapsed when changes exist");

  // Toggle unchanged metrics visible with 's'.
  ui.key("s");
  assert.match(ui.screen(), /· same · calls/);
  ui.key("s");
  assert.doesNotMatch(ui.screen(), /· same · calls/);

  // Drill into multi-scenario group 'meets' (first row).
  ui.key("enter");
  assert.match(ui.screen(), /meets \(%\) · 2 scenarios: 1 worse \(r02\) · 1 same/);
  assert.match(ui.screen(), /▼ worse · r02/);

  // Drill into sample detail for r02.
  ui.key("enter");
  assert.match(ui.screen(), /samples \[100, 100, 100\]/);
  assert.match(ui.screen(), /samples \[0, 0, 0\]/);

  // Back twice returns to top-level Diff.
  ui.key("backspace");
  assert.match(ui.screen(), /▼ worse · r02/);
  ui.key("backspace");
  assert.match(ui.screen(), /▲ better · latency/);

  // Switch to flat mode with 'g', then filter with '/'.
  ui.key("g");
  assert.match(ui.screen(), /meets \/ r02/);
  ui.key("/");
  ui.paste("latency");
  ui.key("enter");
  assert.match(ui.screen(), /latency/);
  assert.doesNotMatch(ui.screen(), /meets/);

  ui.click(/^Unpin/);
  await ui.result;
  assert.deepEqual(ui.events, ["overlay closed", "unpinned"]);
}

// 2. Runs tab lets user pick baseline (b) + candidate (Space) and compare (Enter).
{
  const ui = await open({ title: "Run history", history: [cand, base], selected: [], comparisons: [] });
  assert.match(ui.screen(), /#1 · prompt-v2/);
  assert.match(ui.screen(), /#2 · baseline/);
  ui.key("space", " ");
  ui.key("down");
  ui.key("b");
  ui.key("enter");
  await ui.result;
  assert.deepEqual(ui.events, ["overlay closed", ["run-base", "run-cand"]]);
}

// 3. Empty state and Export action.
{
  const ui = await open({ title: "Run history", history: [], selected: [], comparisons: [] });
  assert.match(ui.screen(), /No runs recorded yet\. Use \/bench record <file\.json> or \/skill:bench\./);
  ui.click(/^Export/);
  await ui.result;
  assert.deepEqual(ui.events, ["overlay closed", "exported"]);
}

// 4. RPC custom() returning undefined reports unmounted.
{
  const mounted = await showDashboard(
    { hasUI: true, mode: "rpc", ui: { custom: async () => undefined } },
    model,
    { select() {}, exportMarkdown() {}, close() {} },
  );
  assert.equal(mounted, false);
}

// 5. Pinned widget displays headline in both native TUI and RPC modes.
{
  let widget;
  let opened = false;
  await pinDashboard({ hasUI: true, ui: { setWidget(key, factory, options) {
    widget = { key, placement: options.placement, body: factory() };
  } } }, model, () => { opened = true; });
  assert.equal(widget.key, "bench");
  assert.equal(widget.placement, "aboveEditor");
  assert.match(screen(widget.body), /uat · 1 worse · 1 better · 1 same/);
  const action = nodes(widget.body).find(n => n.props.text === "Open Bench").props.actions.click;
  widget.body.props.onAction(action);
  assert.equal(opened, true);

  let rpcWidget;
  await pinDashboard({ hasUI: true, mode: "rpc", ui: { setWidget(key, lines, options) {
    rpcWidget = { key, placement: options.placement, lines };
  } } }, model, () => {});
  assert.deepEqual(rpcWidget, { key: "bench", placement: "aboveEditor", lines: ["Bench · uat · 1 worse · 1 better · 1 same"] });
}

console.log("Bench UI tests passed");
TS
