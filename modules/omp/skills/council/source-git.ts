import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

export const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const gitEnvironment = {
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
};

const TEXT_BYTES = 16 * 1024;
const BLOB_BYTES = 2 * 1024 * 1024;
const SEARCH_BYTES = 128 * 1024;
const MATCH_LIMIT = 30;
const LINE_LIMIT = 200;

function sourcePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 4096 && path.isWellFormed() && !/[\x00-\x1f\x7f\\]/.test(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== ".." && !/^\.git[. ]*$/i.test(part));
}

export interface PinnedSource {
  git: string;
  repo: string;
  head: string;
  patch?: string;
  discussion?: string;
}

async function git(source: PinnedSource, args: string[], limit: number) {
  const child = spawn(source.git, ["--no-pager", "--literal-pathspecs", "-C", source.repo, ...args], {
    env: { ...gitEnvironment, GIT_ALLOW_PROTOCOL: "" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const completion = Promise.withResolvers<number | null>();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 3000);
  let size = 0;
  let truncated = false;
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    if (truncated) return;
    const remaining = limit - size;
    if (chunk.length > remaining) {
      if (remaining) chunks.push(chunk.subarray(0, remaining));
      size = limit;
      truncated = true;
      child.kill("SIGKILL");
    } else {
      chunks.push(chunk);
      size += chunk.length;
    }
  });
  child.once("error", () => completion.resolve(null));
  child.once("close", completion.resolve);
  const code = await completion.promise;
  clearTimeout(timer);
  return { code, truncated, timedOut, bytes: Buffer.concat(chunks, size) };
}

export async function readReviewSource(source: PinnedSource, args: Record<string, unknown>) {
  if (args.input === "patch" || args.input === "discussion") {
    const path = source[args.input];
    if (!path) throw new Error(args.input === "patch" ? "There is no diff patch for this target." : "There is no PR discussion for this target.");
    const offset = args.offset ?? 0;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || args.path !== undefined || args.start !== undefined || args.end !== undefined) {
      throw new Error("For a frozen review input, supply only its name and an optional integer byte offset.");
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || offset > info.size) throw new Error("Offset is outside the frozen review input.");
      const limit = Math.min(info.size - offset, TEXT_BYTES + 1);
      const buffer = Buffer.allocUnsafe(limit);
      let total = 0;
      while (total < limit) {
        const { bytesRead } = await file.read(buffer, total, limit - total, offset + total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      let end = Math.min(total, TEXT_BYTES);
      if (end < total) {
        // Do not cut a UTF-8 sequence at an offset we return for the next page.
        while (end > TEXT_BYTES - 4 && (buffer[end] & 0xc0) === 0x80) end--;
      }
      const nextOffset = offset + end;
      return { input: args.input, offset, size: info.size, nextOffset: nextOffset < info.size ? nextOffset : null, text: buffer.toString("utf8", 0, end) };
    } finally {
      await file.close();
    }
  }
  const { path } = args;
  const start = args.start ?? 1;
  const end = args.end ?? (typeof start === "number" ? start + LINE_LIMIT - 1 : 0);
  if (args.input !== undefined || args.offset !== undefined || !sourcePath(path) || typeof start !== "number" || typeof end !== "number"
      || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start >= LINE_LIMIT) {
    throw new Error("Supply a repository-relative tracked path and an inclusive range of at most 200 positive line numbers.");
  }
  const entry = await git(source, ["ls-tree", "-z", "--full-tree", source.head, "--", path], 8 * 1024);
  const match = /^(100644|100755) blob ((?:[a-f0-9]{40}|[a-f0-9]{64}))\t([^\0]+)\0$/.exec(entry.bytes.toString("utf8"));
  if (entry.code !== 0 || !match || match[3] !== path) throw new Error("Path is not a tracked regular file in the pinned head.");
  const blob = await git(source, ["cat-file", "blob", match[2]], BLOB_BYTES);
  if (blob.truncated) throw new Error("File exceeds the 2 MiB source read limit.");
  if (blob.code !== 0) throw new Error("Could not read the pinned source file.");
  if (blob.bytes.includes(0)) throw new Error("Binary source files are not supported.");
  let cursor = 0;
  let line = 1;
  while (line < start && cursor < blob.bytes.length) {
    const newline = blob.bytes.indexOf(10, cursor);
    cursor = newline < 0 ? blob.bytes.length : newline + 1;
    line++;
  }
  if (cursor >= blob.bytes.length) return { path, start, lines: [], nextLine: null };
  const lines: string[] = [];
  let used = 0;
  while (line <= end && cursor < blob.bytes.length) {
    const newline = blob.bytes.indexOf(10, cursor);
    const after = newline < 0 ? blob.bytes.length : newline + 1;
    const length = after - cursor;
    if (used + length > TEXT_BYTES) {
      if (!lines.length) throw new Error("Requested source line exceeds the 16 KiB response limit; start at a different line.");
      break;
    }
    lines.push(blob.bytes.toString("utf8", cursor, newline < 0 ? after : after - 1));
    used += length;
    cursor = after;
    line++;
  }
  return { path, start, lines, nextLine: cursor < blob.bytes.length ? line : null };
}

export async function searchReviewSource(source: PinnedSource, { query, path }: Record<string, unknown>) {
  if (typeof query !== "string" || query.length === 0 || query.length > 512 || !query.isWellFormed() || /[\0\r\n]/.test(query)
      || (path !== undefined && !sourcePath(path))) {
    throw new Error("Supply a single-line literal query of at most 512 characters and optionally a repository-relative path.");
  }
  // Tree-mode grep reads blobs, not worktree files, and does not follow symlinks or gitlinks.
  // The immutable object prefix also makes names containing colons unambiguous.
  const prefix = `${source.head}:`;
  const result = await git(source, ["grep", "--threads=1", "--no-color", "--no-textconv", "--no-recurse-submodules",
    "--full-name", "-z", "-n", "-I", "-F", "-m", String(MATCH_LIMIT + 1), "-e", query, source.head, "--", ...(path ? [path as string] : [])], SEARCH_BYTES);
  if (!result.truncated && !result.timedOut && result.code !== 0 && result.code !== 1) throw new Error("Could not search the pinned source tree.");
  const matches: { path: string; line: number; text: string }[] = [];
  const bytes = result.bytes;
  let cursor = 0;
  while (matches.length < MATCH_LIMIT && cursor < bytes.length) {
    const nameEnd = bytes.indexOf(0, cursor);
    const lineEnd = nameEnd < 0 ? -1 : bytes.indexOf(0, nameEnd + 1);
    const next = lineEnd < 0 ? -1 : bytes.indexOf(10, lineEnd + 1);
    if (next < 0) break;
    const name = bytes.toString("utf8", cursor, nameEnd);
    const path = name.slice(prefix.length);
    if (name.startsWith(prefix) && sourcePath(path)) {
      const line = Number(bytes.toString("ascii", nameEnd + 1, lineEnd));
      const textEnd = Math.min(next, lineEnd + 1 + 500);
      const text = bytes.toString("utf8", lineEnd + 1, textEnd) + (textEnd < next ? "…" : "");
      matches.push({ path, line, text });
    }
    cursor = next + 1;
  }
  return { matches, truncated: result.truncated || result.timedOut || cursor < bytes.length };
}
