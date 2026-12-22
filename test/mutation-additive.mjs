/**
 * 变异策略回归：纯新增多文件批次不应使用“反向移除修复”做变异。
 *
 * 场景：批次 A 只新增 src/new/{math,format}.js + test/new.test.js，
 * 没有修改任何既有实现。revert 策略删除新增文件只会让导入/编译失败，
 * 无法证明测试覆盖新逻辑 —— 工具必须判 unsuitable，并要求用 logic 变异
 * （在新增实现里做确定性改写，测试必须失败）。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.mutation-additive-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'mutation@example.com')
git(ROOT, 'config', 'user.name', 'Mutation')
writeFileSync(join(ROOT, 'package.json'), JSON.stringify({ name: 'mutation-fixture', private: true, type: 'module' }, null, 2))
writeFileSync(join(ROOT, 'base.test.js'), "import assert from 'node:assert/strict'\nassert.equal(1, 1)\nconsole.log('base ok')\n")
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: base')

const campaign = await core.initCampaign(ROOT, {
  goal: '纯新增模块 + 测试，验证 logic 变异',
  invariants: [{ id: 'C1', statement: 'formatSum 输出正确和' }],
  entrypoints: [],
  batches: [{
    id: 'A',
    title: '新增 math/format 模块',
    coupling: 'low',
    scope: ['src/new/'],
    acceptance: ['node test/new.test.js'],
    invariants: ['C1'],
    requireMutation: true,
  }],
})
const dispatched = await core.dispatchBatches(ROOT, campaign, ['A'])
assert.equal(dispatched[0].ok, true, JSON.stringify(dispatched))
const worktree = dispatched[0].worktree

// 纯新增：三个新文件，没有修改任何既有实现
mkdirSync(join(worktree, 'src', 'new'), { recursive: true })
mkdirSync(join(worktree, 'test'), { recursive: true })
writeFileSync(join(worktree, 'src', 'new', 'math.js'), 'export function add(a, b) {\n  return a + b\n}\n')
writeFileSync(join(worktree, 'src', 'new', 'format.js'),
  "import { add } from './math.js'\nexport function formatSum(a, b) {\n  return `${a} + ${b} = ${add(a, b)}`\n}\n")
writeFileSync(join(worktree, 'test', 'new.test.js'),
  "import assert from 'node:assert/strict'\nimport { formatSum } from '../src/new/format.js'\nassert.equal(formatSum(1, 2), '1 + 2 = 3')\nconsole.log('new tests passed')\n")

const testCmd = 'node test/new.test.js'
const baseline = await core.runProbe(ROOT, campaign, { cmd: testCmd, batch: 'A', label: 'new-tests-pass' })
assert.equal(baseline.record.pass, true, JSON.stringify(baseline.record))

// 1) auto + 纯新增（untracked）→ 明确判 unsuitable，而不是拿“缺文件编译失败”当击杀
const auto = await core.runMutation(ROOT, campaign, { batch: 'A', testCmd })
assert.equal(auto.record.verdict, 'unsuitable', JSON.stringify(auto.record))
assert.equal(auto.record.additiveOnly, true)
assert.equal(auto.record.killed, false)
assert.match(auto.record.reason, /logic/)
console.log('✓ 纯新增 auto → unsuitable（拒绝用 revert 制造假击杀）')

// 2) audit 对“无有效击杀”的提示应指向 logic 变异
const audit = await core.auditCampaign(ROOT, campaign)
const finding = audit.findings.find((item) => item.code === 'MUTATION_SURVIVED')
assert.ok(finding, audit.markdown)
assert.match(finding.message, /logic/)
console.log('✓ 审计阻断项提示使用 logic 变异')

// 2) logic 变异：把 add 的 + 改成 -，测试必须失败
const logic = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd,
  strategy: 'logic',
  mutations: [{ path: 'src/new/math.js', find: 'return a + b', replace: 'return a - b' }],
})
assert.equal(logic.record.strategy, 'logic')
assert.equal(logic.record.baselineExit, 0)
assert.notEqual(logic.record.mutatedExit, 0)
assert.equal(logic.record.killed, true, JSON.stringify(logic.record))
assert.equal(logic.record.restoreOk, true)
assert.match(readFileSync(join(worktree, 'src', 'new', 'math.js'), 'utf8'), /return a \+ b/)
console.log('✓ logic 变异被测试击杀，且源码已按原字节恢复')

// 3) 提交后 auto 仍识别为纯新增（diff 全部是 A）
git(worktree, 'add', '-A')
git(worktree, 'commit', '-m', 'feat(new): add math/format modules')
const autoCommited = await core.runMutation(ROOT, campaign, { batch: 'A', testCmd })
assert.equal(autoCommited.record.verdict, 'unsuitable', JSON.stringify(autoCommited.record))
console.log('✓ 已提交的纯新增批次仍判 unsuitable')

// 4) 显式 revert 也不允许产生“有效击杀”：记为 ablation-only
const revert = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd,
  strategy: 'revert',
  paths: ['src/new'],
})
assert.equal(revert.record.strategy, 'revert')
assert.equal(revert.record.killed, false, JSON.stringify(revert.record))
assert.equal(revert.record.verdict, 'ablation-only')
assert.match(revert.record.reason, /logic/)
assert.ok(existsSync(join(worktree, 'src', 'new', 'math.js')), 'revert 后必须恢复新增文件')
console.log('✓ 显式 revert 纯新增 → ablation-only，不计击杀，且文件已恢复')

console.log('\nMUTATION-ADDITIVE: ALL PASS')
