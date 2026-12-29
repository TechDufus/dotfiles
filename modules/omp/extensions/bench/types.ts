export interface Metric {
	name: string;
	scenario?: string;
	unit: string;
	direction: "lower" | "higher";
	samples: number[];
	/** Optional smallest practically useful difference, in the metric's own units. */
	minDelta?: number;
}

export interface Measurement {
	suite: string;
	dataset: string;
	environment: string;
	label?: string;
	metrics: Metric[];
}

export interface Run extends Measurement {
	id: string;
	at: string;
	revision: string;
}

export type Outcome = "better" | "worse" | "same" | "not comparable";
export type GroupOutcome = Outcome | "mixed";
export type Confidence = "strong" | "exact" | "noisy" | "low-n" | "single" | "none";

export interface Difference {
	name: string;
	scenario?: string;
	unit: string;
	direction: "lower" | "higher";
	kind: "binary" | "numeric";
	before?: number;
	after?: number;
	delta?: number;
	percent?: number;
	nBefore: number;
	nAfter: number;
	rangeBefore?: [number, number];
	rangeAfter?: [number, number];
	pValue?: number;
	outcome: Outcome;
	confidence: Confidence;
	reason: string;
}

export interface MetricGroup {
	name: string;
	unit: string;
	direction: "lower" | "higher";
	kind: "binary" | "numeric";
	before?: number;
	after?: number;
	delta?: number;
	percent?: number;
	outcome: GroupOutcome;
	better: number;
	worse: number;
	same: number;
	notComparable: number;
	rows: Difference[];
}

export interface Comparison {
	baseline: Run;
	candidate: Run;
	outcome: GroupOutcome;
	headline: string;
	groups: MetricGroup[];
	differences: Difference[];
}

export interface Dashboard {
	title: string;
	/** Newest first. */
	history: Run[];
	selected: Run[];
	comparisons: Comparison[];
}
