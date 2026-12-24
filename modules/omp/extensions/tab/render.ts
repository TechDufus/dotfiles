import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { CheckoutAudit } from "./types";

type Node = UiNode;
type Span = { t: string; s?: string };
type Key = { id?: string; key?: string; raw?: string; text?: string; kind?: string; ctrl?: boolean; alt?: boolean; meta?: boolean };

const WIDGET_KEY = "tab";
const CONTROLS = /[\p{Cc}\p{Bidi_Control}]/gu;
const clean = (value: string): string => value.replace(CONTROLS, " ");
const spans = (t: string, s?: string): Span[] => [{ t: clean(t), s }];

export interface DashboardCallbacks {
	refresh(): Promise<CheckoutAudit[]>;
	focus(audit: CheckoutAudit): Promise<void>;
	inspect(audit: CheckoutAudit): Promise<string>;
	diff(audit: CheckoutAudit): Promise<string>;
	land(audit: CheckoutAudit): Promise<string>;
	close(audit: CheckoutAudit, force: boolean): Promise<string>;
	gc(apply: boolean): Promise<string>;
}

export function summarizeAudits(audits: CheckoutAudit[]): {
	text: string;
	tone: "accent" | "warning" | "success" | "muted";
	counts: { working: number; waiting: number; idle: number; gc: number; total: number };
} {
	let working = 0;
	let waiting = 0;
	let idle = 0;
	let gc = 0;
	for (const a of audits) {
		if (a.agentState === "working") working++;
		else if (a.agentState === "waiting_input") waiting++;
		else if (a.agentState === "idle" || a.agentState === "shell") idle++;
		if (a.gcEligible) gc++;
	}
	const parts: string[] = [];
	if (waiting > 0) parts.push(`${waiting} waiting`);
	if (working > 0) parts.push(`${working} working`);
	if (idle > 0) parts.push(`${idle} idle`);
	if (gc > 0) parts.push(`${gc} merged/gc`);
	if (parts.length === 0) parts.push(`${audits.length} checkout${audits.length === 1 ? "" : "s"}`);
	const tone = waiting > 0 ? "warning" : working > 0 ? "accent" : gc > 0 ? "success" : "muted";
	return {
		text: parts.join(" · "),
		tone,
		counts: { working, waiting, idle, gc, total: audits.length },
	};
}

export function updateTabWidget(
	ctx: ExtensionContext,
	repoName: string,
	audits: CheckoutAudit[],
	onOpen: () => void,
): void {
	if (!ctx.hasUI) return;
	if (audits.length === 0) {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}
	const summary = summarizeAudits(audits);
	if ("mode" in ctx && ctx.mode === "rpc") {
		ctx.ui.setWidget(WIDGET_KEY, [`Tabs (${clean(repoName)}) · ${summary.text}`], { placement: "aboveEditor" });
		return;
	}
	ctx.ui.setWidget(WIDGET_KEY, () => jsx("card", {
		role: "omp.widget.tab",
		variant: "bare",
		actions: { click: "open" },
		onAction: (id: string) => { if (id === "open") onOpen(); },
		children: jsx("row", {
			gap: "sm",
			align: "center",
			children: [
				jsx("text", {
					spans: [
						{ t: `Tabs · ${clean(repoName)}`, s: "strong" },
						{ t: ` · ${summary.text}`, s: summary.tone },
					],
					grow: 1,
					shrink: 1,
					basis: 0,
					truncate: "end",
				}),
				jsx("button", {
					role: "omp.btn",
					size: "sm",
					variant: "quiet",
					text: "Open /tab",
					actions: { click: "open" },
				}, "open"),
			],
		}),
	}, "tab-widget"), { placement: "aboveEditor" });
}

export function clearTabWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, undefined);
}

function stateTone(audit: CheckoutAudit): string {
	if (audit.agentState === "waiting_input") return "warning";
	if (audit.agentState === "working") return "accent";
	if (audit.gcEligible) return "success";
	if (audit.mergeStatus === "dirty" || audit.mergeStatus === "unmerged") return "warning";
	return "muted";
}

function formatRowMeta(audit: CheckoutAudit): Span[] {
	const changes: string[] = [];
	if (audit.dirtyFiles > 0) changes.push(`${audit.dirtyFiles} dirty`);
	if (audit.aheadCount > 0) changes.push(`+${audit.aheadCount} ahead`);
	if (audit.behindCount > 0) changes.push(`-${audit.behindCount} behind`);
	const branch = audit.gitBranch ? `⎇ ${audit.gitBranch}` : "no branch";
	const model = audit.agentModel ? ` · ${audit.agentModel}` : "";
	const changeStr = changes.length ? ` · ${changes.join(", ")}` : " · clean";
	return [
		{ t: `${audit.agentState}${model}`, s: stateTone(audit) },
		{ t: ` · ${clean(branch)}${changeStr} · ${clean(audit.gcReason)}`, s: "muted" },
	];
}

export async function showTabDashboard(
	ctx: ExtensionContext,
	repoName: string,
	initialAudits: CheckoutAudit[],
	callbacks: DashboardCallbacks,
): Promise<boolean> {
	if (!ctx.hasUI || ("mode" in ctx && ctx.mode === "rpc")) return false;
	let mounted = false;

	await ctx.ui.custom<void>((_ui, _theme, _kb, done) => {
		mounted = true;
		const rows = signal<CheckoutAudit[]>(initialAudits);
		const selected = signal(0);
		const statusLine = signal<string>("");
		const detailTitle = signal<string>("");
		const detailBody = signal<string>("");
		const busy = signal(false);
		const confirmGc = signal(false);
		const confirmForceClose = signal<string | undefined>(undefined);

		const current = (): CheckoutAudit | undefined => {
			const list = rows();
			if (list.length === 0) return undefined;
			const idx = Math.max(0, Math.min(selected(), list.length - 1));
			return list[idx];
		};

		const runBusy = async (label: string, fn: () => Promise<void>) => {
			if (busy()) return;
			busy.set(true);
			statusLine.set(label);
			try {
				await fn();
			} catch (err) {
				statusLine.set(err instanceof Error ? err.message : String(err));
			} finally {
				busy.set(false);
			}
		};

		const refreshRows = async (message?: string) => {
			const fresh = await callbacks.refresh();
			rows.set(fresh);
			if (selected() >= fresh.length) selected.set(Math.max(0, fresh.length - 1));
			if (message) statusLine.set(message);
		};

		const button = (action: string, text: string, opts?: { primary?: boolean; disabled?: boolean }) => jsx("button", {
			role: "omp.btn",
			size: "sm",
			variant: opts?.primary ? "primary" : "quiet",
			text,
			disabled: opts?.disabled,
			actions: { click: action },
		}, action);

		const onAction = (action: string) => {
			if (action === "close-overlay") {
				done(undefined);
				return;
			}
			if (action === "back-detail") {
				detailBody.set("");
				detailTitle.set("");
				return;
			}
			if (action.startsWith("row:")) {
				const idx = Number(action.slice(4));
				if (Number.isInteger(idx) && idx >= 0 && idx < rows().length) {
					selected.set(idx);
					confirmForceClose.set(undefined);
				}
				return;
			}
			if (action === "refresh") {
				confirmGc.set(false);
				confirmForceClose.set(undefined);
				void runBusy("Refreshing Tern tabs and ovnfs checkouts...", () => refreshRows("Refreshed."));
				return;
			}
			if (action === "gc") {
				const gcEligible = rows().filter(r => r.gcEligible);
				if (gcEligible.length === 0) {
					statusLine.set("No merged or empty checkouts eligible for cleanup.");
					return;
				}
				if (!confirmGc()) {
					confirmGc.set(true);
					statusLine.set(`Press GC again to remove ${gcEligible.length} merged/empty checkout(s): ${gcEligible.map(g => g.checkoutName).join(", ")}`);
					return;
				}
				confirmGc.set(false);
				void runBusy("Sweeping merged/empty checkouts...", async () => {
					const out = await callbacks.gc(true);
					await refreshRows("Sweep complete.");
					detailTitle.set("GC Summary");
					detailBody.set(out);
				});
				return;
			}

			const item = current();
			if (!item) return;

			if (action === "focus") {
				if (item.ternPaneId === undefined) {
					statusLine.set(`'${item.checkoutName}' has no live Tern tab (orphan checkout).`);
					return;
				}
				void runBusy(`Focusing pane ${item.ternPaneId}...`, async () => {
					await callbacks.focus(item);
					done(undefined);
				});
				return;
			}
			if (action === "read") {
				void runBusy(`Reading ${item.checkoutName}...`, async () => {
					const out = await callbacks.inspect(item);
					detailTitle.set(`Output · ${item.checkoutName}`);
					detailBody.set(out || "(no output)");
					statusLine.set("");
				});
				return;
			}
			if (action === "diff") {
				void runBusy(`Diffing ${item.checkoutName}...`, async () => {
					const out = await callbacks.diff(item);
					detailTitle.set(`ovnfs diff · ${item.checkoutName}`);
					detailBody.set(out || "(no changes relative to base)");
					statusLine.set("");
				});
				return;
			}
			if (action === "land") {
				void runBusy(`Applying ${item.checkoutName} into source repo...`, async () => {
					const out = await callbacks.land(item);
					await refreshRows(`Landed ${item.checkoutName}.`);
					detailTitle.set(`Landed · ${item.checkoutName}`);
					detailBody.set(out || "Applied successfully.");
				});
				return;
			}
			if (action === "remove") {
				const needsForce = !item.gcEligible;
				if (needsForce && confirmForceClose() !== item.checkoutName) {
					confirmForceClose.set(item.checkoutName);
					statusLine.set(`'${item.checkoutName}' is protected (${item.gcReason}). Press Remove again to force-delete.`);
					return;
				}
				confirmForceClose.set(undefined);
				void runBusy(`Removing ${item.checkoutName}...`, async () => {
					const out = await callbacks.close(item, needsForce);
					await refreshRows(out);
				});
			}
		};

		const onKey = (ev: Key) => {
			const k = ev.key ?? ev.id ?? ev.raw ?? ev.text ?? "";
			if (k === "escape" || k === "Escape" || k === "q") {
				if (detailBody()) {
					detailBody.set("");
					detailTitle.set("");
				} else {
					done(undefined);
				}
				return true;
			}
			if (detailBody()) return false;
			if (k === "ArrowDown" || k === "down" || k === "j") {
				if (rows().length > 0) selected.set(Math.min(rows().length - 1, selected() + 1));
				confirmForceClose.set(undefined);
				return true;
			}
			if (k === "ArrowUp" || k === "up" || k === "k") {
				selected.set(Math.max(0, selected() - 1));
				confirmForceClose.set(undefined);
				return true;
			}
			if (k === "Enter" || k === "enter" || k === "f") { onAction("focus"); return true; }
			if (k === "t") { onAction("read"); return true; }
			if (k === "d") { onAction("diff"); return true; }
			if (k === "l") { onAction("land"); return true; }
			if (k === "x") { onAction("remove"); return true; }
			if (k === "g") { onAction("gc"); return true; }
			if (k === "r") { onAction("refresh"); return true; }
			return false;
		};

		const renderBody = (): Node[] => {
			const list = rows();
			const out: Node[] = [];
			const sum = summarizeAudits(list);
			out.push(jsx("text", { spans: spans(`${sum.text}`, sum.tone) }));

			if (detailBody()) {
				out.push(jsx("text", { spans: spans(detailTitle(), "strong") }));
				out.push(jsx("text", { spans: spans(detailBody().slice(0, 8000)) }));
				out.push(jsx("buttons", {
					variant: "toolbar",
					children: [button("back-detail", "Back [Esc]", { primary: true }), button("close-overlay", "Close")],
				}));
				return out;
			}

			if (list.length === 0) {
				out.push(jsx("text", {
					spans: spans("No ovnfs checkouts for this repository. Spawn one with /tab task -- <task>, /tab issue <num>, or /tab context.", "muted"),
				}));
			} else {
				const focusIdx = Math.max(0, Math.min(selected(), list.length - 1));
				const itemNodes: Node[] = list.map((audit, idx) => {
					const prefix = idx === focusIdx ? "› " : "  ";
					const title = audit.ledger?.summary
						? `${audit.checkoutName} — ${audit.ledger.summary}`
						: audit.checkoutName;
					return jsx("col", {
						gap: "none",
						children: [
							button(`row:${idx}`, `${prefix}${clean(title)}`, { primary: idx === focusIdx }),
							jsx("text", { spans: formatRowMeta(audit), truncate: "end" }),
						],
					});
				});
				out.push(jsx("col", { gap: "xs", children: itemNodes }));
			}

			const active = current();
			const gcCount = list.filter(r => r.gcEligible).length;
			out.push(jsx("buttons", {
				variant: "toolbar",
				children: [
					button("focus", "Focus [f]", { disabled: busy() || !active || active.ternPaneId === undefined, primary: Boolean(active?.ternPaneId !== undefined) }),
					button("read", "Output [t]", { disabled: busy() || !active || active.ternPaneId === undefined }),
					button("diff", "Diff [d]", { disabled: busy() || !active }),
					button("land", "Land [l]", { disabled: busy() || !active }),
					button("remove", confirmForceClose() === active?.checkoutName ? "Confirm Force Remove [x]" : "Remove [x]", { disabled: busy() || !active }),
					button("gc", confirmGc() ? `Confirm GC (${gcCount}) [g]` : `GC Merged (${gcCount}) [g]`, { disabled: busy() || gcCount === 0 }),
					button("refresh", "Refresh [r]", { disabled: busy() }),
					button("close-overlay", "Close [Esc]"),
				],
			}));

			if (statusLine()) {
				out.push(jsx("text", { spans: spans(statusLine(), "accent") }));
			}
			out.push(jsx("text", {
				spans: spans("↑↓ select · f/Enter focus · t output · d diff · l land · x remove · g gc merged · r refresh · Esc close", "dim"),
			}));
			return out;
		};

		return jsx("card", {
			role: "omp.app.tab",
			tone: "accent",
			head: spans(`Tern Tabs & ovnfs · ${repoName}`, "toolTitle strong"),
			onKey,
			onAction,
			children: jsx("col", { gap: "sm", children: renderBody }),
		}, "tab-dashboard");
	}, { overlay: true, fullscreen: true });

	return mounted;
}
