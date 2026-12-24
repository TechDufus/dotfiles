#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
bun --no-install - "$repo_root/modules/omp/extensions/tab/render.ts" <<'TS'
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { pathToFileURL } from "node:url";

mock.module("@oh-my-pi/pi-tui", () => ({
	jsx: (kind: string, props: Record<string, unknown>) => ({ kind, props }),
	signal<T>(initial: T) {
		let value = initial;
		return Object.assign(() => value, { set: (next: T) => { value = next; } });
	},
}));

const { showTabDashboard, updateTabWidget, summarizeAudits } = await import(pathToFileURL(process.argv[2]).href);

function collectNodes(node: any): any[] {
	if (!node) return [];
	if (Array.isArray(node)) return node.flatMap(collectNodes);
	const children = node.props?.children;
	return [node, ...collectNodes(typeof children === "function" ? children() : children)];
}

function renderScreen(node: any): string {
	return collectNodes(node)
		.map(({ props }) => props?.spans?.map((s: any) => s.t).join("") ?? props?.text ?? "")
		.filter(Boolean)
		.join("\n");
}

const audits = [
	{
		checkoutName: "issue-535-auth",
		checkoutPath: "/checkouts/issue-535-auth",
		source: "/repo/app",
		ovnfsDirty: true,
		ternPaneId: 101,
		agentState: "working",
		agentModel: "GPT-6.3 Astra",
		gitBranch: "fix/issue-535-auth",
		dirtyFiles: 2,
		aheadCount: 1,
		behindCount: 0,
		mergeStatus: "active",
		gcEligible: false,
		gcReason: "Active agent (working)",
	},
	{
		checkoutName: "merged-pr-88",
		checkoutPath: "/checkouts/merged-pr-88",
		source: "/repo/app",
		ovnfsDirty: true,
		ternPaneId: 102,
		agentState: "idle",
		gitBranch: "feat/merged-pr-88",
		dirtyFiles: 0,
		aheadCount: 0,
		behindCount: 0,
		mergeStatus: "merged_pr",
		gcEligible: true,
		gcReason: "PR #88 merged upstream",
	},
];

// 1. Summary & widget rendering
const summary = summarizeAudits(audits);
assert.equal(summary.tone, "accent");
assert.match(summary.text, /1 working/);
assert.match(summary.text, /1 merged\/gc/);

let pinnedFactory: any;
let widgetOpened = false;
updateTabWidget(
	{ hasUI: true, ui: { setWidget: (_k: string, body: any) => { pinnedFactory = body; } } } as any,
	"app",
	audits,
	() => { widgetOpened = true; },
);
assert.equal(typeof pinnedFactory, "function");
const widgetNode = pinnedFactory();
assert.match(renderScreen(widgetNode), /Tabs · app/);
widgetNode.props.onAction("open");
assert.equal(widgetOpened, true);

// 2. Interactive dashboard: navigation, diff preview, guarded GC double-confirm, focus
let currentRows = [...audits];
const events: string[] = [];
let overlayNode: any;
const ready = Promise.withResolvers<void>();
const closed = Promise.withResolvers<void>();

const runPromise = showTabDashboard(
	{
		hasUI: true,
		ui: {
			custom: async (factory: any) => {
				overlayNode = factory({}, null, null, () => closed.resolve());
				ready.resolve();
				return closed.promise;
			},
		},
	} as any,
	"app",
	currentRows,
	{
		refresh: async () => currentRows,
		focus: async a => { events.push(`focus:${a.checkoutName}`); },
		inspect: async a => { events.push(`inspect:${a.checkoutName}`); return "Agent output line"; },
		diff: async a => { events.push(`diff:${a.checkoutName}`); return "+added line"; },
		land: async a => { events.push(`land:${a.checkoutName}`); return "Applied"; },
		close: async (a, force) => { events.push(`close:${a.checkoutName}:${force}`); return "Removed"; },
		gc: async apply => {
			events.push(`gc:${apply}`);
			currentRows = currentRows.filter(r => !r.gcEligible);
			return "Swept 1 checkout";
		},
	},
);

await ready.promise;
assert.match(renderScreen(overlayNode), /issue-535-auth/);
assert.match(renderScreen(overlayNode), /merged-pr-88/);

// Press 'd' to inspect diff on row 0, then Esc returns from detail view without closing overlay
assert.equal(overlayNode.props.onKey({ key: "d" }), true);
await Bun.sleep(10);
assert.deepEqual(events, ["diff:issue-535-auth"]);
assert.match(renderScreen(overlayNode), /\+added line/);
assert.equal(overlayNode.props.onKey({ key: "Escape" }), true);
assert.match(renderScreen(overlayNode), /merged-pr-88/);

// First 'g' asks for confirmation; second 'g' actually runs GC
assert.equal(overlayNode.props.onKey({ key: "g" }), true);
assert.equal(events.includes("gc:true"), false, "first g must only arm confirmation");
assert.match(renderScreen(overlayNode), /Confirm GC \(1\)/);
assert.equal(overlayNode.props.onKey({ key: "g" }), true);
await Bun.sleep(10);
assert.equal(events.includes("gc:true"), true, "second g executes gc");
assert.match(renderScreen(overlayNode), /Swept 1 checkout/);

// Back out of GC summary, then focus row 0 closes overlay
assert.equal(overlayNode.props.onKey({ key: "Escape" }), true);
assert.equal(overlayNode.props.onKey({ key: "f" }), true);
await runPromise;
assert.equal(events.includes("focus:issue-535-auth"), true);

console.log("tab UI tests passed");
TS
