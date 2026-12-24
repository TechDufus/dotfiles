import * as path from "node:path";
import { buildShellLaunchCommand, resolveAgentSpec, type DetectAgentInput } from "./agent";
import {
	createOvnfsCheckout,
	fetchIssueMetadata,
	listBlockedBranchPrefixes,
	pickUniqueNames,
	resolveBaseForSpawn,
	resolveCanonicalRepo,
	resolveGitHubRepo,
} from "./git-ovnfs";
import { generateLaneId, readLedger, sweepStalePrompts, upsertLane, writePromptFile } from "./ledger";
import { buildHandoffPrompt, extractSessionHandoff, parseIssueReference, type SessionManagerLike } from "./prompt";
import { openShellTabAndLaunch, readTernSnapshot, resolveCallerIdentity } from "./tern";
import { generateTabTitle, type ModelHostLike, type TitleGeneratorFn } from "./title";
import type { CheckoutAudit, ExecFn, GcResult, LaneRecord, SpawnOptions, SpawnOutcome, SpawnPlan } from "./types";

export interface OrchestratorContext {
	exec: ExecFn;
	cwd: string;
	stateRoot: string;
	sessionManager?: SessionManagerLike;
	modelHost?: ModelHostLike;
	titleGenerator?: TitleGeneratorFn;
	env?: Record<string, string | undefined>;
	argv?: string[];
	wrapperDir?: string;
	homeDir?: string;
	fetchStaleMs?: number;
	nowMs?: number;
}

export async function planAndSpawnTab(
	ocx: OrchestratorContext,
	opts: SpawnOptions,
): Promise<SpawnOutcome> {
	const env = ocx.env ?? process.env;
	const { sourceRoot, repoName } = await resolveCanonicalRepo(ocx.exec, ocx.cwd);
	const tern = await readTernSnapshot(ocx.exec, sourceRoot);
	const sessionFile = ocx.sessionManager?.getSessionFile?.();
	const caller = resolveCallerIdentity(tern, {
		sessionFile,
		envTernPane: env.TERN_PANE,
	});

	const inheritInput: DetectAgentInput = {
		argv: ocx.argv ?? process.argv,
		runningLine: caller.runningLine,
		env,
		wrapperDir: ocx.wrapperDir,
		homeDir: ocx.homeDir ?? env.HOME,
	};
	const agent = resolveAgentSpec(
		{ agent: opts.agent, model: opts.model, thinking: opts.thinking },
		inheritInput,
	);

	const base = await resolveBaseForSpawn(ocx.exec, sourceRoot, {
		explicitBase: opts.base,
		fetch: opts.fetch,
		noFetch: opts.noFetch,
		dryRun: opts.dryRun,
		fetchStaleMs: ocx.fetchStaleMs,
		nowMs: ocx.nowMs,
	});

	let issueRepo: string | undefined;
	let issueNumber: number | undefined;
	let issueTitleText: string | undefined;
	let issueLabels: string[] = [];

	if (opts.mode === "issue") {
		const parsed = parseIssueReference(opts.issue ?? "");
		const localGhRepo = await resolveGitHubRepo(ocx.exec, sourceRoot);
		if (parsed.owner && parsed.repo) {
			issueRepo = `${parsed.owner}/${parsed.repo}`;
		} else if (localGhRepo) {
			issueRepo = localGhRepo;
		} else {
			throw new Error("Could not infer GitHub owner/repo from origin remote. Pass owner/repo#123 or a GitHub issue URL.");
		}
		issueNumber = parsed.number;
		const meta = await fetchIssueMetadata(ocx.exec, sourceRoot, issueRepo, issueNumber);
		issueLabels = meta.labels;
		issueTitleText = meta.title;
	}

	const titleSeedText = opts.mode === "task"
		? (opts.task ?? "")
		: opts.mode === "issue"
			? [issueTitleText, opts.instructions].filter(Boolean).join(" — ")
			: (() => {
				if (opts.instructions?.trim()) return opts.instructions.trim();
				const handoff = extractSessionHandoff(ocx.sessionManager);
				return handoff.blocks.findLast(b => b.role === "USER")?.value ?? handoff.summary ?? "";
			})();

	const blockedPrefixes = await listBlockedBranchPrefixes(ocx.exec, sourceRoot);
	const generatedTitle = await generateTabTitle(
		{
			mode: opts.mode,
			text: titleSeedText,
			repoName,
			issueRef: issueRepo && issueNumber ? `${issueRepo}#${issueNumber}` : undefined,
			issueLabels,
			blockedPrefixes,
		},
		{ host: ocx.modelHost, override: ocx.titleGenerator },
	);

	const { checkoutName, branch } = await pickUniqueNames(ocx.exec, sourceRoot, {
		repoName,
		requestedBranch: opts.branch,
		slugSeed: generatedTitle.slug,
		branchPrefix: generatedTitle.branchPrefix,
		issueNumber,
	});

	const { prompt } = buildHandoffPrompt({
		mode: opts.mode,
		checkoutName,
		branch,
		baseRef: base.baseRef,
		baseSha: base.baseSha,
		agentKind: agent.kind,
		task: opts.task,
		issueRepo,
		issueNumber,
		instructions: opts.instructions,
		sessionManager: ocx.sessionManager,
	});

	const summary = generatedTitle.title;
	const tabLabel = generatedTitle.title;
	const plan: SpawnPlan = {
		sourceRoot,
		repoName,
		caller,
		base,
		checkoutName,
		branch,
		tabLabel,
		agent,
		prompt,
		issueRef: issueRepo && issueNumber ? `${issueRepo}#${issueNumber}` : undefined,
		summary,
	};

	if (opts.dryRun) {
		return { plan, dryRun: true };
	}

	const laneId = generateLaneId();
	const promptFile = opts.shellOnly ? undefined : await writePromptFile(ocx.stateRoot, laneId, prompt);
	const launchCommand = opts.shellOnly ? undefined : buildShellLaunchCommand(agent, promptFile);

	const created = await createOvnfsCheckout(ocx.exec, sourceRoot, {
		checkoutName,
		baseSha: base.baseSha,
		branch,
	});

	let opened: { sessionId: number; tabId: number; paneId: number; promptReady: boolean };
	try {
		opened = await openShellTabAndLaunch(ocx.exec, {
			sessionName: caller.sessionName,
			cwd: created.checkoutPath,
			initialTitle: tabLabel,
			launchCommand,
		});
	} catch (error) {
		// Leave checkout intact only if requested? On tab creation failure before any agent ran,
		// remove the untouched empty checkout so failed spawns don't leak orphan checkouts.
		await ocx.exec("ovnfs", ["rm", created.checkoutName], { cwd: sourceRoot, timeout: 15_000 }).catch(() => {});
		throw error;
	}

	const lane: LaneRecord = {
		id: laneId,
		repoRoot: sourceRoot,
		repoName,
		checkoutName: created.checkoutName,
		checkoutId: created.checkoutId || undefined,
		checkoutPath: created.checkoutPath,
		branch,
		baseRef: base.baseRef,
		baseSha: base.baseSha,
		agentLabel: agent.label,
		agentCommand: agent.command,
		agentKind: agent.kind,
		mode: opts.mode,
		issueRef: plan.issueRef,
		summary,
		ternSessionId: opened.sessionId,
		ternSessionName: caller.sessionName,
		ternTabId: opened.tabId,
		ternPaneId: opened.paneId,
		parentSessionFile: sessionFile ? path.resolve(sessionFile) : undefined,
		parentPaneId: caller.paneId,
		promptFile,
		createdAt: new Date(ocx.nowMs ?? Date.now()).toISOString(),
	};

	const records = await upsertLane(ocx.stateRoot, lane);
	await sweepStalePrompts(ocx.stateRoot, records, ocx.nowMs ?? Date.now()).catch(() => {});

	return { plan, dryRun: false, lane, launchCommand };
}

export function resolveAuditTarget(audits: CheckoutAudit[], query: string): CheckoutAudit {
	const needle = query.trim();
	if (!needle) throw new Error("Expected a checkout name, branch, or Tern pane id.");

	// Exact checkout name
	const exactCheckout = audits.find(a => a.checkoutName === needle);
	if (exactCheckout) return exactCheckout;

	// Exact pane id
	if (/^\d+$/.test(needle)) {
		const id = Number(needle);
		const byPane = audits.find(a => a.ternPaneId === id);
		if (byPane) return byPane;
	}

	// Exact git branch
	const byBranch = audits.filter(a => a.gitBranch === needle);
	if (byBranch.length === 1) return byBranch[0];
	if (byBranch.length > 1) {
		throw new Error(`Ambiguous branch '${needle}' matches: ${byBranch.map(a => a.checkoutName).join(", ")}`);
	}

	// Case-insensitive prefix on checkoutName
	const lower = needle.toLowerCase();
	const prefixMatches = audits.filter(a => a.checkoutName.toLowerCase().startsWith(lower));
	if (prefixMatches.length === 1) return prefixMatches[0];
	if (prefixMatches.length > 1) {
		throw new Error(`Ambiguous target '${needle}' matches: ${prefixMatches.map(a => a.checkoutName).join(", ")}`);
	}

	throw new Error(`No ovnfs checkout or tab matches '${needle}'. Run /tab ls to see active checkouts.`);
}

export function formatSpawnNotice(outcome: SpawnOutcome): string {
	const { plan, dryRun, lane } = outcome;
	const agent = `${plan.agent.label}${plan.agent.inherited ? " (inherited)" : ""}`;
	const parts: string[] = dryRun
		? [
			`Dry-run: ${agent} on ${plan.branch} ← ${plan.base.baseRef} (${plan.base.baseSha.slice(0, 8)})`,
			`checkout ${plan.checkoutName}`,
			"no changes made",
		]
		: [
			`Spawned ${agent} on ${plan.branch} ← ${plan.base.baseRef} (${plan.base.baseSha.slice(0, 8)})`,
			...(lane ? [`pane ${lane.ternPaneId}`] : []),
		];
	if (plan.base.updatedLocalDefault) {
		parts.push(`fast-forwarded local ${plan.base.defaultBranch}`);
	} else if (plan.base.notices.length > 0) {
		parts.push(plan.base.notices[0].replace(/\.$/, ""));
	}
	return parts.join(" · ");
}

export function formatGcNotice(result: GcResult): string {
	if (result.eligible.length === 0) {
		const prot = result.skipped.length > 0 ? ` (${result.skipped.length} protected)` : "";
		return `GC: no merged or empty checkouts to remove${prot}.`;
	}
	const names = result.eligible.map(e => `${e.audit.checkoutName} (${e.audit.gcReason})`).join(", ");
	if (!result.applied) {
		return `GC dry-run: ${result.eligible.length} eligible — ${names}. Run /tab gc --apply to sweep.`;
	}
	const removed = result.eligible.filter(e => !e.error).length;
	const failed = result.eligible.filter(e => e.error).length;
	const tail = failed > 0 ? ` · ${failed} failed` : "";
	return `GC applied: removed ${removed} checkout${removed === 1 ? "" : "s"} (${result.eligible.filter(e => !e.error).map(e => e.audit.checkoutName).join(", ")})${tail}.`;
}

export function formatAuditsNotice(repoName: string, audits: CheckoutAudit[]): string {
	if (audits.length === 0) {
		return `No ovnfs checkouts for ${repoName}. Use /tab task -- <task>, /tab issue <num>, or /tab context.`;
	}
	return [
		`Tabs & ovnfs (${repoName}):`,
		...audits.map(a => {
			const parts = [a.checkoutName, a.agentState, a.gitBranch ?? "no-branch", a.gcReason];
			if (a.ternPaneId !== undefined) parts.push(`pane ${a.ternPaneId}`);
			return `  • ${parts.join(" · ")}`;
		}),
	].join("\n");
}

export function formatSpawnMarkdown(outcome: SpawnOutcome): string {
	const { plan, dryRun, lane, launchCommand } = outcome;
	const heading = dryRun ? "### /tab dry-run (no changes made)" : "### Spawned Tern tab + ovnfs checkout";
	const lines = [
		heading,
		"",
		"| Field | Value |",
		"| --- | --- |",
		`| **Session** | ${plan.caller.sessionName} |`,
		`| **Checkout** | \`${lane?.checkoutName ?? plan.checkoutName}\`${lane ? ` (\`${lane.checkoutPath}\`)` : ""} |`,
		`| **Branch** | \`${plan.branch}\` ← \`${plan.base.baseRef}\` (\`${plan.base.baseSha.slice(0, 10)}\`) |`,
		`| **Agent** | \`${plan.agent.label}\`${plan.agent.inherited ? " *(inherited)*" : ""}${plan.agent.extraArgs.length ? ` \`${plan.agent.extraArgs.join(" ")}\`` : ""} |`,
		...(plan.issueRef ? [`| **Issue** | ${plan.issueRef} |`] : []),
		...(lane ? [`| **Tern pane** | \`${lane.ternPaneId}\` (tab \`${plan.tabLabel}\`) |`] : []),
	];
	if (plan.base.sourceDirty) {
		lines.push("", "> Source repository has uncommitted changes; the new ovnfs checkout starts cleanly from the resolved base commit.");
	}
	for (const notice of plan.base.notices) {
		lines.push(`- ${notice}`);
	}
	if (dryRun) {
		lines.push("", "**Prompt preview:**", "```markdown", plan.prompt.slice(0, 1200) + (plan.prompt.length > 1200 ? "\n...[truncated]" : ""), "```");
	} else if (launchCommand) {
		lines.push("", `Launched in shell: \`${launchCommand}\``);
	}
	return lines.join("\n");
}

export function formatAuditsMarkdown(
	repoName: string,
	audits: CheckoutAudit[],
	opts: { githubNote?: string } = {},
): string {
	if (audits.length === 0) {
		return `No \`ovnfs\` checkouts found for **${repoName}**. Use \`/tab task -- <task>\`, \`/tab issue <num>\`, or \`/tab context\` to spin one up.`;
	}
	const lines = [
		`### Tabs & ovnfs checkouts — ${repoName} (${audits.length})`,
		"",
		"| Checkout | State | Branch | Changes | Merge / GC | Pane |",
		"| --- | --- | --- | --- | --- | --- |",
	];
	for (const a of audits) {
		const changes: string[] = [];
		if (a.dirtyFiles > 0) changes.push(`${a.dirtyFiles} dirty`);
		if (a.aheadCount > 0) changes.push(`+${a.aheadCount} ahead`);
		if (a.behindCount > 0) changes.push(`-${a.behindCount} behind`);
		const changeCol = changes.length ? changes.join(", ") : "clean";
		const statusCol = a.gcEligible ? `**gc-ready** (${a.gcReason})` : a.gcReason;
		const paneCol = a.ternPaneId !== undefined ? `\`${a.ternPaneId}\`` : "—";
		const stateCol = a.agentModel ? `${a.agentState} (${a.agentModel})` : a.agentState;
		lines.push(`| \`${a.checkoutName}\` | ${stateCol} | \`${a.gitBranch ?? "-"}\` | ${changeCol} | ${statusCol} | ${paneCol} |`);
	}
	const gcCount = audits.filter(a => a.gcEligible).length;
	if (gcCount > 0) {
		lines.push("", `${gcCount} checkout${gcCount === 1 ? "" : "s"} eligible for cleanup — run \`/tab gc\` to preview or \`/tab gc --apply\` to sweep.`);
	}
	if (opts.githubNote) {
		lines.push("", `_${opts.githubNote}_`);
	}
	return lines.join("\n");
}

export function formatGcMarkdown(result: GcResult): string {
	const header = result.applied ? "### /tab gc — applied cleanup" : "### /tab gc — dry-run preview";
	const lines = [header, ""];
	if (result.eligible.length === 0) {
		lines.push("No merged or empty `ovnfs` checkouts are eligible for cleanup.");
	} else {
		lines.push(
			"| Checkout | Branch | Reason | Action |",
			"| --- | --- | --- | --- |",
		);
		for (const item of result.eligible) {
			const status = result.applied
				? item.error
					? `failed: ${item.error}`
					: `removed${item.closedTab ? " + closed tab" : ""}`
				: item.action === "remove_checkout_and_close_tab"
					? "would remove + close tab"
					: "would remove";
			lines.push(`| \`${item.audit.checkoutName}\` | \`${item.audit.gitBranch ?? "-"}\` | ${item.audit.gcReason} | ${status} |`);
		}
		if (!result.applied) {
			lines.push("", "Run `/tab gc --apply` to remove these checkouts.");
		}
	}
	if (result.skipped.length > 0) {
		lines.push(
			"",
			`**Protected (${result.skipped.length}):** `
			+ result.skipped.map(s => `\`${s.checkoutName}\` (${s.gcReason})`).join(", "),
		);
	}
	if (result.githubNote) {
		lines.push("", `_${result.githubNote}_`);
	}
	return lines.join("\n");
}

export async function loadRepoLedger(stateRoot: string, repoRoot: string): Promise<LaneRecord[]> {
	const all = await readLedger(stateRoot);
	return all.filter(r => r.repoRoot === repoRoot);
}
