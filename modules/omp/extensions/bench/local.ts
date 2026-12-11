import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { measurement } from "./evidence";
import { resolveRef, type Repo } from "./history";
import { readInput } from "./table";

// Deliberately outside the checkout. A new branch must never install an auto-runner.
export interface Recipe { files: string[]; runner: string; fingerprint: string }
export interface Snapshot { files: Map<string, Buffer>; digest: string; revision: string }

export async function recipe(repo: Repo): Promise<Recipe | undefined> {
	const config = join(repo.dir, "inputs.json");
	const runner = join(repo.dir, "measure");
	const stat = await lstat(config).catch((e: NodeJS.ErrnoException) => {
		if (e.code !== "ENOENT") throw e;
	});
	if (!stat) return;
	const script = await lstat(runner);
	const folder = await lstat(repo.dir);
	if (!folder.isDirectory() || !script.isFile() || !stat.isFile() || !(script.mode & 0o100) || script.size > 1024 * 1024 ||
		[folder, stat, script].some(s => s.uid !== process.getuid?.() || (s.mode & 0o022) !== 0)) {
		throw new Error("Bench setup requires a private, user-owned directory, inputs.json and executable measure.");
	}
	const files: unknown = JSON.parse(await readInput(config));
	if (!Array.isArray(files) || !files.length || files.length > 64 || files.some(file => typeof file !== "string" ||
		!/^[-\w./+@ ]{1,256}$/.test(file) || file.split("/").some(p => !p || p.startsWith(".")) || /(?:credential|secret|password|\.pem$|\.key$)/i.test(file))) {
		throw new Error("inputs.json must list 1–64 relative, non-sensitive source files. No hidden paths or traversal.");
	}
	const fingerprint = createHash("sha256").update(JSON.stringify(files)).update(await readFile(runner)).digest("hex");
	return { files, runner, fingerprint };
}

export async function snapshot(repo: Repo, spec: Recipe): Promise<Snapshot> {
	const files = new Map<string, Buffer>();
	const hash = createHash("sha256");
	const root = await realpath(repo.root);
	let remaining = 4 * 1024 * 1024;
	for (const file of spec.files) {
		const path = resolve(root, file);
		const stat = await lstat(path);
		if (!stat.isFile() || stat.size > remaining || await realpath(path) !== path) throw new Error("Bench inputs must be ordinary source files totaling at most 4 MiB, without symlinks.");
		const bytes = await readFile(path);
		remaining -= bytes.length;
		hash.update(`${file}\0${bytes.length}:`).update(bytes);
		files.set(file, bytes);
	}
	const digest = hash.digest("hex").slice(0, 12);
	const head = await resolveRef(repo, "HEAD");
	const { stdout } = await promisify(execFile)("git", ["--literal-pathspecs", "ls-tree", "-rz", head, "--", ...files.keys()], { cwd: repo.root });
	const blobs = new Map(stdout.split("\0").filter(Boolean).map(line => {
		const [metadata, path] = line.split("\t");
		return [path, metadata.split(" ")[2]] as const;
	}));
	const exact = [...files].every(([path, bytes]) => createHash(head.length === 40 ? "sha1" : "sha256")
		.update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === blobs.get(path));
	return { files, revision: exact ? head : `${head}+${digest}`, digest };
}

// The runner is trusted, but the inputs may contain code from a different branch.
// Grant access to the runner and system runtimes, never to the checkout or host network.
const profile = `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read file-read-metadata file-map-executable)
(allow file-read* (literal "/") (subpath "/System") (subpath "/bin") (subpath "/usr")
  (subpath "/opt/homebrew") (literal "/dev/urandom") (literal "/dev/random")
  (literal (param "RUNNER")))
(allow file-read* file-write* (literal "/dev/null") (subpath (param "WORK")))`;

function sandbox(runner: string, cwd: string): [string, string[]] {
	if (process.platform === "darwin") return ["/usr/bin/sandbox-exec", [
		"-D", `WORK=${cwd}`, "-D", `RUNNER=${runner}`, "-p", profile, runner,
	]];
	if (process.platform === "linux") return ["/usr/bin/bwrap", [
		"--unshare-all", "--die-with-parent", "--cap-drop", "ALL",
		"--ro-bind", "/usr", "/usr", "--ro-bind-try", "/bin", "/bin",
		"--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
		"--ro-bind", runner, "/measure", "--bind", cwd, cwd, "--chdir", cwd, "/measure",
	]];
	throw new Error("No supported benchmark sandbox on this system.");
}

async function execute(runner: string, cwd: string): Promise<string> {
	const [program, args] = sandbox(await realpath(runner), cwd);
	const unavailable = () => new Error(`Cannot start ${program}; no unsandboxed measurements allowed.`);
	await access(program).catch(() => { throw unavailable(); });
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"], env: {
		PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: cwd, TMPDIR: cwd, LANG: "C", CI: "1",
		XDG_CONFIG_HOME: join(cwd, ".config"), XDG_DATA_HOME: join(cwd, ".data"), XDG_STATE_HOME: join(cwd, ".state"),
		XDG_CACHE_HOME: join(cwd, ".cache"), MISE_DATA_DIR: join(cwd, ".mise"),
	} });
	let text = "";
	function stop(reason: string) {
		if (child.pid) {
			try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
		}
		reject(new Error(reason));
	}
	const timer = setTimeout(() => stop("Local benchmark exceeded three seconds."), 3000);
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", chunk => {
		text += chunk;
		if (text.length > 512 * 1024) stop("Benchmark result exceeded 512 KiB.");
	});
	child.once("error", () => { clearTimeout(timer); reject(unavailable()); });
	child.once("close", (code, signal) => {
		clearTimeout(timer);
		if (code === 0) resolve(text);
		else reject(new Error(`Benchmark sandbox or measure failed (${signal ?? `exit ${code}`}); no result retained.`));
	});
	return promise;
}

export async function measure(spec: Recipe, source: Snapshot) {
	const dir = await mkdtemp(join(tmpdir(), "omp-bench-"));
	try {
		for (const [file, bytes] of source.files) {
			const target = join(dir, file);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, bytes, { mode: 0o600 });
		}
		const result = await execute(spec.runner, await realpath(dir));
		let data;
		try { data = JSON.parse(result); } catch { throw new Error("Local measure must print only measurement JSON."); }
		return measurement(data);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
