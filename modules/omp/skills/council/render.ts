import type { ReviewMemberStatus, ReviewPhase } from "./review";

export type JsxFactory = (type: string, props: Record<string, unknown>, key?: string) => unknown;

export interface JsxRuntime {
	jsx: JsxFactory;
	jsxs: JsxFactory;
}

export interface CouncilScope {
	kind: "working-tree" | "base" | "pr";
	base?: string;
	head?: string;
}

export interface CouncilMemberState {
	member: string;
	status: ReviewMemberStatus;
	phase?: ReviewPhase;
	model?: string;
	thinking?: string;
	tokens?: number;
	cost?: number;
	thoughtBytes?: number;
	outputBytes?: number;
	outputLines?: number;
	startedAt?: number;
	phaseStartedAt?: number;
	durationMs?: number;
	error?: string;
}

export interface CouncilDetails {
	stage: "running" | "done";
	scope: CouncilScope;
	cabinet?: string;
	updatedAt: number;
	members: CouncilMemberState[];
}

export interface CouncilCallArgs {
	brief?: string;
	cabinet?: string | null;
	members?: string[] | null;
	base?: string | null;
	head?: string | null;
}

export interface CouncilToolResultLike {
	content?: Array<{ type?: string; text?: string }>;
	details?: unknown;
}

export interface CouncilRenderOptions {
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
	if (!ref) return "";
	return /^[0-9a-f]{12,}$/.test(ref) ? ref.slice(0, 7) : ref;
}

export function formatScope(scope: CouncilScope): string {
	if (scope.kind === "pr") return `PR ${shortOid(scope.base)}..${shortOid(scope.head)}`;
	if (scope.kind === "base" && scope.base) return `base ${shortOid(scope.base)}`;
	return "working tree";
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeLine(value: string, maxChars: number): string {
	const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f\p{Cf}\p{Cs}\u2028\u2029]+/gu, " ").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1)}…`;
}

function isCouncilDetails(value: unknown): value is CouncilDetails {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return "stage" in value
		&& (value.stage === "running" || value.stage === "done")
		&& "members" in value && Array.isArray(value.members)
		&& "updatedAt" in value && typeof value.updatedAt === "number"
		&& "scope" in value && typeof value.scope === "object" && value.scope !== null;
}

function parseReports(result: CouncilToolResultLike): Map<string, string> {
	const map = new Map<string, string>();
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
		// Partial status string or plain text message.
	}
	return map;
}

function memberTask(member: CouncilMemberState): string {
	switch (member.status) {
		case "pending":
			return "Queued";
		case "running":
			if (member.phase === "thinking") return "Reasoning";
			if (member.phase === "writing") {
				return member.outputBytes ? `Writing (${formatBytes(member.outputBytes)})` : "Writing";
			}
			if (member.phase === "waiting") return "Reviewing";
			return "Connecting";
		case "done": {
			const parts: string[] = [];
			if (member.outputLines) parts.push(`${member.outputLines} ${member.outputLines === 1 ? "line" : "lines"}`);
			if (member.outputBytes) parts.push(formatBytes(member.outputBytes));
			return parts.length ? `Report · ${parts.join(" · ")}` : "Report ready";
		}
		case "aborted":
			return member.error ?? "Review cancelled.";
		case "failed":
			return member.error ?? "Reviewer failed.";
	}
}

function memberTool(member: CouncilMemberState, updatedAt: number): Record<string, unknown> | undefined {
	if (member.status !== "running") return undefined;
	const age = member.phaseStartedAt !== undefined ? Math.max(0, updatedAt - member.phaseStartedAt) : undefined;
	if (member.phase === "thinking") {
		const intent = member.thoughtBytes ? `Thinking · ${formatBytes(member.thoughtBytes)}` : "Thinking…";
		return { name: "find", intent, ...(age !== undefined ? { age } : {}) };
	}
	if (member.phase === "writing") {
		const intent = member.outputLines
			? `Writing report · ${member.outputLines} ${member.outputLines === 1 ? "line" : "lines"}`
			: "Writing report…";
		return { name: "write", intent, ...(age !== undefined ? { age } : {}) };
	}
	if (member.phase === "waiting") {
		return { name: "proc", intent: "Waiting for model response…", ...(age !== undefined ? { age } : {}) };
	}
	return { name: "proc", intent: "Starting isolated ACP session…", ...(age !== undefined ? { age } : {}) };
}

function memberStats(member: CouncilMemberState, updatedAt: number): Record<string, unknown> | undefined {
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

export function buildScope(base?: string | null, head?: string | null): CouncilScope {
	const baseRef = base === null || base === "" ? undefined : base;
	const headRef = head === null || head === "" ? undefined : head;
	if (headRef !== undefined) return { kind: "pr", base: baseRef, head: headRef };
	if (baseRef !== undefined) return { kind: "base", base: baseRef };
	return { kind: "working-tree" };
}

export function renderCouncilCall(args: CouncilCallArgs | undefined, rt: JsxRuntime | undefined = hostRuntime): unknown {
	if (!rt) return undefined;
	const scope = buildScope(args?.base, args?.head);
	const target = args?.members?.length
		? args.members.join(", ")
		: (args?.cabinet || "default cabinet");
	const spans: Array<{ t: string; s?: string }> = [
		{ t: "Council", s: "toolTitle strong" },
		{ t: ` · ${target}`, s: "muted" },
		{ t: ` · ${formatScope(scope)}`, s: "dim" },
	];
	const children: unknown[] = [el(rt, "text", { spans })];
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
		if (typeof message !== "string" || !message) return undefined;
		return el(rt, "text", { spans: [{ t: sanitizeLine(message, 240), s: "muted" }] });
	}
	const details = result.details;
	const expanded = options?.expanded === true;
	const reports = details.stage === "done" && !options?.isPartial ? parseReports(result) : new Map<string, string>();

	const headerSpans: Array<{ t: string; s?: string }> = [{ t: "Council", s: "toolTitle strong" }];
	if (details.cabinet) headerSpans.push({ t: ` ${details.cabinet}`, s: "muted" });
	headerSpans.push({ t: ` · ${formatScope(details.scope)}`, s: "dim" });

	const headerChildren: unknown[] = [el(rt, "text", { spans: headerSpans })];
	let done = 0, failed = 0, aborted = 0, active = 0;
	for (const member of details.members) {
		if (member.status === "done") done++;
		else if (member.status === "failed") failed++;
		else if (member.status === "aborted") aborted++;
		else active++;
	}
	const total = details.members.length;
	if (active > 0) {
		headerChildren.push(el(rt, "badge", { text: `${done}/${total} done`, tone: "info" }));
		if (failed > 0) headerChildren.push(el(rt, "badge", { text: `${failed} failed`, tone: "error" }));
	} else if (aborted === total && total > 0) {
		headerChildren.push(el(rt, "badge", { text: "cancelled", tone: "warning" }));
	} else if (failed === 0 && aborted === 0) {
		headerChildren.push(el(rt, "badge", { text: `${done}/${total} done`, tone: "success" }));
	} else {
		if (done > 0) headerChildren.push(el(rt, "badge", { text: `${done}/${total} done`, tone: "warning" }));
		if (failed > 0) headerChildren.push(el(rt, "badge", { text: `${failed} failed`, tone: "error" }));
		if (aborted > 0) headerChildren.push(el(rt, "badge", { text: `${aborted} cancelled`, tone: "warning" }));
	}

	const header = el(rt, "row", { gap: "sm", align: "center", children: headerChildren });
	const rows = details.members.map(member => {
		const report = reports.get(member.member);
		const hasReport = member.status === "done" && typeof report === "string" && report.length > 0;
		const stats = memberStats(member, details.updatedAt);
		const tool = memberTool(member, details.updatedAt);
		const props: Record<string, unknown> = {
			name: member.member,
			status: member.status,
			task: memberTask(member),
			...(member.model ? { model: member.model } : {}),
			...(member.thinking ? { thinking: member.thinking } : {}),
			...(stats ? { stats } : {}),
			...(tool ? { tool } : {}),
			...(hasReport ? { collapsible: true, collapsed: !expanded, children: el(rt, "md", { text: report }) } : {}),
		};
		return el(rt, "agent", props, member.member);
	});

	return el(rt, "col", { gap: "xs", children: [header, ...rows] });
}
