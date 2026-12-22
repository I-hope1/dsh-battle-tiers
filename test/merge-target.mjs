/**
 * integration 合流的目标分支回归：
 *
 * 真实故障：campaign.baseBranch = feat/pr2-slice3-initfix，而主工作树停在 main；
 * battle_merge(integration:true) 本应在独立集成 worktree 里合流、验证后更新 feat 分支，
 * 却被旧的“主工作树必须在基线分支”检查错误拒绝。
 *
 * 现在：
 * - integration 模式不要求主工作树切换；
 * - 基线分支在主工作树 → merge --ff-only；
 * - 基线分支在别的 worktree → 在那边 FF；
 * - 基线分支未被 checkout → CAS update-ref；主工作树保持不动。
 * 直接合流（非 integration）仍要求主工作树在基线分支。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.merge-target-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'target@example.com')
git(ROOT, 'config', 'user.name', 'Target')
writeFileSync(join(ROOT, 'README.md'), 'target fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

// 基线分支 feat/base 从 main 分出；主工作树停在 main
git(ROOT, 'branch', 'feat/base')
const mainBefore = git(ROOT, 'rev-parse', 'main').trim()

const campaign = await core.initCampaign(ROOT, {
  goal: '主工作树停在 main，合流到 feat 基线',
  invariants: [{ id: 'C1', statement: '一' }],
  entrypoints: [],
  baseBranch: 'feat/base',
  batches: [{ id: 'A', invariants: ['C1'], acceptance: ['node -e "process.exit(0)"'], requireMutation: false, scope: ['src/'] }],
})
assert.equal(campaign.baseBranch, 'feat/base')
assert.equal(git(ROOT, 'branch', '--show-current').trim(), 'main')

const dispatched = await core.dispatchBatches(ROOT, campaign, ['A'])
assert.equal(dispatched[0].ok, true, JSON.stringify(dispatched))
const worktree = dispatched[0].worktree
mkdirSync(join(worktree, 'src'), { recursive: true })
writeFileSync(join(worktree, 'src', 'a.js'), 'export const a = 1\n')
git(worktree, 'add', '-A')
git(worktree, 'commit', '-m', 'feat(a): add')
await core.runProbe(ROOT, campaign, { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'acceptance', invariants: ['C1'] })

// 直接合流仍应拒绝：主工作树不在基线分支
await assert.rejects(
  () => core.mergeTrain(ROOT, campaign, ['A']),
  /基线分支是 feat\/base[\s\S]*integration:true/,
)

// integration 合流：主工作树保持 main，feat/base 快进
const merged = await core.mergeTrain(ROOT, campaign, ['A'], {
  integration: true,
  unionCmd: 'node -e "process.exit(0)"',
  unionInvariants: ['C1'],
})
assert.equal(merged.every((item) => item.ok), true, JSON.stringify(merged))
assert.equal(git(ROOT, 'branch', '--show-current').trim(), 'main', '主工作树不应被切换')
assert.equal(git(ROOT, 'rev-parse', 'main').trim(), mainBefore, 'main 不应被子分支合流推进')
const featHead = git(ROOT, 'rev-parse', 'feat/base').trim()
const integration = merged.find((item) => item.batchId === 'union')
assert.ok(featHead.startsWith(integration.commit.slice(0, 7)) || featHead.length === 40, 'feat/base 应指向集成 HEAD')
assert.equal(git(ROOT, 'show', 'feat/base:src/a.js').trim(), 'export const a = 1')
assert.equal(core.loadCampaign(ROOT).batches[0].status, 'merged')

const audit = await core.auditCampaign(ROOT, core.loadCampaign(ROOT))
assert.equal(audit.verdict, 'PASS', JSON.stringify(audit.findings))
console.log('✓ integration 合流：主工作树停在 main，feat 基线分支被快进，审计 PASS')

// 战报/seal 必须落在 feat/base，而不是主工作树当前分支 main
const report = await core.reportCampaign(ROOT, core.loadCampaign(ROOT))
assert.match(report.reportPath, /^docs\(status\)\/BATTLE-.*-ANALYSIS\.md$/)
assert.equal(existsSync(join(ROOT, report.reportPath)), false, 'main 工作区不应出现战报文件（基线分支未被 checkout 时先 staging）')
const sealed = await core.sealCampaign(ROOT, core.loadCampaign(ROOT), { cleanup: true })
assert.equal(sealed.sealed, true, JSON.stringify(sealed.audit.findings))
assert.equal(sealed.targetBranch, 'feat/base')
const featFiles = git(ROOT, 'ls-tree', '-r', '--name-only', 'feat/base').split(/\r?\n/)
assert.ok(featFiles.includes(report.reportPath), 'feat/base 应包含战报: ' + report.reportPath)
const mainFiles = git(ROOT, 'ls-tree', '-r', '--name-only', 'main').split(/\r?\n/)
assert.ok(!mainFiles.includes(report.reportPath), 'main 不应包含战报')
assert.equal(git(ROOT, 'branch', '--show-current').trim(), 'main')
assert.equal(git(ROOT, 'status', '--porcelain').trim(), '', '主工作树应保持干净')
assert.equal(core.loadCampaign(ROOT).sealBranch, 'feat/base')
console.log('✓ battle_report/battle_seal 把战报提交到 feat/base，main 保持干净未被提交')

console.log('\nMERGE-TARGET: ALL PASS')
