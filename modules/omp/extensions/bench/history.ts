import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { measurement } from "./evidence";
import { readInput } from "./table";
import type { Run } from "./types";

const exec = promisify(execFile);
export interface Repo { root: string; dir: string }

export async function repository(cwd: string): Promise<Repo | undefined> {
	const result = await exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { cwd }).catch(() => undefined);
	if (!result) return;
	const [root, common] = result.stdout.trimEnd().split("\n");
	const key = createHash("sha256").update(await realpath(common)).digest("hex").slice(0, 24);
	const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return { root, dir: join(state, "omp", "bench", key) };
}

export async function resolveRef(repo: Repo, ref: string) {
	const { stdout } = await exec("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repo.root });
	return stdout.trim();
}

const idPattern = /^[0-9a-z]{8,12}-[0-9a-f]{10}$/;
const revisionPattern = /^(?:unversioned|[0-9a-f]{7,64}(?:\+[0-9a-f]{12})?)$/;
export async function saveRun(repo: Repo, data: unknown, revision = "unversioned"): Promise<Run> {
	if (typeof revision !== "string" || !revisionPattern.test(revision)) throw new Error("Use the measured Git SHA, or omit revision for unversioned data.");
	const measured = measurement(data);
	const now = new Date();
	const id = `${now.getTime().toString(36)}-${randomBytes(5).toString("hex")}`;
	const run = { ...measured, id, at: now.toISOString(), revision };
	await mkdir(repo.dir, { recursive: true, mode: 0o700 });
	const target = join(repo.dir, id);
	await writeFile(`${target}.tmp`, JSON.stringify(run), { flag: "wx", mode: 0o600 });
	await rename(`${target}.tmp`, `${target}.json`);
	return run;
}

export async function history(repo: Repo): Promise<Run[]> {
	const names = await readdir(repo.dir).catch((e: NodeJS.ErrnoException) => {
		if (e.code === "ENOENT") return [];
		throw e;
	});
	const ids = names.filter(n => n.endsWith(".json") && idPattern.test(n.slice(0, -5))).sort().reverse();
	const runs: Run[] = [];
	for (const file of ids.slice(0, 100)) {
		const r = JSON.parse(await readInput(join(repo.dir, file)));
		if (r?.id !== file.slice(0, -5) || typeof r.revision !== "string" || !revisionPattern.test(r.revision) || typeof r.at !== "string" || !Number.isFinite(Date.parse(r.at))) {
			throw new Error(`Invalid measurement metadata in ${file}.`);
		}
		runs.push({ ...measurement(r), id: r.id, revision: r.revision, at: new Date(r.at).toISOString() });
	}
	return runs.sort((a, b) => b.at.localeCompare(a.at));
}

export async function lookup(repo: Repo, runs: Run[], selector: string, suite?: string): Promise<Run> {
	const selected = selector === "last" ? runs[0] : runs.find(r => r.id === selector);
	if (selected) return selected;
	if (selector && selector !== "last") {
		const ref = await resolveRef(repo, selector).catch(() => undefined);
		const match = ref && runs.find(r => (!suite || r.suite === suite) && ref.startsWith(r.revision));
		if (match) return match;
	}
	throw new Error("No matching recorded run for that ID or revision. Use /bench history. Nothing was rerun.");
}
