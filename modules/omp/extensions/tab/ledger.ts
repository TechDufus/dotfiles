import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { LaneRecord } from "./types";

const PROMPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function resolveStateRoot(env: Record<string, string | undefined> = process.env): string {
	const xdg = env.XDG_STATE_HOME?.trim();
	if (xdg && path.isAbsolute(xdg)) return path.join(xdg, "omp", "tabs");
	const home = env.HOME?.trim() || os.homedir();
	return path.join(home, ".local", "state", "omp", "tabs");
}

function ledgerPath(stateRoot: string): string {
	return path.join(stateRoot, "ledger.json");
}

function promptsDir(stateRoot: string): string {
	return path.join(stateRoot, "prompts");
}

export function generateLaneId(): string {
	return `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

export async function readLedger(stateRoot: string): Promise<LaneRecord[]> {
	try {
		const raw = await readFile(ledgerPath(stateRoot), "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is LaneRecord =>
			Boolean(
				item
				&& typeof item === "object"
				&& typeof (item as LaneRecord).id === "string"
				&& typeof (item as LaneRecord).checkoutName === "string"
				&& typeof (item as LaneRecord).checkoutPath === "string"
				&& typeof (item as LaneRecord).repoRoot === "string",
			),
		);
	} catch {
		return [];
	}
}

export async function writeLedger(stateRoot: string, records: LaneRecord[]): Promise<void> {
	await mkdir(stateRoot, { recursive: true, mode: 0o700 });
	const target = ledgerPath(stateRoot);
	const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, target);
}

export async function upsertLane(stateRoot: string, record: LaneRecord): Promise<LaneRecord[]> {
	const records = await readLedger(stateRoot);
	const next = records.filter(r => r.id !== record.id && r.checkoutName !== record.checkoutName);
	next.push(record);
	await writeLedger(stateRoot, next);
	return next;
}

export async function removeLaneByCheckout(stateRoot: string, checkoutName: string): Promise<LaneRecord | undefined> {
	const records = await readLedger(stateRoot);
	const removed = records.find(r => r.checkoutName === checkoutName);
	if (!removed) return undefined;
	await writeLedger(stateRoot, records.filter(r => r.checkoutName !== checkoutName));
	if (removed.promptFile) {
		await unlink(removed.promptFile).catch(() => {});
	}
	return removed;
}

export async function writePromptFile(stateRoot: string, id: string, prompt: string): Promise<string> {
	const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "");
	if (!safeId) throw new Error("Invalid lane id for prompt file.");
	const dir = promptsDir(stateRoot);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const filePath = path.join(dir, `${safeId}.md`);
	await writeFile(filePath, `${prompt}\n`, { mode: 0o600 });
	return filePath;
}

export async function sweepStalePrompts(stateRoot: string, activeRecords: LaneRecord[], nowMs = Date.now()): Promise<void> {
	const dir = promptsDir(stateRoot);
	const referenced = new Set(activeRecords.map(r => r.promptFile).filter(Boolean));
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry);
		if (referenced.has(full)) continue;
		try {
			const st = await stat(full);
			if (nowMs - st.mtimeMs > PROMPT_MAX_AGE_MS) {
				await rm(full, { force: true });
			}
		} catch {
			// Ignore race on concurrent cleanup.
		}
	}
}
