import { realpathSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionAgentRunContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { gitRoot } from "./executables";
import { capturePacket, PACKET_LIMIT } from "./packet";
import { type CouncilMode, type ReviewProgress, runReviewer } from "./review";
import { nonEmpty, selectMembers } from "./roster";
import { type CouncilTarget, resolveTarget } from "./target";
import { type ReviewWorkspace, withReviewWorkspace } from "./workspace";

function text(message: string) {
	return { content: [{ type: "text" as const, text: message }] };
}

type Request = {
	brief: string;
	target: CouncilTarget;
	access: "packet" | "source";
	context?: { path: string; start: number; end: number }[];
	cabinet?: string;
	members?: string[];
};

type Review = {
	mode: CouncilMode;
	packet: Buffer;
	scope: string;
	excludedRoots: string[];
	workspace?: ReviewWorkspace;
};

async function withReviewInputs(
	cwd: string, { brief, target, access, context }: Request, signal: AbortSignal | undefined,
	run: (review: Review) => Promise<void>,
): Promise<string | undefined> {
	const mode = target.kind === "topic" ? "topic" : "review";
	if (mode === "topic" && !brief.trim()) return "Provide a brief for a topic council. Nothing was sent.";
	if (target.kind === "topic" && !nonEmpty(target.repo) && !context?.length && access === "packet") {
		if (Buffer.byteLength(brief) > PACKET_LIMIT) throw new Error("Council packet exceeds the 2 MiB packet limit.");
		const dir = await realpath(cwd).catch(() => { throw new Error("Cannot locate the session directory for council."); });
		await run({ mode, packet: Buffer.from(brief), scope: "Topic council\nAccess: packet", excludedRoots: [gitRoot(dir) ?? dir] });
		return;
	}

	const temp = realpathSync("/tmp");
	if (gitRoot(temp)) throw new Error("Cannot prepare a private council repository inside a working tree.");
	const root = await mkdtemp(join(temp, "council-target-"));
	try {
		const pinned = await resolveTarget(cwd, target, root, signal);
		const patch = mode === "review" && access === "source" ? join(root, "changes.patch") : undefined;
		const packet = await capturePacket(pinned, context ?? [], brief, patch, signal, access === "source");
		if (!packet) return "No tracked changes in the selected scope. Nothing was sent.";
		const scope = pinned.base
			? `Reviewed ${pinned.label}\nBase: ${pinned.base}\nHead: ${pinned.head}\nAccess: ${access}`
			: `Topic council (${pinned.label})\nHead: ${pinned.head}\nAccess: ${access}`;
		const review: Review = { mode, packet: Buffer.from(packet), scope, excludedRoots: pinned.roots };
		if (access === "source") {
			await withReviewWorkspace(pinned, patch, signal, workspace => run({ ...review, workspace }));
		} else {
			await run(review);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

const activity = { starting: "Connecting", waiting: "Reviewing", thinking: "Reasoning", writing: "Writing report" };

async function reviewAsAgent(member: string, review: Review, agent: ExtensionAgentRunContext): Promise<string> {
	const result = await runReviewer(member, review.packet, {
		mode: review.mode, workspace: review.workspace, excludedRoots: review.excludedRoots, signal: agent.signal,
		onProgress({ phase, model, thinking }: ReviewProgress) {
			agent.setActivity([activity[phase], model, thinking].filter(Boolean).join(" · "));
		},
	});
	agent.signal.throwIfAborted();
	if ("error" in result) throw new Error(result.error);
	const { report, model, usage, cost } = result;
	// Only the completed report belongs in the native transcript, never raw ACP traffic or reasoning.
	agent.append({
		role: "assistant", api: "acp", provider: member, model: model ?? member,
		content: [{ type: "text", text: report }], stopReason: "stop", timestamp: Date.now(),
		usage: {
			...usage ?? { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0 },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost ?? 0 },
		},
	});
	return report;
}

export function registerReviewTool(pi: ExtensionAPI): void {
	const active = new Map<string, Promise<void>>();
	const jobs = new Set<string>();
	let closing = false;
	pi.on("session_shutdown", async (_event, ctx) => {
		// OMP ends an agent's turn immediately on cancellation. Reap ACP before the host exits.
		closing = true;
		for (const id of jobs) ctx.cancelAsyncJob(id);
		await Promise.allSettled(active.values());
	});

	async function dispatch(request: Request, signal: AbortSignal | undefined, ctx: ExtensionContext) {
		if (ctx.agent.kind !== "main") return text("Council review is only available in the main session. Nothing was sent.");
		const startAgent = ctx.startAgent;
		if (!startAgent) return text("Council requires OMP's native agent support. Nothing was sent.");
		const session = ctx.sessionManager.getSessionId();
		if (active.has(session)) return text("A council review is already in progress. Nothing was sent for this call.");
		const cancelled = () => closing || signal?.aborted || session !== ctx.sessionManager.getSessionId();
		if (cancelled()) return text("Council review cancelled. Nothing was sent.");
		const receipt = Promise.withResolvers<string>();
		const label = request.cabinet ? `Council ${request.cabinet}` : "Council";
		let admitted = false;
		const lifetime = (async () => {
			const recipients = await selectMembers(request.cabinet, request.members);
			if (cancelled()) return "Council review cancelled. Nothing was sent.";
			return withReviewInputs(ctx.cwd, request, signal, async review => {
				if (cancelled()) return;
				// startAgent starts the callback before returning its handle. OMP can end
				// the native turn on abort before ACP has exited and released the checkout.
				const work: Promise<string>[] = [];
				const task = `${review.scope}\n\n${request.brief}`;
				const registrations = await Promise.allSettled(recipients.map(async member => startAgent({
					name: member, agent: "council", description: `${label} · ${member}`, task,
				}, agent => {
					if (closing || session !== ctx.sessionManager.getSessionId()) throw new Error("Council session ended.");
					jobs.add(agent.jobId);
					const done = reviewAsAgent(member, review, agent).finally(() => jobs.delete(agent.jobId));
					work.push(done);
					return done;
				})));
				const lines = registrations.map((entry, i) => entry.status === "fulfilled"
					? `- ${recipients[i]}: agent://${entry.value.id}`
					: `- ${recipients[i]}: not started — ${entry.reason instanceof Error ? entry.reason.message : "Registration failed."}`);
				admitted = registrations.some(entry => entry.status === "fulfilled");
				lines.push(admitted
					? "Reports arrive separately. Wait for every started reviewer before one synthesis. NEVER redispatch."
					: "No reviewers started.");
				receipt.resolve([`${label} · ${review.scope}`, ...lines].join("\n"));
				await Promise.allSettled(work);
			});
		})().then(skipped => {
			receipt.resolve(skipped ?? "Council review cancelled. Nothing was sent.");
		}, error => {
			if (!admitted) receipt.reject(error);
			else if (!closing && session === ctx.sessionManager.getSessionId()) {
				ctx.ui.notify("Council finished, but could not remove its temporary workspace.", "warning");
			}
		}).finally(() => active.delete(session));
		active.set(session, lifetime);
		return text(await receipt.promise);
	}

	const z = pi.zod;
	pi.registerTool({
		name: "council_review",
		label: "Council",
		description: "Dispatch the council: one reviewer agent per member on working changes, a branch, a GitHub PR, or a topic. Use only when the user asks for a council or cabinet. Reports arrive separately; wait for every started reviewer, then synthesize once.",
		loadMode: "essential",
		parameters: z.object({
			brief: z.string().describe("What to review or discuss: the focus, the user's question, and constraints. Reviewers see only this brief and the target evidence, so make it self-contained."),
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
		execute: (_id, request, signal, _update, ctx) => dispatch(request, signal, ctx),
	});
}
