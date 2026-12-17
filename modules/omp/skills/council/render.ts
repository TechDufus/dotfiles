import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ReviewProgress } from "./review";
import { nonEmpty } from "./roster";
import type { CouncilTarget } from "./target";

type JsxFactory = (type: string, props: Record<string, unknown>, key?: string) => unknown;

interface JsxRuntime {
	jsx: JsxFactory;
	jsxs: JsxFactory;
}

export interface CouncilScope {
	kind: CouncilTarget["kind"] | "working-tree" | "base";
	label?: string;
	base?: string;
	head?: string;
}

export interface CouncilDetails {
	stage: "running" | "done";
	jobId?: string;
	scope: CouncilScope;
	cabinet?: string;
	updatedAt: number;
	members: ReviewProgress[];
	reports?: Record<string, string>;
}

interface CouncilCallArgs {
	brief?: string;
	cabinet?: string | null;
	members?: string[] | null;
	target?: CouncilTarget;
}

interface CouncilToolResultLike {
	content?: Array<{ type?: string; text?: string }>;
	details?: unknown;
}

interface CouncilRenderOptions {
	expanded?: boolean;
	isPartial?: boolean;
}

let hostRuntime: JsxRuntime | undefined;
let tuiLoad: Promise<void> | undefined;

// Resolve @oh-my-pi/pi-tui lazily so standalone Bun tests outside the OMP binary
// can import and test this module without tripping on host-only package resolution.
export function preloadTui(): Promise<void> {
	if (!tuiLoad) {
		tuiLoad = import("@oh-my-pi/pi-tui").then(
			mod => {
				if (typeof mod.jsx === "function") {
					const jsx = mod.jsx as JsxFactory;
					const jsxs = (typeof mod.jsxs === "function" ? mod.jsxs : jsx) as JsxFactory;
					hostRuntime = { jsx, jsxs };
				}
			},
			() => {},
		);
	}
	return tuiLoad;
}

function el(rt: JsxRuntime, type: string, props: Record<string, unknown>, key?: string): unknown {
	return Array.isArray(props.children) ? rt.jsxs(type, props, key) : rt.jsx(type, props, key);
}

function shortOid(ref: string | undefined): string {
	return ref && /^[0-9a-f]{12,}$/.test(ref) ? ref.slice(0, 7) : (ref ?? "");
}

function formatScope(scope: CouncilScope): string {
	if (scope.label) return `${sanitizeLine(scope.label, 120)}${scope.head ? ` @ ${shortOid(scope.head)}` : ""}`;
	if (scope.kind === "pr") return `PR ${shortOid(scope.base)}..${shortOid(scope.head)}`;
	if (scope.kind === "base" && scope.base) return `base ${shortOid(scope.base)}`;
	return "working tree";
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeLine(value: string, maxChars: number): string {
	const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f\p{Cf}\p{Cs}\u2028\u2029]+/gu, " ").trim();
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

function isCouncilDetails(value: unknown): value is CouncilDetails {
	return !!value && typeof value === "object" && !Array.isArray(value)
		&& "stage" in value && (value.stage === "running" || value.stage === "done")
		&& "members" in value && Array.isArray(value.members)
		&& "updatedAt" in value && typeof value.updatedAt === "number"
		&& "scope" in value && typeof value.scope === "object" && value.scope !== null;
}

function parseReports(result: CouncilToolResultLike, details: CouncilDetails): Map<string, string> {
	const map = new Map<string, string>();
	if (details.reports && typeof details.reports === "object" && !Array.isArray(details.reports)) {
		for (const [member, report] of Object.entries(details.reports)) {
			if (typeof report === "string" && report.length > 0) map.set(member, report);
		}
		if (map.size > 0) return map;
	}
	// Fallback for older transcripts persisted before reports moved into details.
	const text = result.content?.[0]?.text;
	if (typeof text !== "string" || !text.startsWith("[")) return map;
	try {
		const parsed: unknown = JSON.parse(text);
		if (!Array.isArray(parsed)) return map;
		for (const item of parsed) {
			if (item && typeof item === "object" && "member" in item && "report" in item
				&& typeof item.member === "string" && typeof item.report === "string") {
				map.set(item.member, item.report);
			}
		}
	} catch {
		// Partial status string, plain text, or truncated JSON.
	}
	return map;
}

function memberTask(member: ReviewProgress): string {
	switch (member.status) {
		case "pending": return "Queued";
		case "running":
			if (member.phase === "thinking") return "Reasoning";
			if (member.phase === "writing") return member.outputBytes ? `Writing (${formatBytes(member.outputBytes)})` : "Writing";
			return member.phase === "waiting" ? "Reviewing" : "Connecting";
		case "done": {
			const parts: string[] = [];
			if (member.outputLines) parts.push(`${member.outputLines} ${member.outputLines === 1 ? "line" : "lines"}`);
			if (member.outputBytes) parts.push(formatBytes(member.outputBytes));
			return parts.length ? `Report · ${parts.join(" · ")}` : "Report ready";
		}
		case "aborted": return member.error ?? "Review cancelled.";
		case "failed": return member.error ?? "Reviewer failed.";
	}
}

export function councilProgress(members: ReviewProgress[]): string {
	return members.map(member => {
		const model = member.model ? ` · ${sanitizeLine(member.model, 100)}` : "";
		return `${member.member}: ${memberTask(member)}${model}`;
	}).join("\n");
}

function councilTitle(details: CouncilDetails): string {
	const cabinet = details.cabinet ? ` ${details.cabinet}` : "";
	const job = details.stage === "running" && details.jobId ? ` · proc://${details.jobId}` : "";
	return `Council${cabinet}${job}`;
}

function memberTool(member: ReviewProgress, updatedAt: number): Record<string, unknown> | undefined {
	if (member.status !== "running") return undefined;
	const age = member.phaseStartedAt !== undefined ? Math.max(0, updatedAt - member.phaseStartedAt) : undefined;
	const base = age !== undefined ? { age } : {};
	if (member.phase === "thinking") {
		return { name: "find", intent: member.thoughtBytes ? `Thinking · ${formatBytes(member.thoughtBytes)}` : "Thinking…", ...base };
	}
	if (member.phase === "writing") {
		const intent = member.outputLines
			? `Writing report · ${member.outputLines} ${member.outputLines === 1 ? "line" : "lines"}`
			: "Writing report…";
		return { name: "write", intent, ...base };
	}
	return {
		name: "proc",
		intent: member.phase === "waiting" ? "Waiting for model response…" : "Starting isolated ACP session…",
		...base,
	};
}

function memberStats(member: ReviewProgress, updatedAt: number): Record<string, unknown> | undefined {
	if (member.status === "pending") return undefined;
	const stats: Record<string, unknown> = {};
	if (member.status === "running") {
		if (member.startedAt !== undefined) stats.age = Math.max(0, updatedAt - member.startedAt);
	} else if (member.durationMs !== undefined) {
		stats.took = member.durationMs;
	}
	if (member.tokens && member.tokens > 0) stats.tokens = member.tokens;
	if (member.cost && member.cost > 0) stats.cost = member.cost;
	return Object.keys(stats).length ? stats : undefined;
}

function requestedScope(target?: CouncilTarget): string {
	if (target?.kind === "pr") return sanitizeLine(target.pr ?? "", 120);
	if (target?.kind === "branch") return sanitizeLine(`${target.branch ?? ""} against ${target.base ?? ""}`, 120);
	if (target?.kind === "topic") return target.repo ? sanitizeLine(`topic in ${target.repo}`, 120) : "topic";
	return target?.repo ? sanitizeLine(`working changes in ${target.repo}`, 120) : "working changes";
}

const indicators = {
	pending: ["status.pending", "muted"],
	running: ["status.running", "accent"],
	thinking: ["icon.intelligence", "thinkingHigh"],
	writing: ["tool.write", "info"],
	done: ["status.done", "success"],
	failed: ["status.error", "error"],
	aborted: ["status.aborted", "warning"],
} as const;

// Transcript presenter rows sit outside the tool body's collapsed line limit.
export function compactCouncil(details: unknown) {
	if (!isCouncilDetails(details)) return undefined;
	const { symbols } = currentTheme();
	const nameWidth = Math.min(20, details.members.reduce((width, m) => Math.max(width, m.member.length), 0));
	let settled = 0;
	const rows = details.members.map(member => {
		const { status } = member;
		const active = status === "pending" || status === "running";
		if (!active) settled++;
		const state = active ? memberTask(member) : status === "done" ? "Done" : status === "failed" ? "Failed" : "Cancelled";
		const phase = status === "running" && (member.phase === "thinking" || member.phase === "writing") ? member.phase : status;
		const [key, tone] = indicators[phase];
		const row = [
			{ t: symbols.symbol(key), s: symbols.preset === "nerd" ? `icon ${tone}` : tone, fx: status === "running" ? "pulse" as const : undefined },
			{ t: ` ${member.member.padEnd(nameWidth)}`, s: "strong" },
			{ t: `  ${state}`, s: tone },
		];
		if (member.model) row.push({ t: ` · ${sanitizeLine(member.model, 100)}`, s: "dim" });
		return row;
	});
	const label = `${councilTitle(details)} · ${formatScope(details.scope)} · ${settled}/${rows.length} settled`;
	return { compact: { label, rows } };
}

export function renderCouncilCall(args: CouncilCallArgs | undefined, rt: JsxRuntime | undefined = hostRuntime): unknown {
	if (!rt) return undefined;
	const target = args?.members?.length ? args.members.join(", ") : (nonEmpty(args?.cabinet) ?? "default cabinet");
	const children: unknown[] = [el(rt, "text", {
		spans: [
			{ t: "Council", s: "toolTitle strong" },
			{ t: ` · ${target}`, s: "muted" },
			{ t: ` · ${requestedScope(args?.target)}`, s: "dim" },
		],
	})];
	const brief = typeof args?.brief === "string" ? sanitizeLine(args.brief, 110) : "";
	if (brief) children.push(el(rt, "text", { spans: [{ t: brief, s: "muted" }] }));
	return el(rt, "col", { gap: "xs", children });
}

export function renderCouncilResult(
	result: CouncilToolResultLike | undefined,
	options: CouncilRenderOptions | undefined,
	rt: JsxRuntime | undefined = hostRuntime,
): unknown {
	if (!rt || !result) return undefined;
	if (!isCouncilDetails(result.details)) {
		const message = result.content?.[0]?.text;
		return typeof message === "string" && message
			? el(rt, "text", { spans: [{ t: sanitizeLine(message, 240), s: "muted" }] })
			: undefined;
	}
	const details = result.details;
	const expanded = options?.expanded === true;
	const reports = details.stage === "done" && !options?.isPartial ? parseReports(result, details) : new Map<string, string>();

	const headerSpans: Array<{ t: string; s?: string }> = [{ t: councilTitle(details), s: "toolTitle strong" }];
	headerSpans.push({ t: ` · ${formatScope(details.scope)}`, s: "dim" });

	let done = 0, failed = 0, aborted = 0, active = 0;
	for (const member of details.members) {
		if (member.status === "done") done++;
		else if (member.status === "failed") failed++;
		else if (member.status === "aborted") aborted++;
		else active++;
	}
	const total = details.members.length;
	const badge = (text: string, tone: string) => el(rt, "badge", { text, tone, shrink: 0 });
	const headerChildren: unknown[] = [el(rt, "text", {
		spans: headerSpans,
		grow: 1,
		shrink: 1,
		basis: 0,
		truncate: "end",
	})];
	if (active > 0) {
		headerChildren.push(badge(`${done}/${total} done`, "info"));
		if (failed > 0) headerChildren.push(badge(`${failed} failed`, "error"));
	} else if (aborted === total && total > 0) {
		headerChildren.push(badge("cancelled", "warning"));
	} else if (failed === 0 && aborted === 0) {
		headerChildren.push(badge(`${done}/${total} done`, "success"));
	} else {
		if (done > 0) headerChildren.push(badge(`${done}/${total} done`, "warning"));
		if (failed > 0) headerChildren.push(badge(`${failed} failed`, "error"));
		if (aborted > 0) headerChildren.push(badge(`${aborted} cancelled`, "warning"));
	}

	const header = el(rt, "row", { gap: "sm", align: "center", children: headerChildren });
	const rows = details.members.map(member => {
		const report = reports.get(member.member);
		const hasReport = member.status === "done" && typeof report === "string" && report.length > 0;
		const stats = memberStats(member, details.updatedAt);
		const tool = memberTool(member, details.updatedAt);
		return el(rt, "agent", {
			name: member.member,
			status: member.status,
			task: memberTask(member),
			...(member.model ? { model: member.model } : {}),
			...(member.thinking ? { thinking: member.thinking } : {}),
			...(stats ? { stats } : {}),
			...(tool ? { tool } : {}),
			...(hasReport ? { collapsible: true, collapsed: !expanded, children: el(rt, "md", { text: report }) } : {}),
		}, member.member);
	});

	return el(rt, "col", { gap: "xs", children: [header, ...rows] });
}
