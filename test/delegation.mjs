/**
 * 主指挥官委派回归：
 * - battle-commander 预设不再挂通用 subagent（“创建子智能体”），由 test/presets.mjs 机械断言；
 * - 唯一委派入口 battle_delegate 固定用 battle-lead 独立预设启动副指挥官（Agent Teams 的 teammate
 *   只能继承调用者预设，无法承担副指挥官角色）；
 * - 提示词要求副指挥官优先创建/复用智能体团队；
 * - 非主指挥官调用 battle_delegate 被拒绝。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'
import * as plugin from '../lib/index.js'

const ROOT = join(process.cwd(), '.delegation-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)
if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'delegate@example.com')
git(ROOT, 'config', 'user.name', 'Delegate')
writeFileSync(join(ROOT, 'README.md'), 'delegation fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const campaign = await core.initCampaign(ROOT, {
  goal: '委派回归',
  invariants: [{ id: 'C1', statement: '正确' }],
  entrypoints: [],
  batches: [{ id: 'A', invariants: ['C1'], acceptance: ['node -e "process.exit(0)"'], requireMutation: false, scope: ['src/'] }],
})

const captured = []
const activations = []
const ctx = {
  tools: { register: (def) => { captured.push(def); return () => {} } },
  agentPresets: {
    register: async () => () => {},
    composedPreset: () => 'battle-commander',
  },
  workingDirectory: { get: () => ROOT, ensure: async () => ROOT },
  subagents: {
    startActivation: async (options) => {
      activations.push(options)
      return { childId: 'child-lead-1', messageId: 'msg-1' }
    },
  },
  effect: (fn) => { try { fn() } catch { /* 忽略 */ } return () => {} },
  get: () => undefined,
  inject: () => {},
  fiber: { state: 1 },
}
plugin.apply(ctx, { shell: '', probeTimeoutMs: 600000, registerPresets: false, dispatchMode: 'auto', backgroundAfterMs: 120000 })
assert.ok(captured.some((def) => def.name === 'battle_delegate'), '应注册 battle_delegate')
assert.ok(captured.some((def) => def.name === 'battle_dispatch'), '应保留 battle_dispatch')
const delegate = captured.find((def) => def.name === 'battle_delegate')

const signal = new AbortController().signal
const exec = {
  agent: { id: 'agent-commander', session: { id: 'sess-1' }, ctx: { presetId: 'battle-commander' } },
  signal,
  callId: 'call-1',
  rootCallId: 'call-1',
}
const output = await delegate.execute({ campaign: campaign.id, instruction: '先合流 A' }, exec)
assert.equal(activations.length, 1)
const activation = activations[0]
assert.equal(activation.provider, 'spawn')
assert.equal(activation.delivery, 'parent')
assert.equal(activation.request.agentPreset, 'battle-lead', '副指挥官必须使用独立 battle-lead 预设')
assert.equal(activation.request.parent, exec.agent)
assert.equal(activation.request.cwd, ROOT)
const prompt = activation.request.prompt.map((block) => block.text).join('\n')
assert.match(prompt, /battle_dispatch/)
assert.match(prompt, /智能体团队/)
assert.match(prompt, /团队优先/)
assert.match(prompt, /entrypoints/)
assert.match(prompt, /先合流 A/)
assert.match(output, /child-lead-1/)
assert.match(output, /battle_delegate/)
console.log('✓ 主指挥官→副指挥官：battle_delegate 固定 battle-lead 预设，提示团队优先与入口验证')

// 非主指挥官调用 → 拒绝
ctx.agentPresets.composedPreset = () => 'battle-lead'
await assert.rejects(
  () => delegate.execute({ campaign: campaign.id }, { ...exec, agent: { ...exec.agent, ctx: { presetId: 'battle-lead' } } }),
  /只允许主指挥官/,
)
console.log('✓ battle_delegate 只允许主指挥官调用')

// 主指挥官也不能绕过 battle_delegate 直接 battle_dispatch
ctx.agentPresets.composedPreset = () => 'battle-commander'
const dispatch = captured.find((def) => def.name === 'battle_dispatch')
await assert.rejects(
  () => dispatch.execute({ batch: 'A', spawn: false }, exec),
  /主指挥官不能直接 battle_dispatch/,
)
console.log('✓ 主指挥官直接 battle_dispatch 被机械拒绝（必须走 battle_delegate）')

console.log('\\nDELEGATION: ALL PASS')
