/**
 * 需求覆盖门禁回归（契约 v2）：
 * 1) battle_init 必须显式声明 entrypoints，不变量/公开入口必须分配给批次，id 命名空间唯一；
 * 2) 审计阻断：未分配批次的不变量（INVARIANT_UNASSIGNED）、未分配/未验证的公开入口
 *    （ENTRYPOINT_UNASSIGNED / ENTRYPOINT_UNVERIFIED）；
 * 3) 已接受局限：新战役必须声明 contract_impact；引用不变量/公开入口、违约措辞、violates
 *    或未分类 → DEBT_UNCLASSIFIED / DEBT_VIOLATES_CONTRACT 阻断；契约外局限只警告；
 * 4) 战报 §3.1/§3.2/§5.1 与缺口展示覆盖矩阵；
 * 5) 旧版战役（contract v1）只发 legacy 警告，不追溯阻断；但旧债务里的违约措辞/引用仍阻断。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.requirements-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)
if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'req@example.com')
git(ROOT, 'config', 'user.name', 'Req')
writeFileSync(join(ROOT, 'README.md'), 'requirements fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const baseBatch = { acceptance: ['node -e "process.exit(0)"'], requireMutation: false, scope: ['src/'] }
const init = (patch) => core.initCampaign(ROOT, {
  goal: '需求覆盖门禁',
  invariants: [{ id: 'C1', statement: '加法正确' }],
  entrypoints: [],
  batches: [{ id: 'A', invariants: ['C1'], ...baseBatch }],
  ...patch,
})

// ── 1) init fail-closed ─────────────────────────────────────
await assert.rejects(
  () => init({ entrypoints: undefined }),
  /必须显式声明 entrypoints/,
)
await assert.rejects(
  () => init({ batches: [{ id: 'A', ...baseBatch }] }),
  /不变量 C1 未分配给任何批次/,
)
await assert.rejects(
  () => init({ entrypoints: [{ id: 'EP1', statement: '公开 API' }], batches: [{ id: 'A', invariants: ['C1'], ...baseBatch }] }),
  /公开入口 EP1 未分配给任何批次/,
)
await assert.rejects(
  () => init({ entrypoints: [], batches: [{ id: 'A', invariants: ['C1'], entrypoints: ['EP9'], ...baseBatch }] }),
  /不存在的公开入口: EP9/,
)
await assert.rejects(
  () => init({ entrypoints: [{ id: 'C1', statement: '冲突' }], batches: [{ id: 'A', invariants: ['C1'], entrypoints: ['C1'], ...baseBatch }] }),
  /与不变量 id 冲突/,
)
console.log('✓ battle_init：entrypoints 必须显式声明；不变量/入口必须分配；id 命名空间唯一')

// ── 2) 合法战役：2 个不变量 / 2 个公开入口 ──────────────────
const campaign = await core.initCampaign(ROOT, {
  goal: '需求覆盖门禁',
  invariants: [
    { id: 'C1', statement: '加法正确' },
    { id: 'C2', statement: '减法正确' },
  ],
  entrypoints: [
    { id: 'EP1', statement: 'API GET /add' },
    { id: 'EP2', statement: 'CLI sub' },
  ],
  batches: [
    { id: 'A', invariants: ['C1'], entrypoints: ['EP1'], ...baseBatch },
    { id: 'B', invariants: ['C2'], entrypoints: ['EP2'], ...baseBatch },
  ],
})
assert.equal(campaign.contract.version, 2)
assert.equal(campaign.entrypoints.length, 2)
const dispatched = await core.dispatchBatches(ROOT, campaign, ['A', 'B'])
assert.equal(dispatched.every((item) => item.ok), true, JSON.stringify(dispatched))
for (const item of dispatched) {
  mkdirSync(join(item.worktree, 'src'), { recursive: true })
  writeFileSync(join(item.worktree, 'src', `${item.batchId}.js`), `export const ${item.batchId} = 1\n`)
  git(item.worktree, 'add', '-A')
  git(item.worktree, 'commit', '-m', `feat: batch ${item.batchId}`)
}

// 探针覆盖 C1/C2 与 EP1；故意不验证 EP2
await core.runProbe(ROOT, campaign, { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'probe-a', invariants: ['C1'], entrypoints: ['EP1'] })
await core.runProbe(ROOT, campaign, { cmd: 'node -e "process.exit(0)"', batch: 'B', label: 'probe-b', invariants: ['C2'] })

// 未验证入口 → 战报缺口 + §3.2 标未验证
const preMergeReport = await core.reportCampaign(ROOT, campaign, { write: false })
assert.match(preMergeReport.markdown, /### 3\.2 公开入口（Entrypoints）/)
assert.match(preMergeReport.markdown, /\*\*未验证\*\*/)
assert.ok(preMergeReport.gaps.some((gap) => /公开入口 EP2 未经验证/.test(gap)), JSON.stringify(preMergeReport.gaps))

// 未知公开入口 fail-closed
await assert.rejects(
  () => core.runProbe(ROOT, campaign, { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'bad-ep', entrypoints: ['EP9'] }),
  /未知公开入口: EP9/,
)

const merged = await core.mergeTrain(ROOT, campaign, ['A', 'B'], { integration: true })
assert.equal(merged.every((item) => item.ok), true, JSON.stringify(merged))
let current = core.loadCampaign(ROOT)
let audit = await core.auditCampaign(ROOT, current)
assert.equal(audit.verdict, 'REJECT', JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'ENTRYPOINT_UNVERIFIED' && /EP2/.test(finding.message)), JSON.stringify(audit.findings))
assert.match(audit.markdown, /需求覆盖门禁/)
assert.match(audit.markdown, /EP2/)
console.log('✓ 未验证的公开入口 → ENTRYPOINT_UNVERIFIED 阻断，战报/审计显示未验证')

// 补齐 EP2 验证证据 → PASS
await core.runProbe(ROOT, current, { cmd: 'node -e "process.exit(0)"', batch: 'B', label: 'probe-b-ep2', invariants: ['C2'], entrypoints: ['EP2'] })
audit = await core.auditCampaign(ROOT, current)
assert.equal(audit.verdict, 'PASS', JSON.stringify(audit.findings))
assert.ok(audit.coverage.entrypoints.find((entrypoint) => entrypoint.id === 'EP2').verified)
console.log('✓ 带 entrypoints 标签的通过探针 → 入口验证通过，审计 PASS')

// ── 3) 未分配不变量 / 未分配入口（外部改契约后的机械兜底）────
const original = JSON.parse(JSON.stringify(current))
current.invariants.push({ id: 'C3', statement: '乘法正确' })
await core.saveCampaign(ROOT, current)
audit = await core.auditCampaign(ROOT, core.loadCampaign(ROOT))
assert.ok(audit.findings.some((finding) => finding.code === 'INVARIANT_UNASSIGNED' && /C3/.test(finding.message)), JSON.stringify(audit.findings))
assert.equal(audit.verdict, 'REJECT')

current = JSON.parse(JSON.stringify(original))
current.entrypoints.push({ id: 'EP3', statement: 'API DELETE' })
await core.saveCampaign(ROOT, current)
audit = await core.auditCampaign(ROOT, core.loadCampaign(ROOT))
assert.ok(audit.findings.some((finding) => finding.code === 'ENTRYPOINT_UNASSIGNED' && /EP3/.test(finding.message)), JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'ENTRYPOINT_UNVERIFIED' && /EP3/.test(finding.message)), JSON.stringify(audit.findings))
current = JSON.parse(JSON.stringify(original))
await core.saveCampaign(ROOT, current)
console.log('✓ 未分配批次的不变量 / 公开入口 → INVARIANT_UNASSIGNED / ENTRYPOINT_UNASSIGNED 阻断')

// ── 4) 已接受局限 vs 原始契约 ───────────────────────────────
assert.throws(() => core.prepareAcceptedDebt(current, '旧字符串', { strict: true }), /contract_impact/)
assert.throws(() => core.prepareAcceptedDebt(current, { text: '缺分类' }, { strict: true }), /contract_impact/)
assert.throws(() => core.prepareAcceptedDebt(current, { text: 'x', contract_impact: 'bad' }, { strict: true }), /contract_impact/)
assert.throws(() => core.prepareAcceptedDebt(current, { text: 'x', contract_impact: 'none', invariants: ['C9'] }, { strict: true }), /不存在的不变量/)
assert.throws(() => core.prepareAcceptedDebt(current, { text: 'x', contract_impact: 'none', entrypoints: ['EP9'] }, { strict: true }), /不存在的公开入口/)

const setDebt = async (debt) => {
  current = core.loadCampaign(ROOT)
  current.acceptedDebts = debt === null ? [] : [debt]
  await core.saveCampaign(ROOT, current)
  return core.auditCampaign(ROOT, current)
}

// 契约外局限（none）→ 只警告
audit = await setDebt({ text: 'macOS 未做性能基准', contract_impact: 'none', invariants: [], entrypoints: [] })
assert.equal(audit.verdict, 'PASS', JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'ACCEPTED_DEBT'))
assert.ok(audit.coverage.acceptedDebts.some((debt) => debt.contractImpact === 'none' && debt.violates === false))
const report = await core.reportCampaign(ROOT, core.loadCampaign(ROOT), { write: false })
assert.match(report.markdown, /契约影响: none/)
assert.match(report.markdown, /### 3\.1 不变量（Invariants）/)
assert.match(report.markdown, /EP1/)
assert.match(report.markdown, /EP2/)

// 引用不变量 + 未覆盖措辞 → 阻断
audit = await setDebt({ text: 'C1 在极端输入下仍未覆盖', contract_impact: 'none' })
assert.equal(audit.verdict, 'REJECT')
assert.ok(audit.findings.some((finding) => finding.code === 'DEBT_VIOLATES_CONTRACT' && /引用不变量: C1/.test(finding.message)), JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'DEBT_VIOLATES_CONTRACT' && /未覆盖/.test(finding.message)))

// 显式引用公开入口 → 阻断
audit = await setDebt({ text: '入口只验证了正常路径', contract_impact: 'none', entrypoints: ['EP1'] })
assert.equal(audit.verdict, 'REJECT')
assert.ok(audit.findings.some((finding) => finding.code === 'DEBT_VIOLATES_CONTRACT' && /引用公开入口: EP1/.test(finding.message)), JSON.stringify(audit.findings))

// 自认违反契约 → 阻断
audit = await setDebt({ text: '已知边界缺陷保留', contract_impact: 'violates' })
assert.equal(audit.verdict, 'REJECT')
assert.ok(audit.findings.some((finding) => finding.code === 'DEBT_VIOLATES_CONTRACT' && /contract_impact=violates/.test(finding.message)), JSON.stringify(audit.findings))

// 文本中的不变量 id + 违约措辞 → 阻断
audit = await setDebt({ text: 'C2 的极端路径仍未验证', contract_impact: 'none' })
assert.equal(audit.verdict, 'REJECT')
assert.ok(audit.findings.some((finding) => finding.code === 'DEBT_VIOLATES_CONTRACT' && /引用不变量: C2/.test(finding.message)), JSON.stringify(audit.findings))

// 新契约未分类（null）→ 阻断
audit = await setDebt({ text: 'macOS 未做基准', contractImpact: null })
assert.equal(audit.verdict, 'REJECT')
assert.ok(audit.findings.some((finding) => finding.code === 'DEBT_UNCLASSIFIED'), JSON.stringify(audit.findings))

audit = await setDebt(null)
assert.equal(audit.verdict, 'PASS', JSON.stringify(audit.findings))
console.log('✓ 已接受局限：none 仅警告；引用不变量/入口、违约措辞、violates、未分类 → 阻断')

// ── 5) 旧版战役（contract v1）：legacy 警告，不追溯阻断 ─────
const campaignFile = join(ROOT, '.battle', 'campaigns', campaign.id, 'campaign.json')
const raw = JSON.parse(readFileSync(campaignFile, 'utf8'))
delete raw.contract
delete raw.entrypoints
raw.acceptedDebts = ['旧版字符串局限（macOS 未做基准）']
writeFileSync(campaignFile, JSON.stringify(raw, null, 2))
let legacy = core.loadCampaign(ROOT)
audit = await core.auditCampaign(ROOT, legacy)
assert.equal(audit.verdict, 'PASS', JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'LEGACY_COVERAGE_GATE'), JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'ENTRYPOINTS_UNDECLARED'), JSON.stringify(audit.findings))
assert.ok(audit.findings.some((finding) => finding.code === 'ACCEPTED_DEBT'))

legacy = core.loadCampaign(ROOT)
legacy.acceptedDebts = ['C1 在极端路径仍未覆盖']
await core.saveCampaign(ROOT, legacy)
audit = await core.auditCampaign(ROOT, legacy)
assert.equal(audit.verdict, 'REJECT')
assert.ok(audit.findings.some((finding) => finding.code === 'DEBT_VIOLATES_CONTRACT'), JSON.stringify(audit.findings))
console.log('✓ 旧版战役：legacy/entrypoints 仅警告；旧债务里的契约引用仍阻断')

console.log('\nREQUIREMENTS: ALL PASS')
