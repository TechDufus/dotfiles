import { accessSync, constants as fsConstants, readdirSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentKind, AgentSpec } from "./types";

const SAFE_COMMAND_RE = /^[A-Za-z0-9._/@:+-]+$/;
const SAFE_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/;
const SAFE_FLAG_VALUE_RE = /^[A-Za-z0-9._/@:+=,-]+$/;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);

export interface WrapperDefinition {
	name: string;
	configs: string[];
	profile?: string;
}

export interface DetectAgentInput {
	argv?: string[];
	runningLine?: string | null;
	env?: Record<string, string | undefined>;
	wrapperDir?: string;
	homeDir?: string;
}

export function classifyAgentKind(command: string): AgentKind {
	const base = path.basename(command);
	if (base === "omp" || base === "ompw" || base.startsWith("omp-")) return "omp";
	if (base === "agy") return "agy";
	if (base === "claude") return "claude";
	if (base === "codex") return "codex";
	return "custom";
}

export function shellQuote(value: string): string {
	if (value.length === 0) return "''";
	if (/^[A-Za-z0-9._/@:+=,-]+$/.test(value)) return value;
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function splitCommandLine(line: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (escaped) current += "\\";
	if (current.length > 0) tokens.push(current);
	return tokens;
}

function expandHome(raw: string, homeDir: string): string {
	let expanded = raw.replace(/\$\{HOME\}/g, homeDir).replace(/\$HOME\b/g, homeDir);
	if (expanded === "~") return homeDir;
	if (expanded.startsWith("~/")) expanded = path.join(homeDir, expanded.slice(2));
	return path.resolve(expanded);
}

function normalizeConfigPath(raw: string, homeDir: string): string {
	return expandHome(raw, homeDir);
}

export function extractOmpLayers(tokens: string[], homeDir: string): { configs: string[]; profile?: string } {
	const configs: string[] = [];
	let profile: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--") break;
		if (token === "--config" && i + 1 < tokens.length) {
			configs.push(normalizeConfigPath(tokens[++i], homeDir));
		} else if (token.startsWith("--config=")) {
			const val = token.slice("--config=".length);
			if (val) configs.push(normalizeConfigPath(val, homeDir));
		} else if (token === "--profile" && i + 1 < tokens.length) {
			profile = tokens[++i];
		} else if (token.startsWith("--profile=")) {
			const val = token.slice("--profile=".length);
			if (val) profile = val;
		}
	}
	return { configs, profile };
}

export function discoverOmpWrappers(wrapperDir: string, homeDir: string): WrapperDefinition[] {
	let entries: string[];
	try {
		entries = readdirSync(wrapperDir);
	} catch {
		return [];
	}
	const wrappers: WrapperDefinition[] = [];
	for (const name of entries.sort()) {
		if (name !== "ompw" && !name.startsWith("omp-")) continue;
		const full = path.join(wrapperDir, name);
		let content: string;
		try {
			const st = statSync(full);
			if (!st.isFile() || st.size > 8192) continue;
			accessSync(full, fsConstants.R_OK);
			content = readFileSync(full, "utf8");
		} catch {
			continue;
		}
		if (!content.startsWith("#!")) continue;
		// Join shell backslash-newline continuations before tokenizing the exec line.
		const joined = content.replace(/\\\r?\n/g, " ");
		const execLine = joined
			.split(/\r?\n/)
			.map(line => line.trim())
			.find(line => /^exec\s+omp(?:\s|$)/.test(line));
		if (!execLine) continue;
		const tokens = splitCommandLine(execLine).slice(2); // drop "exec", "omp"
		const { configs, profile } = extractOmpLayers(tokens, homeDir);
		if (configs.length > 0 || profile) {
			wrappers.push({ name, configs, profile });
		}
	}
	return wrappers;
}

function sameList(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function detectInheritedAgent(input: DetectAgentInput = {}): AgentSpec {
	const homeDir = input.homeDir ?? input.env?.HOME ?? os.homedir();
	const wrapperDir = input.wrapperDir ?? path.join(homeDir, ".local", "bin");
	const env = input.env ?? process.env;
	const argvTokens = (input.argv ?? process.argv).slice(1);
	let layers = extractOmpLayers(argvTokens, homeDir);
	if (layers.configs.length === 0 && !layers.profile && input.runningLine) {
		const runningTokens = splitCommandLine(input.runningLine).slice(1);
		layers = extractOmpLayers(runningTokens, homeDir);
	}
	const profile = layers.profile ?? (env.OMP_PROFILE?.trim() || undefined);

	const wrappers = discoverOmpWrappers(wrapperDir, homeDir);
	const matched = wrappers.find(w => sameList(w.configs, layers.configs) && (w.profile ?? undefined) === profile);
	if (matched) {
		return {
			command: matched.name,
			extraArgs: [],
			kind: "omp",
			label: matched.name,
			inherited: true,
		};
	}

	const extraArgs: string[] = [];
	if (profile) extraArgs.push("--profile", profile);
	for (const config of layers.configs) {
		extraArgs.push("--config", config);
	}
	const label = profile
		? `omp:${profile}`
		: layers.configs.length > 0
			? `omp(${layers.configs.map(c => path.basename(c, path.extname(c))).join("+")})`
			: "omp";
	return {
		command: "omp",
		extraArgs,
		kind: "omp",
		label,
		inherited: true,
	};
}

export function parseModelSpec(raw: string): { model: string; thinking?: string } {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error("Empty --model value.");
	const colon = trimmed.lastIndexOf(":");
	if (colon > 0) {
		const suffix = trimmed.slice(colon + 1);
		if (THINKING_LEVELS.has(suffix)) {
			const model = trimmed.slice(0, colon);
			if (!model) throw new Error(`Invalid --model value: ${raw}`);
			return { model, thinking: suffix };
		}
	}
	return { model: trimmed };
}

export function resolveAgentSpec(
	opts: {
		agent?: string;
		model?: string;
		thinking?: string;
	},
	inheritInput?: DetectAgentInput,
): AgentSpec {
	let base: AgentSpec;
	if (opts.agent !== undefined) {
		const raw = opts.agent.trim();
		if (!raw) throw new Error("--agent cannot be empty.");
		const tokens = splitCommandLine(raw);
		const command = tokens[0];
		if (!command || !SAFE_COMMAND_RE.test(command)) {
			throw new Error(`Unsafe or invalid --agent command: ${raw}`);
		}
		const extraArgs = tokens.slice(1);
		base = {
			command,
			extraArgs,
			kind: classifyAgentKind(command),
			label: path.basename(command),
			inherited: false,
		};
	} else {
		base = detectInheritedAgent(inheritInput);
	}

	let model = opts.model?.trim();
	let thinking = opts.thinking?.trim();
	if (model) {
		const parsed = parseModelSpec(model);
		model = parsed.model;
		if (parsed.thinking) {
			if (thinking && thinking !== parsed.thinking) {
				throw new Error("Conflicting thinking levels between --model and --thinking.");
			}
			thinking = parsed.thinking;
		}
	}
	if (thinking && !THINKING_LEVELS.has(thinking)) {
		throw new Error(`Unsupported --thinking level: ${thinking}`);
	}
	if (model && !SAFE_FLAG_VALUE_RE.test(model)) {
		throw new Error(`Invalid --model selector: ${model}`);
	}

	const extraArgs = [...base.extraArgs];
	if (model) {
		if (base.kind === "codex") extraArgs.push("-m", model);
		else extraArgs.push("--model", model);
	}
	if (thinking) {
		if (base.kind !== "omp") {
			throw new Error(`--thinking is only supported for omp / omp-* launchers (got ${base.command}).`);
		}
		extraArgs.push("--thinking", thinking);
	}
	return { ...base, extraArgs };
}

export function buildShellLaunchCommand(agent: AgentSpec, promptFile?: string): string {
	const parts: string[] = [shellQuote(agent.command), ...agent.extraArgs.map(shellQuote)];
	if (promptFile !== undefined) {
		if (!path.isAbsolute(promptFile) || !SAFE_PATH_RE.test(promptFile)) {
			throw new Error(`Refusing unsafe prompt file path: ${promptFile}`);
		}
		const promptExpr = `"$(cat ${shellQuote(promptFile)})"`;
		if (agent.kind === "agy") {
			parts.push("-i", promptExpr);
		} else {
			parts.push(promptExpr);
		}
	}
	return parts.join(" ");
}

export function listSuggestedAgents(wrapperDir: string, homeDir: string): string[] {
	const wrappers = discoverOmpWrappers(wrapperDir, homeDir).map(w => w.name);
	const builtIns = ["omp", "agy", "claude", "codex"];
	return Array.from(new Set([...wrappers, ...builtIns]));
}
