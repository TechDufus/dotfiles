export type WatchMode = "ask" | "auto";

export type WatchMergePolicy = "off" | "ask" | "auto";

export type MergeMethod = "squash" | "merge" | "rebase";

export type ReviewDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";

export type ChecksState = "SUCCESS" | "PENDING" | "EXPECTED" | "FAILURE" | "ERROR";

export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export type MergeStateStatus = "CLEAN" | "HAS_HOOKS" | "UNSTABLE" | "BLOCKED" | "BEHIND" | "DIRTY" | "UNKNOWN";

export type WatchPhase =
	| "polling"
	| "coalescing"
	| "queued"
	| "evaluating"
	| "awaiting_approval"
	| "ready_to_merge"
	| "paused"
	| "stopped"
	| "error";

export type PrLifecycleState = "OPEN" | "CLOSED" | "MERGED";

export type AuthorAssociation =
	| "OWNER"
	| "MEMBER"
	| "COLLABORATOR"
	| "CONTRIBUTOR"
	| "FIRST_TIME_CONTRIBUTOR"
	| "FIRST_TIMER"
	| "MANNEQUIN"
	| "NONE"
	| (string & {});

export interface PrTarget {
	host: string;
	owner: string;
	repo: string;
	/** Canonical owner/repo form. */
	name: string;
	number: number;
	url: string;
}

export interface PrComment {
	id: string;
	databaseId?: number;
	author: string;
	authorAssociation: AuthorAssociation;
	authorIsBot?: boolean;
	body: string;
	createdAt: string;
	updatedAt: string;
	url?: string;
}

export interface ReviewThread {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	path: string | null;
	line: number | null;
	originalLine: number | null;
	diffSide: string | null;
	comments: PrComment[];
	/** GitHub's connection size, including comments outside the fetched page. */
	totalComments?: number;
}

export interface PrReview {
	id: string;
	author: string;
	authorAssociation: AuthorAssociation;
	authorIsBot?: boolean;
	state: string;
	body: string;
	submittedAt: string;
	commitOid: string | null;
}

export interface PrReviewRequest {
	/** Unique dedup ID (latest matching ReviewRequestedEvent ID when available, else ReviewRequest ID). */
	id: string;
	/** Pending ReviewRequest node ID. */
	requestId?: string;
	/** GitHub login of who requested the review (actor, or PR author fallback). */
	requestedBy?: string;
	requestedByIsBot?: boolean;
	/** ISO timestamp of the latest matching ReviewRequestedEvent, if known. */
	requestedAt?: string;
	/** Team slug when requested via a team instead of directly targeting viewer. */
	teamSlug?: string;
	asCodeOwner?: boolean;
}

export interface PrViewerReview {
	id: string;
	state: string;
	submittedAt: string;
	commitOid: string | null;
}

export interface PrSnapshot {
	target: PrTarget;
	title: string;
	prAuthor?: string;
	state: PrLifecycleState;
	isDraft: boolean;
	isPrivate?: boolean;
	headRefName: string;
	headRefOid: string;
	baseRefName: string;
	viewerLogin: string;
	reviewDecision?: ReviewDecision | null;
	mergeable?: MergeableState;
	mergeStateStatus?: MergeStateStatus;
	checksState?: ChecksState | null;
	allowedMergeMethods?: MergeMethod[];
	viewerReviewRequest?: PrReviewRequest | null;
	viewerLatestReview?: PrViewerReview | null;
	reviews: PrReview[];
	/** GitHub's review count, including reviews outside the fetched page. */
	totalReviews?: number;
	conversationComments: PrComment[];
	threads: ReviewThread[];
	fetchedAt: number;
}

export type ActivityKind = "thread_comment" | "review" | "conversation_comment" | "review_request";

export interface ActivityItem {
	kind: ActivityKind;
	id: string;
	threadId?: string;
	path?: string;
	line?: number;
	author: string;
	authorAssociation: AuthorAssociation;
	authorIsBot?: boolean;
	trusted: boolean;
	body: string;
	createdAt: string;
	updatedAt: string;
	isOutdated?: boolean;
	reviewState?: string;
	previousHeadOid?: string;
	headOid?: string;
	isReReview?: boolean;
	teamSlug?: string;
	url?: string;
}

export type VerdictKind = "valid-simple" | "valid-complex" | "declined" | "question" | "reviewed";

export type VerdictStatus = "applied" | "pending_approval" | "skipped" | "failed";

export interface ProposedVerdict {
	itemId: string;
	threadId?: string;
	path?: string;
	line?: number;
	author?: string;
	verdict: VerdictKind;
	summary: string;
	reasoning?: string;
	reply?: string;
	resolve?: boolean;
	fixedCommit?: string;
}

export interface ThreadVerdict {
	itemId: string;
	threadId?: string;
	path?: string;
	line?: number;
	author: string;
	trusted: boolean;
	isOutdated?: boolean;
	verdict: VerdictKind;
	summary: string;
	reasoning?: string;
	reply?: string;
	resolveRequested: boolean;
	resolveAllowed: boolean;
	resolveDeniedReason?: string;
	gateReason?: string;
	fixedCommit?: string;
	status: VerdictStatus;
	replied?: boolean;
	resolved?: boolean;
	error?: string;
}

export interface PendingActionPlan {
	waveNumber: number;
	createdAt: number;
	expectedRemoteHead: string;
	localHead?: string;
	pushRequested: boolean;
	pushStale?: boolean;
	verdicts: ThreadVerdict[];
	summary: string;
}

export interface WaveRecord {
	waveNumber: number;
	completedAt: number;
	target: PrTarget;
	headOid: string;
	pushedOid?: string;
	approval?: string;
	verdicts: ThreadVerdict[];
	summary: string;
}

export interface WatchEvent {
	at: number;
	tone: "info" | "success" | "warning" | "error" | "muted";
	text: string;
}

export interface WatchConfig {
	mode: WatchMode;
	mergePolicy: WatchMergePolicy;
	mergeMethod: MergeMethod;
	allowMergeOthers: boolean;
	quietMs: number;
	maxWaitMs: number;
	pollMs: number;
	coalescePollMs: number;
	maxAutoPushes: number;
	allowAuthors: string[];
	fromNow: boolean;
}

export interface WatchBusyState {
	action: "approve" | "merge" | "update_branch" | "now" | "resume";
	label: string;
	completed?: number;
	total?: number;
}

export interface WatchState {
	target: PrTarget;
	title: string;
	prAuthor?: string;
	branch: string;
	baseBranch: string;
	prState: PrLifecycleState;
	isDraft?: boolean;
	isPrivate?: boolean;
	reviewDecision?: ReviewDecision | null;
	approvedByReview?: boolean;
	mergeable?: MergeableState;
	mergeStateStatus?: MergeStateStatus;
	checksState?: ChecksState | null;
	allowedMergeMethods?: MergeMethod[];
	mergeError?: string;
	viewerReviewRequested?: boolean;
	viewerLatestReview?: PrViewerReview | null;
	lastReviewedHeadOid?: string;
	autoApproval?: {
		headOid: string;
		viewerLogin: string;
		status: string;
		attempted?: boolean;
	};
	knownHeadOid: string;
	viewerLogin: string;
	config: WatchConfig;
	phase: WatchPhase;
	busy?: WatchBusyState;
	startedAt: number;
	lastPollAt?: number;
	nextPollAt?: number;
	coalesceStartedAt?: number;
	lastActivityAt?: number;
	quietDeadline?: number;
	activityFingerprint?: string;
	pendingItems: ActivityItem[];
	activeBatch?: {
		waveNumber: number;
		dispatchedAt: number;
		headOid: string;
		previousHeadOid?: string;
		items: ActivityItem[];
		unresolvedThreads?: ReviewThread[];
	};
	pendingPlan?: PendingActionPlan;
	handledIds: string[];
	waves: WaveRecord[];
	unresolvedCount: number;
	autoPushCount: number;
	totalPushes: number;
	waveSeq: number;
	pauseReason?: string;
	lastError?: string;
	stopReason?: string;
	collapsed: boolean;
	events: WatchEvent[];
}

export interface LocalCheckout {
	root: string;
	branch: string;
	head: string;
	dirty: boolean;
}

export interface GitHubClient {
	resolveTarget(raw: string | undefined, cwd: string, signal?: AbortSignal): Promise<PrTarget>;
	fetchSnapshot(target: PrTarget, cwd: string, signal?: AbortSignal): Promise<PrSnapshot>;
	replyToThread(target: PrTarget, threadId: string, body: string, cwd: string, signal?: AbortSignal): Promise<void>;
	replyToConversation(target: PrTarget, body: string, cwd: string, signal?: AbortSignal): Promise<void>;
	resolveThread(target: PrTarget, threadId: string, cwd: string, signal?: AbortSignal): Promise<void>;
	approvePullRequest(target: PrTarget, headOid: string, viewerLogin: string, cwd: string, signal?: AbortSignal): Promise<void>;
	mergePullRequest?(
		target: PrTarget,
		expectedHeadOid: string,
		method: MergeMethod,
		cwd: string,
		signal?: AbortSignal,
	): Promise<{ sha?: string }>;
	updateBranch?(
		target: PrTarget,
		expectedHeadOid: string,
		cwd: string,
		signal?: AbortSignal,
	): Promise<{ message?: string }>;
	inspectCheckout(cwd: string, signal?: AbortSignal): Promise<LocalCheckout>;
	pushBranch(
		cwd: string,
		expectedBranch: string,
		expectedLocalHead: string,
		expectedRemoteHead: string,
		target: PrTarget,
		signal?: AbortSignal,
	): Promise<string>;
}

export interface TimerApi {
	setInterval(fn: () => void, ms: number): unknown;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
}
