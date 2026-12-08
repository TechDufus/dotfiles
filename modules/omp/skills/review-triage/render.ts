import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { DEFAULT_WATCH_CONFIG, evaluateMergeReadiness, isPrAuthoredByViewer, resolveMergeMethod, type WatchConfigPatch } from "./engine";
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

export type WatchAction = "now" | "pause" | "resume" | "details" | "config" | "compact" | "approve" | "merge" | "skip" | "stop";

function isWatchAction(act: string): act is WatchAction {
	return act === "now"
		|| act === "pause"
		|| act === "resume"
		|| act === "details"
		|| act === "config"
		|| act === "compact"
		|| act === "approve"
		|| act === "merge"
		|| act === "skip"
		|| act === "stop";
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
		case "evaluating": return `Wave #${state.activeBatch?.waveNumber ?? state.waveSeq} evaluating`;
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
		const prefix = verdict === "valid-complex" ? "needs you" : verdict === "declined" ? "reply queued" : "approval";
		return { glyph: "!", tone: "warning", label: prefix };
	}
	switch (verdict) {
		case "valid-simple": return { glyph: "✓", tone: "success", label: "fixed" };
		case "valid-complex": return { glyph: "!", tone: "warning", label: "escalated" };
		case "declined": return { glyph: "–", tone: "muted", label: "declined" };
		case "question": return { glyph: "?", tone: "info", label: "answered" };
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
	return [
		...(state.phase === "ready_to_merge" ? [{ id: "merge", label: `Merge PR (${method})` }, "-"] : []),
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
		case "evaluating": return `PR ${pr} · evaluating wave #${state.activeBatch?.waveNumber ?? state.waveSeq}`;
		case "queued": return `PR ${pr} · wave queued`;
		case "paused": return `PR ${pr} · watch paused`;
		case "error": return `PR ${pr} · poll error`;
		default: return `PR ${pr} · watching (${state.unresolvedCount} open)`;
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
	const counts = aggregateCounts(state);
	const handleAction = onAction
		? (act: string) => {
			if (isWatchAction(act)) onAction(act);
		}
		: undefined;

	const isActive = Boolean(busy) || state.phase === "polling" || state.phase === "coalescing" || state.phase === "evaluating";

	if (state.collapsed) {
		const compactChildren: unknown[] = [
			isActive
				? el(rt, "spinner", { style: "orbit", tone, aria: phaseBadgeText(state, now) })
				: el(rt, "text", { spans: [{ t: "●", s: `${tone} strong` }] }),
			el(rt, "text", {
				spans: [
					{ t: prLabel, s: "strong" },
					{ t: ` · ${state.unresolvedCount} open · ${counts.fixed} fixed`, s: "muted" },
				],
				grow: 1,
				shrink: 1,
				basis: 0,
				truncate: "end",
			}),
			el(rt, "badge", { text: phaseBadgeText(state, now), tone }),
			el(rt, "buttons", {
				variant: "toolbar",
				children: [
					...(state.phase === "awaiting_approval"
						? [btn(rt, "approve", busy?.action === "approve" ? "Applying…" : "Approve", { variant: "primary", busy: busy?.action === "approve", disabled: Boolean(busy && busy.action !== "approve") })]
						: state.phase === "ready_to_merge"
							? [btn(rt, "merge", busy?.action === "merge" ? "Merging…" : "Merge", { variant: "primary", busy: busy?.action === "merge", disabled: Boolean(busy && busy.action !== "merge") })]
							: []),
					btn(rt, "config", "Config", { variant: "quiet", icon: "sliders" }),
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
		...(isActive ? [el(rt, "spinner", { style: "orbit", tone, aria: phaseBadgeText(state, now) })] : []),
		el(rt, "text", {
			spans: [{ t: sanitizeLine(state.title, 120), s: "muted" }],
			grow: 1,
			shrink: 1,
			basis: 0,
			truncate: "end",
		}),
		el(rt, "badge", { text: state.config.mode === "auto" ? "gate: auto" : "gate: ask", tone: state.config.mode === "auto" ? "info" : "muted" }),
		el(rt, "badge", { text: phaseBadgeText(state, now), tone }),
		el(rt, "elapsed", { age: Math.max(0, now - state.startedAt), format: "short" }),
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

	const mergeMethod = resolveMergeMethod(state.config.mergeMethod, state.allowedMergeMethods);
	const ownPr = isPrAuthoredByViewer(state);
	const approved = state.reviewDecision === "APPROVED"
		|| (state.reviewDecision === null && state.approvedByReview === true);

	const kvItems: Array<{ k: string; v: Span[] }> = [
		{ k: "unresolved", v: [{ t: String(state.unresolvedCount), s: state.unresolvedCount > 0 ? "strong" : "muted" }] },
		{ k: "fixed", v: [{ t: String(counts.fixed), s: counts.fixed > 0 ? "success strong" : "muted" }] },
		{ k: "escalated", v: [{ t: String(counts.escalated), s: counts.escalated > 0 ? "warning strong" : "muted" }] },
		{ k: "declined", v: [{ t: String(counts.declined), s: "muted" }] },
	];
	if (approved) {
		kvItems.push({ k: "review", v: [{ t: "approved", s: "success strong" }] });
	} else if (state.reviewDecision === "CHANGES_REQUESTED") {
		kvItems.push({ k: "review", v: [{ t: "changes requested", s: "warning strong" }] });
	}
	if (state.checksState === "SUCCESS") {
		kvItems.push({ k: "ci", v: [{ t: "green", s: "success strong" }] });
	} else if (state.checksState === "FAILURE" || state.checksState === "ERROR") {
		kvItems.push({ k: "ci", v: [{ t: "failing", s: "error strong" }] });
	} else if (state.checksState === "PENDING" || state.checksState === "EXPECTED") {
		kvItems.push({ k: "ci", v: [{ t: "running", s: "info" }] });
	}
	if (state.config.mergePolicy !== "off") {
		const nonAuthorHeld = !ownPr && !state.config.allowMergeOthers;
		kvItems.push({
			k: "merge",
			v: [{
				t: nonAuthorHeld
					? `${state.config.mergePolicy} (own PRs only)`
					: `${state.config.mergePolicy} (${mergeMethod})`,
				s: nonAuthorHeld
					? "dim"
					: (state.config.mergePolicy === "auto" ? "info strong" : "accent"),
			}],
		});
	}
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
					t: `Approved & CI green — ready to ${mergeMethod}-merge${headShort ? ` ${headShort}` : ""}${state.baseBranch ? ` → ${sanitizeLine(state.baseBranch, 36)}` : ""}`,
					s: "success",
				},
			],
			truncate: "end",
		}));
	}

	// Preview urgent items when awaiting approval or coalescing.
	if (state.phase === "awaiting_approval" && state.pendingPlan) {
		const plan = state.pendingPlan;
		if (plan.pushRequested) {
			bodyChildren.push(el(rt, "text", {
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
				bodyChildren.push(el(rt, "text", {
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
			const loc = v.path ? `${sanitizeLine(v.path, 40)}${v.line ? `:${v.line}` : ""}` : "conversation";
			bodyChildren.push(el(rt, "text", {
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
			bodyChildren.push(el(rt, "text", {
				spans: [{ t: `… +${plan.verdicts.length - 3} more in /watch details`, s: "dim" }],
			}));
		}
	} else if (state.phase === "coalescing" && state.pendingItems.length > 0) {
		for (const item of state.pendingItems.slice(0, 2)) {
			const loc = item.path ? `${sanitizeLine(item.path, 38)}${item.line ? `:${item.line}` : ""}` : item.kind;
			bodyChildren.push(el(rt, "text", {
				spans: [
					{ t: "• ", s: item.trusted ? "warning" : "muted" },
					{ t: `${loc} `, s: "strong" },
					{ t: `@${sanitizeLine(item.author, 24)}${item.trusted ? "" : " (untrusted)"} · `, s: "dim" },
					{ t: sanitizeLine(item.body, 78), s: "muted" },
				],
				truncate: "end",
			}, `new-${item.id}`));
		}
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
			btn(rt, "merge", merging ? "Merging…" : `Merge (${mergeMethod})`, { variant: "primary", busy: merging, disabled: Boolean(busy && !merging) }),
			btn(rt, "skip", "Keep watching", { disabled: Boolean(busy) }),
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
		buttons.push(
			btn(rt, "now", polling ? "Polling…" : "Poll now", { busy: polling, disabled: Boolean(busy && !polling) }),
			btn(rt, "pause", "Pause", { disabled: Boolean(busy) }),
			btn(rt, "config", "Config", { icon: "sliders" }),
			btn(rt, "details", "Details"),
			btn(rt, "compact", "Compact", "quiet"),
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

export function renderWaveCard(
	wave: WaveRecord,
	options: RenderOptions | undefined,
	rt: JsxRuntime | undefined = hostRuntime,
): unknown {
	if (!rt) return undefined;
	const expanded = options?.expanded === true;
	let fixed = 0;
	let needsYou = 0;
	let declined = 0;
	let questions = 0;
	let failed = 0;

	for (const v of wave.verdicts) {
		if (v.status === "failed") failed++;
		else if (v.status === "pending_approval" || v.verdict === "valid-complex") needsYou++;
		else if (v.verdict === "valid-simple") fixed++;
		else if (v.verdict === "declined") declined++;
		else if (v.verdict === "question") questions++;
	}

	const headerChildren: unknown[] = [
		el(rt, "text", {
			spans: [
				{ t: `Wave #${wave.waveNumber}`, s: "toolTitle strong" },
				{ t: ` · ${sanitizeLine(wave.target.name, 60)}#${wave.target.number}`, s: "muted" },
			],
			truncate: "end",
		}),
	];
	if (fixed > 0) headerChildren.push(el(rt, "badge", { text: `${fixed} fixed`, tone: "success" }));
	if (needsYou > 0) headerChildren.push(el(rt, "badge", { text: `${needsYou} needs you`, tone: "warning" }));
	if (declined > 0) headerChildren.push(el(rt, "badge", { text: `${declined} declined`, tone: "muted" }));
	if (questions > 0) headerChildren.push(el(rt, "badge", { text: `${questions} answered`, tone: "info" }));
	if (failed > 0) headerChildren.push(el(rt, "badge", { text: `${failed} failed`, tone: "error" }));
	if (wave.pushedOid) {
		headerChildren.push(
			el(rt, "text", { spans: [{ t: `pushed ${shortOid(wave.pushedOid)}`, s: "success dim" }] }),
		);
	}

	const rows: unknown[] = [
		el(rt, "row", { gap: "sm", align: "center", wrap: true, children: headerChildren }),
	];

	if (wave.summary) {
		rows.push(el(rt, "text", { spans: [{ t: sanitizeLine(wave.summary, 180), s: "muted" }] }));
	}

	for (const v of wave.verdicts) {
		const style = verdictStyle(v.verdict, v.status);
		const loc = v.path ? `${sanitizeLine(v.path, 48)}${v.line ? `:${v.line}` : ""}` : "conversation";
		const outcome = v.status === "applied"
			? [v.fixedCommit ? `fixed @ ${shortOid(v.fixedCommit)}` : style.label, v.resolved ? "resolved" : v.replied ? "replied" : ""].filter(Boolean).join(" · ")
			: v.status === "pending_approval"
				? "awaiting approval"
				: v.status === "failed"
					? `failed: ${sanitizeLine(v.error ?? "error", 60)}`
					: `${style.label} · kept open`;

		const rowSpans: Span[] = [
			{ t: `${style.glyph} `, s: `${style.tone} strong` },
			{ t: `${loc} `, s: "strong" },
			{ t: `@${sanitizeLine(v.author, 24)} · `, s: "dim" },
			{ t: sanitizeLine(v.summary, 88), s: "muted" },
			{ t: `  [${outcome}]`, s: style.tone },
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

	const tone = failed > 0 ? "error" : needsYou > 0 ? "warning" : fixed > 0 ? "success" : "muted";
	return el(rt, "card", {
		role: "omp.pr_watch.wave",
		tone,
		collapsible: true,
		collapsed: !expanded,
		preview: { lines: Math.min(6, rows.length) },
		head: [{ t: `PR Watch · Wave #${wave.waveNumber}`, s: "strong" }],
		children: el(rt, "col", { gap: "xs", children: rows }),
	}, `wave-card-${wave.waveNumber}`);
}

export function renderWatchOverlay(
	state: WatchState,
	now: number,
	onAction: (action: WatchAction) => void,
	onClose: () => void,
	rt: JsxRuntime | undefined = hostRuntime,
	keybindings?: KeybindingsLike,
): unknown {
	if (!rt) return undefined;
	return renderWatchOverlayLive(() => state, () => now, onAction, onClose, rt, keybindings);
}

export function renderWatchOverlayLive(
	getState: () => WatchState | undefined,
	getNow: () => number,
	onAction: (action: WatchAction) => void,
	onClose: () => void,
	rt: JsxRuntime | undefined = hostRuntime,
	keybindings?: KeybindingsLike,
): unknown {
	if (!rt) return undefined;

	const buildChildren = () => {
		const state = getState();
		if (!state) return [];
		const now = getNow();
		const prLabel = `${sanitizeLine(state.target.name, 70)}#${state.target.number}`;
		const sections: unknown[] = [];

		const trustSummary = state.isPrivate
			? "All reviewers (private repo)"
			: state.config.allowAuthors.includes("*")
				? "All reviewers (--allow=*)"
				: `Collaborators, GitHub bots${state.config.allowAuthors.length ? `, ${state.config.allowAuthors.join(", ")}` : ""}`;

		const readiness = evaluateMergeReadiness(state);
		const reviewSummary = readiness.approved
			? "Approved"
			: state.reviewDecision === "CHANGES_REQUESTED"
				? "Changes requested"
				: "Pending review";
		const ciSummary = state.checksState === "SUCCESS"
			? "CI green"
			: state.checksState === "FAILURE" || state.checksState === "ERROR"
				? "CI failing"
				: state.checksState === "PENDING" || state.checksState === "EXPECTED"
					? "CI running"
					: "CI unknown";
		const mergeStateSummary = state.mergeStateStatus ? state.mergeStateStatus.toLowerCase() : "unknown";

		const authorSuffix = state.prAuthor ? ` (by @${sanitizeLine(state.prAuthor, 30)})` : "";
		const mergePolicySummary = state.config.mergePolicy !== "off" && !readiness.ownPr && !state.config.allowMergeOthers
			? `${state.config.mergePolicy} (${readiness.method}) — held: ${readiness.reason}`
			: state.config.mergePolicy !== "off" && !readiness.ownPr && state.config.allowMergeOthers
				? `${state.config.mergePolicy} (${readiness.method}) — including ${state.prAuthor ? `@${sanitizeLine(state.prAuthor, 30)}'s PR` : "others' PR"}`
				: `${state.config.mergePolicy} (${readiness.method})`;

		sections.push(el(rt, "kv", {
			items: [
				{ k: "Pull Request", v: `${prLabel}${authorSuffix} — ${sanitizeLine(state.title, 90)}` },
				{ k: "Branch", v: `${sanitizeLine(state.branch, 50)} → ${sanitizeLine(state.baseBranch, 30)} @ ${shortOid(state.knownHeadOid)}` },
				{ k: "Status", v: `${phaseBadgeText(state, now)} (gate: ${state.config.mode}, quiet: ${Math.round(state.config.quietMs / 1000)}s)` },
				{ k: "Review / CI", v: `${reviewSummary} · ${ciSummary} · ${mergeStateSummary}` },
				{ k: "Merge on ready", v: mergePolicySummary },
				{ k: "Auto-push cap", v: `${state.autoPushCount}/${state.config.maxAutoPushes} (total pushed: ${state.totalPushes})` },
				{ k: "Auto-trusted", v: trustSummary },
			],
		}));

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
					btn(rt, "skip", "Keep watching", { disabled: Boolean(state.busy) }),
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
				const loc = v.path ? `${sanitizeLine(v.path, 50)}${v.line ? `:${v.line}` : ""}` : "conversation";
				const mdParts = [`**${v.verdict}** · @${sanitizeLine(v.author, 30)} · ${sanitizeLine(v.summary, 140)}`];
				if (v.gateReason) mdParts.push(`_Held: ${v.gateReason}_`);
				if (v.reasoning) mdParts.push(v.reasoning);
				if (v.reply) mdParts.push(`Draft reply:\n> ${v.reply.replace(/\n/g, "\n> ")}`);
				if (v.resolveAllowed) mdParts.push("_Will resolve thread on approval._");
				else if (v.resolveDeniedReason) mdParts.push(`_Kept open: ${v.resolveDeniedReason}_`);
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

		if (state.waves.length > 0) {
			const waveNodes = state.waves.slice(-5).reverse().map(wave => renderWaveCard(wave, { expanded: true }, rt));
			sections.push(el(rt, "section", {
				head: [{ t: `Recent Waves (${state.waves.length})`, s: "strong" }],
				children: el(rt, "col", { gap: "xs", children: waveNodes }),
			}));
		}

		if (state.events.length > 0) {
			const eventRows = state.events.slice(-10).reverse().map((ev, idx) =>
				el(rt, "text", {
					spans: [
						{ t: `${formatCountdown(Math.max(0, now - ev.at))} ago  `, s: "dim" },
						{ t: sanitizeLine(ev.text, 120), s: ev.tone },
					],
				}, `ev-${idx}`),
			);
			sections.push(el(rt, "section", {
				head: [{ t: "Activity Log", s: "muted strong" }],
				children: el(rt, "col", { gap: "none", children: eventRows }),
			}));
		}

		sections.push(el(rt, "row", {
			gap: "sm",
			align: "center",
			children: [
				el(rt, "buttons", {
					variant: "toolbar",
					children: [
						btn(rt, "now", state.busy?.action === "now" ? "Polling…" : "Poll now", { busy: state.busy?.action === "now", disabled: Boolean(state.busy && state.busy.action !== "now") }),
						state.phase === "paused"
							? btn(rt, "resume", state.busy?.action === "resume" ? "Resuming…" : "Resume", { variant: "primary", busy: state.busy?.action === "resume", disabled: Boolean(state.busy && state.busy.action !== "resume") })
							: btn(rt, "pause", "Pause", { disabled: Boolean(state.busy) }),
						btn(rt, "config", "Config", { icon: "sliders" }),
						btn(rt, "stop", "Stop watch", "danger"),
						el(rt, "button", { role: "omp.btn", size: "sm", variant: "quiet", text: "Close", keys: ["escape"], actions: { click: "close" } }, "btn-close"),
					],
				}),
			],
		}));

		return sections;
	};

	const initial = getState();
	const initialLabel = initial ? `${sanitizeLine(initial.target.name, 70)}#${initial.target.number}` : "PR Watch";
	return el(rt, "card", {
		role: "omp.app.pr_watch",
		tone: () => {
			const s = getState();
			return s ? (s.busy ? "info" : phaseTone(s.phase)) : "muted";
		},
		head: () => {
			const s = getState();
			const label = s ? `${sanitizeLine(s.target.name, 70)}#${s.target.number}` : initialLabel;
			return [{ t: `PR Watch Dashboard · ${label}`, s: "toolTitle strong" }];
		},
		onKey: (ev: { id?: string; key?: string; raw?: string; kind?: string }) => {
			if (ev?.kind === "release") return false;
			if (
				keybindings?.matches?.(ev, "tui.select.cancel")
				|| ev?.id === "escape"
				|| ev?.key === "escape"
				|| ev?.raw === "\x1b"
				|| ev?.raw === "q"
			) {
				onClose();
				return true;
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

function stepPresetValue(presets: readonly number[], current: number, delta: -1 | 1): number {
	const values = [...new Set([...presets, current])].sort((a, b) => a - b);
	const idx = Math.max(0, values.indexOf(current));
	const nextIdx = Math.max(0, Math.min(values.length - 1, idx + delta));
	return values[nextIdx] ?? current;
}

function customAllowedAuthors(allowAuthors: readonly string[]): string[] {
	return allowAuthors.filter(a => a !== "*");
}

interface PrefsControl {
	k: "choice" | "number" | "switch" | "text" | "action";
	value?: unknown;
	on?: boolean;
	options?: Array<{ value: string; label: string; detail?: string }>;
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
		if (state.config.mode !== DEFAULT_WATCH_CONFIG.mode) count++;
		if (state.config.mergePolicy !== DEFAULT_WATCH_CONFIG.mergePolicy) count++;
		if (state.config.mergeMethod !== DEFAULT_WATCH_CONFIG.mergeMethod) count++;
		if (state.config.allowMergeOthers !== DEFAULT_WATCH_CONFIG.allowMergeOthers) count++;
		if (state.config.maxAutoPushes !== DEFAULT_WATCH_CONFIG.maxAutoPushes) count++;
		if (state.config.quietMs !== DEFAULT_WATCH_CONFIG.quietMs) count++;
		if (state.config.pollMs !== DEFAULT_WATCH_CONFIG.pollMs) count++;
		if (state.config.maxWaitMs !== DEFAULT_WATCH_CONFIG.maxWaitMs) count++;
		if (!state.isPrivate && state.config.allowAuthors.includes("*")) count++;
		if (!state.isPrivate && customAllowedAuthors(state.config.allowAuthors).length > 0) count++;
		return count;
	};

	const buildSections = (state: WatchState): PrefsSection[] => {
		const quietSec = Math.round(state.config.quietMs / 1000);
		const pollSec = Math.round(state.config.pollMs / 1000);
		const maxWaitSec = Math.round(state.config.maxWaitMs / 1000);
		const trustAll = state.isPrivate === true || state.config.allowAuthors.includes("*");
		const customAuthors = customAllowedAuthors(state.config.allowAuthors);
		const configChanges = countConfigChanges(state);
		const privateReason = state.isPrivate ? "Private repository — all reviewers are already auto-trusted" : undefined;
		const ownPr = isPrAuthoredByViewer(state);
		const prAuthorLabel = state.prAuthor ? `@${sanitizeLine(state.prAuthor, 24)}` : "another user";
		const effectiveMergeMethod = resolveMergeMethod(state.config.mergeMethod, state.allowedMergeMethods);
		const allMethodOptions: Array<{ value: MergeMethod; label: string; detail: string }> = [
			{ value: "squash", label: "Squash", detail: "Squash commits into one commit on base branch" },
			{ value: "merge", label: "Merge", detail: "Create a merge commit" },
			{ value: "rebase", label: "Rebase", detail: "Rebase and fast-forward commits onto base branch" },
		];
		const allowedMethods = state.allowedMergeMethods && state.allowedMergeMethods.length > 0
			? allMethodOptions.filter(o => state.allowedMergeMethods!.includes(o.value))
			: allMethodOptions;
		const mergeMethodDisabled = state.allowedMergeMethods?.length === 0
			? "Repository disallows merging"
			: state.allowedMergeMethods?.length === 1
				? `Only ${state.allowedMergeMethods[0]} merge is allowed on this repository`
				: undefined;

		return [
			{
				id: "gate",
				title: "Gate & Automation",
				rows: [
					{
						id: "mode",
						label: "Gate mode",
						hint: state.config.mode === "auto"
							? "Auto-posts replies, resolves fixed/outdated threads, and pushes verified simple fixes."
							: "Stages replies and pushes for /watch approve before changing GitHub.",
						changed: state.config.mode !== DEFAULT_WATCH_CONFIG.mode,
						defaultLabel: "Ask",
						control: {
							k: "choice",
							value: state.config.mode,
							options: [
								{ value: "ask", label: "Ask", detail: "Approve before pushing or commenting" },
								{ value: "auto", label: "Auto", detail: "Auto-reply, resolve fixed, push simple fixes" },
							],
						},
					},
					{
						id: "mergePolicy",
						label: "Merge when ready",
						hint: !ownPr && !state.config.allowMergeOthers
							? `Held: PR authored by ${prAuthorLabel} — enable "${state.prAuthor ? `Allow merging ${prAuthorLabel}'s PR` : "Allow merging others' PR"}" below or run /watch merge explicitly.`
							: state.config.mergePolicy === "auto"
								? `Auto-merges (${effectiveMergeMethod}) and stops watching once approved with green CI & 0 open threads.`
								: state.config.mergePolicy === "ask"
									? "Prompts with a Merge button & alert once approved with green CI & 0 open threads."
									: "Keep watching without prompting or merging after approval (own PRs only by default).",
						changed: state.config.mergePolicy !== DEFAULT_WATCH_CONFIG.mergePolicy,
						defaultLabel: "Off",
						control: {
							k: "choice",
							value: state.config.mergePolicy,
							options: [
								{ value: "off", label: "Off", detail: "Keep watching without merging" },
								{ value: "ask", label: "Ask", detail: "Prompt & notify when approved with green CI" },
								{ value: "auto", label: "Auto", detail: "Merge & stop automatically when approved with green CI" },
							],
						},
					},
					...(!ownPr
						? [{
							id: "allowMergeOthers",
							label: state.prAuthor ? `Allow merging ${prAuthorLabel}'s PR` : "Allow merging others' PR",
							hint: "Off by default so approving someone else's PR won't auto-merge it. Explicit /watch merge always works.",
							changed: state.config.allowMergeOthers !== DEFAULT_WATCH_CONFIG.allowMergeOthers,
							defaultLabel: "Off",
							control: { k: "switch" as const, on: state.config.allowMergeOthers },
						}]
						: []),
					{
						id: "mergeMethod",
						label: "Merge method",
						hint: mergeMethodDisabled ? undefined : "Strategy used by Merge when ready and /watch merge.",
						disabled: mergeMethodDisabled,
						changed: state.config.mergeMethod !== DEFAULT_WATCH_CONFIG.mergeMethod,
						defaultLabel: "Squash",
						control: {
							k: "choice",
							value: effectiveMergeMethod,
							options: allowedMethods,
						},
					},
					{
						id: "maxAutoPushes",
						label: "Auto-push cap",
						hint: `Used ${state.autoPushCount}/${state.config.maxAutoPushes} in this watch. Set to 0 to hold all pushes for approval.`,
						changed: state.config.maxAutoPushes !== DEFAULT_WATCH_CONFIG.maxAutoPushes,
						defaultLabel: String(DEFAULT_WATCH_CONFIG.maxAutoPushes),
						control: {
							k: "number",
							value: state.config.maxAutoPushes,
							min: 0,
							max: 50,
							step: 1,
							labels: buildPresetLabels(MAX_PUSHES_PRESETS, state.config.maxAutoPushes, n => (n === 0 ? "0 (off)" : String(n))),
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
						label: "Quiet window",
						hint: "Wait this long after the last new comment before waking the agent.",
						changed: state.config.quietMs !== DEFAULT_WATCH_CONFIG.quietMs,
						defaultLabel: formatPresetDuration(DEFAULT_WATCH_CONFIG.quietMs / 1000),
						control: {
							k: "number",
							value: quietSec,
							min: 5,
							max: 1800,
							step: 15,
							labels: buildPresetLabels(QUIET_PRESETS_SEC, quietSec, formatPresetDuration),
						},
					},
					{
						id: "pollMs",
						label: "Poll interval",
						hint: "How often to poll GitHub while idle (coalescing polls at <= 15s).",
						changed: state.config.pollMs !== DEFAULT_WATCH_CONFIG.pollMs,
						defaultLabel: formatPresetDuration(DEFAULT_WATCH_CONFIG.pollMs / 1000),
						control: {
							k: "number",
							value: pollSec,
							min: 5,
							max: 600,
							step: 15,
							labels: buildPresetLabels(POLL_PRESETS_SEC, pollSec, formatPresetDuration),
						},
					},
					{
						id: "maxWaitMs",
						label: "Max coalesce wait",
						hint: "Hard cap before flushing a wave even if comments keep arriving (>= quiet window).",
						changed: state.config.maxWaitMs !== DEFAULT_WATCH_CONFIG.maxWaitMs,
						defaultLabel: formatPresetDuration(DEFAULT_WATCH_CONFIG.maxWaitMs / 1000),
						control: {
							k: "number",
							value: maxWaitSec,
							min: 10,
							max: 1800,
							step: 60,
							labels: buildPresetLabels(MAX_WAIT_PRESETS_SEC, maxWaitSec, formatPresetDuration),
						},
					},
				],
			},
			{
				id: "trust",
				title: "Reviewer Trust",
				rows: [
					{
						id: "trustAll",
						label: "Trust all reviewers",
						hint: privateReason ? undefined : "Auto-trust external public-PR reviewers in auto mode (adds * to allow list).",
						disabled: privateReason,
						changed: !state.isPrivate && state.config.allowAuthors.includes("*"),
						defaultLabel: "Off",
						control: { k: "switch", on: trustAll },
					},
					{
						id: "allowAuthors",
						label: "Trusted logins",
						hint: privateReason ? undefined : "Comma-separated extra GitHub logins trusted on public PRs (collaborators and bots are always trusted).",
						disabled: privateReason,
						changed: !state.isPrivate && customAuthors.length > 0,
						defaultLabel: "None",
						control: {
							k: "text",
							value: customAuthors.join(", "),
							placeholder: "alice, bob",
							mono: true,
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
						label: "Compact dock card",
						hint: "Collapse the watch card above the composer to a single status strip.",
						changed: state.collapsed,
						defaultLabel: "Off",
						control: { k: "switch", on: state.collapsed },
					},
					{
						id: "details",
						label: "Watch dashboard",
						hint: "Inspect recent waves, pending approvals, and the full activity log.",
						control: { k: "action", act: "details", label: "Open details…" },
					},
					{
						id: "reset_all",
						label: "Restore defaults",
						hint: "Reset gate mode, timers, push cap, and trust overrides for this watch.",
						disabled: configChanges === 0 ? "Already using default watch settings" : undefined,
						control: { k: "action", act: "reset_all", label: "Reset all" },
					},
				],
			},
		];
	};

	const findRow = (state: WatchState, rowId: string): PrefsRow | undefined => {
		for (const section of buildSections(state)) {
			const hit = section.rows.find(r => r.id === rowId);
			if (hit) return hit;
		}
		return undefined;
	};

	const allRows = (state: WatchState): PrefsRow[] =>
		buildSections(state).flatMap(section => section.rows);

	const applyChange = (item: string, value: unknown): void => {
		const state = getState();
		if (!state) return;
		const row = findRow(state, item);
		if (!row || row.disabled) return;

		switch (item) {
			case "mode":
				if (value === null) {
					callbacks.onUpdateConfig({ mode: DEFAULT_WATCH_CONFIG.mode });
				} else if (value === "ask" || value === "auto") {
					callbacks.onUpdateConfig({ mode: value });
				}
				break;
			case "mergePolicy":
				if (value === null) {
					callbacks.onUpdateConfig({ mergePolicy: DEFAULT_WATCH_CONFIG.mergePolicy });
				} else if (value === "off" || value === "ask" || value === "auto") {
					callbacks.onUpdateConfig({ mergePolicy: value });
				}
				break;
			case "mergeMethod":
				if (value === null) {
					callbacks.onUpdateConfig({ mergeMethod: DEFAULT_WATCH_CONFIG.mergeMethod });
				} else if (value === "squash" || value === "merge" || value === "rebase") {
					callbacks.onUpdateConfig({ mergeMethod: value });
				}
				break;
			case "allowMergeOthers":
				callbacks.onUpdateConfig({ allowMergeOthers: value === true });
				break;
			case "maxAutoPushes":
				if (value === null) {
					callbacks.onUpdateConfig({ maxAutoPushes: DEFAULT_WATCH_CONFIG.maxAutoPushes });
				} else {
					const num = typeof value === "number" ? value : Number(value);
					if (Number.isFinite(num)) callbacks.onUpdateConfig({ maxAutoPushes: Math.round(num) });
				}
				break;
			case "quietMs":
				if (value === null) {
					callbacks.onUpdateConfig({ quietMs: DEFAULT_WATCH_CONFIG.quietMs });
				} else {
					const sec = typeof value === "number" ? value : Number(value);
					if (Number.isFinite(sec)) callbacks.onUpdateConfig({ quietMs: Math.round(sec) * 1000 });
				}
				break;
			case "pollMs":
				if (value === null) {
					callbacks.onUpdateConfig({ pollMs: DEFAULT_WATCH_CONFIG.pollMs });
				} else {
					const sec = typeof value === "number" ? value : Number(value);
					if (Number.isFinite(sec)) callbacks.onUpdateConfig({ pollMs: Math.round(sec) * 1000 });
				}
				break;
			case "maxWaitMs":
				if (value === null) {
					callbacks.onUpdateConfig({ maxWaitMs: DEFAULT_WATCH_CONFIG.maxWaitMs });
				} else {
					const sec = typeof value === "number" ? value : Number(value);
					if (Number.isFinite(sec)) callbacks.onUpdateConfig({ maxWaitMs: Math.round(sec) * 1000 });
				}
				break;
			case "trustAll": {
				const custom = customAllowedAuthors(state.config.allowAuthors);
				const enable = value === true;
				callbacks.onUpdateConfig({ allowAuthors: enable ? ["*", ...custom] : custom });
				break;
			}
			case "allowAuthors": {
				const keepWildcard = state.config.allowAuthors.includes("*");
				if (value === null) {
					callbacks.onUpdateConfig({ allowAuthors: keepWildcard ? ["*"] : [] });
				} else if (typeof value === "string") {
					const parsed = value
						.split(/[,\s]+/)
						.map(s => s.trim().replace(/^@/, "").toLowerCase())
						.filter(s => s.length > 0 && !s.startsWith("-"));
					const next = keepWildcard ? ["*", ...parsed] : parsed;
					callbacks.onUpdateConfig({ allowAuthors: next });
				}
				break;
			}
			case "compact": {
				const wantCompact = value === true;
				if (wantCompact !== state.collapsed) callbacks.onAction("compact");
				break;
			}
		}

		if (editing?.row === item) {
			editing = undefined;
			touchLocal();
		}
	};

	const runAction = (act: string, ev?: { value?: unknown }): void => {
		if (act === "close" || act === "dismiss") {
			if (editing && typeof ev?.value === "string" && ev.value === editing.row) {
				editing = undefined;
				touchLocal();
				return;
			}
			callbacks.onClose();
			return;
		}
		if (act === "reset_all") {
			editing = undefined;
			callbacks.onUpdateConfig({
				mode: DEFAULT_WATCH_CONFIG.mode,
				mergePolicy: DEFAULT_WATCH_CONFIG.mergePolicy,
				mergeMethod: DEFAULT_WATCH_CONFIG.mergeMethod,
				allowMergeOthers: DEFAULT_WATCH_CONFIG.allowMergeOthers,
				quietMs: DEFAULT_WATCH_CONFIG.quietMs,
				pollMs: DEFAULT_WATCH_CONFIG.pollMs,
				maxWaitMs: DEFAULT_WATCH_CONFIG.maxWaitMs,
				maxAutoPushes: DEFAULT_WATCH_CONFIG.maxAutoPushes,
				allowAuthors: [],
			});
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

	const stepFocusedRow = (delta: -1 | 1): boolean => {
		const state = getState();
		if (!state) return false;
		const row = findRow(state, focusedRow);
		if (!row || row.disabled) return false;
		switch (row.id) {
			case "mode":
				applyChange("mode", delta > 0 ? "auto" : "ask");
				return true;
			case "mergePolicy": {
				const policies = ["off", "ask", "auto"] as const;
				const idx = Math.max(0, policies.indexOf(state.config.mergePolicy));
				const next = policies[Math.max(0, Math.min(policies.length - 1, idx + delta))];
				if (next) applyChange("mergePolicy", next);
				return true;
			}
			case "mergeMethod": {
				const opts = (row.control.options ?? []).map(o => o.value);
				if (opts.length === 0) return false;
				const idx = Math.max(0, opts.indexOf(String(row.control.value ?? "")));
				const next = opts[Math.max(0, Math.min(opts.length - 1, idx + delta))];
				if (next) applyChange("mergeMethod", next);
				return true;
			}
			case "maxAutoPushes":
				applyChange("maxAutoPushes", stepPresetValue(MAX_PUSHES_PRESETS, state.config.maxAutoPushes, delta));
				return true;
			case "quietMs":
				applyChange("quietMs", stepPresetValue(QUIET_PRESETS_SEC, Math.round(state.config.quietMs / 1000), delta));
				return true;
			case "pollMs":
				applyChange("pollMs", stepPresetValue(POLL_PRESETS_SEC, Math.round(state.config.pollMs / 1000), delta));
				return true;
			case "maxWaitMs":
				applyChange("maxWaitMs", stepPresetValue(MAX_WAIT_PRESETS_SEC, Math.round(state.config.maxWaitMs / 1000), delta));
				return true;
			case "allowMergeOthers":
			case "trustAll":
			case "compact":
				applyChange(row.id, delta > 0);
				return true;
			default:
				return false;
		}
	};

	const isCancelKey = (ev: KeyEventLike): boolean =>
		Boolean(keybindings?.matches?.(ev, "tui.select.cancel"))
		|| ev?.id === "escape"
		|| ev?.key === "escape"
		|| ev?.raw === "\x1b";

	const isEnterKey = (ev: KeyEventLike): boolean =>
		ev?.id === "enter" || ev?.key === "enter" || ev?.raw === "\r" || ev?.raw === "\n";

	const handleKey = (ev: KeyEventLike): boolean => {
		if (!ev || ev.kind === "release") return false;
		const state = getState();
		if (!state) {
			if (isCancelKey(ev) || ev.raw === "q") {
				callbacks.onClose();
				return true;
			}
			return false;
		}

		// Inline text editor for trusted logins.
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

		// Option popup menu editing (number presets in terminal OMP).
		if (editing) {
			const row = findRow(state, editing.row);
			if (!row) {
				editing = undefined;
				touchLocal();
				return true;
			}
			if (isCancelKey(ev)) {
				editing = undefined;
				touchLocal();
				return true;
			}
			const optionKeys = row.control.k === "choice"
				? (row.control.options ?? []).map(o => o.value)
				: row.control.k === "number" && row.control.labels
					? Object.keys(row.control.labels).sort((a, b) => Number(a) - Number(b))
					: [];
			if (optionKeys.length === 0) return true;
			const curIdx = Math.max(0, optionKeys.indexOf(editing.option ?? String(row.control.value ?? "")));
			if (ev.id === "up" || ev.key === "up") {
				editing = { row: editing.row, option: optionKeys[(curIdx - 1 + optionKeys.length) % optionKeys.length] };
				touchLocal();
				return true;
			}
			if (ev.id === "down" || ev.key === "down") {
				editing = { row: editing.row, option: optionKeys[(curIdx + 1) % optionKeys.length] };
				touchLocal();
				return true;
			}
			if (isEnterKey(ev) || ev.id === "space" || ev.raw === " ") {
				applyChange(editing.row, optionKeys[curIdx]);
				editing = undefined;
				touchLocal();
				return true;
			}
			return true;
		}

		// Top-level navigation & instant keyboard editing.
		if (isCancelKey(ev) || ev.raw === "q") {
			callbacks.onClose();
			return true;
		}
		if (ev.id === "up" || ev.key === "up" || ev.id === "down" || ev.key === "down") {
			const rows = allRows(state);
			if (rows.length === 0) return true;
			const idx = Math.max(0, rows.findIndex(r => r.id === focusedRow));
			const delta = ev.id === "up" || ev.key === "up" ? -1 : 1;
			focusedRow = rows[(idx + delta + rows.length) % rows.length].id;
			touchLocal();
			return true;
		}
		if (ev.id === "left" || ev.key === "left") {
			return stepFocusedRow(-1);
		}
		if (ev.id === "right" || ev.key === "right") {
			return stepFocusedRow(1);
		}
		if (isEnterKey(ev) || ev.id === "space" || ev.raw === " ") {
			activateRow(focusedRow);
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

export function renderWatchHelpOverlay(
	onClose: () => void,
	rt: JsxRuntime | undefined = hostRuntime,
	keybindings?: KeybindingsLike,
): unknown {
	if (!rt) return undefined;
	return el(rt, "card", {
		role: "omp.app.pr_watch_help",
		tone: "accent",
		head: [{ t: "PR Watch · /watch Help", s: "toolTitle strong" }],
		onKey: (ev: { id?: string; key?: string; raw?: string; kind?: string }) => {
			if (ev?.kind === "release") return false;
			if (
				keybindings?.matches?.(ev, "tui.select.cancel")
				|| ev?.id === "escape"
				|| ev?.key === "escape"
				|| ev?.raw === "\x1b"
				|| ev?.id === "enter"
				|| ev?.key === "enter"
				|| ev?.raw === "\r"
				|| ev?.raw === "\n"
				|| ev?.raw === "q"
			) {
				onClose();
				return true;
			}
			return false;
		},
		onAction: (act: string) => {
			if (act === "close" || act === "dismiss") onClose();
		},
		children: el(rt, "col", {
			gap: "sm",
			children: [
				el(rt, "col", {
					role: "omp.report.body",
					gap: "sm",
					children: [
						el(rt, "section", {
							head: [{ t: "Commands", s: "strong" }],
							children: el(rt, "kv", {
								items: [
									{ k: "/watch [pr] [options]", v: "Auto-detect current branch PR (or pr://N, pr://owner/repo/N, #N, URL)" },
									{ k: "/watch status", v: "Show active watch status" },
									{ k: "/watch now", v: "Poll immediately or flush the quiet window now" },
									{ k: "/watch pause | resume", v: "Pause or resume polling" },
									{ k: "/watch approve [all|push|replies]", v: "Execute staged gated actions for the latest wave" },
									{ k: "/watch merge [method|off|ask|auto]", v: "Merge the watched PR now or change merge-on-ready policy" },
									{ k: "/watch skip", v: "Discard staged actions or dismiss merge prompt" },
									{ k: "/watch mode <ask|auto>", v: "Switch gate on active watch (or combine with PR/options to start)" },
									{ k: "/watch config", v: "Configure the active watch live (or click the watch card)" },
									{ k: "/watch details", v: "Open the full dashboard overlay (Ctrl+Alt+W)" },
									{ k: "/watch compact", v: "Toggle compact / expanded dock card" },
									{ k: "/watch stop", v: "Stop watching and clear the dock card" },
								],
							}),
						}),
						el(rt, "section", {
							head: [{ t: "Options (on start; any order, = or space)", s: "strong" }],
							children: el(rt, "kv", {
								items: [
									{ k: "--ask | mode ask", v: "Ask for /watch approve before pushing or commenting (default)" },
									{ k: "--auto | mode auto", v: "Auto-post replies, resolve fixed threads, and push verified simple fixes" },
									{ k: "--mode=<ask|auto>", v: "Same as --ask / --auto" },
									{ k: "--merge[=<off|ask|auto>]", v: "Prompt to merge (or auto-merge) your own PR once approved with green CI & 0 open threads" },
									{ k: "--auto-merge", v: "Shortcut for --merge=auto (own PRs only unless --merge-others)" },
									{ k: "--merge-others", v: "Explicitly allow --merge / --auto-merge on PRs authored by someone else" },
									{ k: "--merge-method=<squash|merge|rebase>", v: "Merge strategy when merging (default: squash)" },
									{ k: "--quiet=<dur>", v: "Quiet window before waking agent (default: 60s, e.g. 45s, 2m)" },
									{ k: "--poll=<dur>", v: "Idle polling interval (default: 30s)" },
									{ k: "--max-wait=<dur>", v: "Maximum coalescing wait cap (default: 5m)" },
									{ k: "--max-pushes=<N>", v: "Cap on automatic pushes per watch (default: 5)" },
									{ k: "--allow=<u1,u2>", v: "Extra logins trusted in auto mode on public PRs (or * for all)" },
									{ k: "--from-now", v: "Ignore comments already posted before /watch starts" },
								],
							}),
						}),
						el(rt, "section", {
							head: [{ t: "Standalone", s: "strong" }],
							children: el(rt, "kv", {
								items: [
									{ k: "/review-triage [pr]", v: "Run one-shot PR feedback triage without starting a watcher" },
								],
							}),
						}),
					],
				}),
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
			],
		}),
	}, "pr-watch-help-overlay");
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
				: v.verdict === "valid-simple" && v.status === "applied"
					? "status.done"
					: "status.pending";
		const loc = v.path ? `${sanitizeLine(v.path, 36)}${v.line ? `:${v.line}` : ""}` : "conversation";
		return [
			{ t: iconFn(symbolKey), s: isNerd ? `icon ${style.tone}` : style.tone },
			{ t: ` ${loc}`, s: "strong" },
			{ t: `  ${style.label}`, s: style.tone },
			{ t: ` · @${sanitizeLine(v.author, 20)}`, s: "dim" },
		];
	});

	const label = `PR Watch Wave #${wave.waveNumber} · ${sanitizeLine(wave.target.name, 48)}#${wave.target.number} · ${details.appliedCount} applied · ${details.pendingApprovalCount} pending`;
	return { compact: { label, rows } };
}
