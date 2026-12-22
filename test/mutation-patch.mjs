/**
 * 变异补丁支持：logic 变异除 {path,find,replace} 外，还能直接应用 unified diff。
 *
 * 覆盖三种入口：inline patch 文本、worktree 内 .patch 文件路径、mutations[].patchFile。
 * 语义不变：基线通过 → 应用补丁 → 测试必须失败（killed）→ 反向应用并按原字节恢复。
 * 另测非法补丁 fail-closed（verdict=error，工作区不变）与“存活补丁”weak test。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.mutation-patch-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'patch@example.com')
git(ROOT, 'config', 'user.name', 'Patch')
writeFileSync(join(ROOT, 'package.json'), JSON.stringify({ name: 'patch-fixture', private: true, type: 'module' }, null, 2))
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const campaign = await core.initCampaign(ROOT, {
  goal: '验证 unified diff 变异',
  invariants: [{ id: 'C1', statement: 'add 返回正确和' }],
  entrypoints: [],
  batches: [{
    id: 'A',
    title: '补丁变异批次',
    coupling: 'low',
    scope: ['src/new/', 'test/'],
    acceptance: ['node test/new.test.js'],
    invariants: ['C1'],
    requireMutation: true,
  }],
})
const dispatched = await core.dispatchBatches(ROOT, campaign, ['A'])
assert.equal(dispatched[0].ok, true, JSON.stringify(dispatched))
const worktree = dispatched[0].worktree

mkdirSync(join(worktree, 'src', 'new'), { recursive: true })
mkdirSync(join(worktree, 'test'), { recursive: true })
const addSource = 'export function add(a, b) {\n  return a + b\n}\n'
writeFileSync(join(worktree, 'src', 'new', 'add.js'), addSource)
writeFileSync(join(worktree, 'test', 'new.test.js'),
  "import assert from 'node:assert/strict'\nimport { add } from '../src/new/add.js'\nassert.equal(add(2, 3), 5)\nconsole.log('new tests passed')\n")
git(worktree, 'add', '-A')
git(worktree, 'commit', '-m', 'feat(new): add 与单测')

const baseline = await core.runProbe(ROOT, campaign, {
  cmd: 'node test/new.test.js', batch: 'A', label: 'baseline-pass', invariants: ['C1'],
})
assert.equal(baseline.record.pass, true, JSON.stringify(baseline.record))

const killPatch = [
  'diff --git a/src/new/add.js b/src/new/add.js',
  '--- a/src/new/add.js',
  '+++ b/src/new/add.js',
  '@@ -1,3 +1,3 @@',
  ' export function add(a, b) {',
  '-  return a + b',
  '+  return a - b',
  ' }',
  '',
].join('\n')

// 1) inline patch 文本 → 击杀
const inline = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  patch: killPatch,
  note: 'inline unified diff 变异',
})
assert.equal(inline.record.strategy, 'logic')
assert.equal(inline.record.trialCount, 1)
assert.equal(inline.record.killed, true, JSON.stringify(inline.record.trials))
assert.equal(inline.record.verdict, 'killed')
assert.equal(inline.record.restoreOk, true)
assert.equal(inline.record.mutations[0].kind, 'patch')
assert.deepEqual(inline.record.mutations[0].paths, ['src/new/add.js'])
assert.deepEqual(inline.record.trials[0].kinds, ['patch'])
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource, '补丁必须按原字节恢复')
assert.match(core.mutationText(inline.record), /trial 1: src\/new\/add\.js/)
console.log('✓ inline patch 变异 → killed，源码按原字节恢复')

// 2) worktree 内 .patch 文件路径（top-level patch 传路径）
writeFileSync(join(worktree, '.mutation-kill.patch'), killPatch)
const fromFile = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  patch: '.mutation-kill.patch',
})
assert.equal(fromFile.record.killed, true, JSON.stringify(fromFile.record.trials))
assert.equal(fromFile.record.mutations[0].label, '.mutation-kill.patch')
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource)
console.log('✓ patch 传 .patch 文件路径 → killed')

// 3) mutations[].patchFile
const viaPatchFile = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  mutations: [{ patchFile: '.mutation-kill.patch' }],
})
assert.equal(viaPatchFile.record.killed, true, JSON.stringify(viaPatchFile.record.trials))
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource)
console.log('✓ mutations[].patchFile → killed')

// 4) 存活补丁 → weak test，不计击杀
const survivePatch = killPatch.replace('+  return a - b', '+  return a + b + 0')
const survived = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  patch: survivePatch,
})
assert.equal(survived.record.killed, false, JSON.stringify(survived.record.trials))
assert.equal(survived.record.verdict, 'survived')
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource)
console.log('✓ 存活补丁 → survived（weak test），不误判击杀')

// 5) 非法补丁 / 越界 patchFile → fail-closed，工作区不变
const invalid = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  patch: 'diff --git a/src/new/add.js b/src/new/add.js\n--- a/src/new/add.js\n+++ b/src/new/add.js\n@@ -1,3 +1,3 @@\n-not-the-actual-line\n+broken\n',
})
assert.equal(invalid.record.verdict, 'error', JSON.stringify(invalid.record))
assert.match(invalid.record.reason, /补丁/)
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource)

const escape = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  mutations: [{ patchFile: '../outside.patch' }],
})
assert.equal(escape.record.verdict, 'error')
assert.match(escape.record.reason, /相对路径/)
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource)
console.log('✓ 非法补丁 / 越界路径 → error，工作区不变')

// 6) replace 与 patch 混合（combine=true 一次 trial）
const mixed = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  combine: true,
  mutations: [
    { path: 'src/new/add.js', find: 'return a + b', replace: 'return a + b' },
    { patch: '.mutation-kill.patch' },
  ],
})
assert.equal(mixed.record.trialCount, 1)
assert.equal(mixed.record.killed, true, JSON.stringify(mixed.record.trials))
assert.deepEqual(mixed.record.trials[0].kinds, ['replace', 'patch'])
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource)
console.log('✓ replace + patch 混合 trial → killed，恢复一致')

console.log('\nMUTATION-PATCH: ALL PASS')
