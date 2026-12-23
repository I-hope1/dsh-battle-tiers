/**
 * dsh-battle-tiers 插件入口。
 *
 * 提供 14 个 battle_* 工具（战役 → 批次 → worktree → 证据 → 作废 → 合流 → 战报 → 审计 → 结案），
 * 并在宿主上运行时注册三层角色预设（battle-commander / battle-lead / battle-worker）。
 *
 * 设计约束：
 * - 工具只返回压缩事实（退出码、哈希、缺口），不把原始源码/日志倒进模型上下文。
 * - 主指挥官预设不挂文件与命令工具，信息防火墙是物理的，不是提示词自律。
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import * as core from './core.js'
import { resolveJobs, runWithBackground } from './background.js'
import { PRESETS } from './prompts.js'

export const name = 'dsh-battle-tiers'
export const inject = ['tools', 'agentPresets', 'workingDirectory', 'subagents']

export const Config = z.object({
  /** 探针默认 shell：留空用系统 shell；可设 bash / sh / pwsh / cmd。 */
  shell: z.string().default(''),
  /** 探针/变异检查默认超时（毫秒）。 */
  probeTimeoutMs: z.number().default(core.DEFAULT_PROBE_TIMEOUT_MS),
  /** 是否在宿主上注册三层角色预设。 */
  registerPresets: z.boolean().default(true),
  /** 批次执行者派发方式：auto（优先团队成员）/ team / subagent。 */
  dispatchMode: z.string().default('auto'),
  /** 探针/变异/合流的前台等待上限（毫秒）；超时自动转后台 job。0 = 不自动转后台（仍可用 background:true 立即后台）。 */
  backgroundAfterMs: z.number().default(120_000),
})

function makeLogger() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const file = join(home, 'dsh-battle-tiers.log')
  return (level, message) => {
    try {
      mkdirSync(home, { recursive: true })
      appendFileSync(file, `[${new Date().toISOString()}] [${level}] ${message}\n`, 'utf8')
    } catch { /* 日志失败不影响功能 */ }
  }
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 模型偶尔把数组/对象参数序列化成 JSON 字符串（如 mutations: "[{...}]"）。
 * 宽容解析，避免 “invalid arguments: must be an array” 这种不可执行的死循环；
 * 解析失败时 fail-closed 并给出可操作报错。
 */
const asJsonShape = (value, field, kind = 'array') => {
  const matches = (candidate) => kind === 'array'
    ? Array.isArray(candidate)
    : Boolean(candidate) && typeof candidate === 'object' && !Array.isArray(candidate)
  if (value === undefined || value === null) return undefined
  if (matches(value)) return value
  if (typeof value === 'string' && value.trim()) {
    let parsed
    try {
      parsed = JSON.parse(value)
    } catch {
      throw new Error(`${field} 必须是${kind === 'array' ? '数组' : '对象'}；收到字符串但无法解析为 JSON: ${value.slice(0, 120)}`)
    }
    if (matches(parsed)) return parsed
  }
  throw new Error(`${field} 必须是${kind === 'array' ? '数组' : '对象'}（也接受 JSON 字符串）；收到 ${typeof value}`)
}

/** 展平预设行（含 group 子行），用于诊断输出。 */
function flattenPresetRows(rows) {
  const out = []
  const walk = (list) => {
    for (const row of list ?? []) {
      if (row?.group === true) walk(row.config)
      else if (row?.id) out.push(row.id)
    }
  }
  walk(rows)
  return out
}

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}


/** DSH 0.2.2 的模型可见节点名：小写字母/数字/连字符，1–32 字符，不能叫 lead。 */
const AGENT_NAME_MAX = 32
const batchAgentBaseName = (batchId) => {
  const segment = String(batchId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x'
  return `batch-${segment}`.slice(0, AGENT_NAME_MAX)
}
const batchAgentCandidate = (base, attempt) => {
  if (attempt === 0) return base
  const suffix = `-${attempt + 1}`
  return `${base.slice(0, AGENT_NAME_MAX - suffix.length)}${suffix}`
}

export function apply(ctx, config) {
  const logger = makeLogger()
  const shell = config.shell || ''
  const probeTimeoutMs = config.probeTimeoutMs

  const getCwd = (exec) => {
    try {
      const session = exec?.agent?.session
      if (session) return ctx.workingDirectory.get(session)
    } catch { /* 回退到宿主 cwd */ }
    return process.cwd()
  }

  /** 物理门禁：cwd 在 .battle/worktrees/ 内 = worker 会话，禁止调用 lead 工具。 */
  const assertMainRepoCaller = (exec, toolName) => {
    const cwd = getCwd(exec)
    if (core.isInsideWorktree(cwd)) {
      throw new Error(toolName + ' 只能在主仓库（lead）调用：当前 cwd 位于 .battle/worktrees 内。worker 允许：battle_status / battle_brief / battle_probe / battle_mutation / battle_tiers_info')
    }
  }

  const repoTarget = (args, exec) => {
    const cwd = getCwd(exec)
    return args.repo ? (isAbsolute(args.repo) ? args.repo : resolve(cwd, args.repo)) : cwd
  }
  /** 战役工具：允许从 worktree 内调用，自动回溯到持有 .battle/ 的主仓库。 */
  const resolveRepo = async (args, exec) => core.findCampaignRepo(repoTarget(args, exec))
  /** 仅 battle_init 使用：必须是真实的 git 仓库根。 */
  const resolveRepoRoot = async (args, exec) => core.findRepoRoot(repoTarget(args, exec))

  const load = (repo, campaign) => core.loadCampaign(repo, campaign)

  const findBatch = (campaign, id) => {
    const wanted = String(id ?? '').trim().toLowerCase()
    const batch = campaign.batches.find((item) => item.id === id)
      ?? campaign.batches.find((item) => item.id.toLowerCase() === wanted)
    if (!batch) throw new Error(`批次不存在: ${id}（可用: ${campaign.batches.map((b) => b.id).join(', ')}）`)
    return batch
  }

  /** Agent Teams 服务（可选）：共享任务板。DSH 0.2.2-rc.5 起成员就是具名子代理，不再有创建/名单 API。 */
  const teamService = () => {
    try { return ctx.get('agentTeams') } catch { return undefined }
  }

  /**
   * DSH 0.2.2-rc.5 的 subagents 服务：`startActivation` 的入参从嵌套 `request` 改为扁平字段，
   * 并用 `listDescendants` 取代 Team 的 `listMembers`，用 Activation.dispose() 取代
   * `drainChildren`。按服务形态做特性探测，同一份插件兼容旧版（0.2.2-rc.1 一类）与新版。
   */
  const isModernSubagents = () => {
    try {
      // 0.2.2-rc.1 也有 listDescendants，但 startActivation 仍是嵌套 request、且仍有 drainChildren；
      // 0.2.2-rc.2+ 移除 drainChildren 并改为扁平 spec。以 drainChildren 是否存在区分两代 API。
      return !!ctx.subagents
        && typeof ctx.subagents.listDescendants === 'function'
        && typeof ctx.subagents.drainChildren !== 'function'
    } catch { return false }
  }
  /** 本进程创建的子代理 Activation 句柄：新版 DSH 只能通过它精确释放运行时。 */
  const childActivations = new Map()
  const rememberActivation = (activation) => {
    if (!activation || typeof activation !== 'object') return
    try { activation.result?.catch(() => {}) } catch { /* 忽略不可观察的结果 */ }
    if (activation.childId) childActivations.set(activation.childId, activation)
  }
  /** 启动子代理：新版扁平 spec，旧版保持 `request` 包装。 */
  const startChild = async ({ label, name, request, signal }) => {
    const spec = isModernSubagents()
      ? { provider: 'spawn', label, ...(name ? { name } : {}), ...request, delivery: 'parent', signal }
      : { provider: 'spawn', label, request, delivery: 'parent', signal }
    const activation = await ctx.subagents.startActivation(spec)
    rememberActivation(activation)
    return activation
  }
  /** 释放子代理运行时：新版仅能 dispose 本进程持有的 Activation；旧版走 drainChildren。 */
  const releaseChildIds = async (caller, ids) => {
    const unique = [...new Set((ids ?? []).filter(Boolean))]
    const released = []
    const failures = []
    const unavailable = []
    if (isModernSubagents()) {
      for (const id of unique) {
        const activation = childActivations.get(id)
        if (!activation || typeof activation.dispose !== 'function') {
          unavailable.push(id)
          continue
        }
        try {
          await activation.dispose()
          childActivations.delete(id)
          released.push(id)
        } catch (error) {
          failures.push(`${id}: ${messageOf(error)}`)
        }
      }
      return { released, failures, unavailable, modern: true }
    }
    if (unique.length > 0) {
      try {
        await ctx.subagents.drainChildren(caller, unique)
        released.push(...unique)
      } catch (error) {
        failures.push(messageOf(error))
      }
    }
    return { released, failures, unavailable, modern: false }
  }
  const rootOf = (agent) => {
    try { return ctx.subagents.rootOf(agent) } catch { return agent }
  }
  /** 团队复用池：按 id 优先、name 兜底，持久化 teamWorkers。 */
  const rememberWorker = (campaign, name, id, batchId) => {
    campaign.teamWorkers = Array.isArray(campaign.teamWorkers) ? campaign.teamWorkers : []
    let worker = id ? campaign.teamWorkers.find((item) => item.id === id) : undefined
    if (!worker) worker = campaign.teamWorkers.find((item) => item.name === name)
    if (!worker) {
      campaign.teamWorkers.push({ name, id: id ?? null, createdAt: new Date().toISOString(), batches: [batchId] })
      return
    }
    worker.name = name
    if (id && !worker.id) worker.id = id
    if (!worker.batches.includes(batchId)) worker.batches.push(batchId)
  }

  /** DSH jobs 服务（可选）：存在时长操作超时转后台 job，可 job_output / job_kill。 */
  // 用可选 inject 持有服务：jobs 晚于本插件加载/重载时也能拿到；不存在则退化为前台。
  let jobsRegistry = null
  try {
    ctx.inject(['jobs'], (jobCtx) => {
      jobsRegistry = jobCtx.jobs ?? (typeof jobCtx.get === 'function' ? jobCtx.get('jobs') : undefined) ?? null
      jobCtx.effect(() => () => { jobsRegistry = null })
    })
  } catch { /* 无 jobs 服务：保持前台 */ }
  const jobsService = () => jobsRegistry ?? resolveJobs(ctx)

  /** 透传 exec.signal + jobs，用于探针/变异/合流统一后台化。 */
  const runBackgrounded = (args, exec, kind, label, operation) => runWithBackground({
    jobs: jobsService(),
    exec,
    kind,
    label,
    backgroundAfterMs: args.background_after_ms ?? config.backgroundAfterMs,
    forceBackground: args.background === true,
    operation,
  })

  const register = (definition) => ctx.effect(
    () => ctx.tools.register(defineTool(definition)),
    `dsh-battle-tiers:${definition.name}`,
  )

  // ── 1. 战役建立 ──────────────────────────────────────────────
  register({
    name: 'battle_init',
    description: '【主指挥官】建立战役：把人类目标固化为不变量、公开入口、批次边界、验收命令与证据要求。要求：每个不变量和公开入口都必须分配给至少一个批次；公开入口必须显式声明（没有则传 []）。派发前调用一次；不读取源码。同仓库多战役并行时用 force=true 另起，之后所有工具用 campaign 参数寻址。',
    parameters: {
      goal: { type: 'string', required: true, description: '战役目标（人类意图，一句话）' },
      invariants: {
        oneOf: [
          { type: 'array', items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: '不变量 id，如 C1' },
              statement: { type: 'string', required: true, description: '不变量声明' },
            },
          } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        required: true,
        description: '架构不变量清单（如 C1~C5 / L0）；也接受 JSON 字符串',
      },
      entrypoints: {
        oneOf: [
          { type: 'array', items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: '公开入口 id，如 EP1（不能与不变量 id 重名）' },
              statement: { type: 'string', required: true, description: '公开入口说明：API/CLI/页面/消息入口及其行为契约' },
            },
          } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        required: true,
        description: '公开入口清单；必须显式声明（没有公开入口传 []）。每个入口都要分配到 batches[].entrypoints，并需通过 battle_probe(..., entrypoints:[id]) 验证',
      },
      batches: {
        oneOf: [
          { type: 'array', items: {
            type: 'object',
            additionalProperties: false,
            properties: {
            id: { type: 'string', required: true, description: '批次 id，如 A' },
            title: { type: 'string', description: '批次标题' },
            coupling: { type: 'string', enum: ['low', 'high'], description: '耦合度：low 可并行派发，high 由副指挥官单刷' },
            scope: {
              oneOf: [
                { type: 'array', items: { type: 'string' } },
                { type: 'string', description: 'JSON 数组字符串' },
              ],
              description: '允许修改的路径前缀（越界会被审计标记）；也接受 JSON 字符串',
            },
            acceptance: {
              oneOf: [
                { type: 'array', items: { type: 'string' } },
                { type: 'string', description: 'JSON 数组字符串' },
              ],
              required: true,
              description: '验收命令，至少一条；也接受 JSON 字符串',
            },
            invariants: {
              oneOf: [
                { type: 'array', items: { type: 'string' } },
                { type: 'string', description: 'JSON 数组字符串' },
              ],
              description: '本批次必须锁定的不变量 id；接受数组、JSON 字符串或逗号分隔字符串（如 "C5,C6"）；每个不变量必须至少分配给一个批次',
            },
            entrypoints: {
              oneOf: [
                { type: 'array', items: { type: 'string' } },
                { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
              ],
              description: '本批次负责验证的公开入口 id；接受数组、JSON 字符串或逗号分隔字符串（如 "EP1,EP2"）；每个已声明入口必须至少分配给一个批次',
            },
            require_mutation: { type: 'boolean', description: '是否要求变异检查，默认 true' },
            shell: { type: 'string', description: '本批次探针/验收/变异的 shell：bash | sh | pwsh | cmd；缺省用系统 shell' },
            env: {
              oneOf: [
                { type: 'object', additionalProperties: true },
                { type: 'string', description: 'JSON 对象字符串' },
              ],
              description: '本批次额外环境变量（如 MSYS2_ARG_CONV_EXCL、PATH）；会合并进探针/验收/变异进程；也接受 JSON 字符串',
            },
            command_prefix: { type: 'string', description: '命令前缀（如 chcp 65001>nul && 或 gradlew.bat 需要的环境设置），探针自动套用' },
            },
          } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        required: true,
        description: '批次边界（Batch A/B/C）；也接受 JSON 字符串',
      },
      base_branch: { type: 'string', description: '基线分支；缺省用当前分支' },
      force: { type: 'boolean', description: '旧战役未结案时是否强制另起新战役（旧状态保留，默认 false）' },
      repo: { type: 'string', description: '仓库路径；缺省用会话工作目录' },
    },
    output: textOutput,
    async execute(args, exec) {
      assertMainRepoCaller(exec, 'battle_init')
      const repo = await resolveRepoRoot(args, exec)
      const invariants = asJsonShape(args.invariants, 'invariants') ?? []
      const entrypoints = asJsonShape(args.entrypoints, 'entrypoints') ?? []
      const batches = (asJsonShape(args.batches, 'batches') ?? []).map((batch) => ({
        ...batch,
        scope: asJsonShape(batch.scope, 'batches[].scope') ?? [],
        acceptance: asJsonShape(batch.acceptance, 'batches[].acceptance') ?? [],
        invariants: core.parseIdList(batch.invariants, 'batches[].invariants'),
        entrypoints: core.parseIdList(batch.entrypoints, 'batches[].entrypoints'),
        env: asJsonShape(batch.env, 'batches[].env', 'object') ?? {},
        requireMutation: batch.require_mutation,
        commandPrefix: batch.command_prefix,
      }))
      const campaign = await core.initCampaign(repo, {
        goal: args.goal,
        invariants,
        entrypoints,
        batches,
        baseBranch: args.base_branch,
        force: args.force === true,
      })
      logger('info', `campaign ${campaign.id} created at ${repo}`)
      return [
        `战役已建立: ${campaign.id}`,
        core.campaignSummary(repo, campaign),
        '',
        '下一步: 用 battle_delegate 把「战役 id + 批次战术要求」交给副指挥官（battle-lead 预设），不要亲自改代码。',
      ].join('\n')
    },
  })

  // ── 2. 全局状态 ──────────────────────────────────────────────
  register({
    name: 'battle_status',
    description: '读取当前战役的压缩状态（阶段/批次/证据计数/缺口），不返回源码。任何角色可用。',
    parameters: {
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string', description: '仓库路径；缺省用会话工作目录' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      return core.campaignSummary(repo, load(repo, args.campaign))
    },
  })

  // ── 3. 战术指令包 ────────────────────────────────────────────
  register({
    name: 'battle_brief',
    description: '【副指挥官】为批次生成战术指令包（边界/不变量/验收/证据要求/提交规范），写入 .battle/campaigns/<campaign-id>/briefs/<batch-id>.md（路径随战役隔离，返回值里有绝对/相对路径）并返回全文，供派发时附给子代理。',
    parameters: {
      batch: { type: 'string', required: true, description: '批次 id' },
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      const campaign = load(repo, args.campaign)
      const batch = findBatch(campaign, args.batch)
      const file = core.writeBrief(repo, campaign, batch)
      await core.saveCampaign(repo, campaign)
      return `BRIEF 已写入: ${file}\n\n${core.buildBrief(repo, campaign, batch)}`
    },
  })

  // ── 4. 派发（worktree 隔离 + 团队成员 / 子代理）──────────────
  register({
    name: 'battle_dispatch',
    description: '【副指挥官】为低耦合批次创建隔离 Git worktree 与 agent/batch-* 分支、写入 BRIEF；spawn=true（默认）时拉起具名子代理（Agent Team 成员；可 list_agents/send_message/wait_agent/interrupt 管理）。DSH 0.2.2-rc.5 起成员即具名子代理：根会话开启 Agent Teams 时同时创建共享任务（成员 claim 领取），未开启则只拉成员不建任务；reuse:true 复用 inactive 成员；显式 mode:subagent 回退普通（匿名）battle-worker 子代理。高耦合任务不要派发，亲自单刷。',
    parameters: {
      batch: { type: 'string', description: '单批次 id' },
      batches: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: '多批次 id（并行派发）；也接受 JSON 字符串',
      },
      spawn: { type: 'boolean', description: '是否立即拉起执行者，默认 true' },
      mode: { type: 'string', enum: ['auto', 'team', 'reuse', 'subagent'], description: 'auto（默认，优先具名团队成员）/ team / reuse（唤醒 inactive 成员复用）/ subagent（普通匿名子代理）' },
      reuse: { type: 'boolean', description: '复用当前 subagent 树中 inactive 的子代理成员执行新批次（默认 false）' },
      base: { type: 'string', description: '自定义 worktree 基线（commit/branch）' },
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      assertMainRepoCaller(exec, 'battle_dispatch')
      const callerPreset = (() => {
        try { return ctx.agentPresets.composedPreset(exec.agent.ctx) } catch { return undefined }
      })()
      if (callerPreset === 'battle-commander') {
        throw new Error('主指挥官不能直接 battle_dispatch（会绕过副指挥官与团队优先流程）；请用 battle_delegate 创建副指挥官，由其优先用智能体团队派发批次执行者')
      }
      const campaign = load(repo, args.campaign)
      const requestedBatches = asJsonShape(args.batches, 'batches') ?? []
      const ids = requestedBatches.length ? requestedBatches : args.batch ? [args.batch] : []
      const results = await core.dispatchBatches(repo, campaign, ids, { base: args.base })
      const spawn = args.spawn !== false
      const mode = args.mode ?? config.dispatchMode ?? 'auto'
      const reuse = args.reuse === true || mode === 'reuse'
      const spawned = []
      const team = teamService()
      // lead / 默认派批次执行者。DSH 0.2.2-rc.5 起 Agent Team 成员就是具名子代理：
      // - 根会话开启 Agent Teams 时建共享任务（未指派，由 worker 自己 claim；rc.5 只允许 root 做 reassign）；
      // - 未开启时仍派具名成员，只是不建任务板（旧版 Team 的创建/名单 API 已移除）。
      const modernSubagents = isModernSubagents()
      const canUseOldTeam = mode !== 'subagent' && team && typeof team.spawnTeammate === 'function' && exec.agent
      const teamModeOn = (() => {
        if (!team) return false
        try { return typeof team.isEnabled === 'function' ? team.isEnabled(exec.agent) === true : true } catch { return false }
      })()
      if (spawn) {
        for (const item of results) {
          if (!item.ok) continue
          const batch = findBatch(campaign, item.batchId)
          if (!exec.agent) {
            spawned.push({ batchId: item.batchId, error: '当前调用没有 agent 上下文，无法拉起执行者；请改用 subagent 工具手动派发' })
            continue
          }
          const leadId = exec.agent.id
          const leadRef = modernSubagents
            ? (() => { try { return ctx.subagents.namesOf(exec.agent).self } catch { return leadId } })()
            : leadId
          const reportHint = modernSubagents
            ? `副指挥官（本次战役的 lead）: name="${leadRef}", id=${leadId}；给副指挥官汇报用 send_message({ agent: "${leadRef}", message: "..." })，不要发给根会话 "lead"（那是主指挥官）。`
            : `副指挥官（本次战役的 lead）会话 id: ${leadId}；给副指挥官汇报用 send_message({ agent_id: "${leadId}", message: "..." })。`
          const memberPrompt = (name, taskAssignment = 'assigned') => [
            `你是智能体团队（Agent Team）成员 "${name}"，负责战役 ${campaign.id} 的批次 ${batch.id}（${batch.title}）。`,
            `战役仓库（主仓库，禁止直接改）: ${repo}`,
            `本批次隔离工作目录（绝对路径，所有文件读写/命令都用它）: ${item.worktree}`,
            `战术指令包（第一步先读）: ${item.briefPath}`,
            batch.teamTaskId && (taskAssignment !== 'claim' || teamModeOn)
              ? (taskAssignment === 'claim'
                ? `共享任务 id: ${batch.teamTaskId}（先用 team_task_list 查看状态；若未指派，先 team_task_update action:"claim" 领取，完成后 action:"complete" 结单，并 send_message 给副指挥官摘要）`
                : `共享任务 id: ${batch.teamTaskId}（已指派给你；完成后用 team_task_update action:"complete" 结单，并 send_message 给副指挥官摘要）`)
              : '完成后用 send_message 给副指挥官发送 ≤15 行摘要。',
            reportHint,
            `工作方式：所有文件操作用绝对路径 ${item.worktree}/...；battle_probe / battle_mutation 传 batch:"${batch.id}" + repo:"${repo}"（默认就在该 worktree 运行）；bash 命令用 workdir/cwd 指向 worktree；每条 acceptance 都要真实跑。`,
            '用 battle_probe 记录真实证据；关键修复用 battle_mutation 做变异检查；所有 probe/mutation 写 note。',
            '禁止在主仓库直接改文件、禁止切换/合并分支、禁止触碰其他批次 worktree、禁止粘贴大段源码或原始日志。',
            '完成后按 BRIEF 的汇报格式给副指挥官发 ≤15 行摘要（改动文件 / commit / 验收退出码 / 变异结论 / 风险）。',
          ].join('\n')

          const spawnSubagent = async () => {
            // 主指挥官派副指挥官（battle-lead，独立预设）；其余角色派批次执行者（battle-worker）。
            const childPreset = callerPreset === 'battle-commander' ? 'battle-lead' : 'battle-worker'
            const activation = await startChild({
              label: `battle-${item.batchId}`,
              request: {
                parent: exec.agent,
                prompt: [{
                  type: 'text',
                  text: [
                    `你是子代理，执行战役 ${campaign.id} 的批次 ${batch.id}（${batch.title}）。`,
                    `战役仓库: ${repo}`,
                    `隔离工作目录: ${item.worktree}`,
                    `第一步：先读取战术指令包 ${item.briefPath}，按其中的批次边界、不变量与验收标准执行。`,
                    '用 battle_probe 记录真实证据；关键修复用 battle_mutation 做变异检查；完成后按 BRIEF 的汇报格式回复（≤15 行）。',
                    '禁止切换/合并分支、禁止改动批次边界外文件、禁止粘贴大段源码或原始日志。',
                  ].join('\n'),
                }],
                cwd: item.worktree,
                agentPreset: childPreset,
              },
              signal: exec.signal,
            })
            batch.spawnChildId = activation.childId
            spawned.push({ batchId: item.batchId, childId: activation.childId, via: 'subagent' })
          }

          if (mode === 'subagent') {
            try {
              await spawnSubagent()
            } catch (error) {
              spawned.push({ batchId: item.batchId, error: messageOf(error), via: 'subagent' })
            }
            await core.saveCampaign(repo, campaign)
            continue
          }

          if (canUseOldTeam) {
            // ── 旧版 DSH（0.2.2-rc.1 一类）：Team 服务自带成员创建/名单 API ──
            try {
              if (!batch.teamTaskId) {
                const task = await team.createTask(exec.agent, {
                  subject: `批次 ${batch.id}: ${batch.title}`,
                  description: `战役 ${campaign.id} · 隔离目录 ${item.worktree} · BRIEF ${item.briefPath} · 完成后 claim/complete`,
                  writeScopes: batch.scope,
                })
                batch.teamTaskId = task.id
              }
              // 复用池：Team roster 只增不减，优先唤醒 inactive 成员执行新批次。
              let reused = null
              let reuseError = null
              if (reuse) {
                try {
                  const members = team.listMembers(exec.agent)
                  const busy = new Set(campaign.batches
                    .filter((candidate) => candidate.teamMember && candidate.status === 'dispatched')
                    .map((candidate) => candidate.teamMember))
                  reused = members.find((candidate) => candidate.role === 'teammate'
                    && candidate.status === 'inactive'
                    && !busy.has(candidate.name)) ?? null
                } catch { reused = null }
              }
              if (reused) {
                try {
                  await team.sendMessage(exec.agent, {
                    target: reused.name,
                    content: [{ type: 'text', text: memberPrompt(reused.name) }],
                    signal: exec.signal,
                  })
                  batch.teamMember = reused.name
                  batch.spawnChildId = reused.id ?? null
                  campaign.teamWorkers = Array.isArray(campaign.teamWorkers) ? campaign.teamWorkers : []
                  if (!campaign.teamWorkers.some((worker) => worker.name === reused.name)) {
                    campaign.teamWorkers.push({ name: reused.name, id: reused.id ?? null, createdAt: new Date().toISOString(), batches: [batch.id] })
                  } else {
                    const worker = campaign.teamWorkers.find((candidate) => candidate.name === reused.name)
                    if (!worker.batches.includes(batch.id)) worker.batches.push(batch.id)
                  }
                  if (batch.teamTaskId) {
                    try {
                      await team.updateTask(exec.agent, {
                        taskId: batch.teamTaskId,
                        expectedRevision: 1,
                        action: 'reassign',
                        owner: reused.name,
                      })
                    } catch { /* 指派失败不致命 */ }
                  }
                  spawned.push({ batchId: item.batchId, member: reused.name, taskId: batch.teamTaskId, via: 'reuse' })
                  await core.saveCampaign(repo, campaign)
                  continue
                } catch (error) {
                  // 复用失败（成员刚被唤醒/会话不可用等）→ 回退到新建成员
                  reused = null
                  reuseError = messageOf(error)
                }
              }
              const name = batchAgentBaseName(batch.id)
              let member = null
              for (let attempt = 0; attempt < 5; attempt += 1) {
                const candidate = batchAgentCandidate(name, attempt)
                try {
                  member = await team.spawnTeammate(exec.agent, {
                    name: candidate,
                    description: `执行战役 ${campaign.id} 批次 ${batch.id}: ${batch.title}`.slice(0, 200),
                    prompt: [{ type: 'text', text: memberPrompt(candidate) }],
                    context: 'fresh',
                    provider: 'spawn',
                    signal: exec.signal,
                  })
                  break
                } catch (error) {
                  if (!/already used|NAME_TAKEN/i.test(messageOf(error)) || attempt === 4) throw error
                }
              }
              batch.teamMember = member.member.name
              batch.spawnChildId = member.member.id ?? null
              rememberWorker(campaign, member.member.name, member.member.id ?? null, batch.id)
              if (batch.teamTaskId) {
                try {
                  await team.updateTask(exec.agent, {
                    taskId: batch.teamTaskId,
                    expectedRevision: 1,
                    action: 'reassign',
                    owner: member.member.name,
                  })
                } catch { /* 指派失败不致命：worker 可自行 claim */ }
              }
              spawned.push({
                batchId: item.batchId,
                member: member.member.name,
                taskId: batch.teamTaskId,
                via: 'team',
                ...(reuseError ? { reuseFallback: reuseError } : {}),
              })
            } catch (error) {
              const teamError = messageOf(error)
              if (mode === 'team') {
                spawned.push({ batchId: item.batchId, error: teamError, via: 'team' })
              } else {
                try {
                  await spawnSubagent()
                  const last = spawned[spawned.length - 1]
                  if (last?.batchId === item.batchId) last.teamFallback = teamError
                } catch (fallbackError) {
                  spawned.push({ batchId: item.batchId, error: `team: ${teamError}；subagent: ${messageOf(fallbackError)}`, via: 'team' })
                }
              }
            }
            await core.saveCampaign(repo, campaign)
            continue
          }

          // ── 新版 DSH（0.2.2-rc.5+）：成员=具名子代理；Team 只提供共享任务板 ──
          try {
            if (teamModeOn && team && typeof team.createTask === 'function' && !batch.teamTaskId) {
              const task = await team.createTask(exec.agent, {
                subject: `批次 ${batch.id}: ${batch.title}`,
                description: `战役 ${campaign.id} · 隔离目录 ${item.worktree} · BRIEF ${item.briefPath} · 完成后 claim/complete`,
                writeScopes: batch.scope,
              })
              batch.teamTaskId = task.id
            }
            let reused = null
            let reuseError = null
            if (reuse) {
              try {
                const root = rootOf(exec.agent)
                const entries = await ctx.subagents.listDescendants(root.id, exec.signal)
                const busyIds = new Set(campaign.batches
                  .filter((candidate) => candidate.spawnChildId && candidate.status === 'dispatched')
                  .map((candidate) => candidate.spawnChildId))
                reused = entries.find((entry) => entry.kind === 'child'
                  && entry.mode === 'continuable'
                  && entry.activity === 'inactive'
                  && entry.parentId === exec.agent.id
                  && !busyIds.has(entry.id)) ?? null
              } catch { reused = null }
            }
            if (reused) {
              try {
                const memberName = campaign.teamWorkers?.find((worker) => worker.id === reused.id)?.name
                  ?? reused.path
                  ?? String(reused.id)
                await ctx.subagents.sendMessage(exec.agent, reused.id, [{ type: 'text', text: memberPrompt(memberName, 'claim') }], { signal: exec.signal })
                batch.teamMember = memberName
                batch.spawnChildId = reused.id
                rememberWorker(campaign, memberName, reused.id, batch.id)
                // rc.5 只允许 Team Lead(root) 做 reassign；任务保持未指派，由成员 claim。
                spawned.push({ batchId: item.batchId, member: memberName, taskId: batch.teamTaskId, via: 'reuse' })
                await core.saveCampaign(repo, campaign)
                continue
              } catch (error) {
                reused = null
                reuseError = messageOf(error)
              }
            }
            const baseName = batchAgentBaseName(batch.id)
            let memberName = baseName
            let activation = null
            for (let attempt = 0; attempt < 5; attempt += 1) {
              const candidate = batchAgentCandidate(baseName, attempt)
              try {
                activation = await startChild({
                  label: `battle-${item.batchId}`,
                  name: candidate,
                  request: {
                    parent: exec.agent,
                    prompt: [{ type: 'text', text: memberPrompt(candidate, 'claim') }],
                    cwd: item.worktree,
                    agentPreset: 'battle-worker',
                  },
                  signal: exec.signal,
                })
                memberName = candidate
                break
              } catch (error) {
                if (!/already used|DUPLICATE_AGENT_NAME|NAME_TAKEN|already exists/i.test(messageOf(error)) || attempt === 4) throw error
              }
            }
            batch.teamMember = memberName
            batch.spawnChildId = activation.childId
            rememberWorker(campaign, memberName, activation.childId, batch.id)
            // rc.5 只允许 Team Lead(root) 做 reassign；任务保持未指派，由成员 claim。
            spawned.push({
              batchId: item.batchId,
              member: memberName,
              taskId: batch.teamTaskId,
              via: 'team',
              ...(reuseError ? { reuseFallback: reuseError } : {}),
            })
          } catch (error) {
            const teamError = messageOf(error)
            if (mode === 'team') {
              spawned.push({ batchId: item.batchId, error: teamError, via: 'team' })
            } else {
              try {
                await spawnSubagent()
                const last = spawned[spawned.length - 1]
                if (last?.batchId === item.batchId) last.teamFallback = teamError
              } catch (fallbackError) {
                spawned.push({ batchId: item.batchId, error: `team: ${teamError}；subagent: ${messageOf(fallbackError)}`, via: 'team' })
              }
            }
          }
          await core.saveCampaign(repo, campaign)
        }
        await core.saveCampaign(repo, campaign)
      }

      const lines = ['## 派发结果']
      for (const item of results) {
        if (!item.ok) {
          lines.push(`- ${item.batchId}: ✗ ${item.error}`)
          continue
        }
        const child = spawned.find((entry) => entry.batchId === item.batchId)
        const who = child?.member
          ? ` · ${child.via === 'reuse' ? '复用 team 成员' : 'team 成员'} ${child.member}${child.taskId ? `（共享任务 ${child.taskId}）` : ''}`
          : child?.childId ? ` · 子代理 ${child.childId}` : child?.error ? ` · 拉取失败: ${child.error}` : ''
        lines.push(`- ${item.batchId}: ✓ ${item.branch} @ ${item.worktree}${who}`)
        if (child?.reuseFallback) lines.push(`  · ⚠ 复用成员失败，已改为新建成员: ${child.reuseFallback}`)
        if (child?.teamFallback) lines.push(`  · ⚠ Team 派发失败，已回退子代理: ${child.teamFallback}`)
      }
      const rosterNote = modernSubagents
        ? (teamModeOn
          ? '成员管理：list_agents 查看、send_message 指挥、wait_agent 等待、interrupt_agent 打断；共享任务已在任务板创建（未指派，由成员 claim；team_task_*）。battle_release 只能释放本次宿主进程内仍持有 Activation 的成员；后续派发用 reuse:true 复用 inactive 成员。'
          : '成员管理：list_agents 查看、send_message 指挥、wait_agent 等待、interrupt_agent 打断；共享任务未启用（根会话未开启 Agent Teams，可在根会话模型菜单开启 Use Agent Teams 后重新派发）。battle_release 只能释放本次宿主进程内仍持有 Activation 的成员；后续派发用 reuse:true 复用 inactive 成员。')
        : (canUseOldTeam
          ? '团队成员可管理：list_agents 查看、send_message 指挥、wait_agent 等待、interrupt_agent 打断；共享任务在智能体团队面板可见。完成后会通知 lead。注意：Agent Team roster 只增不减（平台无删除 API），成员名额会累积；后续派发用 reuse:true 复用 inactive 成员，或用 battle_release 释放运行时。'
          : '子代理完成后会收到完成通知；用 battle_status 跟踪，用 battle_probe 复核关键实证。')
      lines.push('', spawn ? rosterNote : '未拉起执行者：请用 subagent 工具按 BRIEF 手动派发。')
      return lines.join('\n')
    },
  })

  // ── 3.5 主指挥官委派副指挥官（唯一委派入口，替代通用 subagent）──
  register({
    name: 'battle_delegate',
    description: '【主指挥官】创建副指挥官（固定 battle-lead 预设，独立预设置子代理）处理战役：主指挥官唯一允许的委派入口。副指挥官会优先用 battle_dispatch 派发具名子代理（Agent Team 成员；根会话开启 Agent Teams 时联动共享任务板）；通用“创建子智能体”已从主指挥官预设移除，不要绕过。',
    parameters: {
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      instruction: { type: 'string', description: '给副指挥官的追加要求（可选，如优先合流窗口/某批次）；不要粘贴源码' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      assertMainRepoCaller(exec, 'battle_delegate')
      let callerPreset
      try { callerPreset = ctx.agentPresets.composedPreset(exec.agent.ctx) } catch { callerPreset = undefined }
      if (callerPreset !== 'battle-commander') {
        throw new Error('battle_delegate 只允许主指挥官（battle-commander）调用；副指挥官请用 battle_dispatch / 你的 subagent/团队工具派发批次执行者')
      }
      if (!exec.agent) throw new Error('battle_delegate 需要调用者 Agent（exec.agent 缺失）')
      const repo = await resolveRepo(args, exec)
      const campaign = load(repo, args.campaign)
      const instruction = typeof args.instruction === 'string' && args.instruction.trim()
        ? args.instruction.trim()
        : ''
      const promptText = [
        '你是战役 ' + campaign.id + ' 的副指挥官（battle-lead 预设），由主指挥官通过 battle_delegate 创建。',
        '战役仓库: ' + repo,
        '战役目标: ' + campaign.goal,
        '不变量: ' + (campaign.invariants.length ? campaign.invariants.map((item) => item.id + '(' + item.statement + ')').join('；') : '(无)'),
        '公开入口: ' + ((campaign.entrypoints ?? []).length ? campaign.entrypoints.map((item) => item.id + '(' + item.statement + ')').join('；') : '(无)'),
        '第一步：battle_status(campaign="' + campaign.id + '") 读取批次、契约与缺口。',
        '团队优先：低耦合批次用 battle_dispatch 派成具名子代理（智能体团队 Agent Team 成员；根会话开启 Agent Teams 时自动建共享任务）；可用 reuse:true 复用 inactive 成员，battle_release 释放本进程内持有的运行时；高耦合批次亲自单刷。',
        '证据门禁：每个公开入口必须有带 entrypoints:["EP1"] 的通过探针；关键修复做 battle_mutation；合流用 battle_merge(integration:true, union_cmd:"...")；最后 battle_report + battle_audit，REJECT 就按阻断项补齐。',
        '纪律：永不向主指挥官输出源码、diff 或原始日志；只给机制、证据、缺口、风险。先不要重新 battle_init（战役契约已由主指挥官建立）。',
        ...(instruction ? ['主指挥官追加要求: ' + instruction] : []),
      ].join('\n')
      const activation = await startChild({
        label: 'battle-lead ' + campaign.id,
        request: {
          parent: exec.agent,
          prompt: [{ type: 'text', text: promptText }],
          cwd: repo,
          agentPreset: 'battle-lead',
        },
        signal: exec.signal,
      })
      return [
        '已创建副指挥官（battle-lead，独立预设置子代理）: ' + activation.childId,
        '- 战役: ' + campaign.id + ' · 仓库: ' + repo,
        '- 委派模式: battle_delegate（主指挥官唯一的委派入口；通用 subagent 不可用）',
        '- 已要求其优先派发具名团队成员（battle_dispatch；可用 reuse 复用 inactive 成员；根会话开启 Agent Teams 时联动共享任务板）',
        '- 等待其回报；收到后用 battle_status / battle_report / battle_audit 验收，不要下场改代码或跑测试',
      ].join('\n')
    },
  })

  // ── 5. 实证探针 ──────────────────────────────────────────────
  register({
    name: 'battle_probe',
    description: '运行实证探针：执行命令并记录退出码、stdout/stderr 哈希、git HEAD 与日志到证据台账。返回压缩证据（不含原始日志）。batch 给出时默认在该批次 worktree 运行。',
    parameters: {
      cmd: { type: 'string', required: true, description: '要真实执行的命令' },
      batch: { type: 'string', description: '证据归属批次' },
      cwd: { type: 'string', description: '工作目录；缺省为批次 worktree 或仓库根' },
      label: { type: 'string', description: '证据标签，如 unit-tests / e2e-probe' },
      invariants: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: '本证据覆盖的不变量 id；接受数组、JSON 字符串或逗号分隔字符串（如 "C5,C6"）',
      },
      entrypoints: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: '本证据验证的公开入口 id（须在 battle_init.entrypoints 声明并分配给批次）；接受数组、JSON 字符串或逗号分隔字符串（如 "EP1,EP2"）；不满足时审计 ENTRYPOINT_UNVERIFIED',
      },
      expect_exit: { type: 'number', description: '期望退出码，默认 0' },
      timeout_ms: { type: 'number', description: '命令总超时毫秒（超时杀整棵进程树并记 TIMEOUT_EVIDENCE），默认 600000' },
      background: { type: 'boolean', description: '立即转后台 job（需宿主有 jobs 服务）；用 job_output 查看、job_kill 中断' },
      background_after_ms: { type: 'number', description: '前台等待上限毫秒，超过自动转后台；0=不自动转；缺省用配置 backgroundAfterMs（默认 120000）' },
      shell: { type: 'string', description: 'bash | sh | pwsh | cmd；缺省用批次 shell，再缺省用系统 shell' },
      env: {
        oneOf: [
          { type: 'object', additionalProperties: true },
          { type: 'string', description: 'JSON 对象字符串（兼容模型把对象字符串化）' },
        ],
        description: '额外环境变量（覆盖批次 env）；也接受 JSON 字符串',
      },
      fresh: { type: 'boolean', description: '声明本次是新执行（禁用缓存命中启发式）；用于明确知道结果确实来自本次运行' },
      baseline: { type: 'boolean', description: '红基线：只证明“期望失败确实发生”，不计入终态通过率（expect_exit≠0 自动视为 baseline）' },
      note: { type: 'string', description: '证据备注（写进台账与日志，便于审计复现）' },
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      const campaign = load(repo, args.campaign)
      const outcome = await runBackgrounded(
        args,
        exec,
        'battle-probe',
        `probe ${args.batch ?? '-'} ${args.label ?? ''} ${args.cmd ?? ''}`.trim(),
        async (signal) => {
          const { record } = await core.runProbe(repo, campaign, {
            cmd: args.cmd,
            batch: args.batch,
            cwd: args.cwd,
            label: args.label,
            invariants: core.parseIdList(args.invariants, 'invariants'),
            entrypoints: core.parseIdList(args.entrypoints, 'entrypoints'),
            expectExit: args.expect_exit,
            timeoutMs: args.timeout_ms ?? probeTimeoutMs,
            shell: args.shell ?? (shell || undefined),
            env: asJsonShape(args.env, 'env', 'object'),
            fresh: args.fresh === true,
            baseline: args.baseline === true,
            note: args.note,
            signal,
          })
          return { text: core.probeText(record), detail: `${record.id} exit=${record.exitCode ?? '-'} ${record.pass ? 'PASS' : (record.timedOut ? 'TIMEOUT' : 'FAIL')}` }
        },
      )
      return outcome.text
    },
  })

  // ── 6. 变异检查 ──────────────────────────────────────────────
  register({
    name: 'battle_mutation',
    description: '变异检查（反假阳性）。默认 auto：修改既有实现走 revert（反向移除修复），纯新增多文件批次会判 unsuitable 并提示改用 logic。logic 用 mutations 做确定性改写（如 a+b→a-b）或直接应用 unified diff 补丁（patch 文本 / worktree 内 .patch 文件 / patchFile），测试必须失败；跑完按原字节恢复。killed=false 表示弱测试/no-op。',
    parameters: {
      batch: { type: 'string', required: true, description: '批次 id' },
      test_cmd: { type: 'string', required: true, description: '用于击穿的测试命令' },
      strategy: { type: 'string', enum: ['auto', 'revert', 'logic'], description: 'auto（默认）/ revert（既有实现）/ logic（纯新增文件）' },
      mutations: {
        oneOf: [
          { type: 'array', items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', description: 'worktree 内相对路径（实现文件；与 find/replace 搭配）' },
              find: { type: 'string', description: '要替换的原文片段（唯一；与 path/replace 搭配）' },
              replace: { type: 'string', description: '替换后的变异代码（与 path/find 搭配）' },
              patch: { type: 'string', description: 'unified diff 文本，或 worktree 内 .patch 文件相对路径' },
              patchFile: { type: 'string', description: 'worktree 内 .patch 文件相对路径（等价于 patch 传路径）' },
            },
          } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: 'logic 变异列表（每个元素是一个独立 trial）：确定性改写 {path,find,replace} 或 unified diff 补丁 {patch 文本 / patch 文件路径 / patchFile}；也接受 JSON 字符串',
      },
      patch: { type: 'string', description: '单条补丁变异（unified diff 文本或 worktree 内 .patch 文件路径）；多 trial 请用 mutations[]' },
      invariants: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: '本次变异覆盖的不变量 id（写进战报语义锚点：变异点 → 变红用例 → 不变量）；接受数组、JSON 字符串或逗号分隔字符串（如 "C5,C6"）',
      },
      paths: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: 'revert 策略下修复涉及的实现文件（不要包含测试文件）；也接受 JSON 字符串',
      },
      base_commit: { type: 'string', description: '对比基线；缺省用批次 baseCommit' },
      combine: { type: 'boolean', description: 'logic 变异的多个改写是否合并成一次 trial（默认 false：每个改写独立 trial，全部击杀才算击杀）' },
      timeout_ms: { type: 'number', description: '每条命令的总超时毫秒（超时杀整棵进程树），默认 600000' },
      background: { type: 'boolean', description: '立即转后台 job（需宿主有 jobs 服务）；用 job_output 查看、job_kill 中断' },
      background_after_ms: { type: 'number', description: '前台等待上限毫秒，超过自动转后台；0=不自动转；缺省用配置 backgroundAfterMs（默认 120000）' },
      shell: { type: 'string', description: '缺省用批次 shell，再缺省用系统 shell' },
      env: {
        oneOf: [
          { type: 'object', additionalProperties: true },
          { type: 'string', description: 'JSON 对象字符串（兼容模型把对象字符串化）' },
        ],
        description: '额外环境变量（覆盖批次 env）；也接受 JSON 字符串',
      },
      note: { type: 'string', description: '变异检查备注（写进台账与日志）' },
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      const campaign = load(repo, args.campaign)
      const outcome = await runBackgrounded(
        args,
        exec,
        'battle-mutation',
        `mutation ${args.batch ?? '-'} ${args.test_cmd ?? ''}`.trim(),
        async (signal) => {
          const { record } = await core.runMutation(repo, campaign, {
            batch: args.batch,
            testCmd: args.test_cmd,
            strategy: args.strategy,
            mutations: asJsonShape(args.mutations, 'mutations'),
            patch: args.patch,
            invariants: core.parseIdList(args.invariants, 'invariants'),
            paths: asJsonShape(args.paths, 'paths'),
            baseCommit: args.base_commit,
            combine: args.combine === true,
            timeoutMs: args.timeout_ms ?? probeTimeoutMs,
            shell: args.shell ?? (shell || undefined),
            env: asJsonShape(args.env, 'env', 'object'),
            note: args.note,
            signal,
          })
          return { text: core.mutationText(record), detail: `${record.id} ${record.verdict} (${record.killedCount ?? 0}/${record.trialCount ?? 0})` }
        },
      )
      return outcome.text
    },
  })

  // ── 7. 梯队合流 ──────────────────────────────────────────────
  register({
    name: 'battle_merge',
    description: '【副指挥官】梯队合流：直接模式要求主工作树在基线分支且干净，按顺序 merge --no-ff 并逐批验收；integration=true 时在独立集成 worktree 里合流 + 逐批验收 + union 全量，通过后更新基线分支（主工作树不在基线分支也可以：在主工作树则 FF、在别的 worktree 则那边 FF、未 checkout 则 CAS update-ref），主工作树本身不切换；失败即停止。',
    parameters: {
      batches: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: '合流顺序；也接受 JSON 字符串',
      },
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      integration: { type: 'boolean', description: '集成工作树模式：先在独立 worktree 合流 + 验收 + union 全量，全部通过后主分支 --ff-only（推荐多批次合流）' },
      union_cmd: { type: 'string', description: 'integration 模式下的 union 全量门禁命令（在集成树里跑一次，覆盖所有批次）' },
      union_invariants: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'JSON 数组字符串' },
        ],
        description: 'union 全量证据覆盖的不变量 id；接受数组、JSON 字符串或逗号分隔字符串（如 "C5,C6"）',
      },
      union_label: { type: 'string', description: 'union 证据标签，默认 integration-union-full' },
      background: { type: 'boolean', description: '立即转后台 job（需宿主有 jobs 服务）；用 job_output 查看、job_kill 中断' },
      background_after_ms: { type: 'number', description: '前台等待上限毫秒，超过自动转后台；0=不自动转；缺省用配置 backgroundAfterMs（默认 120000）' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      assertMainRepoCaller(exec, 'battle_merge')
      const campaign = load(repo, args.campaign)
      const requested = asJsonShape(args.batches, 'batches')
      const outcome = await runBackgrounded(
        args,
        exec,
        'battle-merge',
        `merge ${campaign.id} ${(requested ?? []).join(',') || '(pending)'}`,
        async (signal) => {
          const results = await core.mergeTrain(repo, campaign, requested, {
            integration: args.integration === true,
            unionCmd: args.union_cmd,
            unionInvariants: core.parseIdList(args.union_invariants, 'union_invariants'),
            unionLabel: args.union_label,
            signal,
          })
          const lines = ['## 合流结果']
          for (const item of results) {
            const label = item.batchId === 'target'
              ? `合并目标 ${item.target ?? campaign.baseBranch}`
              : item.batchId === 'union' ? 'union 集成门禁' : item.batchId
            lines.push(item.ok
              ? `- ${label}: ✓ ${item.stage ?? 'merge'} (${item.commit})${item.method ? ` · ${item.method}` : ''}${item.unionEvidence ? ` · union 证据 ${item.unionEvidence}` : ''}`
              : `- ${label}: ✗ ${item.stage}${item.commit ? ` @ ${item.commit}` : ''}${item.error ? ` — ${item.error}` : ''}${item.failedEvidence ? ` · 失败证据 ${item.failedEvidence}` : ''}`)
          }
          const failed = results.find((item) => !item.ok)
          lines.push('', failed ? '合流已停止：主分支/基线分支保持原状；先处理失败批次/验收/union，再重试。' : '全部批次已合流；integration 模式只更新基线分支，主工作树未被切换。请 battle_report 生成战报。')
          return { text: lines.join('\n'), detail: failed ? `failed at ${failed.stage}` : 'merged' }
        },
      )
      return outcome.text
    },
  })

  // ── 8. 战报 ──────────────────────────────────────────────────
  register({
    name: 'battle_report',
    description: '【副指挥官】汇总战役与证据台账，生成 docs(status)/BATTLE-*-ANALYSIS.md 高信噪比战报（摘要/退出码/哈希/缺口/需求覆盖矩阵）并返回压缩文本。主指挥官读它，不读源码。accepted_debt 新战役必须声明 contract_impact。',
    parameters: {
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      accepted_debt: {
        oneOf: [
          { type: 'array', items: { oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                text: { type: 'string', required: true, description: '局限描述' },
                contract_impact: { type: 'string', enum: ['none', 'violates'], required: true, description: '是否影响原始契约：none=契约之外的局限；violates=违反契约（会被 DEBT_VIOLATES_CONTRACT 阻断）' },
                invariants: {
                  oneOf: [
                    { type: 'array', items: { type: 'string' } },
                    { type: 'string', description: 'JSON 数组字符串' },
                  ],
                  description: '该局限触及的不变量 id（非空即判定触及契约）',
                },
                entrypoints: {
                  oneOf: [
                    { type: 'array', items: { type: 'string' } },
                    { type: 'string', description: 'JSON 数组字符串' },
                  ],
                  description: '该局限触及的公开入口 id（非空即判定触及契约）',
                },
              },
            },
            { type: 'string', description: '旧格式（仅兼容旧版战役）；新战役必须用对象并声明 contract_impact' },
          ] } },
          { type: 'string', description: 'JSON 数组字符串（兼容模型把数组字符串化）' },
        ],
        description: '已接受局限 / 挂账债务（追加到战报 §5.1）。新战役必须用对象：{text, contract_impact:"none"|"violates", invariants?, entrypoints?}；引用不变量/公开入口或措辞表明缺口会被审计阻断；旧版战役仍兼容字符串',
      },
      replace_accepted_debt: { type: 'boolean', description: '用本次 accepted_debt 替换旧挂账债务（默认追加）；用于把旧版字符串债务迁移为已分类对象' },
      repo: { type: 'string' },
      write: { type: 'boolean', description: '是否落盘，默认 true' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      assertMainRepoCaller(exec, 'battle_report')
      const campaign = load(repo, args.campaign)
      const debts = asJsonShape(args.accepted_debt, 'accepted_debt') ?? []
      if (!Array.isArray(debts)) throw new Error('accepted_debt 必须是数组（字符串或对象）')
      if (args.replace_accepted_debt === true) campaign.acceptedDebts = []
      if (debts.length > 0 || args.replace_accepted_debt === true) {
        campaign.acceptedDebts = Array.isArray(campaign.acceptedDebts) ? campaign.acceptedDebts : []
        for (const item of debts) {
          const debt = core.prepareAcceptedDebt(campaign, item, { strict: core.requiresCoverageGate(campaign) })
          const key = JSON.stringify([debt.text, debt.contractImpact, debt.invariants, debt.entrypoints])
          const exists = campaign.acceptedDebts.some((existing) => JSON.stringify([existing.text, existing.contractImpact, existing.invariants ?? [], existing.entrypoints ?? []]) === key)
          if (!exists) campaign.acceptedDebts.push(debt)
        }
        await core.saveCampaign(repo, campaign)
      }
      const report = await core.reportCampaign(repo, campaign, { write: args.write !== false })
      logger('info', `report ${campaign.id}: ${report.gaps.length} gaps`)
      return `战报路径: ${report.reportPath ?? '(未落盘)'}\n\n${report.markdown}`
    },
  })

  // ── 9. 零信任审计 ────────────────────────────────────────────
  register({
    name: 'battle_audit',
    description: '【主指挥官】零信任机械审计（不读源码）：除批次证据、变异击杀、合流、no-op、越界与哈希完整性外，还做需求覆盖门禁：未分配批次的业务不变量、未分配/未验证的公开入口、未分类或违反原始契约的已接受局限一律阻断（旧版战役给 legacy 警告）。输出 PASS/REJECT 与阻断项。',
    parameters: {
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      assertMainRepoCaller(exec, 'battle_audit')
      const campaign = load(repo, args.campaign)
      const audit = await core.auditCampaign(repo, campaign)
      logger('info', `audit ${campaign.id}: ${audit.verdict}`)
      return audit.markdown
    },
  })

  // ── 9.5 证据作废 ─────────────────────────────────────────────
  register({
    name: 'battle_invalidate',
    description: '【主指挥官】作废一条不可信证据：保留原始记录与日志（可追溯），但从 PASS/击杀/缺口计数中排除。用于 127 假击杀、banner-only 假 PASS、缓存命中空转等场景；必须给 reason。',
    parameters: {
      evidence_id: { type: 'string', required: true, description: '证据 id（如 ev-xxxx / mut-xxxx）' },
      reason: { type: 'string', required: true, description: '作废理由（写进台账，审计会显示）' },
      superseded_by: { type: 'string', description: '替代该证据的新证据 id（可选）' },
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      assertMainRepoCaller(exec, 'battle_invalidate')
      const campaign = load(repo, args.campaign)
      const record = await core.invalidateEvidence(repo, campaign, args.evidence_id, args.reason, args.superseded_by)
      logger('info', `invalidate ${campaign.id} ${record.id}`)
      return [
        `证据已作废: ${record.id}（${record.kind} · 批次 ${record.batch ?? '-'}）`,
        `- 理由: ${record.invalidatedReason}`,
        record.supersededBy ? `- 替代证据: ${record.supersededBy}` : null,
        '- 原始记录与日志保留；该证据不再计入 PASS/击杀/缺口。',
      ].filter(Boolean).join('\n')
    },
  })

  // ── 9.6 团队运行时释放 ───────────────────────────────────────
  register({
    name: 'battle_release',
    description: '【副指挥官】释放 inactive 子代理成员的运行时：DSH 0.2.2-rc.5 起只能 dispose 本宿主进程内经 startActivation 返回的 Activation（Team roster/按 id 释放 API 已移除）；旧版 DSH 走 subagents.drainChildren。释放后成员仍在 subagent catalog 中，下次 send_message 会冷恢复。',
    parameters: {
      member: { type: 'string', description: '成员名（可子串匹配；缺省=所有 inactive teammate）' },
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；仅用于输出上下文' },
      repo: { type: 'string' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      assertMainRepoCaller(exec, 'battle_release')
      let campaign = null
      try { campaign = load(repo, args.campaign) } catch { /* 无战役也可释放团队运行时 */ }
      if (!exec.agent) return '当前调用没有 agent 上下文，无法释放子代理运行时。'
      const team = teamService()
      const lines = [`## 团队运行时释放${campaign ? ` · ${campaign.id}` : ''}`]

      if (isModernSubagents()) {
        let entries = []
        try {
          const root = rootOf(exec.agent)
          entries = (await ctx.subagents.listDescendants(root.id, exec.signal))
            .filter((entry) => entry.kind === 'child'
              && entry.mode === 'continuable'
              && entry.parentId === exec.agent.id
              && entry.activity === 'inactive')
        } catch (error) {
          lines.push(`- 读取 subagent 树失败: ${messageOf(error)}`)
          return lines.join('\n')
        }
        const targets = args.member
          ? entries.filter((entry) => entry.id === args.member
            || (entry.path ?? entry.id) === args.member
            || (entry.path ?? entry.id).includes(args.member))
          : entries
        if (targets.length === 0) {
          lines.push('- 没有可释放的 inactive 子代理成员。')
          return lines.join('\n')
        }
        const labels = new Map(targets.map((entry) => [entry.id, entry.path ?? entry.id]))
        const release = await releaseChildIds(exec.agent, targets.map((entry) => entry.id))
        lines.push(`- 已释放运行时: ${release.released.length ? release.released.map((id) => labels.get(id) ?? id).join(', ') : '(无)'}`)
        if (release.unavailable.length) {
          lines.push(`- 无 Activation 句柄（不是在本宿主进程经 battle_dispatch/startActivation 创建，或已重启/冷恢复过）: ${release.unavailable.map((id) => labels.get(id) ?? id).join(', ')}`)
        }
        if (release.failures.length) lines.push(`- 失败: ${release.failures.join(' | ')}`)
        lines.push('- 说明: DSH 0.2.2-rc.5 已移除 Agent Team roster/按 id 释放 API；只有本进程内仍持有 Activation 的成员可释放，其余成员保留在 subagent catalog 中，可随时 send_message 冷恢复。成员名额不再固定受限（容量由 subagents.maxActiveSubagents 控制）。')
        return lines.join('\n')
      }

      if (!team) return '当前会话没有 Agent Teams 服务，无需释放。'
      const members = team.listMembers(exec.agent).filter((member) => member.role === 'teammate' && member.status === 'inactive')
      const targets = args.member
        ? members.filter((member) => member.name === args.member || member.name.includes(args.member))
        : members
      if (targets.length === 0) {
        lines.push('- 没有可释放的 inactive 成员。')
        return lines.join('\n')
      }
      const released = []
      const failures = []
      for (const member of targets) {
        try {
          await ctx.subagents.drainChildren(exec.agent, [member.id])
          released.push(member.name)
        } catch (error) {
          failures.push(`${member.name}: ${messageOf(error)}`)
        }
      }
      lines.push(`- 已释放运行时: ${released.length ? released.join(', ') : '(无)'}`)
      if (failures.length) lines.push(`- 失败: ${failures.join(' | ')}`)
      lines.push('- 注意: roster 仍保留这些成员（DSH Agent Team 无删除 API，maxMembers 名额不会回收）；后续 battle_dispatch 用 reuse:true 复用 inactive 成员，或在 profile 里调大 agent-team 的 maxMembers。')
      return lines.join('\n')
    },
  })

  // ── 10. 结案 ─────────────────────────────────────────────────
  register({
    name: 'battle_seal',
    description: '结案：审计必须 PASS；把战报以 docs(status) 提交到基线分支，并清理 worktree（保留分支与证据）。',
    parameters: {
      campaign: { type: 'string', description: '战役 id（缺省=当前指针）；同仓库多战役并行时显式指定' },
      repo: { type: 'string' },
      cleanup: { type: 'boolean', description: '是否清理 worktree，默认 true' },
    },
    output: textOutput,
    async execute(args, exec) {
      const repo = await resolveRepo(args, exec)
      assertMainRepoCaller(exec, 'battle_seal')
      const campaign = load(repo, args.campaign)
      const result = await core.sealCampaign(repo, campaign, { cleanup: args.cleanup !== false })
      if (!result.sealed) {
        return `结案被拒绝（审计 ${result.audit.verdict}）\n\n${result.audit.markdown}`
      }
      logger('info', `campaign ${campaign.id} sealed commit=${result.commit ?? '(none)'}`)
      const workerIds = (campaign.teamWorkers ?? []).map((worker) => worker.id).filter(Boolean)
      let releaseNote = null
      if (workerIds.length > 0 && exec.agent) {
        try {
          const release = await releaseChildIds(exec.agent, workerIds)
          if (release.modern) {
            const parts = [`已释放团队运行时: ${release.released.length} 个成员`]
            if (release.unavailable.length) parts.push(`${release.unavailable.length} 个成员无本进程 Activation 句柄（随根会话关闭释放，未强制）`)
            if (release.failures.length) parts.push(`释放失败: ${release.failures.join(' | ')}`)
            releaseNote = parts.join('；')
          } else if (release.failures.length) {
            releaseNote = `团队运行时释放失败（不影响结案）: ${release.failures.join(' | ')}`
          } else {
            releaseNote = `已释放团队运行时: ${release.released.length} 个成员（roster 仍占位，名额不回收）`
          }
        } catch (error) {
          releaseNote = `团队运行时释放失败（不影响结案）: ${messageOf(error)}`
        }
      }
      return [
        `战役 ${campaign.id} 已结案。`,
        `- 战报提交分支: ${result.targetBranch ?? campaign.baseBranch}（${result.method ?? 'primary'}）`,
        `- docs(status) 提交: ${result.commit ?? '(无需提交)'}`,
        `- 清理 worktree: ${result.removed.length ? result.removed.join(', ') : '(无)'}`,
        ...(result.cleanupFailures?.length
          ? [`- 清理失败（不影响结案）: ${result.cleanupFailures.join(' | ')}；请手动删除残留目录或运行 git worktree prune`]
          : []),
        `- 审计: PASS（证据 ${result.audit.evidenceCount} 条）`,
        ...(releaseNote ? [`- ${releaseNote}`] : []),
      ].join('\n')
    },
  })

  // ── 11. 安装诊断 ─────────────────────────────────────────────
  register({
    name: 'battle_tiers_info',
    description: '诊断本插件：列出三层角色预设的注册健康状态（含 broken 原因）与工具清单；传入 repo 时附带当前战役概览。',
    parameters: {
      campaign: { type: 'string', description: '可选：查看指定战役概览' },
      repo: { type: 'string', description: '可选：附带该仓库当前战役概览' },
    },
    output: textOutput,
    async execute(args, exec) {
      const presets = await ctx.agentPresets.list()
      const wanted = ['battle-commander', 'battle-lead', 'battle-worker']
      const ours = presets
        .filter((preset) => wanted.includes(preset.id))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      const lines = ['# dsh-battle-tiers 诊断', '']
      for (const preset of ours) {
        const definition = PRESETS.find((item) => item.id === preset.id)
        const rows = definition ? flattenPresetRows(definition.plugins) : []
        const compaction = rows.includes('command-compact') ? ' · compaction: /compact + 自动压缩' : ' · ⚠ 无 compaction（无法手动压缩上下文）'
        lines.push(`- ${preset.id}（${preset.name ?? '-'}）: ${preset.broken ? `BROKEN — ${preset.broken}` : 'healthy'} · ${rows.length} rows${compaction}`)
      }
      const missing = wanted.filter((id) => !ours.some((preset) => preset.id === id))
      if (missing.length) lines.push(`- 缺失: ${missing.join(', ')}`)
      lines.push('', '工具: battle_init / battle_status / battle_brief / battle_delegate / battle_dispatch / battle_probe / battle_mutation / battle_invalidate / battle_release / battle_merge / battle_report / battle_audit / battle_seal')
      const team = teamService()
      if (isModernSubagents() && exec.agent) {
        try {
          const root = rootOf(exec.agent)
          const entries = await ctx.subagents.listDescendants(root.id)
          const members = entries.filter((entry) => entry.kind === 'child' && entry.mode === 'continuable')
          const inactive = members.filter((entry) => entry.activity === 'inactive').length
          lines.push('', `团队 roster: ${members.length} 名子智能体（inactive ${inactive}）· DSH 0.2.2-rc.5 起成员即具名子代理、无固定名额；用 battle_dispatch(reuse:true) 复用 inactive 成员，battle_release 释放本进程 Activation 句柄`)
        } catch (error) {
          lines.push('', `团队 roster 读取失败: ${messageOf(error)}`)
        }
      } else if (team && exec.agent) {
        try {
          const members = team.listMembers(exec.agent)
          const teammates = members.filter((member) => member.role === 'teammate')
          const inactive = teammates.filter((member) => member.status === 'inactive').length
          lines.push('', `团队 roster: ${teammates.length} 名 teammate（inactive ${inactive}）· roster 只增不减、名额不回收；用 battle_dispatch(reuse:true) 复用或 battle_release 释放运行时`)
        } catch (error) {
          lines.push('', `团队 roster 读取失败: ${messageOf(error)}`)
        }
      }
      if (args.repo) {
        try {
          const repo = await resolveRepo(args, exec)
          lines.push('', core.campaignSummary(repo, load(repo, args.campaign)))
        } catch (error) {
          lines.push('', `战役概览不可用: ${messageOf(error)}`)
        }
      }
      return lines.join('\n')
    },
  })

  // ── 角色预设注册 ─────────────────────────────────────────────
  if (config.registerPresets) {
    void registerPresets(ctx, logger)
  }
}

async function registerPresets(ctx, logger) {
  if (!ctx.agentPresets) {
    logger('error', 'agentPresets 服务不可用，跳过预设注册')
    return
  }
  const disposers = []
  for (const preset of PRESETS) {
    try {
      const dispose = await ctx.agentPresets.register(preset)
      disposers.push(dispose)
      logger('info', `preset ${preset.id} registered (${preset.plugins.length} rows)`)
    } catch (error) {
      logger('error', `preset ${preset.id} failed: ${messageOf(error)}`)
    }
  }
  ctx.effect(() => async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { await dispose() } catch { /* 幂等 */ }
    }
  }, 'dsh-battle-tiers:presets')
}

// 供测试与宿主复用：把被字符串化的 JSON 参数解析回数组/对象。
export { asJsonShape }
