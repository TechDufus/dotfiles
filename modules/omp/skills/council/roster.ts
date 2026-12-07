import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const source = "~/.omp/agent/cabinets.yml";
const cabinetName = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const memberName = /^omp(?:-[a-z0-9]+)*$/;

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readRoster() {
	const home = process.env.HOME;
	if (!home || !isAbsolute(home)) throw new Error(`Cannot locate ${source}: HOME must be absolute.`);
	let data: unknown;
	try {
		data = Bun.YAML.parse(await readFile(join(home, ".omp", "agent", "cabinets.yml"), "utf8"));
	} catch {
		throw new Error(`Cannot read or parse ${source}.`);
	}
	if (!record(data) || Object.keys(data).length !== 2 || typeof data.default !== "string" || !record(data.cabinets)) {
		throw new Error(`${source} must contain a default name and a cabinets mapping.`);
	}
	const cabinets = new Map<string, string[]>();
	for (const [name, members] of Object.entries(data.cabinets)) {
		if (name.trim() !== name || !cabinetName.test(name) || !Array.isArray(members) || !members.length ||
			!members.every(m => typeof m === "string" && m.trim() === m && memberName.test(m)) || new Set(members).size !== members.length) {
			throw new Error(`Invalid cabinet in ${source}: expected a name and unique omp or omp-* commands.`);
		}
		cabinets.set(name, members);
	}
	if (!cabinets.has(data.default)) throw new Error(`The default in ${source} must name a cabinet.`);
	return { cabinets, defaultName: data.default };
}

export async function rosterText(): Promise<string> {
	const { cabinets, defaultName } = await readRoster();
	return ["Council roster:", ...Array.from(cabinets, ([name, members]) =>
		`${name}${name === defaultName ? " (default)" : ""}: ${members.join(", ")}`)].join("\n");
}

export async function selectMembers(cabinet?: string | null, members?: string[] | null): Promise<string[]> {
	const { cabinets, defaultName } = await readRoster();
	const selectedCabinet = cabinet === null || cabinet === "" ? undefined : cabinet;
	const selectedMembers = members && members.length > 0 ? members : undefined;
	if (selectedMembers !== undefined) {
		const allowed = new Set(Array.from(cabinets.values()).flat());
		if (selectedCabinet !== undefined || new Set(selectedMembers).size !== selectedMembers.length || !selectedMembers.every(m => allowed.has(m))) {
			throw new Error("Choose a cabinet or a nonempty list of unique, rostered members, not both.");
		}
		return selectedMembers;
	}
	const selected = cabinets.get(selectedCabinet ?? defaultName);
	if (!selected) throw new Error("Unknown cabinet. Use /council to see the current roster.");
	return selected;
}
