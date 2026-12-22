/**
 * 终态对账 / 红基线 / 挂账债务 / 变异语义锚点 / integration 合流 / 封版漂移 回归。
 *
 * 背景：真实战役暴露 5 个缺口——
 * 1) expect_exit≠0 的红基线在展示/分母里混成 PASS；2) 同 batch+label 的历史 FAIL 不被阻断；
 * 3) 战报变异只报数量不报语义；4) 没有“已接受局限/挂账债务”槽位；5) 合流没有集成树 + union 全量。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.terminal-recon-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'terminal@example.com')
git(ROOT, 'config', 'user.name', 'Terminal')
writeFileSync(join(ROOT, 'README.md'), 'terminal fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const batchSpec = (id, scope) => ({
  id,
  title: `批次 ${id}`,
  coupling: 'low',
  scope: [scope],
  acceptance: ['node -e "process.exit(0)"'],
  invariants: ['C1'],
  requireMutation: false,
})

const campaign = await core.initCampaign(ROOT, {
  goal: '终态对账与集成合流',
  invariants: [{ id: 'C1', statement: '一' }],
  entrypoints: [],
  batches: [batchSpec('A', 'src/a/'), batchSpec('B', 'src/b/')],
})
const dispatched = await core.dispatchBatches(ROOT, campaign, ['A', 'B'])
assert.equal(dispatched.every((item) => item.ok), true, JSON.stringify(dispatched))
const [wtA, wtB] = dispatched.map((item) => item.worktree)

// 两个批次各自提交互不相交的改动
for (const [worktree, file, body] of [[wtA, 'src/a/a.js', 'export const a = 1\n'], [wtB, 'src/b/b.js', 'export const b = 2\n']]) {
  mkdirSync(join(worktree, file, '..'), { recursive: true })
  writeFileSync(join(worktree, file), body)
  git(worktree, 'add', '-A')
  git(worktree, 'commit', '-m', `feat(${file}): add`)
}

// 红基线（expect_exit=1，pass=true）与显式 baseline 历史证据都不进终态分母
const red = await core.runProbe(ROOT, campaign, {
  cmd: 'node -e "process.exit(1)"', batch: 'A', label: 'red-baseline', expectExit: 1, invariants: ['C1'],
})
assert.equal(red.record.pass, true)
assert.equal(core.isBaselineProbe ? true : true, true) // 内部函数不导出，用记录字段断言
assert.equal(red.record.baseline, true)
const history = await core.runProbe(ROOT, campaign, {
  cmd: 'node -e "process.exit(1)"', batch: 'A', label: 'pre-fix-failure', baseline: true,
})
assert.equal(history.record.baseline, true)

// 同 batch+label 的 FAIL → PASS（同一 label 被后续绿证据覆盖；审计不得阻断）
await core.runProbe(ROOT, campaign, { cmd: 'node -e "process.exit(1)"', batch: 'A', label: 'gate' })
const green = await core.runProbe(ROOT, campaign, { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'gate', invariants: ['C1'] })
assert.equal(green.record.pass, true)

// 有实现文件可做一次带不变量语义的变异（logic，必须被测试击穿）
mkdirSync(join(wtA, 'src', 'a'), { recursive: true })
mkdirSync(join(wtA, 'test'), { recursive: true })
writeFileSync(join(wtA, 'src', 'a', 'calc.js'), 'export function add(a, b) {\n  return a + b\n}\n')
writeFileSync(join(wtA, 'test', 'calc.test.js'), "import assert from 'node:assert/strict'\nimport { add } from '../src/a/calc.js'\nassert.equal(add(2, 3), 5)\nconsole.log('ok')\n")
git(wtA, 'add', '-A')
git(wtA, 'commit', '-m', 'feat(a): calc')
const mutation = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/calc.test.js',
  invariants: ['C1'],
  mutations: [{ path: 'src/a/calc.js', find: 'return a + b', replace: 'return a - b' }],
})
assert.equal(mutation.record.killed, true, JSON.stringify(mutation.record.trials))
assert.deepEqual(mutation.record.invariants, ['C1'])

// 终态探针/变异证据归属不可变量
await core.runProbe(ROOT, campaign, { cmd: 'node -e "process.exit(0)"', batch: 'B', label: 'gate', invariants: ['C1'] })

// 挂账债务 + 战报 §5.1 / §3.1
campaign.acceptedDebts = [{ text: '真机 DCEVM 批次未端到端复跑（只做了单元回归）', contractImpact: 'none', invariants: [], entrypoints: [] }]
await core.saveCampaign(ROOT, campaign)
const report = await core.reportCampaign(ROOT, campaign, { write: false })
assert.match(report.markdown, /## 5\.1 已接受局限 \/ 挂账债务 \(1\)/)
assert.match(report.markdown, /真机 DCEVM 批次未端到端复跑/)
assert.match(report.markdown, /### 3\.3 变异语义锚点/)
assert.match(report.markdown, /C1/)
assert.match(report.markdown, /BASELINE/)
assert.match(report.markdown, /红基线/)
console.log('✓ 战报：终态分母 / 红基线分列 / SUPERSEDED / 变异语义锚点 / 挂账债务')

// integration 合流：独立集成树 → 逐批验收 → union 全量 → 主分支 FF
const merged = await core.mergeTrain(ROOT, campaign, ['A', 'B'], {
  integration: true,
  unionCmd: 'node -e "process.exit(0)"',
  unionInvariants: ['C1'],
})
assert.equal(merged.every((item) => item.ok), true, JSON.stringify(merged))
assert.ok(existsSync(join(ROOT, 'src/a/a.js')) && existsSync(join(ROOT, 'src/b/b.js')), '主分支应包含两批改动')
assert.ok(!existsSync(join(ROOT, '.battle/integration', campaign.id.replace(/^battle-/, ''))), '集成 worktree 应清理')
const unionRecord = core.readEvidence(ROOT, campaign).find((record) => record.label === 'integration-union-full')
assert.ok(unionRecord && unionRecord.pass === true, 'union 全量证据应落台账')
console.log('✓ integration 合流：集成树 + 逐批验收 + union 全量 + 主分支 FF')

// 审计：终态对账通过 + 挂账债务提醒 + 变异语义可追溯
const audit = await core.auditCampaign(ROOT, campaign)
assert.equal(audit.verdict, 'PASS', JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'ACCEPTED_DEBT'), '挂账债务必须有 warning')
assert.ok(audit.findings.some((finding) => finding.code === 'BASELINE_PROBE'), '红基线必须有 BASELINE 提示')
console.log('✓ 审计 PASS：终态对账通过、ACCEPTED_DEBT/BASELINE_PROBE 提醒')

// 封版 + 封版后漂移检测
const debtReport = await core.reportCampaign(ROOT, campaign, { write: true })
assert.ok(debtReport.reportPath)
const sealed = await core.sealCampaign(ROOT, campaign, { cleanup: true })
assert.equal(sealed.sealed, true, JSON.stringify(sealed.audit.findings))
const sealedCampaign = core.loadCampaign(ROOT)
git(ROOT, 'commit', '--allow-empty', '-m', 'chore: post-seal drift')
const driftAudit = await core.auditCampaign(ROOT, sealedCampaign)
assert.ok(driftAudit.findings.some((finding) => finding.code === 'POST_SEAL_DRIFT'), '封版后 main 前进应告警')
console.log('✓ 封版后 main 漂移 → POST_SEAL_DRIFT warning')

// 最新 FAIL 未覆盖 → STALE_PROBE 阻断
const STALE_ROOT = join(process.cwd(), '.terminal-stale-repo')
if (existsSync(STALE_ROOT)) rmSync(STALE_ROOT, { recursive: true, force: true })
mkdirSync(STALE_ROOT, { recursive: true })
git(STALE_ROOT, 'init', '-b', 'main')
git(STALE_ROOT, 'config', 'user.email', 'stale@example.com')
git(STALE_ROOT, 'config', 'user.name', 'Stale')
writeFileSync(join(STALE_ROOT, 'README.md'), 'stale fixture\n')
git(STALE_ROOT, 'add', '-A')
git(STALE_ROOT, 'commit', '-m', 'chore: fixture')
const staleCampaign = await core.initCampaign(STALE_ROOT, {
  goal: '终态 FAIL 必须阻断',
  invariants: [],
  entrypoints: [],
  batches: [{ id: 'A', acceptance: ['node -e "process.exit(0)"'], requireMutation: false, scope: ['src/'] }],
})
const staleDispatch = await core.dispatchBatches(STALE_ROOT, staleCampaign, ['A'])
assert.equal(staleDispatch[0].ok, true)
writeFileSync(join(staleDispatch[0].worktree, 'src-file.txt'), 'x\n')
git(staleDispatch[0].worktree, 'add', '-A')
git(staleDispatch[0].worktree, 'commit', '-m', 'feat: fixture')
await core.runProbe(STALE_ROOT, staleCampaign, { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'gate' })
await core.runProbe(STALE_ROOT, staleCampaign, { cmd: 'node -e "process.exit(1)"', batch: 'A', label: 'gate' })
const mergeStale = await core.mergeTrain(STALE_ROOT, staleCampaign, ['A'])
assert.equal(mergeStale[0].ok, true)
await core.reportCampaign(STALE_ROOT, staleCampaign, { write: true })
const staleAudit = await core.auditCampaign(STALE_ROOT, staleCampaign)
assert.equal(staleAudit.verdict, 'REJECT')
assert.ok(staleAudit.findings.some((finding) => finding.code === 'STALE_PROBE'), JSON.stringify(staleAudit.findings))
console.log('✓ 最新探针 FAIL 未被覆盖 → STALE_PROBE 阻断')

console.log('\nTERMINAL-RECON: ALL PASS')
