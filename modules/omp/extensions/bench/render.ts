import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { computed, jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Cell, Dashboard, Difference, Metric, Outcome, Run, Table } from "./types";

type Node = UiNode;
type View = "compare" | "trend" | "spread" | "data" | "runs";
type Mode = "deltas" | "grouped";
type Action = { select(ids: string[]): void; exportMarkdown(): void; close(): void };
type Span = { t: string; s?: string };
type Key = { id?: string; key?: string; raw?: string; text?: string; kind?: string; ctrl?: boolean; alt?: boolean; meta?: boolean };
type Size = { cols?: number; columns?: number; rows?: number };
type Entry = { label: string; lines?: Span[][]; detail?: string[]; cells?: Cell[]; run?: Run; metricIndex?: number };
type Entries = { length: number; at(index: number): Entry };
type SeriesPoint = { run: Run; metric: Metric; p50: number };

const VIEWS: { id: View; label: string; short: string }[] = [
	{ id: "compare", label: "Compare", short: "Diff" },
	{ id: "trend", label: "Trends", short: "Trend" },
	{ id: "spread", label: "Distribution", short: "Spread" },
	{ id: "data", label: "Data", short: "Data" },
	{ id: "runs", label: "Runs", short: "Runs" },
];
const TONE: Record<Outcome, string> = {
	improved: "success", regressed: "error", unchanged: "muted",
	tradeoff: "warning", inconclusive: "warning", "not comparable": "muted",
};
const numberOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const controls = /[\p{Cc}\p{Bidi_Control}]/gu;
const clean = (s: string): string => s.replace(controls, " ");
const cell = (x: Cell | undefined): string => x == null ? "—" : clean(String(x));
const number = (x: number | undefined): string => x === undefined ? "—" : String(Number(x.toPrecision(7)));
const signed = (x: number | undefined): string => x !== undefined && x > 0 ? `+${number(x)}` : number(x);
const percent = (x: number | undefined): string => x === undefined ? "—" : `${signed(x)}%`;
const metricKey = (m: Difference | Metric): string => JSON.stringify([m.scenario ?? "", m.name, m.unit]);
const metricName = (m: Difference | Metric): string => clean(m.scenario ? `${m.scenario} / ${m.name}` : m.name);
const runName = (r: Run): string => clean(r.id);
const runLine = (r: Run): string => clean(`${r.at} · ${r.revision}`);
const runStamp = (r: Run): string => clean(`${r.at.slice(0, 16).replace("T", " ")} UTC · ${r.revision.slice(0, 12)}`);
const contextLine = (r: Run): string => clean(`${r.suite} · ${r.dataset} · ${r.environment}`);
const sameContext = (a: Run, b: Run): boolean => a.suite === b.suite && a.dataset === b.dataset && a.environment === b.environment;
const formatted = (t: string, s?: string): Span[] => [{ t, s }];

function widgets() {
	const line = (value: string | Span[], truncate = true) => jsx("text", {
		spans: typeof value === "string" ? formatted(value) : value,
		...(truncate ? { truncate: "end" } : {}),
	});
	const col = (children: Node[] | (() => Node[]), gap = "none") => jsx("col", { gap, children });
	const row = (children: Node[]) => jsx("row", { gap: "sm", align: "center", children });
	const button = (action: string, text: string, opts?: { primary?: boolean; disabled?: boolean; grow?: boolean }) => jsx("button", {
		role: "omp.btn", size: "sm", variant: opts?.primary ? "primary" : "quiet", text,
		disabled: opts?.disabled, ...(opts?.grow ? { grow: 1, shrink: 1, basis: 0 } : {}),
		actions: { click: action },
	}, action);
	const toolbar = (children: Node[]) => jsx("buttons", { variant: "toolbar", children });
	return { line, col, row, button, toolbar };
}

export async function pinDashboard(ctx: ExtensionContext, model: Dashboard, open: () => void): Promise<void> {
	if (!ctx.hasUI) return;
	const regressions = model.comparisons.reduce((n, c) => n + c.differences.filter(d => d.outcome === "regressed").length, 0);
	const verdict = model.comparisons.length === 1 ? model.comparisons[0].outcome : undefined;
	const summary = model.table ? `${model.table.rows.length} rows`
		: verdict ?? (regressions ? `${regressions} ${regressions === 1 ? "regression" : "regressions"}`
			: `${model.history.length} ${model.history.length === 1 ? "run" : "runs"}`);
	if ("mode" in ctx && ctx.mode === "rpc") {
		ctx.ui.setWidget("bench", [`Bench · ${clean(model.title)} · ${summary}`], { placement: "aboveEditor" });
		return;
	}
	const { button, row } = widgets();
	ctx.ui.setWidget("bench", () => jsx("card", {
		role: "omp.widget.bench", variant: "bare", actions: { click: "open" },
		onAction: (id: string) => { if (id === "open") open(); },
		children: row([
			jsx("text", {
				spans: [{ t: clean(model.title), s: "strong" }, { t: ` · ${summary}`, s: verdict ? TONE[verdict] : regressions ? "error" : "muted" }],
				grow: 1, shrink: 1, basis: 0, truncate: "end",
			}),
			button("open", "Open Bench"),
		]),
	}, "bench-widget"), { placement: "aboveEditor" });
}

function quantile(sorted: number[], p: number): number {
	const i = (sorted.length - 1) * p;
	const lower = Math.floor(i);
	const fraction = i - lower;
	return sorted[lower] * (1 - fraction) + sorted[Math.ceil(i)] * fraction;
}

// Scale first so ranges spanning very large opposite-signed values stay finite.
function position(value: number, min: number, max: number): number {
	if (min === max) return 0.5;
	const range = max - min;
	return Number.isFinite(range) ? (value - min) / range : (value / 2 - min / 2) / (max / 2 - min / 2);
}

function diverge(value: number, max: number, width: number): string {
	const n = Math.min(width, value === 0 ? 0 : Math.max(1, Math.round(Math.abs(value) / max * width)));
	const left = value < 0 ? n : 0;
	return `${" ".repeat(width - left)}${"█".repeat(left)}│${"█".repeat(value > 0 ? n : 0)}`;
}

function bounds<T>(items: T[], value: (item: T) => number): [number, number] {
	let min = Infinity;
	let max = -Infinity;
	for (const item of items) {
		const x = value(item);
		min = Math.min(min, x);
		max = Math.max(max, x);
	}
	return [min, max];
}

function cellOrder(a: Cell | undefined, b: Cell | undefined, reverse: boolean): number {
	if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
	const order = typeof a !== typeof b ? (typeof a < typeof b ? -1 : 1)
		: typeof a === "number" && typeof b === "number" ? a - b : numberOrder.compare(String(a), String(b));
	return reverse ? -order : order;
}

export async function showDashboard(ctx: ExtensionContext, model: Dashboard, actions: Action): Promise<boolean> {
	if (!ctx.hasUI) return false;
	const { line, col, row, button, toolbar } = widgets();
	let mounted = false;
	const after = await ctx.ui.custom<(() => void) | undefined>((ui, _theme, kb, done) => {
		mounted = true;
		const view = signal<View>(model.table ? "data" : model.selected.length ? "compare" : "runs");
		const mode = signal<Mode>(model.comparisons.length ? "deltas" : "grouped");
		const query = signal("");
		const editing = signal(false);
		const cursor = signal(0);
		const detail = signal<Entry | undefined>(undefined);
		const field = signal(0);
		const sort = signal<{ field: number; reverse: boolean } | undefined>(undefined);
		const metricIndex = signal(0);
		const choosingMetric = signal(false);
		const priorRow = signal(0);
		const selection = signal(model.selected.map(r => r.id));
		const samples = signal(!model.table);
		const tableOnly = !!model.table && !model.history.length && !model.selected.length;
		const bars = signal(false);
		// A table has no implied baseline or better direction. Plot the observations,
		// not a synthetic benchmark or a verdict based on a guessed metric.
		const numeric = tableOnly ? model.table!.columns.flatMap((_, i) =>
			model.table!.rows.some(row => typeof row[i] === "number") ? [i] : []) : [];

		const runs = Array.from(new Map([...model.history, ...model.selected].map(r => [r.id, r])).values());
		const catalog = new Map<string, { metric: Metric; anchor: Run }>();
		const addMetrics = (source: Run[]) => {
			for (const run of source) for (const metric of run.metrics) {
				const id = JSON.stringify([run.suite, run.dataset, run.environment, metric.direction, metricKey(metric)]);
				if (!catalog.has(id)) catalog.set(id, { metric, anchor: run });
			}
		};
		addMetrics(model.selected);
		const selectedMetricCount = catalog.size;
		addMetrics(runs);
		const metrics = Array.from(catalog.values());
		const metricCount = () => view() === "trend" || !selectedMetricCount ? metrics.length : selectedMetricCount;
		const currentMetric = () => metricIndex() < metricCount() ? metricIndex() : 0;
		const active = () => metrics[currentMetric()];
		const compareRows = model.comparisons.flatMap(c => c.differences.map(d => ({ c, d })));
		const maxPercent = compareRows.reduce((max, { d }) => Math.max(max, Math.abs(d.percent ?? 0)), 0);
		const summaries = new WeakMap<Metric, number[]>();
		const sorted = (metric: Metric): number[] => {
			let values = summaries.get(metric);
			if (!values) {
				values = metric.samples.toSorted((a, b) => a - b);
				summaries.set(metric, values);
			}
			return values;
		};
		const matchMetric = (run: Run, ref: Metric | Difference) => run.metrics.find(m => metricKey(m) === metricKey(ref));
		const toSeries = (source: Run[], ref: { metric: Metric; anchor: Run }) => source.flatMap(run => {
			if (!sameContext(run, ref.anchor)) return [];
			const metric = matchMetric(run, ref.metric);
			return metric?.samples.length && metric.direction === ref.metric.direction ? [{ run, metric }] : [];
		});
		const series = computed(() => {
			const ref = active();
			return ref ? toSeries(runs, ref) : [];
		});
		const selectedSeries = computed(() => {
			const ref = active();
			return ref ? toSeries(model.selected, ref) : [];
		});
		const raw = computed((): Table | undefined => {
			if (!samples()) return model.table;
			const selected = selectedSeries();
			const ref = active();
			const sources = model.selected.length ? selected : ref ? toSeries([ref.anchor], ref) : [];
			return {
				columns: ["Run", "Sample", "Value", "Unit"],
				rows: sources.flatMap(({ run, metric }) => metric.samples.map((value, i) => [run.id, i + 1, value, metric.unit])),
			};
		});
		const needle = computed(() => query().trim().toLowerCase());
		const matching = (...text: string[]): boolean => text.some(s => s.toLowerCase().includes(needle()));
		const dataRows = computed(() => {
			const table = raw();
			if (!table) return [];
			const order = sort();
			const q = needle();
			const indexes = Array.from({ length: table.rows.length }, (_, i) => i);
			const filtered = q ? indexes.filter(i => table.rows[i].some(x => cell(x).toLowerCase().includes(q))) : indexes;
			return order ? filtered.sort((a, b) => cellOrder(table.rows[a][order.field], table.rows[b][order.field], order.reverse)) : filtered;
		});

		const barScale = computed(() => {
			const table = model.table!;
			const column = field();
			return dataRows().reduce((max, i) => {
				const value = table.rows[i][column];
				return typeof value === "number" ? Math.max(max, Math.abs(value)) : max;
			}, 0);
		});
		const runDetails = (run: Run): string[] => [runLine(run), contextLine(run)];
		const measureDetails = (metric: Metric | undefined): string => !metric ? "No matching metric" :
			`${metric.samples.length} samples · ${metric.direction} is better${metric.minDelta === undefined ? "" : ` · practical threshold ${number(metric.minDelta)} ${clean(metric.unit)}`}`;
		const columns = () => {
			const size: Size = ui.size();
			return size.cols ?? size.columns ?? 80;
		};
		const updated = <T,>(values: T[], toEntry: (value: T, index: number) => Entry): Entries => ({
			length: values.length, at: i => toEntry(values[i], i),
		});
		const metricRows = computed(() => Array.from({ length: metricCount() }, (_, i) => i).filter(i => {
			const { metric, anchor } = metrics[i];
			return matching(metricName(metric), metric.unit, contextLine(anchor));
		}));
		const deltaRows = computed(() => compareRows.filter(({ c, d }) => matching(metricName(d), d.unit, d.outcome, c.candidate.id, d.reason)));
		const historyRows = computed(() => runs.filter(r => matching(r.id, r.revision, r.at, contextLine(r))));
		const timeline = computed(() => series().map(item => ({ ...item, p50: quantile(sorted(item.metric), .5) })));
		const grouped = computed(() => selectedSeries().map(item => ({ ...item, p50: quantile(sorted(item.metric), .5) })));
		const distribution = computed(() => {
			const selected = selectedSeries();
			const items = (model.selected.length ? selected : series()).map(({ run, metric }) => ({ run, metric, values: sorted(metric) }));
			let min = Infinity;
			let max = -Infinity;
			for (const { values } of items) {
				min = Math.min(min, values[0]);
				max = Math.max(max, values.at(-1)!);
			}
			return { items, min, max };
		});
		const pointEntry = ({ run, metric, p50 }: SeriesPoint, chart: string): Entry => ({
			label: runName(run),
			lines: [formatted(`${chart}  ${number(p50)} ${clean(metric.unit)} · n=${metric.samples.length}`, "info")],
			detail: [...runDetails(run), measureDetails(metric), `Median ${number(p50)} ${clean(metric.unit)}`],
		});

		const entries = (): Entries => {
			if (choosingMetric()) return updated(metricRows(), i => {
				const { metric, anchor } = metrics[i];
				return { metricIndex: i, label: `${metricName(metric)} · ${clean(metric.unit)}${i === currentMetric() ? " · current" : ""}`,
					lines: [formatted(contextLine(anchor), "muted")] };
			});
			const chartWidth = columns() < 48 ? 5 : 9;
			switch (view()) {
				case "compare": {
					if (mode() === "grouped") {
						const items = grouped();
						const [min, max] = bounds(items, item => item.p50);
						const scale = Math.max(Math.abs(min), Math.abs(max));
						return updated(items, (item, i) => {
							const entry = pointEntry(item, diverge(item.p50, scale, chartWidth));
							entry.label += i === 0 && item.run.id === model.selected[0]?.id ? " · baseline" : " · candidate";
							return entry;
						});
					}
					return updated(deltaRows(), ({ c, d }) => {
						const delta = `${signed(d.delta)} ${clean(d.unit)} · ${percent(d.percent)}`;
						const medians = `${number(d.before)} → ${number(d.after)} ${clean(d.unit)}`;
						return {
							label: `${metricName(d)} · ${runName(c.candidate)}`,
							lines: [formatted(`${d.outcome} · ${delta}`, TONE[d.outcome]),
								formatted(d.percent === undefined ? medians : `${diverge(d.percent, maxPercent, chartWidth)}  ${medians}`, "muted")],
							detail: [
								`${d.outcome} · ${delta}`, clean(d.reason), `Medians: ${medians}`,
								`Baseline: ${runName(c.baseline)}`, ...runDetails(c.baseline), measureDetails(matchMetric(c.baseline, d)),
								`Candidate: ${runName(c.candidate)}`, ...runDetails(c.candidate), measureDetails(matchMetric(c.candidate, d)),
							],
						};
					});
				}
				case "trend": {
					const items = timeline();
					const [min, max] = bounds(items, item => item.p50);
					return updated(items, item => {
						const x = Math.max(0, Math.min(chartWidth, Math.round(position(item.p50, min, max) * chartWidth)));
						const entry = pointEntry(item, `${"─".repeat(x)}●${"─".repeat(chartWidth - x)}`);
						entry.detail!.unshift(`Run: ${runName(item.run)}`);
						entry.label = `${runStamp(item.run)} · ${entry.label}`;
						return entry;
					});
				}
				case "spread": {
					const { items, min, max } = distribution();
					return updated(items, ({ run, metric, values }) => {
						const bins = [0, 0, 0, 0, 0, 0, 0, 0];
						for (const x of values) bins[Math.max(0, Math.min(7, Math.floor(position(x, min, max) * 8)))]++;
						const peak = Math.max(...bins);
						const hist = bins.map(bin => bin ? "▁▂▃▄▅▆▇█"[Math.ceil(bin / peak * 8) - 1] : "·").join("");
						const p50 = number(quantile(values, .5));
						const p90 = number(quantile(values, .9));
						const p95 = number(quantile(values, .95));
						return {
							label: runName(run),
							lines: [formatted(`${hist}  n=${values.length} · p50 ${p50}`, "info"), formatted(`p90 ${p90} · p95 ${p95} ${clean(metric.unit)}`, "muted")],
							detail: [...runDetails(run), measureDetails(metric), `p50 ${p50} · p90 ${p90} · p95 ${p95} ${clean(metric.unit)}`,
								`Min ${number(values[0])} · max ${number(values.at(-1))}`, `Bin counts: ${bins.join(" · ")}`],
						};
					});
				}
				case "data": {
					const table = raw();
					return updated(dataRows(), i => {
						const cells = table!.rows[i];
						const detail = table!.columns.map((name, ix) => `${clean(name)}: ${cell(cells[ix])}`);
						const label = `Row ${i + 1}`;
						if (!bars()) return { label, cells, detail };
						const value = cells[field()];
						const chart = typeof value === "number" ? `${diverge(value, barScale(), chartWidth)}  ` : "";
						return { label: field() ? `${label} · ${cell(cells[0])}` : label, detail, lines: [formatted(`${chart}${cell(value)}`, "info")] };
					});
				}
				case "runs": return updated(historyRows(), run => ({
					label: runName(run), run, lines: [formatted(runStamp(run), "muted"), formatted(contextLine(run), "muted")],
				}));
			}
		};
		const detailCache = new WeakMap<Entry, { width: number; rows: string[] }>();
		const detailRows = (entry: Entry): string[] => {
			const width = Math.max(12, columns() - 6);
			const cached = detailCache.get(entry);
			if (cached?.width === width) return cached.rows;
			const rows = entry.detail!.flatMap(text => wrap(text, width));
			detailCache.set(entry, { width, rows });
			return rows;
		};
		const pageSize = () => {
			const { rows = 24 }: Size = ui.size();
			if (detail()) return Math.max(1, rows - 8);
			if (choosingMetric()) return Math.max(1, Math.min(10, Math.floor((rows - 8) / 2)));
			const overhead = columns() < 52 ? 14 : 13;
			const height = view() === "data" ? (bars() || columns() < 52 ? 2 : 1) : view() === "trend" || (view() === "compare" && mode() === "grouped") ? 2 : 3;
			return Math.max(1, Math.min(10, Math.floor((rows - overhead) / height)));
		};
		const reset = () => { query.set(""); editing.set(false); cursor.set(0); detail.set(undefined); choosingMetric.set(false); };
		const changeView = (next: View) => { if (!tableOnly && view() !== next) { reset(); view.set(next); } };
		const changeMode = () => { reset(); mode.set(mode() === "deltas" ? "grouped" : "deltas"); };
		const changeMetric = (delta: number) => {
			const count = metricCount();
			if (count < 2) return;
			metricIndex.set((currentMetric() + delta + count) % count);
			cursor.set(0);
		};
		const changeData = () => {
			if (tableOnly && numeric.length) {
				if (!bars() && !numeric.includes(field())) field.set(numeric[0]);
				bars.set(!bars());
				cursor.set(0);
				return;
			}
			if (!model.table || !metrics.length) return;
			reset(); samples.set(!samples()); sort.set(undefined); field.set(0);
		};
		const move = (delta: number) => {
			const active = detail();
			const count = active ? detailRows(active).length : entries().length;
			cursor.set(Math.max(0, Math.min(count - 1, cursor() + delta)));
		};
		const inspect = (entry: Entry | undefined, index: number) => {
			if (entry?.detail) { priorRow.set(index); detail.set(entry); cursor.set(0); }
		};
		const goBack = () => { detail.set(undefined); cursor.set(priorRow()); };
		const pickMetric = (index: number | undefined) => {
			if (index !== undefined) metricIndex.set(index);
			reset();
		};
		const toggle = (run: Run, baseline = false) => {
			const ids = selection();
			const rest = ids.filter(id => id !== run.id);
			selection.set(baseline ? [run.id, ...rest] : ids.includes(run.id) ? rest : [...ids, run.id]);
		};
		const select = () => {
			const ids = selection();
			if (ids.length) done(() => actions.select(ids));
		};
		const setFilter = (q: string) => { query.set(q); cursor.set(0); };
		const sortBy = (i: number) => {
			if (i < 0 || i >= (raw()?.columns.length ?? 0)) return;
			field.set(i);
			const previous = sort();
			sort.set({ field: i, reverse: previous?.field === i ? !previous.reverse : false });
			cursor.set(0);
		};
		const changeField = (direction: number) => {
			if (bars()) field.set(numeric[(numeric.indexOf(field()) + direction + numeric.length) % numeric.length]);
			else field.set(Math.max(0, Math.min((raw()?.columns.length ?? 1) - 1, field() + direction)));
		};
		const metricView = () => view() === "trend" || view() === "spread" || (view() === "compare" && mode() === "grouped") || (view() === "data" && samples());
		const filterable = () => choosingMetric() || view() === "runs" || view() === "data" || (view() === "compare" && mode() === "deltas");
		const at = (index = cursor()) => {
			const list = entries();
			return index >= 0 && index < list.length ? list.at(index) : undefined;
		};
		const canApply = () => selection().length > 0;

		const onAction = (id: string) => {
			switch (id) {
				case "close": case "dismiss": done(undefined); return;
				case "unpin": done(actions.close); return;
				case "export": done(actions.exportMarkdown); return;
				case "back": if (choosingMetric()) pickMetric(undefined); else goBack(); return;
				case "metrics": reset(); choosingMetric.set(true); return;
				case "mode": changeMode(); return;
				case "source": changeData(); return;
				case "previous": move(-pageSize()); return;
				case "next": move(pageSize()); return;
				case "metric-prev": changeMetric(-1); return;
				case "metric-next": changeMetric(1); return;
				case "field-prev": changeField(-1); return;
				case "field-next": changeField(1); return;
				case "apply": select(); return;
				case "baseline": { const run = at()?.run; if (run) toggle(run, true); return; }
				case "filter": editing.set(!editing()); return;
				case "clear": setFilter(""); editing.set(false); return;
			}
			const [kind, value] = id.split(":");
			if (kind === "view") {
				const next = VIEWS.find(v => v.id === value);
				if (next) changeView(next.id);
			}
			if (kind === "sort") sortBy(Number(value));
			if (kind === "entry") {
				const index = Number(value);
				const entry = at(index);
				if (entry?.run) { cursor.set(index); toggle(entry.run); }
				else if (choosingMetric()) pickMetric(entry?.metricIndex);
				else inspect(entry, index);
			}
		};
		const onKey = (event: Key): boolean => {
			if (event.kind === "release") return false;
			const id = (event.id ?? event.key)?.toLowerCase();
			const key = event.text ?? event.raw;
			if (id === "escape" || event.raw === "\x1b" || kb.matches(event as Parameters<typeof kb.matches>[0], "tui.select.cancel")) {
				done(undefined); return true;
			}
			if (editing()) {
				if (id === "enter") editing.set(false);
				else if (id === "backspace") setFilter(Array.from(query()).slice(0, -1).join(""));
				else if (!event.ctrl && !event.alt && !event.meta && key && clean(key) === key) setFilter(query() + key);
				else return false;
				return true;
			}
			if (event.ctrl || event.alt || event.meta) return false;
			if (id === "up" || key === "k") move(-1);
			else if (id === "down" || key === "j") move(1);
			else if (id === "pageup") move(-pageSize());
			else if (id === "pagedown") move(pageSize());
			else if (key === "e") done(actions.exportMarkdown);
			else if (key === "u") done(actions.close);
			else if (detail()) {
				if (id === "backspace" || id === "enter") goBack(); else return false;
			} else if (choosingMetric()) {
				if (id === "backspace") pickMetric(undefined);
				else if (id === "enter") {
					const index = at()?.metricIndex;
					if (index !== undefined) pickMetric(index);
				} else if (key === "/") editing.set(true);
				else return false;
			} else if (key && /^[1-5]$/.test(key)) changeView(VIEWS[Number(key) - 1].id);
			else if (id === "tab" || id === "shift+tab") changeView(VIEWS[(VIEWS.findIndex(v => v.id === view()) + (id === "tab" ? 1 : 4)) % 5].id);
			else if (key === "/" && filterable()) editing.set(true);
			else if (key === "v" && view() === "compare") changeMode();
			else if (key === "v" && view() === "data") changeData();
			else if (key === "m" && metricView() && metricCount()) { reset(); choosingMetric.set(true); }
			else if (key === "[" && metricView()) changeMetric(-1);
			else if (key === "]" && metricView()) changeMetric(1);
			else if (id === "left" && view() === "data") changeField(-1);
			else if (id === "right" && view() === "data") changeField(1);
			else if (key === "s" && view() === "data") sortBy(field());
			else if (view() === "runs" && (id === "space" || key === " " || key === "b")) { const run = at()?.run; if (run) toggle(run, key === "b"); }
			else if (id === "enter") { if (view() === "runs") select(); else inspect(at(), cursor()); }
			else return false;
			return true;
		};
		const onPaste = (value: string | { text?: string }): boolean => {
			if (!editing()) return false;
			setFilter(query() + clean(typeof value === "string" ? value : value.text ?? ""));
			return true;
		};

		const render = (): Node[] => {
			const tight = columns() < 52;
			const limit = pageSize();
			const selectedDetail = detail();
			const list = selectedDetail ? undefined : entries();
			const detailLines = selectedDetail ? detailRows(selectedDetail) : undefined;
			const length = detailLines?.length ?? list?.length ?? 0;
			const focus = Math.max(0, Math.min(cursor(), length - 1));
			const start = Math.floor(focus / limit) * limit;
			const end = Math.min(length, start + limit);
			const page = () => toolbar([
				button("previous", "‹ Prev", { disabled: start === 0 }),
				button("next", "Next ›", { disabled: end >= length }),
				...(selectedDetail || choosingMetric() ? [button("back", "Back")] : []),
			]);
			const status = line(formatted(length ? `${start + 1}–${end} of ${length}` : "0 results", "dim"));
			const footer = () => toolbar([button("export", "Export"), button("unpin", "Unpin"), button("close", "Close")]);
			if (selectedDetail) return [line(formatted(selectedDetail.label, "strong")),
				col(detailLines!.slice(start, end).map(value => line(value))), status, page(), footer()];
			if (choosingMetric()) {
				const found: Node[] = [];
				for (let i = start; i < end; i++) {
					const entry = list!.at(i);
					found.push(button(`entry:${i}`, entry.label, { primary: i === focus }), line(entry.lines![0]));
				}
				return [line(formatted("Choose metric · ↑↓ then Enter", "strong")),
					toolbar([button("filter", editing() ? "Done" : "Filter [/]"), ...(needle() ? [button("clear", "Clear")] : [])]),
					...(editing() || needle() ? [line(formatted(`Filter: ${query()}${editing() ? "▏" : ""}`, "accent"))] : []),
					col(found), status, page(), footer()];
			}
			const out: Node[] = tableOnly ? [] : [tight
				? jsx("row", { wrap: true, gap: "xs", children: VIEWS.map(v => button(`view:${v.id}`, v.short, { primary: view() === v.id })) })
				: jsx("tabs", {
					variant: "underline", active: view(), items: VIEWS.map(v => ({ id: v.id, label: v.label })),
					onSelect: (id: string) => onAction(`view:${id}`),
				}, "bench-tabs")];
			const header: Node[] = [];
			const ref = active();
			if (view() === "compare") header.push(button("mode", mode() === "deltas" ? "Grouped bars [v]" : "Delta bars [v]"));
			if (view() === "data" && model.table && metrics.length) header.push(button("source", samples() ? "Input table [v]" : "Samples [v]"));
			if (numeric.length) header.push(button("source", bars() ? "Table [v]" : "Bars [v]"));
			if (metricView() && ref) {
				header.push(button("metrics", "Metric [m]"), button("metric-prev", "[", { disabled: metricCount() < 2 }), button("metric-next", "]", { disabled: metricCount() < 2 }));
				out.push(line(formatted(`${metricName(ref.metric)} · ${clean(ref.metric.unit)} · ${currentMetric() + 1}/${metricCount()}`, "strong")));
				out.push(line(formatted(contextLine(ref.anchor), "muted")));
			}
			if (filterable()) header.push(button("filter", editing() ? "Done" : "Filter [/]"));
			if (needle() && filterable()) header.push(button("clear", "Clear"));
			if (header.length) out.push(toolbar(header));
			if (filterable() && (editing() || needle())) out.push(line(formatted(`Filter: ${query()}${editing() ? "▏" : ""}`, editing() ? "accent strong" : "muted")));

			const data = view() === "data" ? raw() : undefined;
			const visible = data ? Array.from({ length: Math.min(tight ? 1 : 3, Math.max(0, data.columns.length - field())) }, (_, i) => field() + i) : [];
			if (data && bars()) {
				out.push(toolbar([
					button("field-prev", "‹", { disabled: numeric.length === 1 }),
					button(`sort:${field()}`, `${clean(data.columns[field()])} · Sort [s]`),
					button("field-next", "›", { disabled: numeric.length === 1 }),
				]));
			} else if (data && visible.length) {
				if (data.columns.length > 1) out.push(row([
					button("field-prev", "‹ Col", { disabled: field() === 0 }),
					line(formatted(`${field() + 1}/${data.columns.length}`, "dim")),
					button("field-next", "Col ›", { disabled: field() === data.columns.length - 1 }),
				]));
				const order = sort();
				out.push(row([line("Row"), ...visible.map(i => button(`sort:${i}`,
					`${clean(data.columns[i]) || `Column ${i + 1}`}${order?.field === i ? order.reverse ? " ↓" : " ↑" : ""}`,
					{ primary: i === field(), grow: true }))]));
			}
			switch (view()) {
				case "compare": {
					const verdict = model.comparisons.length === 1 ? model.comparisons[0].outcome : undefined;
					if (verdict) out.push(line(formatted(`Overall: ${verdict}`, TONE[verdict])));
					out.push(line(formatted(mode() === "deltas" ? "Signed % change from baseline · Enter for evidence" : "Selected medians · common zero and scale", "dim")));
					break;
				}
				case "trend": out.push(line(formatted("Newest first · compatible run medians", "dim"))); break;
				case "spread": {
					const { min, max, items } = distribution();
					out.push(line(formatted(items.length ? `8 bins: ${number(min)} to ${number(max)} · scaled per run` : "Sample distributions", "dim")));
					out.push(line(formatted("Empirical percentiles, not confidence intervals", "dim")));
					break;
				}
				case "runs": out.push(line(formatted("Space toggles · b sets baseline · Enter applies", "dim"))); break;
			}
			if (!length) {
				const empty = needle() ? "No matches. Clear the filter to see all rows."
					: view() === "runs" ? "No runs recorded yet. Use /bench visualize <file>, /bench record <file.json>, /bench setup, or /skill:bench."
					: view() === "compare" && mode() === "deltas" ? "No metric differences. Choose runs to compare."
					: view() === "data" ? "No rows for this source."
					: "No matching samples in these runs.";
				out.push(line(empty, false));
			}
			const blocks: Node[] = [];
			for (let i = start; i < end; i++) {
				const entry = list!.at(i);
				const rank = entry.run ? selection().indexOf(entry.run.id) : -1;
				const role = entry.run ? rank === 0 ? "Baseline · " : rank > 0 ? `C${rank} · ` : "+ " : "";
				const label = `${i === focus ? "› " : "  "}${role}${entry.label}`;
				const pick = button(`entry:${i}`, label, { primary: i === focus });
				if (entry.cells) {
					const values = visible.map(ix => jsx("text", {
						spans: formatted(cell(entry.cells![ix])), grow: 1, shrink: 1, basis: 0, truncate: "end",
					}));
					blocks.push(tight ? col([pick, row(values)]) : row([pick, ...values]));
				} else blocks.push(col([pick, ...(entry.lines ?? []).map(value => line(value))]));
			}
			out.push(col(blocks), status, page());
			if (view() === "runs") out.push(toolbar([button("baseline", "Set baseline", { disabled: !length }),
				button("apply", `Apply (${selection().length})`, { disabled: !canApply(), primary: canApply() })]));
			if (!tight) out.push(line(formatted(`${tableOnly ? "←→ columns · s sort" : "1–5 views"} · ↑↓ rows · PgUp/PgDn · e export · u unpin · Esc closes`, "dim")));
			out.push(footer());
			return out;
		};
		return jsx("card", {
			role: "omp.app.bench", tone: "accent", head: formatted(`Bench · ${clean(model.title)}`, "toolTitle strong"),
			onKey, onPaste, onAction, children: col(render),
		}, "bench-dashboard");
	}, { overlay: true, fullscreen: true });
	// `custom` resolves after the host removes the overlay and restores focus.
	after?.();
	return mounted;
}
