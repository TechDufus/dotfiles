import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { gitRoot } from "./executables";
import { capturePacket } from "./packet";
import { compactCouncil, type CouncilDetails, preloadTui, renderCouncilCall, renderCouncilResult } from "./render";
import { type ReviewProgress, runCouncil } from "./review";
import { nonEmpty, nonEmptyList, selectMembers } from "./roster";
import { resolveTarget } from "./target";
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
		label: "Council review",
		description: "Review tracked working changes, a local branch against a base, or a GitHub PR with the selected council. Packet access sends only the diff and optional excerpts; source access lets reviewers read/search the pinned source and page the diff.",
		loadMode: "essential",
		mergeCallAndResult: true,
		parameters: z.object({
			brief: z.string(),
			target: z.union([
				z.object({ kind: z.literal("working"), repo: z.string().optional() }).strict(),
				z.object({ kind: z.literal("branch"), branch: z.string(), base: z.string(), repo: z.string().optional() }).strict(),
				z.object({ kind: z.literal("pr"), pr: z.string() }).strict(),
			]).describe("Local targets use the session repository unless repo is specified. For a PR pass its URL or pr:// reference, not commit IDs."),
			access: z.enum(["packet", "source"]).describe("Use packet for diff-only review; source if reviewers need to follow code or inspect a large diff."),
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
				const temp = realpathSync("/tmp");
				if (gitRoot(temp)) throw new Error("Cannot prepare a private council repository inside a working tree.");
				root = await mkdtemp(join(temp, "council-target-"));
				const pinned = await resolveTarget(ctx.cwd, target, root, signal);
				const patch = access === "source" ? join(root, "changes.patch") : undefined;
				const packet = await capturePacket(pinned, context ?? [], brief, patch, signal);
				if (signal?.aborted) return cancelled();
				if (!packet) return text("No tracked changes in the selected scope. Nothing was sent.");

				const scope = { kind: target.kind, label: pinned.label, head: pinned.head, base: pinned.base };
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
				const reports = patch
					? await withReviewWorkspace(pinned.repo, pinned.head, patch, signal,
						ws => runCouncil(recipients, packet, signal, onProgress, ws, pinned.roots), pinned.roots)
					: await runCouncil(recipients, packet, signal, onProgress, undefined, pinned.roots);
				clearFlushTimer();
				return {
					content: [
						{ type: "text" as const, text: JSON.stringify(reports) },
						{ type: "text" as const, text: `Reviewed ${pinned.label}\nBase: ${pinned.base}\nHead: ${pinned.head}\nAccess: ${access}` },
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
