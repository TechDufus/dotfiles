import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep, win32 } from "node:path";

type Table = Record<string, unknown>;
type Report = (key: string, violation: string) => void;

const manifestName = /^mise(?:\..+)?\.toml$/;
const sourceLessModes = { absent: true, track: true, "track-local": true, fnox: true };
const permissionsOnlyKeys = { permissions: true, variants: true, depends: true, enabled: true };
const purposes = { work: true, personal: true };
const packagePrefixes: Readonly<Record<string, readonly string[]>> = {
  "mise.macos.toml": ["brew:", "brew-cask:"],
  "mise.linux.toml": ["pacman:"],
  "mise.omarchy.toml": ["pacman:"],
};

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function needsSource(entry: Table): boolean {
  if (typeof entry.mode === "string") return !Object.hasOwn(sourceLessModes, entry.mode);
  if ("block" in entry || "line" in entry || "content" in entry) return false;
  return !("permissions" in entry && Object.keys(entry).every(key => Object.hasOwn(permissionsOnlyKeys, key)));
}

function checkDotfiles(value: unknown, dir: string, checkout: string, report: Report) {
  if (value === undefined) return;
  if (!isTable(value)) {
    report("[dotfiles]", "expected a table");
    return;
  }
  for (const [target, entry] of Object.entries(value)) {
    if (isTable(entry) && !needsSource(entry)) continue;
    const source = isTable(entry) ? entry.source : entry;
    if (typeof source !== "string" || !source.trim() || win32.isAbsolute(source) || /^~[/\\]/.test(source)) {
      report(target, "expected an explicit nonempty relative source");
      continue;
    }
    let real: string;
    try {
      // Resolve through links before checking checkout containment.
      real = realpathSync.native(`${dir}${sep}${source}`);
    } catch {
      report(target, "source is missing or cannot be resolved");
      continue;
    }
    const fromCheckout = relative(checkout, real);
    if (fromCheckout === ".." || fromCheckout.startsWith(`..${sep}`)) {
      report(target, "source resolves outside the checkout");
    }
  }
}

function checkPackages(value: unknown, name: string, report: Report) {
  if (value === undefined) return;
  if (!isTable(value)) {
    report("[bootstrap.packages]", "expected a table");
    return;
  }
  const prefixes = packagePrefixes[name];
  for (const [key, options] of Object.entries(value)) {
    if (!prefixes?.some(prefix => key.startsWith(prefix))) {
      report(key, prefixes ? `expected native package prefix ${prefixes.join(" or ")}` : "native packages belong in a platform manifest");
    }
    if (isTable(options) && "env" in options) {
      const env = options.env;
      const valid = Array.isArray(env)
        ? env.length > 0 && env.every(value => typeof value === "string" && Object.hasOwn(purposes, value))
        : typeof env === "string" && Object.hasOwn(purposes, env);
      if (!valid) report(key, 'env must be "work", "personal", or a nonempty list of those values');
    }
  }
}

function main(args: string[]): number {
  if (args.length > 1) {
    console.error("check-manifests.ts: modules-dir: expected at most one path");
    return 1;
  }
  const input = args[0] ?? resolve(import.meta.dir, "..");
  let modules: string;
  let dirs: string[];
  try {
    modules = realpathSync.native(input);
    dirs = readdirSync(modules, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  } catch {
    console.error(`${input}: modules-dir: expected a readable directory`);
    return 1;
  }

  const checkout = dirname(modules);
  let failed = false;
  const reportAt = (path: string): Report => (key, violation) => {
    console.error(`${relative(checkout, path)}: ${key}: ${violation}`);
    failed = true;
  };
  for (const module of dirs) {
    const dir = join(modules, module);
    let files: string[];
    try {
      files = readdirSync(dir).sort();
    } catch {
      reportAt(dir)("module-dir", "cannot read directory");
      continue;
    }
    for (const name of files) {
      const path = join(dir, name);
      if (name.toLowerCase() === "readme.md") {
        reportAt(path)("README.md", "place operator documentation outside the module root");
      }
      if (!manifestName.test(name)) continue;
      const report = reportAt(path);
      let manifest: Table;
      try {
        manifest = Bun.TOML.parse(readFileSync(path, "utf8")) as Table;
      } catch {
        report("TOML", "cannot read or parse manifest");
        continue;
      }
      checkDotfiles(manifest.dotfiles, dir, checkout, report);
      checkPackages(isTable(manifest.bootstrap) ? manifest.bootstrap.packages : undefined, name, report);
    }
  }
  return failed ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
