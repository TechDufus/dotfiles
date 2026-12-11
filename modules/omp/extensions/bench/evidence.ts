import type { Comparison, Dashboard, Difference, Measurement, Metric, Outcome, Run, Table } from "./types";

// History is a numeric projection, never a copy of the input object or a tool log.
function label(value: unknown, unit = false): string {
	const pattern = unit ? /^[\w.%+:/-]{1,64}$/ : /^[\w.%+:-]{1,64}$/;
	if (typeof value !== "string" || !pattern.test(value) || /(?:^sk-|^gh[pousr]_|^github_pat_|^AKIA|^ASIA|^xox.-|^eyJ|password|secret|bearer|api[-_]?key)/i.test(value)) {
		throw new Error("Use short, non-sensitive measurement IDs (letters, digits, . _ : + % -); no free text.");
	}
	return value;
}

const key = (m: Metric) => `${m.name}\0${m.scenario ?? ""}`;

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
		if (seen.has(key(item))) throw new Error(`${name}: duplicate scenario. Group repeated observations under samples.`);
		seen.add(key(item));
		return { name, scenario, unit, direction, samples, minDelta };
	});
	return { suite: label(m.suite), dataset: label(m.dataset), environment: label(m.environment), metrics };
}

// Distribution-free two-sided interval for a population median. Allocate 2.5% error
// to each arm so the pair has at least 95% coverage for independent repeated trials.
export function summary(samples: number[]) {
	const sorted = samples.toSorted((a, b) => a - b);
	const n = sorted.length;
	const median = (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2;
	let tail = 0;
	let mass = 2 ** -n;
	let rank = 0;
	while (tail + mass <= 0.0125) {
		tail += mass;
		rank++;
		mass *= (n - rank + 1) / rank;
	}
	return { median, n, low: sorted[rank - 1], high: sorted[n - rank] };
}

function difference(a: Metric | undefined, b: Metric | undefined, mismatch: string): Difference {
	const { name, scenario, unit } = (a ?? b)!;
	const left = a && summary(a.samples);
	const right = b && summary(b.samples);
	const row: Difference = { name, scenario, unit, before: left?.median, after: right?.median, outcome: "not comparable", reason: mismatch };
	if (!a || !b || !left || !right) return { ...row, reason: `Missing ${a ? "candidate" : "baseline"} scenario` };
	if (a.unit !== b.unit) row.unit = `${a.unit} → ${b.unit}`;
	if (mismatch) return row;
	if (a.unit !== b.unit || a.direction !== b.direction || (a.minDelta ?? 0) !== (b.minDelta ?? 0)) {
		return { ...row, reason: "Unit, direction or practical threshold changed" };
	}
	row.delta = right.median - left.median;
	const percent = 100 * row.delta / Math.abs(left.median);
	if (Number.isFinite(percent)) row.percent = percent;
	row.outcome = "inconclusive";
	const n = `n=${left.n}/${right.n}`;
	if (left.n < 7 || right.n < 7) return { ...row, reason: `${n}; need ≥7 independent repeats per arm` };
	const threshold = a.minDelta ?? 0;
	const low = right.low - left.high;
	const high = right.high - left.low;
	if (low > threshold || high < -threshold) {
		row.outcome = (low > 0) === (a.direction === "higher") ? "improved" : "regressed";
	} else if (low >= -threshold && high <= threshold) row.outcome = "unchanged";
	row.reason = `${n}; median Δ interval [${format(low)}, ${format(high)}], threshold ±${format(threshold)}`;
	return row;
}

export function compare(baseline: Run, candidate: Run): Comparison {
	const mismatch = (["suite", "dataset", "environment"] as const).filter(k => baseline[k] !== candidate[k]).join(", ");
	const before = new Map(baseline.metrics.map(m => [key(m), m]));
	const after = new Map(candidate.metrics.map(m => [key(m), m]));
	const differences = [...new Set([...before.keys(), ...after.keys()])].map(k =>
		difference(before.get(k), after.get(k), mismatch && `Different ${mismatch}`));
	const outcomes = new Set(differences.map(d => d.outcome));
	let outcome: Outcome;
	if (outcomes.has("improved") && outcomes.has("regressed")) outcome = "tradeoff";
	else if (outcomes.has("regressed")) outcome = "regressed";
	else if (outcomes.has("not comparable")) outcome = "not comparable";
	else if (outcomes.has("inconclusive")) outcome = "inconclusive";
	else outcome = outcomes.has("improved") ? "improved" : "unchanged";
	return { baseline, candidate, differences, outcome };
}

function format(n?: number) {
	return n === undefined ? "—" : String(Number(n.toPrecision(5)));
}

function markdown({ columns, rows }: Table) {
	const line = (cells: unknown[]) => `| ${cells.map(c => String(c ?? "").replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`;
	return [line(columns), line(columns.map(() => "---")), ...rows.map(line)].join("\n");
}

function describe(r: Run) {
	return `${r.suite} · ${r.id} · ${r.revision} · ${r.dataset} / ${r.environment} · ${r.at}`;
}

export function exportMarkdown(model: Dashboard): string {
	if (model.table) return markdown(model.table);
	if (model.comparisons.length) return model.comparisons.map(({ baseline, candidate, outcome, differences }) => [
		`**${outcome}** — median change`, `Baseline: ${describe(baseline)}`, `Candidate: ${describe(candidate)}`, "",
		markdown({ columns: ["Metric", "Scenario", "Unit", "Before", "After", "Δ", "Δ %", "Verdict", "Evidence"],
			rows: differences.map(d => [d.name, d.scenario ?? "—", d.unit, format(d.before), format(d.after), format(d.delta), format(d.percent), d.outcome, d.reason]) }),
	].join("\n")).join("\n\n");
	const run = model.selected[0];
	if (!run) return model.history.map(describe).join("\n") || "No recorded runs. Use /bench record <file.json>.";
	return `${describe(run)}\n\n${markdown({ columns: ["Metric", "Scenario", "Unit", "Median", "n", "Better"],
		rows: run.metrics.map(m => [m.name, m.scenario ?? "—", m.unit, format(summary(m.samples).median), m.samples.length, m.direction]) })}`;
}
