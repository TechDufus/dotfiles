import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { OBJECT_ID, readReviewSource, searchReviewSource } from "./source-git";

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const [git, repo, head, rawPatch, rawDiscussion] = process.argv.slice(2);
const patch = rawPatch || undefined;
const discussion = rawDiscussion || undefined;
if (![git, repo].every(value => value && isAbsolute(value)) || !OBJECT_ID.test(head)
    || (patch !== undefined && !isAbsolute(patch))
    || (discussion !== undefined && !isAbsolute(discussion))) process.exit(1);
const source = { git, repo, head, patch, discussion };
const inputs = [...(patch ? ["patch"] : []), ...(discussion ? ["discussion"] : [])];
const readProperties: Record<string, unknown> = {
  path: { type: "string" },
  start: { type: "integer", minimum: 1 },
  end: { type: "integer", minimum: 1 },
  ...(inputs.length ? { input: { type: "string", enum: inputs }, offset: { type: "integer", minimum: 0 } } : {}),
};
const tools = [
  {
    name: "read_review_source",
    description: inputs.length
      ? "Read a tracked file by repo-relative path and inclusive line range, or a frozen review input by name and byte offset (default 0; use nextOffset to continue)."
      : "Read a tracked file at the pinned head by repo-relative path and inclusive line range.",
    inputSchema: { type: "object", properties: readProperties, additionalProperties: false },
    annotations,
  },
  {
    name: "search_review_source",
    description: "Find up to 30 literal text matches in tracked files at the pinned head. Optionally restrict to a repo-relative file or directory. Returns paths and line numbers; refine the query or path if truncated.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, path: { type: "string" } }, required: ["query"], additionalProperties: false },
    annotations,
  },
];

const handlers = { read_review_source: readReviewSource, search_review_source: searchReviewSource };

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.length > 32 * 1024) continue;
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (request?.jsonrpc !== "2.0" || (typeof request.id !== "number" && typeof request.id !== "string")) continue;
  const { id, method, params } = request;
  let result: unknown;
  let error: { code: number; message: string } | undefined;
  switch (method) {
    case "initialize":
      result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "council_source", version: "1" } };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = { tools };
      break;
    case "tools/call": {
      const definition = tools.find(tool => tool.name === params?.name);
      if (!definition) {
        error = { code: -32602, message: "Unknown review tool." };
        break;
      }
      const args = params.arguments;
      try {
        if (!args || typeof args !== "object" || Array.isArray(args)
            || Object.keys(args).some(key => !Object.hasOwn(definition.inputSchema.properties, key))) {
          throw new Error("Invalid review tool arguments.");
        }
        const value = await handlers[definition.name as keyof typeof handlers](source, args);
        result = { content: [{ type: "text", text: JSON.stringify(value) }] };
      } catch (cause) {
        const text = cause instanceof Error && !("code" in cause) ? cause.message : "Could not read the frozen review input.";
        result = { isError: true, content: [{ type: "text", text }] };
      }
      break;
    }
    default:
      error = { code: -32601, message: "Method not supported." };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) })}\n`);
}
