import { realpathSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { gitRoot } from "./executables";
import { capturePacket, PACKET_LIMIT } from "./packet";
import { compactCouncil, type CouncilDetails, type CouncilScope, preloadTui, renderCouncilCall, renderCouncilResult } from "./render";
import { type CouncilMode, type ReviewProgress, runCouncil } from "./review";
import { nonEmpty, nonEmptyList, selectMembers } from "./roster";
import { type ResolvedTarget, resolveTarget } from "./target";
import { withReviewWorkspace } from "./workspace";

const PROGRESS_COALESCE_MS = 150;

function text(message: string) {
	return { content: [{ type: "text" as const, text: message }] };
}

function statusSummary(members: ReviewProgress[]): string {
	let settled = 0;
	for (const member of members) {
		if (member.status === "done" || member.status === "failed" || member.status === "aborted") settled++;
	}
	return `Council reviewing (${settled}/${members.length} settled)`;
}

export function registerReviewTool(pi: ExtensionAPI): void {
	void preloadTui();
	pi.registerTranscriptPresenter(block => {
		if (block.type === "toolCall" && block.toolName === "council_review") return compactCouncil(block.result?.details);
	});
	const z = pi.zod;
	let active = false;
	pi.registerTool({
		name: "council_review",
		label: "Council",
		description: "Run the selected council on tracked working changes, a local branch against a base, a GitHub PR, or a design/brainstorming topic. Packet access sends the brief (and diff/excerpts when applicable); source access lets reviewers read/search pinned tracked source (and page large diffs/discussions).",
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
		renderResult: (result, options) => renderCouncilResult(result, options),
		async execute(_id, { brief, context, cabinet, members, target, access }, signal, update, ctx) {
			if (ctx.agent.kind !== "main") {
				return text("Council review is only available in the main session. Nothing was sent.");
			}
			if (active) return text("A council review is already in progress. Nothing was sent for this call.");
			const cancelled = () => text("Council review cancelled. Nothing was sent.");
			if (signal?.aborted) return cancelled();
			const normCabinet = nonEmpty(cabinet);
			const normMembers = nonEmptyList(members);
			let root: string | undefined;
			active = true;
			let flushTimer: NodeJS.Timeout | undefined;
			const clearFlushTimer = () => {
				if (flushTimer !== undefined) {
					clearTimeout(flushTimer);
					flushTimer = undefined;
				}
			};
			const setWorking = (message: string | undefined) => {
				try { ctx.ui?.setWorkingMessage?.(message); } catch {}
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
					if (signal?.aborted) return cancelled();
					if (!packet) return text("No tracked changes in the selected scope. Nothing was sent.");
					scope = { kind: target.kind, label: pinned.label, head: pinned.head, ...(pinned.base ? { base: pinned.base } : {}) };
					summaryFooter = pinned.base
						? `Reviewed ${pinned.label}\nBase: ${pinned.base}\nHead: ${pinned.head}\nAccess: ${access}`
						: `Topic council (${pinned.label})\nHead: ${pinned.head}\nAccess: ${access}`;
					excludedRoots = pinned.roots;
				}

				const cabinetLabel = normMembers === undefined ? normCabinet : undefined;
				const states: ReviewProgress[] = recipients.map(member => ({ member, status: "pending" }));
				const byMember = new Map(states.map(entry => [entry.member, entry]));
				const snapshot = (stage: CouncilDetails["stage"]): CouncilDetails => ({
					stage,
					scope,
					...(cabinetLabel ? { cabinet: cabinetLabel } : {}),
					updatedAt: Date.now(),
					members: states.map(entry => ({ ...entry })),
				});
				let lastEmit = 0;
				const emitNow = () => {
					clearFlushTimer();
					lastEmit = Date.now();
					try {
						update?.({
							content: [{ type: "text" as const, text: statusSummary(states) }],
							details: snapshot("running"),
						});
					} catch {
						// Partial UI updates must not abort the review.
					}
				};
				const onProgress = (progress: ReviewProgress) => {
					const entry = byMember.get(progress.member);
					if (!entry) return;
					const statusChanged = entry.status !== progress.status;
					const discrete = statusChanged
						|| entry.phase !== progress.phase
						|| entry.model !== progress.model
						|| entry.thinking !== progress.thinking;
					Object.assign(entry, progress);
					if (statusChanged) setWorking(statusSummary(states));
					const elapsed = Date.now() - lastEmit;
					if (discrete || elapsed >= PROGRESS_COALESCE_MS) {
						emitNow();
					} else if (flushTimer === undefined) {
						flushTimer = setTimeout(emitNow, PROGRESS_COALESCE_MS - elapsed);
						flushTimer.unref?.();
					}
				};

				setWorking(statusSummary(states));
				emitNow();
				const reports = pinned && access === "source"
					? await withReviewWorkspace(pinned, patch, signal,
						ws => runCouncil(recipients, packet, signal, onProgress, ws, excludedRoots, mode))
					: await runCouncil(recipients, packet, signal, onProgress, undefined, excludedRoots, mode);
				clearFlushTimer();
				return {
					content: [
						{ type: "text" as const, text: JSON.stringify(reports) },
						{ type: "text" as const, text: summaryFooter },
					],
					details: snapshot("done"),
				};
			} finally {
				clearFlushTimer();
				setWorking(undefined);
				active = false;
				if (root) await rm(root, { recursive: true, force: true });
			}
		},
	});
}
