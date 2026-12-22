/**
 * 回归测试：外部/旧版 campaign.json + 被占用状态目录 + 清理失败 不得再抛
 * `paths[1]` TypeError 或 EPERM。
 *
 * 场景来自真实故障：仓库里已有一个别的实现写入的 .battle/campaign.json
 * （stage=sealed、batch 没有 worktree 字段、分支 agent/ng-a），且 .battle 目录
 * 被 WSL 进程占用。旧版 battle_seal 在清理 worktree 时 path.resolve(undefined)
 * 抛 TypeError；旧版 battle_init 递归删除 .battle 抛 EPERM。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.regression-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'regression@example.com')
git(ROOT, 'config', 'user.name', 'Regression')
writeFileSync(join(ROOT, 'README.md'), 'fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

// ── 1. 外部实现写入的 campaign.json（stage=sealed，batch 无 worktree 字段）──
mkdirSync(join(ROOT, '.battle', 'worktrees', 'a'), { recursive: true })
writeFileSync(join(ROOT, '.battle', 'worktrees', 'a', 'leftover.txt'), 'leftover\n')
writeFileSync(join(ROOT, '.battle', 'campaign.json'), JSON.stringify({
  id: 'battle-20261107222013-ng11',
  goal: '外部实现留下的战役',
  stage: 'sealed',
  baseBranch: 'main',
  invariants: [{ id: 'C1', statement: 'x' }],
  batches: [
    { id: 'A', status: 'merged', branch: 'agent/ng-a', mergeCommit: 'deadbee' },
  ],
}, null, 2))

const loaded = core.loadCampaign(ROOT)
assert.equal(loaded.id, 'battle-20261107222013-ng11')
assert.equal(loaded.batches[0].worktree, join('.battle', 'worktrees', 'a'))
console.log('✓ 外部 campaign 被规范化（worktree 派生），不再 undefined')

// ── 2. cleanupWorktrees 不再抛 TypeError；失败只记录 ──
const cleanup = await core.cleanupWorktrees(ROOT, loaded)
assert.ok(Array.isArray(cleanup.removed) && Array.isArray(cleanup.failures))
console.log('✓ cleanupWorktrees 返回 {removed, failures}，无 TypeError')

// ── 3. battle_init 不再递归删除 .battle：旧文件原样保留，新战役可建立 ──
const first = await core.initCampaign(ROOT, {
  goal: '新战役',
  invariants: [{ id: 'C1', statement: 'y' }],
  entrypoints: [],
  batches: [{ id: 'A', invariants: ['C1'], acceptance: ['node -e "process.exit(0)"'] }],
})
assert.equal(first.schema, 'dsh-battle-tiers/2')
assert.match(first.stateDir, /^\.battle[\\/]campaigns[\\/]battle-/)
assert.ok(existsSync(join(ROOT, '.battle', 'campaign.json')), '旧 campaign.json 必须保留（EPERM 修复）')
assert.ok(existsSync(join(ROOT, '.battle', 'worktrees', 'a', 'leftover.txt')), '旧 worktree 残留必须保留')
assert.equal(core.loadCampaign(ROOT).id, first.id, '指针应指向新战役')
console.log('✓ battle_init 不删除 .battle，旧状态保留，新战役使用 v2 目录')

// ── 4. 旧战役未结案时，force 才能另起新战役 ──
const activeForeign = {
  ...loaded,
  id: 'battle-foreign-active',
  stage: 'planned',
  stateDir: '.battle',
}
writeFileSync(join(ROOT, '.battle', 'campaign.json'), JSON.stringify(activeForeign, null, 2))
// 让指针失效，回退到 legacy
writeFileSync(join(ROOT, '.battle', 'current.json'), JSON.stringify({ stateDir: '.battle' }, null, 2))
await assert.rejects(
  core.initCampaign(ROOT, { goal: 'x', invariants: [], entrypoints: [], batches: [{ id: 'B', acceptance: ['true'] }] }),
  /force=true/,
)
const forced = await core.initCampaign(ROOT, {
  goal: 'x', invariants: [], entrypoints: [], batches: [{ id: 'B', acceptance: ['true'] }], force: true,
})
assert.equal(forced.id.startsWith('battle-'), true)
console.log('✓ 进行中战役需 force=true 才能另起，且不删除旧状态')

// ── 5. seal 的清理失败不应抛错（用空 worktree 列表模拟）──
const emptyCampaign = { ...forced, batches: [] }
const sealed = await core.sealCampaign(ROOT, emptyCampaign)
assert.equal(sealed.sealed, false) // 审计必然 REJECT（无证据），但不应抛错
console.log('✓ 审计 REJECT 时 seal 正常返回，不抛异常')

console.log('\nREGRESSION: ALL PASS')
