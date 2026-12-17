import { realpathSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionAsyncJobRunContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { gitRoot } from "./executables";
import { capturePacket, PACKET_LIMIT } from "./packet";
import { compactCouncil, type CouncilDetails, type CouncilScope, councilProgress, formatBytes, preloadTui, renderCouncilCall, renderCouncilResult } from "./render";
import { type CouncilMode, type ReviewMemberStatus, type ReviewProgress, type ReviewResult, runCouncil } from "./review";
import { nonEmpty, nonEmptyList, selectMembers } from "./roster";
import { type ResolvedTarget, resolveTarget } from "./target";
import { type ReviewWorkspace, withReviewWorkspace } from "./workspace";

const PROGRESS_COALESCE_MS = 150;
const RESULT_ENTRY = "dotfiles.council.result";

type DeliveredReport = {
	member: string;
	status: ReviewMemberStatus;
	artifact?: string;
	report?: string;
	lines?: number;
	bytes?: number;
	error?: string;
};

function text(message: string) {
	return { content: [{ type: "text" as const, text: message }] };
}

function countLines(value: string): number {
	if (!value) return 0;
	let newlines = 0;
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) === 10) newlines++;
	}
	return newlines + (value.charCodeAt(value.length - 1) === 10 ? 0 : 1);
}

function formatDeliveredReports(delivered: DeliveredReport[]): string {
	const done = delivered.filter(entry => entry.artifact !== undefined || entry.report !== undefined).length;
	const lines = [`Council reports (${done}/${delivered.length} done):`];
	const inline: Array<{ member: string; report: string }> = [];
	let hasArtifacts = false;

	for (const entry of delivered) {
		if (entry.artifact !== undefined) {
			hasArtifacts = true;
			const lineCount = entry.lines ?? 0;
			const size = formatBytes(entry.bytes ?? 0);
			lines.push(`- ${entry.member}: ${entry.artifact} (${lineCount} ${lineCount === 1 ? "line" : "lines"}, ${size})`);
		} else if (entry.report !== undefined) {
			const lineCount = entry.lines ?? 0;
			const size = formatBytes(entry.bytes ?? 0);
			lines.push(`- ${entry.member}: inline (${lineCount} ${lineCount === 1 ? "line" : "lines"}, ${size})`);
			inline.push({ member: entry.member, report: entry.report });
		} else {
			const label = entry.status === "aborted" ? "cancelled" : "failed";
			lines.push(`- ${entry.member}: ${label} — ${entry.error ?? "Reviewer failed."}`);
		}
	}

	if (hasArtifacts) {
		lines.push("", "Read every saved `local://<id>.log` report in parallel before synthesizing.");
	}
	for (const entry of inline) {
		lines.push("", `## Report: ${entry.member}`, "", entry.report);
	}
	return lines.join("\n");
}

async function deliverReports(reports: ReviewResult[], card: CouncilDetails, session: ExtensionContext["sessionManager"]) {
	const delivered: DeliveredReport[] = [];
	for (const [index, entry] of reports.entries()) {
		if (entry.report === undefined) {
			delivered.push({ member: entry.member, status: card.members[index].status, error: entry.error });
			continue;
		}
		(card.reports ??= {})[entry.member] = entry.report;
		let id: string | undefined;
		try { id = await session.saveArtifact(entry.report); } catch {
			// A failed save must not lose this member's report.
		}
		delivered.push({
			member: entry.member, status: "done",
			lines: countLines(entry.report), bytes: Buffer.byteLength(entry.report, "utf8"),
			...(id ? { artifact: `local://${id}.log` } : { report: entry.report }),
		});
	}
	return formatDeliveredReports(delivered);
}

function trackProgress(card: CouncilDetails, job: ExtensionAsyncJobRunContext, refresh: () => void) {
	const byMember = new Map(card.members.map(entry => [entry.member, entry]));
	let timer: NodeJS.Timeout | undefined;
	const emit = () => {
		clearTimeout(timer);
		timer = undefined;
		if (job.isShutdown()) return;
		card.updatedAt = Date.now();
		void job.reportProgress(councilProgress(card.members)).catch(() => {});
		refresh();
	};
	emit();
	return {
		update(progress: ReviewProgress) {
			const entry = byMember.get(progress.member)!;
			const changed = entry.status !== progress.status || entry.phase !== progress.phase
				|| entry.model !== progress.model || entry.thinking !== progress.thinking;
			Object.assign(entry, progress);
			const elapsed = Date.now() - card.updatedAt;
			if (changed || elapsed >= PROGRESS_COALESCE_MS) emit();
			else timer ??= setTimeout(emit, PROGRESS_COALESCE_MS - elapsed);
		},
		finish() {
			clearTimeout(timer);
			// Workspace setup can fail or be cancelled before any reviewer starts.
			for (const entry of card.members) {
				if (entry.status === "pending" || entry.status === "running") {
					entry.status = job.signal.aborted ? "aborted" : "failed";
				}
			}
			card.stage = "done";
			card.updatedAt = Date.now();
		},
	};
}

export function registerReviewTool(pi: ExtensionAPI): void {
	void preloadTui();
	// The tool's receipt is immutable. Keep the live card separate and restore
	// completed cards from session entries, without sending reports to the model twice.
	const cards = new Map<string, CouncilDetails>();
	const restore = (_event: unknown, ctx: ExtensionContext) => {
		if (ctx.agent.kind !== "main") return;
		cards.clear();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== RESULT_ENTRY) continue;
			const saved = entry.data as { callId: string; card: CouncilDetails };
			cards.set(saved.callId, saved.card);
		}
	};
	pi.on("session_start", restore);
	pi.on("session_switch", restore);
	pi.on("session_branch", restore);
	pi.on("session_tree", restore);
	const cardFor = (details: unknown) => {
		if (details && typeof details === "object" && "councilCallId" in details && typeof details.councilCallId === "string") {
			return cards.get(details.councilCallId);
		}
		return details;
	};
	pi.registerTranscriptPresenter(block => {
		if (block.type === "toolCall" && block.toolName === "council_review") return compactCouncil(cardFor(block.result?.details));
	});
	const z = pi.zod;
	let active = false;
	pi.registerTool({
		name: "council_review",
		label: "Council",
		description: "Start a background council on tracked working changes, a local branch against a base, a GitHub PR, or a design/brainstorming topic. Packet access sends the brief (and diff/excerpts when applicable); source access lets reviewers read/search pinned tracked source (and page large diffs/discussions). Reports arrive as a job result; use wait if blocked.",
		loadMode: "essential",
		mergeCallAndResult: true,
		parameters: z.object({
			brief: z.string(),
			target: z.union([
				z.object({ kind: z.literal("working"), repo: z.string().optional() }).strict(),
				z.object({ kind: z.literal("branch"), branch: z.string(), base: z.string(), repo: z.string().optional() }).strict(),
				z.object({ kind: z.literal("pr"), pr: z.string() }).strict(),
				z.object({ kind: z.literal("topic"), repo: z.string().optional() }).strict(),
			]).describe("Local targets use the session repository unless repo is specified. For a PR pass its URL or pr:// reference, not commit IDs. Use topic for brainstorming or design questions without a diff (optionally grounded in a repo via source access or excerpts)."),
			access: z.enum(["packet", "source"]).describe("Use packet for brief/diff-only input (plus optional excerpts); source if reviewers need to read/search pinned repository source or page a large diff."),
			context: z.array(z.object({ path: z.string(), start: z.number().int().positive(), end: z.number().int().positive() })).optional().describe("Optional tracked-file excerpts at the frozen head; inclusive 1-based lines."),
			cabinet: z.string().optional().describe("Named cabinet instead of the default; omit or leave empty when selecting explicit members."),
			members: z.array(z.string()).optional().describe("Explicit rostered recipients; omit or pass [] when selecting a cabinet."),
		}).strict(),
		renderCall: args => renderCouncilCall(args),
		renderResult: (result, options) => renderCouncilResult({ ...result, details: cardFor(result.details) }, options),
		async execute(callId, { brief, context, cabinet, members, target, access }, signal, _update, ctx) {
			if (ctx.agent.kind !== "main") {
				return text("Council review is only available in the main session. Nothing was sent.");
			}
			if (active) return text("A council review is already in progress. Nothing was sent for this call.");
			const cancelled = () => text("Council review cancelled. Nothing was sent.");
			if (signal?.aborted) return cancelled();
			if (!ctx.startAsyncJob) return text("Council requires an OMP session with background jobs. Nothing was sent.");
			const normCabinet = nonEmpty(cabinet);
			const normMembers = nonEmptyList(members);
			let root: string | undefined;
			let dispatched = false;
			active = true;
			const release = async () => {
				try {
					if (root) await rm(root, { recursive: true, force: true });
				} finally {
					active = false;
				}
			};
			try {
				await preloadTui();
				const recipients = await selectMembers(normCabinet, normMembers);
				if (signal?.aborted) return cancelled();
				const mode: CouncilMode = target.kind === "topic" ? "topic" : "review";
				const hasContext = Boolean(context?.length);
				const hasRepo = target.kind === "topic" && nonEmpty(target.repo) !== undefined;
				const needRepo = target.kind !== "topic" || access === "source" || hasContext || hasRepo;
				let packet: string;
				let scope: CouncilScope;
				let summaryFooter: string;
				let pinned: ResolvedTarget | undefined;
				let patch: string | undefined;
				let excludedRoots: string[];

				if (!needRepo) {
					if (!brief.trim()) return text("Provide a brief for a topic council. Nothing was sent.");
					if (Buffer.byteLength(brief) > PACKET_LIMIT) {
						throw new Error("Council packet exceeds the 2 MiB packet limit.");
					}
					const [sessionDir, launchDir] = await Promise.all([
						realpath(ctx.cwd),
						realpath(process.cwd()),
					]).catch(() => {
						throw new Error("Cannot locate the session directory for council.");
					});
					packet = brief;
					scope = { kind: "topic", label: "Topic" };
					summaryFooter = `Topic council\nAccess: ${access}`;
					excludedRoots = [...new Set([gitRoot(sessionDir) ?? sessionDir, gitRoot(launchDir) ?? launchDir])];
				} else {
					if (mode === "topic" && !brief.trim()) return text("Provide a brief for a topic council. Nothing was sent.");
					const temp = realpathSync("/tmp");
					if (gitRoot(temp)) throw new Error("Cannot prepare a private council repository inside a working tree.");
					root = await mkdtemp(join(temp, "council-target-"));
					pinned = await resolveTarget(ctx.cwd, target, root, signal);
					patch = mode === "review" && access === "source" ? join(root, "changes.patch") : undefined;
					packet = await capturePacket(pinned, context ?? [], brief, patch, signal, access === "source");
					if (!packet) return text("No tracked changes in the selected scope. Nothing was sent.");
					scope = { kind: target.kind, label: pinned.label, head: pinned.head, ...(pinned.base ? { base: pinned.base } : {}) };
					summaryFooter = pinned.base
						? `Reviewed ${pinned.label}\nBase: ${pinned.base}\nHead: ${pinned.head}\nAccess: ${access}`
						: `Topic council (${pinned.label})\nHead: ${pinned.head}\nAccess: ${access}`;
					excludedRoots = pinned.roots;
				}

				if (signal?.aborted) return cancelled();
				const label = normCabinet ? `Council ${normCabinet}` : "Council";
				// Freeze the target before returning control to the agent. From here
				// the job owns the workspace and reviewers, never the submitting turn.
				const jobId = ctx.startAsyncJob(label, async job => {
					const card: CouncilDetails = {
						stage: "running", scope, cabinet: normCabinet, jobId: job.jobId, updatedAt: Date.now(),
						members: recipients.map(member => ({ member, status: "pending" })),
					};
					cards.set(callId, card);
					const refresh = () => {
						try { ctx.ui.refreshTranscript([callId]); } catch {
							// A closed view must not interrupt the job.
						}
					};
					const progress = trackProgress(card, job, refresh);
					try {
						const run = (ws?: ReviewWorkspace) =>
							runCouncil(recipients, packet, job.signal, progress.update, ws, excludedRoots, mode);
						const reports = pinned && access === "source"
							? await withReviewWorkspace(pinned, patch, job.signal, run)
							: await run();
						if (job.isShutdown()) return "Council session ended.";
						return `${await deliverReports(reports, card, ctx.sessionManager)}\n\n${summaryFooter}`;
					} finally {
						progress.finish();
						if (!job.isShutdown()) {
							try { pi.appendEntry(RESULT_ENTRY, { callId, card }); } catch {
								// Losing replay of the card must not discard the job result.
							}
							refresh();
						}
						await release();
					}
				}, { intent: recipients.join(", ") });
				dispatched = true;
				return {
					...text(`${label} started (proc://${jobId}): ${recipients.join(", ")}. Reports arrive automatically. Use wait if blocked; do not dispatch again.`),
					details: { councilCallId: callId, jobId },
				};
			} finally {
				if (!dispatched) await release();
			}
		},
	});
}
