import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { computed, jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import { formatNumber, formatPercent, formatSigned, groupSummary, median, runTag } from "./evidence";
import type { Comparison, Dashboard, Difference, GroupOutcome, Metric, MetricGroup, Run } from "./types";

type Node = UiNode;
type View = "diff" | "runs";
type Action = { select(ids: string[]): void; exportMarkdown(): void; close(): void };
type Span = { t: string; s?: string };
type Key = { id?: string; key?: string; raw?: string; text?: string; kind?: string; ctrl?: boolean; alt?: boolean; meta?: boolean };
type Size = { cols?: number; columns?: number; rows?: number };
type Entry = {
	label: string;
	lines: Span[][];
	run?: Run;
	group?: { c: Comparison; g: MetricGroup };
	detail?: { title: string; lines: string[] };
};

const TONE: Record<GroupOutcome, string> = {
	better: "success",
	worse: "error",
	mixed: "warning",
	same: "muted",
	"not comparable": "muted",
};
const MARK: Record<GroupOutcome, string> = {
	better: "▲",
	worse: "▼",
	mixed: "●",
	same: "·",
	"not comparable": "?",
};

const controls = /[\p{Cc}\p{Bidi_Control}]/gu;
const clean = (s: string): string => s.replace(controls, " ");
const spans = (t: string, s?: string): Span[] => [{ t, s }];
const contextLine = (r: Run): string => clean(`${r.suite} · ${r.dataset} · ${r.environment}`);

function widgets() {
	const line = (value: string | Span[], truncate = true) => jsx("text", {
		spans: typeof value === "string" ? spans(value) : value,
		...(truncate ? { truncate: "end" } : {}),
	});
	const col = (children: Node[] | (() => Node[]), gap = "none") => jsx("col", { gap, children });
	const row = (children: Node[]) => jsx("row", { gap: "sm", align: "center", children });
	const button = (action: string, text: string, opts?: { primary?: boolean; disabled?: boolean }) => jsx("button", {
		role: "omp.btn", size: "sm", variant: opts?.primary ? "primary" : "quiet", text,
		disabled: opts?.disabled, actions: { click: action },
	}, action);
	const toolbar = (children: Node[]) => jsx("buttons", { variant: "toolbar", children });
	return { line, col, row, button, toolbar };
}

export function widgetSummary(model: Dashboard): { text: string; tone: string } {
	if (model.comparisons.length === 1) {
		const c = model.comparisons[0];
		return { text: c.headline, tone: TONE[c.outcome] };
	}
	if (model.comparisons.length > 1) {
		const worse = model.comparisons.reduce((n, c) => n + c.groups.filter(g => g.outcome === "worse" || g.outcome === "mixed").length, 0);
		return worse ? { text: `${worse} ${worse === 1 ? "regression" : "regressions"}`, tone: "error" }
			: { text: `${model.comparisons.length} comparisons`, tone: "success" };
	}
	return { text: `${model.history.length} ${model.history.length === 1 ? "run" : "runs"}`, tone: "muted" };
}

export async function pinDashboard(ctx: ExtensionContext, model: Dashboard, open: () => void): Promise<void> {
	if (!ctx.hasUI) return;
	const summary = widgetSummary(model);
	if ("mode" in ctx && ctx.mode === "rpc") {
		ctx.ui.setWidget("bench", [`Bench · ${clean(model.title)} · ${summary.text}`], { placement: "aboveEditor" });
		return;
	}
	const { button, row } = widgets();
	ctx.ui.setWidget("bench", () => jsx("card", {
		role: "omp.widget.bench", variant: "bare", actions: { click: "open" },
		onAction: (id: string) => { if (id === "open") open(); },
		children: row([
			jsx("text", {
				spans: [{ t: clean(model.title), s: "strong" }, { t: ` · ${summary.text}`, s: summary.tone }],
				grow: 1, shrink: 1, basis: 0, truncate: "end",
			}),
			button("open", "Open Bench"),
		]),
	}, "bench-widget"), { placement: "aboveEditor" });
}

function formatDelta(before?: number, after?: number, delta?: number, percent?: number, unit = ""): string {
	const u = unit ? ` ${clean(unit)}` : "";
	if (delta === undefined) return `${formatNumber(before)} → ${formatNumber(after)}${u}`;
	const pct = percent !== undefined ? ` (${formatPercent(percent)})` : "";
	return `${formatNumber(before)} → ${formatNumber(after)}${u} · ${formatSigned(delta)}${pct}`;
}

function formatRange(r?: [number, number]): string {
	if (!r) return "—";
	return r[0] === r[1] ? formatNumber(r[0]) : `${formatNumber(r[0])}–${formatNumber(r[1])}`;
}

function sampleDetail(c: Comparison, d: Difference, findMetric: (run: Run, d: Difference) => Metric | undefined): { title: string; lines: string[] } {
	const title = clean(d.scenario ? `${d.name} · ${d.scenario}` : d.name);
	const bm = findMetric(c.baseline, d);
	const cm = findMetric(c.candidate, d);
	const showSamples = (m?: Metric) => !m ? "missing" : m.samples.length <= 12
		? `[${m.samples.map(formatNumber).join(", ")}]`
		: `${m.samples.length} samples (range ${formatRange([Math.min(...m.samples), Math.max(...m.samples)])})`;
	return {
		title,
		lines: [
			`${MARK[d.outcome]} ${d.outcome} · ${formatDelta(d.before, d.after, d.delta, d.percent, d.unit)}`,
			clean(d.reason),
			`Direction: ${d.direction} is better (${d.kind === "binary" ? "pass rate" : "median"})`,
			`Baseline: ${clean(runTag(c.baseline))} (${c.baseline.id})`,
			`  range ${formatRange(d.rangeBefore)} · samples ${showSamples(bm)}`,
			`Candidate: ${clean(runTag(c.candidate))} (${c.candidate.id})`,
			`  range ${formatRange(d.rangeAfter)} · samples ${showSamples(cm)}`,
			`Context: ${contextLine(c.baseline)}`,
		],
	};
}

export async function showDashboard(ctx: ExtensionContext, model: Dashboard, actions: Action): Promise<boolean> {
	if (!ctx.hasUI) return false;
	const { line, col, button, toolbar } = widgets();
	let mounted = false;

	const after = await ctx.ui.custom<(() => void) | undefined>((ui, _theme, kb, done) => {
		mounted = true;
		const hasDiff = model.comparisons.length > 0 || model.selected.length > 0;
		const view = signal<View>(hasDiff ? "diff" : "runs");
		const grouped = signal(true);
		const showSame = signal(false);
		const query = signal("");
		const editing = signal(false);
		const cursor = signal(0);
		const selection = signal(model.selected.map(r => r.id));
		const drillGroup = signal<{ c: Comparison; g: MetricGroup; prior: number } | undefined>(undefined);
		const detail = signal<{ title: string; lines: string[]; prior: number } | undefined>(undefined);

		const runs = Array.from(new Map([...model.history, ...model.selected].map(r => [r.id, r])).values());
		const runIndex = (r: Run) => {
			const i = runs.findIndex(x => x.id === r.id);
			return i >= 0 ? i : undefined;
		};
		const findMetric = (run: Run, d: Difference) => run.metrics.find(m => m.name === d.name && (m.scenario ?? "") === (d.scenario ?? ""));
		const hasMultiScenario = model.comparisons.some(c => c.groups.some(g => g.rows.length > 1));
		const needle = computed(() => query().trim().toLowerCase());
		const matches = (...parts: string[]) => !needle() || parts.some(p => p.toLowerCase().includes(needle()));
		const multiCandidate = model.comparisons.length > 1;

		const columns = () => {
			const size: Size = ui.size();
			return size.cols ?? size.columns ?? 80;
		};

		const leafEntry = (c: Comparison, d: Difference, includeMetric: boolean): Entry => {
			const name = includeMetric ? (d.scenario ? `${d.name} / ${d.scenario}` : d.name) : (d.scenario ?? d.name);
			const cand = multiCandidate ? ` · ${runTag(c.candidate, runIndex(c.candidate))}` : "";
			const rangeNote = d.rangeBefore && d.rangeAfter && (d.nBefore > 1 || d.nAfter > 1)
				? ` · range ${formatRange(d.rangeBefore)} → ${formatRange(d.rangeAfter)}` : "";
			return {
				label: clean(`${MARK[d.outcome]} ${d.outcome} · ${name}${cand}`),
				lines: [
					spans(formatDelta(d.before, d.after, d.delta, d.percent, d.unit), TONE[d.outcome]),
					spans(clean(`${d.reason}${rangeNote}`), "muted"),
				],
				detail: sampleDetail(c, d, findMetric),
			};
		};

		const hiddenSameCount = computed(() => {
			if (!model.comparisons.length) return 0;
			const active = drillGroup();
			if (active) {
				const hasChanged = active.g.rows.some(r => r.outcome !== "same");
				return hasChanged ? active.g.rows.filter(r => r.outcome === "same").length : 0;
			}
			if (grouped()) {
				const all = model.comparisons.flatMap(c => c.groups);
				const hasChanged = all.some(g => g.outcome !== "same");
				return hasChanged ? all.filter(g => g.outcome === "same").length : 0;
			}
			const all = model.comparisons.flatMap(c => c.differences);
			const hasChanged = all.some(d => d.outcome !== "same");
			return hasChanged ? all.filter(d => d.outcome === "same").length : 0;
		});

		const entries = computed((): Entry[] => {
			const active = drillGroup();
			if (active) {
				const hide = !showSame() && hiddenSameCount() > 0;
				return active.g.rows
					.filter(d => (!hide || d.outcome !== "same") && matches(d.scenario ?? "", d.name, d.outcome, d.reason))
					.map(d => leafEntry(active.c, d, false));
			}
			if (view() === "runs") {
				return runs
					.filter(r => matches(r.id, r.label ?? "", r.revision, r.at, contextLine(r)))
					.map(r => ({
						label: clean(`${runTag(r, runIndex(r))} · ${r.suite}`),
						lines: [spans(clean(`${r.dataset} · ${r.environment} · ${r.metrics.length} metrics`), "muted")],
						run: r,
					}));
			}
			if (!model.comparisons.length) {
				const run = model.selected[0];
				if (!run) return [];
				return run.metrics
					.filter(m => matches(m.name, m.scenario ?? "", m.unit))
					.map(m => ({
						label: clean(m.scenario ? `${m.name} / ${m.scenario}` : m.name),
						lines: [spans(`${formatNumber(median(m.samples))} ${clean(m.unit)} · n=${m.samples.length} · ${m.direction} is better`, "info")],
						detail: {
							title: clean(m.scenario ? `${m.name} · ${m.scenario}` : m.name),
							lines: [
								`Run: ${clean(runTag(run, runIndex(run)))} (${run.id})`,
								`Context: ${contextLine(run)}`,
								`Median: ${formatNumber(median(m.samples))} ${clean(m.unit)} · n=${m.samples.length} · ${m.direction} is better`,
								`Samples: [${m.samples.map(formatNumber).join(", ")}]`,
							],
						},
					}));
			}
			const hide = !showSame() && hiddenSameCount() > 0;
			if (!grouped()) {
				return model.comparisons.flatMap(c => c.differences
					.filter(d => (!hide || d.outcome !== "same") && matches(d.name, d.scenario ?? "", d.outcome, d.reason))
					.map(d => leafEntry(c, d, true)));
			}
			return model.comparisons.flatMap(c => c.groups
				.filter(g => (!hide || g.outcome !== "same") && matches(g.name, g.unit, g.outcome, groupSummary(g)))
				.map(g => {
					if (g.rows.length === 1) return leafEntry(c, g.rows[0], true);
					const cand = multiCandidate ? ` · ${runTag(c.candidate, runIndex(c.candidate))}` : "";
					return {
						label: clean(`${MARK[g.outcome]} ${g.outcome} · ${g.name}${cand}`),
						lines: [
							spans(formatDelta(g.before, g.after, g.delta, g.percent, g.unit), TONE[g.outcome]),
							spans(clean(groupSummary(g)), "muted"),
						],
						group: { c, g },
					};
				}));
		});

		const detailLines = computed(() => {
			const d = detail();
			if (!d) return [];
			const width = Math.max(12, columns() - 6);
			return d.lines.flatMap(text => wrap(text, width));
		});

		const pageSize = () => {
			const { rows = 24 }: Size = ui.size();
			if (detail()) return Math.max(1, rows - 8);
			const height = view() === "runs" ? 2 : 3;
			return Math.max(1, Math.min(10, Math.floor((rows - 13) / height)));
		};

		const reset = () => { query.set(""); editing.set(false); cursor.set(0); drillGroup.set(undefined); detail.set(undefined); };
		const setView = (next: View) => { if (view() !== next) { reset(); view.set(next); } };
		const move = (delta: number) => {
			const count = detail() ? detailLines().length : entries().length;
			cursor.set(Math.max(0, Math.min(count - 1, cursor() + delta)));
		};
		const toggleRun = (run: Run, asBaseline = false) => {
			const ids = selection();
			const rest = ids.filter(id => id !== run.id);
			selection.set(asBaseline ? [run.id, ...rest] : ids.includes(run.id) ? rest : [...ids, run.id]);
		};
		const applySelection = () => {
			const ids = selection();
			if (ids.length) done(() => actions.select(ids));
		};
		const openEntry = (index: number) => {
			const item = entries()[index];
			if (!item) return;
			if (item.run) { cursor.set(index); toggleRun(item.run); return; }
			if (item.group) { drillGroup.set({ ...item.group, prior: index }); query.set(""); editing.set(false); cursor.set(0); return; }
			if (item.detail) { detail.set({ ...item.detail, prior: index }); cursor.set(0); }
		};
		const goBack = () => {
			const d = detail();
			if (d) { detail.set(undefined); cursor.set(d.prior); return; }
			const g = drillGroup();
			if (g) { drillGroup.set(undefined); query.set(""); cursor.set(g.prior); }
		};

		const onAction = (id: string) => {
			switch (id) {
				case "close": case "dismiss": done(undefined); return;
				case "unpin": done(actions.close); return;
				case "export": done(actions.exportMarkdown); return;
				case "back": goBack(); return;
				case "same": showSame.set(!showSame()); cursor.set(0); return;
				case "group": grouped.set(!grouped()); cursor.set(0); return;
				case "filter": editing.set(!editing()); return;
				case "clear": query.set(""); editing.set(false); cursor.set(0); return;
				case "previous": move(-pageSize()); return;
				case "next": move(pageSize()); return;
				case "baseline": { const run = entries()[cursor()]?.run; if (run) toggleRun(run, true); return; }
				case "apply": applySelection(); return;
			}
			const [kind, value] = id.split(":");
			if (kind === "view" && (value === "diff" || value === "runs")) setView(value);
			if (kind === "entry") openEntry(Number(value));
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
				else if (id === "backspace") { query.set(Array.from(query()).slice(0, -1).join("")); cursor.set(0); }
				else if (!event.ctrl && !event.alt && !event.meta && key && clean(key) === key) { query.set(query() + key); cursor.set(0); }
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
			} else if (id === "backspace" && drillGroup()) goBack();
			else if (key === "1") setView("diff");
			else if (key === "2") setView("runs");
			else if (id === "tab" || id === "shift+tab") setView(view() === "diff" ? "runs" : "diff");
			else if (key === "/") editing.set(true);
			else if (key === "s" && view() === "diff" && hiddenSameCount() > 0) { showSame.set(!showSame()); cursor.set(0); }
			else if (key === "g" && view() === "diff" && hasMultiScenario && !drillGroup()) { grouped.set(!grouped()); cursor.set(0); }
			else if (view() === "runs" && (id === "space" || key === " " || key === "b")) {
				const run = entries()[cursor()]?.run;
				if (run) toggleRun(run, key === "b");
			} else if (id === "enter") {
				if (view() === "runs") applySelection();
				else openEntry(cursor());
			} else return false;
			return true;
		};

		const onPaste = (value: string | { text?: string }): boolean => {
			if (!editing()) return false;
			query.set(query() + clean(typeof value === "string" ? value : value.text ?? ""));
			cursor.set(0);
			return true;
		};

		const render = (): Node[] => {
			const limit = pageSize();
			const activeDetail = detail();
			const list = activeDetail ? undefined : entries();
			const lines = activeDetail ? detailLines() : undefined;
			const total = lines?.length ?? list?.length ?? 0;
			const focus = Math.max(0, Math.min(cursor(), total - 1));
			const start = Math.floor(focus / limit) * limit;
			const end = Math.min(total, start + limit);
			const page = toolbar([
				button("previous", "‹ Prev", { disabled: start === 0 }),
				button("next", "Next ›", { disabled: end >= total }),
				...(activeDetail || drillGroup() ? [button("back", "Back [⌫]")] : []),
			]);
			const footer = toolbar([button("export", "Export [e]"), button("unpin", "Unpin [u]"), button("close", "Close [Esc]")]);
			const status = line(spans(total ? `${start + 1}–${end} of ${total}` : "0 results", "dim"));

			if (activeDetail) {
				return [
					line(spans(activeDetail.title, "strong")),
					col(lines!.slice(start, end).map(t => line(t))),
					status, page, footer,
				];
			}

			const out: Node[] = [
				jsx("tabs", {
					variant: "underline", active: view(),
					items: [
						{ id: "diff", label: model.comparisons.length ? "Diff" : "Run" },
						{ id: "runs", label: `Runs (${runs.length})` },
					],
					onSelect: (id: string) => onAction(`view:${id}`),
				}, "bench-tabs"),
			];

			const activeGroup = drillGroup();
			if (activeGroup) {
				out.push(line(spans(clean(`${activeGroup.g.name} (${activeGroup.g.unit}) · ${groupSummary(activeGroup.g)}`), TONE[activeGroup.g.outcome])));
			} else if (view() === "diff" && model.comparisons.length === 1) {
				const c = model.comparisons[0];
				out.push(line(spans(clean(c.headline), `${TONE[c.outcome]} strong`)));
				out.push(line(spans(clean(`${runTag(c.baseline, runIndex(c.baseline))} → ${runTag(c.candidate, runIndex(c.candidate))}`), "muted")));
				out.push(line(spans(contextLine(c.baseline), "dim")));
			} else if (view() === "diff" && model.selected.length === 1) {
				const r = model.selected[0];
				out.push(line(spans(clean(runTag(r, runIndex(r))), "strong")));
				out.push(line(spans(contextLine(r), "muted")));
			}

			const tools: Node[] = [];
			if (view() === "diff" && hiddenSameCount() > 0) {
				tools.push(button("same", showSame() ? `Hide same (${hiddenSameCount()}) [s]` : `Show same (${hiddenSameCount()}) [s]`));
			}
			if (view() === "diff" && hasMultiScenario && !activeGroup) {
				tools.push(button("group", grouped() ? "Flat [g]" : "Grouped [g]"));
			}
			tools.push(button("filter", editing() ? "Done" : "Filter [/]"));
			if (needle()) tools.push(button("clear", "Clear"));
			out.push(toolbar(tools));

			if (editing() || needle()) {
				out.push(line(spans(`Filter: ${query()}${editing() ? "▏" : ""}`, editing() ? "accent strong" : "muted")));
			}
			if (view() === "runs") {
				out.push(line(spans("Space toggles · b sets baseline · Enter compares", "dim")));
			}

			if (!total) {
				const empty = needle() ? "No matches. Clear the filter to see all rows."
					: runs.length === 0 ? "No runs recorded yet. Use /bench record <file.json> or /skill:bench."
					: "Select runs in the Runs tab to compare.";
				out.push(line(empty, false));
			} else {
				const blocks: Node[] = [];
				for (let i = start; i < end; i++) {
					const item = list![i];
					const rank = item.run ? selection().indexOf(item.run.id) : -1;
					const role = item.run ? (rank === 0 ? "Baseline · " : rank > 0 ? `C${rank} · ` : "+ ") : "";
					const pick = button(`entry:${i}`, `${i === focus ? "› " : "  "}${role}${item.label}`, { primary: i === focus });
					blocks.push(col([pick, ...item.lines.map(v => line(v))]));
				}
				out.push(col(blocks));
			}

			out.push(status, page);
			if (view() === "runs") {
				out.push(toolbar([
					button("baseline", "Set baseline [b]", { disabled: !total }),
					button("apply", `Compare (${selection().length}) [Enter]`, { disabled: !selection().length, primary: selection().length > 0 }),
				]));
			}
			out.push(footer);
			return out;
		};

		return jsx("card", {
			role: "omp.app.bench", tone: "accent", head: spans(`Bench · ${clean(model.title)}`, "toolTitle strong"),
			onKey, onPaste, onAction, children: col(render),
		}, "bench-dashboard");
	}, { overlay: true, fullscreen: true });

	after?.();
	return mounted;
}
