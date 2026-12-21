import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { compare, exportMarkdown } from "./evidence";
import { history, lookup, repository, saveRun, type Repo } from "./history";
import { measure, recipe, snapshot, type Recipe, type Snapshot } from "./local";
import { readInput, table } from "./table";
import type { Dashboard, Measurement, Run } from "./types";

const help = "/bench visualize <CSV, TSV, Markdown or JSON file> · record <measurement.json> · run · history · show [ID|last] · compare <base ID/ref> [candidate IDs…] · export · setup · close";
const emptyNotice = `No runs recorded yet in this repository.\n${help}`;

interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

const SUBCOMMANDS: readonly { name: string; takesArg: boolean; description: string }[] = [
	{ name: "visualize", takesArg: true, description: "Open a CSV, TSV, Markdown, or JSON table" },
	{ name: "record", takesArg: true, description: "Record numeric measurements from a JSON file" },
	{ name: "run", takesArg: false, description: "Run the local sandboxed measure harness once" },
	{ name: "history", takesArg: false, description: "Browse recorded runs for this repository" },
	{ name: "show", takesArg: true, description: "Show one recorded run (last, ID, or Git ref)" },
	{ name: "compare", takesArg: true, description: "Compare baseline and candidate runs" },
	{ name: "export", takesArg: false, description: "Paste the current view as Markdown into the composer" },
	{ name: "setup", takesArg: false, description: "Create or show the local benchmark recipe directory" },
	{ name: "close", takesArg: false, description: "Unpin the Bench dashboard card" },
	{ name: "help", takesArg: false, description: "Show /bench usage" },
];

const VISUALIZE_EXT = /\.(?:csv|tsv|md|markdown|json)$/i;
const RECORD_EXT = /\.json$/i;

function completeFiles(cwd: string, head: string, token: string, ext: RegExp): CompletionItem[] | null {
	const raw = token.replace(/^["']/, "");
	const slash = raw.lastIndexOf("/");
	const relDir = slash >= 0 ? raw.slice(0, slash + 1) : "";
	const basePrefix = (slash >= 0 ? raw.slice(slash + 1) : raw).toLowerCase();
	const showHidden = basePrefix.startsWith(".");
	const targetDir = relDir ? resolve(cwd, relDir) : cwd;
	let entries;
	try {
		entries = readdirSync(targetDir, { withFileTypes: true });
	} catch {
		return null;
	}
	const dirs: CompletionItem[] = [];
	const files: CompletionItem[] = [];
	for (const entry of entries) {
		const name = entry.name;
		if ((!showHidden && name.startsWith(".")) || name === ".git" || name === "node_modules") continue;
		if (basePrefix && !name.toLowerCase().startsWith(basePrefix)) continue;
		const rel = `${relDir}${name}`;
		if (entry.isDirectory()) {
			const dirRel = `${rel}/`;
			const quoted = /\s/.test(dirRel) ? `"${dirRel.replaceAll('"', '\\"')}"` : dirRel;
			dirs.push({ value: `${head}${quoted}`, label: dirRel, description: "Directory" });
		} else if (entry.isFile() && ext.test(name)) {
			const quoted = /\s/.test(rel) ? `"${rel.replaceAll('"', '\\"')}"` : rel;
			files.push({ value: `${head}${quoted}`, label: rel });
		}
		if (dirs.length + files.length >= 40) break;
	}
	const items = [...dirs.sort((a, b) => a.label.localeCompare(b.label)), ...files.sort((a, b) => a.label.localeCompare(b.label))].slice(0, 30);
	return items.length ? items : null;
}

function completeRunSelectors(head: string, token: string, used: Set<string>, runs: Run[], includeLast: boolean, trailSpace: boolean): CompletionItem[] | null {
	const needle = token.toLowerCase();
	const suffix = trailSpace ? " " : "";
	const items: CompletionItem[] = [];
	if (includeLast && !used.has("last") && "last".startsWith(needle)) {
		items.push({ value: `${head}last${suffix}`, label: "last", description: "Most recent run" });
	}
	for (const run of runs) {
		if (used.has(run.id)) continue;
		if (needle && !run.id.toLowerCase().startsWith(needle) && !run.revision.toLowerCase().startsWith(needle)) continue;
		const rev = run.revision === "unversioned" ? "unversioned" : run.revision.slice(0, 7);
		items.push({
			value: `${head}${run.id}${suffix}`,
			label: run.id,
			description: `${run.suite} · ${rev} · ${run.at.slice(0, 10)}`,
		});
		if (items.length >= 25) break;
	}
	return items.length ? items : null;
}

function dashboard(runs: Run[], selected: Run[]): Dashboard {
	const comparisons = selected.slice(1).map(candidate => compare(selected[0], candidate));
	return { title: selected[0]?.suite ?? "Run history", history: runs, selected, comparisons };
}

function widgetSummary(model: Dashboard): string {
	const regressions = model.comparisons.reduce((n, c) => n + c.differences.filter(d => d.outcome === "regressed").length, 0);
	const verdict = model.comparisons.length === 1 ? model.comparisons[0].outcome : undefined;
	return model.table ? `${model.table.rows.length} rows`
		: verdict ?? (regressions ? `${regressions} ${regressions === 1 ? "regression" : "regressions"}`
			: `${model.history.length} ${model.history.length === 1 ? "run" : "runs"}`);
}

function explain(e: unknown) {
	// Never echo an input line, runner stderr or third-party parser diagnostics into a session.
	if (e instanceof SyntaxError) return "Invalid JSON. Check the input format.";
	if (e instanceof Error && !("code" in e)) return e.message;
	return "Cannot read or record results. Check the input, repository and file permissions.";
}

interface Request {
	action: string;
	ids?: string[];
	data?: string;
	revision?: string;
}

export default function bench(pi: ExtensionAPI) {
	let active: ExtensionContext | undefined;
	let current: Dashboard | undefined;
	let pending: { repo: Repo; spec: Recipe; before: Snapshot } | undefined;
	let project: Promise<Repo | undefined> | undefined;
	let cwd: string | undefined;
	let cachedRuns: Run[] = [];

	function repoFor(ctx: ExtensionContext) {
		if (cwd !== ctx.cwd || !project) {
			if (cwd && cwd !== ctx.cwd && !current?.table) current = undefined;
			cwd = ctx.cwd;
			cachedRuns = [];
			project = repository(cwd);
		}
		return project;
	}

	async function loadRuns(repo: Repo): Promise<Run[]> {
		const runs = await history(repo);
		cachedRuns = runs;
		return runs;
	}

	function close(ctx: ExtensionContext) {
		current = undefined;
		ctx.ui.setWidget("bench", undefined);
	}

	async function present(ctx: ExtensionContext, model: Dashboard, open: boolean) {
		const empty = !model.selected.length && !model.history.length && !model.table;
		current = empty ? undefined : model;
		if (!ctx.hasUI) return;
		if ("mode" in ctx && ctx.mode === "rpc") {
			if (!empty) ctx.ui.setWidget("bench", [`Bench · ${model.title.replace(/[\r\n\t]+/g, " ")} · ${widgetSummary(model)}`], { placement: "aboveEditor" });
			if (open) ctx.ui.notify(empty ? emptyNotice : exportMarkdown(model), "info");
			return;
		}
		// Only interactive OMP hosts provide the native TUI modules used by the dashboard.
		const { pinDashboard, showDashboard } = await import("./render");
		const notify = (e: unknown) => ctx.ui.notify(explain(e), "error");
		const show = () => showDashboard(ctx, model, {
			select(ids) {
				const selected = ids.map(id => model.history.find(r => r.id === id)).filter((r): r is Run => !!r);
				void present(ctx, dashboard(model.history, selected), true).catch(notify);
			},
			exportMarkdown: () => ctx.ui.pasteToEditor(exportMarkdown(model)),
			close: () => close(ctx),
		});
		if (!empty) await pinDashboard(ctx, model, () => void show().catch(notify));
		if (open && !(await show())) {
			ctx.ui.notify(empty ? emptyNotice : exportMarkdown(model), "info");
		}
	}

	async function record(ctx: ExtensionContext, data: unknown, revision?: string) {
		const repo = await repoFor(ctx);
		if (!repo) throw new Error("Open a Git repository to record measurements.");
		const run = await saveRun(repo, data, revision);
		const runs = await loadRuns(repo);
		const previous = runs.find(r => r.id !== run.id && r.suite === run.suite && r.dataset === run.dataset && r.environment === run.environment);
		return dashboard(runs, previous ? [previous, run] : [run]);
	}

	async function request(ctx: ExtensionContext, { action, ids = [], data, revision }: Request): Promise<Dashboard> {
		if (action === "visualize" && data) return { title: "Table", table: table(data), selected: [], history: [], comparisons: [] };
		if (action === "record" && data) {
			const payload = JSON.parse(data);
			return record(ctx, payload, revision ?? payload?.revision);
		}
		if (action === "export" || action === "current") {
			if (cwd && cwd !== ctx.cwd && !current?.table) current = undefined;
			if (current) return current;
			action = action === "current" ? "history" : "show";
		}
		const repo = await repoFor(ctx);
		if (!repo) throw new Error("Run history needs a Git repository. /bench visualize works anywhere.");
		if (action === "run") {
			const spec = await recipe(repo);
			if (!spec) throw new Error("No local benchmark configured. Use /bench setup.");
			const source = await snapshot(repo, spec);
			return record(ctx, await measure(spec, source), source.revision);
		}
		const runs = await loadRuns(repo);
		if (action === "history") return dashboard(runs, []);
		if (action === "show") return dashboard(runs, [await lookup(repo, runs, ids[0] ?? "last")]);
		if (action === "compare" && ids.length) {
			const candidates = await Promise.all((ids.length > 1 ? ids.slice(1) : ["last"]).map(id => lookup(repo, runs, id)));
			const base = await lookup(repo, runs, ids[0], candidates[0].suite);
			const selected = [base, ...candidates];
			if (new Set(selected.map(r => r.id)).size !== selected.length) throw new Error("Choose distinct runs to compare.");
			return dashboard(runs, selected);
		}
		throw new Error(help);
	}

	pi.registerCommand("bench", {
		description: help,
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
			if (action === "visualize" || action === "record") {
				const baseDir = active?.cwd ?? cwd;
				if (!baseDir) return null;
				return completeFiles(baseDir, `${action} `, rest, action === "record" ? RECORD_EXT : VISUALIZE_EXT);
			}
			if (action === "show") {
				if (/\s/.test(rest)) return null;
				return completeRunSelectors("show ", rest, new Set(), cachedRuns, true, false);
			}
			if (action === "compare") {
				const parts = rest.split(/\s+/);
				const token = parts.pop() ?? "";
				const prior = parts.filter(Boolean);
				const head = prior.length ? `compare ${prior.join(" ")} ` : "compare ";
				return completeRunSelectors(head, token, new Set(prior), cachedRuns, prior.length > 0, prior.length === 0);
			}
			return null;
		},
		async handler(args, ctx) {
			const [, action = "current", arg = ""] = /^(\S+)?(?:\s+([\s\S]+))?$/.exec(args.trim())!;
			try {
				if (action === "close") return close(ctx);
				if (action === "help") return ctx.ui.notify(help, "info");
				if (action === "setup") {
					const repo = await repoFor(ctx);
					if (!repo) throw new Error("Open a Git repository first.");
					await mkdir(repo.dir, { recursive: true, mode: 0o700 });
					return ctx.ui.notify(`Bench: ${repo.dir}\nPlace inputs.json (relative file list) and a trusted offline executable named measure here. It runs automatically on input changes with a 3s budget.`, "info");
				}
				const file = action === "visualize" || action === "record";
				if (file && !arg) throw new Error(help);
				const data = file ? await readInput(resolve(ctx.cwd, arg.replace(/^(["'])(.*)\1$/, "$2"))) : undefined;
				const model = await request(ctx, { action, ids: !file && arg ? arg.split(/\s+/) : [], data });
				if (action === "export") return ctx.ui.pasteToEditor(exportMarkdown(model));
				await present(ctx, model, true);
			} catch (e) { ctx.ui.notify(explain(e), "error"); }
		},
	});

	const z = pi.zod;
	pi.registerTool({
		name: "bench",
		label: "Bench",
		description: "Display an arbitrary table, or record and compare real measured results. For measurable changes, capture comparable before/after evidence with cheap isolated checks; ask before costly or paid runs, deployments, or shared writes. NEVER invent samples or hide quality regressions. Reuse existing evidence with history, compare, or export instead of rerunning. NEVER include secrets, prompts, or logs.",
		parameters: z.object({
			action: z.enum(["visualize", "record", "history", "show", "compare", "export"]),
			data: z.string().max(2097152).optional().describe('visualize: CSV/TSV/Markdown or JSON rows (not retained in Bench history). record: numeric JSON {suite,dataset,environment,metrics:[{name,scenario?,unit,direction:"higher"|"lower",samples:number[],minDelta?}]}. Short non-sensitive IDs only; use independent repeats, not pooled scenarios.'),
			revision: z.string().optional().describe("Git SHA of the measured version, only when known."),
			ids: z.array(z.string()).optional().describe("show: one run ID. compare: baseline ID or Git ref, then candidate IDs (defaults to last)."),
		}).strict(),
		async execute(_id, args: Request, _signal, _update, ctx) {
			try {
				const model = await request(ctx, args);
				if (args.action !== "export") await present(ctx, model, false);
				const text = model.table && args.action !== "export" ? `Table: ${model.table.rows.length} rows, ${model.table.columns.length} columns. Open /bench for details.` : exportMarkdown(model);
				return { content: [{ type: "text" as const, text }], details: { runs: model.selected.map(r => r.id) } };
			} catch (e) { throw new Error(explain(e)); }
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind === "main") {
			active = ctx;
			void repoFor(ctx).then(repo => (repo ? loadRuns(repo) : undefined)).catch(() => {});
		}
	});
	pi.on("session_shutdown", () => {
		active = current = pending = project = undefined;
		cachedRuns = [];
	});
	pi.events.on("bench:record", async payload => {
		const ctx = active;
		if (!ctx) return;
		const { measurement, revision, acknowledge } = payload as {
			measurement: Measurement; revision: string; acknowledge?: (id?: string) => void;
		};
		let id: string | undefined;
		try {
			const model = await record(ctx, measurement, revision);
			id = model.selected.at(-1)!.id;
			if (active === ctx) await present(ctx, model, false);
		} catch (e) { ctx.ui.notify(explain(e), "error"); }
		finally { acknowledge?.(id); }
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		active = ctx;
		if (pending) return;
		try {
			const repo = await repoFor(ctx);
			if (!repo) return;
			const spec = await recipe(repo);
			if (spec) pending = { repo, spec, before: await snapshot(repo, spec) };
		} catch (e) { ctx.ui.notify(`Bench paused: ${explain(e)}`, "warning"); }
	});
	pi.on("session_stop", async (_event, ctx) => {
		if (!pending || ctx.agent.kind !== "main") return;
		const { repo, spec, before } = pending;
		pending = undefined;
		try {
			if ((await recipe(repo))?.fingerprint !== spec.fingerprint) throw new Error("Benchmark setup changed; start a new measurement.");
			const after = await snapshot(repo, spec);
			if (before.digest === after.digest) return;
			const baseline = await measure(spec, before);
			const candidate = await measure(spec, after);
			const a = await saveRun(repo, baseline, before.revision);
			const b = await saveRun(repo, candidate, after.revision);
			await present(ctx, dashboard(await loadRuns(repo), [a, b]), false);
		} catch (e) { ctx.ui.notify(`Bench skipped: ${explain(e)}`, "warning"); }
	});
}
