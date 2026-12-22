/**
 * 机械门禁回归：
 * 1) exclusive 批次（性能测试等）未完成时禁止并行派发其他批次；
 * 2) battle_mutation 拒绝把测试文件放进 paths / mutations（改测试 = 自证）；
 * 3) battle_report / battle_audit 输出 git diff --numstat 摘要，敏感文件（tests/、build.gradle 等）给出 warning。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.guards-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'guards@example.com')
git(ROOT, 'config', 'user.name', 'Guards')
writeFileSync(join(ROOT, 'README.md'), 'guards fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const campaign = await core.initCampaign(ROOT, {
  goal: '机械门禁',
  invariants: [{ id: 'C1', statement: '一' }],
  entrypoints: [],
  batches: [
    { id: 'A', invariants: ['C1'], acceptance: ['node -e "process.exit(0)"'], requireMutation: false, scope: ['src/', 'test/'] },
    { id: 'P', invariants: ['C1'], exclusive: true, test_paths: ['test/'], acceptance: ['node -e "process.exit(0)"'], requireMutation: false, scope: ['src/'] },
  ],
})
assert.equal(campaign.batches.find((batch) => batch.id === 'P').exclusive, true)
assert.deepEqual(campaign.batches.find((batch) => batch.id === 'P').testPaths, ['test/'])

// 1) exclusive 独占：单独派发 P 后，禁止派发 A；也禁止一次派发多个含 exclusive
const dispatchP = await core.dispatchBatches(ROOT, campaign, ['P'])
assert.equal(dispatchP[0].ok, true, JSON.stringify(dispatchP))
await assert.rejects(() => core.dispatchBatches(ROOT, campaign, ['A']), /exclusive/)
await assert.rejects(() => core.dispatchBatches(ROOT, campaign, ['A', 'P']), /exclusive/)
console.log('✓ exclusive 批次未完成时机械阻止并行派发')

// P 完成并合流后，A 才能派发
const wtP = dispatchP[0].worktree
writeFileSync(join(wtP, 'notes-p.txt'), 'p\n')
git(wtP, 'add', '-A')
git(wtP, 'commit', '-m', 'feat(p): exclusive work')
const mergedP = await core.mergeTrain(ROOT, campaign, ['P'])
assert.equal(mergedP[0].ok, true, JSON.stringify(mergedP))
const dispatchA = await core.dispatchBatches(ROOT, campaign, ['A'])
assert.equal(dispatchA[0].ok, true, JSON.stringify(dispatchA))
console.log('✓ exclusive 批次合流后恢复并行派发')

// 2) 变异拒绝改测试文件：实现文件 + 测试文件，logic 指向 test/
const wtA = dispatchA[0].worktree
mkdirSync(join(wtA, 'src'), { recursive: true })
mkdirSync(join(wtA, 'test'), { recursive: true })
writeFileSync(join(wtA, 'src', 'calc.js'), 'export function add(a, b) {\n  return a + b\n}\n')
writeFileSync(join(wtA, 'test', 'calc.test.js'), "import assert from 'node:assert/strict'\nimport { add } from '../src/calc.js'\nassert.equal(add(2, 3), 5)\n")
git(wtA, 'add', '-A')
git(wtA, 'commit', '-m', 'feat(a): calc')
await core.runProbe(ROOT, campaign, { cmd: 'node test/calc.test.js', batch: 'A', label: 'baseline', invariants: ['C1'] })

const badMutation = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/calc.test.js',
  mutations: [{ path: 'test/calc.test.js', find: 'assert.equal(add(2, 3), 5)', replace: 'assert.ok(true)' }],
})
assert.equal(badMutation.record.verdict, 'error', JSON.stringify(badMutation.record))
assert.match(badMutation.record.reason, /拒绝改测试文件/)
assert.match(core.mutationText(badMutation.record), /拒绝改测试文件/)

const badRevert = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/calc.test.js',
  paths: ['test/calc.test.js'],
})
assert.equal(badRevert.record.verdict, 'error', JSON.stringify(badRevert.record))
assert.match(badRevert.record.reason, /测试文件/)
console.log('✓ battle_mutation 机械拒绝改测试文件（logic / revert）')

// 3) diffStat + 敏感文件警示：改 tests/ 与 build.gradle
writeFileSync(join(wtA, 'build.gradle'), "plugins { id 'java' }\n")
writeFileSync(join(wtA, 'test', 'calc.test.js'), "import assert from 'node:assert/strict'\nimport { add } from '../src/calc.js'\nassert.ok(add(2, 3) > 0)\n")
git(wtA, 'add', '-A')
git(wtA, 'commit', '-m', 'test(a): loosen assertion')
await core.runProbe(ROOT, campaign, { cmd: 'node test/calc.test.js', batch: 'A', label: 'after', invariants: ['C1'] })
await core.mergeTrain(ROOT, campaign, ['A'])
const report = await core.reportCampaign(ROOT, campaign, { write: false })
assert.match(report.markdown, /### 2\.2 结构变更摘要/)
assert.match(report.markdown, /build\.gradle/)
assert.match(report.markdown, /测试\/构建\/CI/)
const audit = await core.auditCampaign(ROOT, campaign)
assert.ok(audit.findings.some((finding) => finding.code === 'SENSITIVE_FILES'), JSON.stringify(audit.findings))
assert.ok(audit.diffStats.some((stat) => stat.files.some((entry) => entry.sensitive)), 'audit.diffStats 应带敏感文件')
assert.match(audit.markdown, /## 结构变更摘要/)
console.log('✓ diffStat + SENSITIVE_FILES：tests/ 与 build.gradle 改动对盲态可见')

// 4) 物理门禁：cwd 落在 .battle/worktrees 内时视为 worker 会话
assert.equal(core.isInsideWorktree('D:/repo/.battle/worktrees/camp/a'), true)
assert.equal(core.isInsideWorktree('D:\\repo\\.battle\\worktrees\\camp\\a'), true)
assert.equal(core.isInsideWorktree('D:/repo'), false)
assert.equal(core.isInsideWorktree('D:/repo/.battle/campaigns/x'), false)

console.log('\nGUARDS: ALL PASS')
