import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { listSuggestedAgents } from "./agent";
import {
	applyOvnfsCheckout,
	auditRepoCheckouts,
	diffOvnfsCheckout,
	removeCheckoutAndTab,
	resolveCanonicalRepo,
	runGc,
} from "./git-ovnfs";
import { resolveStateRoot } from "./ledger";
import {
	formatAuditsMarkdown,
	formatAuditsNotice,
	formatGcMarkdown,
	formatGcNotice,
	formatSpawnMarkdown,
	formatSpawnNotice,
	loadRepoLedger,
	planAndSpawnTab,
	resolveAuditTarget,
} from "./orchestrator";
import { parseTabCommand, TAB_HELP_TEXT } from "./parser";
import type { SessionManagerLike } from "./prompt";
import {
	focusTernPane,
	readPaneSessionPreview,
	readTernPaneOutput,
	readTernSnapshot,
	resolveCallerIdentity,
	waitForTernAgent,
} from "./tern";
import type { ModelHostLike, TitleGeneratorFn } from "./title";
import type { CheckoutAudit, ExecFn, ExecOptions, ExecResult, TernSnapshot } from "./types";

interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

const SPAWN_MESSAGE_TYPE = "tab-spawn";

const SUBCOMMANDS: readonly { name: string; takesArg: boolean; description: string }[] = [
	{ name: "task", takesArg: true, description: "Spawn a Tern tab + ovnfs checkout for a task" },
	{ name: "issue", takesArg: true, description: "Spawn a Tern tab + ovnfs checkout for a GitHub issue" },
	{ name: "context", takesArg: false, description: "Hand off current OMP context to a new tab + checkout" },
	{ name: "ls", takesArg: false, description: "Open dashboard / list tabs & all ovnfs checkouts" },
	{ name: "gc", takesArg: false, description: "Audit or clean up merged/empty ovnfs checkouts" },
	{ name: "focus", takesArg: true, description: "Focus a checkout's Tern tab" },
	{ name: "read", takesArg: true, description: "Inspect a child agent's transcript or ovnfs diff" },
	{ name: "wait", takesArg: true, description: "Wait until a child agent is idle or waiting for input" },
	{ name: "land", takesArg: true, description: "Apply an ovnfs checkout's changes back into the source repo" },
	{ name: "close", takesArg: true, description: "Remove a checkout and close its tab (guarded)" },
	{ name: "help", takesArg: false, description: "Show /tab usage" },
];

export interface TabExtensionTestOverrides {
	exec?: ExecFn;
	env?: Record<string, string | undefined>;
	argv?: string[];
	wrapperDir?: string;
	homeDir?: string;
	stateRoot?: string;
	fetchStaleMs?: number;
	nowMs?: number;
	titleGenerator?: TitleGeneratorFn;
}

function makeExec(pi: ExtensionAPI, envOverride?: Record<string, string | undefined>): ExecFn {
	return async (command: string, args: string[], options?: ExecOptions): Promise<ExecResult> => {
		const res = await pi.exec(command, args, {
			cwd: options?.cwd,
			timeout: options?.timeout,
			signal: options?.signal,
			...(envOverride ? { env: { ...process.env, ...envOverride, ...options?.env } } : options?.env ? { env: { ...process.env, ...options.env } } : {}),
		} as Parameters<ExtensionAPI["exec"]>[2]);
		return {
			stdout: res.stdout ?? "",
			stderr: res.stderr ?? "",
			code: res.code ?? 1,
			killed: res.killed,
		};
	};
}

function getSessionManager(ctx: ExtensionContext): SessionManagerLike | undefined {
	return (ctx as unknown as { sessionManager?: SessionManagerLike }).sessionManager;
}

function getModelHost(ctx: ExtensionContext): ModelHostLike {
	const raw = ctx as unknown as ModelHostLike & { sessionManager?: SessionManagerLike };
	return {
		model: raw.model,
		models: raw.models,
		modelRegistry: raw.modelRegistry,
		sessionId: raw.sessionManager?.getSessionId?.(),
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default function tabExtension(pi: ExtensionAPI, overrides: TabExtensionTestOverrides = {}): void {
	const env = overrides.env ?? process.env;
	const homeDir = overrides.homeDir ?? env.HOME ?? os.homedir();
	const wrapperDir = overrides.wrapperDir ?? path.join(homeDir, ".local", "bin");
	const stateRoot = overrides.stateRoot ?? resolveStateRoot(env);
	const exec: ExecFn = overrides.exec ?? makeExec(pi, overrides.env);

	let cachedAudits: CheckoutAudit[] = [];

	async function auditCurrentRepo(
		ctx: ExtensionContext,
		opts: { checkGithub?: boolean } = {},
	): Promise<{
		sourceRoot: string;
		repoName: string;
		tern?: TernSnapshot;
		audits: CheckoutAudit[];
		checkedGithub: boolean;
		githubNote?: string;
		callerCheckoutName?: string;
		callerPaneId?: number;
	}> {
		const { sourceRoot, repoName, invokedFromCheckout } = await resolveCanonicalRepo(exec, ctx.cwd);
		const ledger = await loadRepoLedger(stateRoot, sourceRoot);
		const tern = await readTernSnapshot(exec, sourceRoot).catch(() => undefined);
		let callerPaneId: number | undefined;
		if (tern) {
			try {
				callerPaneId = resolveCallerIdentity(tern, {
					sessionFile: getSessionManager(ctx)?.getSessionFile?.(),
					envTernPane: env.TERN_PANE,
				}).paneId;
			} catch {
				// Not inside Tern or pane unresolved; still audit ovnfs checkouts cleanly.
			}
		}
		const { audits, checkedGithub, githubNote } = await auditRepoCheckouts(exec, sourceRoot, tern, ledger, {
			checkGithub: opts.checkGithub ?? false,
			excludeCheckoutName: invokedFromCheckout?.name,
			excludePaneId: callerPaneId,
		});
		cachedAudits = audits;
		return {
			sourceRoot,
			repoName,
			tern,
			audits,
			checkedGithub,
			githubNote,
			callerCheckoutName: invokedFromCheckout?.name,
			callerPaneId,
		};
	}

	async function refreshWidget(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) return;
		try {
			const { repoName, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
			if ("mode" in ctx && ctx.mode === "rpc") {
				if (audits.length === 0) {
					ctx.ui.setWidget("tab", undefined);
				} else {
					const working = audits.filter(a => a.agentState === "working").length;
					const waiting = audits.filter(a => a.agentState === "waiting_input").length;
					const gc = audits.filter(a => a.gcEligible).length;
					const summary = [
						waiting ? `${waiting} waiting` : "",
						working ? `${working} working` : "",
						gc ? `${gc} merged/gc` : "",
					].filter(Boolean).join(" · ") || `${audits.length} checkout(s)`;
					ctx.ui.setWidget("tab", [`Tabs (${repoName}) · ${summary}`], { placement: "aboveEditor" });
				}
				return;
			}
			const { updateTabWidget } = await import("./render");
			updateTabWidget(ctx, repoName, audits, {
				onOpen: view => {
					void openDashboard(ctx, true, { initialView: view }).catch(err => ctx.ui.notify(errorMessage(err), "error"));
				},
				onRefresh: () => {
					void refreshWidget(ctx);
				},
			});
		} catch {
			// Non-git directory or ovnfs unavailable: never spam errors on lifecycle ticks.
		}
	}

	async function openDashboard(
		ctx: ExtensionContext,
		checkGithub: boolean,
		opts: {
			initialView?: "checkouts" | "gc" | "help";
			initialSelect?: string;
			initialDetail?: { mode: "read" | "diff"; checkoutName: string; body: string };
		} = {},
	): Promise<void> {
		const initial = await auditCurrentRepo(ctx, { checkGithub });
		const summaryText = opts.initialView === "help"
			? TAB_HELP_TEXT
			: formatAuditsNotice(initial.repoName, initial.audits);
		if (!ctx.hasUI || ("mode" in ctx && ctx.mode === "rpc")) {
			await refreshWidget(ctx);
			ctx.ui.notify(summaryText, "info");
			return;
		}
		const { showTabDashboard, updateTabWidget } = await import("./render");
		const refresh = async (): Promise<CheckoutAudit[]> => {
			const fresh = await auditCurrentRepo(ctx, { checkGithub });
			updateTabWidget(ctx, fresh.repoName, fresh.audits, {
				onOpen: view => {
					void openDashboard(ctx, checkGithub, { initialView: view }).catch(err => ctx.ui.notify(errorMessage(err), "error"));
				},
				onRefresh: () => {
					void refreshWidget(ctx);
				},
			});
			return fresh.audits;
		};
		const sessionName = initial.tern?.sessions.find(s =>
			initial.callerPaneId !== undefined && s.tabs.some(t => t.blocks.some(b => b.id === initial.callerPaneId)),
		)?.name ?? initial.tern?.sessions.find(s => s.shown)?.name;

		const mounted = await showTabDashboard(
			ctx,
			initial.repoName,
			initial.audits,
			{
				refresh,
				preview: async audit => {
					if (audit.ternPaneId !== undefined) {
						return readPaneSessionPreview(exec, audit.ternPaneId, {
							last: 6,
							cwd: initial.sourceRoot,
							fallbackLastMessage: audit.lastMessage,
						});
					}
					const diffText = await diffOvnfsCheckout(exec, initial.sourceRoot, audit.checkoutName, true).catch(() => "");
					return diffText.trim()
						? { kind: "diff", text: diffText }
						: { kind: "empty", reason: "Orphan checkout with no source changes." };
				},
				focus: async audit => {
					if (audit.ternPaneId === undefined) throw new Error(`'${audit.checkoutName}' has no live Tern tab.`);
					await focusTernPane(exec, audit.ternPaneId, initial.sourceRoot);
				},
				inspect: async audit => {
					if (audit.ternPaneId === undefined) return "Orphan checkout (no live Tern pane).";
					const out = await readTernPaneOutput(exec, audit.ternPaneId, { last: 10, cwd: initial.sourceRoot });
					return out.text;
				},
				diff: async audit => diffOvnfsCheckout(exec, initial.sourceRoot, audit.checkoutName, true),
				land: async audit => applyOvnfsCheckout(exec, initial.sourceRoot, audit.checkoutName),
				close: async (audit, force) => {
					const res = await removeCheckoutAndTab(exec, stateRoot, audit, { force, closeTab: true });
					return `Removed '${audit.checkoutName}'${res.closedTab ? " and closed its tab" : ""}.`;
				},
				gc: async apply => {
					const ledger = await loadRepoLedger(stateRoot, initial.sourceRoot);
					const tern = await readTernSnapshot(exec, initial.sourceRoot).catch(() => undefined);
					const res = await runGc(exec, stateRoot, initial.sourceRoot, tern, ledger, {
						apply,
						checkGithub,
						excludeCheckoutName: initial.callerCheckoutName,
						excludePaneId: initial.callerPaneId,
					});
					return formatGcMarkdown(res);
				},
			},
			{
				initialView: opts.initialView,
				initialSelect: opts.initialSelect,
				initialDetail: opts.initialDetail,
				sessionName,
				githubNote: initial.githubNote,
			},
		);
		if (!mounted) {
			ctx.ui.notify(summaryText, "info");
		}
		await refreshWidget(ctx);
	}

	pi.registerMessageRenderer?.(SPAWN_MESSAGE_TYPE, (message: { details?: { outcome?: unknown } }, opts?: { expanded?: boolean }) => {
		const outcome = message?.details?.outcome;
		if (!outcome || typeof outcome !== "object") return undefined;
		// Synchronous renderer: load cached render module once interactive UI is active.
		return spawnCardRenderer?.(outcome as Parameters<typeof formatSpawnMarkdown>[0], opts?.expanded === true);
	});
	let spawnCardRenderer: ((outcome: Parameters<typeof formatSpawnMarkdown>[0], expanded?: boolean) => unknown) | undefined;
	const ensureRenderLoaded = async (): Promise<void> => {
		if (!spawnCardRenderer) {
			try {
				const mod = await import("./render");
				spawnCardRenderer = mod.renderSpawnCard;
			} catch {
				// Non-TUI host; fall back to plain notice.
			}
		}
	};

	pi.registerCommand("tab", {
		description: "Spawn and coordinate parallel Tern tabs with isolated ovnfs checkouts",
		getArgumentCompletions(prefix: string): CompletionItem[] | null {
			const match = /^(\S*)(\s+([\s\S]*))?$/.exec(prefix);
			if (!match) return null;
			const [, sub, space, rest = ""] = match;
			if (!space) {
				const needle = sub.toLowerCase();
				const items = SUBCOMMANDS
					.filter(s => s.name.startsWith(needle))
					.map(s => ({ value: s.takesArg ? `${s.name} ` : s.name, label: s.name, description: s.description }));
				return items.length ? items : null;
			}
			const action = sub.toLowerCase();
			if (action === "task" || action === "issue" || action === "context") {
				const agentFlag = /(?:^|\s)--agent(?:=|\s+)(\S*)$/.exec(rest);
				if (agentFlag) {
					const needle = agentFlag[1].toLowerCase();
					const head = prefix.slice(0, prefix.length - agentFlag[1].length);
					const agents = listSuggestedAgents(wrapperDir, homeDir)
						.filter(a => a.toLowerCase().startsWith(needle))
						.map(a => ({ value: `${head}${a} `, label: a, description: "Agent CLI" }));
					return agents.length ? agents : null;
				}
				return null;
			}
			if (action === "focus" || action === "read" || action === "wait" || action === "land" || action === "close") {
				if (/\s/.test(rest)) return null;
				const needle = rest.toLowerCase();
				const items = cachedAudits
					.filter(a => !needle || a.checkoutName.toLowerCase().startsWith(needle) || (a.gitBranch?.toLowerCase().startsWith(needle) ?? false))
					.map(a => ({
						value: `${action} ${a.checkoutName}`,
						label: a.checkoutName,
						description: `${a.agentState} · ${a.gitBranch ?? "no branch"} · ${a.gcReason}`,
					}));
				return items.length ? items : null;
			}
			if (action === "gc") {
				const needle = rest.toLowerCase();
				const flags = [
					{ value: "gc --apply", label: "--apply", description: "Remove confirmed merged/empty checkouts" },
					{ value: "gc --no-github", label: "--no-github", description: "Check local Git history only" },
				].filter(f => f.label.startsWith(needle));
				return flags.length ? flags : null;
			}
			return null;
		},
		async handler(rawArgs: string, ctx: ExtensionContext) {
			try {
				const parsed = parseTabCommand(rawArgs);
				switch (parsed.kind) {
					case "help":
						if (ctx.hasUI && !("mode" in ctx && ctx.mode === "rpc")) {
							await openDashboard(ctx, false, { initialView: "help" });
						} else {
							ctx.ui.notify(TAB_HELP_TEXT, "info");
						}
						return;
					case "ls":
						await openDashboard(ctx, parsed.checkGithub, { initialView: "checkouts" });
						return;
					case "spawn": {
						const outcome = await planAndSpawnTab(
							{
								exec,
								cwd: ctx.cwd,
								stateRoot,
								sessionManager: getSessionManager(ctx),
								modelHost: getModelHost(ctx),
								titleGenerator: overrides.titleGenerator,
								env,
								argv: overrides.argv,
								wrapperDir,
								homeDir,
								fetchStaleMs: overrides.fetchStaleMs,
								nowMs: overrides.nowMs,
							},
							parsed.options,
						);
						const noticeText = formatSpawnNotice(outcome);
						if (ctx.hasUI && !("mode" in ctx && ctx.mode === "rpc") && typeof pi.sendMessage === "function") {
							await ensureRenderLoaded();
							try {
								pi.sendMessage(
									{
										customType: SPAWN_MESSAGE_TYPE,
										content: noticeText,
										display: true,
										details: { outcome },
									},
									{ triggerTurn: false },
								);
							} catch {
								ctx.ui.notify(noticeText, "info");
							}
						} else {
							ctx.ui.notify(noticeText, "info");
						}
						await refreshWidget(ctx);
						return;
					}
					case "gc": {
						if (!parsed.apply && ctx.hasUI && !("mode" in ctx && ctx.mode === "rpc")) {
							await openDashboard(ctx, parsed.checkGithub, { initialView: "gc" });
							return;
						}
						const { sourceRoot, tern, callerCheckoutName, callerPaneId } = await auditCurrentRepo(ctx, { checkGithub: false });
						const ledger = await loadRepoLedger(stateRoot, sourceRoot);
						const result = await runGc(exec, stateRoot, sourceRoot, tern, ledger, {
							apply: parsed.apply,
							checkGithub: parsed.checkGithub,
							excludeCheckoutName: callerCheckoutName,
							excludePaneId: callerPaneId,
						});
						ctx.ui.notify(formatGcNotice(result), "info");
						await refreshWidget(ctx);
						return;
					}
					case "focus": {
						const { sourceRoot, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
						const target = resolveAuditTarget(audits, parsed.target);
						if (target.ternPaneId === undefined) {
							throw new Error(`'${target.checkoutName}' has no live Tern tab (orphan checkout at ${target.checkoutPath}).`);
						}
						await focusTernPane(exec, target.ternPaneId, sourceRoot);
						ctx.ui.notify(`Focused '${target.checkoutName}' (pane ${target.ternPaneId}).`, "info");
						return;
					}
					case "read": {
						const { sourceRoot, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
						const target = resolveAuditTarget(audits, parsed.target);
						if (parsed.diff) {
							const diff = await diffOvnfsCheckout(exec, sourceRoot, target.checkoutName, true);
							if (ctx.hasUI && !("mode" in ctx && ctx.mode === "rpc")) {
								await openDashboard(ctx, false, {
									initialSelect: target.checkoutName,
									initialDetail: { mode: "diff", checkoutName: target.checkoutName, body: diff },
								});
							} else {
								ctx.ui.notify(diff || `No ovnfs changes in '${target.checkoutName}'.`, "info");
							}
							return;
						}
						if (target.ternPaneId === undefined) {
							throw new Error(`'${target.checkoutName}' has no live Tern pane. Use --diff to inspect its checkout changes.`);
						}
						const out = await readTernPaneOutput(exec, target.ternPaneId, { last: parsed.last, cwd: sourceRoot });
						if (ctx.hasUI && !("mode" in ctx && ctx.mode === "rpc")) {
							await openDashboard(ctx, false, {
								initialSelect: target.checkoutName,
								initialDetail: { mode: "read", checkoutName: target.checkoutName, body: out.text },
							});
						} else {
							ctx.ui.notify(`${target.checkoutName} (${out.source}):\n${out.text || "(empty)"}`, "info");
						}
						return;
					}
					case "wait": {
						const { sourceRoot, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
						const target = resolveAuditTarget(audits, parsed.target);
						if (target.ternPaneId === undefined) {
							throw new Error(`'${target.checkoutName}' has no live Tern pane.`);
						}
						const waited = await waitForTernAgent(exec, target.ternPaneId, {
							until: parsed.until,
							timeoutSeconds: parsed.timeoutSeconds,
							cwd: sourceRoot,
						});
						ctx.ui.notify(`${target.checkoutName} → ${waited.state}${waited.message ? `: ${waited.message}` : ""}`, "info");
						await refreshWidget(ctx);
						return;
					}
					case "land": {
						const { sourceRoot, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
						const target = resolveAuditTarget(audits, parsed.target);
						const out = await applyOvnfsCheckout(exec, sourceRoot, target.checkoutName, {
							dryRun: parsed.dryRun,
							branch: parsed.branch,
						});
						ctx.ui.notify(
							`${parsed.dryRun ? "Dry-run" : "Applied"} ovnfs checkout '${target.checkoutName}'.${out ? `\n\n${out}` : ""}`,
							"info",
						);
						await refreshWidget(ctx);
						return;
					}
					case "close": {
						const { audits } = await auditCurrentRepo(ctx, { checkGithub: true });
						const target = resolveAuditTarget(audits, parsed.target);
						const res = await removeCheckoutAndTab(exec, stateRoot, target, {
							force: parsed.force,
							closeTab: true,
						});
						ctx.ui.notify(
							`Removed checkout '${target.checkoutName}'${res.closedTab ? " and closed its Tern tab" : ""}.`,
							"info",
						);
						await refreshWidget(ctx);
						return;
					}
				}
			} catch (error) {
				ctx.ui.notify(`/tab failed: ${errorMessage(error)}`, "error");
			}
		},
	});

	const z = pi.zod;

	pi.registerTool({
		name: "tab_spawn",
		label: "Spawn Tern Tab",
		description: "Open a new Tern tab in the current session with an isolated ovnfs checkout off latest main (with automatic staleness detection) and launch an agent CLI (inherits current omp-* wrapper/overlays by default, or use agent='agy'|'omp-sol'|'claude'|'codex' etc.). Use when the user asks to spin off parallel work into a separate visible Tern tab.",
		parameters: z.object({
			mode: z.enum(["task", "issue", "context"]).describe("Handoff mode: explicit task, GitHub issue reference, or current session context."),
			task: z.string().optional().describe("Exact task text (required when mode='task')."),
			issue: z.string().optional().describe("GitHub issue number, #num, owner/repo#num, or URL (required when mode='issue')."),
			instructions: z.string().optional().describe("Optional additional user direction for issue or context mode."),
			agent: z.string().optional().describe("CLI command to launch (e.g. omp-astra, omp-sol, omp-claude, agy, claude, codex). Omit to inherit invoking omp wrapper/overlays."),
			branch: z.string().optional().describe("Explicit git branch name inside the checkout."),
			base: z.string().optional().describe("Explicit git base ref (defaults to latest default branch)."),
			model: z.string().optional().describe("Optional model selector (or selector:effort for omp*)."),
			thinking: z.string().optional().describe("Optional thinking level for omp/omp-*."),
			fetch: z.boolean().optional().describe("Force git fetch origin <default> before branching."),
			noFetch: z.boolean().optional().describe("Skip automatic git fetch check (offline only)."),
			shellOnly: z.boolean().optional().describe("Open checkout shell tab without starting an agent CLI."),
			dryRun: z.boolean().optional().describe("Preview checkout/branch/CLI/prompt without mutating."),
		}).strict(),
		async execute(_id, rawParams: unknown, _signal, _onUpdate, ctx: ExtensionContext) {
			const params = rawParams as Parameters<typeof planAndSpawnTab>[1];
			const outcome = await planAndSpawnTab(
				{
					exec,
					cwd: ctx.cwd,
					stateRoot,
					sessionManager: getSessionManager(ctx),
					modelHost: getModelHost(ctx),
					titleGenerator: overrides.titleGenerator,
					env,
					argv: overrides.argv,
					wrapperDir,
					homeDir,
					fetchStaleMs: overrides.fetchStaleMs,
					nowMs: overrides.nowMs,
				},
				params,
			);
			await refreshWidget(ctx);
			return {
				content: [{ type: "text" as const, text: formatSpawnMarkdown(outcome) }],
				details: {
					dryRun: outcome.dryRun,
					checkoutName: outcome.lane?.checkoutName ?? outcome.plan.checkoutName,
					checkoutPath: outcome.lane?.checkoutPath,
					branch: outcome.plan.branch,
					ternPaneId: outcome.lane?.ternPaneId,
					agent: outcome.plan.agent.label,
				},
			};
		},
	});

	pi.registerTool({
		name: "tab_list",
		label: "List Tern Tabs & ovnfs Checkouts",
		description: "Discover and audit ALL ovnfs checkouts and live Tern agent tabs for this repository, including dirty/commit counts, agent states (working/waiting_input/idle/orphan), and upstream Git/GitHub PR merge detection for cleanup readiness.",
		parameters: z.object({
			checkGithub: z.boolean().optional().describe("Also check GitHub merged PRs (detects squash-merges). Defaults to true."),
		}).strict(),
		async execute(_id, rawParams: unknown, _signal, _onUpdate, ctx: ExtensionContext) {
			const { checkGithub = true } = (rawParams ?? {}) as { checkGithub?: boolean };
			const { repoName, audits, githubNote } = await auditCurrentRepo(ctx, { checkGithub });
			await refreshWidget(ctx);
			return {
				content: [{ type: "text" as const, text: formatAuditsMarkdown(repoName, audits, { githubNote }) }],
				details: {
					repoName,
					count: audits.length,
					gcEligible: audits.filter(a => a.gcEligible).map(a => a.checkoutName),
				},
			};
		},
	});

	pi.registerTool({
		name: "tab_read",
		label: "Read Tern Tab Output / Diff",
		description: "Read a child tab agent's recent transcript or terminal output, or inspect its ovnfs diff.",
		parameters: z.object({
			target: z.string().describe("Checkout name, branch name, or Tern pane id."),
			diff: z.boolean().optional().describe("When true, return `ovnfs diff <checkout> -p` instead of terminal/agent transcript."),
			last: z.number().int().min(1).max(200).optional().describe("Number of recent messages to read (default 10)."),
		}).strict(),
		async execute(_id, rawParams: unknown, _signal, _onUpdate, ctx: ExtensionContext) {
			const { target: query, diff = false, last = 10 } = rawParams as { target: string; diff?: boolean; last?: number };
			const { sourceRoot, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
			const target = resolveAuditTarget(audits, query);
			if (diff) {
				const patch = await diffOvnfsCheckout(exec, sourceRoot, target.checkoutName, true);
				return {
					content: [{ type: "text" as const, text: patch || `No ovnfs changes in '${target.checkoutName}'.` }],
					details: { checkoutName: target.checkoutName, mode: "diff" },
				};
			}
			if (target.ternPaneId === undefined) {
				throw new Error(`'${target.checkoutName}' has no live Tern pane. Pass diff=true to inspect its checkout changes.`);
			}
			const out = await readTernPaneOutput(exec, target.ternPaneId, { last, cwd: sourceRoot });
			return {
				content: [{ type: "text" as const, text: out.text || "(empty)" }],
				details: { checkoutName: target.checkoutName, paneId: target.ternPaneId, source: out.source },
			};
		},
	});

	pi.registerTool({
		name: "tab_wait",
		label: "Wait for Tern Tab Agent",
		description: "Wait for a child Tern tab agent until it reaches idle or waiting_input, returning its state and last message.",
		parameters: z.object({
			target: z.string().describe("Checkout name, branch name, or Tern pane id."),
			until: z.string().optional().describe("Comma-separated states to stop on (default 'idle,waiting_input')."),
			timeoutSeconds: z.number().int().min(1).max(600).optional().describe("Timeout in seconds (default 60)."),
		}).strict(),
		async execute(_id, rawParams: unknown, _signal, _onUpdate, ctx: ExtensionContext) {
			const { target: query, until = "idle,waiting_input", timeoutSeconds = 60 } = rawParams as {
				target: string;
				until?: string;
				timeoutSeconds?: number;
			};
			const { sourceRoot, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
			const target = resolveAuditTarget(audits, query);
			if (target.ternPaneId === undefined) {
				throw new Error(`'${target.checkoutName}' has no live Tern pane.`);
			}
			const res = await waitForTernAgent(exec, target.ternPaneId, { until, timeoutSeconds, cwd: sourceRoot });
			await refreshWidget(ctx);
			return {
				content: [{ type: "text" as const, text: `State: ${res.state}\n\n${res.message || "(no message)"}` }],
				details: { checkoutName: target.checkoutName, paneId: target.ternPaneId, state: res.state },
			};
		},
	});

	pi.registerTool({
		name: "tab_cleanup",
		label: "Clean Up / Land ovnfs Checkouts",
		description: "Audit or clean up merged/empty ovnfs checkouts (action='gc', dry-run by default), land a checkout's changes back into the source repo (action='land'), or remove a specific checkout and close its tab (action='close', guarded against dirty/unmerged work unless force=true).",
		parameters: z.object({
			action: z.enum(["gc", "land", "close"]).describe("Cleanup action."),
			target: z.string().optional().describe("Checkout name, branch, or pane id (required for land/close)."),
			apply: z.boolean().optional().describe("For gc: set true to actually remove confirmed merged/empty checkouts (default false = dry-run)."),
			checkGithub: z.boolean().optional().describe("For gc/close: check GitHub merged PRs (default true)."),
			dryRun: z.boolean().optional().describe("For land: preview ovnfs apply without writing."),
			branch: z.string().optional().describe("For land: optional target branch name for `ovnfs apply --branch`."),
			force: z.boolean().optional().describe("For close: override dirty/unmerged protection (only with explicit user request)."),
		}).strict(),
		async execute(_id, rawParams: unknown, _signal, _onUpdate, ctx: ExtensionContext) {
			const params = rawParams as {
				action: "gc" | "land" | "close";
				target?: string;
				apply?: boolean;
				checkGithub?: boolean;
				dryRun?: boolean;
				branch?: string;
				force?: boolean;
			};
			if (params.action === "gc") {
				const { sourceRoot, tern, callerCheckoutName, callerPaneId } = await auditCurrentRepo(ctx, { checkGithub: false });
				const ledger = await loadRepoLedger(stateRoot, sourceRoot);
				const result = await runGc(exec, stateRoot, sourceRoot, tern, ledger, {
					apply: params.apply ?? false,
					checkGithub: params.checkGithub ?? true,
					excludeCheckoutName: callerCheckoutName,
					excludePaneId: callerPaneId,
				});
				await refreshWidget(ctx);
				return {
					content: [{ type: "text" as const, text: formatGcMarkdown(result) }],
					details: {
						applied: result.applied,
						eligible: result.eligible.map(e => e.audit.checkoutName),
						skipped: result.skipped.map(s => s.checkoutName),
					},
				};
			}
			if (!params.target) {
				throw new Error(`tab_cleanup action='${params.action}' requires target.`);
			}
			if (params.action === "land") {
				const { sourceRoot, audits } = await auditCurrentRepo(ctx, { checkGithub: false });
				const target = resolveAuditTarget(audits, params.target);
				const out = await applyOvnfsCheckout(exec, sourceRoot, target.checkoutName, {
					dryRun: params.dryRun ?? false,
					branch: params.branch,
				});
				await refreshWidget(ctx);
				return {
					content: [{ type: "text" as const, text: out || `${params.dryRun ? "Dry-run" : "Applied"} '${target.checkoutName}'.` }],
					details: { checkoutName: target.checkoutName, dryRun: params.dryRun ?? false },
				};
			}
			const { audits } = await auditCurrentRepo(ctx, { checkGithub: params.checkGithub ?? true });
			const target = resolveAuditTarget(audits, params.target);
			const res = await removeCheckoutAndTab(exec, stateRoot, target, {
				force: params.force ?? false,
				closeTab: true,
			});
			await refreshWidget(ctx);
			return {
				content: [{ type: "text" as const, text: `Removed '${target.checkoutName}'${res.closedTab ? " and closed its Tern tab" : ""}.` }],
				details: { checkoutName: target.checkoutName, ...res },
			};
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if ((ctx as unknown as { agent?: { kind?: string } }).agent?.kind === "main") {
			void refreshWidget(ctx);
		}
	});
	pi.on("session_switch", (_event, ctx) => {
		if ((ctx as unknown as { agent?: { kind?: string } }).agent?.kind === "main") {
			void refreshWidget(ctx);
		}
	});
	pi.on("agent_end", (_event, ctx) => {
		if ((ctx as unknown as { agent?: { kind?: string } }).agent?.kind === "main") {
			void refreshWidget(ctx);
		}
	});
	pi.on("session_shutdown", (_event, ctx) => {
		cachedAudits = [];
		if (ctx.hasUI) ctx.ui.setWidget("tab", undefined);
	});
}
