/**
 * 跨进程并发回归：并行 Worker 同时写证据台账，不得丢记录/写坏 JSON。
 *
 * 真实风险：Batch A / Batch B 两个 teammate 同时 battle_probe，都会写
 * .battle/campaigns/<id>/evidence/index.json（旧实现读改写）。现在单条证据写
 * evidence/items/<id>.json（唯一文件 + 原子 rename），跨进程并发天然安全；
 * campaign.json 用 wx 文件锁。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as core from '../src/core.js'

const ROOT = join(process.cwd(), '.concurrency-repo')
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
const git = (cwd, ...args) => run(cwd, 'git', args)

if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })
git(ROOT, 'init', '-b', 'main')
git(ROOT, 'config', 'user.email', 'concurrency@example.com')
git(ROOT, 'config', 'user.name', 'Concurrency')
writeFileSync(join(ROOT, 'README.md'), 'concurrency fixture\n')
git(ROOT, 'add', '-A')
git(ROOT, 'commit', '-m', 'chore: fixture')

const campaign = await core.initCampaign(ROOT, {
  goal: '并行 Worker 写台账',
  invariants: [],
  entrypoints: [],
  batches: [{ id: 'A', acceptance: ['node -e "process.exit(0)"'], requireMutation: false, scope: ['src/'] }],
})
const dispatched = await core.dispatchBatches(ROOT, campaign, ['A'])
assert.equal(dispatched[0].ok, true, JSON.stringify(dispatched))

const CORE_URL = pathToFileURL(resolve('src/core.js')).href
const workerScript = `
import { pathToFileURL } from 'node:url'
const core = await import(${JSON.stringify(CORE_URL)})
const repo = ${JSON.stringify(ROOT)}
const campaign = core.loadCampaign(repo)
const tag = process.argv[1]
for (let i = 0; i < 6; i += 1) {
  await core.runProbe(repo, campaign, {
    cmd: 'node -e "process.exit(0)"',
    batch: 'A',
    label: tag + '-' + i,
    note: 'parallel worker ' + tag,
  })
}
`
const WORKERS = 5
const children = Array.from({ length: WORKERS }, (_, index) => new Promise((resolvePromise, rejectPromise) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, `w${index}`], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.on('error', rejectPromise)
  child.on('close', (code) => {
    if (code === 0) resolvePromise()
    else rejectPromise(new Error(`worker w${index} exit ${code}: ${stderr}`))
  })
}))
await Promise.all(children)

const index = core.readEvidence(ROOT, core.loadCampaign(ROOT))
assert.equal(index.length, WORKERS * 6, `证据丢失：期望 ${WORKERS * 6} 条，实际 ${index.length}`)
const ids = new Set(index.map((record) => record.id))
assert.equal(ids.size, index.length, '证据 id 重复')

const itemsDir = join(ROOT, `.battle/campaigns/${campaign.id}/evidence/items`)
const itemFiles = readdirSync(itemsDir).filter((name) => name.endsWith('.json'))
assert.equal(itemFiles.length, WORKERS * 6, '每条证据应一个独立文件')
for (const name of itemFiles) {
  const record = JSON.parse(readFileSync(join(itemsDir, name), 'utf8'))
  assert.ok(record.id && record.pass === true, `${name} 内容损坏`)
  assert.ok(existsSync(join(ROOT, record.logPath)), `${record.id} 日志缺失`)
}
// 不应残留 .lock 文件（锁释放）
const leftovers = readdirSync(itemsDir).filter((name) => name.endsWith('.lock'))
assert.deepEqual(leftovers, [], `残留锁文件: ${leftovers.join(', ')}`)

// campaign.json 仍可解析（跨进程锁未损坏）
const campaignFile = join(ROOT, `.battle/campaigns/${campaign.id}/campaign.json`)
assert.ok(JSON.parse(readFileSync(campaignFile, 'utf8')).id === campaign.id)

console.log('✓ 5 个进程 × 6 条探针并发写入：30 条证据无丢失、JSON 完好、无残留锁')
console.log('\nCONCURRENCY: ALL PASS')
