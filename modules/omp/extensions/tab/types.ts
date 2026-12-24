export type TabSpawnMode = "task" | "issue" | "context";
export type AgentKind = "omp" | "agy" | "claude" | "codex" | "custom";
export type TernAgentState = "working" | "waiting_input" | "idle" | "exited";
export type CheckoutLiveState = TernAgentState | "shell" | "orphan";
export type MergeStatus =
	| "active"
	| "dirty"
	| "merged_git"
	| "merged_pr"
	| "empty"
	| "unmerged"
	| "unknown";

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed?: boolean;
}

export interface ExecOptions {
	cwd?: string;
	timeout?: number;
	signal?: AbortSignal;
	env?: Record<string, string | undefined>;
}

export type ExecFn = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

export interface AgentSpec {
	command: string;
	extraArgs: string[];
	kind: AgentKind;
	label: string;
	inherited: boolean;
}

export interface LaneRecord {
	id: string;
	repoRoot: string;
	repoName: string;
	checkoutName: string;
	checkoutId?: string;
	checkoutPath: string;
	branch: string;
	baseRef: string;
	baseSha: string;
	agentLabel: string;
	agentCommand: string;
	agentKind: AgentKind;
	mode: TabSpawnMode;
	issueRef?: string;
	summary: string;
	ternSessionId: number;
	ternSessionName: string;
	ternTabId: number;
	ternPaneId: number;
	parentSessionFile?: string;
	parentPaneId?: number;
	promptFile?: string;
	createdAt: string;
}

export interface TernBlockInfo {
	id: number;
	title: string;
	cwd: string;
	program: string;
	exited: number | null;
	focused: boolean;
	live: boolean;
}

export interface TernTabInfo {
	id: number;
	number: number;
	name: string | null;
	shown: boolean;
	blocks: TernBlockInfo[];
}

export interface TernSessionInfo {
	id: number;
	name: string;
	shown: boolean;
	tabs: TernTabInfo[];
}

export interface TernAgentInfo {
	pane: number;
	session: number;
	tab: number;
	cwd: string;
	title: string;
	state: TernAgentState;
	model: string | null;
	command: string | null;
	ompSessionFile: string | null;
	runningLine: string | null;
	lastMessage: string | null;
}

export interface TernSnapshot {
	sessions: TernSessionInfo[];
	agents: TernAgentInfo[];
	agentsAvailable: boolean;
}

export interface CallerIdentity {
	sessionId: number;
	sessionName: string;
	tabId: number;
	paneId: number;
	sessionFile?: string;
	runningLine?: string;
}

export interface OvnfsCheckoutInfo {
	name: string;
	id: string;
	path: string;
	source: string;
	base: string;
	git: boolean;
	dirty: boolean;
	created: string;
	touched: string;
}

export interface MergedPrInfo {
	number: number;
	url: string;
	headRefName: string;
	headRefOid: string;
}

export interface CheckoutAudit {
	checkoutName: string;
	checkoutId?: string;
	checkoutPath: string;
	source: string;
	ovnfsDirty: boolean;
	created?: string;
	touched?: string;
	ledger?: LaneRecord;
	ternPaneId?: number;
	ternTabId?: number;
	ternSessionId?: number;
	ternSessionName?: string;
	tabName?: string;
	paneTitle?: string;
	agentState: CheckoutLiveState;
	agentModel?: string;
	lastMessage?: string;
	gitBranch?: string;
	headSha?: string;
	dirtyFiles: number;
	aheadCount: number;
	behindCount: number;
	mergeStatus: MergeStatus;
	mergedPr?: MergedPrInfo;
	gcEligible: boolean;
	gcReason: string;
}

export interface ResolvedBase {
	defaultBranch: string;
	baseRef: string;
	baseSha: string;
	updatedLocalDefault: boolean;
	fetchedRemote: boolean;
	sourceDirty: boolean;
	notices: string[];
}

export interface SpawnOptions {
	mode: TabSpawnMode;
	task?: string;
	issue?: string;
	instructions?: string;
	agent?: string;
	branch?: string;
	base?: string;
	model?: string;
	thinking?: string;
	fetch?: boolean;
	noFetch?: boolean;
	shellOnly?: boolean;
	dryRun?: boolean;
}

export interface SpawnPlan {
	sourceRoot: string;
	repoName: string;
	caller: CallerIdentity;
	base: ResolvedBase;
	checkoutName: string;
	branch: string;
	tabLabel: string;
	agent: AgentSpec;
	prompt: string;
	issueRef?: string;
	summary: string;
}

export interface SpawnOutcome {
	plan: SpawnPlan;
	dryRun: boolean;
	lane?: LaneRecord;
	launchCommand?: string;
}

export interface GcItem {
	audit: CheckoutAudit;
	action: "remove_checkout_and_close_tab" | "remove_checkout";
	removedCheckout?: boolean;
	closedTab?: boolean;
	error?: string;
}

export interface GcResult {
	repoRoot: string;
	applied: boolean;
	checkedGithub: boolean;
	githubNote?: string;
	eligible: GcItem[];
	skipped: CheckoutAudit[];
}

export interface TranscriptTool {
	name: string;
	title?: string;
	status?: string;
	target?: string;
	targetKind?: string;
	took?: number;
}

export interface TranscriptMessage {
	role: "user" | "assistant";
	text: string;
	tools: TranscriptTool[];
}

export type SessionPreview =
	| { kind: "chat"; messages: TranscriptMessage[] }
	| { kind: "ansi"; text: string }
	| { kind: "diff"; text: string }
	| { kind: "empty"; reason: string };
