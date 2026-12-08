import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type {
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

export type WatchAction = "now" | "pause" | "resume" | "details" | "compact" | "approve" | "skip" | "stop";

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
		...(opts.variant && opts.variant !== "default" ? { variant: opts.variant } : {}),
		...(opts.busy ? { busy: true } : {}),
		...(opts.disabled ? { disabled: opts.disabled } : {}),
		actions: { click: id },
	}, `btn-${id}`);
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
			if (act === "now" || act === "pause" || act === "resume" || act === "details" || act === "compact" || act === "approve" || act === "skip" || act === "stop") {
				onAction(act);
			}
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

	const kvItems: Array<{ k: string; v: Span[] }> = [
		{ k: "unresolved", v: [{ t: String(state.unresolvedCount), s: state.unresolvedCount > 0 ? "strong" : "muted" }] },
		{ k: "fixed", v: [{ t: String(counts.fixed), s: counts.fixed > 0 ? "success strong" : "muted" }] },
		{ k: "escalated", v: [{ t: String(counts.escalated), s: counts.escalated > 0 ? "warning strong" : "muted" }] },
		{ k: "declined", v: [{ t: String(counts.declined), s: "muted" }] },
	];
	if (state.config.mode === "auto") {
		kvItems.push({ k: "auto-push", v: [{ t: `${state.autoPushCount}/${state.config.maxAutoPushes}`, s: "info" }] });
	} else if (state.totalPushes > 0) {
		kvItems.push({ k: "pushed", v: [{ t: String(state.totalPushes), s: "success" }] });
	}
	if (state.phase === "polling" && state.nextPollAt !== undefined) {
		kvItems.push({ k: "next", v: [{ t: formatCountdown(state.nextPollAt - now), s: "dim" }] });
	} else if (state.phase === "awaiting_approval") {
		kvItems.push({ k: "queued", v: [{ t: `${counts.pending} pending`, s: "warning strong" }] });
	}
	bodyChildren.push(el(rt, "kv", { layout: "inline", items: kvItems }));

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
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	} else if (state.phase === "coalescing") {
		const polling = busy?.action === "now";
		buttons.push(
			btn(rt, "now", polling ? "Evaluating…" : "Eval now", { variant: "primary", busy: polling, disabled: Boolean(busy && !polling) }),
			btn(rt, "pause", "Pause", { disabled: Boolean(busy) }),
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	} else if (state.phase === "paused") {
		const resuming = busy?.action === "resume";
		buttons.push(
			btn(rt, "resume", resuming ? "Resuming…" : "Resume", { variant: "primary", busy: resuming, disabled: Boolean(busy && !resuming) }),
			btn(rt, "details", "Details"),
			btn(rt, "stop", "Stop", "danger"),
		);
	} else {
		const polling = busy?.action === "now";
		buttons.push(
			btn(rt, "now", polling ? "Polling…" : "Poll now", { busy: polling, disabled: Boolean(busy && !polling) }),
			btn(rt, "pause", "Pause", { disabled: Boolean(busy) }),
			btn(rt, "details", "Details"),
			btn(rt, "compact", "Compact", "quiet"),
			btn(rt, "stop", "Stop", "danger"),
		);
	}

	bodyChildren.push(el(rt, "row", {
		gap: "sm",
		align: "center",
		justify: "between",
		wrap: true,
		children: [
			el(rt, "buttons", { variant: "toolbar", children: buttons }),
			el(rt, "text", {
				spans: [{ t: state.phase === "awaiting_approval" ? "/watch approve" : "/watch help", s: "dim" }],
			}),
		],
	}));

	return el(rt, "card", {
		role: "omp.widget.pr_watch",
		tone,
		head,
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

		sections.push(el(rt, "kv", {
			items: [
				{ k: "Pull Request", v: `${prLabel} — ${sanitizeLine(state.title, 90)}` },
				{ k: "Branch", v: `${sanitizeLine(state.branch, 50)} → ${sanitizeLine(state.baseBranch, 30)} @ ${shortOid(state.knownHeadOid)}` },
				{ k: "Status", v: `${phaseBadgeText(state, now)} (gate: ${state.config.mode}, quiet: ${Math.round(state.config.quietMs / 1000)}s)` },
				{ k: "Auto-push cap", v: `${state.autoPushCount}/${state.config.maxAutoPushes} (total pushed: ${state.totalPushes})` },
				{ k: "Trusted authors", v: `OWNER, MEMBER, COLLABORATOR${state.config.allowAuthors.length ? `, ${state.config.allowAuthors.join(", ")}` : ""}` },
			],
		}));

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
			if (act === "now" || act === "pause" || act === "resume" || act === "details" || act === "compact" || act === "approve" || act === "skip" || act === "stop") {
				onAction(act);
				if (act === "stop") onClose();
			}
		},
		children: el(rt, "col", { gap: "sm", children: buildChildren }),
	}, "pr-watch-overlay");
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
									{ k: "/watch skip", v: "Discard staged actions and keep watching" },
									{ k: "/watch mode <ask|auto>", v: "Switch gate on active watch (or combine with PR/options to start)" },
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
									{ k: "--ask | mode ask", v: "Require /watch approve before pushing or commenting (default)" },
									{ k: "--auto | mode auto", v: "Auto-push/reply/resolve verified valid-simple fixes from collaborators" },
									{ k: "--mode=<ask|auto>", v: "Same as --ask / --auto" },
									{ k: "--quiet=<dur>", v: "Quiet window before waking agent (default: 60s, e.g. 45s, 2m)" },
									{ k: "--poll=<dur>", v: "Idle polling interval (default: 30s)" },
									{ k: "--max-wait=<dur>", v: "Maximum coalescing wait cap (default: 5m)" },
									{ k: "--max-pushes=<N>", v: "Cap on automatic pushes per watch (default: 5)" },
									{ k: "--allow=<u1,u2>", v: "Extra GitHub logins treated as trusted collaborators" },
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
