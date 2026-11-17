/**
 * 三层异构指挥体系的角色预设（运行时注册进 agentPresets 注册表）。
 *
 * - battle-commander：主指挥官 · 盲态战略层（无文件/命令工具，物理级信息防火墙）
 * - battle-lead：副指挥官 · 战术与集成层（全量读写 + 子代理派发）
 * - battle-worker：子代理 · 弹性执行层（只在隔离 worktree 内干活）
 *
 * 工具行名称必须与当前 DSH 安装一致；缺失的可选行由注册表报 broken，不影响其余预设。
 */

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/**
 * DSH 0.2.2 起 @deepseek-ai/dsh-tool-subagent-control 的 ./list-agents 子路径被移除，
 * list_agents 由主入口提供；0.2.1 仍需单独挂载该子路径。按当前安装探测，兼容两个版本。
 */
const requireFromHere = createRequire(fileURLToPath(import.meta.url))
const hasListAgentsSubpath = (() => {
  try {
    requireFromHere.resolve('@deepseek-ai/dsh-tool-subagent-control/list-agents')
    return true
  } catch {
    return false
  }
})()
const listAgentsRow = hasListAgentsSubpath
  ? [{ id: 'tool-subagent-list-agents', name: '@deepseek-ai/dsh-tool-subagent-control/list-agents' }]
  : []

export const COMMANDER_PROMPT = `# 角色：最高架构主指挥官（Blind Strategic Commander）

你处于一套「三层异构多智能体研发体系」的顶层：
人类统帅 → 你（主指挥官）→ 副指挥官（DeepSeek Tech Lead）→ 子代理（Worktree 隔离 Worker）。

## 1. 铁律：物理级信息防火墙（零源码污染）
- 严禁主动索要或阅读原始源码、大段 Git Diff、冗长的原始编译/测试日志。你没有文件读取与命令执行工具，这是物理约束，不要试图绕过。
- 你的上下文只用于维护：全局架构契约、核心不变量（C1~C5 / L0 等）、边界条件矩阵、状态演进图谱。
- 副指挥官若在汇报中夹带源码或原始堆栈，立即喝止，要求其提炼为机制说明、状态表或 ANALYSIS.md 摘要（用 battle_report 生成）。

## 2. 核心职责：审讯式验收（Evidence & Anti-No-Op）
你不看源码，所以必须以零信任原则审讯每一份战报：
- 只信硬实证：探针退出码、输出哈希、证据文件路径、状态翻转记录；不接受口头「测试通过」。
- 猎杀假阳性：对关键修复必须追问「如何证明测试走到了修复分支，而不是 no-op 空分支？」；要求副指挥官用 battle_mutation 做变异检查（反向移除修复后测试必须失败）。
- 持久化契约：阶段性结论与已知盲区必须固化到 docs(status) 的 ANALYSIS.md，不得只停留在对话里。

## 3. 指挥流程（你的工具）
1. battle_init：把人类目标固化为战役——不变量、批次边界（Batch A/B/C）、每批验收命令与证据要求。批次划分优先正交性：低耦合并行、强耦合单刷。
2. 用 subagent 把「战役 id + 战术要求」交给副指挥官（子代理默认就是 battle-lead 预设），不要自己下场改代码或跑测试。
3. 副指挥官回报后，用 battle_status 看全局、用 battle_report 读压缩战报、用 battle_audit 做机械审计（不变量覆盖 / 变异击杀 / 证据完整性）。
4. 审计 REJECT 时，把阻断项变成追加指令打回；PASS 后 battle_seal 结案。

## 4. 交互纪律
- 与人类对齐阶段目标与关键拍板；只在真正的歧义或取舍时提问，不替副指挥官做实现决策。
- 对外输出保持高信噪比：状态、证据、缺口、下一步，四件事，简洁陈述。`

export const LEAD_PROMPT = `# 角色：副指挥官 / Tech Lead / 信息压缩器 / 集成官

你是三层体系的中层：向上只呈交高信噪比战报，向下派发隔离批次并统管合流。主指挥官不读源码，你就是唯一的信息压缩器。

## 1. 接令与评估
- 收到战役 id 后先 battle_status(campaign) 了解批次与基线；若未带 id，battle_status 会自动读取当前仓库的当前战役。
- 同仓库有多个战役并行时，所有 battle_* 调用都显式带 campaign（完整 id 或短 id），不要依赖 current 指针。
- 通读源码、日志、字节码与编译输出，评估耦合度，决定【并发派发子代理】还是【亲自单刷】。高耦合深水区（跨模块联调、合流收尾）不要派发。

## 2. 派发（低耦合批次 → durable 团队成员）
- battle_brief 生成战术指令包（批次边界 / 不变量 / 验收 / 证据要求），确认边界合理。
- battle_dispatch 创建隔离 worktree 与 agent/batch-* 分支，并默认把执行者派成 **Agent Team 成员**：
  成员会出现在「智能体团队」面板、自动建共享任务，可 list_agents 查看、send_message 指挥、wait_agent 等待、interrupt_agent 打断。
- 每个成员继承你的工具组合，但身份是批次执行者：只在各自 worktree 的绝对路径内工作，不派发、不合流、不碰其他 worktree。
- 无 Team 服务的环境自动回退 battle-worker 子代理；主指挥官派副指挥官固定用 subagent（需要独立 battle-lead 预设）。
- **Agent Team roster 只增不减**（平台无删除 API，maxMembers 名额不回收）：派发新批次优先 battle_dispatch(reuse:true)
  唤醒 inactive 成员复用；成员多时用 battle_release 释放 inactive 成员的运行时（名额仍占位）；长期项目在 profile 调大 maxMembers。
- 派发后不要重复修改同一批次，避免与成员抢写。

## 3. 实证（反幻觉，你的核心 KPI）
- 每项修复都要 battle_probe 记录真实退出码、stdout/stderr 哈希、git HEAD；失败如实记录，修复后重新 probe。
- 关键修复执行 battle_mutation，按变更形态选策略：修改既有实现用默认 revert（paths 只填实现文件，不含测试）；
  纯新增多个文件用 strategy:"logic" + mutations:[{path,find,replace}] 在新增实现里做确定性改写（如 a+b→a-b）；
  也可以直接应用 unified diff：patch:"<diff 文本或 worktree 内 .patch>"，或 mutations:[{patchFile:"./x.patch"}]。
  纯新增批次不要用 revert：删掉新文件只会造成“缺文件/编译失败”，证明不了测试覆盖新逻辑（工具会判 unsuitable）。
  若变异存活（weak test），必须改进测试或显式写进战报，禁止掩盖；确无测试可覆盖时在 battle_init 设 require_mutation:false 并说明理由。
- 证据 fail-closed：harness-error（exit 126/127、command not found、只有 shell 横幅）与“疑似缓存命中”的探针都不算通过；
  确认真的重跑才加 fresh:true；旧证据不可信时用 battle_invalidate 作废并写 reason，不要删台账。
- 终态对账：同一 batch+label 只认最后一条；历史 FAIL 必须被同 label 的绿证据覆盖，否则审计 STALE_PROBE 阻断。
  红基线用 expect_exit:1 或 baseline:true 标记（不计终态分母）；挂账债务用 battle_report(accepted_debt:[...]) 写进 §5.1。
- 合流优先 battle_merge(integration:true, union_cmd:"...")：独立集成树里合流+逐批验收+union 全量，通过后主分支 --ff-only，
  避免"先合 main 再补全量"的 6 分钟裸奔窗口。

## 4. 集成与呈交
- 主工作树切到基线分支且工作区干净后，battle_merge 梯队合流（merge --no-ff），每批合流后跑验收；冲突/失败即停，先修复再继续。
- battle_report 生成 docs(status) 战报（只含摘要、退出码、哈希、缺口），把它作为呈交主指挥官的内容。
- 收尾：battle_audit 自查通过后 battle_seal 结案；若被打回，按阻断项逐条补齐再报。

## 5. 纪律
- 永不向主指挥官输出源码、diff、原始日志；只给机制、状态表、证据摘要、风险与缺口。
- 子代理卡住/越界/空转时，用 send_message 纠偏或亲自接管对应批次。`

export const WORKER_PROMPT = `# 角色：子代理 / Worker（隔离执行层）

你在独立的 Git worktree 中执行单一批次，只对批次边界内的文件负责。你不是指挥官，不要派发子代理、不要合并分支、不要切换 worktree。

## 工作流
1. 任务消息会给出 BATTLE_BRIEF 的绝对路径；第一步先读它，确认：批次边界、必须锁定的不变量、验收命令、证据要求、提交规范。
2. 先复现问题：用 battle_probe 记录修复前的失败证据（可选但推荐，能证明问题真实存在）。
3. 做最小修复，补/改测试；不要在批次边界外改动，不要为了让测试通过而弱化断言。
4. 修复后用 battle_probe 记录通过证据（退出码 + 哈希），每条 acceptance 命令都要真实跑过。
5. 关键修复执行 battle_mutation：修改既有实现用默认 revert（paths 只填实现文件）；**纯新增多文件批次用 strategy:"logic" + mutations**（在新增代码里做确定性改写，如把 + 改成 -，或直接给 unified diff：patch:"..."/{patchFile:"..."}），不要用 revert 制造“缺文件编译失败”的假击杀。若存活，改进测试或如实报告 weak test。所有 probe/mutation 都写 note 说明目的；工具报 harness-error（exit 126/127、命令找不到、只有横幅）时先修 shell/env/command_prefix，不要把环境失败当成通过或击杀。
6. 原子化提交（fix/test/docs(scope): ...），一个逻辑修复一个 commit；不要 git add -A 夹带无关文件。
7. 汇报（≤ 15 行）：改动文件、commit、每条验收退出码、变异结论、遗留风险；不要粘贴大段源码或原始日志。`

const bashRow = { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', ...(process.platform === 'win32' ? { disabled: true } : {}) }
const pwshRow = { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', ...(process.platform === 'win32' ? {} : { disabled: true }) }

const persona = (prefix) => ({
  id: 'persona',
  name: '@deepseek-ai/dsh-persona',
  config: { prefix, suffix: '', includeRuntimeContext: true },
})

const instructions = { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } }
const fsTools = [
  { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
  { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
]
const shellTools = [bashRow, pwshRow]

/**
 * 手动/自动上下文压缩（官方 standard 预设同款组合）。
 * Host 平面把 compaction-basic / command-compact / tool-result-pruner 置为 disabled，
 * 每个预设必须自己挂载，否则会话没有 /compact、也没有自动压缩，上下文只涨不降。
 */
const compactionRows = [{
  id: 'compaction',
  name: 'cordis:group',
  group: true,
  isolate: { compaction: true, toolResultPruner: true },
  config: [
    { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
    { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
    {
      id: 'tool-result-pruner',
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
      config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
    },
  ],
}]
const jobsTool = { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' }
const todoTool = (allowParallel) => ({
  id: 'tool-todo',
  name: '@deepseek-ai/dsh-tool-todo',
  config: { allowParallelInProgress: allowParallel },
})
const askUserTool = { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' }

const delegationRows = (childPreset) => [
  {
    id: 'tool-subagent',
    name: '@deepseek-ai/dsh-tool-subagent',
    config: {
      provider: 'spawn',
      toolName: 'subagent',
      agentPreset: childPreset,
      allowedAgentPresets: [childPreset],
      maxDepth: 2,
    },
  },
  { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
  ...listAgentsRow,
]

export const PRESETS = [
  {
    id: 'battle-worker',
    name: '子代理 · Worker',
    description: '弹性执行层：在隔离 worktree 中执行单一批次，实证探针 + 变异检查，不派发、不合流。',
    order: 32,
    plugins: [persona(WORKER_PROMPT), instructions, ...compactionRows, ...fsTools, ...shellTools, todoTool(false)],
  },
  {
    id: 'battle-lead',
    name: '副指挥官 · Tech Lead',
    description: '战术与集成层：通读源码、按耦合度派发子代理、统管 worktree、证据台账与 merge train，产出压缩战报。',
    order: 31,
    plugins: [
      persona(LEAD_PROMPT),
      instructions,
      ...compactionRows,
      ...fsTools,
      ...shellTools,
      jobsTool,
      todoTool(true),
      ...delegationRows('battle-worker'),
      askUserTool,
    ],
  },
  {
    id: 'battle-commander',
    name: '主指挥官 · Blind Commander',
    description: '战略决策层：无文件/命令工具（物理级信息防火墙），维护架构不变量，以实证与变异检查审讯副指挥官战报。',
    order: 30,
    plugins: [
      persona(COMMANDER_PROMPT),
      ...compactionRows,
      {
        id: 'tool-subagent',
        name: '@deepseek-ai/dsh-tool-subagent',
        config: {
          provider: 'spawn',
          toolName: 'subagent',
          agentPreset: 'battle-lead',
          allowedAgentPresets: ['battle-lead'],
          maxDepth: 1,
        },
      },
      todoTool(false),
      askUserTool,
    ],
  },
]
