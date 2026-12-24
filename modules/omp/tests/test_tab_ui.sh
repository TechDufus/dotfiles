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

const {
	showTabDashboard,
	updateTabWidget,
	renderSpawnCard,
	summarizeAudits,
} = await import(pathToFileURL(process.argv[2]).href);

function collectNodes(node: any): any[] {
	if (!node) return [];
	if (Array.isArray(node)) return node.flatMap(collectNodes);
	const children = node.props?.children;
	return [node, ...collectNodes(typeof children === "function" ? children() : children)];
}

function renderScreen(node: any): string {
	return collectNodes(node)
		.map(({ kind, props }) => {
			if (kind === "stats" && Array.isArray(props?.items)) {
				return props.items.map((i: any) => `${i.label}:${i.value}:${i.sub ?? ""}`).join(" | ");
			}
			if (kind === "table" && Array.isArray(props?.rows)) {
				return props.rows.map((r: any) => `ROW:${r.id}`).join("\n");
			}
			if (kind === "badge" && props?.text) return `[${props.text}]`;
			if (kind === "diff" && props?.text) return `DIFF:\n${props.text}`;
			if (kind === "md" && props?.text) return `MD:\n${props.text}`;
			if (kind === "empty") return `EMPTY:${props?.title ?? ""}:${props?.text ?? ""}`;
			const headText = Array.isArray(props?.head) ? props.head.map((s: any) => s.t).join("") : typeof props?.head === "string" ? props.head : "";
			const bodyText = props?.spans?.map((s: any) => s.t).join("") ?? props?.text ?? "";
			return [headText, bodyText].filter(Boolean).join("\n");
		})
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
		ternSessionName: "App",
		agentState: "working",
		agentModel: "GPT-6.3 Astra",
		lastMessage: "Running auth integration tests now.",
		gitBranch: "fix/issue-535-auth",
		headSha: "abcdef123456",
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
		ternSessionName: "App",
		agentState: "idle",
		gitBranch: "feat/merged-pr-88",
		headSha: "123456abcdef",
		dirtyFiles: 0,
		aheadCount: 0,
		behindCount: 0,
		mergeStatus: "merged_pr",
		mergedPr: { number: 88, url: "https://github.com/acme/app/pull/88", headRefName: "feat/merged-pr-88", headRefOid: "123456abcdef" },
		gcEligible: true,
		gcReason: "PR #88 merged upstream",
	},
];

// 1. Summary & native above-editor widget (spinner + badges + quick GC + context menu)
const summary = summarizeAudits(audits);
assert.equal(summary.tone, "accent");
assert.equal(summary.counts.working, 1);
assert.equal(summary.counts.gc, 1);

let pinnedFactory: any;
const widgetEvents: string[] = [];
updateTabWidget(
	{ hasUI: true, ui: { setWidget: (_k: string, body: any) => { pinnedFactory = body; } } } as any,
	"app",
	audits,
	{
		onOpen: view => widgetEvents.push(`open:${view ?? "checkouts"}`),
		onRefresh: () => widgetEvents.push("refresh"),
	},
);
assert.equal(typeof pinnedFactory, "function");
const widgetNode = pinnedFactory();
const widgetKinds = collectNodes(widgetNode).map(n => n.kind);
assert.ok(widgetKinds.includes("spinner"), "working tab should render native orbit spinner");
assert.ok(widgetKinds.includes("badge"), "widget should render native tone badges");
assert.match(renderScreen(widgetNode), /\[1 working\]/);
assert.match(renderScreen(widgetNode), /\[1 ready to gc\]/);
widgetNode.props.onAction("open-gc");
widgetNode.props.onAction("open");
widgetNode.props.onAction("refresh");
assert.deepEqual(widgetEvents, ["open:gc", "open:checkouts", "refresh"]);

// 2. Native transcript spawn card (zero raw Markdown toast)
const spawnCard = renderSpawnCard({
	dryRun: false,
	plan: {
		sourceRoot: "/repo/app",
		repoName: "app",
		caller: { sessionId: 1, sessionName: "App", tabId: 2, paneId: 3 },
		base: { defaultBranch: "main", baseRef: "main", baseSha: "021f42fb1234", updatedLocalDefault: true, fetchedRemote: true, sourceDirty: false, notices: [] },
		checkoutName: "fix-issue-535",
		branch: "fix/issue-535",
		tabLabel: "fix-issue-535 · omp-astra",
		agent: { command: "omp-astra", extraArgs: [], kind: "omp", label: "omp-astra", inherited: true },
		prompt: "Fix auth",
		issueRef: "acme/app#535",
		summary: "acme/app#535",
	},
	lane: {
		id: "lane-1",
		repoRoot: "/repo/app",
		repoName: "app",
		checkoutName: "fix-issue-535",
		checkoutPath: "/checkouts/fix-issue-535",
		branch: "fix/issue-535",
		baseRef: "main",
		baseSha: "021f42fb1234",
		agentLabel: "omp-astra",
		agentCommand: "omp-astra",
		agentKind: "omp",
		mode: "issue",
		issueRef: "acme/app#535",
		summary: "acme/app#535",
		ternSessionId: 1,
		ternSessionName: "App",
		ternTabId: 4,
		ternPaneId: 99,
		createdAt: "2026-12-24T09:00:00Z",
	},
});
const spawnKinds = collectNodes(spawnCard).map(n => n.kind);
assert.equal(spawnCard.kind, "card");
assert.ok(spawnKinds.includes("badge"));
assert.ok(spawnKinds.includes("kv"));
assert.match(renderScreen(spawnCard), /\[omp-astra\]/);
assert.match(renderScreen(spawnCard), /\[main fast-forwarded\]/);

// 3. Fullscreen Tern-native dashboard: stats strip, tabs, table+detail, native diff/md, GC confirm, Help, kbd legend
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
				overlayNode = factory({ size: () => ({ cols: 140, rows: 40 }) }, null, null, () => closed.resolve());
				ready.resolve();
				return closed.promise;
			},
		},
	} as any,
	"app",
	currentRows,
	{
		refresh: async () => currentRows,
		preview: async a => {
			events.push(`preview:${a.checkoutName}`);
			if (a.checkoutName === "issue-535-auth") {
				return {
					kind: "chat",
					messages: [
						{ role: "user", text: "Fix OAuth refresh", tools: [] },
						{
							role: "assistant",
							text: "Running auth integration tests now.",
							tools: [{ name: "bash", title: "Bash", status: "done", target: "bun test auth.test.ts", took: 420 }],
						},
					],
				};
			}
			return { kind: "ansi", text: "\x1b[32m$ git status\x1b[0m\nnothing to commit" };
		},
		focus: async a => { events.push(`focus:${a.checkoutName}`); },
		inspect: async a => { events.push(`inspect:${a.checkoutName}`); return "## Turn 1\nTests are passing."; },
		diff: async a => { events.push(`diff:${a.checkoutName}`); return "diff --git a/auth.ts b/auth.ts\n@@ -1 +1 @@\n-old\n+new\n"; },
		land: async a => { events.push(`land:${a.checkoutName}`); return "Applied"; },
		close: async (a, force) => { events.push(`close:${a.checkoutName}:${force}`); return "Removed"; },
		gc: async apply => {
			events.push(`gc:${apply}`);
			currentRows = currentRows.filter(r => !r.gcEligible);
			return "Swept 1 checkout";
		},
	},
	{ sessionName: "App" },
);

await ready.promise;
await Bun.sleep(15);
assert.equal(overlayNode.props.variant, "bare", "root should be a flat page, not a boxed card");
const initialKinds = collectNodes(overlayNode).map(n => n.kind);
assert.ok(initialKinds.includes("stats"), "should render flat Tern stats strip");
assert.ok(initialKinds.includes("tabs"), "should render underline navigation tabs and segmented filter");
assert.ok(initialKinds.includes("table"), "should render native selectable table");
assert.ok(initialKinds.includes("kv"), "should render compact inline kv strip");
assert.ok(initialKinds.includes("scroll"), "should render live scrollable preview pane");
assert.ok(initialKinds.includes("message"), "should render live OMP chat messages in preview");
assert.ok(initialKinds.includes("tool"), "should render live tool cards in preview");
assert.ok(initialKinds.includes("kbd"), "should render native kbd keycap legend");
assert.match(renderScreen(overlayNode), /ROW:issue-535-auth/);
assert.match(renderScreen(overlayNode), /ROW:merged-pr-88/);
assert.match(renderScreen(overlayNode), /Running auth integration tests now/);

// Moving down to row 1 auto-loads its live ANSI terminal preview!
assert.equal(overlayNode.props.onKey({ key: "ArrowDown" }), true);
await Bun.sleep(15);
assert.ok(collectNodes(overlayNode).some(n => n.kind === "ansi"), "shell/terminal row should render native Tern ansi preview");
// Move back up to row 0 for the rest of the checks
assert.equal(overlayNode.props.onKey({ key: "ArrowUp" }), true);
await Bun.sleep(10);

// Press 'd' to open native diff viewer; Esc returns to checkouts view
assert.equal(overlayNode.props.onKey({ key: "d" }), true);
await Bun.sleep(10);
assert.ok(events.includes("diff:issue-535-auth"));
assert.ok(collectNodes(overlayNode).some(n => n.kind === "diff"), "diff view must use native Tern diff element");
assert.match(renderScreen(overlayNode), /DIFF:[\s\S]*\+new/);
assert.equal(overlayNode.props.onKey({ key: "Escape" }), true);

// Press 't' to open native md output viewer; Esc returns
assert.equal(overlayNode.props.onKey({ key: "t" }), true);
await Bun.sleep(10);
assert.ok(collectNodes(overlayNode).some(n => n.kind === "md"), "output view must use native Tern md element");
assert.match(renderScreen(overlayNode), /MD:[\s\S]*Tests are passing/);
assert.equal(overlayNode.props.onKey({ key: "Escape" }), true);

// Press 'x' on protected checkout arms inline error confirmation without deleting yet; Esc cancels
assert.equal(overlayNode.props.onKey({ key: "x" }), true);
assert.equal(events.some(e => e.startsWith("close:")), false, "first x on protected row must arm confirmation");
assert.match(renderScreen(overlayNode), /Protected checkout/);
assert.equal(overlayNode.props.onKey({ key: "Escape" }), true);

// Switch to Cleanup tab with '2', confirm GC with two 'g' presses
assert.equal(overlayNode.props.onKey({ key: "2" }), true);
assert.match(renderScreen(overlayNode), /ROW:merged-pr-88/);
assert.equal(overlayNode.props.onKey({ key: "g" }), true);
assert.equal(events.includes("gc:true"), false, "first g only arms sweep confirmation");
assert.match(renderScreen(overlayNode), /Confirm Sweep \(1\)/);
assert.equal(overlayNode.props.onKey({ key: "g" }), true);
await Bun.sleep(10);
assert.equal(events.includes("gc:true"), true, "second g runs sweep");

// Back from GC summary, switch to Help with '3', back to Checkouts with '1', focus closes overlay
assert.equal(overlayNode.props.onKey({ key: "Escape" }), true);
assert.equal(overlayNode.props.onKey({ key: "3" }), true);
assert.match(renderScreen(overlayNode), /Spawning Parallel Tabs/);
assert.equal(overlayNode.props.onKey({ key: "1" }), true);
assert.equal(overlayNode.props.onKey({ key: "Enter" }), true);
await runPromise;
assert.equal(events.includes("focus:issue-535-auth"), true);

console.log("tab UI tests passed");
TS
