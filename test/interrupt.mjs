/**
 * 中断/超时回归（对应“卡了 30 分钟、中断不了”）：
 * 1) 子进程树：命令派生的孙进程占着 stdout 时，超时/AbortSignal 必须杀掉整棵树并很快返回；
 * 2) battle_mutation：在变异运行中取消 → 不判击杀、恢复工作区、立刻返回；
 * 3) battle_merge(integration:true)：验收命令运行中取消 → 主工作树/基线不动、立刻返回。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)
const freshRepo = (name) => {
  const root = join(process.cwd(), name)
  if (existsSync(root)) rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.email', 'interrupt@example.com')
  git(root, 'config', 'user.name', 'Interrupt')
  writeFileSync(join(root, 'README.md'), 'interrupt fixture\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'chore: fixture')
  return root
}

// ── 1) 进程树：孙进程占 stdout ──────────────────────────────
const ROOT = freshRepo('.interrupt-repo')
writeFileSync(join(ROOT, 'tree.cjs'), [
  "const { spawn } = require('node:child_process')",
  "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' })",
  "setTimeout(() => {}, 60000)",
  '',
].join('\n'))

let started = Date.now()
const timed = await core.runCommand('node tree.cjs', { cwd: ROOT, timeoutMs: 500 })
assert.equal(timed.timedOut, true, '应超时')
assert.ok(Date.now() - started < 8000, `超时应快速返回，实际 ${Date.now() - started}ms`)

{
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  started = Date.now()
  const aborted = await core.runCommand('node tree.cjs', { cwd: ROOT, timeoutMs: 30_000, signal: controller.signal })
  assert.equal(aborted.aborted, true, '应被中断')
  assert.ok(Date.now() - started < 8000, `中断应快速返回，实际 ${Date.now() - started}ms`)
}
console.log('✓ 超时/中断杀整棵进程树（孙进程占 stdout 也能快速返回）')

// ── 2) 变异运行中取消 ───────────────────────────────────────
const campaign = await core.initCampaign(ROOT, {
  goal: '中断回归',
  invariants: [{ id: 'C8', statement: '并发安全' }],
  entrypoints: [],
  batches: [{ id: 'E', invariants: ['C8'], acceptance: ['node -e "process.exit(0)"'], requireMutation: true, scope: ['src/', 'run.mjs'] }],
})
const dispatched = await core.dispatchBatches(ROOT, campaign, ['E'])
assert.equal(dispatched[0].ok, true, JSON.stringify(dispatched))
const wt = dispatched[0].worktree
mkdirSync(join(wt, 'src'), { recursive: true })
writeFileSync(join(wt, 'src', 'impl.mjs'), 'export const deadlock = true\n')
writeFileSync(join(wt, 'run.mjs'), [
  "import { deadlock } from './src/impl.mjs'",
  'if (!deadlock) {',
  "  console.log('mutated: simulating deadlock')",
  '  setTimeout(() => {}, 60000)',
  '} else {',
  "  console.log('ok')",
  '  process.exit(0)',
  '}',
  '',
].join('\n'))
git(wt, 'add', '-A')
git(wt, 'commit', '-m', 'feat: baseline fix')

const controller = new AbortController()
let abortTriggered = false
const poll = setInterval(() => {
  try {
    if (!abortTriggered && readFileSync(join(wt, 'src', 'impl.mjs'), 'utf8').includes('deadlock = false')) {
      abortTriggered = true
      controller.abort()
    }
  } catch { /* 忽略 */ }
}, 20)
started = Date.now()
const mutated = await core.runMutation(ROOT, campaign, {
  batch: 'E',
  testCmd: 'node run.mjs',
  mutations: [{ path: 'src/impl.mjs', find: 'deadlock = true', replace: 'deadlock = false' }],
  invariants: ['C8'],
  signal: controller.signal,
})
clearInterval(poll)
assert.equal(abortTriggered, true, '测试应触发到变异运行中的取消')
assert.ok(Date.now() - started < 10_000, `变异取消应快速返回，实际 ${Date.now() - started}ms`)
assert.equal(mutated.record.aborted, true, JSON.stringify({ verdict: mutated.record.verdict, aborted: mutated.record.aborted, trials: mutated.record.trials }))
assert.equal(mutated.record.killed, false, '被中断的变异不能判击杀')
assert.equal(mutated.record.verdict, 'inconclusive')
assert.equal(mutated.record.restoreOk, true, '中断后必须恢复工作区')
assert.equal(readFileSync(join(wt, 'src', 'impl.mjs'), 'utf8').trim(), 'export const deadlock = true')
console.log('✓ 变异运行中取消：不判击杀、恢复工作区、快速返回')

// ── 3) 集成合流验收中取消 ───────────────────────────────────
const ROOT2 = freshRepo('.interrupt-merge-repo')
const campaign2 = await core.initCampaign(ROOT2, {
  goal: '合流中断',
  invariants: [{ id: 'C1', statement: '一' }],
  entrypoints: [],
  batches: [{ id: 'A', invariants: ['C1'], acceptance: ['node slow.cjs'], requireMutation: false, scope: ['slow.cjs', 'src/'] }],
})
const dispatched2 = await core.dispatchBatches(ROOT2, campaign2, ['A'])
assert.equal(dispatched2[0].ok, true, JSON.stringify(dispatched2))
const wt2 = dispatched2[0].worktree
writeFileSync(join(wt2, 'slow.cjs'), "setTimeout(() => { console.log('done'); process.exit(0) }, 60000)\n")
git(wt2, 'add', '-A')
git(wt2, 'commit', '-m', 'feat: slow acceptance')
await core.runProbe(ROOT2, campaign2, { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'acceptance-ok', invariants: ['C1'] })
const mainBefore = git(ROOT2, 'rev-parse', 'main').trim()
const mergeController = new AbortController()
setTimeout(() => mergeController.abort(), 900)
started = Date.now()
const mergeResult = await core.mergeTrain(ROOT2, campaign2, ['A'], { integration: true, signal: mergeController.signal })
assert.ok(Date.now() - started < 10_000, `验收取消应快速返回，实际 ${Date.now() - started}ms`)
assert.ok(mergeResult.some((item) => !item.ok && item.stage === 'acceptance'), JSON.stringify(mergeResult))
assert.equal(git(ROOT2, 'rev-parse', 'main').trim(), mainBefore, '验收中断时 main 不应被移动')
console.log('✓ 集成合流验收中取消：快速返回且 main 保持原状')

console.log('\nINTERRUPT: ALL PASS')
