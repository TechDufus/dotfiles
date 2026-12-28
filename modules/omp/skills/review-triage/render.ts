import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	DEFAULT_WATCH_CONFIG,
	describeVerdictPublication,
	evaluateMergeReadiness,
	isPrAuthoredByViewer,
	resolveMergeMethod,
	WATCH_HELP_SECTIONS,
	type MergeReadiness,
	type WatchConfigPatch,
} from "./engine";
import type {
	MergeMethod,
	ThreadVerdict,
	VerdictKind,
	WatchPhase,
	WatchState,
	WaveRecord,
} from "./types";

type JsxFactory = (type: string, props: Record<string, unknown>, key?: string) => unknown;

export interface JsxRuntime {
	jsx: JsxFactory;
	jsxs: JsxFactory;
}

export interface ReactiveSignal<T> {
	(): T;
	set(next: T): void;
}

export interface KeybindingsLike {
	matches?: (ev: unknown, id: string) => boolean;
}

type SignalFactory = <T>(initial: T) => ReactiveSignal<T>;

export type WatchAction = "now" | "pause" | "resume" | "details" | "config" | "compact" | "approve" | "merge" | "update_branch" | "skip" | "stop";
export type WatchDashboardTab = "overview" | "waves" | "activity" | "help";

const DASHBOARD_TABS: readonly WatchDashboardTab[] = ["overview", "waves", "activity", "help"];

function isWatchAction(act: string): act is WatchAction {
	return act === "now"
		|| act === "pause"
		|| act === "resume"
		|| act === "details"
		|| act === "config"
		|| act === "compact"
		|| act === "approve"
		|| act === "merge"
		|| act === "update_branch"
		|| act === "skip"
		|| act === "stop";
}

function isDashboardTab(value: string): value is WatchDashboardTab {
	return value === "overview" || value === "waves" || value === "activity" || value === "help";
}

interface Span {
	t: string;
	s?: string;
	fx?: "pulse" | "shimmer";
}

export interface WatchRecordDetails {
	wave: WaveRecord;
	appliedCount: number;
	pendingApprovalCount: number;
	skippedCount: number;
	failedCount: number;
	notes?: string[];
}

interface RenderOptions {
	expanded?: boolean;
}

let hostRuntime: JsxRuntime | undefined;
let hostSignal: SignalFactory | undefined;
let tuiLoad: Promise<void> | undefined;

// Resolve @oh-my-pi/pi-tui lazily so standalone Bun tests outside the OMP binary
// can import and test this module without tripping on host-only package resolution.
export function preloadTui(): Promise<void> {
	if (!tuiLoad) {
		tuiLoad = import("@oh-my-pi/pi-tui").then(
			mod => {
				const loaded: unknown = mod;
				if (typeof loaded !== "object" || loaded === null) return;
				const jsxCandidate = "jsx" in loaded ? loaded.jsx : undefined;
				if (typeof jsxCandidate === "function") {
					const jsxsCandidate = "jsxs" in loaded ? loaded.jsxs : undefined;
					// Host-injected @oh-my-pi/pi-tui has no standalone type declarations in this repo.
					const jsx = jsxCandidate as JsxFactory;
					const jsxs = typeof jsxsCandidate === "function" ? (jsxsCandidate as JsxFactory) : jsx;
					hostRuntime = { jsx, jsxs };
				}
				const signalCandidate = "signal" in loaded ? loaded.signal : undefined;
				if (typeof signalCandidate === "function") {
					// Host-injected @oh-my-pi/pi-tui signal helper has no standalone type declarations.
					const signalFactory = signalCandidate as SignalFactory;
					hostSignal = signalFactory;
				}
			},
			() => {},
		);
	}
	return tuiLoad;
}

export function createHostSignal<T>(initial: T): ReactiveSignal<T> | undefined {
	return hostSignal ? hostSignal(initial) : undefined;
}

function el(rt: JsxRuntime, type: string, props: Record<string, unknown>, key?: string): unknown {
	return Array.isArray(props.children) ? rt.jsxs(type, props, key) : rt.jsx(type, props, key);
}

export function sanitizeLine(value: string, maxChars: number): string {
	const cleaned = value
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f\p{Cf}\p{Cs}\u2028\u2029]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

function shortOid(ref: string | undefined): string {
	return ref && /^[0-9a-f]{7,}$/i.test(ref) ? ref.slice(0, 7) : (ref ?? "");
}

function formatCountdown(ms: number): string {
	const clamped = Math.max(0, Math.ceil(ms / 1000));
	if (clamped < 60) return `${clamped}s`;
	const m = Math.floor(clamped / 60);
	const s = clamped % 60;
	return `${m}:${String(s).padStart(2, "0")}`;
}

function phaseTone(phase: WatchPhase): string {
	switch (phase) {
		case "polling": return "accent";
		case "coalescing": return "warning";
		case "queued": return "info";
		case "evaluating": return "info";
		case "awaiting_approval": return "warning";
		case "ready_to_merge": return "success";
		case "paused": return "muted";
		case "stopped": return "success";
		case "error": return "error";
	}
}

function phaseBadgeText(state: WatchState, now: number): string {
	if (state.busy) {
		switch (state.busy.action) {
			case "approve":
				return state.busy.total && state.busy.completed !== undefined
					? `Applying ${state.busy.completed}/${state.busy.total}`
					: "Applying…";
			case "merge": return "Merging…";
			case "now": return "Polling…";
			case "resume": return "Resuming…";
		}
	}
	switch (state.phase) {
		case "polling": return "Watching";
		case "coalescing": {
			const left = state.quietDeadline !== undefined ? Math.max(0, state.quietDeadline - now) : state.config.quietMs;
			return `Quiet ${formatCountdown(left)}`;
		}
		case "queued": return "Queued";
		case "evaluating": {
			const reviewing = state.activeBatch?.previousHeadOid || state.activeBatch?.items.some(i => i.kind === "review_request");
			return `Wave #${state.activeBatch?.waveNumber ?? state.waveSeq} ${reviewing ? "reviewing" : "evaluating"}`;
		}
		case "awaiting_approval": return "Needs approval";
		case "ready_to_merge": return "Ready to merge";
		case "paused": return "Paused";
		case "stopped": return state.prState === "MERGED" ? "Merged" : "Stopped";
		case "error": return "Poll error";
	}
}

function verdictStyle(verdict: VerdictKind, status: ThreadVerdict["status"]): { glyph: string; tone: string; label: string } {
	if (status === "failed") return { glyph: "×", tone: "error", label: "failed" };
	if (status === "pending_approval") {
		const prefix = verdict === "valid-complex"
			? "needs you"
			: verdict === "declined"
				? "reply queued"
				: verdict === "reviewed"
					? "review queued"
					: "approval";
		return { glyph: "!", tone: "warning", label: prefix };
	}
	switch (verdict) {
		case "valid-simple": return { glyph: "✓", tone: "success", label: "verified" };
		case "valid-complex": return { glyph: "!", tone: "warning", label: "escalated" };
		case "declined": return { glyph: "–", tone: "muted", label: "declined" };
		case "question": return { glyph: "?", tone: "info", label: "question" };
		case "reviewed": return { glyph: "✓", tone: "info", label: "reviewed" };
	}
}

function aggregateCounts(state: WatchState): { fixed: number; escalated: number; declined: number; pending: number } {
	let fixed = 0;
	let escalated = 0;
	let declined = 0;
	for (const wave of state.waves) {
		for (const v of wave.verdicts) {
			if (v.verdict === "valid-simple" && v.status === "applied") fixed++;
			else if (v.verdict === "valid-complex") escalated++;
			else if (v.verdict === "declined") declined++;
		}
	}
	const pending = (state.pendingPlan?.verdicts.length ?? 0) + (state.pendingPlan?.pushRequested ? 1 : 0);
	return { fixed, escalated, declined, pending };
}

interface WatchViewSummary {
	readonly readiness: MergeReadiness;
	readonly counts: { fixed: number; escalated: number; declined: number; pending: number };
	readonly review: { short: string; full: string; tone: string } | undefined;
	readonly ci: { short: string; full: string; tone: string } | undefined;
	readonly mergePolicy: { short: string; full: string; tone: string; held: boolean } | undefined;
	readonly mergeBlocker: string | undefined;
	readonly canUpdateBranch: boolean;
	readonly trustSummary: string;
	readonly mergeStateLabel: string;
}

function summarizeWatchView(state: WatchState): WatchViewSummary {
	const readiness = evaluateMergeReadiness(state);
	const counts = aggregateCounts(state);

	const review = readiness.approved
		? { short: "approved", full: "Approved", tone: "success strong" }
		: state.viewerReviewRequested
			? state.reviewDecision === "CHANGES_REQUESTED"
				? { short: "re-review requested", full: "Re-review requested", tone: "warning strong" }
				: { short: "review requested", full: "Review requested", tone: "accent strong" }
			: state.reviewDecision === "CHANGES_REQUESTED"
				? { short: "changes requested", full: "Changes requested", tone: "warning strong" }
				: undefined;

	const ci = state.checksState === "SUCCESS"
		? { short: "green", full: "CI green", tone: "success strong" }
		: state.checksState === "FAILURE" || state.checksState === "ERROR"
			? { short: "failing", full: "CI failing", tone: "error strong" }
			: state.checksState === "PENDING" || state.checksState === "EXPECTED"
				? { short: "running", full: "CI running", tone: "info" }
				: undefined;

	const mergeBlocker = state.config.mergePolicy !== "off"
		&& !readiness.ready
		&& readiness.approved
		&& readiness.checksGreen
		&& (readiness.ownPr || state.config.allowMergeOthers)
		&& state.prState === "OPEN"
		&& !state.isDraft
		&& state.unresolvedCount === 0
		&& state.pendingItems.length === 0
		&& !state.pendingPlan
		&& !state.activeBatch
		? readiness.reason
		: undefined;

	const canUpdateBranch = state.prState === "OPEN"
		&& state.mergeStateStatus === "BEHIND"
		&& state.mergeable !== "CONFLICTING";

	let mergePolicy: WatchViewSummary["mergePolicy"];
	if (state.config.mergePolicy !== "off") {
		const held = !readiness.ownPr && !state.config.allowMergeOthers;
		const blockerShort = mergeBlocker
			? state.mergeStateStatus === "BEHIND"
				? "behind"
				: state.mergeable === "CONFLICTING"
					? "conflicts"
					: "blocked"
			: undefined;
		const short = held
			? `${state.config.mergePolicy} (own PRs only)`
			: blockerShort
				? `${state.config.mergePolicy} (${blockerShort})`
				: `${state.config.mergePolicy} (${readiness.method})`;
		const full = held
			? `${state.config.mergePolicy} (${readiness.method}) — held: ${readiness.reason}`
			: mergeBlocker
				? `${state.config.mergePolicy} (${readiness.method}) — ${mergeBlocker}`
				: !readiness.ownPr && state.config.allowMergeOthers
					? `${state.config.mergePolicy} (${readiness.method}) — including ${state.prAuthor ? `@${sanitizeLine(state.prAuthor, 30)}'s PR` : "others' PR"}`
					: `${state.config.mergePolicy} (${readiness.method})`;
		const tone = held
			? "dim"
			: mergeBlocker
				? "warning strong"
				: state.config.mergePolicy === "auto"
					? "info strong"
					: "accent";
		mergePolicy = { short, full, tone, held };
	}

	const trustSummary = state.isPrivate
		? "All reviewers (private repo)"
		: state.config.allowAuthors.includes("*")
			? "All reviewers (--allow=*)"
			: `Collaborators, GitHub bots${state.config.allowAuthors.length ? `, ${state.config.allowAuthors.join(", ")}` : ""}`;

	const mergeStateLabel = state.mergeStateStatus ? state.mergeStateStatus.toLowerCase() : "unknown";

	return { readiness, counts, review, ci, mergePolicy, mergeBlocker, canUpdateBranch, trustSummary, mergeStateLabel };
}

interface ButtonOpts {
	variant?: "default" | "primary" | "danger" | "quiet";
	icon?: string;
	busy?: boolean;
	disabled?: boolean | string;
}

function btn(
	rt: JsxRuntime,
	id: WatchAction,
	text: string,
	variantOrOpts?: "primary" | "danger" | "quiet" | ButtonOpts,
): unknown {
	const opts: ButtonOpts = typeof variantOrOpts === "string" ? { variant: variantOrOpts } : (variantOrOpts ?? {});
	return el(rt, "button", {
		role: "omp.btn",
		size: "sm",
		text,
		...(opts.icon ? { icon: opts.icon } : {}),
		...(opts.variant && opts.variant !== "default" ? { variant: opts.variant } : {}),
		...(opts.busy ? { busy: true } : {}),
		...(opts.disabled ? { disabled: opts.disabled } : {}),
		actions: { click: id },
	}, `btn-${id}`);
}

function watchCardMenu(state: WatchState): unknown[] {
	const method = resolveMergeMethod(state.config.mergeMethod, state.allowedMergeMethods);
	const canUpdateBranch = state.prState === "OPEN" && state.mergeStateStatus === "BEHIND" && state.mergeable !== "CONFLICTING";
	return [
		...(state.phase === "ready_to_merge" ? [{ id: "merge", label: `Merge PR (${method})` }, "-"] : []),
		...(canUpdateBranch ? [{ id: "update_branch", label: `Update branch from ${state.baseBranch || "base"}` }, "-"] : []),
		{ id: "config", label: "Configure watch…", icon: "sliders" },
		{ id: "details", label: "Open dashboard", icon: "list" },
		"-",
		state.phase === "paused"
			? { id: "resume", label: "Resume watch" }
			: { id: "pause", label: "Pause watch" },
		{ id: "now", label: state.phase === "coalescing" ? "Evaluate now" : "Poll now" },
		{ id: "compact", label: state.collapsed ? "Expand card" : "Compact card" },
		"-",
		{ id: "stop", label: "Stop watch", danger: true },
	];
}

function busyProgressNode(rt: JsxRuntime, busy: NonNullable<WatchState["busy"]>): unknown {
	const hasProgress = busy.total !== undefined && busy.total > 0 && busy.completed !== undefined && busy.completed > 0;
	const labelText = sanitizeLine(busy.label, 80);
	return el(rt, "progress", {
		value: hasProgress ? Math.min(1, busy.completed! / busy.total!) : null,
		tone: "info",
		label: [{ t: labelText, s: "info", fx: "shimmer" }],
	}, "busy-progress");
}

export function formatWatchStatus(state: WatchState, now: number): string {
	const pr = `${state.target.name}#${state.target.number}`;
	if (state.busy) return `PR ${pr} · ${sanitizeLine(state.busy.label, 80)}`;
	switch (state.phase) {
		case "coalescing": {
			const left = state.quietDeadline !== undefined ? formatCountdown(state.quietDeadline - now) : "";
			return `PR ${pr} · quiet ${left} (${state.pendingItems.length} new)`;
		}
		case "awaiting_approval": {
			const n = (state.pendingPlan?.verdicts.length ?? 0) + (state.pendingPlan?.pushRequested ? 1 : 0);
			return `PR ${pr} · ${n} awaiting /watch approve`;
		}
		case "ready_to_merge": {
			const method = resolveMergeMethod(state.config.mergeMethod, state.allowedMergeMethods);
			return `PR ${pr} · approved & CI green — /watch merge (${method})`;
		}
		case "evaluating": {
			const reviewing = state.activeBatch?.previousHeadOid || state.activeBatch?.items.some(i => i.kind === "review_request");
			return `PR ${pr} · ${reviewing ? "reviewing" : "evaluating"} wave #${state.activeBatch?.waveNumber ?? state.waveSeq}`;
		}
		case "queued": return `PR ${pr} · wave queued`;
		case "paused": return `PR ${pr} · watch paused`;
		case "error": return `PR ${pr} · poll error`;
		default: {
			if (state.autoApproval) return `PR ${pr} · ${sanitizeLine(state.autoApproval.status, 120)}`;
			const view = summarizeWatchView(state);
			if (view.mergeBlocker) {
				return `PR ${pr} · approved & CI green — ${view.mergeBlocker}`;
			}
			return `PR ${pr} · watching (${state.unresolvedCount} open)`;
		}
	}
}

export function renderWatchWidget(
	state: WatchState,
	now: number,
	onAction?: (action: WatchAction) => void,
	rt: JsxRuntime | undefined = hostRuntime,
): unknown {
	if (!rt) return undefined;
	const busy = state.busy;
	const tone = busy ? "info" : phaseTone(state.phase);
	const prLabel = `${sanitizeLine(state.target.name, 60)}#${state.target.number}`;
	const headShort = shortOid(state.knownHeadOid);
	const view = summarizeWatchView(state);
	const { counts, readiness } = view;
	const handleAction = onAction
		? (act: string) => {
			if (isWatchAction(act)) onAction(act);
		}
		: undefined;

	const isActive = Boolean(busy) || state.phase === "polling" || state.phase === "coalescing" || state.phase === "evaluating";

	if (state.collapsed) {
		const compactStats = counts.fixed > 0
			? ` · ${state.unresolvedCount} open · ${counts.fixed} fixed`
			: ` · ${state.unresolvedCount} open`;
		const compactChildren: unknown[] = [
			isActive
				? el(rt, "spinner", { style: "orbit", tone, aria: phaseBadgeText(state, now), shrink: 0 })
				: el(rt, "text", { spans: [{ t: "●", s: `${tone} strong` }], shrink: 0 }),
			el(rt, "text", {
				spans: [
					{ t: prLabel, s: "strong" },
					{ t: compactStats, s: "muted" },
				],
				grow: 1,
				shrink: 1,
				basis: 0,
				truncate: "end",
			}),
			el(rt, "badge", { text: phaseBadgeText(state, now), tone, shrink: 0 }),
			el(rt, "buttons", {
				variant: "toolbar",
				shrink: 0,
				children: [
					...(state.phase === "awaiting_approval"
						? [btn(rt, "approve", busy?.action === "approve" ? "Applying…" : "Approve", { variant: "primary", busy: busy?.action === "approve", disabled: Boolean(busy && busy.action !== "approve") })]
						: state.phase === "ready_to_merge"
							? [btn(rt, "merge", busy?.action === "merge" ? "Merging…" : "Merge", { variant: "primary", busy: busy?.action === "merge", disabled: Boolean(busy && busy.action !== "merge") })]
							: state.phase === "polling" && view.canUpdateBranch
								? [btn(rt, "update_branch", busy?.action === "update_branch" ? "Updating…" : "Update", { variant: "primary", busy: busy?.action === "update_branch", disabled: Boolean(busy && busy.action !== "update_branch") })]
								: []),
					btn(rt, "compact", "Expand", "quiet"),
					btn(rt, "stop", "Stop", "danger"),
				],
			}),
		];
		return el(rt, "card", {
			role: "omp.widget.pr_watch",
			variant: "bare",
			tone,
			title: "Click to configure this watch",
			actions: { click: "config", menu: watchCardMenu(state) },
			...(handleAction ? { onAction: handleAction } : {}),
			children: el(rt, "row", { gap: "sm", align: "center", children: compactChildren }),
		}, "pr-watch-compact");
	}

	const head: Span[] = [
		{ t: "PR Watch", s: "toolTitle strong" },
		{ t: ` · ${prLabel}`, s: "strong" },
		...(state.branch ? [{ t: ` · ${sanitizeLine(state.branch, 48)}${headShort ? ` @ ${headShort}` : ""}`, s: "dim" }] : []),
	];

	const statusRowChildren: unknown[] = [
		...(isActive ? [el(rt, "spinner", { style: "orbit", tone, aria: phaseBadgeText(state, now), shrink: 0 })] : []),
		el(rt, "text", {
			spans: [{ t: sanitizeLine(state.title, 120), s: "muted" }],
			grow: 1,
			shrink: 1,
			basis: 0,
			truncate: "end",
		}),
		el(rt, "badge", { text: state.config.mode === "auto" ? "gate: auto" : "gate: ask", tone: state.config.mode === "auto" ? "info" : "muted", shrink: 0 }),
		el(rt, "badge", { text: phaseBadgeText(state, now), tone, shrink: 0 }),
		el(rt, "elapsed", { age: Math.max(0, now - state.startedAt), format: "short", shrink: 0 }),
	];

	const bodyChildren: unknown[] = [
		el(rt, "row", { gap: "sm", align: "center", children: statusRowChildren }),
	];

	if (busy) {
		bodyChildren.push(busyProgressNode(rt, busy));
	} else if (state.phase === "coalescing" && state.quietDeadline !== undefined) {
		const total = Math.max(1, state.config.quietMs);
		const remaining = Math.max(0, state.quietDeadline - now);
		const elapsed = Math.max(0, total - remaining);
		const ratio = Math.min(1, Math.max(0, elapsed / total));
		const threadCount = new Set(state.pendingItems.map(item => item.threadId ?? item.id)).size;
		const label = `${state.pendingItems.length} new (${threadCount} ${threadCount === 1 ? "thread" : "threads"}) · ${Math.round(elapsed / 1000)}s / ${Math.round(total / 1000)}s quiet`;
		bodyChildren.push(el(rt, "progress", { value: ratio, tone: "warning", label }));
	}

	if (state.phase === "paused" && state.pauseReason) {
		bodyChildren.push(el(rt, "text", {
			spans: [
				{ t: "! ", s: "warning strong" },
				{ t: sanitizeLine(state.pauseReason, 160), s: "warning" },
			],
			truncate: "end",
		}));
	}

	if (state.lastError) {
		bodyChildren.push(el(rt, "text", {
			spans: [
				{ t: "× ", s: "error strong" },
				{ t: sanitizeLine(state.lastError, 160), s: "error" },
			],
			truncate: "end",
		}));
	}

	if (state.mergeError) {
		bodyChildren.push(el(rt, "text", {
			spans: [
				{ t: "× Merge failed: ", s: "error strong" },
				{ t: sanitizeLine(state.mergeError, 140), s: "error" },
			],
			truncate: "end",
		}));
	}

	const kvItems: Array<{ k: string; v: Span[] }> = [
		{ k: "unresolved", v: [{ t: String(state.unresolvedCount), s: state.unresolvedCount > 0 ? "strong" : "muted" }] },
	];
	if (counts.fixed > 0) kvItems.push({ k: "fixed", v: [{ t: String(counts.fixed), s: "success strong" }] });
	if (counts.escalated > 0) kvItems.push({ k: "escalated", v: [{ t: String(counts.escalated), s: "warning strong" }] });
	if (counts.declined > 0) kvItems.push({ k: "declined", v: [{ t: String(counts.declined), s: "muted" }] });
	if (view.review) kvItems.push({ k: "review", v: [{ t: view.review.short, s: view.review.tone }] });
	if (view.ci) kvItems.push({ k: "ci", v: [{ t: view.ci.short, s: view.ci.tone }] });
	if (view.mergePolicy) kvItems.push({ k: "merge", v: [{ t: view.mergePolicy.short, s: view.mergePolicy.tone }] });
	if (state.config.mode === "auto") {
		kvItems.push({ k: "auto-push", v: [{ t: `${state.autoPushCount}/${state.config.maxAutoPushes}`, s: "info" }] });
	} else if (state.totalPushes > 0) {
		kvItems.push({ k: "pushed", v: [{ t: String(state.totalPushes), s: "success" }] });
	}
	if ((state.phase === "polling" || state.phase === "ready_to_merge") && state.nextPollAt !== undefined) {
		kvItems.push({ k: "next", v: [{ t: formatCountdown(state.nextPollAt - now), s: "dim" }] });
	} else if (state.phase === "awaiting_approval") {
		kvItems.push({ k: "queued", v: [{ t: `${counts.pending} pending`, s: "warning strong" }] });
	}
	bodyChildren.push(el(rt, "kv", { layout: "inline", items: kvItems }));

	if (state.phase === "ready_to_merge" && !busy) {
		bodyChildren.push(el(rt, "text", {
			spans: [
				{ t: "✓ ", s: "success strong" },
				{
					t: `Approved & CI green — ready to ${readiness.method}-merge${headShort ? ` ${headShort}` : ""}${state.baseBranch ? ` → ${sanitizeLine(state.baseBranch, 36)}` : ""}`,
					s: "success",
				},
			],
			truncate: "end",
		}));
	} else if (state.phase === "polling" && !busy && state.autoApproval) {
		bodyChildren.push(el(rt, "text", { spans: [{ t: sanitizeLine(state.autoApproval.status, 160), s: "info" }], truncate: "end" }));
	} else if (state.phase === "polling" && !busy && view.mergeBlocker) {
		bodyChildren.push(el(rt, "text", {
			spans: [
				{ t: "! ", s: "warning strong" },
				{
					t: `Approved & CI green — ${view.mergeBlocker}${view.canUpdateBranch ? ` (click Update branch or /watch update-branch)` : ""}`,
					s: "warning",
				},
			],
			truncate: "end",
		}));
	}

	// Group preview lines tightly without blank rows between entries.
	if (state.phase === "awaiting_approval" && state.pendingPlan) {
		const plan = state.pendingPlan;
		const previewRows: unknown[] = [];
		if (plan.pushRequested) {
			previewRows.push(el(rt, "text", {
				spans: [
					{ t: "↑ ", s: plan.pushStale ? "error strong" : "warning strong" },
					{
						t: plan.pushStale
							? "Remote PR head moved — reconcile before pushing"
							: `Ready to push ${shortOid(plan.localHead)} → ${sanitizeLine(state.branch, 40)}`,
						s: plan.pushStale ? "error" : "strong",
					},
				],
				truncate: "end",
			}));
		}
		if (state.config.mode === "auto") {
			const reasons = [...new Set(plan.verdicts.map(v => v.gateReason).filter((r): r is string => Boolean(r)))];
			if (reasons.length > 0) {
				previewRows.push(el(rt, "text", {
					spans: [
						{ t: "Held in auto mode: ", s: "dim strong" },
						{ t: sanitizeLine(reasons.slice(0, 2).join(" · "), 120), s: "dim" },
					],
					truncate: "end",
				}));
			}
		}
		for (const v of plan.verdicts.slice(0, 3)) {
			const style = verdictStyle(v.verdict, v.status);
			const loc = v.path
				? `${sanitizeLine(v.path, 40)}${v.line ? `:${v.line}` : ""}`
				: v.verdict === "reviewed"
					? "PR review"
					: "conversation";
			previewRows.push(el(rt, "text", {
				spans: [
					{ t: `${style.glyph} `, s: `${style.tone} strong` },
					{ t: `${loc} `, s: "strong" },
					{ t: `@${sanitizeLine(v.author, 24)} · `, s: "dim" },
					{ t: sanitizeLine(v.summary, 84), s: "muted" },
				],
				truncate: "end",
			}, `pending-${v.itemId}`));
		}
		if (plan.verdicts.length > 3) {
			previewRows.push(el(rt, "text", {
				spans: [{ t: `… +${plan.verdicts.length - 3} more in /watch details`, s: "dim" }],
			}));
		}
		if (previewRows.length > 0) {
			bodyChildren.push(el(rt, "col", { gap: "none", children: previewRows }));
		}
	} else if (state.phase === "coalescing" && state.pendingItems.length > 0) {
		const previewRows = state.pendingItems.slice(0, 2).map(item => {
			const loc = item.path
				? `${sanitizeLine(item.path, 38)}${item.line ? `:${item.line}` : ""}`
				: item.kind === "review_request"
					? "PR review"
					: item.kind;
			return el(rt, "text", {
				spans: [
					{ t: "• ", s: item.trusted ? "warning" : "muted" },
					{ t: `${loc} `, s: "strong" },
					{ t: `@${sanitizeLine(item.author, 24)}${item.trusted ? "" : " (untrusted)"} · `, s: "dim" },
					{ t: sanitizeLine(item.body, 78), s: "muted" },
				],
				truncate: "end",
			}, `new-${item.id}`);
		});
		bodyChildren.push(el(rt, "col", { gap: "none", children: previewRows }));
	}

	const buttons: unknown[] = [];
	if (state.phase === "awaiting_approval") {
		const approving = busy?.action === "approve";
		const approveLabel = approving
			? "Applying…"
			: (state.pendingPlan?.pushRequested ? "Approve & Push" : "Approve");
		buttons.push(
			btn(rt, "approve", approveLabel, { variant: "primary", busy: approving, disabled: Boolean(busy && !approving) }),
			btn(rt, "skip", "Skip", { disabled: Boolean(busy) }),
			btn(rt, "config", "Config", { icon: "sliders" }),
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	} else if (state.phase === "ready_to_merge") {
		const merging = busy?.action === "merge";
		buttons.push(
			btn(rt, "merge", merging ? "Merging…" : `Merge (${readiness.method})`, { variant: "primary", busy: merging, disabled: Boolean(busy && !merging) }),
			btn(rt, "skip", "Later", { disabled: Boolean(busy) }),
			btn(rt, "config", "Config", { icon: "sliders" }),
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	} else if (state.phase === "coalescing") {
		const polling = busy?.action === "now";
		buttons.push(
			btn(rt, "now", polling ? "Evaluating…" : "Eval now", { variant: "primary", busy: polling, disabled: Boolean(busy && !polling) }),
			btn(rt, "pause", "Pause", { disabled: Boolean(busy) }),
			btn(rt, "config", "Config", { icon: "sliders" }),
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	} else if (state.phase === "paused") {
		const resuming = busy?.action === "resume";
		buttons.push(
			btn(rt, "resume", resuming ? "Resuming…" : "Resume", { variant: "primary", busy: resuming, disabled: Boolean(busy && !resuming) }),
			btn(rt, "config", "Config", { icon: "sliders" }),
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	} else {
		const polling = busy?.action === "now";
		const updating = busy?.action === "update_branch";
		if (state.phase === "polling" && view.canUpdateBranch) {
			buttons.push(
				btn(rt, "update_branch", updating ? "Updating…" : "Update branch", { variant: "primary", busy: updating, disabled: Boolean(busy && !updating) }),
			);
		}
		buttons.push(
			btn(rt, "now", polling ? "Polling…" : "Poll now", { busy: polling, disabled: Boolean(busy && !polling) }),
			btn(rt, "pause", "Pause", { disabled: Boolean(busy) }),
			btn(rt, "config", "Config", { icon: "sliders" }),
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	}

	bodyChildren.push(el(rt, "buttons", { variant: "toolbar", children: buttons }));

	return el(rt, "card", {
		role: "omp.widget.pr_watch",
		tone,
		head,
		title: "Click to configure this watch",
		actions: { click: "config", menu: watchCardMenu(state) },
		...(handleAction ? { onAction: handleAction } : {}),
		children: el(rt, "col", { gap: "xs", children: bodyChildren }),
	}, "pr-watch-full");
}

function summarizeWave(wave: WaveRecord) {
	let fixed = 0;
	let needsYou = 0;
	let declined = 0;
	let questions = 0;
	let reviewed = 0;
	let failed = 0;
	for (const v of wave.verdicts) {
		if (v.status === "failed") failed++;
		else if (v.status === "pending_approval" || v.verdict === "valid-complex") needsYou++;
		else if (v.verdict === "valid-simple") fixed++;
		else if (v.verdict === "declined") declined++;
		else if (v.verdict === "question") questions++;
		else if (v.verdict === "reviewed") reviewed++;
	}
	const tone = failed > 0
		? "error"
		: needsYou > 0
			? "warning"
			: fixed > 0
				? "success"
				: reviewed > 0
					? "info"
					: "muted";
	return { fixed, needsYou, declined, questions, reviewed, failed, tone };
}

function renderWaveVerdictRows(wave: WaveRecord, expanded: boolean, rt: JsxRuntime): unknown[] {
	const rows: unknown[] = [];
	if (wave.summary) {
		rows.push(el(rt, "text", { spans: [{ t: sanitizeLine(wave.summary, 180), s: "muted" }] }));
	}
	for (const v of wave.verdicts) {
		const style = verdictStyle(v.verdict, v.status);
		const loc = v.path
			? `${sanitizeLine(v.path, 48)}${v.line ? `:${v.line}` : ""}`
			: v.verdict === "reviewed"
				? "PR review"
				: "conversation";
		const outcome = [
			v.verdict === "reviewed" ? undefined : v.fixedCommit ? `fix @ ${shortOid(v.fixedCommit)}` : style.label,
			...describeVerdictPublication(v),
			v.status === "failed" ? `failed: ${sanitizeLine(v.error ?? "error", 60)}` : undefined,
		].filter(Boolean).join(" · ");

		const rowSpans: Span[] = [
			{ t: `${style.glyph} `, s: `${style.tone} strong` },
			{ t: `${loc} `, s: "strong" },
			{ t: `@${sanitizeLine(v.author, 24)} · `, s: "dim" },
			{ t: `[${outcome}] `, s: style.tone },
			{ t: sanitizeLine(v.summary, 88), s: "muted" },
		];

		if (expanded && (v.reasoning || v.reply || v.resolveDeniedReason)) {
			const detailLines: string[] = [];
			if (v.reasoning) detailLines.push(`**Reasoning:** ${v.reasoning}`);
			if (v.reply) detailLines.push(`**${v.replied ? "Posted" : "Drafted"} reply:**\n\n> ${v.reply.replace(/\n/g, "\n> ")}`);
			if (v.resolveDeniedReason) detailLines.push(`**Resolution note:** ${v.resolveDeniedReason}`);
			rows.push(el(rt, "section", {
				head: rowSpans,
				collapsible: true,
				collapsed: false,
				children: el(rt, "md", { text: detailLines.join("\n\n") }),
			}, `wave-${wave.waveNumber}-${v.itemId}`));
		} else {
			rows.push(el(rt, "text", { spans: rowSpans, truncate: "end" }, `wave-${wave.waveNumber}-${v.itemId}`));
		}
	}
	return rows;
}

export function renderWaveCard(
	wave: WaveRecord,
	options: RenderOptions | undefined,
	rt: JsxRuntime | undefined = hostRuntime,
): unknown {
	if (!rt) return undefined;
	const expanded = options?.expanded === true;
	const stats = summarizeWave(wave);

	const headerChildren: unknown[] = [
		el(rt, "text", {
			spans: [
				{ t: `Wave #${wave.waveNumber}`, s: "toolTitle strong" },
				{ t: ` · ${sanitizeLine(wave.target.name, 60)}#${wave.target.number}`, s: "muted" },
			],
			truncate: "end",
		}),
	];
	if (stats.fixed > 0) headerChildren.push(el(rt, "badge", { text: `${stats.fixed} verified`, tone: "success", shrink: 0 }));
	if (stats.reviewed > 0) headerChildren.push(el(rt, "badge", { text: `${stats.reviewed} reviewed`, tone: "info", shrink: 0 }));
	if (stats.needsYou > 0) headerChildren.push(el(rt, "badge", { text: `${stats.needsYou} needs you`, tone: "warning", shrink: 0 }));
	if (stats.declined > 0) headerChildren.push(el(rt, "badge", { text: `${stats.declined} declined`, tone: "muted", shrink: 0 }));
	if (stats.questions > 0) headerChildren.push(el(rt, "badge", { text: `${stats.questions} question${stats.questions === 1 ? "" : "s"}`, tone: "info", shrink: 0 }));
	if (stats.failed > 0) headerChildren.push(el(rt, "badge", { text: `${stats.failed} failed`, tone: "error", shrink: 0 }));
	if (wave.pushedOid) {
		headerChildren.push(
			el(rt, "text", { spans: [{ t: `pushed ${shortOid(wave.pushedOid)}`, s: "success dim" }], shrink: 0 }),
		);
	}

	const rows: unknown[] = [
		el(rt, "row", { gap: "sm", align: "center", wrap: true, children: headerChildren }),
		...(wave.approval ? [el(rt, "text", { spans: [{ t: sanitizeLine(wave.approval, 180), s: "info" }] })] : []),
		...renderWaveVerdictRows(wave, expanded, rt),
	];

	return el(rt, "card", {
		role: "omp.pr_watch.wave",
		tone: stats.tone,
		collapsible: true,
		collapsed: !expanded,
		preview: { lines: Math.min(6, rows.length) },
		head: [{ t: `PR Watch · Wave #${wave.waveNumber}`, s: "strong" }],
		children: el(rt, "col", { gap: "xs", children: rows }),
	}, `wave-card-${wave.waveNumber}`);
}

function renderHelpSections(rt: JsxRuntime): unknown[] {
	return WATCH_HELP_SECTIONS.map(section =>
		el(rt, "section", {
			head: [{ t: section.title, s: "strong" }],
			children: el(rt, "kv", {
				items: section.entries.map(entry => ({ k: entry.key, v: entry.description })),
			}),
		}, `help-${section.title}`),
	);
}

interface KeyEventLike {
	id?: string;
	key?: string;
	raw?: string;
	text?: string;
	kind?: string;
	ctrl?: boolean;
	alt?: boolean;
	meta?: boolean;
}

export interface WatchDashboardController {
	selectTab: (tab: WatchDashboardTab) => void;
}

export interface WatchDashboardOptions {
	initialTab?: WatchDashboardTab;
	requestRender?: () => void;
	onController?: (ctrl: WatchDashboardController) => void;
}

export function renderWatchDashboard(
	state: WatchState | undefined,
	now: number,
	onAction: (action: WatchAction) => void,
	onClose: () => void,
	options?: WatchDashboardOptions,
	rt: JsxRuntime | undefined = hostRuntime,
	keybindings?: KeybindingsLike,
): unknown {
	if (!rt) return undefined;
	return renderWatchDashboardLive(() => state, () => now, onAction, onClose, options, rt, keybindings);
}

export function renderWatchDashboardLive(
	getState: () => WatchState | undefined,
	getNow: () => number,
	onAction: (action: WatchAction) => void,
	onClose: () => void,
	options?: WatchDashboardOptions,
	rt: JsxRuntime | undefined = hostRuntime,
	keybindings?: KeybindingsLike,
): unknown {
	if (!rt) return undefined;

	const tabRev = createHostSignal(0);
	let tabRevCount = 0;
	let activeTab: WatchDashboardTab = options?.initialTab ?? "overview";

	const setTab = (next: WatchDashboardTab) => {
		if (next === activeTab) return;
		activeTab = next;
		tabRevCount++;
		tabRev?.set(tabRevCount);
		options?.requestRender?.();
	};
	options?.onController?.({ selectTab: setTab });

	const buildOverview = (state: WatchState, now: number): unknown[] => {
		const prLabel = `${sanitizeLine(state.target.name, 70)}#${state.target.number}`;
		const view = summarizeWatchView(state);
		const { readiness } = view;
		const authorSuffix = state.prAuthor ? ` (by @${sanitizeLine(state.prAuthor, 30)})` : "";
		const viewerReview = state.viewerLatestReview;
		const formalReview = viewerReview?.submittedAt && (viewerReview.state === "APPROVED" || viewerReview.state === "CHANGES_REQUESTED")
			? `${viewerReview.state === "APPROVED" ? "Approval" : "Changes requested"} confirmed by GitHub${viewerReview.commitOid ? ` @ ${shortOid(viewerReview.commitOid)}` : ""}`
			: "No approval or change request confirmed in latest viewer review";
		const sections: unknown[] = [
			el(rt, "kv", {
				items: [
					{ k: "Pull Request", v: `${prLabel}${authorSuffix} — ${sanitizeLine(state.title, 90)}` },
					{ k: "Branch", v: `${sanitizeLine(state.branch, 50)} → ${sanitizeLine(state.baseBranch, 30)} @ ${shortOid(state.knownHeadOid)}` },
					{ k: "Status", v: `${phaseBadgeText(state, now)} (gate: ${state.config.mode}, quiet: ${Math.round(state.config.quietMs / 1000)}s)` },
					{ k: "Review / CI", v: `${view.review?.full ?? "Pending review"} · ${view.ci?.full ?? "CI unknown"} · ${view.mergeStateLabel}` },
					{ k: "Your latest GitHub review", v: formalReview },
					{ k: "Merge on ready", v: view.mergePolicy?.full ?? `off (${readiness.method})` },
					{ k: "Auto-push cap", v: `${state.autoPushCount}/${state.config.maxAutoPushes} (total pushed: ${state.totalPushes})` },
					{ k: "Auto-push trust", v: view.trustSummary },
				],
			}),
		];

		if (state.phase === "paused" && state.pauseReason) {
			sections.push(el(rt, "text", {
				spans: [
					{ t: "! ", s: "warning strong" },
					{ t: sanitizeLine(state.pauseReason, 180), s: "warning" },
				],
			}));
		}
		if (state.lastError) {
			sections.push(el(rt, "text", {
				spans: [
					{ t: "× ", s: "error strong" },
					{ t: sanitizeLine(state.lastError, 180), s: "error" },
				],
			}));
		}

		if (state.phase === "ready_to_merge") {
			const merging = state.busy?.action === "merge";
			const mergeNodes: unknown[] = [
				el(rt, "text", {
					spans: [
						{ t: "✓ ", s: "success strong" },
						{
							t: `Approved with green CI and 0 open threads. Ready to ${readiness.method}-merge ${shortOid(state.knownHeadOid)} into ${sanitizeLine(state.baseBranch, 40)}.`,
							s: "success",
						},
					],
				}),
			];
			if (state.mergeError) {
				mergeNodes.push(el(rt, "text", {
					spans: [
						{ t: "× Last merge attempt failed: ", s: "error strong" },
						{ t: sanitizeLine(state.mergeError, 160), s: "error" },
					],
				}));
			}
			if (state.busy && merging) {
				mergeNodes.push(busyProgressNode(rt, state.busy));
			}
			mergeNodes.push(el(rt, "buttons", {
				variant: "toolbar",
				children: [
					btn(rt, "merge", merging ? "Merging…" : `Merge (${readiness.method})`, { variant: "primary", busy: merging, disabled: Boolean(state.busy && !merging) }),
					btn(rt, "skip", "Later", { disabled: Boolean(state.busy) }),
				],
			}));
			sections.push(el(rt, "section", {
				head: [{ t: "Ready to Merge", s: "success strong" }],
				children: el(rt, "col", { gap: "xs", children: mergeNodes }),
			}));
		}

		if (state.pendingPlan) {
			const plan = state.pendingPlan;
			const planNodes: unknown[] = [];
			if (plan.pushRequested) {
				planNodes.push(el(rt, "text", {
					spans: [
						{ t: plan.pushStale ? "× Stale push: " : "↑ Queued push: ", s: plan.pushStale ? "error strong" : "warning strong" },
						{ t: `${shortOid(plan.localHead)} → ${sanitizeLine(state.branch, 50)}`, s: "strong" },
					],
				}));
			}
			for (const v of plan.verdicts) {
				const loc = v.path
					? `${sanitizeLine(v.path, 50)}${v.line ? `:${v.line}` : ""}`
					: v.verdict === "reviewed"
						? "PR review"
						: "conversation";
				const mdParts = [`**${v.verdict}** · @${sanitizeLine(v.author, 30)} · ${sanitizeLine(v.summary, 140)}`];
				if (v.gateReason) mdParts.push(`_Held: ${v.gateReason}_`);
				if (v.reasoning) mdParts.push(v.reasoning);
				const receipts = describeVerdictPublication(v);
				if (receipts.length) mdParts.push(receipts.join(" · "));
				if (v.reply && !v.replied) mdParts.push(`Draft reply:\n> ${v.reply.replace(/\n/g, "\n> ")}`);
				if (v.resolveDeniedReason) mdParts.push(`_Resolution withheld: ${v.resolveDeniedReason}_`);
				planNodes.push(el(rt, "section", {
					head: [{ t: loc, s: "strong" }],
					children: el(rt, "md", { text: mdParts.join("\n\n") }),
				}, `overlay-pending-${v.itemId}`));
			}
			const approving = state.busy?.action === "approve";
			if (state.busy && approving) {
				planNodes.push(busyProgressNode(rt, state.busy));
			}
			planNodes.push(el(rt, "buttons", {
				variant: "toolbar",
				children: [
					btn(rt, "approve", approving ? "Applying…" : (plan.pushRequested ? "Approve & Push" : "Approve"), { variant: "primary", busy: approving, disabled: Boolean(state.busy && !approving) }),
					btn(rt, "skip", "Skip", { disabled: Boolean(state.busy) }),
				],
			}));
			sections.push(el(rt, "section", {
				head: [{ t: `Pending Approval · Wave #${plan.waveNumber}`, s: "warning strong" }],
				children: el(rt, "col", { gap: "xs", children: planNodes }),
			}));
		}

		return sections;
	};

	const buildWaves = (state: WatchState): unknown[] => {
		if (state.waves.length === 0) {
			return [el(rt, "text", { spans: [{ t: "No triage waves recorded yet.", s: "muted" }] })];
		}
		return state.waves.slice(-5).reverse().map(wave => {
			const stats = summarizeWave(wave);
			const summaryParts: string[] = [];
			if (stats.fixed > 0) summaryParts.push(`${stats.fixed} verified`);
			if (stats.reviewed > 0) summaryParts.push(`${stats.reviewed} reviewed`);
			if (stats.needsYou > 0) summaryParts.push(`${stats.needsYou} needs you`);
			if (stats.declined > 0) summaryParts.push(`${stats.declined} declined`);
			if (stats.questions > 0) summaryParts.push(`${stats.questions} question${stats.questions === 1 ? "" : "s"}`);
			if (stats.failed > 0) summaryParts.push(`${stats.failed} failed`);
			if (wave.pushedOid) summaryParts.push(`pushed ${shortOid(wave.pushedOid)}`);
			const headSpans: Span[] = [
				{ t: `Wave #${wave.waveNumber}`, s: `${stats.tone} strong` },
				...(summaryParts.length > 0 ? [{ t: ` · ${summaryParts.join(" · ")}`, s: "muted" }] : []),
			];
			return el(rt, "section", {
				head: headSpans,
				children: el(rt, "col", { gap: "xs", children: renderWaveVerdictRows(wave, true, rt) }),
			}, `dash-wave-${wave.waveNumber}`);
		});
	};

	const buildActivity = (state: WatchState, now: number): unknown[] => {
		if (state.events.length === 0) {
			return [el(rt, "text", { spans: [{ t: "No activity recorded yet.", s: "muted" }] })];
		}
		const eventRows = state.events.slice(-20).reverse().map((ev, idx) =>
			el(rt, "text", {
				spans: [
					{ t: `${formatCountdown(Math.max(0, now - ev.at))} ago  `, s: "dim" },
					{ t: sanitizeLine(ev.text, 120), s: ev.tone },
				],
			}, `ev-${idx}`),
		);
		return [el(rt, "col", { gap: "none", children: eventRows })];
	};

	const buildChildren = (): unknown[] => {
		tabRev?.();
		const state = getState();
		const now = getNow();
		if (!state) {
			return [
				el(rt, "col", { role: "omp.report.body", gap: "sm", children: renderHelpSections(rt) }),
				el(rt, "row", {
					role: "omp.actions",
					gap: "sm",
					align: "center",
					justify: "between",
					wrap: true,
					children: [
						el(rt, "text", { spans: [{ t: "Esc, q, or Enter to close", s: "dim" }] }),
						el(rt, "buttons", {
							variant: "toolbar",
							children: [
								el(rt, "button", {
									role: "omp.btn",
									size: "sm",
									variant: "primary",
									text: "Close",
									keys: ["escape", "enter"],
									actions: { click: "close" },
								}, "btn-help-close"),
							],
						}),
					],
				}),
			];
		}

		const tabItems = [
			{ id: "overview", label: "Overview" },
			{ id: "waves", label: state.waves.length > 0 ? `Waves (${state.waves.length})` : "Waves" },
			{ id: "activity", label: state.events.length > 0 ? `Activity (${state.events.length})` : "Activity" },
			{ id: "help", label: "Help" },
		];

		let body: unknown[];
		switch (activeTab) {
			case "waves": body = buildWaves(state); break;
			case "activity": body = buildActivity(state, now); break;
			case "help": body = renderHelpSections(rt); break;
			default: body = buildOverview(state, now); break;
		}

		return [
			el(rt, "tabs", {
				variant: "underline",
				active: activeTab,
				items: tabItems,
				onSelect: (id: string) => {
					if (isDashboardTab(id)) setTab(id);
				},
			}, "watch-dashboard-tabs"),
			el(rt, "col", { gap: "sm", children: body }),
			el(rt, "col", {
				gap: "none",
				children: [
					el(rt, "buttons", {
						variant: "toolbar",
						children: [
							btn(rt, "now", state.busy?.action === "now" ? "Polling…" : "Poll now", { busy: state.busy?.action === "now", disabled: Boolean(state.busy && state.busy.action !== "now") }),
							state.phase === "paused"
								? btn(rt, "resume", state.busy?.action === "resume" ? "Resuming…" : "Resume", { variant: "primary", busy: state.busy?.action === "resume", disabled: Boolean(state.busy && state.busy.action !== "resume") })
								: btn(rt, "pause", "Pause", { disabled: Boolean(state.busy) }),
							btn(rt, "config", "Config", { icon: "sliders" }),
							btn(rt, "stop", "Stop", "danger"),
							el(rt, "button", { role: "omp.btn", size: "sm", variant: "quiet", text: "Close", keys: ["escape"], actions: { click: "close" } }, "btn-close"),
						],
					}),
					el(rt, "text", { spans: [{ t: "Tab / ← / → switch tabs · 1–4 jump · Esc / q close", s: "dim" }] }),
				],
			}),
		];
	};

	const stepTab = (delta: -1 | 1) => {
		const idx = Math.max(0, DASHBOARD_TABS.indexOf(activeTab));
		setTab(DASHBOARD_TABS[(idx + delta + DASHBOARD_TABS.length) % DASHBOARD_TABS.length]);
	};

	return el(rt, "card", {
		role: "omp.app.pr_watch",
		tone: () => {
			tabRev?.();
			const s = getState();
			return s ? (s.busy ? "info" : phaseTone(s.phase)) : "accent";
		},
		head: () => {
			tabRev?.();
			const s = getState();
			if (!s) return [{ t: "PR Watch · /watch Help", s: "toolTitle strong" }];
			const label = `${sanitizeLine(s.target.name, 70)}#${s.target.number}`;
			return [{ t: `PR Watch · ${label}`, s: "toolTitle strong" }];
		},
		onKey: (ev: KeyEventLike) => {
			if (!ev || ev.kind === "release") return false;
			const isCancel = Boolean(keybindings?.matches?.(ev, "tui.select.cancel"))
				|| ev.id === "escape"
				|| ev.key === "escape"
				|| ev.raw === "\x1b";
			if (isCancel || ev.raw === "q") {
				onClose();
				return true;
			}
			const state = getState();
			if (!state) {
				if (ev.id === "enter" || ev.key === "enter" || ev.raw === "\r" || ev.raw === "\n") {
					onClose();
					return true;
				}
				return false;
			}
			if (ev.id === "tab" || ev.key === "tab" || ev.id === "right" || ev.key === "right") {
				stepTab(1);
				return true;
			}
			if (ev.id === "shift+tab" || ev.key === "shift+tab" || ev.id === "left" || ev.key === "left") {
				stepTab(-1);
				return true;
			}
			if (!ev.ctrl && !ev.alt && !ev.meta) {
				const ch = ev.text ?? ev.raw;
				if (ch === "1" || ch === "2" || ch === "3" || ch === "4") {
					setTab(DASHBOARD_TABS[Number(ch) - 1]);
					return true;
				}
			}
			return false;
		},
		onAction: (act: string) => {
			if (act === "close" || act === "dismiss") {
				onClose();
				return;
			}
			if (isWatchAction(act)) {
				onAction(act);
				if (act === "stop") onClose();
			}
		},
		children: el(rt, "col", { gap: "sm", children: buildChildren }),
	}, "pr-watch-overlay");
}

const QUIET_PRESETS_SEC = [15, 30, 60, 120, 300, 600];
const POLL_PRESETS_SEC = [15, 30, 60, 120, 300];
const MAX_WAIT_PRESETS_SEC = [60, 120, 300, 600, 900, 1800];
const MAX_PUSHES_PRESETS = [0, 1, 3, 5, 10, 20, 50];

const ALL_MERGE_METHOD_OPTIONS: ReadonlyArray<{ value: MergeMethod; label: string; detail: string }> = [
	{ value: "squash", label: "Squash", detail: "Squash commits into one commit on base branch" },
	{ value: "merge", label: "Merge", detail: "Create a merge commit" },
	{ value: "rebase", label: "Rebase", detail: "Rebase and fast-forward commits onto base branch" },
];

const PREFS_TERM_HINT = "↑/↓ move · PgUp/PgDn section · ←/→ step · Enter/Space edit · r reset · Esc/q close";

function formatPresetDuration(seconds: number): string {
	const rounded = Math.max(1, Math.round(seconds));
	if (rounded < 60) return `${rounded}s`;
	if (rounded % 60 === 0) return `${rounded / 60}m`;
	return `${Math.floor(rounded / 60)}m${rounded % 60}s`;
}

function buildPresetLabels(presets: readonly number[], current: number, fmt: (n: number) => string): Record<string, string> {
	const values = [...new Set([...presets, current])].sort((a, b) => a - b);
	const labels: Record<string, string> = {};
	for (const v of values) labels[String(v)] = fmt(v);
	return labels;
}

function customAllowedAuthors(allowAuthors: readonly string[]): string[] {
	return allowAuthors.filter(a => a !== "*");
}

interface PrefsControl {
	k: "choice" | "number" | "switch" | "text" | "action";
	value?: unknown;
	on?: boolean;
	options?: ReadonlyArray<{ value: string; label: string; detail?: string }>;
	min?: number;
	max?: number;
	step?: number;
	labels?: Record<string, string>;
	placeholder?: string;
	mono?: boolean;
	act?: string;
	label?: string;
}

interface PrefsRow {
	id: string;
	label: string;
	hint?: string;
	disabled?: string;
	changed?: boolean;
	defaultLabel?: string;
	control: PrefsControl;
}

interface PrefsSection {
	id: string;
	title: string;
	rows: PrefsRow[];
}

interface PrefsEditingState {
	row: string;
	option?: string;
	draft?: string;
	cursor?: number;
}

interface ConfigRenderCtx {
	readonly ownPr: boolean;
	readonly prAuthorLabel: string;
	readonly effectiveMergeMethod: MergeMethod;
	readonly privateReason: string | undefined;
	readonly customAuthors: string[];
	readonly configChanges: number;
}

interface WatchPrefDef {
	readonly id: string;
	readonly visible?: (state: WatchState, ownPr: boolean) => boolean;
	readonly isChanged?: (state: WatchState) => boolean;
	readonly buildRow: (state: WatchState, ctx: ConfigRenderCtx) => PrefsRow;
	readonly apply?: (state: WatchState, value: unknown) => WatchConfigPatch | "toggle_compact" | undefined;
	readonly resetPatch?: WatchConfigPatch;
}

interface WatchPrefSectionDef {
	readonly id: string;
	readonly title: string;
	readonly rows: readonly WatchPrefDef[];
}

function parseNumericSec(value: unknown): number | undefined {
	const sec = typeof value === "number" ? value : Number(value);
	return Number.isFinite(sec) ? Math.round(sec) * 1000 : undefined;
}

const WATCH_PREF_SECTIONS: readonly WatchPrefSectionDef[] = [
	{
		id: "gate",
		title: "Gate & Automation",
		rows: [
			{
				id: "mode",
				isChanged: s => s.config.mode !== DEFAULT_WATCH_CONFIG.mode,
				resetPatch: { mode: DEFAULT_WATCH_CONFIG.mode },
				buildRow: s => ({
					id: "mode",
					label: "Gate mode",
					hint: s.config.mode === "auto"
						? "Posts feedback, resolves verified fixes and pushes trusted fixes. As reviewer, approves recommended commits after green CI and stops."
						: "Stages replies and pushes for /watch approve before changing GitHub.",
					changed: s.config.mode !== DEFAULT_WATCH_CONFIG.mode,
					defaultLabel: "Ask",
					control: {
						k: "choice",
						value: s.config.mode,
						options: [
							{ value: "ask", label: "Ask", detail: "Approve before pushing or commenting" },
							{ value: "auto", label: "Auto", detail: "Publish feedback and trusted fixes, merge your ready PRs, and approve recommended reviews after green CI" },
						],
					},
				}),
				apply: (_s, value) => value === "ask" || value === "auto" ? { mode: value } : undefined,
			},
			{
				id: "mergePolicy",
				isChanged: s => s.config.mergePolicy !== DEFAULT_WATCH_CONFIG.mergePolicy,
				resetPatch: { mergePolicy: DEFAULT_WATCH_CONFIG.mergePolicy },
				buildRow: (s, ctx) => ({
					id: "mergePolicy",
					label: "Merge when ready",
					hint: !ctx.ownPr && !s.config.allowMergeOthers
						? `Held: PR authored by ${ctx.prAuthorLabel} — enable "${s.prAuthor ? `Allow merging ${ctx.prAuthorLabel}'s PR` : "Allow merging others' PR"}" below or run /watch merge explicitly.`
						: s.config.mergePolicy === "auto"
							? `Auto-merges (${ctx.effectiveMergeMethod}) and stops watching once approved with green CI & 0 open threads.`
							: s.config.mergePolicy === "ask"
								? "Prompts with a Merge button & alert once approved with green CI & 0 open threads."
								: "Keep watching without prompting or merging after approval (own PRs only by default).",
					changed: s.config.mergePolicy !== DEFAULT_WATCH_CONFIG.mergePolicy,
					defaultLabel: "Off",
					control: {
						k: "choice",
						value: s.config.mergePolicy,
						options: [
							{ value: "off", label: "Off", detail: "Keep watching without merging" },
							{ value: "ask", label: "Ask", detail: "Prompt & notify when approved with green CI" },
							{ value: "auto", label: "Auto", detail: "Merge & stop automatically when approved with green CI" },
						],
					},
				}),
				apply: (_s, value) => value === "off" || value === "ask" || value === "auto" ? { mergePolicy: value } : undefined,
			},
			{
				id: "allowMergeOthers",
				visible: (_s, ownPr) => !ownPr,
				isChanged: s => s.config.allowMergeOthers !== DEFAULT_WATCH_CONFIG.allowMergeOthers,
				resetPatch: { allowMergeOthers: DEFAULT_WATCH_CONFIG.allowMergeOthers },
				buildRow: (s, ctx) => ({
					id: "allowMergeOthers",
					label: s.prAuthor ? `Allow merging ${ctx.prAuthorLabel}'s PR` : "Allow merging others' PR",
					hint: "Off by default so approving someone else's PR won't auto-merge it. Explicit /watch merge always works.",
					changed: s.config.allowMergeOthers !== DEFAULT_WATCH_CONFIG.allowMergeOthers,
					defaultLabel: "Off",
					control: { k: "switch", on: s.config.allowMergeOthers },
				}),
				apply: (_s, value) => ({ allowMergeOthers: value === true }),
			},
			{
				id: "mergeMethod",
				isChanged: s => s.config.mergeMethod !== DEFAULT_WATCH_CONFIG.mergeMethod,
				resetPatch: { mergeMethod: DEFAULT_WATCH_CONFIG.mergeMethod },
				buildRow: (s, ctx) => {
					const allowedMethods = s.allowedMergeMethods && s.allowedMergeMethods.length > 0
						? ALL_MERGE_METHOD_OPTIONS.filter(o => s.allowedMergeMethods!.includes(o.value))
						: ALL_MERGE_METHOD_OPTIONS;
					const disabled = s.allowedMergeMethods?.length === 0
						? "Repository disallows merging"
						: s.allowedMergeMethods?.length === 1
							? `Only ${s.allowedMergeMethods[0]} merge is allowed on this repository`
							: undefined;
					return {
						id: "mergeMethod",
						label: "Merge method",
						hint: disabled ? undefined : "Strategy used by Merge when ready and /watch merge.",
						disabled,
						changed: s.config.mergeMethod !== DEFAULT_WATCH_CONFIG.mergeMethod,
						defaultLabel: "Squash",
						control: { k: "choice", value: ctx.effectiveMergeMethod, options: allowedMethods },
					};
				},
				apply: (_s, value) => value === "squash" || value === "merge" || value === "rebase" ? { mergeMethod: value } : undefined,
			},
			{
				id: "maxAutoPushes",
				isChanged: s => s.config.maxAutoPushes !== DEFAULT_WATCH_CONFIG.maxAutoPushes,
				resetPatch: { maxAutoPushes: DEFAULT_WATCH_CONFIG.maxAutoPushes },
				buildRow: s => ({
					id: "maxAutoPushes",
					label: "Auto-push cap",
					hint: `Used ${s.autoPushCount}/${s.config.maxAutoPushes} in this watch. Set to 0 to hold all pushes for approval.`,
					changed: s.config.maxAutoPushes !== DEFAULT_WATCH_CONFIG.maxAutoPushes,
					defaultLabel: String(DEFAULT_WATCH_CONFIG.maxAutoPushes),
					control: {
						k: "number",
						value: s.config.maxAutoPushes,
						min: 0,
						max: 50,
						step: 1,
						labels: buildPresetLabels(MAX_PUSHES_PRESETS, s.config.maxAutoPushes, n => (n === 0 ? "0 (off)" : String(n))),
					},
				}),
				apply: (_s, value) => {
					const num = typeof value === "number" ? value : Number(value);
					return Number.isFinite(num) ? { maxAutoPushes: Math.round(num) } : undefined;
				},
			},
		],
	},
	{
		id: "timing",
		title: "Timing & Coalescing",
		rows: [
			{
				id: "quietMs",
				isChanged: s => s.config.quietMs !== DEFAULT_WATCH_CONFIG.quietMs,
				resetPatch: { quietMs: DEFAULT_WATCH_CONFIG.quietMs },
				buildRow: s => {
					const sec = Math.round(s.config.quietMs / 1000);
					return {
						id: "quietMs",
						label: "Quiet window",
						hint: "Wait this long after the last new comment before waking the agent.",
						changed: s.config.quietMs !== DEFAULT_WATCH_CONFIG.quietMs,
						defaultLabel: formatPresetDuration(DEFAULT_WATCH_CONFIG.quietMs / 1000),
						control: {
							k: "number",
							value: sec,
							min: 5,
							max: 1800,
							step: 15,
							labels: buildPresetLabels(QUIET_PRESETS_SEC, sec, formatPresetDuration),
						},
					};
				},
				apply: (_s, value) => {
					const ms = parseNumericSec(value);
					return ms !== undefined ? { quietMs: ms } : undefined;
				},
			},
			{
				id: "pollMs",
				isChanged: s => s.config.pollMs !== DEFAULT_WATCH_CONFIG.pollMs,
				resetPatch: { pollMs: DEFAULT_WATCH_CONFIG.pollMs },
				buildRow: s => {
					const sec = Math.round(s.config.pollMs / 1000);
					return {
						id: "pollMs",
						label: "Poll interval",
						hint: "How often to poll GitHub while idle (coalescing polls at <= 15s).",
						changed: s.config.pollMs !== DEFAULT_WATCH_CONFIG.pollMs,
						defaultLabel: formatPresetDuration(DEFAULT_WATCH_CONFIG.pollMs / 1000),
						control: {
							k: "number",
							value: sec,
							min: 5,
							max: 600,
							step: 15,
							labels: buildPresetLabels(POLL_PRESETS_SEC, sec, formatPresetDuration),
						},
					};
				},
				apply: (_s, value) => {
					const ms = parseNumericSec(value);
					return ms !== undefined ? { pollMs: ms } : undefined;
				},
			},
			{
				id: "maxWaitMs",
				isChanged: s => s.config.maxWaitMs !== DEFAULT_WATCH_CONFIG.maxWaitMs,
				resetPatch: { maxWaitMs: DEFAULT_WATCH_CONFIG.maxWaitMs },
				buildRow: s => {
					const sec = Math.round(s.config.maxWaitMs / 1000);
					return {
						id: "maxWaitMs",
						label: "Max coalesce wait",
						hint: "Hard cap before flushing a wave even if comments keep arriving (>= quiet window).",
						changed: s.config.maxWaitMs !== DEFAULT_WATCH_CONFIG.maxWaitMs,
						defaultLabel: formatPresetDuration(DEFAULT_WATCH_CONFIG.maxWaitMs / 1000),
						control: {
							k: "number",
							value: sec,
							min: 10,
							max: 1800,
							step: 60,
							labels: buildPresetLabels(MAX_WAIT_PRESETS_SEC, sec, formatPresetDuration),
						},
					};
				},
				apply: (_s, value) => {
					const ms = parseNumericSec(value);
					return ms !== undefined ? { maxWaitMs: ms } : undefined;
				},
			},
		],
	},
	{
		id: "trust",
		title: "Reviewer Trust for Auto-Push",
		rows: [
			{
				id: "trustAll",
				isChanged: s => !s.isPrivate && s.config.allowAuthors.includes("*"),
				resetPatch: { allowAuthors: [] },
				buildRow: (s, ctx) => ({
					id: "trustAll",
					label: "Trust all reviewers",
					hint: ctx.privateReason ? undefined : "Allow automatic pushes for verified simple fixes from any reviewer. Replies don't require trust.",
					disabled: ctx.privateReason,
					changed: !s.isPrivate && s.config.allowAuthors.includes("*"),
					defaultLabel: "Off",
					control: { k: "switch", on: s.isPrivate === true || s.config.allowAuthors.includes("*") },
				}),
				apply: (s, value) => {
					const custom = customAllowedAuthors(s.config.allowAuthors);
					return { allowAuthors: value === true ? ["*", ...custom] : custom };
				},
			},
			{
				id: "allowAuthors",
				isChanged: s => !s.isPrivate && customAllowedAuthors(s.config.allowAuthors).length > 0,
				resetPatch: { allowAuthors: [] },
				buildRow: (s, ctx) => ({
					id: "allowAuthors",
					label: "Trusted logins",
					hint: ctx.privateReason ? undefined : "Comma-separated extra GitHub logins trusted on public PRs (collaborators and bots are always trusted).",
					disabled: ctx.privateReason,
					changed: !s.isPrivate && ctx.customAuthors.length > 0,
					defaultLabel: "None",
					control: {
						k: "text",
						value: ctx.customAuthors.join(", "),
						placeholder: "alice, bob",
						mono: true,
					},
				}),
				apply: (s, value) => {
					const keepWildcard = s.config.allowAuthors.includes("*");
					if (value === null) return { allowAuthors: keepWildcard ? ["*"] : [] };
					if (typeof value !== "string") return undefined;
					const parsed = value
						.split(/[,\s]+/)
						.map(tok => tok.trim().replace(/^@/, "").toLowerCase())
						.filter(tok => tok.length > 0 && !tok.startsWith("-"));
					return { allowAuthors: keepWildcard ? ["*", ...parsed] : parsed };
				},
			},
		],
	},
	{
		id: "actions",
		title: "Display & Actions",
		rows: [
			{
				id: "compact",
				buildRow: s => ({
					id: "compact",
					label: "Compact dock card",
					hint: "Collapse the watch card above the composer to a single status strip.",
					changed: s.collapsed,
					defaultLabel: "Off",
					control: { k: "switch", on: s.collapsed },
				}),
				apply: (s, value) => ((value === true) !== s.collapsed ? "toggle_compact" : undefined),
			},
			{
				id: "details",
				buildRow: () => ({
					id: "details",
					label: "Watch dashboard",
					hint: "Inspect recent waves, pending approvals, and the full activity log.",
					control: { k: "action", act: "details", label: "Open details…" },
				}),
			},
			{
				id: "reset_all",
				buildRow: (_s, ctx) => ({
					id: "reset_all",
					label: "Restore defaults",
					hint: "Reset gate mode, timers, push cap, and trust overrides for this watch.",
					disabled: ctx.configChanges === 0 ? "Already using default watch settings" : undefined,
					control: { k: "action", act: "reset_all", label: "Reset all" },
				}),
			},
		],
	},
];

const PREF_DEF_BY_ID = new Map<string, WatchPrefDef>(
	WATCH_PREF_SECTIONS.flatMap(section => section.rows.map(def => [def.id, def] as const)),
);

const FULL_RESET_PATCH: WatchConfigPatch = Object.assign(
	{},
	...WATCH_PREF_SECTIONS.flatMap(section => section.rows.map(def => def.resetPatch ?? {})),
);

function stepControlValue(control: PrefsControl, delta: -1 | 1): unknown {
	switch (control.k) {
		case "switch":
			return delta > 0;
		case "choice": {
			const opts = control.options ?? [];
			if (opts.length === 0) return undefined;
			const idx = Math.max(0, opts.findIndex(o => o.value === control.value));
			return opts[Math.max(0, Math.min(opts.length - 1, idx + delta))]?.value;
		}
		case "number": {
			if (control.labels) {
				const values = Object.keys(control.labels).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
				if (values.length > 0) {
					const cur = Number(control.value);
					const idx = Math.max(0, values.indexOf(cur));
					return values[Math.max(0, Math.min(values.length - 1, idx + delta))];
				}
			}
			const cur = Number(control.value);
			if (!Number.isFinite(cur)) return undefined;
			const next = cur + delta * (control.step ?? 1);
			const min = control.min ?? -Infinity;
			const max = control.max ?? Infinity;
			return Math.max(min, Math.min(max, next));
		}
		default:
			return undefined;
	}
}

export interface WatchConfigOverlayCallbacks {
	onUpdateConfig: (patch: WatchConfigPatch) => void;
	onAction: (action: WatchAction) => void;
	onClose: () => void;
	requestRender?: () => void;
}

export function renderWatchConfigOverlay(
	state: WatchState,
	callbacks: WatchConfigOverlayCallbacks,
	rt: JsxRuntime | undefined = hostRuntime,
	keybindings?: KeybindingsLike,
): unknown {
	if (!rt) return undefined;
	return renderWatchConfigOverlayLive(() => state, callbacks, rt, keybindings);
}

export function renderWatchConfigOverlayLive(
	getState: () => WatchState | undefined,
	callbacks: WatchConfigOverlayCallbacks,
	rt: JsxRuntime | undefined = hostRuntime,
	keybindings?: KeybindingsLike,
): unknown {
	if (!rt) return undefined;

	const localRev = createHostSignal(0);
	let localRevCount = 0;
	let focusedRow = "mode";
	let editing: PrefsEditingState | undefined;

	const touchLocal = () => {
		localRevCount++;
		localRev?.set(localRevCount);
		callbacks.requestRender?.();
	};

	const countConfigChanges = (state: WatchState): number => {
		let count = 0;
		for (const section of WATCH_PREF_SECTIONS) {
			for (const def of section.rows) {
				if (def.isChanged?.(state)) count++;
			}
		}
		return count;
	};

	const buildSections = (state: WatchState): PrefsSection[] => {
		const ownPr = isPrAuthoredByViewer(state);
		const ctx: ConfigRenderCtx = {
			ownPr,
			prAuthorLabel: state.prAuthor ? `@${sanitizeLine(state.prAuthor, 24)}` : "another user",
			effectiveMergeMethod: resolveMergeMethod(state.config.mergeMethod, state.allowedMergeMethods),
			privateReason: state.isPrivate ? "Private repository — all reviewers are already auto-trusted" : undefined,
			customAuthors: customAllowedAuthors(state.config.allowAuthors),
			configChanges: countConfigChanges(state),
		};
		return WATCH_PREF_SECTIONS.map(section => ({
			id: section.id,
			title: section.title,
			rows: section.rows
				.filter(def => def.visible?.(state, ownPr) ?? true)
				.map(def => def.buildRow(state, ctx)),
		}));
	};

	const findRow = (state: WatchState, rowId: string): PrefsRow | undefined => {
		for (const section of buildSections(state)) {
			const hit = section.rows.find(r => r.id === rowId);
			if (hit) return hit;
		}
		return undefined;
	};

	const applyChange = (item: string, value: unknown): void => {
		const state = getState();
		if (!state) return;
		const def = PREF_DEF_BY_ID.get(item);
		const row = findRow(state, item);
		if (!def || !row || row.disabled) return;

		if (value === null && item !== "allowAuthors") {
			if (def.resetPatch) {
				callbacks.onUpdateConfig(def.resetPatch);
			} else if (item === "compact" && state.collapsed) {
				callbacks.onAction("compact");
			}
		} else if (def.apply) {
			const result = def.apply(state, value);
			if (result === "toggle_compact") callbacks.onAction("compact");
			else if (result) callbacks.onUpdateConfig(result);
		}

		if (editing?.row === item) {
			editing = undefined;
			touchLocal();
		}
	};

	const runAction = (act: string, ev?: { value?: unknown }): void => {
		if (act === "close" || act === "dismiss") {
			if (editing && (typeof ev?.value !== "string" || ev.value === editing.row)) {
				editing = undefined;
				touchLocal();
				return;
			}
			callbacks.onClose();
			return;
		}
		if (act === "reset_all") {
			const state = getState();
			if (!state || countConfigChanges(state) === 0) return;
			editing = undefined;
			callbacks.onUpdateConfig({ ...FULL_RESET_PATCH, allowAuthors: [] });
			touchLocal();
			return;
		}
		if (act === "details") {
			callbacks.onAction("details");
		}
	};

	const activateRow = (rowId: string): void => {
		const state = getState();
		if (!state) return;
		const row = findRow(state, rowId);
		if (!row || row.disabled) return;
		focusedRow = row.id;

		switch (row.control.k) {
			case "switch":
				applyChange(row.id, !row.control.on);
				return;
			case "choice": {
				const opts = row.control.options ?? [];
				if (opts.length === 0) return;
				const idx = opts.findIndex(o => o.value === row.control.value);
				const next = opts[(idx + 1) % opts.length];
				if (next) applyChange(row.id, next.value);
				return;
			}
			case "number":
				editing = { row: row.id, option: String(row.control.value ?? "") };
				touchLocal();
				return;
			case "text": {
				const text = typeof row.control.value === "string" ? row.control.value : "";
				editing = { row: row.id, draft: text, cursor: text.length };
				touchLocal();
				return;
			}
			case "action":
				if (row.control.act) runAction(row.control.act);
				return;
		}
	};

	const isCancelKey = (ev: KeyEventLike): boolean =>
		Boolean(keybindings?.matches?.(ev, "tui.select.cancel"))
		|| ev?.id === "escape"
		|| ev?.key === "escape"
		|| ev?.raw === "\x1b";

	const isEnterKey = (ev: KeyEventLike): boolean =>
		ev?.id === "enter" || ev?.key === "enter" || ev?.raw === "\r" || ev?.raw === "\n";

	// Delegate ↑/↓, PgUp/PgDn, Enter/Space, Esc, and preset-menu navigation to
	// pi-tui's built-in `prefs` widget; handle only inline text editing, single-page
	// ←/→ control stepping, single-row reset, and `q` close here.
	const handleKey = (ev: KeyEventLike): boolean => {
		if (!ev || ev.kind === "release") return false;
		const state = getState();
		if (!state) {
			if (ev.raw === "q") {
				callbacks.onClose();
				return true;
			}
			return false;
		}

		// Inline text editor for trusted logins (explicitly delegated by widgets/prefs.ts).
		if (editing?.row === "allowAuthors") {
			const draft = editing.draft ?? "";
			const cursor = Math.max(0, Math.min(draft.length, editing.cursor ?? draft.length));
			if (isCancelKey(ev)) {
				editing = undefined;
				touchLocal();
				return true;
			}
			if (isEnterKey(ev)) {
				applyChange("allowAuthors", draft);
				editing = undefined;
				touchLocal();
				return true;
			}
			if (ev.id === "backspace" || ev.key === "backspace" || ev.raw === "\x7f" || ev.raw === "\b") {
				if (cursor > 0) {
					editing = { row: "allowAuthors", draft: draft.slice(0, cursor - 1) + draft.slice(cursor), cursor: cursor - 1 };
					touchLocal();
				}
				return true;
			}
			if (ev.id === "delete" || ev.key === "delete") {
				if (cursor < draft.length) {
					editing = { row: "allowAuthors", draft: draft.slice(0, cursor) + draft.slice(cursor + 1), cursor };
					touchLocal();
				}
				return true;
			}
			if (ev.id === "left" || ev.key === "left") {
				editing = { row: "allowAuthors", draft, cursor: Math.max(0, cursor - 1) };
				touchLocal();
				return true;
			}
			if (ev.id === "right" || ev.key === "right") {
				editing = { row: "allowAuthors", draft, cursor: Math.min(draft.length, cursor + 1) };
				touchLocal();
				return true;
			}
			if (ev.id === "home" || ev.key === "home") {
				editing = { row: "allowAuthors", draft, cursor: 0 };
				touchLocal();
				return true;
			}
			if (ev.id === "end" || ev.key === "end") {
				editing = { row: "allowAuthors", draft, cursor: draft.length };
				touchLocal();
				return true;
			}
			const inserted = typeof ev.text === "string" && ev.text.length > 0
				? ev.text
				: (!ev.ctrl && !ev.alt && !ev.meta && typeof ev.raw === "string" && ev.raw.length === 1 && ev.raw >= " " && ev.raw !== "\x7f"
					? ev.raw
					: "");
			if (inserted) {
				const clean = inserted.replace(/[\r\n\t]+/g, " ");
				editing = {
					row: "allowAuthors",
					draft: draft.slice(0, cursor) + clean + draft.slice(cursor),
					cursor: cursor + clean.length,
				};
				touchLocal();
			}
			return true;
		}

		// Number preset menus are driven natively by widgets/prefs.ts.
		if (editing) return false;

		if (ev.raw === "q") {
			callbacks.onClose();
			return true;
		}
		if (ev.id === "left" || ev.key === "left" || ev.id === "right" || ev.key === "right") {
			const row = findRow(state, focusedRow);
			if (!row || row.disabled) return false;
			const next = stepControlValue(row.control, ev.id === "left" || ev.key === "left" ? -1 : 1);
			if (next === undefined) return false;
			applyChange(row.id, next);
			return true;
		}
		if (ev.raw === "r" || ev.id === "backspace" || ev.key === "backspace") {
			const row = findRow(state, focusedRow);
			if (row?.changed && !row.disabled) {
				applyChange(row.id, null);
				return true;
			}
		}
		return false;
	};

	const handlePaste = (ev: { text?: string }): boolean => {
		if (editing?.row !== "allowAuthors" || typeof ev?.text !== "string") return false;
		const draft = editing.draft ?? "";
		const cursor = Math.max(0, Math.min(draft.length, editing.cursor ?? draft.length));
		const clean = ev.text.replace(/[\r\n\t]+/g, " ");
		editing = {
			row: "allowAuthors",
			draft: draft.slice(0, cursor) + clean + draft.slice(cursor),
			cursor: cursor + clean.length,
		};
		touchLocal();
		return true;
	};

	return el(rt, "prefs", {
		title: () => {
			localRev?.();
			const state = getState();
			if (!state) return "PR Watch Config";
			return `Watch Config · #${state.target.number}`;
		},
		lead: () => {
			localRev?.();
			const state = getState();
			if (!state) return "No active PR watch.";
			const prLabel = `${sanitizeLine(state.target.name, 56)}#${state.target.number}`;
			const branch = state.branch ? ` (${sanitizeLine(state.branch, 32)})` : "";
			return `${prLabel}${branch} · Changes apply immediately to this running watch.`;
		},
		pages: () => {
			localRev?.();
			const state = getState();
			const changed = state ? countConfigChanges(state) : 0;
			return [{
				id: "watch",
				label: "Instance",
				icon: "sliders",
				...(changed > 0 ? { changed } : {}),
			}];
		},
		page: "watch",
		sections: () => {
			localRev?.();
			const state = getState();
			return state ? buildSections(state) : [];
		},
		focus: () => {
			localRev?.();
			return focusedRow;
		},
		editing: () => {
			localRev?.();
			return editing ?? null;
		},
		term: { hint: PREFS_TERM_HINT },
		onKey: handleKey,
		onPaste: handlePaste,
		onAction: (act: string, ev?: { value?: unknown }) => runAction(act, ev),
		onChange: (ev: { item?: string; value?: unknown }) => {
			if (typeof ev?.item === "string") applyChange(ev.item, ev.value);
		},
		onSelect: (item: string) => {
			if (typeof item !== "string") return;
			const eq = item.indexOf("=");
			if (eq > 0 && editing && item.slice(0, eq) === editing.row) {
				editing = { ...editing, option: item.slice(eq + 1) };
				touchLocal();
				return;
			}
			focusedRow = item;
			touchLocal();
		},
		onActivate: (item: string) => {
			if (typeof item === "string") activateRow(item);
		},
	}, "pr-watch-config-overlay");
}

function isWatchRecordDetails(value: unknown): value is WatchRecordDetails {
	if (typeof value !== "object" || value === null || Array.isArray(value) || !("wave" in value)) {
		return false;
	}
	const wave = value.wave;
	return typeof wave === "object" && wave !== null && !Array.isArray(wave)
		&& "verdicts" in wave && Array.isArray(wave.verdicts);
}

export function renderWatchRecordCall(args: { summary?: string; verdicts?: unknown[] } | undefined, rt: JsxRuntime | undefined = hostRuntime): unknown {
	if (!rt) return undefined;
	const count = Array.isArray(args?.verdicts) ? args.verdicts.length : 0;
	const summary = typeof args?.summary === "string" ? sanitizeLine(args.summary, 110) : "";
	return el(rt, "col", {
		gap: "xs",
		children: [
			el(rt, "text", {
				spans: [
					{ t: "PR Watch Record", s: "toolTitle strong" },
					{ t: ` · ${count} ${count === 1 ? "verdict" : "verdicts"}`, s: "muted" },
				],
			}),
			...(summary ? [el(rt, "text", { spans: [{ t: summary, s: "dim" }] })] : []),
		],
	});
}

export function renderWatchRecordResult(
	result: { content?: Array<{ type?: string; text?: string }>; details?: unknown } | undefined,
	options: RenderOptions | undefined,
	rt: JsxRuntime | undefined = hostRuntime,
): unknown {
	if (!rt || !result) return undefined;
	if (!isWatchRecordDetails(result.details)) {
		const message = result.content?.[0]?.text;
		return typeof message === "string" && message
			? el(rt, "text", { spans: [{ t: sanitizeLine(message, 220), s: "muted" }] })
			: undefined;
	}
	return renderWaveCard(result.details.wave, options, rt);
}

export function compactWatchRecord(details: unknown): { compact: { label: string; rows: Span[][] } } | undefined {
	if (!isWatchRecordDetails(details)) return undefined;
	const { wave } = details;
	let iconFn: (key: string) => string;
	let isNerd = false;
	try {
		const { symbols } = currentTheme();
		iconFn = (key: string) => symbols.symbol(key);
		isNerd = symbols.preset === "nerd";
	} catch {
		const fallback: Record<string, string> = {
			"status.done": "✓",
			"status.warning": "!",
			"status.error": "×",
			"status.pending": "–",
		};
		iconFn = (key: string) => fallback[key] ?? "•";
	}

	const rows: Span[][] = wave.verdicts.map(v => {
		const style = verdictStyle(v.verdict, v.status);
		const symbolKey = v.status === "failed"
			? "status.error"
			: v.status === "pending_approval" || v.verdict === "valid-complex"
				? "status.warning"
				: (v.verdict === "valid-simple" && v.status === "applied") || v.verdict === "reviewed"
					? "status.done"
					: "status.pending";
		const loc = v.path
			? `${sanitizeLine(v.path, 36)}${v.line ? `:${v.line}` : ""}`
			: v.verdict === "reviewed"
				? "PR review"
				: "conversation";
		return [
			{ t: iconFn(symbolKey), s: isNerd ? `icon ${style.tone}` : style.tone },
			{ t: ` ${loc}`, s: "strong" },
			{ t: `  ${[...(v.verdict === "reviewed" ? [] : [style.label]), ...describeVerdictPublication(v)].join(" · ")}`, s: style.tone },
			{ t: ` · @${sanitizeLine(v.author, 20)}`, s: "dim" },
		];
	});

	const label = `PR Watch Wave #${wave.waveNumber} · ${sanitizeLine(wave.target.name, 48)}#${wave.target.number}${wave.pushedOid ? ` · pushed head ${shortOid(wave.pushedOid)}` : ""} · ${details.pendingApprovalCount} pending`;
	if (wave.approval) rows.unshift([{ t: sanitizeLine(wave.approval, 180), s: "info" }]);
	return { compact: { label, rows } };
}
