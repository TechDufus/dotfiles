#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/omp-bench.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch" XDG_STATE_HOME="$scratch/state" XDG_CONFIG_HOME="$scratch/config" XDG_DATA_HOME="$scratch/data" XDG_CACHE_HOME="$scratch/cache"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR
mkdir "$scratch/repo" "$scratch/other"
git -C "$scratch/repo" init -q -b main
git -C "$scratch/other" init -q -b main
printf '12345678' > "$scratch/repo/input"
git -C "$scratch/repo" add input
git -C "$scratch/repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgSign=false commit -qm initial
bun - "$root/modules/omp/extensions/bench" "$scratch" <<'TS'
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const [, , directory, tmp] = process.argv;
const { compare, measurement } = await import(join(directory, 'evidence.ts'));
const { history, repository, resolveRef } = await import(join(directory, 'history.ts'));
const { default: extension } = await import(join(directory, 'index.ts'));
const cwd = join(tmp, 'repo');
const repo = await repository(cwd);

const lower = { name: 'latency', unit: 'ms', direction: 'lower', samples: [19, 20, 21, 20, 19, 20, 21] };
const higher = { name: 'quality', unit: '%', direction: 'higher', samples: [94, 95, 95, 96, 97, 96, 96] };
const base = { suite: 'query', dataset: 'cases.v1', environment: 'local', label: 'before', metrics: [lower, higher] };
const candidate = {
  ...base, label: 'after',
  metrics: [
    { ...higher, samples: [90, 91, 88, 90, 90, 90, 91] },
    { ...lower, samples: [10, 11, 12, 11, 10, 11, 10] },
  ],
};

// Sorting: worse first, then better. Confidence is strong (p < 0.05) at n=7/7.
const comparison = compare(base, candidate);
assert.equal(comparison.outcome, 'mixed');
assert.equal(comparison.headline, '1 worse · 1 better');
assert.deepEqual(
  comparison.differences.map(d => [d.name, d.outcome, d.confidence, d.delta]),
  [['quality', 'worse', 'strong', -6], ['latency', 'better', 'strong', -9]],
);

// Context mismatches remain strictly not comparable.
assert.equal(compare(base, { ...candidate, dataset: 'different' }).outcome, 'not comparable');
assert.equal(compare(base, { ...candidate, environment: 'different' }).outcome, 'not comparable');
assert.equal(compare(base, { ...base, metrics: [lower] }).differences.find(d => d.name === 'quality').outcome, 'not comparable');

// Single-run, noisy, exact, minDelta, zero-baseline, and binary pass-rate behavior.
const run = (samples, extras = {}) => ({ ...base, metrics: [{ ...lower, samples, ...extras }] });
const single = compare(run([10]), run([6]));
assert.equal(single.outcome, 'better');
assert.equal(single.differences[0].confidence, 'single');
assert.match(single.headline, /1 better · single run/);

const lowN = compare(run([10, 12, 11]), run([14, 15, 16]));
assert.equal(lowN.outcome, 'worse');
assert.equal(lowN.differences[0].confidence, 'low-n');
assert.match(lowN.headline, /1 worse · low-n/);

const noisy = compare(run([1, 1, 1, 5, 6, 7, 8]), run([1, 2, 3, 4, 5, 6, 7]));
assert.equal(noisy.differences[0].outcome, 'better');
assert.equal(noisy.differences[0].confidence, 'noisy');

const exact = compare(run([16, 16, 16]), run([9, 9, 9]));
assert.equal(exact.differences[0].outcome, 'better');
assert.equal(exact.differences[0].confidence, 'exact');

assert.equal(compare(run(Array(7).fill(20), { minDelta: 2 }), run(Array(7).fill(19), { minDelta: 2 })).outcome, 'same');
assert.equal(compare(run(Array(7).fill(0)), run(Array(7).fill(5))).differences[0].percent, undefined);

// Binary 0/1 flags use pass rate (mean) instead of median, so 1/7 -> 7/7 is strong better!
const binA = { ...base, metrics: [{ name: 'passed', unit: 'flag', direction: 'higher', samples: [1, 0, 0, 0, 0, 0, 0] }] };
const binB = { ...base, metrics: [{ name: 'passed', unit: 'flag', direction: 'higher', samples: [1, 1, 1, 1, 1, 1, 1] }] };
const binDiff = compare(binA, binB).differences[0];
assert.equal(binDiff.kind, 'binary');
assert.equal(binDiff.outcome, 'better');
assert.equal(binDiff.confidence, 'strong');

// Multi-scenario rollup groups by metric name and highlights worse scenarios first.
const multiA = {
  ...base, metrics: [
    { name: 'meets', scenario: 'r01', unit: '%', direction: 'higher', samples: [100, 100, 100] },
    { name: 'meets', scenario: 'r02', unit: '%', direction: 'higher', samples: [100, 100, 100] },
    { name: 'meets', scenario: 'r03', unit: '%', direction: 'higher', samples: [0, 0, 0] },
  ],
};
const multiB = {
  ...base, metrics: [
    { name: 'meets', scenario: 'r01', unit: '%', direction: 'higher', samples: [100, 100, 100] },
    { name: 'meets', scenario: 'r02', unit: '%', direction: 'higher', samples: [0, 0, 0] },
    { name: 'meets', scenario: 'r03', unit: '%', direction: 'higher', samples: [0, 0, 0] },
  ],
};
const rolled = compare(multiA, multiB);
assert.equal(rolled.groups.length, 1);
assert.equal(rolled.groups[0].outcome, 'worse');
assert.equal(rolled.groups[0].worse, 1);
assert.equal(rolled.groups[0].same, 2);
assert.equal(rolled.groups[0].rows[0].scenario, 'r02');

// Input validation guards.
assert.throws(() => measurement(run([])), /samples/);
assert.throws(() => measurement(run([Number.NaN])), /samples/);
assert.throws(() => measurement({ ...base, metrics: [lower, lower] }), /duplicate/);
assert.throws(() => measurement({ ...base, dataset: 'a raw question goes here' }), /non-sensitive/);

// Exercise command, completion, event, and tool boundaries.
const hooks = new Map();
let tool, command, complete, draft;
const schema = new Proxy(() => schema, { get: () => schema });
const notices = [];
const ctx = { cwd, hasUI: false, agent: { kind: 'main' }, ui: { notify: t => notices.push(t), pasteToEditor: t => { draft = t; }, setWidget() {} } };
extension({
  zod: schema,
  registerCommand: (_, d) => { command = d.handler; complete = d.getArgumentCompletions; },
  registerTool: d => { tool = d; },
  on: (n, h) => hooks.set(n, h),
  events: { on: (n, h) => hooks.set(n, h) },
});
const call = async args => (await tool.execute('test', args, undefined, undefined, ctx)).content[0].text;
await hooks.get('session_start')({}, ctx);

await writeFile(join(cwd, 'metrics.json'), '{}');
await writeFile(join(cwd, 'notes.txt'), 'skip');
await mkdir(join(cwd, 'sub'));
assert.deepEqual(complete('').map(i => i.label), ['record', 'history', 'show', 'compare', 'export', 'close', 'help']);
assert.deepEqual(complete('re').map(i => i.value), ['record ']);
assert.deepEqual(complete('record ').map(i => i.label), ['sub/', 'metrics.json']);
assert.deepEqual(complete('show ').map(i => i.value), ['show last']);

const revision = await resolveRef(repo, 'main');
let receipt;
const acknowledge = id => { receipt = id; };
await hooks.get('bench:record')({ measurement: { ...base, transcript: 'private-text', metrics: [{ ...lower, log: 'private-log' }, higher] }, revision, acknowledge });
const [first] = await history(repo);
assert.equal(receipt, first.id);
await hooks.get('bench:record')({ measurement: run([1e200]), revision, acknowledge });
assert.equal(receipt, undefined, 'rejected data must not receive a run ID');
assert.match(notices.pop(), /samples/);

const file = join(repo.dir, first.id + '.json');
assert.doesNotMatch(await readFile(file, 'utf8'), /private-/);
assert.equal((await stat(file)).mode & 0o077, 0);

assert.match(await call({ action: 'record', data: JSON.stringify(candidate) }), /1 worse · 1 better/);
const second = (await history(repo)).find(r => r.id !== first.id);

// Selectors work by Git ref, #index, label, and run ID.
assert.match(await call({ action: 'compare', ids: ['main', second.id] }), /latency.*20.*11.*better/);
assert.match(await call({ action: 'compare', ids: ['#2', '#1'] }), /quality.*96.*90.*worse/);
assert.match(await call({ action: 'compare', ids: ['before', 'after'] }), /1 worse · 1 better/);
assert.deepEqual(await history(await repository(join(tmp, 'other'))), []);
await assert.rejects(call({ action: 'compare', ids: ['nonexistent', second.id] }), /No matching recorded run/);

assert.deepEqual(complete('show ').map(i => i.value), ['show last', `show ${second.id}`, `show ${first.id}`]);
assert.deepEqual(complete('compare ').map(i => i.value), [`compare ${second.id} `, `compare ${first.id} `]);
assert.deepEqual(complete(`compare ${first.id} `).map(i => i.value), [`compare ${first.id} last`, `compare ${first.id} ${second.id}`]);

await command('compare ' + first.id + ' ' + second.id, ctx);
await command('export', ctx);
assert.match(draft, /quality.*worse/);
assert.equal((await history(repo)).length, 2);

// RPC fallback: string-array widget with headline and Markdown/empty notices.
const rpcWidgets = [];
const rpcNotices = [];
const rpcCtx = {
  cwd, hasUI: true, mode: 'rpc', agent: { kind: 'main' },
  ui: {
    notify: t => rpcNotices.push(t),
    pasteToEditor() {},
    setWidget: (key, body) => rpcWidgets.push({ key, body }),
    custom: async () => undefined,
  },
};
await command('', rpcCtx);
assert.equal(rpcWidgets.length, 1);
assert.ok(Array.isArray(rpcWidgets[0].body), 'RPC setWidget must pass a string array');
assert.match(rpcWidgets[0].body[0], /Bench · query · 1 worse · 1 better/);
assert.match(rpcNotices.pop(), /latency.*better/);

const emptyRpcCtx = { ...rpcCtx, cwd: join(tmp, 'other') };
await command('', emptyRpcCtx);
assert.equal(rpcWidgets.length, 1, 'empty /bench must not pin an empty widget');
assert.match(rpcNotices.pop(), /No runs recorded yet/);

console.log('Bench comparison, rollups, selectors, private history, export, and RPC fallback passed');
TS
