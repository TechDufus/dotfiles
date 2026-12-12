#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
bun - "$repo_root/modules/omp/extensions/bench/render.ts" <<'TS'
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { pathToFileURL } from "node:url";

// The terminal owns layout and event routing. Run customer interactions at the
// retained TSP boundary without requiring an OMP binary or an active session.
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
      const result = pause();
      node = factory({ size: () => size }, null, { matches: () => false }, callback => {
        events.push("overlay closed");
        result.resolve(callback);
      });
      ready.resolve();
      return result.promise;
    },
  } }, model, {
    select: ids => events.push(ids), exportMarkdown: () => events.push("exported"), close: () => events.push("unpinned"),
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
      const tab = tabs.props.items.find(item => item.label === label);
      assert.ok(tab, label);
      tabs.props.onSelect(tab.id);
    },
  };
}

const blank = { history: [], selected: [], comparisons: [] };
const table = {
  ...blank, title: "Arbitrary results", table: {
    columns: ["Scenario", "Memory (MiB)", "Passed", "Notes"],
    rows: [["small", 2, true, null], ["wide", 12, false, "rare-event"], ["negative", -4, true, "lab"], ["unknown", null, true, "none"]],
  },
};
{
  const ui = await open(table);
  ui.click(/^Bars/);
  assert.match(ui.screen(), /small[\s\S]*│█[\s\S]*wide[\s\S]*│█[\s\S]*negative[\s\S]*█│[\s\S]*-4/, "signed bars preserve original row labels and direction");
  ui.key("v");
  ui.click(/^Memory \(MiB\)/);
  assert.match(ui.screen(), /Row 3[\s\S]*-4[\s\S]*Row 1[\s\S]*\b2\b[\s\S]*Row 2[\s\S]*\b12\b[\s\S]*Row 4/);
  ui.key("s");
  assert.match(ui.screen(), /Row 2[\s\S]*\b12\b[\s\S]*Row 1[\s\S]*\b2\b[\s\S]*Row 3[\s\S]*-4[\s\S]*Row 4/, "reverse numeric order still keeps absent values last");
  ui.key("escape");
  await ui.result;
  assert.deepEqual(ui.events, ["overlay closed"], "Escape leaves the pinned dashboard alone");
}
{
  const ui = await open(table, { cols: 32, rows: 21 });
  ui.key("pageDown");
  assert.match(ui.screen(), /\bunknown\b/);
  assert.doesNotMatch(ui.screen(), /\bsmall\b/);
  ui.key("pageUp");
  ui.key("/");
  ui.paste("RARE-EVENT");
  ui.key("enter");
  assert.match(ui.screen(), /\bwide\b/);
  assert.doesNotMatch(ui.screen(), /\bsmall\b|\bnegative\b/);
  ui.key("right");
  assert.match(ui.screen(), /\b12\b/, "horizontal navigation reaches a hidden numeric column");
  ui.key("enter");
  assert.match(ui.screen(), /Passed: false/);
  assert.match(ui.screen(), /Notes: rare-event/, "row details expose columns beyond the narrow viewport");
  ui.click(/^Export$/);
  await ui.result;
  assert.deepEqual(ui.events, ["overlay closed", "exported"]);
}

const latency = (samples, name = "Latency", scenario = "cold") => ({ name, scenario, unit: "ms", direction: "lower", samples, minDelta: 1 });
const run = (id, day, samples, extra = {}) => ({
  id, at: `2026-12-${day}T00:00:00Z`, revision: `rev-${id}`, suite: "parse", dataset: "synthetic", environment: "local",
  metrics: [latency(samples)], ...extra,
});
const baseline = run("original", "01", [10, 10, 10, 10]);
const faster = run("tuned", "02", [2, 4, 6, 8]);
const slower = run("newest", "03", [12, 14, 16, 18]);
const different = run("other-machine", "04", [1000], { environment: "remote" });
const comparison = (candidate, after, delta, pct, outcome) => ({ baseline, candidate, outcome, differences: [{
  name: "Latency", scenario: "cold", unit: "ms", before: 10, after, delta, percent: pct, outcome, reason: "All samples changed by more than noise.",
}] });
const measurements = {
  ...blank, title: "Parser experiments", history: [different, slower, faster, baseline], selected: [baseline, faster, slower],
  comparisons: [comparison(faster, 5, -5, -50, "improved"), comparison(slower, 15, 5, 50, "regressed")],
};
{
  const ui = await open(measurements);
  assert.match(ui.screen(), /improved · -5 ms · -50%[\s\S]*█│[\s\S]*regressed · \+5 ms · \+50%[\s\S]*│█/, "opposite changes are plotted on opposite sides of zero");
  ui.key("down");
  ui.key("enter");
  assert.match(ui.screen(), /All samples changed by more than noise\./);
  assert.match(ui.screen(), /Baseline: original[\s\S]*4 samples[\s\S]*Candidate: newest[\s\S]*4 samples/);
  ui.key("backspace");
  ui.click(/^Grouped bars/);
  assert.match(ui.screen(), /original · baseline[\s\S]*10 ms · n=4[\s\S]*tuned · candidate[\s\S]*5 ms · n=4/);
  ui.key("2");
  assert.match(ui.screen(), /2026-12-03[\s\S]*newest[\s\S]*15 ms[\s\S]*2026-12-02[\s\S]*tuned[\s\S]*5 ms/);
  assert.doesNotMatch(ui.screen(), /other-machine|1000/, "a trend never silently mixes benchmark contexts");
  ui.key("m");
  ui.key("/");
  ui.paste("remote");
  ui.key("enter");
  ui.key("enter");
  assert.match(ui.screen(), /other-machine[\s\S]*1000 ms · n=1/);
  assert.doesNotMatch(ui.screen(), /tuned|newest/);
  ui.tab("Distribution");
  assert.match(ui.screen(), /tuned[\s\S]*n=4 · p50 5[\s\S]*p90 7\.4 · p95 7\.7 ms/);
  ui.tab("Data");
  ui.key("right");
  ui.key("right");
  ui.key("s");
  assert.match(ui.screen(), /Row 5[\s\S]*\b2\b/, "raw sample view exposes recorded values rather than medians");
  ui.click(/^Unpin$/);
  await ui.result;
  assert.deepEqual(ui.events, ["overlay closed", "unpinned"]);
}
{
  const ui = await open({ ...measurements, selected: [], comparisons: [] });
  ui.click(/\+ newest$/);
  ui.key("down");
  ui.key("space", " ");
  ui.key("down");
  ui.key("b");
  ui.key("enter");
  await ui.result;
  assert.deepEqual(ui.events, ["overlay closed", ["original", "newest", "tuned"]], "chosen baseline is first and candidates retain selection order");
}
{
  const ui = await open({ ...blank, title: "Run history" });
  assert.match(ui.screen(), /No runs recorded yet\. Use \/bench visualize <file>, \/bench record <file\.json>, \/bench setup, or \/skill:bench\./);
  ui.key("escape");
  assert.equal(await ui.result, true);
}
{
  const mounted = await showDashboard(
    { hasUI: true, mode: "rpc", ui: { custom: async () => undefined } },
    measurements,
    { select() {}, exportMarkdown() {}, close() {} },
  );
  assert.equal(mounted, false, "unmounted RPC custom() must report false");
}
{
  let widget;
  let opened = false;
  await pinDashboard({ hasUI: true, ui: { setWidget(key, factory, options) {
    widget = { key, placement: options.placement, body: factory() };
  } } }, measurements, () => { opened = true; });
  assert.equal(widget.key, "bench");
  assert.equal(widget.placement, "aboveEditor");
  assert.match(screen(widget.body), /Parser experiments · 1 regression/);
  const action = nodes(widget.body).find(n => n.props.text === "Open Bench").props.actions.click;
  widget.body.props.onAction(action);
  assert.equal(opened, true);

  let rpcWidget;
  await pinDashboard({ hasUI: true, mode: "rpc", ui: { setWidget(key, lines, options) {
    rpcWidget = { key, placement: options.placement, lines };
  } } }, measurements, () => {});
  assert.deepEqual(rpcWidget, { key: "bench", placement: "aboveEditor", lines: ["Bench · Parser experiments · 1 regression"] });
}
TS
