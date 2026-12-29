import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { compare, exportMarkdown, shortRev } from "./evidence";
import { history, lookup, readInput, repository, saveRun, type Repo } from "./history";
import type { Dashboard, Measurement, Run } from "./types";

const help = "/bench record <measurement.json> · history · show [last|#N|ID|ref] · compare <base> [candidate…] · export · close";
const emptyNotice = `No runs recorded yet in this repository.\n${help}`;

interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

const SUBCOMMANDS: readonly { name: string; takesArg: boolean; description: string }[] = [
	{ name: "record", takesArg: true, description: "Record numeric measurements from a JSON file" },
	{ name: "history", takesArg: false, description: "Browse recorded runs for this repository" },
	{ name: "show", takesArg: true, description: "Show one recorded run (last, #N, ID, label, or Git ref)" },
	{ name: "compare", takesArg: true, description: "Compare baseline and candidate runs" },
	{ name: "export", takesArg: false, description: "Paste the current view as Markdown into the composer" },
	{ name: "close", takesArg: false, description: "Unpin the Bench dashboard card" },
	{ name: "help", takesArg: false, description: "Show /bench usage" },
];

function completeJsonFiles(cwd: string, head: string, token: string): CompletionItem[] | null {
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
		} else if (entry.isFile() && /\.json$/i.test(name)) {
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
	for (let i = 0; i < runs.length; i++) {
		const run = runs[i];
		const idx = `#${i + 1}`;
		if (used.has(run.id) || used.has(idx)) continue;
		if (needle && !idx.startsWith(needle) && !run.id.toLowerCase().startsWith(needle) && !run.revision.toLowerCase().startsWith(needle) && !(run.label?.toLowerCase().startsWith(needle))) continue;
		const tag = run.label ? `${run.label} · ` : "";
		items.push({
			value: `${head}${run.id}${suffix}`,
			label: `${idx} ${run.id}`,
			description: `${run.suite} · ${tag}${shortRev(run.revision)} · ${run.at.slice(0, 10)}`,
		});
		if (items.length >= 25) break;
	}
	return items.length ? items : null;
}

function dashboard(runs: Run[], selected: Run[]): Dashboard {
	const comparisons = selected.slice(1).map(candidate => compare(selected[0], candidate));
	return { title: selected[0]?.suite ?? "Run history", history: runs, selected, comparisons };
}

function latestSelection(runs: Run[]): Run[] {
	const latest = runs[0];
	if (!latest) return [];
	const prev = runs.slice(1).find(r => r.suite === latest.suite && r.dataset === latest.dataset && r.environment === latest.environment);
	return prev ? [prev, latest] : [latest];
}

function rpcSummary(model: Dashboard): string {
	if (model.comparisons.length === 1) return model.comparisons[0].headline;
	if (model.comparisons.length > 1) {
		const worse = model.comparisons.reduce((n, c) => n + c.groups.filter(g => g.outcome === "worse" || g.outcome === "mixed").length, 0);
		return worse ? `${worse} ${worse === 1 ? "regression" : "regressions"}` : `${model.comparisons.length} comparisons`;
	}
	return `${model.history.length} ${model.history.length === 1 ? "run" : "runs"}`;
}

function explain(e: unknown) {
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
	let project: Promise<Repo | undefined> | undefined;
	let cwd: string | undefined;
	let cachedRuns: Run[] = [];

	function repoFor(ctx: ExtensionContext) {
		if (cwd !== ctx.cwd || !project) {
			if (cwd && cwd !== ctx.cwd) current = undefined;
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
		const empty = !model.selected.length && !model.history.length;
		current = empty ? undefined : model;
		if (!ctx.hasUI) return;
		if ("mode" in ctx && ctx.mode === "rpc") {
			if (!empty) ctx.ui.setWidget("bench", [`Bench · ${model.title.replace(/[\r\n\t]+/g, " ")} · ${rpcSummary(model)}`], { placement: "aboveEditor" });
			if (open) ctx.ui.notify(empty ? emptyNotice : exportMarkdown(model), "info");
			return;
		}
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
		if (action === "record" && data) {
			const payload = JSON.parse(data);
			return record(ctx, payload, revision ?? payload?.revision);
		}
		if (action === "export" || action === "current") {
			if (cwd && cwd !== ctx.cwd) current = undefined;
			if (current) return current;
		}
		const repo = await repoFor(ctx);
		if (!repo) throw new Error("Run history needs a Git repository.");
		const runs = await loadRuns(repo);
		if (action === "current") return dashboard(runs, latestSelection(runs));
		if (action === "export") return dashboard(runs, latestSelection(runs));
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
			if (action === "record") {
				const baseDir = active?.cwd ?? cwd;
				if (!baseDir) return null;
				return completeJsonFiles(baseDir, "record ", rest);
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
				const isFile = action === "record";
				if (isFile && !arg) throw new Error(help);
				const data = isFile ? await readInput(resolve(ctx.cwd, arg.replace(/^(["'])(.*)\1$/, "$2"))) : undefined;
				const model = await request(ctx, { action, ids: !isFile && arg ? arg.split(/\s+/) : [], data });
				if (action === "export") return ctx.ui.pasteToEditor(exportMarkdown(model));
				await present(ctx, model, true);
			} catch (e) { ctx.ui.notify(explain(e), "error"); }
		},
	});

	const z = pi.zod;
	pi.registerTool({
		name: "bench",
		label: "Bench",
		description: "Record and diff real measured eval/benchmark runs across revisions. Reuse existing runs with history/compare/export before rerunning. NEVER invent samples, hide regressions, or include secrets/prompts/logs.",
		parameters: z.object({
			action: z.enum(["record", "history", "show", "compare", "export"]),
			data: z.string().max(2097152).optional().describe('record: numeric JSON {suite,dataset,environment,label?,metrics:[{name,scenario?,unit,direction:"higher"|"lower",samples:number[],minDelta?}]}. minDelta is in raw metric units (omit unless needed). Short non-sensitive IDs only.'),
			revision: z.string().optional().describe("Git SHA of the measured version, only when known."),
			ids: z.array(z.string()).optional().describe("show: one run selector (last, #N, ID, label, or Git ref). compare: baseline selector, then candidate selectors (defaults to last)."),
		}).strict(),
		async execute(_id, args: Request, _signal, _update, ctx) {
			try {
				const model = await request(ctx, args);
				if (args.action !== "export") await present(ctx, model, false);
				return { content: [{ type: "text" as const, text: exportMarkdown(model) }], details: { runs: model.selected.map(r => r.id) } };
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
		active = current = project = undefined;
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
}
