import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function gitRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === dirname(dir)) return undefined;
  }
}

export function searchPath(...roots: [string, ...string[]]): string[] {
  const paths = new Set<string>();
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    try {
      const dir = realpathSync(entry);
      if (!roots.some(root => within(dir, root))) paths.add(dir);
    } catch {
      // Stale PATH entry.
    }
  }
  return [...paths];
}

export function executable(path: string): string | undefined {
  try {
    const target = realpathSync(path);
    if (!statSync(target).isFile()) return undefined;
    accessSync(target, constants.X_OK);
    return target;
  } catch {
    return undefined;
  }
}

export function findOnPath(name: string, paths: string[], ...roots: [string, ...string[]]): string | undefined {
  for (const dir of paths) {
    const path = join(dir, name);
    const target = executable(path);
    if (target && !roots.some(root => within(target, root))) return path;
  }
  return undefined;
}
