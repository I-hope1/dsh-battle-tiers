/**
 * 团队成员字段回归：批次执行者在团队模式下的身份/任务必须可持久化并显示。
 *
 * 背景：Agent Team 面板只统计 durable teammate（spawn_teammate）与共享任务；
 * 旧版 battle_dispatch 只拉 subagent，导致子代理既不进成员列表、也无法
 * list_agents/send_message/interrupt。现在 team 模式会记录 teamMember / teamTaskId，
 * 并在 battle_status 中显示 `team:<name>`。本测试锁定这些数据管道，防止回退。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.team-fields-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'teamfields@example.com')
git(ROOT, 'config', 'user.name', 'TeamFields')
writeFileSync(join(ROOT, 'README.md'), 'team fields fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const campaign = await core.initCampaign(ROOT, {
  goal: '团队成员字段',
  invariants: [],
  entrypoints: [],
  batches: [{ id: 'A', title: '演示', acceptance: ['node -e "process.exit(0)"'], requireMutation: false }],
})
assert.equal(campaign.batches[0].teamMember, null, '新批次默认无 teamMember')
assert.equal(campaign.batches[0].teamTaskId, null, '新批次默认无 teamTaskId')

const dispatched = await core.dispatchBatches(ROOT, campaign, ['A'])
assert.equal(dispatched[0].ok, true, JSON.stringify(dispatched))

// 模拟 team 派发成功后的身份记录（真实 spawn 需要 Agent Team 服务，见 live 验证）
const batch = campaign.batches[0]
batch.teamMember = 'batch-a'
batch.teamTaskId = 'task-1'
batch.spawnChildId = 'child-abc'
await core.saveCampaign(ROOT, campaign)

const loaded = core.loadCampaign(ROOT)
assert.equal(loaded.batches[0].teamMember, 'batch-a')
assert.equal(loaded.batches[0].teamTaskId, 'task-1')
assert.equal(loaded.batches[0].spawnChildId, 'child-abc')

const summary = core.campaignSummary(ROOT, loaded)
assert.match(summary, /team:batch-a/, 'battle_status 必须显示团队成员身份')
assert.doesNotMatch(summary, /child-abc/, '有 teamMember 时不再显示裸 spawnChildId')

// 重新加载时保留字段（normalizeCampaign 不得丢字段）
const renormalized = core.loadCampaign(ROOT)
assert.equal(renormalized.batches[0].teamMember, 'batch-a')

// 团队复用池：teamWorkers 持久化（roster 只增不减，记录创建/复用的成员便于 release）
assert.deepEqual(renormalized.teamWorkers, [], '战役默认无 teamWorkers')
renormalized.teamWorkers = [{ name: 'batch-a', id: 'sess-1', createdAt: '2026-01-01T00:00:00.000Z', batches: ['A'] }]
await core.saveCampaign(ROOT, renormalized)
const withWorkers = core.loadCampaign(ROOT)
assert.equal(withWorkers.teamWorkers[0].name, 'batch-a')
assert.equal(withWorkers.teamWorkers[0].id, 'sess-1')
assert.deepEqual(withWorkers.teamWorkers[0].batches, ['A'])
console.log('✓ teamWorkers 复用池持久化）')
console.log('✓ teamMember / teamTaskId 持久化 + battle_status 显示 team:<name>')
console.log('\nTEAM-FIELDS: ALL PASS')
