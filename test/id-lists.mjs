/**
 * ID 列表宽容解析：支持 "invariants": "C5,C6"（逗号/中文逗号/分号分隔的字符串）。
 * 覆盖：核心 parseIdList、battle_init 批次 invariants/entrypoints、battle_probe
 * invariants/entrypoints、battle_merge union_invariants、accepted_debt invariants。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'
import * as plugin from '../src/index.js'

// ── 1) 核心解析 ─────────────────────────────────────────────
assert.deepEqual(core.parseIdList('C5,C6'), ['C5', 'C6'])
assert.deepEqual(core.parseIdList('C5, C6'), ['C5', 'C6'])
assert.deepEqual(core.parseIdList('C5，C6'), ['C5', 'C6'])
assert.deepEqual(core.parseIdList('C5; C6'), ['C5', 'C6'])
assert.deepEqual(core.parseIdList('C5\nC6'), ['C5', 'C6'])
assert.deepEqual(core.parseIdList('C5'), ['C5'])
assert.deepEqual(core.parseIdList('["C5","C6"]'), ['C5', 'C6'])
assert.deepEqual(core.parseIdList(['C5', 'C6']), ['C5', 'C6'])
assert.deepEqual(core.parseIdList(''), [])
assert.deepEqual(core.parseIdList(undefined), [])
assert.deepEqual(core.parseIdList('C5,,C6'), ['C5', 'C6'])
assert.throws(() => core.parseIdList(42, 'invariants'), /数组或逗号分隔/)
assert.throws(() => core.parseIdList('[C5,C6]', 'invariants'), /不是合法 JSON 数组/)
assert.throws(() => core.parseIdList({ a: 1 }, 'invariants'), /数组或逗号分隔/)
console.log('✓ parseIdList：数组 / JSON 数组字符串 / 逗号分隔字符串（中英文）/ 单个 id；非法输入 fail-closed')

// ── 2) 工具层：battle_init / battle_probe / battle_merge ────
const ROOT = join(process.cwd(), '.idlist-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)
if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'ids@example.com')
git(ROOT, 'config', 'user.name', 'Ids')
writeFileSync(join(ROOT, 'README.md'), 'id list fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const captured = []
let preset = 'battle-commander'
const ctx = {
  tools: { register: (def) => { captured.push(def); return () => {} } },
  agentPresets: { register: async () => () => {}, composedPreset: () => preset },
  workingDirectory: { get: () => ROOT, ensure: async () => ROOT },
  subagents: { startActivation: async () => ({ childId: 'x' }) },
  effect: (fn) => { try { fn() } catch { /* 忽略 */ } return () => {} },
  get: () => undefined,
  inject: () => {},
  fiber: { state: 1 },
}
plugin.apply(ctx, { shell: '', probeTimeoutMs: 600000, registerPresets: false, dispatchMode: 'auto', backgroundAfterMs: 120000 })
const tool = (name) => captured.find((def) => def.name === name)
const signal = new AbortController().signal
const exec = {
  agent: { id: 'agent-1', session: { id: 'sess-1' }, ctx: { presetId: 'battle-commander' } },
  signal,
  callId: 'call-1',
  rootCallId: 'call-1',
}

await tool('battle_init').execute({
  goal: 'ID 列表解析',
  invariants: [{ id: 'C5', statement: '五' }, { id: 'C6', statement: '六' }],
  entrypoints: [{ id: 'EP1', statement: '入口一' }, { id: 'EP2', statement: '入口二' }],
  batches: [{
    id: 'A',
    invariants: 'C5,C6',
    entrypoints: 'EP1,EP2',
    acceptance: ['node -e "process.exit(0)"'],
    require_mutation: false,
    scope: ['src/'],
  }],
  repo: ROOT,
}, exec)
let campaign = core.loadCampaign(ROOT)
assert.deepEqual(campaign.batches[0].invariants, ['C5', 'C6'], '批次 invariants 逗号字符串应解析为数组')
assert.deepEqual(campaign.batches[0].entrypoints, ['EP1', 'EP2'], '批次 entrypoints 逗号字符串应解析为数组')

// 副指挥官派发（spawn:false 只建 worktree）
preset = 'battle-lead'
await tool('battle_dispatch').execute({ batch: 'A', spawn: false, repo: ROOT }, exec)
const wt = campaign.batches[0].worktree
mkdirSync(join(ROOT, wt, 'src'), { recursive: true })
writeFileSync(join(ROOT, wt, 'src', 'a.js'), 'export const a = 1\n')
git(join(ROOT, wt), 'add', '-A')
git(join(ROOT, wt), 'commit', '-m', 'feat: a')

await tool('battle_probe').execute({
  cmd: 'node -e "process.exit(0)"',
  batch: 'A',
  label: 'probe-ids',
  invariants: 'C5,C6',
  entrypoints: 'EP1,EP2',
  repo: ROOT,
}, exec)
const probe = core.readEvidence(ROOT, core.loadCampaign(ROOT)).find((record) => record.label === 'probe-ids')
assert.deepEqual(probe.invariants, ['C5', 'C6'])
assert.deepEqual(probe.entrypoints, ['EP1', 'EP2'])

await tool('battle_merge').execute({
  batches: ['A'],
  integration: true,
  union_cmd: 'node -e "process.exit(0)"',
  union_invariants: 'C5,C6',
  repo: ROOT,
}, exec)
const union = core.readEvidence(ROOT, core.loadCampaign(ROOT)).find((record) => record.label === 'integration-union-full')
assert.deepEqual(union.invariants, ['C5', 'C6'])
console.log('✓ 工具层：battle_init / battle_probe / battle_merge 接受 "C5,C6" 与 "EP1,EP2" 并规范化为数组')

// accepted_debt 内的 invariants/entrypoints 也支持逗号字符串
campaign = core.loadCampaign(ROOT)
const debt = core.prepareAcceptedDebt(campaign, { text: '契约外局限', contract_impact: 'none', invariants: 'C5,C6', entrypoints: 'EP1,EP2' }, { strict: true })
assert.deepEqual(debt.invariants, ['C5', 'C6'])
assert.deepEqual(debt.entrypoints, ['EP1', 'EP2'])
console.log('✓ accepted_debt.invariants/entrypoints 也接受逗号分隔字符串')

console.log('\\nID-LISTS: ALL PASS')
