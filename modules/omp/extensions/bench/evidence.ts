import type { Comparison, Confidence, Dashboard, Difference, GroupOutcome, Measurement, Metric, MetricGroup, Outcome, Run } from "./types";

// History is a numeric projection, never a copy of the input object or a tool log.
function label(value: unknown, unit = false): string {
	const pattern = unit ? /^[\w.%+:/-]{1,64}$/ : /^[\w.%+:-]{1,64}$/;
	if (typeof value !== "string" || !pattern.test(value) || /(?:^sk-|^gh[pousr]_|^github_pat_|^AKIA|^ASIA|^xox.-|^eyJ|password|secret|bearer|api[-_]?key)/i.test(value)) {
		throw new Error("Use short, non-sensitive measurement IDs (letters, digits, . _ : + % -); no free text.");
	}
	return value;
}

const metricKey = (m: Metric) => `${m.name}\0${m.scenario ?? ""}`;

export function measurement(data: unknown): Measurement {
	const m = data as Measurement;
	if (!Array.isArray(m?.metrics) || !m.metrics.length || m.metrics.length > 512) throw new Error("Expected 1–512 metrics.");
	const seen = new Set<string>();
	let total = 0;
	const metrics = m.metrics.map(item => {
		const name = label(item?.name);
		const scenario = item.scenario === undefined ? undefined : label(item.scenario);
		const unit = label(item.unit, true);
		const { direction, samples, minDelta } = item;
		if (direction !== "lower" && direction !== "higher") throw new Error(`${name}: declare whether lower or higher is better.`);
		if (!Array.isArray(samples) || !samples.length || samples.length > 1000 || !samples.every(n => Number.isFinite(n) && Math.abs(n) <= 1e100)) {
			throw new Error(`${name}: expected 1–1000 finite numeric samples.`);
		}
		if ((total += samples.length) > 20000) throw new Error("Limit one run to 20,000 samples.");
		if (minDelta !== undefined && (!Number.isFinite(minDelta) || minDelta < 0)) throw new Error(`${name}: invalid practical threshold.`);
		if (seen.has(metricKey(item))) throw new Error(`${name}: duplicate scenario. Group repeated observations under samples.`);
		seen.add(metricKey(item));
		return { name, scenario, unit, direction, samples, minDelta };
	});
	const tag = m.label === undefined ? undefined : label(m.label);
	return { suite: label(m.suite), dataset: label(m.dataset), environment: label(m.environment), ...(tag ? { label: tag } : {}), metrics };
}

export function median(samples: number[]): number {
	const sorted = samples.toSorted((a, b) => a - b);
	const n = sorted.length;
	return (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2;
}

function mean(samples: number[]): number {
	let sum = 0;
	for (const x of samples) sum += x;
	return sum / samples.length;
}

function range(samples: number[]): [number, number] {
	let lo = Infinity;
	let hi = -Infinity;
	for (const x of samples) {
		if (x < lo) lo = x;
		if (x > hi) hi = x;
	}
	return [lo, hi];
}

function isBinary(a: number[], b: number[], unit: string): boolean {
	const both = [...a, ...b];
	if (!both.length) return false;
	if (both.every(x => x === 0 || x === 1)) return true;
	return unit === "%" && both.every(x => x === 0 || x === 100);
}

// Two-sided Mann-Whitney U p-value with midrank tie correction and continuity correction.
export function mannWhitneyP(a: number[], b: number[]): number {
	const n1 = a.length;
	const n2 = b.length;
	if (n1 < 2 || n2 < 2) return 1;
	const combined = [...a.map(v => ({ v, g: 0 })), ...b.map(v => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
	let r1 = 0;
	let tieTerm = 0;
	for (let i = 0; i < combined.length; ) {
		let j = i + 1;
		while (j < combined.length && combined[j].v === combined[i].v) j++;
		const avgRank = (i + j + 1) / 2;
		for (let k = i; k < j; k++) if (combined[k].g === 0) r1 += avgRank;
		const t = j - i;
		if (t > 1) tieTerm += t * t * t - t;
		i = j;
	}
	const u1 = r1 - (n1 * (n1 + 1)) / 2;
	const u = Math.min(u1, n1 * n2 - u1);
	const total = n1 + n2;
	const expected = (n1 * n2) / 2;
	const variance = (n1 * n2 / 12) * ((total + 1) - tieTerm / (total * (total - 1)));
	if (variance <= 0) return 1;
	const z = Math.max(0, Math.abs(u - expected) - 0.5) / Math.sqrt(variance);
	const t = 1 / (1 + 0.5 * (z / Math.SQRT2));
	const x = z / Math.SQRT2;
	const erfc = t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
	return Math.min(1, Math.max(0, erfc));
}

export function formatNumber(n?: number): string {
	if (n === undefined || !Number.isFinite(n)) return "—";
	const abs = Math.abs(n);
	if (abs === 0) return "0";
	if (abs >= 1e9) return `${Number((n / 1e9).toPrecision(4))}B`;
	if (abs >= 1e6) return `${Number((n / 1e6).toPrecision(4))}M`;
	if (abs >= 1000) return Number(n.toPrecision(5)).toLocaleString("en-US");
	return String(Number(n.toPrecision(4)));
}

export function formatSigned(n?: number): string {
	if (n === undefined || !Number.isFinite(n)) return "—";
	return n > 0 ? `+${formatNumber(n)}` : formatNumber(n);
}

export function formatPercent(n?: number): string {
	if (n === undefined || !Number.isFinite(n)) return "—";
	const rounded = Number(n.toPrecision(3));
	return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

function formatP(p: number): string {
	return p < 0.001 ? "p<0.001" : `p=${p.toFixed(p < 0.05 ? 3 : 2)}`;
}

const OUTCOME_RANK: Record<GroupOutcome, number> = {
	worse: 0,
	mixed: 1,
	better: 2,
	"not comparable": 3,
	same: 4,
};

function compareMagnitude(a: { percent?: number; delta?: number }, b: { percent?: number; delta?: number }): number {
	const ap = Math.abs(a.percent ?? 0);
	const bp = Math.abs(b.percent ?? 0);
	if (ap !== bp) return bp - ap;
	return Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0);
}

function difference(a: Metric | undefined, b: Metric | undefined, mismatch: string): Difference {
	const ref = (a ?? b)!;
	const { name, scenario, direction } = ref;
	const unit = a && b && a.unit !== b.unit ? `${a.unit} → ${b.unit}` : ref.unit;
	const kind = isBinary(a?.samples ?? [], b?.samples ?? [], ref.unit) ? "binary" : "numeric";
	const summarize = (s: number[]) => (kind === "binary" ? mean(s) : median(s));
	const before = a ? summarize(a.samples) : undefined;
	const after = b ? summarize(b.samples) : undefined;
	const nBefore = a?.samples.length ?? 0;
	const nAfter = b?.samples.length ?? 0;
	const rangeBefore = a ? range(a.samples) : undefined;
	const rangeAfter = b ? range(b.samples) : undefined;

	const baseRow: Difference = {
		name, scenario, unit, direction, kind, before, after, nBefore, nAfter, rangeBefore, rangeAfter,
		outcome: "not comparable", confidence: "none", reason: mismatch,
	};
	if (!a || !b || before === undefined || after === undefined) {
		return { ...baseRow, reason: `Missing in ${a ? "candidate" : "baseline"}` };
	}
	if (mismatch) return baseRow;
	if (a.unit !== b.unit || a.direction !== b.direction) {
		return { ...baseRow, reason: "Unit or direction changed" };
	}

	const delta = after - before;
	const pct = before !== 0 ? (100 * delta) / Math.abs(before) : undefined;
	const percent = pct !== undefined && Number.isFinite(pct) ? pct : undefined;
	const threshold = Math.max(a.minDelta ?? 0, b.minDelta ?? 0);
	const outcome: Outcome = Math.abs(delta) <= threshold ? "same"
		: (delta > 0) === (a.direction === "higher") ? "better" : "worse";

	const minN = Math.min(nBefore, nAfter);
	const zeroVar = rangeBefore![0] === rangeBefore![1] && rangeAfter![0] === rangeAfter![1];
	const pValue = minN >= 2 ? mannWhitneyP(a.samples, b.samples) : undefined;

	let confidence: Confidence;
	if (minN === 1) confidence = "single";
	else if (zeroVar) confidence = "exact";
	else if (minN < 5) confidence = "low-n";
	else if (outcome === "same") confidence = "strong";
	else confidence = (pValue ?? 1) < 0.05 ? "strong" : "noisy";

	const nTag = `n=${nBefore}/${nAfter}`;
	const reason = outcome === "same"
		? (threshold > 0 && delta !== 0 ? `${nTag} · within ±${formatNumber(threshold)}` : `${nTag}${zeroVar && minN >= 2 ? " · exact" : ""}`)
		: confidence === "single" ? `${nTag} · single run`
		: confidence === "exact" ? `${nTag} · exact`
		: confidence === "low-n" ? `${nTag} · low-n`
		: `${nTag} · ${confidence} (${formatP(pValue!)})`;

	return { ...baseRow, delta, percent, pValue, outcome, confidence, reason };
}

function rollup(rows: Difference[]): MetricGroup {
	const sorted = rows.toSorted((a, b) =>
		OUTCOME_RANK[a.outcome] - OUTCOME_RANK[b.outcome] ||
		compareMagnitude(a, b) ||
		(a.scenario ?? "").localeCompare(b.scenario ?? ""));
	const first = sorted[0];
	let better = 0;
	let worse = 0;
	let same = 0;
	let notComparable = 0;
	const comparable: Difference[] = [];
	for (const r of sorted) {
		if (r.outcome === "better") better++;
		else if (r.outcome === "worse") worse++;
		else if (r.outcome === "same") same++;
		else notComparable++;
		if (r.outcome !== "not comparable" && r.before !== undefined && r.after !== undefined) comparable.push(r);
	}
	const rateMetric = first.kind === "binary" || first.unit === "%" || first.unit === "flag" || first.unit === "bool";
	const summarize = (xs: number[]) => (rateMetric ? mean(xs) : median(xs));
	const before = comparable.length ? summarize(comparable.map(r => r.before!)) : undefined;
	const after = comparable.length ? summarize(comparable.map(r => r.after!)) : undefined;
	const delta = before !== undefined && after !== undefined ? after - before : undefined;
	const pct = delta !== undefined && before ? (100 * delta) / Math.abs(before) : undefined;
	const percent = pct !== undefined && Number.isFinite(pct) ? pct : undefined;

	let outcome: GroupOutcome;
	if (!comparable.length) {
		outcome = "not comparable";
	} else if (worse === 0 && better === 0) {
		outcome = "same";
	} else if (worse > 0 && better === 0) {
		outcome = "worse";
	} else if (better > 0 && worse === 0) {
		outcome = "better";
	} else {
		const netDir = delta === undefined || delta === 0 ? "same"
			: (delta > 0) === (first.direction === "higher") ? "better" : "worse";
		outcome = netDir === "worse" && worse >= better ? "worse"
			: netDir === "better" && better >= worse ? "better"
			: "mixed";
	}

	return {
		name: first.name, unit: first.unit, direction: first.direction, kind: rateMetric ? "binary" : first.kind,
		before, after, delta, percent, outcome, better, worse, same, notComparable, rows: sorted,
	};
}

export function groupSummary(g: MetricGroup): string {
	if (g.rows.length === 1) return g.rows[0].reason;
	const parts: string[] = [];
	if (g.worse) {
		const names = g.rows.filter(r => r.outcome === "worse" && r.scenario).slice(0, 3).map(r => r.scenario!);
		parts.push(`${g.worse} worse${names.length ? ` (${names.join(", ")}${g.worse > 3 ? ", …" : ""})` : ""}`);
	}
	if (g.better) parts.push(`${g.better} better`);
	if (g.same) parts.push(`${g.same} same`);
	if (g.notComparable) parts.push(`${g.notComparable} n/a`);
	return `${g.rows.length} scenarios: ${parts.join(" · ")}`;
}

export function compare(baseline: Run, candidate: Run): Comparison {
	const mismatch = (["suite", "dataset", "environment"] as const).filter(k => baseline[k] !== candidate[k]).join(", ");
	const before = new Map(baseline.metrics.map(m => [metricKey(m), m]));
	const after = new Map(candidate.metrics.map(m => [metricKey(m), m]));
	const raw = [...new Set([...before.keys(), ...after.keys()])].map(k =>
		difference(before.get(k), after.get(k), mismatch && `Different ${mismatch}`));

	const buckets = new Map<string, Difference[]>();
	for (const d of raw) {
		const key = `${d.name}\0${d.unit}\0${d.direction}`;
		const list = buckets.get(key);
		if (list) list.push(d);
		else buckets.set(key, [d]);
	}

	const groups = [...buckets.values()].map(rollup).sort((a, b) =>
		OUTCOME_RANK[a.outcome] - OUTCOME_RANK[b.outcome] ||
		b.worse - a.worse ||
		compareMagnitude(a, b) ||
		a.name.localeCompare(b.name));
	const differences = groups.flatMap(g => g.rows);

	if (mismatch) {
		return { baseline, candidate, outcome: "not comparable", headline: `not comparable (different ${mismatch})`, groups, differences };
	}

	let worse = 0;
	let mixed = 0;
	let better = 0;
	let same = 0;
	let na = 0;
	for (const g of groups) {
		if (g.outcome === "worse") worse++;
		else if (g.outcome === "mixed") mixed++;
		else if (g.outcome === "better") better++;
		else if (g.outcome === "same") same++;
		else na++;
	}
	const outcome: GroupOutcome =
		(worse > 0 && better > 0) || mixed > 0 ? "mixed"
		: worse > 0 ? "worse"
		: better > 0 ? "better"
		: same > 0 ? "same"
		: "not comparable";

	const parts: string[] = [];
	if (worse) parts.push(`${worse} worse`);
	if (mixed) parts.push(`${mixed} mixed`);
	if (better) parts.push(`${better} better`);
	if (same) parts.push(`${same} same`);
	if (na) parts.push(`${na} n/a`);

	const comparable = differences.filter(d => d.outcome !== "not comparable");
	const qualifier = comparable.length && comparable.every(d => d.confidence === "single") ? " · single run"
		: comparable.length && comparable.every(d => d.confidence === "single" || d.confidence === "low-n") ? " · low-n"
		: "";
	const headline = (parts.length ? parts.join(" · ") : "no metrics") + qualifier;

	return { baseline, candidate, outcome, headline, groups, differences };
}

export function shortRev(revision: string): string {
	return revision === "unversioned" ? "unversioned" : revision.slice(0, 7);
}

export function runTag(run: Run, index?: number): string {
	const num = index !== undefined ? `#${index + 1} · ` : "";
	const lbl = run.label ? `${run.label} · ` : "";
	return `${num}${lbl}${shortRev(run.revision)} · ${run.at.slice(0, 16).replace("T", " ")}`;
}

function markdownTable(columns: string[], rows: (string | number)[][]): string {
	const line = (cells: (string | number)[]) =>
		`| ${cells.map(c => String(c).replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`;
	return [line(columns), line(columns.map(() => "---")), ...rows.map(line)].join("\n");
}

function describeRun(r: Run, index?: number): string {
	return `${runTag(r, index)} (${r.id}) · ${r.suite} / ${r.dataset} / ${r.environment}`;
}

export function exportMarkdown(model: Dashboard): string {
	const idx = (run: Run) => {
		const i = model.history.findIndex(r => r.id === run.id);
		return i >= 0 ? i : undefined;
	};
	if (model.comparisons.length) {
		return model.comparisons.map(({ baseline, candidate, headline, groups }) => [
			`**${headline}**`,
			`Baseline: ${describeRun(baseline, idx(baseline))}`,
			`Candidate: ${describeRun(candidate, idx(candidate))}`,
			"",
			markdownTable(
				["Metric", "Unit", "Before", "After", "Δ", "Δ %", "Verdict", "Details"],
				groups.map(g => [
					g.rows.length === 1 && g.rows[0].scenario ? `${g.name} (${g.rows[0].scenario})` : g.name,
					g.unit,
					formatNumber(g.before),
					formatNumber(g.after),
					formatSigned(g.delta),
					formatPercent(g.percent),
					g.outcome,
					groupSummary(g),
				]),
			),
		].join("\n")).join("\n\n");
	}
	const run = model.selected[0];
	if (!run) {
		return model.history.map((r, i) => describeRun(r, i)).join("\n") || "No recorded runs. Use /bench record <file.json>.";
	}
	return `${describeRun(run, idx(run))}\n\n${markdownTable(
		["Metric", "Scenario", "Unit", "Value", "n", "Better"],
		run.metrics.map(m => {
			const bin = isBinary(m.samples, [], m.unit);
			return [m.name, m.scenario ?? "—", m.unit, formatNumber(bin ? mean(m.samples) : median(m.samples)), m.samples.length, m.direction];
		}),
	)}`;
}
