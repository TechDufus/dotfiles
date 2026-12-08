import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { buildScope, compactCouncil, type CouncilDetails, preloadTui, renderCouncilCall, renderCouncilResult } from "./render";
import { capturePacket, type ReviewProgress, runCouncil } from "./review";
import { nonEmpty, nonEmptyList, selectMembers } from "./roster";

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
		description: "Capture an isolated review packet (diff and selected excerpts) and dispatch it in parallel to the selected council cabinet; return each reviewer's report or error.",
		loadMode: "essential",
		mergeCallAndResult: true,
		parameters: z.object({
			brief: z.string(),
			context: z.array(z.object({ path: z.string(), start: z.number().int().positive(), end: z.number().int().positive() })),
			cabinet: z.string().optional().describe("Named cabinet instead of the default; omit or leave empty when selecting explicit members."),
			members: z.array(z.string()).optional().describe("Explicit rostered recipients; omit or pass [] when selecting a cabinet."),
			base: z.string().optional().describe("Working tree: comparison base ref (omit or empty for HEAD). PR: full base commit ID from the PR."),
			head: z.string().optional().describe("Review this exact PR head commit instead of the working tree (omit or empty for working tree). Requires full base and head commit IDs."),
		}),
		renderCall: args => renderCouncilCall(args),
		renderResult: (result, options) => renderCouncilResult(result, options),
		async execute(_id, { brief, context, cabinet, members, base, head }, signal, update, ctx) {
			if (ctx.agent.kind !== "main") {
				return text("Council review is only available in the main session. Nothing was sent.");
			}
			if (active) return text("A council review is already in progress. Nothing was sent for this call.");
			const cancelled = () => text("Council review cancelled. Nothing was sent.");
			if (signal?.aborted) return cancelled();
			const normCabinet = nonEmpty(cabinet);
			const normMembers = nonEmptyList(members);
			const normBase = nonEmpty(base);
			const normHead = nonEmpty(head);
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
				const packet = await capturePacket(ctx.cwd, normBase, context, brief, normHead);
				if (signal?.aborted) return cancelled();
				if (!packet) return text("No tracked changes in the selected scope. Nothing was sent.");

				const scope = buildScope(normBase, normHead);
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
				const reports = await runCouncil(recipients, packet, signal, onProgress);
				clearFlushTimer();
				return {
					content: [{ type: "text" as const, text: JSON.stringify(reports) }],
					details: snapshot("done"),
				};
			} finally {
				clearFlushTimer();
				setWorking(undefined);
				active = false;
			}
		},
	});
}
