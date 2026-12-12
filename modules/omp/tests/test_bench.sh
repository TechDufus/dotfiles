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
import { readFile, writeFile, mkdir, stat, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
const [, , directory, tmp] = process.argv;
const { compare, measurement } = await import(join(directory, 'evidence.ts'));
const { table } = await import(join(directory, 'table.ts'));
const { history, repository, resolveRef } = await import(join(directory, 'history.ts'));
const { default: extension } = await import(join(directory, 'index.ts'));
const cwd = join(tmp,'repo');
const repo = await repository(cwd);
const lower = { name: 'latency', unit: 'ms', direction: 'lower', samples: [19,20,21,20,19,20,21] };
const higher = { name: 'quality', unit: '%', direction: 'higher', samples: [94,95,95,96,97,96,96] };
const base = { suite: 'query', dataset: 'cases.v1', environment: 'local', metrics: [lower,higher] };
const candidate = { ...base, metrics: [{...higher, samples: [90,91,88,90,90,90,91]}, {...lower, samples: [10,11,12,11,10,11,10]}] };
const comparison = compare(base, candidate);
assert.equal(comparison.outcome, 'tradeoff');
assert.deepEqual(comparison.differences.map(d => [d.name,d.outcome,d.delta]), [['latency','improved',-9],['quality','regressed',-6]]);
assert.equal(compare(base, {...candidate, dataset:'different'}).outcome, 'not comparable');
assert.equal(compare(base, {...candidate, environment:'different'}).outcome, 'not comparable');
assert.equal(compare(base, {...base, metrics:[lower]}).outcome, 'not comparable');
const run = (samples, extras = {}) => ({ ...base, metrics: [{...lower, samples, ...extras}] });
assert.equal(compare(run([1]),run([0])).outcome,'inconclusive');
assert.equal(compare(run([1,1,1,5,6,7,8]),run([1,2,3,4,5,6,7])).outcome,'inconclusive');
assert.equal(compare(run(Array(9).fill(20),{minDelta:2}),run(Array(9).fill(19),{minDelta:2})).outcome,'unchanged');
assert.equal(compare(run(Array(7).fill(0)),run(Array(7).fill(5))).differences[0].percent,undefined);
assert.throws(() => measurement(run([])),/samples/);
assert.throws(() => measurement(run([Number.NaN])),/samples/);
assert.throws(() => measurement({...base,metrics:[lower,lower]}),/duplicate/);
assert.throws(() => measurement({...base,dataset:'a raw question goes here'}),/non-sensitive/);
assert.deepEqual(table('name,score\r\n"hello, ""world""",2.8\r\n"new\nline",-1').rows,[['hello, "world"',2.8],['new line',-1]]);
assert.deepEqual(table('key\tdata\n002\t3\nx\t').rows,[['002',3],['x','']]);
assert.deepEqual(table('| x | y |\n| --- | :--: |\n| a\\|b | 4 |').rows,[['a|b',4]]);
assert.deepEqual(table([{a:1},{b:2}]).rows,[[1,null],[null,2]]);
assert.deepEqual(table({a:[1,2],b:[3,4]}).rows,[[1,3],[2,4]]);
assert.throws(() => table('a,b\n"broken'),/Unclosed/);
assert.throws(() => table('a,b\n1'),/fields/);
assert.throws(() => table('a,a\n1,2'),/column/);
assert.throws(() => table('a,b\n'),/data rows/);

// Exercise the same command, event and tool boundaries used by the interactive host.
const hooks = new Map();
let tool, command, complete, draft;
const schema = new Proxy(() => schema,{get: () => schema});
const notices = [];
const ctx = {cwd, hasUI:false, agent:{kind:'main'},ui:{notify: t => notices.push(t), pasteToEditor: t => {draft=t;}, setWidget(){}}};
extension({zod:schema,registerCommand:(_,d)=>{command=d.handler; complete=d.getArgumentCompletions;},registerTool:d=>{tool=d;},on:(n,h)=>hooks.set(n,h),events:{on:(n,h)=>hooks.set(n,h)}});
const call = async args => (await tool.execute('test', args, undefined, undefined, ctx)).content[0].text;
await hooks.get('session_start')({},ctx);

// Subcommand and file argument completions work before and after runs exist.
await writeFile(join(cwd, 'results.csv'), 'a,b\n1,2\n');
await writeFile(join(cwd, 'metrics.json'), '{}');
await writeFile(join(cwd, 'notes.txt'), 'skip');
await mkdir(join(cwd, 'sub'));
assert.deepEqual(complete('').map(i => i.label), ['visualize','record','run','history','show','compare','export','setup','close','help']);
assert.deepEqual(complete('vi').map(i => i.value), ['visualize ']);
assert.deepEqual(complete('visualize ').map(i => i.label), ['sub/', 'metrics.json', 'results.csv']);
assert.deepEqual(complete('record ').map(i => i.label), ['sub/', 'metrics.json']);
assert.deepEqual(complete('show ').map(i => i.value), ['show last']);
await call({action:'visualize',data:'Region,Count\nField,123'});
assert.deepEqual(await history(repo),[]);
await command('export',ctx);
assert.match(draft,/Field \| 123/);
const revision = await resolveRef(repo,'main');
let receipt;
const acknowledge = id => { receipt = id; };
await hooks.get('bench:record')({measurement:{...base,transcript:'private-text',metrics:[{...lower,log:'private-log'},higher]},revision,acknowledge});
const [first] = await history(repo);
assert.equal(receipt, first.id);
await hooks.get('bench:record')({measurement:run([1e200]),revision,acknowledge});
assert.equal(receipt, undefined, 'rejected data must not receive a run ID');
assert.match(notices.pop(), /samples/);
const file = join(repo.dir,first.id+'.json');
assert.doesNotMatch(await readFile(file,'utf8'), /private-/);
assert.equal((await stat(file)).mode & 0o077,0);
assert.match(await call({action:'record',data:JSON.stringify(candidate)}),/tradeoff/);
const second = (await history(repo)).find(r=>r.id!==first.id);
assert.match(await call({action:'compare',ids:['main',second.id]}),/latency.*20.*11.*improved/);
assert.deepEqual(await history(await repository(join(tmp,'other'))),[]);
await assert.rejects(call({action:'compare',ids:['nonexistent',second.id]}),/Nothing was rerun/);
assert.deepEqual(complete('show ').map(i => i.label), ['last', second.id, first.id]);
assert.deepEqual(complete('compare ').map(i => i.value), [`compare ${second.id} `, `compare ${first.id} `]);
assert.deepEqual(complete(`compare ${first.id} `).map(i => i.label), ['last', second.id]);
await command('compare '+first.id+' '+second.id,ctx);
await command('export',ctx);
assert.match(draft,/quality.*regressed/);
assert.equal((await history(repo)).length,2);

// RPC hosts report hasUI=true while custom() returns undefined without mounting.
// Ensure /bench falls back to string-array setWidget and Markdown/empty notices.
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
await command('compare ' + first.id + ' ' + second.id, rpcCtx);
assert.equal(rpcWidgets.length, 1);
assert.ok(Array.isArray(rpcWidgets[0].body), 'RPC setWidget must pass a string array');
assert.match(rpcWidgets[0].body[0], /Bench · query/);
assert.match(rpcNotices.pop(), /latency.*improved/);
const emptyRpcCtx = { ...rpcCtx, cwd: join(tmp, 'other') };
await command('', emptyRpcCtx);
assert.equal(rpcWidgets.length, 1, 'empty /bench must not pin an empty widget');
assert.match(rpcNotices.pop(), /No runs recorded yet/);

// Only explicitly installed local recipes run. The source is copied before the edit;
// the executable receives neither unrelated files nor the caller's environment.
await writeFile(join(repo.dir,'inputs.json'),'["input"]');
await writeFile(join(cwd,'unrelated'),'stay out');
process.env.BENCH_PARENT_ONLY = 'do-not-inherit';
await writeFile(join(repo.dir,'measure'),`#!/bin/sh
set -eu
test -z "\${BENCH_PARENT_ONLY-}" && test ! -f unrelated && test ! -d .git || exit 7
printf 'allowed' > local-write
if (printf 'escaped' > '${tmp}/outside') 2>/dev/null; then exit 8; fi
n=$(wc -c < input)
printf '{"suite":"bytes","dataset":"input","environment":"local","metrics":[{"name":"size","unit":"bytes","direction":"lower","samples":[%s]}]}' "$n"
`,{mode:0o700});
const start = () => hooks.get('before_agent_start')({},ctx);
const stop = () => hooks.get('session_stop')({},ctx);
await start(); await stop();
assert.equal((await history(repo)).length,2,'no repeated checks when input is identical');
await start();
await writeFile(join(cwd,'input'),'abc');
await stop();
assert.equal(existsSync(join(tmp,'outside')), false, 'runner wrote outside the scratch directory');
const unavailable = process.platform === 'linux' && !existsSync('/usr/bin/bwrap');
const pair = (await history(repo)).filter(r=>r.suite==='bytes');
if (unavailable) {
  assert.match(notices.pop(), /bwrap/, 'missing isolation must stop automatic runs');
  assert.deepEqual(pair, []);
} else {
  assert.deepEqual(notices,[]);
  assert.equal(pair.length,2);
  assert.deepEqual(pair.find(r=>r.revision===revision).metrics[0].samples,[8]);
  assert.deepEqual(pair.find(r=>r.revision.startsWith(revision+'+')).metrics[0].samples,[3]);
}
await unlink(join(cwd,'input'));
await symlink('unrelated',join(cwd,'input'));
await start();
assert.match(notices.at(-1),/symlinks/);
assert.equal((await history(repo)).length,unavailable ? 2 : 4);
console.log('Bench imports, comparison, private history, export, repository event and isolated checks passed');
TS
