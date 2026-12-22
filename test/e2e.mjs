/**
 * 核心引擎端到端自测：不需要 DSH 宿主。
 *
 * 场景：一个有 bug 的 git 仓库 →
 *   battle_init → brief → dispatch(worktree) → 修复前探针(失败) → 修复 →
 *   探针(通过) → 变异检查(必须击杀) → 提交 → 合流前审计(REJECT) →
 *   merge --no-ff → 战报 → 审计(PASS) → 结案(docs(status) 提交 + 清理 worktree)
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.e2e-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

function writeRepoFile(repo, relativePath, content) {
  const file = join(repo, relativePath)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

function createFixtureRepo() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
  git(ROOT, 'init', '-b', 'main')
  git(ROOT, 'config', 'user.email', 'e2e@example.com')
  git(ROOT, 'config', 'user.name', 'E2E')
  writeRepoFile(ROOT, 'package.json', JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node test/calc.test.js' } }, null, 2))
  // 故意留 bug：add 实现成减法
  writeRepoFile(ROOT, 'src/calc.js', 'export function add(a, b) {\n  return a - b\n}\n')
  writeRepoFile(ROOT, 'test/calc.test.js', [
    "import assert from 'node:assert/strict'",
    "import { add } from '../src/calc.js'",
    "assert.equal(add(1, 2), 3, 'add(1,2) 应为 3')",
    "console.log('calc tests passed')",
    '',
  ].join('\n'))
  git(ROOT, 'add', '-A')
  git(ROOT, 'commit', '-m', 'chore: fixture with broken add')
  return ROOT
}

const repo = createFixtureRepo()
console.log('fixture repo:', repo)

// 1. 建立战役
const campaign = await core.initCampaign(repo, {
  goal: '修复 add 的减法 bug，并用变异检查证明测试能击穿修复',
  invariants: [{ id: 'C1', statement: 'add(a,b) 返回 a+b' }],
  entrypoints: [],
  batches: [{
    id: 'A',
    title: '修复 add 实现',
    coupling: 'low',
    scope: ['src/calc.js'],
    acceptance: ['node test/calc.test.js'],
    invariants: ['C1'],
    requireMutation: true,
  }],
})
assert.match(campaign.id, /^battle-/)
assert.equal(campaign.baseBranch, 'main')
console.log('✓ battle_init', campaign.id)

const summary = core.campaignSummary(repo, campaign)
assert.match(summary, /批次 A/)
assert.match(summary, /C1/)

// 2. BRIEF
const briefPath = core.writeBrief(repo, campaign, campaign.batches[0])
assert.ok(existsSync(briefPath))
assert.match(readFileSync(briefPath, 'utf8'), /变异检查/)
console.log('✓ battle_brief', briefPath)

// 3. 派发 worktree
const dispatched = await core.dispatchBatches(repo, campaign, ['A'])
assert.equal(dispatched[0].ok, true, JSON.stringify(dispatched))
const worktree = dispatched[0].worktree
assert.ok(existsSync(join(worktree, 'src/calc.js')))
assert.match(git(worktree, 'branch', '--show-current').trim(), /^agent\/batch-a(-[0-9a-z-]+)?$/)
// 从隔离 worktree 内也必须能定位到持有 .battle/ 的主仓库（子代理默认 cwd 就是 worktree）
assert.equal(await core.findCampaignRepo(worktree), repo)
console.log('✓ battle_dispatch', worktree)

// 4. 修复前探针（应失败）
const before = await core.runProbe(repo, campaign, {
  cmd: 'node test/calc.test.js',
  batch: 'A',
  label: 'before-fix',
  invariants: ['C1'],
  baseline: true,
})
assert.equal(before.record.pass, false)
assert.notEqual(before.record.exitCode, 0)
console.log('✓ 修复前探针如实记录失败', before.record.exitCode)

// 5. 模拟 Worker 修复
writeFileSync(join(worktree, 'src/calc.js'), 'export function add(a, b) {\n  return a + b\n}\n', 'utf8')
const after = await core.runProbe(repo, campaign, {
  cmd: 'node test/calc.test.js',
  batch: 'A',
  label: 'after-fix',
  invariants: ['C1'],
})
assert.equal(after.record.pass, true, JSON.stringify(after.record))
console.log('✓ 修复后探针通过', after.record.id)

// 6. 变异检查：反向移除 src/calc.js 的修复，测试必须失败
const mutation = await core.runMutation(repo, campaign, {
  batch: 'A',
  testCmd: 'node test/calc.test.js',
  paths: ['src/calc.js'],
})
assert.equal(mutation.record.killed, true, JSON.stringify(mutation.record))
assert.equal(mutation.record.restoreOk, true)
assert.equal(mutation.record.baselineExit, 0)
assert.notEqual(mutation.record.mutatedExit, 0)
console.log('✓ 变异检查击杀，且修复已恢复', mutation.record.id)

// 7. 提交（模拟 Worker 的原子提交）
git(worktree, 'add', '-A')
git(worktree, 'commit', '-m', 'fix(calc): add 应为加法')
const head = git(worktree, 'rev-parse', '--short', 'HEAD').trim()
console.log('✓ 批次提交', head)

// 8. 合流前审计：应 REJECT（未合流、无 merge 证据）
const preAudit = await core.auditCampaign(repo, campaign)
assert.equal(preAudit.verdict, 'REJECT')
console.log('✓ 合流前审计 REJECT', preAudit.blocking, 'blocking')

// 9. 合流列车
const merged = await core.mergeTrain(repo, campaign, ['A'])
assert.equal(merged[0].ok, true, JSON.stringify(merged))
assert.equal(campaign.batches[0].status, 'merged')
const log = git(repo, 'log', '--oneline', '-3')
assert.match(log, /merge:/)
console.log('✓ battle_merge', merged[0].commit)

// 10. 战报
const report = await core.reportCampaign(repo, campaign)
assert.ok(report.reportPath)
assert.ok(existsSync(join(repo, report.reportPath)))
assert.equal(report.gaps.length, 0, report.gaps.join(' | '))
console.log('✓ battle_report', report.reportPath)

// 11. 审计：应 PASS
const audit = await core.auditCampaign(repo, campaign)
assert.equal(audit.verdict, 'PASS', audit.markdown)
console.log('✓ battle_audit PASS')

// 12. 结案
const sealed = await core.sealCampaign(repo, campaign)
assert.equal(sealed.sealed, true)
assert.ok(sealed.commit)
assert.equal(campaign.stage, 'done')
assert.ok(!existsSync(worktree), 'worktree 应被清理')
const docsReport = readFileSync(join(repo, report.reportPath), 'utf8')
assert.match(docsReport, /战报/)
console.log('✓ battle_seal commit=', sealed.commit)

console.log('\nE2E: ALL PASS')
console.log('repo 保留在', repo, '（可人工检查后用 rm -rf 删除）')
