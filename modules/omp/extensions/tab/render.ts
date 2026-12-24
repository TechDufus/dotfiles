import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { CheckoutAudit, SessionPreview, SpawnOutcome } from "./types";

type Node = UiNode;
type Span = { t: string; s?: string; fx?: "pulse" | "shimmer" };
type Key = { id?: string; key?: string; raw?: string; text?: string; kind?: string; ctrl?: boolean; alt?: boolean; meta?: boolean; shift?: boolean };
type UiSize = { cols?: number; columns?: number; rows?: number };
type TuiLike = { size?: () => UiSize; requestRender?: () => void };

export type DashboardView = "checkouts" | "gc" | "help";
export type CheckoutFilter = "all" | "live" | "unmerged" | "gc" | "orphans";

const VIEWS: readonly DashboardView[] = ["checkouts", "gc", "help"];
const WIDGET_KEY = "tab";
const CONTROLS = /[\p{Cc}\p{Bidi_Control}]/gu;
const clean = (value: string): string => value.replace(CONTROLS, " ").trim();
const span = (t: string, s?: string): Span => ({ t: clean(t), ...(s ? { s } : {}) });
const spans = (t: string, s?: string): Span[] => [span(t, s)];

export interface DashboardOptions {
	initialView?: DashboardView;
	initialSelect?: string;
	initialDetail?: { mode: "read" | "diff"; checkoutName: string; body: string };
	sessionName?: string;
	githubNote?: string;
}

export interface DashboardCallbacks {
	refresh(): Promise<CheckoutAudit[]>;
	preview?(audit: CheckoutAudit): Promise<SessionPreview>;
	focus(audit: CheckoutAudit): Promise<void>;
	inspect(audit: CheckoutAudit): Promise<string>;
	diff(audit: CheckoutAudit): Promise<string>;
	land(audit: CheckoutAudit): Promise<string>;
	close(audit: CheckoutAudit, force: boolean): Promise<string>;
	gc(apply: boolean): Promise<string>;
}

export interface WidgetCallbacks {
	onOpen(view?: DashboardView): void;
	onRefresh(): void;
}

export function summarizeAudits(audits: CheckoutAudit[]): {
	text: string;
	tone: "accent" | "warning" | "success" | "muted";
	counts: {
		total: number;
		live: number;
		orphans: number;
		working: number;
		waiting: number;
		idle: number;
		dirty: number;
		unmerged: number;
		gc: number;
		merged: number;
		empty: number;
	};
} {
	let live = 0;
	let orphans = 0;
	let working = 0;
	let waiting = 0;
	let idle = 0;
	let dirty = 0;
	let unmerged = 0;
	let gc = 0;
	let merged = 0;
	let empty = 0;

	for (const a of audits) {
		if (a.ternPaneId !== undefined) live++;
		else orphans++;
		if (a.agentState === "working") working++;
		else if (a.agentState === "waiting_input") waiting++;
		else if (a.agentState === "idle" || a.agentState === "shell") idle++;
		if (a.dirtyFiles > 0) dirty++;
		if (a.mergeStatus === "unmerged") unmerged++;
		if (a.gcEligible) gc++;
		if (a.mergeStatus === "merged_git" || a.mergeStatus === "merged_pr") merged++;
		if (a.mergeStatus === "empty") empty++;
	}

	const parts: string[] = [];
	if (waiting > 0) parts.push(`${waiting} waiting`);
	if (working > 0) parts.push(`${working} working`);
	if (idle > 0) parts.push(`${idle} idle`);
	if (gc > 0) parts.push(`${gc} ready to gc`);
	if (parts.length === 0) parts.push(`${audits.length} checkout${audits.length === 1 ? "" : "s"}`);

	const tone = waiting > 0 ? "warning" : working > 0 ? "accent" : gc > 0 ? "success" : "muted";
	return {
		text: parts.join(" · "),
		tone,
		counts: { total: audits.length, live, orphans, working, waiting, idle, dirty, unmerged, gc, merged, empty },
	};
}

function agentStateTone(audit: CheckoutAudit): string {
	switch (audit.agentState) {
		case "waiting_input": return "warning";
		case "working": return "accent";
		case "idle": return "muted";
		case "shell": return "info";
		case "exited": return "muted";
		case "orphan": return audit.gcEligible ? "success" : "warning";
	}
}

function agentStateLabel(audit: CheckoutAudit): string {
	switch (audit.agentState) {
		case "waiting_input": return "waiting";
		case "working": return "working";
		case "idle": return "idle";
		case "shell": return "shell";
		case "exited": return "exited";
		case "orphan": return "orphan";
	}
}

function mergeBadge(audit: CheckoutAudit): { text: string; tone: string } {
	switch (audit.mergeStatus) {
		case "merged_pr":
			return { text: audit.mergedPr ? `PR #${audit.mergedPr.number} merged` : "PR merged", tone: "success" };
		case "merged_git":
			return { text: "merged", tone: "success" };
		case "empty":
			return { text: "empty", tone: "success" };
		case "dirty":
			return { text: `${audit.dirtyFiles} dirty`, tone: "warning" };
		case "unmerged":
			return { text: `+${audit.aheadCount} ahead`, tone: "info" };
		case "active":
			return { text: audit.gcReason === "Current invoking tab" ? "current" : "live", tone: audit.agentState === "waiting_input" ? "warning" : "accent" };
		default:
			return { text: "check", tone: "muted" };
	}
}

function changesSpans(audit: CheckoutAudit): Span[] {
	const out: Span[] = [];
	if (audit.dirtyFiles > 0) {
		out.push({ t: `${audit.dirtyFiles} dirty`, s: "warning" });
	}
	if (audit.aheadCount > 0) {
		if (out.length) out.push({ t: " · ", s: "dim" });
		out.push({ t: `+${audit.aheadCount}`, s: "info" });
	}
	if (audit.behindCount > 0) {
		if (out.length) out.push({ t: " ", s: "dim" });
		out.push({ t: `-${audit.behindCount}`, s: "muted" });
	}
	if (out.length === 0) {
		out.push({ t: "clean", s: "muted" });
	}
	return out;
}

function filterAudits(audits: CheckoutAudit[], filter: CheckoutFilter): CheckoutAudit[] {
	switch (filter) {
		case "live": return audits.filter(a => a.ternPaneId !== undefined);
		case "unmerged": return audits.filter(a => a.dirtyFiles > 0 || a.mergeStatus === "unmerged");
		case "gc": return audits.filter(a => a.gcEligible);
		case "orphans": return audits.filter(a => a.ternPaneId === undefined);
		default: return audits;
	}
}

function kbdHint(keys: string[], label: string, keyId: string): Node {
	return jsx("row", {
		gap: "xs",
		align: "center",
		children: [
			jsx("kbd", { keys }),
			jsx("text", { spans: [{ t: label, s: "dim" }] }),
		],
	}, keyId);
}

// --- 1. Above-Editor Dock Widget ---

export function updateTabWidget(
	ctx: ExtensionContext,
	repoName: string,
	audits: CheckoutAudit[],
	callbacks: WidgetCallbacks | (() => void),
): void {
	if (!ctx.hasUI) return;
	if (audits.length === 0) {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}
	const cb: WidgetCallbacks = typeof callbacks === "function"
		? { onOpen: () => callbacks(), onRefresh: () => {} }
		: callbacks;
	const sum = summarizeAudits(audits);
	if ("mode" in ctx && ctx.mode === "rpc") {
		ctx.ui.setWidget(WIDGET_KEY, [`Tabs (${clean(repoName)}) · ${sum.text}`], { placement: "aboveEditor" });
		return;
	}

	const leftNodes: Node[] = [
		sum.counts.working > 0
			? jsx("spinner", { style: "orbit", tone: "accent", aria: "Agents working", shrink: 0 })
			: jsx("text", { spans: [{ t: "●", s: `${sum.tone} strong` }], shrink: 0 }),
		jsx("text", {
			spans: [
				{ t: "Tabs", s: "strong" },
				{ t: ` · ${clean(repoName)}`, s: "muted" },
			],
			shrink: 0,
		}),
	];

	if (sum.counts.waiting > 0) {
		leftNodes.push(jsx("badge", { text: `${sum.counts.waiting} waiting`, tone: "warning", shrink: 0 }));
	}
	if (sum.counts.working > 0) {
		leftNodes.push(jsx("badge", { text: `${sum.counts.working} working`, tone: "accent", shrink: 0 }));
	}
	if (sum.counts.idle > 0) {
		leftNodes.push(jsx("badge", { text: `${sum.counts.idle} idle`, tone: "muted", shrink: 0 }));
	}
	if (sum.counts.gc > 0) {
		leftNodes.push(jsx("badge", { text: `${sum.counts.gc} ready to gc`, tone: "success", shrink: 0 }));
	}
	if (sum.counts.waiting === 0 && sum.counts.working === 0 && sum.counts.idle === 0 && sum.counts.gc === 0) {
		leftNodes.push(jsx("badge", { text: `${sum.counts.total} checkout${sum.counts.total === 1 ? "" : "s"}`, tone: "muted", shrink: 0 }));
	}

	const rightButtons: Node[] = [];
	if (sum.counts.gc > 0) {
		rightButtons.push(jsx("button", {
			role: "omp.btn",
			size: "sm",
			variant: "quiet",
			icon: "trash",
			text: `GC (${sum.counts.gc})`,
			actions: { click: "open-gc" },
		}, "widget-gc"));
	}
	rightButtons.push(jsx("button", {
		role: "omp.btn",
		size: "sm",
		variant: "quiet",
		icon: "tabs-v",
		text: "Open /tab",
		actions: { click: "open" },
	}, "widget-open"));

	const menu = [
		{ id: "open", label: "Open /tab dashboard", icon: "tabs-v" },
		...(sum.counts.gc > 0 ? [{ id: "open-gc", label: `Review ${sum.counts.gc} GC-ready checkout(s)`, icon: "trash" }] : []),
		"-",
		{ id: "refresh", label: "Refresh checkouts", icon: "repeat" },
	];

	ctx.ui.setWidget(WIDGET_KEY, () => jsx("card", {
		role: "omp.widget.tab",
		variant: "bare",
		tone: sum.tone,
		actions: { click: "open", menu },
		onAction: (id: string) => {
			if (id === "open") cb.onOpen("checkouts");
			else if (id === "open-gc") cb.onOpen("gc");
			else if (id === "refresh") cb.onRefresh();
		},
		children: jsx("row", {
			gap: "sm",
			align: "center",
			justify: "between",
			children: [
				jsx("row", { gap: "xs", align: "center", wrap: true, grow: 1, shrink: 1, basis: 0, children: leftNodes }),
				jsx("buttons", { variant: "toolbar", shrink: 0, children: rightButtons }),
			],
		}),
	}, "tab-widget"), { placement: "aboveEditor" });
}

export function clearTabWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, undefined);
}

// --- 2. Native Transcript Card for Spawned Tabs ---

export function renderSpawnCard(outcome: SpawnOutcome, expanded = false): Node {
	const { plan, dryRun, lane } = outcome;
	const tone = dryRun ? "muted" : "accent";
	const badges: Node[] = [
		jsx("badge", { text: plan.agent.label, tone: dryRun ? "muted" : "accent", shrink: 0 }),
		jsx("badge", { text: plan.issueRef ?? plan.mode, tone: "info", shrink: 0 }),
		jsx("badge", { text: `${plan.base.baseRef} @ ${plan.base.baseSha.slice(0, 7)}`, tone: "neutral", shrink: 0 }),
	];
	if (plan.base.updatedLocalDefault) {
		badges.push(jsx("badge", { text: `${plan.base.defaultBranch} fast-forwarded`, tone: "success", shrink: 0 }));
	}

	const kvItems: Array<{ k: string; v: Span[] }> = [
		{ k: "session", v: [span(plan.caller.sessionName, "strong")] },
		{ k: "branch", v: [span(plan.branch, "mono")] },
		{ k: "checkout", v: [span(lane?.checkoutName ?? plan.checkoutName, "mono")] },
	];
	if (lane) {
		kvItems.push({ k: "pane", v: [span(String(lane.ternPaneId), "mono")] });
	}

	const body: Node[] = [
		jsx("row", { gap: "xs", align: "center", wrap: true, children: badges }),
		jsx("kv", { layout: expanded ? "grid" : "inline", items: kvItems }),
	];
	if (plan.base.notices.length > 0) {
		body.push(jsx("text", {
			spans: [{ t: clean(plan.base.notices.join(" · ")), s: "muted" }],
			truncate: "end",
		}));
	}
	if (expanded && dryRun) {
		body.push(jsx("section", {
			head: spans("Prompt preview", "strong"),
			children: jsx("md", { text: plan.prompt.slice(0, 2000) }),
		}));
	}

	return jsx("card", {
		role: "omp.tab.spawn",
		tone,
		icon: dryRun ? "info" : "tabs-v",
		head: spans(dryRun ? "Dry-run · Tern tab" : "Spawned Tern tab", "strong"),
		meta: clean(plan.summary.slice(0, 72)),
		collapsible: true,
		collapsed: false,
		children: jsx("col", { gap: "xs", children: body }),
	}, `tab-spawn-${lane?.id ?? plan.checkoutName}`);
}

// --- 3. Native Tern Fullscreen Dashboard ---

const HELP_SECTIONS: ReadonlyArray<{ title: string; entries: ReadonlyArray<{ k: string; v: string }> }> = [
	{
		title: "Spawning Parallel Tabs",
		entries: [
			{ k: "/tab task [opts] -- <task>", v: "Open a shell tab in the current Tern session backed by a fresh ovnfs checkout off latest main" },
			{ k: "/tab <exact task>", v: "Shortcut for /tab task -- <exact task>" },
			{ k: "/tab issue <123|#123|URL>", v: "Spawn a checkout + tab with an untrusted issue:// reference and label-derived branch" },
			{ k: "/tab context [-- <extra>]", v: "Hand off current session summary and recent turns into a fresh tab + checkout" },
		],
	},
	{
		title: "Coordinating & Cleanup",
		entries: [
			{ k: "/tab  or  /tab ls", v: "Open this dashboard joining live Tern tabs and all ovnfs checkouts for the repo" },
			{ k: "/tab focus <name>", v: "Focus a checkout's Tern tab" },
			{ k: "/tab read <name> [--diff]", v: "Inspect an agent's transcript/output or its unified ovnfs diff" },
			{ k: "/tab wait <name>", v: "Wait until a child agent reaches idle or waiting_input" },
			{ k: "/tab land <name>", v: "Merge an ovnfs checkout's source changes back into the source repository" },
			{ k: "/tab gc [--apply]", v: "Audit or sweep checkouts proven merged upstream (Git ancestry or merged PR SHA) or empty orphans" },
			{ k: "/tab close <name> [--force]", v: "Guarded removal of one checkout and its Tern tab" },
		],
	},
	{
		title: "Spawn Flags",
		entries: [
			{ k: "--agent <cmd>", v: "Launcher CLI (default: inherit invoking omp-* overlays; e.g. omp-astra, omp-sol, agy, claude, codex)" },
			{ k: "--branch <name> / --base <ref>", v: "Override branch name or starting Git commit/ref" },
			{ k: "--model <sel[:eff]> / --thinking", v: "Model selector and optional thinking level" },
			{ k: "--fetch / --no-fetch", v: "Force or skip origin default-branch freshness fetch" },
			{ k: "--shell / --dry-run", v: "Open a checkout shell without an agent, or preview without mutating" },
		],
	},
];

export async function showTabDashboard(
	ctx: ExtensionContext,
	repoName: string,
	initialAudits: CheckoutAudit[],
	callbacks: DashboardCallbacks,
	options: DashboardOptions = {},
): Promise<boolean> {
	if (!ctx.hasUI || ("mode" in ctx && ctx.mode === "rpc")) return false;
	let mounted = false;

	await ctx.ui.custom<void>((tuiRaw, _theme, _kb, done) => {
		mounted = true;
		const tui = tuiRaw as TuiLike | undefined;
		const rows = signal<CheckoutAudit[]>(initialAudits);
		const view = signal<DashboardView>(options.initialView ?? "checkouts");
		const filter = signal<CheckoutFilter>("all");
		const initialSelectedName = options.initialSelect
			?? options.initialDetail?.checkoutName
			?? initialAudits[0]?.checkoutName
			?? "";
		const selectedName = signal<string>(initialSelectedName);
		const busy = signal(false);
		const busyLabel = signal<string>("");
		const notice = signal<{ text: string; tone: "info" | "success" | "warning" | "error" } | null>(null);
		const detail = signal<{ mode: "read" | "diff" | "gc"; title: string; checkoutName?: string; body: string } | null>(
			options.initialDetail
				? {
					mode: options.initialDetail.mode,
					title: options.initialDetail.mode === "diff"
						? `ovnfs diff · ${options.initialDetail.checkoutName}`
						: `Output · ${options.initialDetail.checkoutName}`,
					checkoutName: options.initialDetail.checkoutName,
					body: options.initialDetail.body,
				}
				: null,
		);
		const confirmGc = signal(false);
		const confirmForceClose = signal<string | null>(null);
		const previews = signal<Record<string, SessionPreview>>({});
		const previewLoading = signal<string | null>(null);
		let previewSeq = 0;

		const loadPreviewFor = (audit: CheckoutAudit | undefined, force = false) => {
			if (!audit || !callbacks.preview) return;
			const key = audit.checkoutName;
			if (!force && previews()[key]) return;
			const seq = ++previewSeq;
			previewLoading.set(key);
			void callbacks.preview(audit)
				.then(result => {
					if (seq !== previewSeq && selectedName() !== key) return;
					previews.set({ ...previews(), [key]: result });
				})
				.catch(() => {
					previews.set({ ...previews(), [key]: { kind: "empty", reason: "Preview unavailable." } });
				})
				.finally(() => {
					if (previewLoading() === key) previewLoading.set(null);
					tui?.requestRender?.();
				});
		};

		const selectCheckout = (name: string) => {
			selectedName.set(name);
			confirmForceClose.set(null);
			loadPreviewFor(rows().find(a => a.checkoutName === name));
		};

		const visibleRows = (): CheckoutAudit[] => filterAudits(rows(), filter());

		const currentAudit = (): CheckoutAudit | undefined => {
			const list = visibleRows();
			if (list.length === 0) return undefined;
			return list.find(a => a.checkoutName === selectedName()) ?? list[0];
		};

		// Kick off initial preview for the initially selected row immediately on mount.
		loadPreviewFor(currentAudit());

		const selectByDelta = (delta: -1 | 1) => {
			const list = visibleRows();
			if (list.length === 0) return;
			const curIdx = Math.max(0, list.findIndex(a => a.checkoutName === selectedName()));
			const nextIdx = Math.max(0, Math.min(list.length - 1, curIdx + delta));
			selectCheckout(list[nextIdx].checkoutName);
		};

		const runBusy = async (label: string, fn: () => Promise<void>) => {
			if (busy()) return;
			busy.set(true);
			busyLabel.set(label);
			notice.set(null);
			try {
				await fn();
			} catch (err) {
				notice.set({ text: err instanceof Error ? err.message : String(err), tone: "error" });
			} finally {
				busy.set(false);
				busyLabel.set("");
				tui?.requestRender?.();
			}
		};

		const refreshRows = async (msg?: string) => {
			const fresh = await callbacks.refresh();
			rows.set(fresh);
			previews.set({});
			if (!fresh.some(a => a.checkoutName === selectedName())) {
				selectedName.set(fresh[0]?.checkoutName ?? "");
			}
			loadPreviewFor(fresh.find(a => a.checkoutName === selectedName()) ?? fresh[0], true);
			if (msg) notice.set({ text: msg, tone: "success" });
		};

		const focusTarget = (target: CheckoutAudit) => {
			if (target.ternPaneId === undefined) {
				notice.set({ text: `'${target.checkoutName}' is an orphan checkout with no live Tern tab.`, tone: "warning" });
				return;
			}
			void runBusy(`Focusing pane ${target.ternPaneId}…`, async () => {
				await callbacks.focus(target);
				done(undefined);
			});
		};

		const openOutput = (target: CheckoutAudit) => {
			if (target.ternPaneId === undefined) {
				notice.set({ text: `'${target.checkoutName}' has no live Tern tab. Press d to view its diff.`, tone: "warning" });
				return;
			}
			void runBusy(`Reading output from ${target.checkoutName}…`, async () => {
				const text = await callbacks.inspect(target);
				detail.set({
					mode: "read",
					title: `Output · ${target.checkoutName}`,
					checkoutName: target.checkoutName,
					body: text || "",
				});
			});
		};

		const openDiff = (target: CheckoutAudit) => {
			void runBusy(`Computing ovnfs diff for ${target.checkoutName}…`, async () => {
				const text = await callbacks.diff(target);
				detail.set({
					mode: "diff",
					title: `Diff · ${target.checkoutName}`,
					checkoutName: target.checkoutName,
					body: text || "",
				});
			});
		};

		const landTarget = (target: CheckoutAudit) => {
			void runBusy(`Applying ${target.checkoutName} into source repo…`, async () => {
				const out = await callbacks.land(target);
				await refreshRows(`Landed '${target.checkoutName}' into source repo.`);
				if (out) {
					detail.set({
						mode: "read",
						title: `Landed · ${target.checkoutName}`,
						checkoutName: target.checkoutName,
						body: out,
					});
				}
			});
		};

		const removeTarget = (target: CheckoutAudit) => {
			const needsForce = !target.gcEligible;
			if (needsForce && confirmForceClose() !== target.checkoutName) {
				confirmForceClose.set(target.checkoutName);
				notice.set({
					text: `'${target.checkoutName}' is protected (${target.gcReason}). Confirm Force Remove to delete.`,
					tone: "warning",
				});
				return;
			}
			confirmForceClose.set(null);
			void runBusy(`Removing ${target.checkoutName}…`, async () => {
				const out = await callbacks.close(target, needsForce);
				await refreshRows(out);
			});
		};

		const triggerGc = () => {
			const eligible = rows().filter(a => a.gcEligible);
			if (eligible.length === 0) {
				notice.set({ text: "No merged or empty checkouts are eligible for cleanup.", tone: "info" });
				return;
			}
			if (!confirmGc()) {
				confirmGc.set(true);
				notice.set({
					text: `Ready to remove ${eligible.length} merged/empty checkout(s): ${eligible.map(e => e.checkoutName).join(", ")}. Confirm to sweep.`,
					tone: "warning",
				});
				return;
			}
			confirmGc.set(false);
			void runBusy(`Sweeping ${eligible.length} merged/empty checkout(s)…`, async () => {
				const out = await callbacks.gc(true);
				await refreshRows(`Swept ${eligible.length} checkout(s).`);
				detail.set({
					mode: "gc",
					title: "Cleanup Summary",
					body: out,
				});
			});
		};

		const onAction = (action: string, item?: string) => {
			if (action === "close-overlay") {
				done(undefined);
				return;
			}
			if (action === "back-detail") {
				detail.set(null);
				return;
			}
			if (action === "cancel-confirm") {
				confirmGc.set(false);
				confirmForceClose.set(null);
				notice.set(null);
				return;
			}
			if (action === "clear-filter") {
				filter.set("all");
				return;
			}
			if (action === "refresh") {
				confirmGc.set(false);
				confirmForceClose.set(null);
				void runBusy("Refreshing Tern tabs and ovnfs checkouts…", () => refreshRows("Up to date."));
				return;
			}
			if (action === "gc") {
				triggerGc();
				return;
			}
			if (action.startsWith("view:")) {
				const next = action.slice(5) as DashboardView;
				if (VIEWS.includes(next)) {
					view.set(next);
					detail.set(null);
					confirmGc.set(false);
					confirmForceClose.set(null);
				}
				return;
			}

			const target = (item ? rows().find(a => a.checkoutName === item) : undefined) ?? currentAudit();
			if (!target) return;
			if (item) selectedName.set(target.checkoutName);

			if (action === "focus") focusTarget(target);
			else if (action === "read") openOutput(target);
			else if (action === "diff") openDiff(target);
			else if (action === "land") landTarget(target);
			else if (action === "remove") removeTarget(target);
		};

		const onKey = (ev: Key) => {
			if (!ev || ev.kind === "release") return false;
			const k = ev.key ?? ev.id ?? ev.raw ?? ev.text ?? "";
			const lower = k.length === 1 ? k.toLowerCase() : k;

			if (k === "escape" || k === "Escape" || lower === "q") {
				if (detail()) {
					detail.set(null);
					return true;
				}
				if (confirmGc() || confirmForceClose()) {
					confirmGc.set(false);
					confirmForceClose.set(null);
					notice.set(null);
					return true;
				}
				done(undefined);
				return true;
			}

			if (k === "tab" || k === "Tab" || k === "shift+tab") {
				if (detail()) return false;
				const step = ev.shift || k === "shift+tab" ? -1 : 1;
				const idx = VIEWS.indexOf(view());
				view.set(VIEWS[(idx + step + VIEWS.length) % VIEWS.length]);
				confirmGc.set(false);
				confirmForceClose.set(null);
				return true;
			}

			if (!ev.ctrl && !ev.alt && !ev.meta && !detail()) {
				if (k === "1") { view.set("checkouts"); return true; }
				if (k === "2") { view.set("gc"); return true; }
				if (k === "3") { view.set("help"); return true; }
			}

			if (lower === "r") { onAction("refresh"); return true; }
			if (detail()) {
				const target = detail()?.checkoutName ? rows().find(a => a.checkoutName === detail()!.checkoutName) : currentAudit();
				if (lower === "f" && target) { focusTarget(target); return true; }
				if (lower === "l" && target && detail()?.mode === "diff") { landTarget(target); return true; }
				return false;
			}

			if (view() === "gc") {
				if (lower === "g" || k === "Enter" || k === "enter") { triggerGc(); return true; }
				return false;
			}

			if (view() === "checkouts") {
				if (k === "ArrowDown" || k === "down" || lower === "j") { selectByDelta(1); return true; }
				if (k === "ArrowUp" || k === "up" || lower === "k") { selectByDelta(-1); return true; }
				if (k === "Enter" || k === "enter" || lower === "f") { onAction("focus"); return true; }
				if (lower === "t") { onAction("read"); return true; }
				if (lower === "d") { onAction("diff"); return true; }
				if (lower === "l") { onAction("land"); return true; }
				if (lower === "x") { onAction("remove"); return true; }
				if (lower === "g") { view.set("gc"); triggerGc(); return true; }
			}
			return false;
		};

		const renderHead = (sum: ReturnType<typeof summarizeAudits>): Node => {
			const metaParts = [clean(repoName)];
			if (options.sessionName) metaParts.push(clean(options.sessionName));
			metaParts.push(`${sum.counts.total} checkout${sum.counts.total === 1 ? "" : "s"}`);

			const rightNodes: Node[] = [];
			if (sum.counts.waiting > 0) {
				rightNodes.push(jsx("badge", { text: `${sum.counts.waiting} waiting`, tone: "warning" }, "hd-wait"));
			}
			if (sum.counts.working > 0) {
				rightNodes.push(jsx("badge", { text: `${sum.counts.working} working`, tone: "accent" }, "hd-work"));
			}
			if (sum.counts.gc > 0) {
				rightNodes.push(jsx("badge", { text: `${sum.counts.gc} ready to gc`, tone: "success" }, "hd-gc"));
			}
			rightNodes.push(
				jsx("button", {
					role: "omp.btn",
					size: "md",
					icon: "repeat",
					text: "Refresh",
					keys: ["r"],
					busy: busy(),
					disabled: busy(),
					actions: { click: "refresh" },
				}, "hd-refresh"),
				jsx("button", {
					role: "omp.btn",
					size: "md",
					variant: "quiet",
					text: "Close",
					keys: ["esc"],
					actions: { click: "close-overlay" },
				}, "hd-close"),
			);

			return jsx("row", {
				justify: "between",
				align: "center",
				wrap: true,
				gap: "sm",
				children: [
					jsx("text", {
						spans: [
							{ t: "Tern Tabs", s: "title" },
							{ t: `   ${metaParts.join(" · ")}`, s: "muted" },
						],
						truncate: "end",
					}),
					jsx("row", { gap: "sm", align: "center", wrap: true, children: rightNodes }),
				],
			}, "head");
		};

		const renderStats = (sum: ReturnType<typeof summarizeAudits>): Node => {
			const activeCount = sum.counts.working + sum.counts.waiting;
			const unmergedTotal = sum.counts.dirty + sum.counts.unmerged;
			return jsx("stats", {
				items: [
					{
						label: "Checkouts",
						value: String(sum.counts.total),
						sub: `${sum.counts.live} live tab${sum.counts.live === 1 ? "" : "s"} · ${sum.counts.orphans} orphan${sum.counts.orphans === 1 ? "" : "s"}`,
					},
					{
						label: "Active agents",
						value: String(activeCount),
						tone: sum.counts.waiting > 0 ? "warning" : sum.counts.working > 0 ? "accent" : undefined,
						sub: `${sum.counts.waiting} waiting · ${sum.counts.working} working · ${sum.counts.idle} idle`,
					},
					{
						label: "Unmerged work",
						value: String(unmergedTotal),
						tone: unmergedTotal > 0 ? "warning" : undefined,
						sub: `${sum.counts.dirty} dirty · ${sum.counts.unmerged} ahead`,
					},
					{
						label: "Ready to GC",
						value: String(sum.counts.gc),
						tone: sum.counts.gc > 0 ? "success" : undefined,
						sub: `${sum.counts.merged} merged · ${sum.counts.empty} empty`,
					},
				],
			}, "stats");
		};

		const renderRenderedPreview = (audit: CheckoutAudit): Node => {
			const loaded = previews()[audit.checkoutName];
			if (!loaded && previewLoading() === audit.checkoutName) {
				return jsx("row", {
					gap: "xs",
					align: "center",
					children: [
						jsx("spinner", { style: "orbit", tone: "accent" }),
						jsx("text", { spans: spans("Loading live session preview…", "muted") }),
					],
				}, "prev-loading");
			}
			if (!loaded) {
				if (audit.lastMessage) {
					return jsx("scroll", {
						stick: "end",
						variant: "fade",
						gap: "none",
						max: { h: "16lines" },
						children: [
							jsx("message", {
								variant: "auto",
								side: "start",
								author: audit.agentModel ?? audit.ledger?.agentLabel ?? "agent",
								actions: [{ act: "copy" }],
								children: [jsx("md", { text: audit.lastMessage.slice(0, 2000) })],
							}, "prev-fallback-msg"),
						],
					}, "prev-fallback-scroll");
				}
				return jsx("empty", {
					variant: "inline",
					icon: audit.ternPaneId !== undefined ? "terminal" : "folder",
					text: audit.ternPaneId !== undefined ? "No session output yet." : "Orphan checkout (no live Tern tab).",
				}, "prev-empty");
			}

			if (loaded.kind === "chat") {
				const authorName = audit.agentModel ?? audit.ledger?.agentLabel ?? "omp";
				const messageNodes: Node[] = loaded.messages.map((m, idx) => {
					const prevRole = idx > 0 ? loaded.messages[idx - 1].role : undefined;
					const kids: Node[] = [];
					for (let ti = 0; ti < Math.min(m.tools.length, 4); ti++) {
						const t = m.tools[ti];
						kids.push(jsx("tool", {
							name: t.name,
							title: t.title ?? t.name,
							status: t.status ?? "done",
							frame: "inline",
							collapsible: true,
							collapsed: true,
							...(t.target ? { target: t.target, targetKind: t.targetKind ?? "text" } : {}),
							...(t.took !== undefined ? { took: t.took } : {}),
						}, `prev-tool-${idx}-${ti}`));
					}
					if (m.tools.length > 4) {
						kids.push(jsx("text", { spans: spans(`… +${m.tools.length - 4} more tool calls`, "dim") }, `prev-tool-more-${idx}`));
					}
					if (m.text) {
						kids.push(jsx("md", { text: m.text.slice(0, 2500) }, `prev-md-${idx}`));
					}
					return jsx("message", {
						variant: "auto",
						side: m.role === "user" ? "end" : "start",
						author: m.role === "user" ? "You" : authorName,
						continued: prevRole === m.role,
						...(m.role === "assistant" ? { actions: [{ act: "copy" }] } : {}),
						children: kids,
					}, `prev-msg-${idx}`);
				});

				return jsx("scroll", {
					stick: "end",
					variant: "fade",
					gap: "none",
					noun: ["message", "messages"],
					max: { h: "18lines" },
					children: messageNodes,
				}, `prev-chat-${audit.checkoutName}`);
			}

			if (loaded.kind === "ansi") {
				return jsx("ansi", {
					text: loaded.text,
					follow: true,
					max: { h: "16lines" },
				}, `prev-ansi-${audit.checkoutName}`);
			}

			if (loaded.kind === "diff") {
				return jsx("scroll", {
					variant: "fade",
					max: { h: "16lines" },
					children: [jsx("diff", { text: loaded.text.slice(0, 6000) }, `prev-diff-node-${audit.checkoutName}`)],
				}, `prev-diff-${audit.checkoutName}`);
			}

			return jsx("empty", {
				variant: "inline",
				icon: audit.ternPaneId !== undefined ? "terminal" : "check",
				text: loaded.reason,
			}, `prev-empty-${audit.checkoutName}`);
		};

		const renderDetailCard = (audit: CheckoutAudit | undefined, wide: boolean): Node => {
			const cardSizing = wide ? { min: { w: "52ch" }, max: { w: "78ch" } } : {};
			if (!audit) {
				return jsx("card", {
					...cardSizing,
					icon: "tabs-v",
					head: spans("No checkout selected", "strong"),
					children: jsx("text", { spans: spans("Select a row to preview its live session, diff, and actions.", "muted") }),
				}, "detail-empty");
			}

			const badge = mergeBadge(audit);
			const isForceArmed = confirmForceClose() === audit.checkoutName;
			const primaryBtn = audit.ternPaneId !== undefined
				? jsx("button", {
					role: "omp.btn",
					size: "sm",
					variant: "primary",
					icon: "open",
					text: "Focus Tab",
					keys: ["enter"],
					disabled: busy(),
					actions: { click: "focus" },
				}, "det-focus")
				: jsx("button", {
					role: "omp.btn",
					size: "sm",
					variant: audit.gcEligible ? "primary" : "danger",
					icon: "trash",
					text: isForceArmed ? "Confirm Force Remove" : "Remove",
					keys: ["x"],
					disabled: busy(),
					actions: { click: "remove" },
				}, "det-primary-rm");

			const compactMeta: Array<{ k: string; v: Span[] }> = [
				{ k: "branch", v: [span(audit.gitBranch ?? "detached", "mono"), ...(audit.headSha ? [span(`@${audit.headSha.slice(0, 7)}`, "dim")] : [])] },
				{ k: "changes", v: changesSpans(audit) },
				{ k: "gc", v: [span(audit.gcReason, audit.gcEligible ? "success" : "muted")] },
				...(audit.ternPaneId !== undefined
					? [{ k: "pane", v: [span(`#${audit.ternPaneId}`, "mono")] }]
					: []),
			];
			if (audit.agentModel) {
				compactMeta.unshift({ k: "model", v: [span(audit.agentModel, "muted")] });
			}

			const cardChildren: Node[] = [
				jsx("row", {
					justify: "between",
					align: "center",
					gap: "sm",
					children: [
						jsx("row", {
							gap: "xs",
							align: "center",
							children: [
								jsx("badge", { text: agentStateLabel(audit), tone: agentStateTone(audit) }),
								jsx("badge", { text: badge.text, tone: badge.tone }),
								...(audit.ledger?.issueRef ? [jsx("badge", { text: audit.ledger.issueRef, tone: "info" })] : []),
							],
						}),
						primaryBtn,
					],
				}, "det-top"),
				jsx("kv", { layout: "inline", items: compactMeta }, "det-facts"),
				jsx("rule", {}, "det-rule"),
				renderRenderedPreview(audit),
			];

			if (isForceArmed) {
				cardChildren.push(jsx("section", {
					head: spans("Protected checkout — confirm force removal", "error strong"),
					children: jsx("col", {
						gap: "xs",
						children: [
							jsx("text", { spans: spans(`${audit.gcReason}. Force removing will discard uncommitted or unmerged work.`, "warning") }),
							jsx("buttons", {
								variant: "toolbar",
								children: [
									jsx("button", { role: "omp.btn", size: "sm", variant: "danger", icon: "trash", text: "Force Remove", keys: ["x"], disabled: busy(), actions: { click: "remove" } }, "det-force-confirm"),
									jsx("button", { role: "omp.btn", size: "sm", variant: "quiet", text: "Cancel", keys: ["esc"], actions: { click: "cancel-confirm" } }, "det-force-cancel"),
								],
							}),
						],
					}),
				}, "det-force-box"));
			}

			cardChildren.push(jsx("buttons", {
				variant: "toolbar",
				children: [
					jsx("button", { role: "omp.btn", size: "sm", icon: "message", text: "Full Output", keys: ["t"], disabled: busy() || audit.ternPaneId === undefined, actions: { click: "read" } }, "det-read"),
					jsx("button", { role: "omp.btn", size: "sm", icon: "diff", text: "Diff", keys: ["d"], disabled: busy(), actions: { click: "diff" } }, "det-diff"),
					jsx("button", { role: "omp.btn", size: "sm", icon: "merge", text: "Land", keys: ["l"], disabled: busy(), actions: { click: "land" } }, "det-land"),
					...(audit.ternPaneId !== undefined
						? [jsx("button", {
							role: "omp.btn",
							size: "sm",
							variant: "danger",
							icon: "trash",
							text: isForceArmed ? "Confirm" : "Remove",
							keys: ["x"],
							disabled: busy(),
							actions: { click: "remove" },
						}, "det-rm")]
						: []),
				],
			}, "det-actions"));

			return jsx("card", {
				...cardSizing,
				icon: audit.ternPaneId !== undefined ? "terminal" : "folder",
				tone: audit.agentState === "waiting_input" ? "warning" : audit.gcEligible ? "success" : undefined,
				head: spans(audit.ledger?.summary ?? audit.checkoutName, "strong"),
				meta: clean(audit.checkoutName),
				children: jsx("col", { gap: "sm", children: cardChildren }),
			}, `detail-${audit.checkoutName}`);
		};

		const renderCheckoutsView = (wide: boolean): Node => {
			const list = visibleRows();
			const active = currentAudit();
			const all = rows();

			const filterBar = jsx("row", {
				justify: "between",
				align: "center",
				wrap: true,
				gap: "sm",
				children: [
					jsx("text", {
						spans: spans(
							list.length === all.length
								? "Waiting and active tabs first · click a row or use ↑↓"
								: `Showing ${list.length} of ${all.length} checkouts`,
							"muted",
						),
					}),
					jsx("tabs", {
						variant: "segmented",
						active: filter(),
						items: [
							{ id: "all", label: "All" },
							{ id: "live", label: "Live" },
							{ id: "unmerged", label: "Unmerged" },
							{ id: "gc", label: "GC" },
							{ id: "orphans", label: "Orphans" },
						],
						onSelect: (ev: string | { item?: string }) => {
							const id = (typeof ev === "string" ? ev : ev?.item) as CheckoutFilter | undefined;
							if (id) {
								filter.set(id);
								const next = filterAudits(rows(), id);
								if (next.length > 0 && !next.some(a => a.checkoutName === selectedName())) {
									selectCheckout(next[0].checkoutName);
								}
							}
						},
					}, "chk-filter"),
				],
			}, "chk-bar");

			const tableOrEmpty: Node = list.length === 0
				? jsx("empty", {
					variant: all.length === 0 ? "center" : "inline",
					frame: all.length > 0,
					icon: all.length === 0 ? "tabs-v" : "search",
					title: all.length === 0 ? "No ovnfs checkouts yet" : "No matching checkouts",
					text: all.length === 0
						? "Spawn a parallel tab with /tab task -- <task>, /tab issue <num>, or /tab context."
						: `No checkouts match the "${filter()}" filter.`,
					children: all.length === 0
						? [jsx("button", { role: "omp.btn", size: "sm", icon: "repeat", text: "Refresh", keys: ["r"], actions: { click: "refresh" } }, "emp-ref")]
						: [jsx("button", { role: "omp.btn", size: "sm", variant: "quiet", text: "Show all", actions: { click: "clear-filter" } }, "emp-clear")],
				}, "chk-empty")
				: jsx("table", {
					selectable: true,
					selected: active?.checkoutName,
					variant: "bar",
					cols: [
						{ id: "checkout", head: "Checkout", grow: 1, truncate: "middle", priority: 9 },
						{ id: "state", head: "State", priority: 8 },
						{ id: "branch", head: "Branch", mono: true, truncate: "middle", priority: 6 },
						{ id: "changes", head: "Changes", align: "end", mono: true, priority: 7 },
						{ id: "merge", head: "Status", priority: 5 },
					],
					rows: list.map(a => ({
						id: a.checkoutName,
						menu: [
							...(a.ternPaneId !== undefined ? ["focus", "read"] : []),
							"diff",
							"land",
							"remove",
						],
						cells: {
							checkout: { text: a.checkoutName, dot: agentStateTone(a) },
							state: { badge: { text: agentStateLabel(a), tone: agentStateTone(a) } },
							branch: { text: a.gitBranch ?? "detached", icon: "branch" },
							changes: changesSpans(a),
							merge: { badge: mergeBadge(a) },
						},
					})),
					onSelect: (ev: string | { item?: string }) => {
						const id = typeof ev === "string" ? ev : ev?.item;
						if (id) selectCheckout(id);
					},
					onActivate: (ev: string | { item?: string }) => {
						const id = typeof ev === "string" ? ev : ev?.item;
						const target = rows().find(a => a.checkoutName === id) ?? active;
						if (target) focusTarget(target);
					},
					onAction: (ev: string | { act?: string; item?: string }, maybeItem?: string) => {
						if (typeof ev === "string") onAction(ev, maybeItem);
						else if (ev?.act) onAction(ev.act, ev.item);
					},
				}, "chk-table");

			const listPane = jsx("col", { gap: "sm", grow: 1, basis: 0, children: [filterBar, tableOrEmpty] }, "chk-left");
			const detailCard = renderDetailCard(active, wide);
			return wide
				? jsx("row", { gap: "lg", align: "start", children: [listPane, detailCard] }, "view-checkouts")
				: jsx("col", { gap: "md", children: [listPane, detailCard] }, "view-checkouts");
		};

		const renderGcView = (): Node => {
			const eligible = rows().filter(a => a.gcEligible);
			const protectedList = rows().filter(a => !a.gcEligible);
			const children: Node[] = [];

			if (eligible.length === 0) {
				children.push(jsx("empty", {
					variant: "center",
					icon: "check",
					title: "Nothing to sweep",
					text: "Every checkout is either active, dirty, or has unmerged commits.",
					children: [
						jsx("button", { role: "omp.btn", size: "sm", icon: "repeat", text: "Re-check upstream PRs", keys: ["r"], actions: { click: "refresh" } }, "gc-recheck"),
					],
				}, "gc-empty"));
			} else {
				children.push(
					jsx("row", {
						justify: "between",
						align: "center",
						wrap: true,
						gap: "sm",
						children: [
							jsx("text", {
								spans: spans(`${eligible.length} checkout${eligible.length === 1 ? "" : "s"} proven merged upstream or empty`, "muted"),
							}),
							jsx("buttons", {
								variant: "toolbar",
								children: [
									...(confirmGc()
										? [jsx("button", { role: "omp.btn", size: "sm", variant: "quiet", text: "Cancel", keys: ["esc"], actions: { click: "cancel-confirm" } }, "gc-cancel")]
										: []),
									jsx("button", {
										role: "omp.btn",
										size: "md",
										variant: confirmGc() ? "danger" : "primary",
										icon: "trash",
										text: confirmGc() ? `Confirm Sweep (${eligible.length})` : `Sweep Merged (${eligible.length})`,
										keys: ["g"],
										busy: busy(),
										disabled: busy(),
										actions: { click: "gc" },
									}, "gc-exec"),
								],
							}),
						],
					}, "gc-bar"),
					jsx("table", {
						variant: "bar",
						cols: [
							{ id: "checkout", head: "Checkout", grow: 1, truncate: "middle", priority: 9 },
							{ id: "branch", head: "Branch", mono: true, truncate: "middle", priority: 7 },
							{ id: "proof", head: "Proof", priority: 8 },
							{ id: "action", head: "Action", priority: 6 },
						],
						rows: eligible.map(a => ({
							id: a.checkoutName,
							cells: {
								checkout: { text: a.checkoutName, dot: "success" },
								branch: { text: a.gitBranch ?? "detached", icon: "branch" },
								proof: { badge: { text: a.gcReason, tone: "success" } },
								action: spans(a.ternPaneId !== undefined ? "Remove checkout + close tab" : "Remove checkout", "muted"),
							},
						})),
					}, "gc-table"),
				);
			}

			if (protectedList.length > 0) {
				children.push(jsx("section", {
					head: spans(`Protected (${protectedList.length}) — untouched by GC`, "muted"),
					children: jsx("row", {
						gap: "xs",
						wrap: true,
						children: protectedList.map(p =>
							jsx("badge", { text: `${p.checkoutName} · ${p.gcReason}`, tone: p.agentState === "working" ? "accent" : "warning" }, `prot-${p.checkoutName}`),
						),
					}),
				}, "gc-protected"));
			}

			if (options.githubNote) {
				children.push(jsx("text", { spans: spans(options.githubNote, "dim") }, "gc-gh-note"));
			}

			return jsx("col", { gap: "md", children }, "view-gc");
		};

		const renderHelpView = (): Node => jsx("col", {
			gap: "md",
			children: HELP_SECTIONS.map(sec =>
				jsx("section", {
					head: spans(sec.title, "strong"),
					children: jsx("kv", {
						items: sec.entries.map(e => ({ k: e.k, v: [span(e.v, "muted")] })),
					}),
				}, `help-${sec.title}`),
			),
		}, "view-help");

		const renderInspectorView = (): Node => {
			const d = detail()!;
			const target = d.checkoutName ? rows().find(a => a.checkoutName === d.checkoutName) : undefined;
			const barButtons: Node[] = [
				jsx("button", { role: "omp.btn", size: "sm", variant: "quiet", icon: "back", text: "Back", keys: ["esc"], actions: { click: "back-detail" } }, "insp-back"),
			];
			if (target && d.mode === "diff" && d.body.trim()) {
				barButtons.push(jsx("button", { role: "omp.btn", size: "sm", icon: "merge", text: "Land", keys: ["l"], disabled: busy(), actions: { click: "land" } }, "insp-land"));
			}
			if (target && target.ternPaneId !== undefined) {
				barButtons.push(jsx("button", { role: "omp.btn", size: "sm", variant: "primary", icon: "open", text: "Focus Tab", keys: ["f"], disabled: busy(), actions: { click: "focus" } }, "insp-focus"));
			}

			let bodyNode: Node;
			if (!d.body.trim()) {
				bodyNode = jsx("empty", {
					variant: "center",
					icon: d.mode === "diff" ? "check" : "inbox",
					title: d.mode === "diff" ? "Clean checkout" : "No output yet",
					text: d.mode === "diff" ? "No source changes relative to the checkout base." : "This pane has no transcript or terminal output yet.",
				}, "insp-empty");
			} else if (d.mode === "diff") {
				bodyNode = jsx("diff", { text: d.body }, "insp-diff");
			} else {
				bodyNode = jsx("md", { text: d.body.slice(0, 12000) }, "insp-md");
			}

			return jsx("col", {
				gap: "md",
				children: [
					jsx("row", {
						justify: "between",
						align: "center",
						wrap: true,
						gap: "sm",
						children: [
							jsx("row", {
								gap: "sm",
								align: "center",
								children: [
									jsx("text", { spans: spans(d.title, "strong") }),
									...(target?.gitBranch ? [jsx("badge", { text: target.gitBranch, tone: "neutral" })] : []),
									...(target ? [jsx("badge", { text: agentStateLabel(target), tone: agentStateTone(target) })] : []),
								],
							}),
							jsx("buttons", { variant: "toolbar", children: barButtons }),
						],
					}, "insp-head"),
					bodyNode,
				],
			}, "view-inspector");
		};

		const renderLegend = (): Node => {
			if (detail()) {
				return jsx("row", {
					gap: "md",
					wrap: true,
					align: "center",
					children: [
						kbdHint(["esc"], "Back", "lg-back"),
						kbdHint(["f"], "Focus tab", "lg-focus"),
						...(detail()?.mode === "diff" ? [kbdHint(["l"], "Land", "lg-land")] : []),
						kbdHint(["r"], "Refresh", "lg-ref"),
					],
				}, "legend");
			}
			return jsx("row", {
				gap: "md",
				wrap: true,
				align: "center",
				children: [
					...(view() === "checkouts"
						? [
							kbdHint(["up"], "Select", "lg-sel"),
							kbdHint(["enter"], "Focus", "lg-foc"),
							kbdHint(["t"], "Output", "lg-out"),
							kbdHint(["d"], "Diff", "lg-diff"),
							kbdHint(["l"], "Land", "lg-land"),
							kbdHint(["x"], "Remove", "lg-rm"),
						]
						: []),
					...(view() === "gc" ? [kbdHint(["g"], "Sweep", "lg-gc")] : []),
					kbdHint(["tab"], "Switch view", "lg-tab"),
					kbdHint(["r"], "Refresh", "lg-ref"),
					kbdHint(["esc"], "Close", "lg-esc"),
				],
			}, "legend");
		};

		const renderPage = (): Node[] => {
			const list = rows();
			const sum = summarizeAudits(list);
			const size = tui?.size?.();
			const cols = size?.cols ?? size?.columns ?? 120;
			const wide = cols >= 100;

			const out: Node[] = [
				renderHead(sum),
				renderStats(sum),
			];

			if (busy() && busyLabel()) {
				out.push(jsx("progress", { value: null, tone: "accent", label: busyLabel() }, "busy-prog"));
			}
			if (notice()) {
				const n = notice()!;
				out.push(jsx("row", {
					gap: "xs",
					align: "center",
					children: [
						jsx("icon", { name: n.tone === "error" ? "x-circle" : n.tone === "warning" ? "warn" : n.tone === "success" ? "check" : "info", tone: n.tone }),
						jsx("text", { spans: spans(n.text, n.tone) }),
					],
				}, "notice-bar"));
			}

			if (detail()) {
				out.push(renderInspectorView(), renderLegend());
				return out;
			}

			out.push(jsx("tabs", {
				variant: "underline",
				active: view(),
				items: [
					{ id: "checkouts", label: [{ t: "Checkouts " }, { t: String(sum.counts.total), s: "muted" }] },
					{
						id: "gc",
						label: [{ t: "Cleanup " }, { t: String(sum.counts.gc), s: sum.counts.gc > 0 ? "success" : "muted" }],
					},
					{ id: "help", label: "Help" },
				],
				onSelect: (ev: string | { item?: string }) => {
					const id = (typeof ev === "string" ? ev : ev?.item) as DashboardView | undefined;
					if (id && VIEWS.includes(id)) {
						view.set(id);
						confirmGc.set(false);
						confirmForceClose.set(null);
					}
				},
			}, "nav-tabs"));

			if (view() === "gc") out.push(renderGcView());
			else if (view() === "help") out.push(renderHelpView());
			else out.push(renderCheckoutsView(wide));

			out.push(renderLegend());
			return out;
		};

		// Flat page shell (variant: "bare" drops outer card chrome per Tern guides/design Rule #2).
		return jsx("card", {
			role: "omp.app.tab",
			variant: "bare",
			onKey,
			onAction: (act: string) => onAction(act),
			children: jsx("col", { gap: "md", children: renderPage }),
		}, "tab-dashboard");
	}, { overlay: true, fullscreen: true });

	return mounted;
}
