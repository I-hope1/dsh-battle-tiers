/**
 * 同仓库多战役并行回归。
 *
 * 旧版只有单一 `.battle/current.json` 指针，且分支名 `agent/batch-a` 会跨战役复用，
 * 两个 battle 同时进行会互相覆盖状态/共用分支。现在：
 * - 所有工具支持 campaign 参数显式寻址（完整 id / 短 id），loadCampaign 可按 id 读取；
 * - saveCampaign 只在战役是当前指针时才更新指针，操作旧战役不会劫持 current；
 * - 分支名带战役短 id（agent/batch-a-<campaignShort>），并行战役互不覆盖；
 * - battle_status 会列出其他战役。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.multi-campaign-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'multi@example.com')
git(ROOT, 'config', 'user.name', 'Multi')
writeFileSync(join(ROOT, 'README.md'), 'multi campaign fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const batchSpec = (id, invariants) => ({
  id,
  title: `批次 ${id}`,
  coupling: 'low',
  scope: id === 'A' ? ['notes/a/'] : ['notes/b/'],
  acceptance: ['node -e "process.exit(0)"'],
  invariants,
  requireMutation: false,
})

// ── 1. 两个战役先后建立（force 允许在前一个未结案时另起）────────
const c1 = await core.initCampaign(ROOT, {
  goal: '并行战役 1',
  invariants: [{ id: 'C1', statement: '一' }],
  entrypoints: [],
  batches: [batchSpec('A', ['C1'])],
})
assert.equal(core.currentCampaignId(ROOT), c1.id)

const c2 = await core.initCampaign(ROOT, {
  goal: '并行战役 2',
  invariants: [{ id: 'C2', statement: '二' }],
  entrypoints: [],
  batches: [batchSpec('A', ['C2'])],
  force: true,
})
assert.notEqual(c1.id, c2.id)
assert.equal(core.currentCampaignId(ROOT), c2.id, 'battle_init(force) 应切换当前指针')

// 分支名互不覆盖
assert.notEqual(c1.batches[0].branch, c2.batches[0].branch)
assert.match(c1.batches[0].branch, /^agent\/batch-a-/)
assert.match(c2.batches[0].branch, /^agent\/batch-a-/)

// ── 2. 按 campaign 寻址读取（完整 id / 短 id / 缺省=当前）────────
assert.equal(core.loadCampaign(ROOT).id, c2.id)
assert.equal(core.loadCampaign(ROOT, c1.id).id, c1.id)
assert.equal(core.loadCampaign(ROOT, c1.id.replace(/^battle-/, '')).id, c1.id)
assert.throws(() => core.loadCampaign(ROOT, 'battle-does-not-exist'), /战役不存在/)

const listed = core.listCampaigns(ROOT)
assert.equal(listed.length, 2)
assert.equal(listed.find((item) => item.id === c2.id).current, true)
assert.match(core.campaignSummary(ROOT, core.loadCampaign(ROOT, c1.id)), /其他战役: .*battle-/)

// ── 3. 两个战役各自派发/提交/取证，互不干扰 ──────────────────
const d1 = await core.dispatchBatches(ROOT, core.loadCampaign(ROOT, c1.id), ['A'])
const d2 = await core.dispatchBatches(ROOT, core.loadCampaign(ROOT, c2.id), ['A'])
assert.equal(d1[0].ok, true, JSON.stringify(d1))
assert.equal(d2[0].ok, true, JSON.stringify(d2))
assert.notEqual(d1[0].worktree, d2[0].worktree)

mkdirSync(join(d1[0].worktree, 'notes', 'a'), { recursive: true })
mkdirSync(join(d2[0].worktree, 'notes', 'b'), { recursive: true })
writeFileSync(join(d1[0].worktree, 'notes', 'a', 'one.md'), 'campaign one\n')
writeFileSync(join(d2[0].worktree, 'notes', 'b', 'two.md'), 'campaign two\n')
git(d1[0].worktree, 'add', '-A')
git(d1[0].worktree, 'commit', '-m', 'docs(c1): one')
git(d2[0].worktree, 'add', '-A')
git(d2[0].worktree, 'commit', '-m', 'docs(c2): two')

const p1 = await core.runProbe(ROOT, core.loadCampaign(ROOT, c1.id), { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'c1-probe', invariants: ['C1'] })
const p2 = await core.runProbe(ROOT, core.loadCampaign(ROOT, c2.id), { cmd: 'node -e "process.exit(0)"', batch: 'A', label: 'c2-probe', invariants: ['C2'] })
assert.equal(p1.record.pass, true)
assert.equal(p2.record.pass, true)
assert.equal(core.readEvidence(ROOT, core.loadCampaign(ROOT, c1.id)).length, 1)
assert.equal(core.readEvidence(ROOT, core.loadCampaign(ROOT, c2.id)).length, 1)
assert.equal(core.currentCampaignId(ROOT), c2.id, '操作旧战役不得劫持 current')

// ── 4. 两个战役各自 merge / report / audit / seal ─────────────
const m1 = await core.mergeTrain(ROOT, core.loadCampaign(ROOT, c1.id), ['A'])
assert.equal(m1[0].ok, true, JSON.stringify(m1))
const m2 = await core.mergeTrain(ROOT, core.loadCampaign(ROOT, c2.id), ['A'])
assert.equal(m2[0].ok, true, JSON.stringify(m2))

const r1 = await core.reportCampaign(ROOT, core.loadCampaign(ROOT, c1.id))
const r2 = await core.reportCampaign(ROOT, core.loadCampaign(ROOT, c2.id))
assert.notEqual(r1.reportPath, r2.reportPath)

const a1 = await core.auditCampaign(ROOT, core.loadCampaign(ROOT, c1.id))
const a2 = await core.auditCampaign(ROOT, core.loadCampaign(ROOT, c2.id))
assert.equal(a1.verdict, 'PASS', JSON.stringify(a1.findings))
assert.equal(a2.verdict, 'PASS', JSON.stringify(a2.findings))

const s1 = await core.sealCampaign(ROOT, core.loadCampaign(ROOT, c1.id), { cleanup: true })
assert.equal(s1.sealed, true, JSON.stringify(s1.audit.findings))
const s2 = await core.sealCampaign(ROOT, core.loadCampaign(ROOT, c2.id), { cleanup: true })
assert.equal(s2.sealed, true, JSON.stringify(s2.audit.findings))

// 结案后两个战役仍可各自读取，状态独立
assert.equal(core.loadCampaign(ROOT, c1.id).stage, 'done')
assert.equal(core.loadCampaign(ROOT, c2.id).stage, 'done')
assert.equal(core.loadCampaign(ROOT).id, c2.id)
assert.equal(core.listCampaigns(ROOT).length, 2)

console.log('✓ 同仓库两个战役并行：独立分支/worktree/证据/报告，均可审计结案')
console.log('\nMULTI-CAMPAIGN: ALL PASS')
