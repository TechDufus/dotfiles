#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
bun_bin="$(command -v bun)"

"$bun_bin" - "$repo_root" <<'TS'
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const icons = { "status.done": "✓", "status.warning": "!", "status.error": "×", "status.pending": "–" };
mock.module("@oh-my-pi/pi-tui/theme/runtime", () => ({
  currentTheme: () => ({ symbols: { preset: "unicode", symbol: key => icons[key] ?? "•" } }),
}));

const repoRoot = process.argv[2];
const renderMod = await import(pathToFileURL(join(repoRoot, "modules/omp/skills/review-triage/render.ts")).href);
const extMod = await import(pathToFileURL(join(repoRoot, "modules/omp/extensions/pr-watch/index.ts")).href);

const {
  compactWatchRecord,
  formatWatchStatus,
  renderWatchConfigOverlay,
  renderWatchConfigOverlayLive,
  renderWatchDashboard,
  renderWatchDashboardLive,
  renderWatchRecordCall,
  renderWatchRecordResult,
  renderWatchWidget,
  renderWaveCard,
} = renderMod;
const { registerPrWatch } = extMod;

const make = (type, props, key) => ({ type, props, key });
const mockRt = { jsx: make, jsxs: make };

function findNodes(node, pred, acc = []) {
  if (!node || typeof node !== "object") return acc;
  if (pred(node)) acc.push(node);
  const children = node.props?.children;
  if (Array.isArray(children)) {
    for (const c of children) findNodes(c, pred, acc);
  } else if (children && typeof children === "object") {
    findNodes(children, pred, acc);
  }
  return acc;
}

const target = {
  host: "github.com",
  owner: "team",
  repo: "app",
  name: "team/app",
  number: 142,
  url: "https://github.com/team/app/pull/142",
};

const baseState = {
  target,
  title: "Add\x1b[31m watch\tcard",
  prAuthor: "me",
  branch: "feat/watch-card",
  baseBranch: "main",
  prState: "OPEN",
  knownHeadOid: "8a3f1c2000000000000000000000000000000000",
  viewerLogin: "me",
  config: {
    mode: "ask",
    mergePolicy: "off",
    mergeMethod: "squash",
    allowMergeOthers: false,
    quietMs: 60_000,
    maxWaitMs: 300_000,
    pollMs: 30_000,
    coalescePollMs: 15_000,
    maxAutoPushes: 5,
    allowAuthors: [],
    fromNow: false,
  },
  phase: "coalescing",
  startedAt: 100_000,
  lastPollAt: 138_000,
  nextPollAt: 153_000,
  coalesceStartedAt: 120_000,
  lastActivityAt: 120_000,
  quietDeadline: 180_000,
  pendingItems: [
    {
      kind: "thread_comment",
      id: "c1",
      threadId: "t1",
      path: "src/poller.ts",
      line: 84,
      author: "alex",
      authorAssociation: "MEMBER",
      trusted: true,
      body: "Guard\x1b[31m 304 empty body",
      createdAt: "2026-12-08T10:00:00Z",
      updatedAt: "2026-12-08T10:00:00Z",
    },
  ],
  handledIds: [],
  waves: [],
  unresolvedCount: 2,
  autoPushCount: 0,
  totalPushes: 0,
  waveSeq: 1,
  collapsed: false,
  events: [{ at: 135_000, tone: "warning", text: "1 new item detected" }],
};

// 1. Coalescing widget renders card + progress bar + sanitized strings + Eval now primary button.
// Spinner must stay unlabeled so long PR titles sit in a shrinking/truncating text sibling and never overflow the card.
const actions = [];
const coalesceTree = renderWatchWidget(baseState, 138_000, a => actions.push(a), mockRt);
assert.equal(coalesceTree.type, "card");
assert.equal(coalesceTree.props.tone, "warning");
assert.doesNotMatch(JSON.stringify(coalesceTree), /\x1b/, "must strip ANSI escape codes from untrusted GitHub text");
const spinners = findNodes(coalesceTree, n => n.type === "spinner");
assert.equal(spinners.length, 1);
assert.equal(spinners[0].props.label, undefined, "spinner must not carry variable-length label text (Tern spinner is flex: none)");
const statusRow = findNodes(coalesceTree, n => n.type === "row")[0];
const titleText = statusRow.props.children.find(c => c.type === "text");
assert.equal(titleText.props.grow, 1);
assert.equal(titleText.props.shrink, 1);
assert.equal(titleText.props.basis, 0);
assert.equal(titleText.props.truncate, "end");
assert.equal(findNodes(coalesceTree, n => n.type === "spacer").length, 0, "must not place vertical spacer inside horizontal rows");
const progressNodes = findNodes(coalesceTree, n => n.type === "progress");
assert.equal(progressNodes.length, 1);
assert.ok(progressNodes[0].props.value > 0.25 && progressNodes[0].props.value < 0.35);
const buttons = findNodes(coalesceTree, n => n.type === "button");
assert.ok(buttons.some(b => b.props.text === "Eval now" && b.props.variant === "primary"));
coalesceTree.props.onAction("now");
assert.deepEqual(actions, ["now"]);

// Compact active state also keeps spinner unlabeled and PR label in a shrinking/truncating text node.
const compactActiveTree = renderWatchWidget({ ...baseState, collapsed: true }, 138_000, undefined, mockRt);
const compactSpinners = findNodes(compactActiveTree, n => n.type === "spinner");
assert.equal(compactSpinners.length, 1);
assert.equal(compactSpinners[0].props.label, undefined);
const compactTitle = findNodes(compactActiveTree, n => n.type === "text" && n.props.grow === 1 && n.props.shrink === 1 && n.props.basis === 0 && n.props.truncate === "end");
assert.equal(compactTitle.length, 1);

// 2. Awaiting approval widget renders Approve & Push primary CTA and pending preview rows.
const approvalState = {
  ...baseState,
  phase: "awaiting_approval",
  pendingItems: [],
  pendingPlan: {
    waveNumber: 2,
    createdAt: 140_000,
    expectedRemoteHead: baseState.knownHeadOid,
    localHead: "9c41b0e000000000000000000000000000000000",
    pushRequested: true,
    summary: "Fixed guard; escalated refactor",
    verdicts: [
      {
        itemId: "c1", threadId: "t1", path: "src/poller.ts", line: 84, author: "alex", trusted: true,
        verdict: "valid-simple", summary: "Guard 304 body", reply: "Fixed in 9c41b0e",
        resolveRequested: true, resolveAllowed: true, fixedCommit: "9c41b0e", status: "pending_approval",
      },
    ],
  },
};
const approvalTree = renderWatchWidget(approvalState, 145_000, a => actions.push(a), mockRt);
const approvalButtons = findNodes(approvalTree, n => n.type === "button");
assert.ok(approvalButtons.some(b => b.props.text === "Approve & Push" && b.props.variant === "primary"));
assert.match(formatWatchStatus(approvalState, 145_000), /2 awaiting \/watch approve/);

// 2b. Busy approval state immediately flips tone to info, adds orbit spinner + indeterminate progress bar with shimmer label, sets button busy, and disables Skip.
const busyStartTree = renderWatchWidget({
  ...approvalState,
  busy: { action: "approve", label: "Pushing feat/watch-card…", completed: 0, total: 3 },
}, 145_000, undefined, mockRt);
assert.equal(busyStartTree.props.tone, "info");
assert.equal(findNodes(busyStartTree, n => n.type === "spinner").length, 1);
const busyStartProgress = findNodes(busyStartTree, n => n.type === "progress");
assert.equal(busyStartProgress.length, 1);
assert.equal(busyStartProgress[0].props.value, null, "initial 0/N state passes explicit null for indeterminate progress in both Tern and plain terminal");
assert.deepEqual(busyStartProgress[0].props.label, [{ t: "Pushing feat/watch-card…", s: "info", fx: "shimmer" }]);
const busyStartButtons = findNodes(busyStartTree, n => n.type === "button");
assert.ok(busyStartButtons.some(b => b.props.text === "Applying…" && b.props.busy === true));
assert.ok(busyStartButtons.some(b => b.props.text === "Skip" && b.props.disabled === true));
assert.ok(busyStartButtons.some(b => b.props.text === "Stop" && !b.props.disabled));
assert.match(formatWatchStatus({ ...approvalState, busy: { action: "approve", label: "Pushing feat/watch-card…" } }, 145_000), /Pushing feat\/watch-card/);

const busyMidTree = renderWatchWidget({
  ...approvalState,
  busy: { action: "approve", label: "Applying 2/4…", completed: 2, total: 4 },
}, 145_000, undefined, mockRt);
const busyMidProgress = findNodes(busyMidTree, n => n.type === "progress");
assert.equal(busyMidProgress[0].props.value, 0.5, "mid-flight approval renders determinate progress ratio");
assert.ok(findNodes(busyMidTree, n => n.type === "badge" && n.props.text === "Applying 2/4").length === 1);

// Compact mode and dashboard overlay also reflect busy state immediately.
const busyCompactTree = renderWatchWidget({
  ...approvalState,
  collapsed: true,
  busy: { action: "approve", label: "Pushing feat/watch-card…", completed: 0, total: 3 },
}, 145_000, undefined, mockRt);
assert.equal(busyCompactTree.props.tone, "info");
assert.equal(findNodes(busyCompactTree, n => n.type === "spinner").length, 1);
assert.ok(findNodes(busyCompactTree, n => n.type === "button" && n.props.text === "Applying…" && n.props.busy === true).length === 1);

const busyOverlayTree = renderWatchDashboard({
  ...approvalState,
  busy: { action: "approve", label: "Pushing feat/watch-card…", completed: 0, total: 3 },
}, 145_000, () => {}, () => {}, undefined, mockRt);
assert.equal(busyOverlayTree.props.tone(), "info");
const busyOverlayBody = busyOverlayTree.props.children.props.children();
assert.ok(findNodes({ props: { children: busyOverlayBody } }, n => n.type === "progress" && n.props.value === null).length === 1);
assert.ok(findNodes({ props: { children: busyOverlayBody } }, n => n.type === "button" && n.props.text === "Applying…" && n.props.busy === true).length === 1);
assert.ok(findNodes({ props: { children: busyOverlayBody } }, n => n.type === "button" && n.props.text === "Skip" && n.props.disabled === true).length === 1);

// 3. Compact mode renders bare single-row card with Expand + Approve buttons (no redundant Config button),
// full polling card keeps <= 5 buttons and omits zero-value wave counters, and auto-pause surfaces pauseReason.
const compactTree = renderWatchWidget({ ...approvalState, collapsed: true }, 145_000, undefined, mockRt);
assert.equal(compactTree.props.variant, "bare");
assert.ok(findNodes(compactTree, n => n.type === "button" && n.props.text === "Expand").length === 1);
assert.equal(findNodes(compactTree, n => n.type === "button" && n.props.text === "Config").length, 0, "compact strip relies on click-to-configure instead of a redundant Config button");

const pollingTree = renderWatchWidget({ ...baseState, phase: "polling", pendingItems: [] }, 145_000, undefined, mockRt);
const pollingButtons = findNodes(pollingTree, n => n.type === "button");
assert.ok(pollingButtons.length <= 5, `polling toolbar stays <= 5 buttons so Stop never clips at 70 cols (got ${pollingButtons.length})`);
const pollingKv = findNodes(pollingTree, n => n.type === "kv")[0];
assert.equal(pollingKv.props.items.some(i => i.k === "fixed" || i.k === "escalated" || i.k === "declined"), false, "omits zero-value wave counters from inline kv");

const autoPausedTree = renderWatchWidget(
  { ...baseState, phase: "paused", pendingItems: [], pauseReason: "Paused after 2 consecutive waves ended without calling pr_watch_record." },
  145_000,
  undefined,
  mockRt,
);
assert.match(JSON.stringify(autoPausedTree), /Paused after 2 consecutive waves/);

// 4. Wave card collapsed & expanded + transcript presenter + overlay Escape handling.
const wave = {
  waveNumber: 2,
  completedAt: 145_000,
  target,
  headOid: "8a3f1c2000000000000000000000000000000000",
  pushedOid: "9c41b0e000000000000000000000000000000000",
  summary: "Fixed guard; kept disputed thread open",
  verdicts: [
    {
      itemId: "c1", threadId: "t1", path: "src/poller.ts", line: 84, author: "alex", trusted: true,
      verdict: "valid-simple", summary: "Guard 304 body", reasoning: "Verified with unit test",
      reply: "Fixed in 9c41b0e", resolveRequested: true, resolveAllowed: true,
      fixedCommit: "9c41b0e", status: "applied", replied: true, resolved: true,
    },
    {
      itemId: "c2", threadId: "t2", path: "src/render.ts", line: 19, author: "sam", trusted: true,
      verdict: "declined", summary: "Keep managed timers", reasoning: "Raw timers leak on shutdown",
      reply: "Managed timers auto-clear on shutdown", resolveRequested: true, resolveAllowed: false,
      resolveDeniedReason: "Policy forbids resolving 'declined' threads automatically.", status: "skipped",
    },
  ],
};
const waveCollapsed = renderWaveCard(wave, { expanded: false }, mockRt);
assert.equal(waveCollapsed.type, "card");
assert.equal(waveCollapsed.props.collapsed, true);
assert.equal(findNodes(waveCollapsed, n => n.type === "section").length, 0);

const waveExpanded = renderWaveCard(wave, { expanded: true }, mockRt);
assert.equal(waveExpanded.props.collapsed, false);
assert.equal(findNodes(waveExpanded, n => n.type === "section").length, 2);

const callNode = renderWatchRecordCall({ summary: "Wave 2", verdicts: wave.verdicts }, mockRt);
assert.match(JSON.stringify(callNode), /2 verdicts/);

const resultNode = renderWatchRecordResult({ details: { wave, appliedCount: 1, pendingApprovalCount: 0, skippedCount: 1, failedCount: 0 } }, { expanded: false }, mockRt);
assert.equal(resultNode.type, "card");

const compact = compactWatchRecord({ wave, appliedCount: 1, pendingApprovalCount: 0, skippedCount: 1, failedCount: 0 });
assert.match(compact.compact.label, /Wave #2.*team\/app#142.*pushed head 9c41b0e/);
assert.match(compact.compact.rows[0].map(span => span.t).join(""), /reply confirmed on GitHub.*thread confirmed resolved on GitHub/);
assert.equal(compact.compact.rows.length, 2);

let closed = false;
const overlayTree = renderWatchDashboard({ ...approvalState, waves: [wave] }, 145_000, a => actions.push(a), () => { closed = true; }, undefined, mockRt);
assert.equal(overlayTree.type, "card");
const overviewChildren = overlayTree.props.children.props.children();
const tabsNode = findNodes({ props: { children: overviewChildren } }, n => n.type === "tabs")[0];
assert.ok(tabsNode, "active dashboard renders native <tabs> bar");
assert.equal(tabsNode.props.active, "overview");
assert.deepEqual(tabsNode.props.items.map(i => i.id), ["overview", "waves", "activity", "help"]);

// Tab switching via keyboard (Tab / number jump) & pointer (tabs.onSelect); Waves tab uses flat sections (zero nested cards!).
assert.equal(overlayTree.props.onKey({ id: "tab" }), true);
const wavesChildren = overlayTree.props.children.props.children();
assert.equal(findNodes({ props: { children: wavesChildren } }, n => n.type === "tabs")[0].props.active, "waves");
assert.equal(findNodes({ props: { children: wavesChildren } }, n => n.type === "card").length, 0, "waves tab uses flat sections, never nested cards");
assert.match(JSON.stringify(wavesChildren), /Wave #2/);

assert.equal(overlayTree.props.onKey({ text: "3" }), true);
const activityChildren = overlayTree.props.children.props.children();
assert.equal(findNodes({ props: { children: activityChildren } }, n => n.type === "tabs")[0].props.active, "activity");
assert.match(JSON.stringify(activityChildren), /1 new item detected/);

tabsNode.props.onSelect("help");
const helpTabChildren = overlayTree.props.children.props.children();
assert.equal(findNodes({ props: { children: helpTabChildren } }, n => n.type === "tabs")[0].props.active, "help");
assert.match(JSON.stringify(helpTabChildren), /--auto/);
assert.match(JSON.stringify(helpTabChildren), /--quiet=/);

assert.equal(overlayTree.props.onKey({ id: "escape" }), true);
assert.equal(closed, true);

// Help-only mode when no watch is active (no tabs strip; Enter/Esc/q/close all dismiss).
let helpCloses = 0;
const helpTree = renderWatchDashboard(undefined, 145_000, () => {}, () => { helpCloses++; }, { initialTab: "help" }, mockRt);
assert.equal(helpTree.type, "card");
assert.equal(helpTree.props.role, "omp.app.pr_watch");
const helpBody = helpTree.props.children.props.children();
assert.equal(findNodes({ props: { children: helpBody } }, n => n.type === "tabs").length, 0, "no tabs bar when no watch is active");
assert.equal(findNodes({ props: { children: helpBody } }, n => n.type === "section").length, 3);
assert.match(JSON.stringify(helpBody), /--auto/);
assert.match(JSON.stringify(helpBody), /--quiet=/);
assert.equal(helpTree.props.onKey({ id: "escape" }), true);
assert.equal(helpTree.props.onKey({ raw: "q" }), true);
assert.equal(helpTree.props.onKey({ id: "enter" }), true);
helpTree.props.onAction("close");
helpTree.props.onAction("dismiss");
assert.equal(helpCloses, 5);

// 5. Extension wiring: /watch command, /review-triage native skill routing, tools, presenter, message renderer.
const hooks = new Map();
const commands = new Map();
const tools = new Map();
const renderers = new Map();
const widgets = new Map();
const statuses = new Map();
const notices = [];
const sentMessages = [];
const persisted = [];
let presenter;
const schema = new Proxy(() => schema, { get: () => schema });

let lastSelector;
const mockGithub = {
  async resolveTarget(selector) { lastSelector = selector; return target; },
  async fetchSnapshot() {
    return {
      target, title: "Add watch card", state: "OPEN", isDraft: false,
      headRefName: "feat/watch-card", headRefOid: "8a3f1c2000000000000000000000000000000000",
      baseRefName: "main", viewerLogin: "me", reviews: [], conversationComments: [], threads: [],
      fetchedAt: Date.now(),
    };
  },
  async replyToThread() {},
  async replyToConversation() {},
  async resolveThread() {},
  async inspectCheckout() { return { root: "/tmp/repo", branch: "feat/watch-card", head: "8a3f1c2000000000000000000000000000000000", dirty: false }; },
  async pushBranch(_cwd, _b, h) { return h; },
};

registerPrWatch({
  zod: schema,
  on: (name, fn) => hooks.set(name, fn),
  registerCommand: (name, def) => commands.set(name, def),
  registerTool: def => tools.set(def.name, def),
  registerTranscriptPresenter: fn => { presenter = fn; },
  registerMessageRenderer: (type, fn) => renderers.set(type, fn),
  registerShortcut() {},
  sendMessage: (msg, opts) => sentMessages.push({ msg, opts }),
  appendEntry: (type, data) => persisted.push({ type, data }),
}, { github: mockGithub });

assert.ok(commands.has("watch"), "registers /watch command");
assert.ok(tools.has("pr_feedback_fetch"), "registers pr_feedback_fetch tool");
assert.ok(tools.has("pr_watch_record"), "registers pr_watch_record tool");
assert.equal(tools.get("pr_watch_record").loadMode, "essential");
assert.equal(tools.get("pr_watch_record").mergeCallAndResult, true);
assert.ok(renderers.has("pr-watch-wave"), "registers pr-watch-wave message renderer");
assert.equal(typeof presenter, "function");

// Native skill rewrite for /review-triage (matching /council convention).
assert.deepEqual(hooks.get("input")({ text: "/review-triage pr://142" }), { text: "/skill:review-triage pr://142" });
assert.deepEqual(hooks.get("input")({ text: "/review-triage" }), { text: "/skill:review-triage" });
assert.equal(hooks.get("input")({ text: "/review-triager" }), undefined);

const fakeCtx = {
  cwd: "/tmp/repo",
  agent: { kind: "main" },
  isIdle: () => true,
  setInterval: () => 1,
  setTimeout: () => 2,
  clearTimer: () => {},
  ui: {
    notify: (msg, level) => notices.push({ msg, level }),
    setWidget: (key, val, opts) => widgets.set(key, { val, opts }),
    setStatus: (key, val) => statuses.set(key, val),
  },
};

await commands.get("watch").handler("", fakeCtx);
assert.ok(widgets.has("pr-watch"), "mounts pinned dock widget");
assert.equal(widgets.get("pr-watch").opts.placement, "aboveEditor");
assert.match(statuses.get("pr-watch"), /team\/app#142/);
assert.ok(persisted.some(p => p.type === "pr-watch-state"));

// Subagents cannot call pr_watch_record.
const subErr = await tools.get("pr_watch_record").execute("id", { summary: "x", verdicts: [] }, undefined, undefined, { ...fakeCtx, agent: { kind: "sub" } });
assert.equal(subErr.isError, true);

// Standalone pr_feedback_fetch returns untrusted-delimited snapshot.
const fetched = await tools.get("pr_feedback_fetch").execute("id", {}, undefined, undefined, fakeCtx);
assert.match(fetched.content[0].text, /<untrusted-pr-feedback>/);
assert.match(fetched.content[0].text, /team\/app#142/);

// /watch --help falls back to notify when ctx.ui.custom is unavailable, and uses a modal overlay when available.
const beforeNotices = notices.length;
await commands.get("watch").handler("--help", fakeCtx);
assert.equal(notices.length, beforeNotices + 1);
assert.match(notices.at(-1).msg, /Usage:/);

let customOverlayOpts;
let customNode;
const customCtx = {
  ...fakeCtx,
  ui: {
    ...fakeCtx.ui,
    custom: async (factory, opts) => {
      customOverlayOpts = opts;
      customNode = factory({ requestRender() {} }, {}, {}, () => {});
    },
  },
};
const beforeOverlayNotices = notices.length;
await commands.get("watch").handler("--help", customCtx);
assert.equal(customOverlayOpts.overlay, true);
assert.ok(!customOverlayOpts.fullscreen, "help stays in the dashboard overlay");
assert.ok(customNode !== undefined, "renders modal help UiNode");
assert.equal(notices.length, beforeOverlayNotices, "must not show auto-dismissing toast when modal overlay opens");

// Stop clears widget and status.
await commands.get("watch").handler("stop", fakeCtx);
assert.equal(widgets.get("pr-watch").val, undefined);
assert.equal(statuses.get("pr-watch"), undefined);

// Mode + PR selector starts a watch in either argument order.
for (const args of ["mode auto #142", "#142 mode auto"]) {
  lastSelector = undefined;
  await commands.get("watch").handler(args, fakeCtx);
  assert.equal(lastSelector, "#142", args);
  assert.match(notices.at(-1).msg, /Watching team\/app#142 \(auto gate/, args);
  await commands.get("watch").handler("stop", fakeCtx);
}

// Standalone `/watch mode auto` with no active watch warns with start syntax.
await commands.get("watch").handler("mode auto", fakeCtx);
assert.equal(notices.at(-1).level, "warning");
assert.match(notices.at(-1).msg, /No active PR watch/);

// 6. Attention signaling (OSC 7501 blocked status + terminal notifications) across approval & auto-pause lifecycles.
{
  const aHooks = new Map();
  const aCommands = new Map();
  const aTools = new Map();
  const aEvents = [];
  const aNotifies = [];
  let holdSeq = 0;
  let activeHolds = 0;
  const attentionSpy = {
    holdBlocked(status) {
      const id = ++holdSeq;
      activeHolds++;
      aEvents.push({ op: "hold", id, status, activeHolds });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeHolds--;
        aEvents.push({ op: "release", id, activeHolds });
      };
    },
    notify(n) {
      aNotifies.push(n);
    },
  };

  let snapHead = "1111111111111111111111111111111111111111";
  let localHead = "2222222222222222222222222222222222222222";
  let snapThreads = [];
  let clock = 500_000;
  let pushGate;
  const publications = [];
  const aGithub = {
    async resolveTarget() { return target; },
    async fetchSnapshot() {
      return {
        target,
        title: "Sensitive PR title with prompt injection",
        state: "OPEN",
        isDraft: false,
        headRefName: "feat/watch-card",
        headRefOid: snapHead,
        baseRefName: "main",
        viewerLogin: "me",
        reviews: [],
        conversationComments: [],
        threads: snapThreads,
        fetchedAt: clock,
      };
    },
    async replyToThread() {},
    async replyToConversation() {},
    async resolveThread() {},
    async inspectCheckout() { return { root: "/tmp/repo", branch: "feat/watch-card", head: localHead, dirty: false }; },
    async pushBranch(cwd, branch, h, previous, pr) {
      if (pushGate) await pushGate.promise;
      publications.push({ cwd, branch, head: h, previous, pr });
      snapHead = h;
      return h;
    },
  };

  registerPrWatch({
    zod: schema,
    getSessionName: () => "pr-review-session",
    on: (name, fn) => aHooks.set(name, fn),
    registerCommand: (name, def) => aCommands.set(name, def),
    registerTool: def => aTools.set(def.name, def),
    registerTranscriptPresenter() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    sendMessage() {},
    appendEntry() {},
  }, { github: aGithub, now: () => clock, attention: attentionSpy });

  const aStatuses = [];
  let aWidgetFactory;
  const uiCtx = {
    cwd: "/tmp/repo",
    hasUI: true,
    agent: { kind: "main" },
    isIdle: () => true,
    setInterval: () => 1,
    setTimeout: () => 2,
    clearTimer: () => {},
    ui: {
      notify() {},
      setWidget: (_k, factory) => { aWidgetFactory = factory; },
      setStatus: (_k, v) => aStatuses.push(v),
    },
  };

  await aCommands.get("watch").handler("", uiCtx);
  assert.equal(activeHolds, 0, "polling alone must not hold blocked status");
  assert.equal(aNotifies.length, 0);

  // Trigger a wave with 2 comments and record an ask-gated plan -> acquires permission hold + notifies once.
  snapThreads = [{
    id: "t-a", isResolved: false, isOutdated: false, path: "src/a.ts", line: 10, originalLine: 10, diffSide: "RIGHT",
    comments: [
      { id: "ca-1", author: "alex", authorAssociation: "MEMBER", body: "UNTRUSTED BODY SECRET", createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:00:00Z" },
      { id: "ca-2", author: "alex", authorAssociation: "MEMBER", body: "Another comment", createdAt: "2026-12-08T10:01:00Z", updatedAt: "2026-12-08T10:01:00Z" },
    ],
  }];
  await aCommands.get("watch").handler("now", uiCtx);
  assert.equal(activeHolds, 0, "coalescing does not block for human input");
  await aCommands.get("watch").handler("now", uiCtx); // flush coalescing -> evaluating
  assert.equal(activeHolds, 0, "evaluating does not block for human input");

  const staged = await aTools.get("pr_watch_record").execute("t1", {
    summary: "Fix and reply",
    push: true,
    localCommit: localHead,
    verdicts: [
      { itemId: "ca-1", threadId: "t-a", verdict: "valid-simple", summary: "Fix", reply: "Fixed in 2222222", resolve: true, fixedCommit: localHead },
      { itemId: "ca-2", threadId: "  ", fixedCommit: "  ", verdict: "question", summary: "Answer", reply: "Yes" },
    ],
  }, undefined, undefined, uiCtx);

  assert.match(staged.content[0].text, /ca-1: reply queued \(draft\); resolution queued/);
  assert.match(staged.content[0].text, /Push queued; no push confirmed/);
  assert.doesNotMatch(staged.content[0].text, /reply confirmed on GitHub|thread confirmed resolved|Pushed head:/);
  assert.equal(activeHolds, 1, "awaiting_approval acquires exactly 1 blocked hold");
  assert.deepEqual(aEvents.at(-1).status, {
    state: "blocked",
    kind: "permission",
    msg: "PR team/app#142: approve push + 2 replies",
  });
  assert.equal(aNotifies.length, 1);
  assert.deepEqual(aNotifies[0], {
    title: "pr-review-session",
    body: "PR team/app#142: approve push + 2 replies",
    type: "ask",
    urgency: "normal",
    actions: "focus",
  });
  assert.doesNotMatch(aNotifies[0].body, /UNTRUSTED|Sensitive PR title/, "must never leak untrusted GitHub text into notifications");

  // Repeated polls & compact toggles must not churn holds or re-notify.
  const eventsBeforeChurn = aEvents.length;
  await aCommands.get("watch").handler("now", uiCtx);
  await aCommands.get("watch").handler("compact", uiCtx);
  assert.equal(aEvents.length, eventsBeforeChurn, "unchanged approval state must not churn holdBlocked");
  assert.equal(aNotifies.length, 1);

  // Partial approval releases blocked hold while applying replies, then re-acquires updated message without firing a duplicate alert.
  const beforePartial = aEvents.length;
  await aCommands.get("watch").handler("approve replies", uiCtx);
  assert.equal(activeHolds, 1);
  assert.equal(aNotifies.length, 1, "partial approval refreshes message without firing duplicate alert");
  const partialOps = aEvents.slice(beforePartial);
  assert.equal(partialOps.length, 2);
  assert.equal(partialOps[0].op, "release", "releases blocked hold immediately while applying approved replies");
  assert.equal(partialOps[0].activeHolds, 0);
  assert.equal(partialOps[1].op, "hold", "re-acquires updated blocked hold for remaining push");
  assert.equal(partialOps[1].activeHolds, 1);
  assert.equal(partialOps[1].status.msg, "PR team/app#142: approve push + 1 reply");

  // External head movement marks pending push stale -> pushes new hold before releasing old hold + notifies on new key.
  const beforeStale = aEvents.length;
  snapHead = "3333333333333333333333333333333333333333";
  await aCommands.get("watch").handler("now", uiCtx);
  assert.equal(activeHolds, 1);
  const staleOps = aEvents.slice(beforeStale);
  assert.equal(staleOps.length, 2);
  assert.equal(staleOps[0].op, "hold");
  assert.match(staleOps[0].status.msg, /remote head moved/);
  assert.equal(staleOps[1].op, "release");
  assert.equal(aNotifies.length, 2, "stale remote head transition sends a new alert");

  // Manual pause releases hold; resume restores hold; skip releases hold.
  await aCommands.get("watch").handler("pause", uiCtx);
  assert.equal(activeHolds, 0, "manual pause clears blocked status");
  await aCommands.get("watch").handler("resume", uiCtx);
  assert.equal(activeHolds, 1, "resuming pending plan restores blocked status");
  await aCommands.get("watch").handler("skip", uiCtx);
  assert.equal(activeHolds, 0, "skipping pending plan releases blocked status");

  // Auto-pause after 2 consecutive unrecorded waves acquires a question hold + notifies; resume releases it.
  snapThreads = [{
    id: "t-b", isResolved: false, isOutdated: false, path: "src/b.ts", line: 2, originalLine: 2, diffSide: "RIGHT",
    comments: [{ id: "cb-1", author: "alex", authorAssociation: "MEMBER", body: "Check b", createdAt: "2026-12-08T10:05:00Z", updatedAt: "2026-12-08T10:05:00Z" }],
  }];
  const notifiesBeforeAutoPause = aNotifies.length;
  await aCommands.get("watch").handler("now", uiCtx);
  await aCommands.get("watch").handler("now", uiCtx);
  aHooks.get("agent_end")({}, uiCtx);
  assert.equal(activeHolds, 0, "first unrecorded wave returns to polling without blocking");
  await aCommands.get("watch").handler("now", uiCtx);
  await aCommands.get("watch").handler("now", uiCtx);
  aHooks.get("agent_end")({}, uiCtx);
  assert.equal(activeHolds, 1, "auto-pause acquires blocked question status");
  assert.deepEqual(aEvents.at(-1).status, {
    state: "blocked",
    kind: "question",
    msg: "PR team/app#142: watch paused — check & resume",
  });
  assert.equal(aNotifies.length, notifiesBeforeAutoPause + 1);
  await aCommands.get("watch").handler("resume", uiCtx);
  assert.equal(activeHolds, 0, "resuming auto-paused watch releases blocked status");

  // Resume polled the still-open B thread. Flush and record that fetched wave.
  await aCommands.get("watch").handler("now", uiCtx);
  await aTools.get("pr_watch_record").execute("t2", {
    summary: "Fix B",
    push: true,
    localCommit: localHead,
    verdicts: [{ itemId: "cb-1", threadId: "t-b", verdict: "valid-simple", summary: "Fix B", reply: "Fixed", fixedCommit: localHead }],
  }, undefined, undefined, uiCtx);
  assert.equal(activeHolds, 1);

  // Starting approval with a slow push immediately updates widget & status to busy and drops the blocked hold before push resolves.
  pushGate = Promise.withResolvers();
  const widgetBeforeApprove = aWidgetFactory;
  const moved = { ...uiCtx, cwd: "/tmp/moved" };
  const expectedPush = { cwd: moved.cwd, branch: "feat/watch-card", head: localHead, previous: snapHead, pr: target };
  const approvePromise = aCommands.get("watch").handler("approve", moved);
  await Promise.resolve();
  await Promise.resolve();
  assert.notEqual(aWidgetFactory, widgetBeforeApprove, "setWidget re-renders immediately when approval begins");
  assert.equal(activeHolds, 0, "approving immediately clears OSC 7501 blocked status while push runs");
  assert.match(aStatuses.at(-1), /Pushing feat\/watch-card/, "status reflects busy push immediately while push runs");
  pushGate.resolve(undefined);
  await approvePromise;
  pushGate = undefined;
  assert.deepEqual(publications, [expectedPush], "approval after /move retains the staged branch, SHA and expected remote");

  // A card can be clicked after /move without another command providing a new context.
  let liveCwd = moved.cwd;
  const liveCtx = { ...moved, sessionManager: { getCwd: () => liveCwd } };
  for (const mode of ["ask", "auto"]) {
    const previous = snapHead;
    localHead = (mode === "ask" ? "4" : "5").repeat(40);
    await aCommands.get("watch").handler(`--${mode}`, liveCtx);
    await aCommands.get("watch").handler("now", liveCtx);
    if (mode === "auto") liveCwd = "/tmp/auto-checkout";
    const result = await aTools.get("pr_watch_record").execute("move", {
      summary: "Fix B after move", push: true, localCommit: localHead,
      verdicts: [{ itemId: "cb-1", verdict: "valid-simple", summary: "Fix B", fixedCommit: localHead }],
    }, undefined, undefined, liveCtx);
    if (mode === "ask") {
      assert.equal(result.details.pendingApprovalCount, 1);
      liveCwd = "/tmp/card-checkout";
      aWidgetFactory().handlers.onAction("approve");
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(publications.at(-1), { cwd: liveCwd, branch: "feat/watch-card", head: localHead, previous, pr: target });
  }
  await aCommands.get("watch").handler("mode ask", uiCtx);

  // Re-enter awaiting_approval and verify session_shutdown releases active blocked hold.
  snapThreads = [{
    id: "t-d", isResolved: false, isOutdated: false, path: "src/d.ts", line: 4, originalLine: 4, diffSide: "RIGHT",
    comments: [{ id: "cd-1", author: "alex", authorAssociation: "MEMBER", body: "Check d", createdAt: "2026-12-08T10:07:00Z", updatedAt: "2026-12-08T10:07:00Z" }],
  }];
  await aCommands.get("watch").handler("now", uiCtx);
  await aCommands.get("watch").handler("now", uiCtx);
  await aTools.get("pr_watch_record").execute("t2b", {
    summary: "Reply d",
    verdicts: [{ itemId: "cd-1", threadId: "t-d", verdict: "question", summary: "Q", reply: "Answer" }],
  }, undefined, undefined, uiCtx);
  assert.equal(activeHolds, 1);
  aHooks.get("session_shutdown")();
  assert.equal(activeHolds, 0, "session_shutdown releases active blocked hold");

  // Headless (hasUI: false) must neither acquire blocked status nor emit terminal notifications.
  const headlessCtx = { ...uiCtx, hasUI: false };
  const eventsBeforeHeadless = aEvents.length;
  const notifiesBeforeHeadless = aNotifies.length;
  await aCommands.get("watch").handler("", headlessCtx);
  await aCommands.get("watch").handler("now", headlessCtx);
  await aCommands.get("watch").handler("now", headlessCtx);
  const headlessReply = await aTools.get("pr_watch_record").execute("t3", {
    summary: "Headless reply",
    verdicts: [{ itemId: "cd-1", threadId: "t-d", verdict: "question", summary: "Q", reply: "Answer" }],
  }, undefined, undefined, headlessCtx);
  assert.equal(headlessReply.details.pendingApprovalCount, 1);
  assert.equal(aEvents.length, eventsBeforeHeadless);
  assert.equal(aNotifies.length, notifiesBeforeHeadless);
  await aCommands.get("watch").handler("stop", headlessCtx);
}

// 7. Part A & Part B UI: auto-mode gateReason display, card click-to-configure, live <prefs> config popup, and overlay switching.
{
  // 7a. Watch card surfaces gateReason in auto mode, is directly clickable for config, and includes Config button + right-click menu.
  const autoHeldState = {
    ...approvalState,
    isPrivate: false,
    config: { ...approvalState.config, mode: "auto", allowAuthors: ["alice"] },
    pendingPlan: {
      ...approvalState.pendingPlan,
      verdicts: [{
        ...approvalState.pendingPlan.verdicts[0],
        trusted: false,
        gateReason: "Commit includes external public-PR or complex feedback; requires /watch approve.",
      }],
    },
  };
  const autoHeldTree = renderWatchWidget(autoHeldState, 145_000, a => actions.push(a), mockRt);
  assert.match(JSON.stringify(autoHeldTree), /Held in auto mode:/);
  assert.match(JSON.stringify(autoHeldTree), /Commit includes external/);
  assert.equal(autoHeldTree.props.actions.click, "config", "clicking anywhere on the watch card opens live config");
  assert.ok(Array.isArray(autoHeldTree.props.actions.menu), "card provides right-click context menu");
  assert.ok(findNodes(autoHeldTree, n => n.type === "button" && n.props.text === "Config" && n.props.actions?.click === "config").length === 1);

  const compactClickTree = renderWatchWidget({ ...autoHeldState, collapsed: true }, 145_000, a => actions.push(a), mockRt);
  assert.equal(compactClickTree.props.actions.click, "config", "clicking compact watch card opens live config");
  assert.ok(compactClickTree.props.actions.menu.some(item => item && item.id === "config"), "compact menu includes config");

  // Dashboard overlay displays the hold reason, auto-push trust summary and Config button.
  const heldOverlay = renderWatchDashboard(autoHeldState, 145_000, () => {}, () => {}, undefined, mockRt);
  const heldOverlayJson = JSON.stringify(heldOverlay.props.children.props.children());
  assert.match(heldOverlayJson, /_Held: Commit includes external/);
  assert.match(heldOverlayJson, /Collaborators, GitHub bots, alice/);
  assert.match(heldOverlayJson, /"text":"Config"/);

  const privateOverlay = renderWatchDashboard({ ...autoHeldState, isPrivate: true }, 145_000, () => {}, () => {}, undefined, mockRt);
  assert.match(JSON.stringify(privateOverlay.props.children.props.children()), /All reviewers \(private repo\)/);

  // 7b. Live <prefs> config popup controls, reset, inline text editing, and keyboard nav.
  let cfgState = structuredClone(baseState);
  cfgState.isPrivate = false;
  const patches = [];
  const cfgActions = [];
  let cfgCloses = 0;
  const cfgNode = renderWatchConfigOverlayLive(
    () => cfgState,
    {
      onUpdateConfig: patch => {
        patches.push(patch);
        cfgState = { ...cfgState, config: { ...cfgState.config, ...patch } };
      },
      onAction: act => {
        cfgActions.push(act);
        if (act === "compact") cfgState = { ...cfgState, collapsed: !cfgState.collapsed };
      },
      onClose: () => { cfgCloses++; },
    },
    mockRt,
  );
  assert.equal(cfgNode.type, "prefs");
  assert.equal(cfgNode.props.role, undefined, "must omit role on prefs so terminal OMP gl(prefs) stays active");
  assert.equal(cfgNode.props.page, "watch");
  assert.equal(cfgNode.props.sections().length, 4);

  // Flip gate mode -> auto, mergePolicy -> ask, mergeMethod -> rebase, quietMs -> 30s, pollMs -> 60s, maxWaitMs -> 2m, maxAutoPushes -> 10.
  cfgNode.props.onChange({ item: "mode", value: "auto" });
  cfgNode.props.onChange({ item: "mergePolicy", value: "ask" });
  cfgNode.props.onChange({ item: "mergeMethod", value: "rebase" });
  cfgNode.props.onChange({ item: "quietMs", value: 30 });
  cfgNode.props.onChange({ item: "pollMs", value: 60 });
  cfgNode.props.onChange({ item: "maxWaitMs", value: 120 });
  cfgNode.props.onChange({ item: "maxAutoPushes", value: 10 });
  assert.equal(cfgState.config.mode, "auto");
  assert.equal(cfgState.config.mergePolicy, "ask");
  assert.equal(cfgState.config.mergeMethod, "rebase");
  assert.equal(cfgState.config.quietMs, 30_000);
  assert.equal(cfgState.config.pollMs, 60_000);
  assert.equal(cfgState.config.maxWaitMs, 120_000);
  assert.equal(cfgState.config.maxAutoPushes, 10);
  assert.equal(cfgNode.props.pages()[0].changed, 7);

  // Single-row Reset (value: null) restores default for quietMs only.
  cfgNode.props.onChange({ item: "quietMs", value: null });
  assert.equal(cfgState.config.quietMs, 60_000);

  // Trust all switch adds/removes '*' while preserving custom logins.
  cfgNode.props.onActivate("allowAuthors");
  assert.deepEqual(cfgNode.props.editing(), { row: "allowAuthors", draft: "", cursor: 0 });
  cfgNode.props.onKey({ text: "@alice" });
  cfgNode.props.onPaste({ text: ", bob" });
  cfgNode.props.onKey({ id: "enter" });
  assert.equal(cfgNode.props.editing(), null);
  assert.deepEqual(cfgState.config.allowAuthors, ["alice", "bob"]);

  cfgNode.props.onChange({ item: "trustAll", value: true });
  assert.deepEqual(cfgState.config.allowAuthors, ["*", "alice", "bob"]);
  cfgNode.props.onChange({ item: "trustAll", value: false });
  assert.deepEqual(cfgState.config.allowAuthors, ["alice", "bob"]);

  // Escape cancels inline text editing without mutating allowAuthors.
  cfgNode.props.onActivate("allowAuthors");
  cfgNode.props.onKey({ text: ", mallory" });
  cfgNode.props.onKey({ id: "escape" });
  assert.equal(cfgNode.props.editing(), null);
  assert.deepEqual(cfgState.config.allowAuthors, ["alice", "bob"]);

  // Compact toggle forwards compact action; reset_all restores all defaults.
  cfgNode.props.onChange({ item: "compact", value: true });
  assert.equal(cfgState.collapsed, true);
  cfgNode.props.onAction("reset_all");
  assert.equal(cfgState.config.mode, "ask");
  assert.equal(cfgState.config.mergePolicy, "off");
  assert.equal(cfgState.config.mergeMethod, "squash");
  assert.equal(cfgState.config.maxAutoPushes, 5);
  assert.deepEqual(cfgState.config.allowAuthors, []);

  // Delegated prefs widget contract: up/down/pageUp/pageDown/enter/space/escape return false from onKey
  // so pi-tui's built-in `prefs` widget handles them natively, while left/right steps controls, r resets, and q closes.
  assert.match(cfgNode.props.term?.hint ?? "", /PgUp\/PgDn/, "terminal footer reflects real single-page keys");
  assert.equal(cfgNode.props.onKey({ id: "down" }), false, "delegates row movement to built-in prefs widget");
  assert.equal(cfgNode.props.onKey({ id: "pageDown" }), false, "delegates section jump to built-in prefs widget");
  assert.equal(cfgNode.props.onKey({ id: "enter" }), false, "delegates activation to built-in prefs widget");
  assert.equal(cfgNode.props.onKey({ id: "escape" }), false, "delegates Esc close to built-in prefs widget");

  assert.equal(cfgNode.props.focus(), "allowAuthors");
  cfgNode.props.onSelect("mode");
  assert.equal(cfgNode.props.focus(), "mode");
  assert.equal(cfgNode.props.onKey({ id: "right" }), true);
  assert.equal(cfgState.config.mode, "auto");
  assert.equal(cfgNode.props.onKey({ raw: "r" }), true);
  assert.equal(cfgState.config.mode, "ask", "r resets focused row to default");
  cfgNode.props.onSelect("mergePolicy");
  assert.equal(cfgNode.props.onKey({ id: "right" }), true);
  assert.equal(cfgState.config.mergePolicy, "ask");
  assert.equal(cfgNode.props.onKey({ id: "right" }), true);
  assert.equal(cfgState.config.mergePolicy, "auto");
  cfgNode.props.onSelect("mergeMethod");
  assert.equal(cfgNode.props.onKey({ id: "right" }), true);
  assert.equal(cfgState.config.mergeMethod, "merge");
  cfgNode.props.onSelect("maxAutoPushes");
  assert.equal(cfgNode.props.onKey({ id: "right" }), true);
  assert.equal(cfgState.config.maxAutoPushes, 10);

  // Number preset menu delegates up/down/enter/escape to built-in prefs widget and handles emitted events cleanly.
  cfgNode.props.onActivate("quietMs");
  assert.deepEqual(cfgNode.props.editing(), { row: "quietMs", option: "60" });
  assert.equal(cfgNode.props.onKey({ id: "down" }), false, "number menu delegates option nav to prefs widget");
  cfgNode.props.onSelect("quietMs=120");
  assert.deepEqual(cfgNode.props.editing(), { row: "quietMs", option: "120" });
  cfgNode.props.onAction("close", { value: "quietMs" });
  assert.equal(cfgNode.props.editing(), null, "close action with row value exits menu without closing overlay");
  assert.equal(cfgCloses, 0);

  assert.equal(cfgNode.props.onKey({ raw: "q" }), true);
  assert.equal(cfgCloses, 1);
  cfgNode.props.onAction("close");
  assert.equal(cfgCloses, 2);

  // Private repo disables trust rows; single-method repo disables mergeMethod cleanly; own PR omits allowMergeOthers row.
  const privCfg = renderWatchConfigOverlay({ ...baseState, isPrivate: true, allowedMergeMethods: ["squash"] }, { onUpdateConfig() {}, onAction() {}, onClose() {} }, mockRt);
  const trustRows = privCfg.props.sections().find(s => s.id === "trust").rows;
  assert.ok(trustRows.every(r => /Private repository/.test(r.disabled)));
  const ownGateRows = privCfg.props.sections().find(s => s.id === "gate").rows;
  assert.equal(ownGateRows.find(r => r.id === "allowMergeOthers"), undefined, "own PR hides allowMergeOthers clutter");
  const mergeMethodRow = ownGateRows.find(r => r.id === "mergeMethod");
  assert.match(mergeMethodRow.disabled, /Only squash merge is allowed/);

  // Non-authored PR shows held indicator on card/dashboard and exposes explicit 'Allow merging @alice's PR' switch in Config!
  let otherCfgState = {
    ...structuredClone(baseState),
    prAuthor: "alice",
    viewerLogin: "me",
    config: { ...baseState.config, mergePolicy: "auto", allowMergeOthers: false },
  };
  const otherCard = renderWatchWidget(otherCfgState, 145_000, () => {}, mockRt);
  assert.match(JSON.stringify(otherCard), /auto \(own PRs only\)/);
  const otherDash = renderWatchDashboard(otherCfgState, 145_000, () => {}, () => {}, undefined, mockRt);
  const otherDashJson = JSON.stringify(otherDash.props.children.props.children());
  assert.match(otherDashJson, /\(by @alice\)/);
  assert.match(otherDashJson, /held: Authored by @alice \(own PRs only\)/);
  const otherCfgNode = renderWatchConfigOverlayLive(
    () => otherCfgState,
    {
      onUpdateConfig: patch => { otherCfgState = { ...otherCfgState, config: { ...otherCfgState.config, ...patch } }; },
      onAction() {},
      onClose() {},
    },
    mockRt,
  );
  const otherGateRows = otherCfgNode.props.sections().find(s => s.id === "gate").rows;
  const allowOthersRow = otherGateRows.find(r => r.id === "allowMergeOthers");
  assert.ok(allowOthersRow, "non-authored PR exposes allowMergeOthers switch in Config");
  assert.equal(allowOthersRow.label, "Allow merging @alice's PR");
  assert.equal(allowOthersRow.control.on, false);
  assert.match(otherGateRows.find(r => r.id === "mergePolicy").hint, /Held: PR authored by @alice/);
  otherCfgNode.props.onSelect("allowMergeOthers");
  assert.equal(otherCfgNode.props.onKey({ id: "right" }), true);
  assert.equal(otherCfgState.config.allowMergeOthers, true);
  otherCfgNode.props.onAction("reset_all");
  assert.equal(otherCfgState.config.allowMergeOthers, false);

  // 7d. Ready-to-merge card, compact card, busy merging state, and dashboard overlay rendering.
  const readyState = {
    ...baseState,
    phase: "ready_to_merge",
    unresolvedCount: 0,
    pendingItems: [],
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    checksState: "SUCCESS",
    allowedMergeMethods: ["squash", "rebase"],
    config: { ...baseState.config, mergePolicy: "ask", mergeMethod: "squash" },
  };
  const readyTree = renderWatchWidget(readyState, 145_000, a => actions.push(a), mockRt);
  assert.equal(readyTree.props.tone, "success");
  assert.ok(findNodes(readyTree, n => n.type === "badge" && n.props.text === "Ready to merge").length === 1);
  assert.ok(findNodes(readyTree, n => n.type === "button" && n.props.text === "Merge (squash)" && n.props.variant === "primary" && n.props.actions?.click === "merge").length === 1);
  assert.ok(findNodes(readyTree, n => n.type === "button" && n.props.text === "Later" && n.props.actions?.click === "skip").length === 1);
  assert.match(JSON.stringify(readyTree), /Approved & CI green/);
  assert.match(formatWatchStatus(readyState, 145_000), /\/watch merge \(squash\)/);

  const mergingTree = renderWatchWidget({ ...readyState, busy: { action: "merge", label: "Merging #142 (squash)…" } }, 145_000, () => {}, mockRt);
  assert.equal(mergingTree.props.tone, "info");
  assert.ok(findNodes(mergingTree, n => n.type === "badge" && n.props.text === "Merging…").length === 1);
  assert.ok(findNodes(mergingTree, n => n.type === "button" && n.props.text === "Merging…" && n.props.busy === true).length === 1);

  const readyCompact = renderWatchWidget({ ...readyState, collapsed: true }, 145_000, () => {}, mockRt);
  assert.ok(findNodes(readyCompact, n => n.type === "button" && n.props.text === "Merge" && n.props.variant === "primary").length === 1);

  const readyOverlay = renderWatchDashboard(readyState, 145_000, () => {}, () => {}, undefined, mockRt);
  assert.match(JSON.stringify(readyOverlay.props.children.props.children()), /Ready to Merge/);
  assert.match(JSON.stringify(readyOverlay.props.children.props.children()), /Approved · CI green · clean/);

  // Approved + green CI + BEHIND branch surfaces blocker banner, status, and Update branch button!
  const behindState = {
    ...readyState,
    phase: "polling",
    mergeStateStatus: "BEHIND",
    config: { ...readyState.config, mergePolicy: "auto" },
  };
  const behindTree = renderWatchWidget(behindState, 145_000, a => actions.push(a), mockRt);
  assert.match(JSON.stringify(behindTree), /Approved & CI green — Merge blocked \(behind\)/);
  assert.ok(findNodes(behindTree, n => n.type === "button" && n.props.text === "Update branch" && n.props.variant === "primary" && n.props.actions?.click === "update_branch").length === 1);
  assert.match(formatWatchStatus(behindState, 145_000), /approved & CI green — Merge blocked \(behind\)/);
  const behindCompact = renderWatchWidget({ ...behindState, collapsed: true }, 145_000, () => {}, mockRt);
  assert.ok(findNodes(behindCompact, n => n.type === "button" && n.props.text === "Update" && n.props.variant === "primary" && n.props.actions?.click === "update_branch").length === 1);

  // 7c. End-to-end extension wiring: clicking the live watch card opens <prefs> config popup,
  // live edits mutate the running instance immediately, and switching Config <-> Details works seamlessly!
  const cCommands = new Map();
  let cWidgetFactory;
  const openOverlays = [];
  const overlayResolvers = [];
  const cCtx = {
    cwd: "/tmp/repo",
    hasUI: true,
    agent: { kind: "main" },
    isIdle: () => true,
    setInterval: () => 1,
    setTimeout: () => 2,
    clearTimer: () => {},
    ui: {
      notify() {},
      setWidget: (_k, factory) => { cWidgetFactory = factory; },
      setStatus() {},
      custom: (factory, opts) => new Promise(resolve => {
        const done = v => resolve(v);
        const node = factory({ requestRender() {} }, {}, {}, done);
        openOverlays.push({ opts, node, done });
        overlayResolvers.push(done);
      }),
    },
  };

  registerPrWatch({
    zod: schema,
    on() {},
    registerCommand: (name, def) => cCommands.set(name, def),
    registerTool() {},
    registerTranscriptPresenter() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    sendMessage() {},
    appendEntry() {},
  }, { github: mockGithub });

  await cCommands.get("watch").handler("", cCtx);
  const liveCard = cWidgetFactory();
  assert.equal(liveCard.kind, "card");
  assert.equal(liveCard.props().actions.click, "config");

  // Click the card -> opens <prefs> config overlay!
  liveCard.handlers.onAction("config");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(openOverlays.length, 1);
  assert.equal(openOverlays[0].opts.overlay, true);
  assert.equal(openOverlays[0].opts.fullscreen, true, "mount prefs as a native sheet, not inside a bottom overlay");
  assert.equal(openOverlays[0].node.kind, "prefs");

  // Flip mode to auto & quietMs to 30s directly in the popup -> immediately re-renders the dock card with gate: auto!
  openOverlays[0].node.handlers.onChange({ item: "mode", value: "auto" });
  openOverlays[0].node.handlers.onChange({ item: "quietMs", value: 30 });
  const updatedCard = cWidgetFactory();
  const findBadges = n => {
    const out = [];
    const walk = x => {
      if (!x) return;
      if (x.kind === "badge") out.push(x.props().text);
      for (const ch of x.children?.() ?? []) walk(ch);
    };
    walk(n);
    return out;
  };
  assert.ok(findBadges(updatedCard).includes("gate: auto"), "clicking Auto in popup updates live dock card immediately");

  // Click 'Open details…' inside Config -> smoothly closes Config and opens Details dashboard!
  openOverlays[0].node.handlers.onAction("details");
  await new Promise(r => setTimeout(r, 0));
  assert.equal(openOverlays.length, 2, "switching from Config to Details opens Details overlay");
  assert.equal(openOverlays[1].node.kind, "card");

  // Click 'Config' inside Details -> smoothly closes Details and re-opens Config!
  openOverlays[1].node.handlers.onAction("config");
  await new Promise(r => setTimeout(r, 0));
  assert.equal(openOverlays.length, 3, "switching from Details back to Config opens Config overlay");
  assert.equal(openOverlays[2].node.kind, "prefs");

  // Stopping the watch closes the open Config overlay cleanly.
  await cCommands.get("watch").handler("stop", cCtx);
}

// 8. End-to-end extension lifecycle: auto-unmount dock card on external PR merge + /watch --merge ask & click Merge!
{
  const mCommands = new Map();
  const mWidgets = new Map();
  const mStatuses = new Map();
  const mNotices = [];
  let mHolds = 0;
  let prLifecycle = "OPEN";
  let prAuthor = "me";
  let prReview = "APPROVED";
  let prChecks = "SUCCESS";
  let prMergeState = "CLEAN";
  const mergedCalls = [];
  const mGithub = {
    async resolveTarget() { return target; },
    async fetchSnapshot() {
      return {
        target,
        title: "Merge lifecycle PR",
        prAuthor,
        state: prLifecycle,
        isDraft: false,
        headRefName: "feat/merge-me",
        headRefOid: "1ca60d9f71000000000000000000000000000000",
        baseRefName: "main",
        viewerLogin: "me",
        reviewDecision: prReview,
        mergeable: "MERGEABLE",
        mergeStateStatus: prMergeState,
        checksState: prChecks,
        allowedMergeMethods: ["squash", "rebase"],
        reviews: [],
        conversationComments: [],
        threads: [],
        fetchedAt: 100_000,
      };
    },
    async replyToThread() {},
    async replyToConversation() {},
    async resolveThread() {},
    async mergePullRequest(t, oid, method) {
      mergedCalls.push({ number: t.number, oid, method });
      return { sha: "362e2cee1d000000000000000000000000000000" };
    },
    async inspectCheckout() { return { root: "/tmp/repo", branch: "feat/merge-me", head: "1ca60d9f71000000000000000000000000000000", dirty: false }; },
    async pushBranch(_c, _b, h) { return h; },
  };
  const mCtx = {
    cwd: "/tmp/repo",
    hasUI: true,
    agent: { kind: "main" },
    isIdle: () => true,
    setInterval: () => 1,
    setTimeout: () => 2,
    clearTimer: () => {},
    ui: {
      notify: (msg, level) => mNotices.push({ msg, level }),
      setWidget: (k, val) => mWidgets.set(k, val),
      setStatus: (k, val) => mStatuses.set(k, val),
    },
  };
  registerPrWatch({
    zod: schema,
    getSessionName: () => "merge-session",
    on() {},
    registerCommand: (name, def) => mCommands.set(name, def),
    registerTool() {},
    registerTranscriptPresenter() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    sendMessage() {},
    appendEntry() {},
  }, {
    github: mGithub,
    attention: {
      holdBlocked() {
        mHolds++;
        let done = false;
        return () => { if (!done) { done = true; mHolds--; } };
      },
      notify() {},
    },
  });

  // Case A: External merge detected on poll -> auto-stops & unmounts widget/status/attention completely!
  await mCommands.get("watch").handler("--merge", mCtx);
  assert.ok(mWidgets.get("pr-watch") !== undefined, "watch widget mounted");
  assert.equal(mHolds, 1, "ready_to_merge acquires OSC 7501 blocked attention hold");
  prLifecycle = "MERGED";
  await mCommands.get("watch").handler("now", mCtx);
  assert.equal(mWidgets.get("pr-watch"), undefined, "external PR merge unmounts watch card");
  assert.equal(mStatuses.get("pr-watch"), undefined, "external PR merge clears status text");
  assert.equal(mHolds, 0, "external PR merge releases blocked attention hold");

  // Case B: User clicks Merge button on ready_to_merge card -> merges via GitHub & unmounts watch card!
  prLifecycle = "OPEN";
  await mCommands.get("watch").handler("--merge", mCtx);
  assert.equal(mHolds, 1);
  const readyCard = mWidgets.get("pr-watch")();
  readyCard.handlers.onAction("merge");
  await new Promise(r => setTimeout(r, 0));
  assert.equal(mergedCalls.length, 1);
  assert.equal(mergedCalls[0].method, "squash");
  assert.equal(mWidgets.get("pr-watch"), undefined, "clicking Merge auto-stops & unmounts watch card");
  assert.equal(mStatuses.get("pr-watch"), undefined, "clicking Merge clears status text");
  assert.equal(mHolds, 0, "clicking Merge releases blocked attention hold");

  // Case C: Watching someone else's approved green PR with --auto-merge holds safely (no merge, no attention hold),
  // warns the user, allows explicit /watch merge, and auto-merges only if --merge-others is passed!
  prAuthor = "alice";
  mergedCalls.length = 0;
  mNotices.length = 0;
  await mCommands.get("watch").handler("--auto-merge", mCtx);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(mergedCalls.length, 0, "--auto-merge must NOT merge someone else's PR");
  assert.equal(mHolds, 0, "must NOT acquire merge attention hold on someone else's PR");
  assert.ok(mWidgets.get("pr-watch") !== undefined, "watch stays active in polling");
  assert.equal(mNotices.at(-1).level, "warning");
  assert.match(mNotices.at(-1).msg, /held: authored by @alice/);

  // Explicit /watch merge still merges someone else's PR and unmounts!
  await mCommands.get("watch").handler("merge", mCtx);
  assert.equal(mergedCalls.length, 1);
  assert.equal(mWidgets.get("pr-watch"), undefined, "explicit /watch merge stops and unmounts watch card");

  // Explicit --auto-merge --merge-others auto-merges someone else's PR!
  mergedCalls.length = 0;
  await mCommands.get("watch").handler("--auto-merge --merge-others", mCtx);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(mergedCalls.length, 1);
  assert.equal(mWidgets.get("pr-watch"), undefined);
}

// 14. Re-review UI rendering: card status, reviewing badge, "reviewed" wave card/dashboard/compact transcript, and tool payloads.
{
  const reviewingState = {
    ...baseState,
    prAuthor: "alice",
    viewerLogin: "me",
    reviewDecision: "CHANGES_REQUESTED",
    viewerReviewRequested: true,
    phase: "evaluating",
    pendingItems: [],
    activeBatch: {
      waveNumber: 4,
      dispatchedAt: 200_000,
      headOid: "bbb2222000000000000000000000000000000000",
      items: [{
        kind: "review_request",
        id: "RRE_9",
        author: "alice",
        authorAssociation: "MEMBER",
        trusted: true,
        body: "Re-review requested by @alice on bbb2222.",
        createdAt: "2026-12-08T10:30:00Z",
        updatedAt: "2026-12-08T10:30:00Z",
        isReReview: true,
      }],
    },
  };
  const cardText = JSON.stringify(renderWatchWidget(reviewingState, 200_000, undefined, mockRt));
  assert.match(cardText, /Wave #4 reviewing/, "dock card shows reviewing badge on review_request wave");
  assert.match(cardText, /re-review requested/, "dock card shows re-review requested status");
  assert.match(formatWatchStatus(reviewingState, 200_000), /reviewing wave #4/);

  const firstReviewCardText = JSON.stringify(renderWatchWidget(
    { ...baseState, reviewDecision: null, viewerReviewRequested: true, phase: "polling", pendingItems: [] },
    200_000,
    undefined,
    mockRt,
  ));
  assert.match(firstReviewCardText, /review requested/);

  const reviewedWave = {
    waveNumber: 4,
    completedAt: 205_000,
    target,
    headOid: "bbb2222000000000000000000000000000000000",
    summary: "Reviewed fixes on bbb2222",
    verdicts: [{
      itemId: "RRE_9",
      author: "alice",
      trusted: true,
      isOutdated: false,
      verdict: "reviewed",
      summary: "All prior threads addressed; ready to approve",
      resolveRequested: false,
      resolveAllowed: false,
      status: "skipped",
    }],
  };
  const waveCardText = JSON.stringify(renderWaveCard(reviewedWave, { expanded: true }, mockRt));
  assert.match(waveCardText, /1 reviewed/, "wave card shows reviewed badge");
  assert.match(waveCardText, /PR review/, "wave card labels review_request item as PR review");

  const dashNode = renderWatchDashboard(
    { ...baseState, phase: "polling", pendingItems: [], waves: [reviewedWave] },
    210_000,
    () => {},
    () => {},
    { initialTab: "waves" },
    mockRt,
  );
  const dashText = JSON.stringify(dashNode.props.children.props.children());
  assert.match(dashText, /1 reviewed/);
  assert.match(dashText, /PR review/);

  const compact = compactWatchRecord({
    wave: reviewedWave,
    appliedCount: 0,
    pendingApprovalCount: 0,
    skippedCount: 1,
    failedCount: 0,
    notes: [],
  });
  assert.ok(compact);
  const compactRowText = compact.compact.rows[0].map(s => s.t).join("");
  assert.match(compactRowText, /✓/);
  assert.match(compactRowText, /PR review/);

  // pr_feedback_fetch exposes viewerReviewRequest, viewerLatestReview, and viewer-authored unresolvedThreads,
  // and pr_watch_record accepts verdict: "reviewed".
  const tools = new Map();
  const rCommands = new Map();
  const postedReviews = [];
  const approvals = [];
  const notices = [];
  let ready = false;
  registerPrWatch({
    zod: schema,
    getSessionName: () => "review-session",
    on() {},
    registerCommand: (name, def) => rCommands.set(name, def),
    registerTool: def => tools.set(def.name, def),
    registerTranscriptPresenter() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    sendMessage() {},
    appendEntry() {},
  }, {
    github: {
      async resolveTarget() { return target; },
      async fetchSnapshot() {
        return {
          target,
          title: "Review PR",
          prAuthor: "alice",
          checksState: "SUCCESS",
          state: "OPEN",
          isDraft: false,
          headRefName: "feat/fix",
          headRefOid: "bbb2222000000000000000000000000000000000",
          baseRefName: "main",
          viewerLogin: "me",
          viewerReviewRequest: { id: "RRE_9", requestId: "PRR_req_9", requestedBy: "alice", requestedAt: "2026-12-08T10:30:00Z" },
          viewerLatestReview: { id: "PRR_prev", state: "CHANGES_REQUESTED", submittedAt: "2026-12-08T10:00:00Z", commitOid: "aaa1111000000000000000000000000000000000" },
          reviews: [],
          conversationComments: [],
          threads: [{
            id: "T_open",
            isResolved: ready,
            isOutdated: false,
            path: "src/app.ts",
            line: 12,
            originalLine: 12,
            comments: [{
              id: "C_me",
              author: "me",
              authorAssociation: "MEMBER",
              body: "Check empty array case",
              createdAt: "2026-12-08T09:55:00Z",
              updatedAt: "2026-12-08T09:55:00Z",
            }],
          }],
          fetchedAt: 200_000,
        };
      },
      async replyToThread() {},
      async replyToConversation(t, body) { postedReviews.push({ pr: t.number, body }); },
      async approvePullRequest(t, oid) { approvals.push([t.number, oid]); },
      async resolveThread() {},
      async inspectCheckout() { return { root: "/tmp/repo", branch: "feat/fix", head: "bbb2222000000000000000000000000000000000", dirty: false }; },
      async pushBranch(_c, _b, h) { return h; },
    },
  });

  const fetchOut = await tools.get("pr_feedback_fetch").execute("call-1", {}, undefined, undefined, { cwd: "/tmp/repo" });
  const fetchText = fetchOut.content[0].text;
  assert.match(fetchText, /"viewerReviewRequest"/);
  assert.match(fetchText, /"viewerLatestReview"/);
  assert.match(fetchText, /"unresolvedThreads"/);
  assert.match(fetchText, /Check empty array case/);

  const rCtx = {
    cwd: "/tmp/repo",
    hasUI: true,
    agent: { kind: "main" },
    isIdle: () => true,
    setInterval: () => 1,
    setTimeout: () => 2,
    clearTimer: () => {},
    ui: { notify(msg) { notices.push(msg); }, setWidget() {}, setStatus() {} },
  };
  const reply = "The empty array case is fixed at bbb2222.";
  for (const args of ["--ask", "--auto"]) {
    await rCommands.get("watch").handler(args, rCtx);
    const recordOut = await tools.get("pr_watch_record").execute(
      "call-2",
      {
        summary: "Reviewed bbb2222",
        verdicts: [{ itemId: "RRE_9", threadId: "", fixedCommit: "", verdict: "reviewed", summary: "Empty array case fixed", reply }],
      },
      undefined,
      undefined,
      rCtx,
    );
    assert.equal(recordOut.details.pendingApprovalCount, args === "--auto" ? 0 : 1);
    assert.deepEqual(postedReviews, args === "--auto" ? [{ pr: target.number, body: reply }] : []);
    assert.deepEqual(approvals, [], "posting the review summary alone must not approve");
  }

  ready = true;
  await rCommands.get("watch").handler("--auto", rCtx);
  const approved = await tools.get("pr_watch_record").execute("approve-review", {
    summary: "Ready", approveCommit: reviewedWave.headOid,
    verdicts: [{ itemId: "RRE_9", verdict: "reviewed", summary: "Verified the fix" }],
  }, undefined, undefined, rCtx);
  assert.deepEqual(approvals, [[target.number, reviewedWave.headOid]]);
  assert.match(approved.content[0].text, /confirmed your approval.*bbb2222.*stopped/);
  assert.match(JSON.stringify(renderWatchRecordResult(approved, {}, mockRt)), /confirmed your approval/);
  assert.match(JSON.stringify(compactWatchRecord(approved.details)), /confirmed your approval/);
  await rCommands.get("watch").handler("status", rCtx);
  assert.equal(notices.at(-1), "No active PR watch.");
}

console.log("pr-watch ui and extension tests passed");
TS
