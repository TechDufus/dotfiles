import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	buildScope,
	type CouncilDetails,
	type CouncilMemberState,
	preloadTui,
	renderCouncilCall,
	renderCouncilResult,
} from "./render";
import { capturePacket, type ReviewProgress, runCouncil } from "./review";
import { selectMembers } from "./roster";

const PROGRESS_COALESCE_MS = 150;

function optionalString(value: string | null | undefined): string | undefined {
	return value === undefined || value === null || value === "" ? undefined : value;
}

function optionalMembers(value: string[] | null | undefined): string[] | undefined {
	return value && value.length > 0 ? value : undefined;
}

function text(message: string) {
	return { content: [{ type: "text" as const, text: message }] };
}

function statusSummary(members: CouncilMemberState[]): string {
	let settled = 0;
	for (const member of members) {
		if (member.status === "done" || member.status === "failed" || member.status === "aborted") settled++;
	}
	return `Council reviewing (${settled}/${members.length} settled)`;
}

export function registerReviewTool(pi: ExtensionAPI): void {
	void preloadTui();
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
			const normCabinet = optionalString(cabinet);
			const normMembers = optionalMembers(members);
			const normBase = optionalString(base);
			const normHead = optionalString(head);
			active = true;
			let flushTimer: NodeJS.Timeout | undefined;
			const clearFlushTimer = () => {
				if (flushTimer !== undefined) {
					clearTimeout(flushTimer);
					flushTimer = undefined;
				}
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
				const states: CouncilMemberState[] = recipients.map(member => ({ member, status: "pending" }));
				const byMember = new Map(states.map(entry => [entry.member, entry]));
				const snapshot = (stage: CouncilDetails["stage"]): CouncilDetails => ({
					stage,
					scope,
					...(cabinetLabel ? { cabinet: cabinetLabel } : {}),
					updatedAt: Date.now(),
					members: states.map(entry => ({ ...entry })),
				});
				const emit = (stage: CouncilDetails["stage"]) => {
					const details = snapshot(stage);
					try {
						update?.({
							content: [{ type: "text" as const, text: statusSummary(states) }],
							details,
						});
					} catch {
						// Partial UI updates must not abort the review.
					}
				};

				let lastEmit = 0;
				const emitNow = () => {
					clearFlushTimer();
					lastEmit = Date.now();
					emit("running");
				};
				const setWorking = () => {
					try {
						ctx.ui?.setWorkingMessage?.(statusSummary(states));
					} catch {
						// Optional status line helper.
					}
				};
				const onProgress = (progress: ReviewProgress) => {
					const entry = byMember.get(progress.member);
					if (!entry) return;
					const discrete = entry.status !== progress.status
						|| entry.phase !== progress.phase
						|| entry.model !== progress.model
						|| entry.thinking !== progress.thinking;
					const statusChanged = entry.status !== progress.status;
					Object.assign(entry, progress);
					if (statusChanged) setWorking();
					const elapsed = Date.now() - lastEmit;
					if (discrete || elapsed >= PROGRESS_COALESCE_MS) {
						emitNow();
					} else if (flushTimer === undefined) {
						flushTimer = setTimeout(emitNow, PROGRESS_COALESCE_MS - elapsed);
						flushTimer.unref?.();
					}
				};

				setWorking();
				emitNow();
				const reports = await runCouncil(recipients, packet, signal, onProgress);
				clearFlushTimer();
				for (const report of reports) {
					const entry = byMember.get(report.member);
					if (!entry) continue;
					if (report.report) {
						entry.status = "done";
						delete entry.error;
					} else if (entry.status !== "aborted") {
						entry.status = report.error === "Review cancelled." ? "aborted" : "failed";
						entry.error = report.error;
					}
				}
				return {
					content: [{ type: "text" as const, text: JSON.stringify(reports) }],
					details: snapshot("done"),
				};
			} finally {
				clearFlushTimer();
				try {
					ctx.ui?.setWorkingMessage?.(undefined);
				} catch {
					// Ignore UI teardown errors.
				}
				active = false;
			}
		},
	});
}
