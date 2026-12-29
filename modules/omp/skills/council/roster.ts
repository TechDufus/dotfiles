import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const CABINET_NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const MEMBER_NAME = /^(?:omp(?:-[a-z0-9]+)*|agy)$/;

export function nonEmpty(value: string | null | undefined): string | undefined {
	return value === undefined || value === null || value === "" ? undefined : value;
}

export function nonEmptyList(value: string[] | null | undefined): string[] | undefined {
	return value && value.length > 0 ? value : undefined;
}

// A profile with its own roster also supplies the reviewers' logins. Other
// profiles, such as qwen, use the default roster and logins.
export function councilProfile(home: string): string | undefined {
	const profile = process.env.OMP_PROFILE?.trim();
	if (!profile || !PROFILE_NAME.test(profile)) return undefined;
	return existsSync(join(home, ".omp", "profiles", profile, "agent", "cabinets.yml")) ? profile : undefined;
}

async function readRoster() {
	const home = process.env.HOME;
	if (!home || !isAbsolute(home)) throw new Error("Cannot locate cabinets.yml: HOME must be absolute.");
	const profile = councilProfile(home);
	const path = [".omp", ...(profile ? ["profiles", profile] : []), "agent", "cabinets.yml"];
	const SOURCE = `~/${path.join("/")}`;
	let data: unknown;
	try {
		data = Bun.YAML.parse(await readFile(join(home, ...path), "utf8"));
	} catch {
		throw new Error(`Cannot read or parse ${SOURCE}.`);
	}
	if (
		!data || typeof data !== "object" || Array.isArray(data)
		|| Object.keys(data).length !== 2
		|| !("default" in data) || typeof data.default !== "string"
		|| !("cabinets" in data) || !data.cabinets || typeof data.cabinets !== "object" || Array.isArray(data.cabinets)
	) {
		throw new Error(`${SOURCE} must contain a default name and a cabinets mapping.`);
	}
	const cabinets = new Map<string, string[]>();
	for (const [name, members] of Object.entries(data.cabinets)) {
		if (name.trim() !== name || !CABINET_NAME.test(name) || !Array.isArray(members) || !members.length ||
			!members.every(m => typeof m === "string" && m.trim() === m && MEMBER_NAME.test(m)) || new Set(members).size !== members.length) {
			throw new Error(`Invalid cabinet in ${SOURCE}: expected a name and unique omp, omp-*, or agy commands.`);
		}
		cabinets.set(name, members);
	}
	if (!cabinets.has(data.default)) throw new Error(`The default in ${SOURCE} must name a cabinet.`);
	return { cabinets, defaultName: data.default };
}

export async function rosterText(): Promise<string> {
	const { cabinets, defaultName } = await readRoster();
	return ["Council roster:", ...Array.from(cabinets, ([name, members]) =>
		`${name}${name === defaultName ? " (default)" : ""}: ${members.join(", ")}`)].join("\n");
}

export async function selectMembers(cabinet?: string | null, members?: string[] | null): Promise<string[]> {
	const { cabinets, defaultName } = await readRoster();
	const selectedCabinet = nonEmpty(cabinet);
	const selectedMembers = nonEmptyList(members);
	if (selectedMembers !== undefined) {
		const allowed = new Set(Array.from(cabinets.values()).flat());
		if (selectedCabinet !== undefined || new Set(selectedMembers).size !== selectedMembers.length || !selectedMembers.every(m => allowed.has(m))) {
			throw new Error("Choose a cabinet or a nonempty list of unique, rostered members, not both.");
		}
		return selectedMembers;
	}
	const selected = cabinets.get(selectedCabinet ?? defaultName);
	if (!selected) throw new Error("Unknown cabinet. Use /council list to see the current roster.");
	return selected;
}
