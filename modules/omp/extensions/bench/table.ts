import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Cell, Table } from "./types";

const MAX_BYTES = 2 * 1024 * 1024;
export async function readInput(file: string): Promise<string> {
	const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("Choose a regular file up to 2 MiB.");
		const bytes = Buffer.alloc(stat.size);
		const { bytesRead } = await handle.read(bytes);
		if (bytesRead !== stat.size) throw new Error("File changed during read.");
		return bytes.toString("utf8").replace(/^\uFEFF/, "");
	} finally {
		await handle.close();
	}
}

// RFC 4180 quoting, including embedded newlines and doubled quote characters.
function delimited(text: string, separator: string) {
	const rows: string[][] = [];
	let row: string[] = [];
	let value = "";
	let quoted = false;
	let closed = false;
	for (let i = 0; i <= text.length; i++) {
		const c = text[i] ?? "\n";
		if (quoted) {
			if (c !== '"') value += c;
			else if (text[i + 1] === '"') { value += c; i++; }
			else { quoted = false; closed = true; }
		} else if (c === separator || c === "\n" || c === "\r") {
			row.push(value);
			if (row.length > 128) throw new Error("Limit tables to 128 columns.");
			if (c !== separator) {
				if (row.length > 1 || value !== "") rows.push(row);
				if (rows.length > 10001) throw new Error("Limit tables to 10,000 rows.");
				row = [];
				if (c === "\r" && text[i + 1] === "\n") i++;
			}
			value = "";
			closed = false;
		} else if (closed) throw new Error("Unexpected text after a quoted field.");
		else if (c === '"' && value === "") quoted = true;
		else value += c;
	}
	if (quoted) throw new Error("Unclosed quoted field.");
	return rows;
}

function cell(value: unknown): Cell {
	if (value == null) return null;
	if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
	if (typeof value !== "string") throw new Error("Use flat rows of strings, numbers, booleans or nulls.");
	if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(value) && Math.abs(Number(value)) <= Number.MAX_SAFE_INTEGER) return Number(value);
	return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}

export function table(input: unknown): Table {
	let data = input;
	if (typeof data === "string") {
		const text = data.replace(/^[\r\n]+|[\r\n]+$/g, "");
		if (!text || text.length > MAX_BYTES) throw new Error("Expected a nonempty table up to 2 MiB.");
		const first = text.split("\n", 1)[0];
		if (/^\s*[\[{]/.test(text)) data = JSON.parse(text);
		else if (first.includes("|") && /^.*\n\s*\|?\s*:?-{2,}:?\s*\|/.test(text)) {
			data = text.split(/\r?\n/).filter((_, i) => i !== 1).map(line => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(v => v.trim().replaceAll("\\|", "|")));
		} else data = delimited(text, first.includes("\t") ? "\t" : ",");
	}
	let headers: unknown[];
	let raw: unknown[];
	if (Array.isArray(data) && data.every(row => row && typeof row === "object" && !Array.isArray(row))) {
		const keys = new Set<string>();
		for (const row of data) for (const key of Object.keys(row)) keys.add(key);
		const names = [...keys];
		if (names.length > 128 || data.length > 10000) throw new Error("Limit tables to 128 columns and 10,000 rows.");
		headers = names;
		raw = data.map(row => names.map(key => Object.hasOwn(row, key) ? row[key] : null));
	} else if (Array.isArray(data) && Array.isArray(data[0])) {
		[headers, ...raw] = data;
	} else if (data && typeof data === "object" && !Array.isArray(data)) {
		const values: unknown[] = Object.values(data);
		if ("columns" in data && "rows" in data && Array.isArray(data.columns) && Array.isArray(data.rows)) {
			headers = data.columns;
			raw = data.rows;
		} else if (values.length && values.every(Array.isArray)) {
			const n = values[0].length;
			if (values.length > 128 || n > 10000 || values.some(v => v.length !== n)) throw new Error("Use equally sized columns within the table limits.");
			headers = Object.keys(data);
			raw = values[0].map((_, i) => values.map(v => v[i]));
		} else {
			headers = ["Key", "Value"];
			raw = Object.entries(data);
		}
	} else throw new Error("Expected JSON records or a table with a header row.");
	const columns = headers.map(h => String(cell(h) ?? "").trim());
	if (!columns.length || columns.length > 128 || columns.some(h => !h) || new Set(columns).size !== columns.length) throw new Error("Use 1–128 distinct, nonempty column names.");
	if (!raw.length || raw.length > 10000) throw new Error("Use 1–10,000 data rows.");
	const rows = raw.map((row, i) => {
		if (!Array.isArray(row) || row.length !== columns.length) throw new Error(`Row ${i + 1}: expected ${columns.length} fields.`);
		return row.map(cell);
	});
	return { columns, rows };
}
