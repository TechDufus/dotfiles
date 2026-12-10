import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findOnPath, gitRoot, searchPath } from "./executables";
import { gitEnvironment, OBJECT_ID } from "./source-git";
import type { ResolvedTarget } from "./target";

export interface ReviewWorkspace {
  cwd: string;
  mcpConfig: string;
}

function command(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = execFile(file, args, { cwd, env, maxBuffer: 64 * 1024 }, (error, stdout) => {
    if (error) reject(new Error(`Could not ${file.endsWith("/ovnfs") ? "prepare or remove the council checkout" : "prepare its pinned Git tree"}.`));
    else resolve(stdout.trim());
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
  return promise;
}

export async function withReviewWorkspace<T>(
  { repo, head, discussion, roots }: Pick<ResolvedTarget, "repo" | "head" | "discussion" | "roots">, patchPath: string | undefined, signal: AbortSignal | undefined,
  run: (workspace: ReviewWorkspace) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  if (!isAbsolute(repo) || (patchPath !== undefined && !isAbsolute(patchPath)) || !OBJECT_ID.test(head)) {
    throw new Error("Council source browsing requires a private repository, an exact commit, and a valid frozen patch if supplied.");
  }
  const tempParent = realpathSync("/tmp");
  if (gitRoot(tempParent)) throw new Error("Cannot isolate the council checkout inside another Git working tree.");
  const launch = realpathSync(process.cwd());
  const root = gitRoot(launch) ?? launch;
  const paths = searchPath(root, ...roots);
  const ovnfs = findOnPath("ovnfs", paths, root, ...roots);
  const git = findOnPath("git", paths, root, ...roots);
  const bun = findOnPath("bun", paths, root, ...roots);
  const home = process.env.HOME;
  if (!git || !ovnfs || !bun || !home || !isAbsolute(home)) {
    throw new Error("Council source browsing requires Git, ovnfs and Bun on PATH outside the working tree, and an absolute HOME.");
  }
  const env = { HOME: home, PATH: paths.join(delimiter), LANG: "C.UTF-8" };
  const gitEnv = { ...gitEnvironment, PATH: env.PATH, GIT_ALLOW_PROTOCOL: "file" };
  const tempRoot = await mkdtemp(join(tempParent, "omp-council-source-"));
  const seed = join(tempRoot, "seed");
  const name = `council-${randomUUID()}`;
  let opened = false;
  let id: string | undefined;
  try {
    // Import immutable objects (not checkout contents or config) into an empty trusted Git seed.
    // The only root tree entry is source/, so project files cannot become startup config.
    const pinnedGit = (args: string[]) => command(git, ["-C", repo, ...args], tempRoot, gitEnv);
    const tree = await pinnedGit(["rev-parse", "--verify", `${head}^{tree}`]);
    if (!OBJECT_ID.test(tree)) throw new Error("Could not identify the pinned council source tree.");
    await command(git, ["init", "--quiet", "--template=", `--object-format=${head.length === 64 ? "sha256" : "sha1"}`, seed], tempRoot, gitEnv);
    const seedGit = (args: string[], input?: string) => command(git, ["-C", seed, ...args], tempRoot, gitEnv, input);
    await seedGit(["-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--no-write-fetch-head", repo, head]);
    const seedTree = await seedGit(["mktree"], `040000 tree ${tree}\tsource\n`);
    const seedHead = await seedGit(["-c", "user.name=Council", "-c", "user.email=council@localhost", "commit-tree", seedTree, "-m", "Council reviewer workspace"]);
    await seedGit(["update-ref", "HEAD", seedHead]);
    signal?.throwIfAborted();
    // Do not interrupt `new`: a request sent to the daemon may have created a checkout
    // even before the CLI returned. Record ownership, then observe cancellation.
    opened = true;
    const result = JSON.parse(await command(ovnfs, ["--json", "new", seed, "--rev", seedHead, "--name", name], tempRoot, env));
    const checkout = result.checkout;
    if (checkout?.name !== name || typeof checkout.id !== "string" || typeof checkout.path !== "string" || !isAbsolute(checkout.path)) {
      throw new Error("ovnfs did not return the owned council checkout.");
    }
    id = checkout.id;
    signal?.throwIfAborted();
    const cwd = await realpath(checkout.path);
    if (gitRoot(dirname(cwd))) throw new Error("The ovnfs council checkout is inside another Git working tree.");

    const bunConfig = join(tempRoot, "bunfig.toml");
    const mcpConfig = join(tempRoot, "source-mcp.json");
    await writeFile(bunConfig, "", { mode: 0o600 });
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: [{
      name: "council_source",
      command: bun,
      args: [
        "--no-env-file",
        `--config=${bunConfig}`,
        fileURLToPath(new URL("./source-mcp.ts", import.meta.url)),
        git,
        repo,
        head,
        ...(patchPath || discussion ? [patchPath ?? "", ...(discussion ? [discussion] : [])] : []),
      ],
      env: [],
    }] }), { mode: 0o600 });
    signal?.throwIfAborted();
    return await run({ cwd, mcpConfig });
  } finally {
    try {
      if (opened) await command(ovnfs, ["rm", name, ...(id ? ["--if-id", id] : [])], tempRoot, env);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
}
