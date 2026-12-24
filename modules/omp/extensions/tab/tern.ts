import * as path from "node:path";
import { shellQuote } from "./agent";
import type {
	CallerIdentity,
	ExecFn,
	SessionPreview,
	TernAgentInfo,
	TernAgentState,
	TernBlockInfo,
	TernSessionInfo,
	TernSnapshot,
	TernTabInfo,
	TranscriptMessage,
	TranscriptTool,
} from "./types";

const TERN_TIMEOUT_MS = 15_000;
const PROMPT_WAIT_SECONDS = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function parseBlock(raw: unknown): TernBlockInfo | undefined {
	if (!isRecord(raw)) return undefined;
	const id = asNumber(raw.id);
	if (id === undefined) return undefined;
	return {
		id,
		title: asString(raw.title) ?? "",
		cwd: asString(raw.cwd) ?? "",
		program: asString(raw.program) ?? "",
		exited: typeof raw.exited === "number" ? raw.exited : null,
		focused: raw.focused === true,
		live: raw.live !== false,
	};
}

function parseTab(raw: unknown): TernTabInfo | undefined {
	if (!isRecord(raw)) return undefined;
	const id = asNumber(raw.id);
	if (id === undefined) return undefined;
	const blocks = Array.isArray(raw.blocks)
		? raw.blocks.map(parseBlock).filter((b): b is TernBlockInfo => Boolean(b))
		: [];
	return {
		id,
		number: asNumber(raw.number) ?? 0,
		name: typeof raw.name === "string" ? raw.name : null,
		shown: raw.shown === true,
		blocks,
	};
}

function parseSession(raw: unknown): TernSessionInfo | undefined {
	if (!isRecord(raw)) return undefined;
	const id = asNumber(raw.id);
	const name = asString(raw.name);
	if (id === undefined || !name) return undefined;
	const tabs = Array.isArray(raw.tabs)
		? raw.tabs.map(parseTab).filter((t): t is TernTabInfo => Boolean(t))
		: [];
	return { id, name, shown: raw.shown === true, tabs };
}

function parseAgentState(raw: unknown): TernAgentState {
	if (raw === "working" || raw === "waiting_input" || raw === "idle" || raw === "exited") return raw;
	return "idle";
}

function parseAgent(raw: unknown): TernAgentInfo | undefined {
	if (!isRecord(raw)) return undefined;
	const pane = asNumber(raw.pane);
	const session = asNumber(raw.session);
	const tab = asNumber(raw.tab);
	if (pane === undefined || session === undefined || tab === undefined) return undefined;
	const running = isRecord(raw.running) ? asString(raw.running.line) ?? null : null;
	return {
		pane,
		session,
		tab,
		cwd: asString(raw.cwd) ?? "",
		title: asString(raw.title) ?? "",
		state: parseAgentState(raw.state),
		model: typeof raw.model === "string" ? raw.model : null,
		command: typeof raw.command === "string" ? raw.command : null,
		ompSessionFile: typeof raw.omp_session_file === "string" ? raw.omp_session_file : null,
		runningLine: running,
		lastMessage: typeof raw.last_message === "string" ? raw.last_message : null,
	};
}

async function runTern(exec: ExecFn, args: string[], cwd?: string, timeout = TERN_TIMEOUT_MS): Promise<string> {
	const result = await exec("tern", args, { cwd, timeout });
	if (result.killed) throw new Error(`tern ${args[0] ?? ""} timed out.`);
	if (result.code !== 0) {
		const detail = (result.stderr || result.stdout).trim() || `exit ${result.code}`;
		throw new Error(`tern ${args[0] ?? ""} failed: ${detail}`);
	}
	return result.stdout;
}

export async function readTernSnapshot(exec: ExecFn, cwd?: string): Promise<TernSnapshot> {
	const lsStdout = await runTern(exec, ["ls", "--json"], cwd);
	let lsJson: unknown;
	try {
		lsJson = JSON.parse(lsStdout);
	} catch {
		throw new Error("tern ls --json returned invalid JSON.");
	}
	const sessions = isRecord(lsJson) && Array.isArray(lsJson.sessions)
		? lsJson.sessions.map(parseSession).filter((s): s is TernSessionInfo => Boolean(s))
		: [];

	let agents: TernAgentInfo[] = [];
	let agentsAvailable = false;
	try {
		const agentsRes = await exec("tern", ["agents", "--json"], { cwd, timeout: TERN_TIMEOUT_MS });
		if (!agentsRes.killed && agentsRes.code === 0 && agentsRes.stdout.trim()) {
			const parsed = JSON.parse(agentsRes.stdout) as unknown;
			if (Array.isArray(parsed)) {
				agents = parsed.map(parseAgent).filter((a): a is TernAgentInfo => Boolean(a));
				agentsAvailable = true;
			}
		}
	} catch {
		// Window control may be unavailable (e.g. headless daemon); degrade cleanly.
	}

	return { sessions, agents, agentsAvailable };
}

export function locatePane(
	sessions: TernSessionInfo[],
	paneId: number,
): { session: TernSessionInfo; tab: TernTabInfo; block: TernBlockInfo } | undefined {
	for (const session of sessions) {
		for (const tab of session.tabs) {
			for (const block of tab.blocks) {
				if (block.id === paneId) return { session, tab, block };
			}
		}
	}
	return undefined;
}

export function resolveCallerIdentity(
	snapshot: TernSnapshot,
	opts: { sessionFile?: string; envTernPane?: string },
): CallerIdentity {
	const sessionFile = opts.sessionFile ? path.resolve(opts.sessionFile) : undefined;
	if (sessionFile) {
		const matches = snapshot.agents.filter(
			a => a.ompSessionFile && path.resolve(a.ompSessionFile) === sessionFile,
		);
		if (matches.length === 1) {
			const agent = matches[0];
			const located = locatePane(snapshot.sessions, agent.pane);
			if (located) {
				return {
					sessionId: located.session.id,
					sessionName: located.session.name,
					tabId: located.tab.id,
					paneId: located.block.id,
					sessionFile,
					runningLine: agent.runningLine ?? undefined,
				};
			}
		}
		if (matches.length > 1) {
			throw new Error("Multiple Tern panes matched the current OMP session file; refusing ambiguous caller.");
		}
	}

	const rawPane = opts.envTernPane?.trim();
	if (rawPane && /^\d+$/.test(rawPane)) {
		const paneId = Number(rawPane);
		const located = locatePane(snapshot.sessions, paneId);
		if (located) {
			const agent = snapshot.agents.find(a => a.pane === paneId);
			return {
				sessionId: located.session.id,
				sessionName: located.session.name,
				tabId: located.tab.id,
				paneId: located.block.id,
				sessionFile,
				runningLine: agent?.runningLine ?? undefined,
			};
		}
	}

	throw new Error("Could not resolve the invoking Tern pane/session. Run /tab inside a Tern terminal pane.");
}

export async function openShellTabAndLaunch(
	exec: ExecFn,
	opts: {
		sessionName: string;
		cwd: string;
		initialTitle?: string;
		launchCommand?: string;
	},
): Promise<{ sessionId: number; tabId: number; paneId: number; promptReady: boolean }> {
	const createdOut = await runTern(exec, [
		"new",
		"tab",
		opts.sessionName,
		"--cwd",
		opts.cwd,
		"--json",
	], opts.cwd);

	let created: unknown;
	try {
		created = JSON.parse(createdOut);
	} catch {
		throw new Error("tern new tab --json returned invalid JSON.");
	}
	if (!isRecord(created)) throw new Error("tern new tab --json returned malformed JSON.");
	const sessionId = asNumber(created.session);
	const tabId = asNumber(created.tab);
	const paneId = asNumber(created.block);
	if (sessionId === undefined || tabId === undefined || paneId === undefined) {
		throw new Error("tern new tab --json is missing session, tab, or block id.");
	}

	// Never call `tern rename` here: an explicit tab.name permanently pins the sidebar
	// title and suppresses dynamic OSC 0/2 title updates from omp / agy / claude / codex.
	// Instead, emit an initial OSC 0 title inside the shell right before starting the CLI
	// so Tern displays the AI summary immediately and smoothly hands off once the agent
	// generates its own session title.
	const safeTitle = opts.initialTitle?.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
	const commandLine = opts.launchCommand
		? (safeTitle ? `printf '\\033]0;%s\\007' ${shellQuote(safeTitle)} && ${opts.launchCommand}` : opts.launchCommand)
		: (safeTitle ? `printf '\\033]0;%s\\007' ${shellQuote(safeTitle)}` : undefined);

	let promptReady = false;
	if (commandLine) {
		const waited = await exec(
			"tern",
			["wait", String(paneId), "--until", "prompt", "--timeout", String(PROMPT_WAIT_SECONDS), "--json"],
			{ cwd: opts.cwd, timeout: (PROMPT_WAIT_SECONDS + 5) * 1000 },
		);
		promptReady = !waited.killed && waited.code === 0;
		await runTern(exec, ["run", String(paneId), commandLine, "--json"], opts.cwd);
	}

	return { sessionId, tabId, paneId, promptReady };
}

export async function focusTernPane(exec: ExecFn, paneId: number, cwd?: string): Promise<void> {
	await runTern(exec, ["focus", String(paneId), "--json"], cwd);
}

export async function closeTernPane(exec: ExecFn, paneId: number, cwd?: string): Promise<void> {
	await runTern(exec, ["close", String(paneId), "--json"], cwd);
}

function parseTranscriptTools(raw: unknown): TranscriptTool[] {
	if (!Array.isArray(raw)) return [];
	const tools: TranscriptTool[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const name = asString(item.name);
		if (!name) continue;
		tools.push({
			name,
			title: asString(item.title),
			status: asString(item.status),
			target: asString(item.target) ?? asString(item.intent),
			targetKind: asString(item.targetKind),
			took: asNumber(item.took),
		});
	}
	return tools;
}

export async function readPaneSessionPreview(
	exec: ExecFn,
	paneId: number,
	opts: { last?: number; cwd?: string; fallbackLastMessage?: string } = {},
): Promise<SessionPreview> {
	const last = Math.max(1, Math.min(20, opts.last ?? 6));
	const transcript = await exec(
		"tern",
		["agents", "transcript", String(paneId), "--last", String(last), "--json"],
		{ cwd: opts.cwd, timeout: 5_000 },
	);
	if (!transcript.killed && transcript.code === 0 && transcript.stdout.trim()) {
		try {
			const parsed = JSON.parse(transcript.stdout) as unknown;
			const rawList = Array.isArray(parsed)
				? parsed
				: isRecord(parsed) && Array.isArray(parsed.messages)
					? parsed.messages
					: null;
			if (rawList && rawList.length > 0) {
				const messages: TranscriptMessage[] = [];
				for (const entry of rawList) {
					if (!isRecord(entry)) continue;
					const rawRole = asString(entry.role);
					const role: "user" | "assistant" = rawRole === "user" ? "user" : "assistant";
					const text = (asString(entry.text) ?? "").trim();
					const tools = parseTranscriptTools(entry.tools);
					if (!text && tools.length === 0) continue;
					messages.push({ role, text, tools });
				}
				if (messages.length > 0) return { kind: "chat", messages };
			}
		} catch {
			// Fall through to terminal capture.
		}
	}

	// ACP agents (agy/claude/codex) expose lastMessage via `tern agents --json` even without structured transcript.
	if (opts.fallbackLastMessage?.trim()) {
		return {
			kind: "chat",
			messages: [{ role: "assistant", text: opts.fallbackLastMessage.trim(), tools: [] }],
		};
	}

	// Live shell / plain TUI pane: capture ANSI output for Tern's native `ansi` mini-terminal.
	const ansi = await exec("tern", ["capture", String(paneId), "--ansi"], {
		cwd: opts.cwd,
		timeout: 5_000,
	});
	if (!ansi.killed && ansi.code === 0 && ansi.stdout.trim()) {
		const lines = ansi.stdout.replace(/\r\n/g, "\n").split("\n");
		// Trim trailing blank lines and keep the last 40 lines for crisp preview.
		while (lines.length > 0 && lines[lines.length - 1].replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim() === "") {
			lines.pop();
		}
		const tail = lines.slice(-40).join("\n");
		if (tail.trim()) return { kind: "ansi", text: tail };
	}

	return { kind: "empty", reason: "No rendered output in this pane yet." };
}

export async function readTernPaneOutput(
	exec: ExecFn,
	paneId: number,
	opts: { last?: number; cwd?: string } = {},
): Promise<{ source: "transcript" | "capture"; text: string }> {
	const last = Math.max(1, Math.min(200, opts.last ?? 10));
	const transcript = await exec(
		"tern",
		["agents", "transcript", String(paneId), "--last", String(last), "--json"],
		{ cwd: opts.cwd, timeout: TERN_TIMEOUT_MS },
	);
	if (!transcript.killed && transcript.code === 0 && transcript.stdout.trim()) {
		try {
			const parsed = JSON.parse(transcript.stdout) as unknown;
			const messages = Array.isArray(parsed)
				? parsed
				: isRecord(parsed) && Array.isArray(parsed.messages)
					? parsed.messages
					: null;
			if (messages && messages.length > 0) {
				const formatted = messages
					.map(m => {
						if (!isRecord(m)) return "";
						const role = asString(m.role) ?? "message";
						const text = asString(m.text) ?? "";
						return `### ${role.toUpperCase()}\n${text.trim()}`;
					})
					.filter(Boolean)
					.join("\n\n");
				if (formatted) return { source: "transcript", text: formatted };
			}
		} catch {
			// Fall back to capture.
		}
	}

	const captured = await runTern(exec, ["capture", String(paneId)], opts.cwd);
	return { source: "capture", text: captured.trim() };
}

export async function waitForTernAgent(
	exec: ExecFn,
	paneId: number,
	opts: { until?: string; timeoutSeconds?: number; cwd?: string } = {},
): Promise<{ state: string; message: string }> {
	const until = opts.until ?? "idle,waiting_input";
	const timeoutSec = Math.max(1, Math.min(600, opts.timeoutSeconds ?? 60));
	const result = await exec(
		"tern",
		["agents", "wait", String(paneId), "--until", until, "--timeout", String(timeoutSec), "--json"],
		{ cwd: opts.cwd, timeout: (timeoutSec + 10) * 1000 },
	);
	if (result.killed || result.code === 124) {
		throw new Error(`Timed out after ${timeoutSec}s waiting for pane ${paneId} (${until}).`);
	}
	if (result.code !== 0) {
		const detail = (result.stderr || result.stdout).trim() || `exit ${result.code}`;
		throw new Error(`tern agents wait failed: ${detail}`);
	}
	try {
		const parsed = JSON.parse(result.stdout) as unknown;
		if (isRecord(parsed)) {
			return {
				state: asString(parsed.state) ?? "idle",
				message: asString(parsed.message) ?? asString(parsed.last_message) ?? "",
			};
		}
	} catch {
		// Fall back to raw text.
	}
	return { state: "idle", message: result.stdout.trim() };
}
