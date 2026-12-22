/**
 * 证据质量回归：fail-closed 分类 + 缓存命中 + 作废 + 批次执行环境 + 逐 trial 变异。
 *
 * 覆盖真实事故：
 * 1) exit 127 / 命令找不到 / 只有 shell 横幅 → harness-error，绝不判 PASS/击杀。
 * 2) 同命令 stdout 哈希相同且耗时骤降 → 疑似缓存命中，不计正证据；fresh:true 可显式声明新执行。
 * 3) battle_invalidate 保留记录但把证据排除出计数。
 * 4) 批次级 shell / env / command_prefix 自动套用到探针（基础命令与生效命令分开记录）。
 * 5) 纯新增批次的 logic 变异逐个 trial 独立判定，多个改写必须全部被击杀才算 killed。
 * 6) probe/mutation 的 note 与 dirty 快照落台账。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.evidence-quality-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)
rmSync(join(tmpdir(), 'dsh-battle-evidence-quality-stale-marker'), { force: true })

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'evidence@example.com')
git(ROOT, 'config', 'user.name', 'Evidence')
writeFileSync(join(ROOT, 'package.json'), JSON.stringify({ name: 'evidence-fixture', private: true, type: 'module' }, null, 2))
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

// ── 0. 纯函数分类：退出码 / 横幅 / 正常输出 ───────────────────
const exit127 = core.detectHarnessError({
  code: 127, stdout: '', stderr: 'bash: line 1: nope: command not found', timedOut: false,
})
assert.equal(exit127.harnessError, true, 'exit 127 必须判 harness-error')

const cmdNotFound = core.detectHarnessError({
  code: 1, stdout: '', stderr: "'foo' is not recognized as an internal or external command", timedOut: false,
})
assert.equal(cmdNotFound.harnessError, true, 'cmd 的 “not recognized” 必须判 harness-error')

const banner = core.detectHarnessError({
  code: 0,
  stdout: 'Microsoft Windows [Version 10.0.22631.4460]\r\n(c) Microsoft Corporation. All rights reserved.\r\n\r\nD:\\repo>',
  stderr: '',
  timedOut: false,
})
assert.equal(banner.harnessError, true, 'banner-only（exit 0）必须判 harness-error')

const bannerMixed = core.detectHarnessError({
  code: 0, stdout: 'Microsoft Windows [Version 10.0.22631.4460]\r\nAll tests passed (3)\r\n', stderr: '', timedOut: false,
})
assert.equal(bannerMixed.harnessError, false, '横幅 + 真实输出不应判 harness-error')

const normal = core.detectHarnessError({ code: 0, stdout: 'ok\n', stderr: '', timedOut: false })
assert.equal(normal.harnessError, false, '正常输出不得判 harness-error')
console.log('✓ 分类器：127 / not recognized / banner-only / 正常输出')

// ── 1. 战役 + 批次执行环境（shell / env / command_prefix）─────
const campaign = await core.initCampaign(ROOT, {
  goal: '验证 fail-closed 证据质量',
  invariants: [{ id: 'C1', statement: 'add 返回正确和' }],
  entrypoints: [],
  batches: [{
    id: 'A',
    title: '证据质量批次',
    coupling: 'low',
    scope: ['src/new/', 'test/'],
    acceptance: ['node test/new.test.js'],
    invariants: ['C1'],
    requireMutation: true,
    shell: 'bash',
    env: { BATTLE_TEST_ENV: 'from-batch' },
    commandPrefix: 'echo prefix-ok &&',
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
writeFileSync(join(worktree, 'make.js'), [
  "import { existsSync, writeFileSync } from 'node:fs'",
  "import { tmpdir } from 'node:os'",
  "import { join } from 'node:path'",
  "const marker = join(tmpdir(), 'dsh-battle-evidence-quality-stale-marker')",
  'const first = !existsSync(marker)',
  "if (first) { writeFileSync(marker, '1'); const until = Date.now() + 2000; while (Date.now() < until) { /* busy wait */ } }",
  "console.log('build ok')",
  '',
].join('\n'))

writeFileSync(join(worktree, 'make-cache.js'), "console.log('> Task :test UP-TO-DATE')\n")

// 批次级 shell/env/command_prefix 自动套用；基础命令与生效命令分开记录
const envProbe = await core.runProbe(ROOT, campaign, {
  cmd: 'node -e "console.log(process.env.BATTLE_TEST_ENV)"',
  batch: 'A',
  label: 'batch-env',
  note: '验证批次 env 注入',
})
assert.equal(envProbe.record.pass, true, JSON.stringify(envProbe.record))
assert.equal(envProbe.record.shell, 'bash')
assert.equal(envProbe.record.baseCmd, 'node -e "console.log(process.env.BATTLE_TEST_ENV)"')
assert.ok(envProbe.record.cmd.startsWith('echo prefix-ok &&'), `command_prefix 未套用: ${envProbe.record.cmd}`)
assert.ok(envProbe.record.envKeys.includes('BATTLE_TEST_ENV'))
assert.match(envProbe.record.stdoutTail, /prefix-ok/)
assert.match(envProbe.record.stdoutTail, /from-batch/)
assert.equal(envProbe.record.dirty, true, 'worktree 有未跟踪新文件 → dirty 快照应为 true')
assert.equal(envProbe.record.note, '验证批次 env 注入')
assert.match(core.probeText(envProbe.record), /备注: 验证批次 env 注入/)
console.log('✓ 批次 shell/env/command_prefix 自动套用 + dirty/note 落台账')

// ── 2. harness-error：命令不存在不得 PASS ─────────────────────
const missing = await core.runProbe(ROOT, campaign, {
  cmd: 'definitely-not-a-real-command-xyz',
  batch: 'A',
  label: 'missing-command',
})
assert.equal(missing.record.harnessError, true, JSON.stringify(missing.record))
assert.equal(missing.record.pass, false, 'harness-error 不能 PASS')
assert.match(core.probeText(missing.record), /harness-error/)
console.log('✓ 命令不存在 → harness-error，不计 PASS')

// ── 3. 缓存命中启发式 + fresh 覆盖 ───────────────────────────
const build1 = await core.runProbe(ROOT, campaign, { cmd: 'node make.js', batch: 'A', label: 'build-1' })
assert.equal(build1.record.pass, true)
assert.equal(build1.record.staleSuspected, false)
assert.ok(build1.record.durationMs >= 1500, `首次构建应较慢，实际 ${build1.record.durationMs}ms`)

const build2 = await core.runProbe(ROOT, campaign, { cmd: 'node make.js', batch: 'A', label: 'build-2' })
assert.equal(build2.record.pass, false, '疑似缓存命中不得计 PASS')
assert.equal(build2.record.staleSuspected, true, JSON.stringify(build2.record))
assert.equal(build2.record.duplicateOf, build1.record.id)
assert.match(core.probeText(build2.record), /疑似缓存命中/)

const build3 = await core.runProbe(ROOT, campaign, {
  cmd: 'node make.js', batch: 'A', label: 'build-3', fresh: true,
})
assert.equal(build3.record.pass, true, 'fresh:true 显式声明新执行应计 PASS')
assert.equal(build3.record.staleSuspected, false)
assert.equal(build3.record.fresh, true)
assert.equal(typeof build3.record.worktreeHash, 'string')

// 输出含 Gradle UP-TO-DATE/FROM-CACHE：worktree 未变时直接标缓存命中
const cache1 = await core.runProbe(ROOT, campaign, { cmd: 'node make-cache.js', batch: 'A', label: 'cache-marker-1' })
assert.equal(cache1.record.cacheMarker, true)
const cache2 = await core.runProbe(ROOT, campaign, { cmd: 'node make-cache.js', batch: 'A', label: 'cache-marker-2' })
assert.equal(cache2.record.staleSuspected, true, JSON.stringify(cache2.record))
console.log('✓ 缓存命中 → 不计 PASS；fresh:true 覆盖；UP-TO-DATE/FROM-CACHE 标记判缓存')

// ── 4. 编码告警 ─────────────────────────────────────────────
const encoding = await core.runProbe(ROOT, campaign, {
  cmd: "node -e \"process.stdout.write('\\uFFFD')\"",
  batch: 'A',
  label: 'gbk-output',
})
assert.equal(encoding.record.encodingWarning, true, JSON.stringify(encoding.record))
assert.match(core.probeText(encoding.record), /非 UTF-8/)
console.log('✓ 非 UTF-8 输出 → encodingWarning')

// ── 5. 作废证据：保留记录但从计数排除 ───────────────────────
await core.invalidateEvidence(ROOT, campaign, build3.record.id, '演示作废：缓存标记文件干扰', build2.record.id)
const index = core.readEvidence(ROOT, campaign)
const invalidated = index.find((record) => record.id === build3.record.id)
assert.equal(invalidated.invalidated, true)
assert.equal(invalidated.supersededBy, build2.record.id)
await assert.rejects(
  core.invalidateEvidence(ROOT, campaign, build3.record.id, '重复作废'),
  /已作废/,
)
assert.match(core.campaignSummary(ROOT, campaign), /已作废证据: 1 条/)
console.log('✓ battle_invalidate：保留记录、排除计数、重复作废被拒')

// ── 6. 变异：逐 trial 独立判定 ──────────────────────────────
const baseline = await core.runProbe(ROOT, campaign, {
  cmd: 'node test/new.test.js', batch: 'A', label: 'new-tests-pass', invariants: ['C1'],
})
assert.equal(baseline.record.pass, true, JSON.stringify(baseline.record))

// 一个等价改写（存活）+ 一个真改写（击杀）→ 整体不算 killed
const partial = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  mutations: [
    { path: 'src/new/add.js', find: 'return a + b', replace: 'return a + b + 0' },
    { path: 'src/new/add.js', find: 'return a + b', replace: 'return a - b' },
  ],
  note: '一个等价改写 + 一个真改写',
})
assert.equal(partial.record.trialCount, 2)
assert.equal(partial.record.killedCount, 1)
assert.equal(partial.record.killed, false, JSON.stringify(partial.record.trials))
assert.equal(partial.record.verdict, 'survived')
assert.ok(partial.record.trials[0].killed === false && partial.record.trials[1].killed === true)
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource, '源码必须按原字节恢复')
assert.match(core.mutationText(partial.record), /备注: 一个等价改写 \+ 一个真改写/)

// 两个改写都被击杀 → killed
const allKilled = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'node test/new.test.js',
  mutations: [
    { path: 'src/new/add.js', find: 'return a + b', replace: 'return a - b' },
    { path: 'src/new/add.js', find: 'return a + b', replace: 'return a * b' },
  ],
})
assert.equal(allKilled.record.trialCount, 2)
assert.equal(allKilled.record.killedCount, 2)
assert.equal(allKilled.record.killed, true, JSON.stringify(allKilled.record.trials))
assert.equal(allKilled.record.verdict, 'killed')
assert.equal(allKilled.record.restoreOk, true)
assert.equal(readFileSync(join(worktree, 'src', 'new', 'add.js'), 'utf8'), addSource)
console.log('✓ logic 变异逐 trial 判定：部分击杀不算 killed，全部击杀才算')

// 测试命令本身不存在 → 基线 harness-error，不计击杀
const harnessMutation = await core.runMutation(ROOT, campaign, {
  batch: 'A',
  testCmd: 'definitely-not-a-real-test-cmd',
  mutations: [{ path: 'src/new/add.js', find: 'return a + b', replace: 'return a - b' }],
})
assert.equal(harnessMutation.record.verdict, 'harness-error')
assert.equal(harnessMutation.record.harnessError, true)
assert.equal(harnessMutation.record.killed, false)
assert.match(core.mutationText(harnessMutation.record), /harness-error/)
console.log('✓ 变异基线 harness-error → 不计击杀')

console.log('\nEVIDENCE-QUALITY: ALL PASS')
console.log(`repo 保留在 ${ROOT}（可人工检查后用 rm -rf 删除）`)
