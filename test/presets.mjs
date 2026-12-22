/**
 * 预设组合回归：三个 battle 预设都必须挂载 compaction（`/compact` + 自动压缩 + 结果裁剪）。
 *
 * 真实事故：预设只挂了 persona/工具行，漏了 compaction group。Host 平面把
 * compaction-basic / command-compact / tool-result-pruner 置为 disabled（preset 拥有），
 * 于是这些会话既没有手动 `/compact`，也没有自动压缩，上下文只涨不降。
 * 这里机械校验声明组合，防止再次漏挂或重复挂载。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { PRESETS } from '../src/prompts.js'

// DSH 0.2.2 移除了 @deepseek-ai/dsh-tool-subagent-control/list-agents 子路径；
// 预设行必须与当前安装能力一致，否则预设会 "never started / 加载失败"。
const requireFromHere = createRequire(fileURLToPath(import.meta.url))
const hasListAgentsSubpath = (() => {
  try {
    requireFromHere.resolve('@deepseek-ai/dsh-tool-subagent-control/list-agents')
    return true
  } catch {
    return false
  }
})()

const COMPACTION_ROWS = ['compaction-basic', 'command-compact', 'tool-result-pruner']
const REQUIRED = {
  'battle-commander': { compaction: true, fs: false, shell: false },
  'battle-lead': { compaction: true, fs: true, shell: true },
  'battle-worker': { compaction: true, fs: true, shell: true },
}

function flatten(rows) {
  const out = []
  const walk = (list) => {
    for (const row of list ?? []) {
      if (row?.group === true) walk(row.config)
      else if (row) out.push(row)
    }
  }
  walk(rows)
  return out
}

for (const preset of PRESETS) {
  const ids = flatten(preset.plugins).map((row) => row.id)
  const unique = new Set(ids)
  assert.equal(ids.length, unique.size, `${preset.id}: 存在重复 row id: ${ids.filter((id, i) => ids.indexOf(id) !== i).join(', ')}`)

  const expected = REQUIRED[preset.id]
  assert.ok(expected, `未预期的预设: ${preset.id}`)

  const rows = flatten(preset.plugins)
  const hasListAgentsRow = rows.some((row) => row.name === '@deepseek-ai/dsh-tool-subagent-control/list-agents')
  if (preset.id === 'battle-worker') {
    assert.equal(hasListAgentsRow, false, `${preset.id}: worker 不应挂 list-agents 子路径`)
  } else {
    assert.equal(hasListAgentsRow, hasListAgentsSubpath, `${preset.id}: list-agents 行必须与当前 DSH 版本能力一致（0.2.2 起移除子路径）`)
  }
  for (const id of COMPACTION_ROWS) {
    assert.ok(ids.includes(id), `${preset.id}: 缺少 compaction 行 ${id}（会话将没有 /compact）`)
  }
  assert.equal(ids.includes('tool-fs'), expected.fs, `${preset.id}: tool-fs 可见性不符合预期`)
  assert.equal(ids.includes('tool-bash') || ids.includes('tool-pwsh'), expected.shell, `${preset.id}: shell 工具可见性不符合预期`)
  console.log(`✓ ${preset.id}：${ids.length} rows · compaction 完整（${COMPACTION_ROWS.join(' / ')}）`)
}

// 主指挥官防火墙：不得出现文件/命令/搜索工具
const commanderIds = flatten(PRESETS.find((preset) => preset.id === 'battle-commander').plugins).map((row) => row.id)
for (const forbidden of ['tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh', 'tool-jobs']) {
  assert.ok(!commanderIds.includes(forbidden), `主指挥官不应有 ${forbidden}（物理信息防火墙）`)
}
// 主指挥官不得挂通用 subagent（“创建子智能体”）；唯一委派入口是 battle_delegate，且提示词要求团队优先
assert.ok(!commanderIds.includes('tool-subagent'), '主指挥官不应挂通用 subagent（已由 battle_delegate 替代）')
const commanderPreset = PRESETS.find((preset) => preset.id === 'battle-commander')
const commanderPersona = flatten(commanderPreset.plugins).find((row) => row.id === 'persona')
assert.ok(commanderPersona?.config?.prefix, '缺少主指挥官 persona')
assert.match(commanderPersona.config.prefix, /battle_delegate/)
assert.match(commanderPersona.config.prefix, /智能体团队/)
assert.match(commanderPersona.config.prefix, /团队优先/)
const leadPersona = flatten(PRESETS.find((preset) => preset.id === 'battle-lead').plugins).find((row) => row.id === 'persona')
assert.match(leadPersona.config.prefix, /团队优先/)
console.log('✓ battle-commander：无文件/命令工具、无通用 subagent、提示词要求团队优先 + battle_delegate')

console.log('\nPRESETS: ALL PASS')
