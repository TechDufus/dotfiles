import { constants } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-ai";
import { type ExtensionAPI, type ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { getActiveProfile, getAgentDir, getProfileRootDir, resolveProfileEnv } from "@oh-my-pi/pi-utils";

const COMMAND = "model-inspect";
const LOCAL = "omp-local";
const WORK = "ompw";
const BUILTIN_ROLES = [
	"default", "smol", "slow", "vision", "plan", "commit", "tiny", "memory", "task", "advisor", "widget",
	"image", "web", "speech", "dictation", "judge",
];
const ROLE_ENV = { smol: "PI_SMOL_MODEL", slow: "PI_SLOW_MODEL", plan: "PI_PLAN_MODEL" } as const;
const ROLE_NAME = /^[a-z0-9_.-]{1,80}$/i;
const EFFORT_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max|auto|inherit)$/i;

type Roles = ReadonlyMap<string, string>;
type Scope = { settings: Settings; roles: Roles };

async function installedOverlays(name: string, home: string): Promise<string[] | string> {
	const path = join(home, ".local", "bin", name);
	let text: string;
	try {
		await access(path, constants.X_OK);
		text = await readFile(path, "utf8");
	} catch {
		return "unavailable: managed executable is missing or unreadable";
	}
	// Recognize the managed wrappers without executing shell or expanding arbitrary variables.
	const wrapper = /^#!\/bin\/sh\nexec omp((?: --config "\$\{HOME\}\/\.omp\/agent\/overlays\/[a-z0-9_-]+\.yml")+) "\$@"$/;
	const args = wrapper.exec(text.replace(/\r\n/g, "\n").replace(/\\\n/g, "").replace(/[\t ]+/g, " ").trim())?.[1];
	if (!args) return "unavailable: installed wrapper is not a recognized managed launcher";
	return Array.from(args.matchAll(/"\$\{HOME\}([^"]+)"/g), ([, path]) => join(home, path));
}

async function managedLaunchers(): Promise<string[]> {
	// mise's symlink-each links the leaf file, not its parent directory.
	const dir = dirname(await realpath(import.meta.path));
	return (await readdir(join(dir, "../../bin"))).filter(name => /^omp-[a-z0-9-]+$/.test(name)).sort();
}

function agentDir(profile: string | undefined): string {
	if (profile === getActiveProfile()) return getAgentDir();
	if (!profile && process.env.PI_CODING_AGENT_DIR) return process.env.PI_CODING_AGENT_DIR;
	return join(getProfileRootDir(profile), "agent");
}

async function scope(cwd: string, dir: string, configFiles: string[], local = false): Promise<Scope> {
	const modelRoles = local ? {} : Object.fromEntries(Object.entries(ROLE_ENV).flatMap(([role, variable]) => {
		const selector = process.env[variable];
		return selector ? [[role, selector]] : [];
	}));
	const settings = await Settings.loadReadOnly({ cwd, agentDir: dir, configFiles, overrides: { modelRoles } });
	return { settings, roles: new Map(Object.entries(settings.getModelRoles())) };
}

function implicitAlias(role: string, roles: Roles): string | undefined {
	switch (role) {
		case "tiny":
		case "widget": return "smol";
		case "memory": return "tiny";
		case "smol":
		case "slow": return roles.has("default") ? "default" : undefined;
		case "advisor": return roles.has("slow") ? "slow" : undefined;
	}
}

function safeSelector(spec: string): boolean {
	return spec.length <= 512 && /^[a-z0-9_@*][a-z0-9_.+@*/,: -]*$/i.test(spec) && !spec.includes("://");
}

function check(selector: string, roles: Roles, catalog: ModelRegistry | undefined, seen: ReadonlySet<string>): string | undefined {
	const model = selector.replace(EFFORT_SUFFIX, "");
	const alias = model === "*" ? "default" : model.startsWith("@") ? model.slice(1) : undefined;
	if (alias !== undefined) {
		if (seen.has(alias)) return `alias cycle at @${alias}`;
		const target = roles.get(alias);
		if (!target) {
			if (!BUILTIN_ROLES.includes(alias)) return `missing role @${alias}`;
			const inherited = implicitAlias(alias, roles);
			return inherited ? check(`@${inherited}`, roles, catalog, new Set([...seen, alias])) : undefined;
		}
		return safeSelector(target) ? checkList(target, roles, catalog, new Set([...seen, alias])) : "referenced role has unsupported selector syntax";
	}

	const slash = selector.indexOf("/");
	if (slash < 0) return "bare/fuzzy selector not verified offline";
	const provider = selector.slice(0, slash);
	const id = selector.slice(slash + 1);
	if (catalog?.find(provider, id) ?? getBundledModel(provider, id)) return undefined;
	const unqualified = model.slice(slash + 1);
	if (unqualified !== id && (catalog?.find(provider, unqualified) ?? getBundledModel(provider, unqualified))) return undefined;
	if (unqualified.includes("@")) return "routed selector not verified offline";
	return `missing from offline catalog: ${model}`;
}

function checkList(spec: string, roles: Roles, catalog: ModelRegistry | undefined, seen: ReadonlySet<string>): string | undefined {
	const issues = spec.split(",").map(part => check(part.trim(), roles, catalog, seen)).filter(issue => issue !== undefined);
	return issues.length > 0 ? [...new Set(issues)].join("; ") : undefined;
}

function report(name: string, profile: string | undefined, resolved: Scope, base: Scope, catalog?: ModelRegistry): string {
	const { settings, roles } = resolved;
	const fileLabels = settings.getConfigFiles().map(path => {
		const file = basename(path);
		return /^[a-z0-9_.-]{1,100}$/i.test(file) ? file : "[overlay file]";
	});
	const lines = [`${name} (${profile ?? "default"} profile; ${catalog ? "session + bundled" : "bundled only"} catalog)`];
	if (fileLabels.length) lines.push(`  Overlays, last wins: ${fileLabels.join(" → ")}`);
	const defaults: string[] = [];
	for (const role of new Set([...BUILTIN_ROLES, ...roles.keys(), ...base.roles.keys()])) {
		if (!ROLE_NAME.test(role)) continue;
		if (name === LOCAL && role === "default") {
			lines.push("  default: moriarty/<discovered at launch>");
			continue;
		}
		const selector = roles.get(role);
		const source = settings.getModelRoleProvenance(role);
		if (!selector && source === "default") {
			const alias = implicitAlias(role, roles);
			if (alias) lines.push(`  ${role}: @${alias} [OMP default]`);
			else if (BUILTIN_ROLES.includes(role)) defaults.push(role);
			continue;
		}
		const origin = source === "runtime" ? `environment ${ROLE_ENV[role as keyof typeof ROLE_ENV]}`
			: source === "overlay" ? (!selector ? "overlay cleared" : resolved !== base && base.roles.get(role) === selector ? "overlay; same as launcher base" : "overlay override")
			: `${source}${resolved !== base ? "; inherited" : ""}`;
		if (!selector) {
			const alias = implicitAlias(role, roles);
			const fallback = alias ? `@${alias} (OMP default)` : BUILTIN_ROLES.includes(role) ? "OMP default" : "unassigned";
			lines.push(`  ${role}: ${fallback} [${origin}]`);
			continue;
		}
		if (!safeSelector(selector)) {
			lines.push(`  ${role}: [unsupported selector syntax; ${origin}]`);
			continue;
		}
		const issue = checkList(selector, roles, catalog, new Set([role]));
		lines.push(`  ${role}: ${selector} [${origin}${issue ? `; ${issue}` : ""}]`);
	}
	if (defaults.length) lines.push(`  OMP defaults (launch-dependent): ${defaults.join(", ")}`);
	return lines.join("\n");
}

export default function modelInspect(pi: ExtensionAPI): void {
	pi.registerCommand(COMMAND, {
		description: "Compare managed launchers' OMP model roles offline: /model-inspect [launcher]",
		handler: async (args, ctx) => {
			const selected = args.trim();
			let managed: string[];
			try {
				managed = await managedLaunchers();
			} catch {
				ctx.ui.notify("Managed OMP launcher inventory is unavailable.", "warning");
				return;
			}
			const launchers = ["omp", ...managed, WORK, LOCAL];
			if (selected && !launchers.includes(selected)) {
				ctx.ui.notify(`Usage: /${COMMAND} [launcher]\nLaunchers: ${launchers.join(", ")}`, "warning");
				return;
			}
			const home = homedir();
			const baseScopes = new Map<string, Promise<Scope>>();
			const reports = await Promise.all((selected ? [selected] : launchers).map(async name => {
				try {
					let overlays: string[] = [];
					if (name === LOCAL) {
						const models = join(home, ".omp", "profiles", "local", "agent", "models.yml");
						if (!(await stat(models).catch(() => undefined))?.isFile()) return `${name}: unavailable (local profile is not installed)`;
						overlays = [join(dirname(models), "config.yml")];
					} else if (name === WORK) {
						const workOverlay = join(home, ".omp", "profiles", "work", "agent", "work.yml");
						if (!(await stat(workOverlay).catch(() => undefined))?.isFile()) return `${name}: unavailable (work profile is not installed)`;
						overlays = [workOverlay];
					} else if (name !== "omp") {
						const installed = await installedOverlays(name, home);
						if (typeof installed === "string") return `${name}: ${installed}`;
						overlays = installed;
					}
					const profile = name === LOCAL ? "local" : name === WORK ? "work" : resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE);
					const dir = agentDir(profile);
					let baseline = baseScopes.get(dir);
					if (!baseline) {
						baseline = scope(ctx.cwd, dir, []);
						baseScopes.set(dir, baseline);
					}
					const base = await baseline;
					const resolved = overlays.length ? await scope(ctx.cwd, dir, overlays, name === LOCAL) : base;
					const catalog = normalize(dir) === normalize(getAgentDir()) ? ctx.modelRegistry : undefined;
					return report(name, profile, resolved, base, catalog);
				} catch (error) {
					const missing = error instanceof Error && error.message.match(/^Config overlay not found: (.+)$/)?.[1];
					const file = missing && basename(missing);
					return file && /^[a-z0-9_.-]{1,100}$/i.test(file)
						? `${name}: unavailable (missing overlay ${file})`
						: `${name}: unavailable (OMP could not resolve its config; check the profile and overlay files)`;
				}
			}));
			ctx.ui.notify([
				"OMP model roles for a fresh launch in this directory and environment (no extra CLI flags or session overrides).",
				...reports,
				"Catalog checks do not verify authentication or launch availability. Bundled-only checks omit that profile’s local models; provider discovery is not run.",
			].join("\n\n"), "info");
		},
	});
}
