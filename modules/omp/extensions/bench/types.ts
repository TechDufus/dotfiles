export type Cell = string | number | boolean | null;
export interface Table {
	columns: string[];
	rows: Cell[][];
}

export interface Metric {
	name: string;
	scenario?: string;
	unit: string;
	direction: "lower" | "higher";
	samples: number[];
	/** Smallest practically useful difference, in the metric's own units. */
	minDelta?: number;
}
export interface Measurement {
	suite: string;
	dataset: string;
	environment: string;
	metrics: Metric[];
}
export interface Run extends Measurement {
	id: string;
	at: string;
	revision: string;
}
export type Outcome = "improved" | "regressed" | "unchanged" | "tradeoff" | "inconclusive" | "not comparable";
export interface Difference {
	name: string;
	scenario?: string;
	unit: string;
	before?: number;
	after?: number;
	delta?: number;
	percent?: number;
	outcome: Outcome;
	reason: string;
}
export interface Comparison {
	baseline: Run;
	candidate: Run;
	outcome: Outcome;
	differences: Difference[];
}
export interface Dashboard {
	title: string;
	table?: Table;
	/** Newest first. */
	history: Run[];
	selected: Run[];
	comparisons: Comparison[];
}
