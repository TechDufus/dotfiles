import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../check-manifests.ts");
let scratch: string | undefined;

afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function fixture() {
  const root = scratch = mkdtempSync(join(tmpdir(), "dotfiles-manifests-"));
  const modules = join(root, "checkout", "modules");
  const dir = join(modules, "app");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "local.txt"), "source fixture\n");
  return { root, modules, dir };
}

function scan(modules: string) {
  const result = Bun.spawnSync([process.execPath, script, modules], { stdout: "pipe", stderr: "pipe" });
  return { status: result.exitCode, stderr: result.stderr.toString() };
}

function dotfile(dir: string, entry: string) {
  writeFileSync(join(dir, "mise.toml"), `[dotfiles]\n"~/.target" = ${entry}\n`);
}

function rejects(modules: string, path: string, key: string) {
  const { status, stderr } = scan(modules);
  expect(status).toBe(1);
  expect(stderr).toContain(`${path}: ${key}:`);
}

test("accepts readable sources, links, sibling-relative sources and native source-less declarations", () => {
  const { modules, dir } = fixture();
  mkdirSync(join(dir, "hooks"));
  writeFileSync(join(dir, "hooks", "README.md"), "nested operator reference\n");
  mkdirSync(join(modules, "sibling"));
  writeFileSync(join(modules, "sibling", "shared.txt"), "shared fixture\n");
  symlinkSync("local.txt", join(dir, "link.txt"));
  writeFileSync(join(dir, "mise.toml"), `
[tools]
node = "latest"

[dotfiles]
"~/.local-file" = "local.txt"
"~/.linked-file" = { source = "link.txt", variants = [{ os = "macos" }] }
"~/.shared-file" = { source = "../sibling/shared.txt", mode = "copy", permissions = "0600" }
"~/.merged-secret" = { source = "local.txt", merge = true, permissions = "0600" }
"~/.obsolete" = { mode = "absent" }
"~/.track" = { mode = "track" }
"~/.track-local" = { mode = "track-local" }
"~/.fnox" = { mode = "fnox" }
"~/.mode-only" = { permissions = "0700", variants = [{ os = "macos" }], depends = ["setup"] }
"~/.inline" = { content = "", permissions = "0600" }
"~/.config/owned" = { block = "owned text" }
"~/.config/adjust" = { line = "one line" }
`);
  writeFileSync(join(dir, "mise.macos.toml"), `
[bootstrap.packages]
"brew:example" = "latest"
"brew-cask:discord" = { version = "latest", env = "personal" }
`);
  writeFileSync(join(dir, "mise.omarchy.toml"), `
[bootstrap.packages]
"pacman:discord" = { version = "latest", env = ["personal", "work"] }
`);
  expect(scan(modules)).toEqual({ status: 0, stderr: "" });
});

test.each([
  ["omitted source in explicit symlink", '{ mode = "symlink" }'],
  ["omitted source despite selectors", '{ variants = [{ os = "macos" }] }'],
  ["empty shorthand", '""'],
  ["missing source file", '"missing.txt"'],
  ["file-backed mode with permissions", '{ mode = "copy", permissions = "0600" }'],
  ["merge with permissions", '{ merge = true, permissions = "0600" }'],
])("rejects %s", (_label, entry) => {
  const { modules, dir } = fixture();
  dotfile(dir, entry);
  rejects(modules, "modules/app/mise.toml", "~/.target");
});

test("rejects an absolute source even when it exists inside the module", () => {
  const { modules, dir } = fixture();
  dotfile(dir, JSON.stringify(join(dir, "local.txt")));
  rejects(modules, "modules/app/mise.toml", "~/.target");
});

test.each(["~", "C:"])("rejects a %s-rooted source", prefix => {
  const { modules, dir } = fixture();
  mkdirSync(join(dir, prefix));
  writeFileSync(join(dir, prefix, "local.txt"), "fixture\n");
  dotfile(dir, JSON.stringify(`${prefix}/local.txt`));
  rejects(modules, "modules/app/mise.toml", "~/.target");
});

test.each([false, true])("rejects a source outside the checkout (via link: %s)", viaLink => {
  const { root, modules, dir } = fixture();
  writeFileSync(join(root, "outside.txt"), "fixture\n");
  if (viaLink) symlinkSync("../../../outside.txt", join(dir, "outside-link.txt"));
  dotfile(dir, viaLink ? '"outside-link.txt"' : '"../../../outside.txt"');
  rejects(modules, "modules/app/mise.toml", "~/.target");
});

test("rejects a broken source symlink", () => {
  const { modules, dir } = fixture();
  symlinkSync("missing.txt", join(dir, "broken.txt"));
  dotfile(dir, '"broken.txt"');
  rejects(modules, "modules/app/mise.toml", "~/.target");
});

test.each([
  ["mise.linux.toml", "brew:example", '"latest"'],
  ["mise.macos.toml", "pacman:example", '"latest"'],
  ["mise.toml", "brew-cask:discord", '"latest"'],
  ["mise.macos.toml", "example", '"latest"'],
  ["mise.linux.toml", "pacman:discord", '{ version = "latest", env = "omarchy" }'],
  ["mise.omarchy.toml", "pacman:discord", '{ version = "latest", env = ["personal", "typo"] }'],
  ["mise.macos.toml", "brew-cask:discord", '{ version = "latest", env = [] }'],
])("rejects invalid package policy in %s for %s", (manifest, key, value) => {
  const { modules, dir } = fixture();
  writeFileSync(join(dir, manifest), `[bootstrap.packages]\n"${key}" = ${value}\n`);
  rejects(modules, `modules/app/${manifest}`, key);
});

test("rejects a case-insensitive module-root README", () => {
  const { modules, dir } = fixture();
  writeFileSync(join(dir, "ReadMe.MD"), "module-root reference\n");
  rejects(modules, "modules/app/ReadMe.MD", "README.md");
});

test("reports an unreadable modules root or invalid TOML without silently accepting it", () => {
  const { modules, dir } = fixture();
  rejects(join(dir, "missing"), join(dir, "missing"), "modules-dir");
  writeFileSync(join(dir, "mise.macos.toml"), "[dotfiles\n");
  rejects(modules, "modules/app/mise.macos.toml", "TOML");
});
