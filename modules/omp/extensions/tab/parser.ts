import { splitCommandLine } from "./agent";
import { parseIssueReference } from "./prompt";
import type { SpawnOptions } from "./types";

export type ParsedTabCommand =
	| { kind: "ls"; checkGithub: boolean }
	| { kind: "gc"; apply: boolean; checkGithub: boolean }
	| { kind: "focus"; target: string }
	| { kind: "read"; target: string; last: number; diff: boolean }
	| { kind: "wait"; target: string; until: string; timeoutSeconds: number }
	| { kind: "land"; target: string; dryRun: boolean; branch?: string }
	| { kind: "close"; target: string; force: boolean }
	| { kind: "spawn"; options: SpawnOptions }
	| { kind: "help" };

export const TAB_HELP_TEXT = [
	"/tab                                       Open live dashboard of Tern tabs & ovnfs checkouts",
	"/tab ls [--no-github]                      List all tabs & ovnfs checkouts with merge status",
	"/tab task [opts] -- <exact task>           Spawn tab + ovnfs checkout off latest main for a task",
	"/tab issue <123|#123|owner/repo#123|URL> [opts] [-- <extra>]",
	"                                           Spawn tab + ovnfs checkout for a GitHub issue",
	"/tab context [opts] [-- <extra>]           Hand off current OMP context into a new tab + checkout",
	"/tab <exact task>                          Shortcut for /tab task -- <exact task>",
	"/tab focus <checkout|branch|pane>          Focus a tab in Tern",
	"/tab read <checkout|branch|pane> [--last N] [--diff]",
	"                                           Inspect an agent's transcript/output or ovnfs diff",
	"/tab wait <checkout|branch|pane> [--timeout SEC]",
	"                                           Wait until an agent reaches idle or waiting_input",
	"/tab land <checkout> [--dry-run] [--branch <name>]",
	"                                           Merge an ovnfs checkout back into the source repo",
	"/tab close <checkout> [--force]            Remove checkout and close its tab (guarded by default)",
	"/tab gc [--apply] [--no-github]            Audit (or sweep with --apply) merged/empty ovnfs checkouts",
	"",
	"Spawn options:",
	"  --agent <cmd>       CLI to launch (default: inherit current omp-* / overlays; e.g. omp-astra, agy, claude, codex)",
	"  --branch <name>     Explicit branch name inside the checkout",
	"  --base <ref>        Explicit base git ref (default: auto-detected main/master with freshness check)",
	"  --model <sel[:eff]> Model selector (and optional :effort for omp*)",
	"  --thinking <level>  Thinking level for omp / omp-* (off|minimal|low|medium|high|xhigh|max|auto)",
	"  --fetch / --no-fetch Force or skip git fetch origin <default> before branching",
	"  --shell             Open checkout shell tab without starting an agent CLI",
	"  --dry-run           Preview checkout, branch, inherited CLI, and prompt without mutating",
].join("\n");

function splitOnDoubleDash(raw: string): { head: string; tail: string; found: boolean } {
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "-" && raw[i + 1] === "-") {
			const beforeOk = i === 0 || /\s/.test(raw[i - 1]);
			const after = raw[i + 2];
			const afterOk = after === undefined || /\s/.test(after);
			if (beforeOk && afterOk) {
				return {
					head: raw.slice(0, i).trim(),
					tail: raw.slice(i + 2).replace(/^\s+/, ""),
					found: true,
				};
			}
		}
	}
	return { head: raw.trim(), tail: "", found: false };
}

function takeValue(tokens: string[], index: number, flag: string): { value: string; nextIndex: number } {
	const token = tokens[index];
	const eq = token.indexOf("=");
	if (eq >= 0) {
		const value = token.slice(eq + 1);
		if (!value) throw new Error(`Missing value for ${flag}.`);
		return { value, nextIndex: index };
	}
	if (index + 1 >= tokens.length) throw new Error(`Missing value for ${flag}.`);
	return { value: tokens[index + 1], nextIndex: index + 1 };
}

function parseSpawnFlags(
	mode: "task" | "issue" | "context",
	tokens: string[],
	tail: string,
	hasTail: boolean,
): SpawnOptions {
	const opts: SpawnOptions = { mode };
	const positional: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok === "--dry-run") {
			opts.dryRun = true;
		} else if (tok === "--fetch") {
			if (opts.noFetch) throw new Error("Cannot combine --fetch and --no-fetch.");
			opts.fetch = true;
		} else if (tok === "--no-fetch") {
			if (opts.fetch) throw new Error("Cannot combine --fetch and --no-fetch.");
			opts.noFetch = true;
		} else if (tok === "--shell") {
			opts.shellOnly = true;
		} else if (tok === "--agent" || tok.startsWith("--agent=") || tok === "-a") {
			const { value, nextIndex } = takeValue(tokens, i, "--agent");
			opts.agent = value;
			i = nextIndex;
		} else if (tok === "--branch" || tok.startsWith("--branch=") || tok === "-b") {
			const { value, nextIndex } = takeValue(tokens, i, "--branch");
			opts.branch = value;
			i = nextIndex;
		} else if (tok === "--base" || tok.startsWith("--base=")) {
			const { value, nextIndex } = takeValue(tokens, i, "--base");
			opts.base = value;
			i = nextIndex;
		} else if (tok === "--model" || tok.startsWith("--model=") || tok === "-m") {
			const { value, nextIndex } = takeValue(tokens, i, "--model");
			opts.model = value;
			i = nextIndex;
		} else if (tok === "--thinking" || tok.startsWith("--thinking=")) {
			const { value, nextIndex } = takeValue(tokens, i, "--thinking");
			opts.thinking = value;
			i = nextIndex;
		} else if (tok.startsWith("-")) {
			throw new Error(`Unknown /tab ${mode} flag: ${tok}`);
		} else {
			positional.push(tok);
		}
	}

	if (mode === "task") {
		const taskText = hasTail ? tail : positional.join(" ").trim();
		if (!taskText) throw new Error("Task mode requires a task: /tab task [options] -- <exact task>");
		if (hasTail && positional.length > 0) {
			throw new Error(`Unexpected arguments before --: ${positional.join(" ")}`);
		}
		opts.task = taskText;
	} else if (mode === "issue") {
		if (positional.length === 0) throw new Error("Issue mode requires an issue reference: /tab issue <123|#123|owner/repo#123|URL>");
		if (positional.length > 1) throw new Error(`Unexpected extra arguments for /tab issue: ${positional.slice(1).join(" ")}`);
		parseIssueReference(positional[0]);
		opts.issue = positional[0];
		if (hasTail && tail.trim()) opts.instructions = tail;
	} else {
		if (positional.length > 0) throw new Error(`Unexpected arguments for /tab context before --: ${positional.join(" ")}`);
		if (hasTail && tail.trim()) opts.instructions = tail;
	}

	return opts;
}

export function parseTabCommand(rawInput: string): ParsedTabCommand {
	const trimmed = rawInput.trim();
	if (!trimmed) return { kind: "ls", checkGithub: true };

	const split = splitOnDoubleDash(trimmed);
	const headTokens = splitCommandLine(split.head);
	if (headTokens.length === 0) {
		if (split.found && split.tail.trim()) {
			return { kind: "spawn", options: { mode: "task", task: split.tail } };
		}
		return { kind: "ls", checkGithub: true };
	}

	const sub = headTokens[0];
	const rest = headTokens.slice(1);

	if (sub === "help" || sub === "--help" || sub === "-h") {
		return { kind: "help" };
	}

	if (sub === "ls" || sub === "list" || sub === "status") {
		let checkGithub = true;
		for (const tok of rest) {
			if (tok === "--no-github") checkGithub = false;
			else throw new Error(`Unknown /tab ls argument: ${tok}`);
		}
		return { kind: "ls", checkGithub };
	}

	if (sub === "gc" || sub === "prune") {
		let apply = false;
		let checkGithub = true;
		for (const tok of rest) {
			if (tok === "--apply" || tok === "--yes" || tok === "-y") apply = true;
			else if (tok === "--dry-run") apply = false;
			else if (tok === "--no-github") checkGithub = false;
			else throw new Error(`Unknown /tab gc argument: ${tok}`);
		}
		return { kind: "gc", apply, checkGithub };
	}

	if (sub === "focus" || sub === "jump") {
		if (rest.length !== 1) throw new Error("Usage: /tab focus <checkout|branch|pane>");
		return { kind: "focus", target: rest[0] };
	}

	if (sub === "read" || sub === "inspect") {
		let target: string | undefined;
		let last = 12;
		let diff = false;
		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i];
			if (tok === "--diff" || tok === "-p") {
				diff = true;
			} else if (tok === "--last" || tok.startsWith("--last=")) {
				const { value, nextIndex } = takeValue(rest, i, "--last");
				const n = Number(value);
				if (!Number.isInteger(n) || n < 1 || n > 200) throw new Error(`Invalid --last value: ${value}`);
				last = n;
				i = nextIndex;
			} else if (tok.startsWith("-")) {
				throw new Error(`Unknown /tab read flag: ${tok}`);
			} else if (!target) {
				target = tok;
			} else {
				throw new Error(`Unexpected argument to /tab read: ${tok}`);
			}
		}
		if (!target) throw new Error("Usage: /tab read <checkout|branch|pane> [--last N] [--diff]");
		return { kind: "read", target, last, diff };
	}

	if (sub === "wait") {
		let target: string | undefined;
		let until = "idle,waiting_input";
		let timeoutSeconds = 60;
		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i];
			if (tok === "--until" || tok.startsWith("--until=")) {
				const { value, nextIndex } = takeValue(rest, i, "--until");
				until = value;
				i = nextIndex;
			} else if (tok === "--timeout" || tok.startsWith("--timeout=")) {
				const { value, nextIndex } = takeValue(rest, i, "--timeout");
				const n = Number(value);
				if (!Number.isFinite(n) || n < 1 || n > 600) throw new Error(`Invalid --timeout value: ${value}`);
				timeoutSeconds = Math.round(n);
				i = nextIndex;
			} else if (tok.startsWith("-")) {
				throw new Error(`Unknown /tab wait flag: ${tok}`);
			} else if (!target) {
				target = tok;
			} else {
				throw new Error(`Unexpected argument to /tab wait: ${tok}`);
			}
		}
		if (!target) throw new Error("Usage: /tab wait <checkout|branch|pane> [--timeout SEC]");
		return { kind: "wait", target, until, timeoutSeconds };
	}

	if (sub === "land" || sub === "apply") {
		let target: string | undefined;
		let dryRun = false;
		let branch: string | undefined;
		for (let i = 0; i < rest.length; i++) {
			const tok = rest[i];
			if (tok === "--dry-run") {
				dryRun = true;
			} else if (tok === "--branch" || tok.startsWith("--branch=")) {
				const { value, nextIndex } = takeValue(rest, i, "--branch");
				branch = value;
				i = nextIndex;
			} else if (tok.startsWith("-")) {
				throw new Error(`Unknown /tab land flag: ${tok}`);
			} else if (!target) {
				target = tok;
			} else {
				throw new Error(`Unexpected argument to /tab land: ${tok}`);
			}
		}
		if (!target) throw new Error("Usage: /tab land <checkout> [--dry-run] [--branch <name>]");
		return { kind: "land", target, dryRun, branch };
	}

	if (sub === "close" || sub === "rm" || sub === "done") {
		let target: string | undefined;
		let force = false;
		for (const tok of rest) {
			if (tok === "--force" || tok === "-f") force = true;
			else if (tok.startsWith("-")) throw new Error(`Unknown /tab close flag: ${tok}`);
			else if (!target) target = tok;
			else throw new Error(`Unexpected argument to /tab close: ${tok}`);
		}
		if (!target) throw new Error("Usage: /tab close <checkout> [--force]");
		return { kind: "close", target, force };
	}

	if (sub === "task" || sub === "issue" || sub === "context") {
		return {
			kind: "spawn",
			options: parseSpawnFlags(sub, rest, split.tail, split.found),
		};
	}

	// Default shortcut: `/tab <exact task>` (preserving exact original text).
	return {
		kind: "spawn",
		options: { mode: "task", task: trimmed },
	};
}
