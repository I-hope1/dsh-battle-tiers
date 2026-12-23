/**
 * DSH 0.2.2-rc.5 委派回归：
 * - startActivation 改为扁平 spec（不再有 request 包装）；
 * - Agent Team 成员=具名子代理（name 参与 startActivation），Team 只保留共享任务板；
 * - 根会话未开启 Agent Teams 时仍可派发具名成员，只是不建任务；
 * - 复用与释放走 listDescendants / sendMessage / Activation.dispose，不再调用已移除的
 *   listMembers / spawnTeammate / drainChildren。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'
import * as plugin from '../lib/index.js'

const ROOT = join(process.cwd(), '.rc5-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)
if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'rc5@example.com')
git(ROOT, 'config', 'user.name', 'RC5')
writeFileSync(join(ROOT, 'README.md'), 'rc5 fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const captured = []
const startCalls = []
const sendCalls = []
const createCalls = []
const updateCalls = []
const updateAttempts = []
const disposed = []
let descendants = []
let teamEnabled = false
let preset = 'battle-lead'

const team = {
  isEnabled: () => teamEnabled,
  createTask: async (caller, request) => {
    createCalls.push(request)
    return { id: `task-${createCalls.length}` }
  },
  updateTask: async (caller, request) => {
    updateAttempts.push({ caller: caller.id, request })
    // rc.5 规则：reassign 只能由 Team Lead（root）发起；battle-lead 不是 root。
    if (request.action === 'reassign' && caller.id !== 'root-1') throw new Error('TEAM_LEAD_REQUIRED')
    updateCalls.push(request)
    return { revision: (request.expectedRevision ?? 1) + 1 }
  },
  // 故意不提供 rc.5 已移除的 API
}

const ctx = {
  tools: { register: (definition) => { captured.push(definition); return () => {} } },
  agentPresets: {
    register: async () => () => {},
    list: async () => [],
    composedPreset: () => preset,
  },
  workingDirectory: { get: () => ROOT, ensure: async () => ROOT },
  subagents: {
    startActivation: async (spec) => {
      startCalls.push(spec)
      const name = spec.name ?? `auto-${startCalls.length}`
      return {
        childId: `child-${name}`,
        name,
        messageId: 'msg-1',
        result: Promise.resolve({}),
        dispose: async () => { disposed.push(name) },
      }
    },
    listDescendants: async () => descendants,
    rootOf: (agent) => ({ id: 'root-1', session: agent.session }),
    sendMessage: async (sender, targetId, content, options) => {
      sendCalls.push({ targetId, content, options })
      return 'msg-2'
    },
    drainDescendants: async () => {},
  },
  get: (name) => name === 'agentTeams' ? team : undefined,
  effect: (fn) => { try { fn() } catch { /* 忽略 */ } return () => {} },
  inject: () => {},
  fiber: { state: 1 },
}
plugin.apply(ctx, { shell: '', probeTimeoutMs: 600000, registerPresets: false, dispatchMode: 'auto', backgroundAfterMs: 120000 })
const tool = (name) => captured.find((definition) => definition.name === name)

const signal = new AbortController().signal
const exec = {
  agent: { id: 'lead-1', session: { id: 'lead-session' }, ctx: { presetId: 'battle-lead' } },
  signal,
  callId: 'call-1',
  rootCallId: 'call-1',
}

const initOut = await tool('battle_init').execute({
  goal: 'rc5 委派回归',
  invariants: [{ id: 'C1', statement: '正确' }],
  entrypoints: [],
  batches: ['A', 'B', 'C'].map((id) => ({
    id,
    title: `批次 ${id}`,
    invariants: ['C1'],
    entrypoints: [],
    acceptance: ['node -e "process.exit(0)"'],
    require_mutation: false,
    scope: ['src/'],
  })),
}, exec)
const campaign = core.loadCampaign(ROOT)
assert.ok(initOut.includes(campaign.id), 'battle_init 应返回战役 id')

// 1) battle_delegate：flat spec
preset = 'battle-commander'
const delegateOut = await tool('battle_delegate').execute({ campaign: campaign.id, instruction: '先合流 A' }, exec)
assert.equal(startCalls.length, 1, 'battle_delegate 应启动一次 startActivation')
const defSpec = startCalls[0]
assert.equal(defSpec.provider, 'spawn')
assert.equal(defSpec.delivery, 'parent')
assert.equal(defSpec.request, undefined, 'rc.5 不应再传嵌套 request')
assert.equal(defSpec.agentPreset, 'battle-lead')
assert.equal(defSpec.parent, exec.agent)
assert.equal(defSpec.cwd, ROOT)
assert.match(defSpec.prompt[0].text, /battle_dispatch/)
assert.match(defSpec.prompt[0].text, /智能体团队/)
assert.match(defSpec.prompt[0].text, /团队优先/)
assert.match(delegateOut, /child-auto-1/)
console.log('✓ battle_delegate：扁平 SubagentActivationSpec，固定 battle-lead 预设')

// 2) 未开启 Agent Teams：仍派具名成员，不建任务
preset = 'battle-lead'
startCalls.length = 0
teamEnabled = false
const dispatchA = await tool('battle_dispatch').execute({ batch: 'A' }, exec)
assert.equal(startCalls.length, 1)
const aSpec = startCalls[0]
assert.equal(aSpec.name, 'batch-a', '成员名应为具名子代理 name')
assert.equal(aSpec.request, undefined, 'fetch 派发也应使用扁平 spec')
assert.equal(aSpec.agentPreset, 'battle-worker')
assert.equal(aSpec.parent, exec.agent)
assert.ok(aSpec.cwd.includes('.battle'), 'cwd 应为该批 worktree')
assert.equal(createCalls.length, 0, 'Team 未启用时不建共享任务')
let loaded = core.loadCampaign(ROOT)
assert.equal(loaded.batches.find((batch) => batch.id === 'A').teamMember, 'batch-a')
assert.equal(loaded.batches.find((batch) => batch.id === 'A').spawnChildId, 'child-batch-a')
assert.match(dispatchA, /batch-a/)
console.log('✓ battle_dispatch（Team 关闭）：具名子代理 + 扁平 spec，不建任务')

// 3) 开启 Agent Teams：建共享任务但不 reassign（rc.5 root-only）；worker 自己 claim
teamEnabled = true
startCalls.length = 0
const dispatchB = await tool('battle_dispatch').execute({ batch: 'B' }, exec)
assert.equal(startCalls.length, 1)
assert.equal(createCalls.length, 1, 'Team 开启时应创建共享任务')
assert.match(createCalls[0].subject, /批次 B/)
assert.equal(updateAttempts.length, 0, 'battle-lead 不应调用 reassign（rc.5 会报 TEAM_LEAD_REQUIRED）')
assert.equal(updateCalls.length, 0)
const bSpec = startCalls[0]
assert.match(bSpec.prompt[0].text, /team_task_update action:"claim"/, 'worker 提示词应要求先 claim')
assert.doesNotMatch(bSpec.prompt[0].text, /已指派给你/)
loaded = core.loadCampaign(ROOT)
const batchB = loaded.batches.find((batch) => batch.id === 'B')
assert.equal(batchB.teamTaskId, 'task-1')
assert.equal(batchB.teamMember, 'batch-b')
assert.match(dispatchB, /task-1/)
console.log('✓ battle_dispatch（Team 开启）：createTask 保持未指派，worker 先 claim（不触发 root-only reassign）')

// 4) reuse：唤醒 inactive 子代理，sendMessage 用 id，不新建 Activation
teamEnabled = false
startCalls.length = 0
descendants = [{
  id: 'child-old',
  kind: 'child',
  mode: 'continuable',
  activity: 'inactive',
  parentId: 'lead-1',
  path: 'agent-1/old-worker',
  label: 'old-worker',
}]
const dispatchC = await tool('battle_dispatch').execute({ batch: 'C', reuse: true }, exec)
assert.equal(sendCalls.length, 1, 'reuse 应 sendMessage 唤醒旧成员')
assert.equal(sendCalls[0].targetId, 'child-old', 'sendMessage 目标应为 Session id')
assert.equal(startCalls.length, 0, 'reuse 不应新建 Activation')
loaded = core.loadCampaign(ROOT)
const batchC = loaded.batches.find((batch) => batch.id === 'C')
assert.equal(batchC.spawnChildId, 'child-old')
assert.match(dispatchC, /复用 team 成员/)
console.log('✓ battle_dispatch(reuse)：listDescendants + sendMessage(Session id)，复用 inactive 成员')

// 5) battle_release：dispose 本进程 Activation，不再 listMembers/drainChildren
descendants = [{
  id: 'child-batch-b',
  kind: 'child',
  mode: 'continuable',
  activity: 'inactive',
  parentId: 'lead-1',
  path: 'agent-1/batch-b',
  label: 'batch-b',
}]
const releaseOut = await tool('battle_release').execute({ member: 'batch-b' }, exec)
assert.ok(disposed.includes('batch-b'), '应 dispose 对应 Activation')
assert.match(releaseOut, /已释放运行时/)
console.log('✓ battle_release：Activation.dispose 精确释放')

// 6) battle_tiers_info：roster 走 listDescendants，不再报 listMembers 错误
const infoOut = await tool('battle_tiers_info').execute({}, exec)
assert.match(infoOut, /团队 roster: 1 名子智能体/)
assert.doesNotMatch(infoOut, /读取失败/)
assert.doesNotMatch(infoOut, /listMembers/)
console.log('✓ battle_tiers_info：rc.5 roster 读取正常')

// 7) 旧代 API（0.2.2-rc.1 一类）：也有 listDescendants，但仍有 drainChildren，startActivation 仍是嵌套 request
{
  const oldCaptured = []
  const oldStarts = []
  const oldCtx = {
    tools: { register: (definition) => { oldCaptured.push(definition); return () => {} } },
    agentPresets: { register: async () => () => {}, list: async () => [], composedPreset: () => 'battle-commander' },
    workingDirectory: { get: () => ROOT, ensure: async () => ROOT },
    subagents: {
      startActivation: async (spec) => {
        oldStarts.push(spec)
        return { childId: 'old-child', result: Promise.resolve({}), dispose: async () => {} }
      },
      drainChildren: async () => {},
      listDescendants: async () => [],
    },
    get: () => undefined,
    effect: (fn) => { try { fn() } catch { /* 忽略 */ } return () => {} },
    inject: () => {},
    fiber: { state: 1 },
  }
  plugin.apply(oldCtx, { shell: '', probeTimeoutMs: 600000, registerPresets: false, dispatchMode: 'auto', backgroundAfterMs: 120000 })
  const oldDelegate = oldCaptured.find((definition) => definition.name === 'battle_delegate')
  const oldOut = await oldDelegate.execute({ campaign: campaign.id }, exec)
  assert.equal(oldStarts.length, 1)
  assert.ok(oldStarts[0].request, '旧代 API 必须继续传嵌套 request')
  assert.equal(oldStarts[0].request.agentPreset, 'battle-lead')
  assert.equal(oldStarts[0].parent, undefined, '旧代 API 不应把 parent 提到顶层')
  assert.match(oldOut, /old-child/)
}
console.log('✓ 旧代 API 探测：有 listDescendants+drainChildren 时保持嵌套 request')

console.log('\nRC5-SUBAGENTS: ALL PASS')
