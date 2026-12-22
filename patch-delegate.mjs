import { readFileSync, writeFileSync } from 'node:fs'

const edit = (file, pairs) => {
  let s = readFileSync(file, 'utf8')
  for (const [from, to] of pairs) {
    if (!s.includes(from)) throw new Error(file + ' MISS: ' + JSON.stringify(from.slice(0, 90)))
    s = s.replace(from, to)
  }
  writeFileSync(file, s)
}

// ── prompts.js ───────────────────────────────────────────────
edit('src/prompts.js', [
  [
    "2. 用 subagent 把「战役 id + 战术要求」交给副指挥官（子代理默认就是 battle-lead 预设），不要自己下场改代码或跑测试。",
    "2. 委派副指挥官：用 **battle_delegate** 把「战役 id + 战术要求」交给副指挥官（固定 battle-lead 预设，独立工具，不是通用 subagent）；不要自己下场改代码或跑测试。\n" +
    "   - **通用「创建子智能体」(subagent) 已从主指挥官预设移除**；不要寻找或尝试调用它。\n" +
    "   - **团队优先**：给副指挥官的指令里必须要求其优先**创建/复用智能体团队**（`battle_dispatch` 默认 durable teammate + 共享任务；`reuse:true` 复用 inactive 成员；`battle_release` 释放运行时），仅 Team 服务不可用时才回退子代理。\n" +
    "   - 为什么主指挥官不直接用「创建队友」：DSH 0.2.2 的 teammate 只继承调用者预设、不能单独指定 `battle-lead`；在主指挥官会话里创建队友只会得到没有文件/命令工具的盲态 agent。Agent Team 优先发生在副指挥官→批次执行者这一层。",
  ],
  [
    "- 通读源码、日志、字节码与编译输出，评估耦合度，决定【并发派发子代理】还是【亲自单刷】。高耦合深水区（跨模块联调、合流收尾）不要派发。",
    "- 通读源码、日志、字节码与编译输出，评估耦合度，决定【创建/复用智能体团队】还是【亲自单刷】。高耦合深水区（跨模块联调、合流收尾）不要派发。",
  ],
  [
    "- 无 Team 服务的环境自动回退 battle-worker 子代理；主指挥官派副指挥官固定用 subagent（需要独立 battle-lead 预设）。",
    "- **团队优先**：低耦合批次默认由 `battle_dispatch` 派成 durable teammate（Agent Team + 共享任务）；优先 `reuse:true` 唤醒 inactive 成员复用名额，成员多时 `battle_release` 释放运行时。只有 Team 服务不可用（或用户明确要求）时才用 `mode:\"subagent\"` 回退。\n" +
    "- 主指挥官通过 `battle_delegate` 创建你（固定 `battle-lead` 预设，独立预设置子代理，不是 teammate）；这是 DSH 0.2.2 teammate 不支持 per-member 预设的唯一正确路径，不要要求主指挥官改用创建队友。",
  ],
])

// ── PRESETS：主指挥官移除通用 subagent ───────────────────────
edit('src/prompts.js', [
  [
    `      persona(COMMANDER_PROMPT),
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
      askUserTool,`,
    `      persona(COMMANDER_PROMPT),
      ...compactionRows,
      // 主指挥官不再挂通用 subagent（“创建子智能体”）；唯一委派入口是插件工具 battle_delegate
      // （固定 battle-lead 预设，独立预设置子代理）。Agent Team 无法给 teammate 指定预设
      // （teammate 继承调用者预设），所以主指挥官层不能改用 spawn_teammate。
      todoTool(false),
      askUserTool,`,
  ],
])

// ── index.js：battle_delegate 工具 ──────────────────────────
{
  let s = readFileSync('src/index.js', 'utf8')
  // 插在 battle_dispatch 注册之前（3.5 节）
  const anchor = "  // ── 5. 实证探针 ──────────────────────────────────────────────"
  if (!s.includes(anchor)) throw new Error('probe section anchor missing')
  const tool = `  // ── 3.5 主指挥官委派副指挥官（唯一委派入口，替代通用 subagent）──
  register({
    name: 'battle_delegate',
    description: '【主指挥官】创建副指挥官（固定 battle-lead 预设，独立预设置子代理）处理战役：主指挥官唯一允许的委派入口。副指挥官会优先用智能体团队（battle_dispatch 默认 durable teammate）派发批次执行者；通用“创建子智能体”已从主指挥官预设移除，不要绕过。',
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
        '团队优先：低耦合批次用 battle_dispatch 派成 durable 智能体团队成员（默认 Team；可用 reuse:true 复用 inactive 成员；battle_release 释放），只有 Team 服务不可用才回退子代理；高耦合批次亲自单刷。',
        '证据门禁：每个公开入口必须有带 entrypoints:["EP1"] 的通过探针；关键修复做 battle_mutation；合流用 battle_merge(integration:true, union_cmd:"...")；最后 battle_report + battle_audit，REJECT 就按阻断项补齐。',
        '纪律：永不向主指挥官输出源码、diff 或原始日志；只给机制、证据、缺口、风险。先不要重新 battle_init（战役契约已由主指挥官建立）。',
        ...(instruction ? ['主指挥官追加要求: ' + instruction] : []),
      ].join('\\n')
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'battle-lead ' + campaign.id,
        request: {
          parent: exec.agent,
          prompt: [{ type: 'text', text: promptText }],
          cwd: repo,
          agentPreset: 'battle-lead',
        },
        delivery: 'parent',
        signal: exec.signal,
      })
      return [
        '已创建副指挥官（battle-lead，独立预设置子代理）: ' + activation.childId,
        '- 战役: ' + campaign.id + ' · 仓库: ' + repo,
        '- 委派模式: battle_delegate（主指挥官唯一的委派入口；通用 subagent 不可用）',
        '- 已要求其优先使用智能体团队（battle_dispatch 默认 team/reuse）派发批次执行者',
        '- 等待其回报；收到后用 battle_status / battle_report / battle_audit 验收，不要下场改代码或跑测试',
      ].join('\\n')
    },
  })

${anchor}`
  s = s.replace(anchor, tool)

  // 诊断工具列表加入 battle_delegate
  s = s.replace(
    "      lines.push('', '工具: battle_init / battle_status / battle_brief / battle_dispatch / battle_probe / battle_mutation / battle_invalidate / battle_release / battle_merge / battle_report / battle_audit / battle_seal')",
    "      lines.push('', '工具: battle_init / battle_status / battle_brief / battle_delegate / battle_dispatch / battle_probe / battle_mutation / battle_invalidate / battle_release / battle_merge / battle_report / battle_audit / battle_seal')",
  )

  // battle_dispatch 描述：主指挥官不再走 subagent 分支（由 battle_delegate 承担）
  s = s.replace(
    "    description: '【副指挥官】为低耦合批次创建隔离 Git worktree 与 agent/batch-* 分支、写入 BRIEF；spawn=true（默认）时拉起 durable 团队成员（Agent Team teammate，可 list_agents/send_message/wait_agent/interrupt 管理，并自动建共享任务），无 Team 服务时回退为 battle-worker 子代理。高耦合任务不要派发，亲自单刷。',",
    "    description: '【副指挥官】为低耦合批次创建隔离 Git worktree 与 agent/batch-* 分支、写入 BRIEF；spawn=true（默认）时优先拉起 durable 团队成员（Agent Team teammate，可 list_agents/send_message/wait_agent/interrupt 管理，并自动建共享任务；reuse:true 复用 inactive 成员），只有无 Team 服务或显式 mode:subagent 时回退 battle-worker 子代理。高耦合任务不要派发，亲自单刷。',",
  )
  writeFileSync('src/index.js', s)
}

// ── README / INSTALL ────────────────────────────────────────
{
  let s = readFileSync('README.md', 'utf8')
  const must = (from, to) => { if (!s.includes(from)) throw new Error('README MISS: ' + from.slice(0, 70)); s = s.replace(from, to) }
  must(
    '3. 主指挥官用 `subagent` 把战役 id 交给副指挥官（默认 child 预设 `battle-lead`）。',
    '3. 主指挥官用 `battle_delegate` 把战役 id 交给副指挥官（固定 `battle-lead` 预设；主指挥官预设已移除通用“创建子智能体”/`subagent` 工具）。主指挥官会要求副指挥官**优先使用智能体团队**（`battle_dispatch` 默认 durable teammate + 共享任务；`reuse:true` 复用；`battle_release` 释放）。',
  )
  must(
    '| `battle_dispatch` | 建 worktree + 分支 + BRIEF；spawn 时拉起 **durable Team 成员**（无 Team 服务回退子代理），并自动建共享任务 | `batch`/`batches[]`, `spawn=true`, `mode?(auto/team/subagent)`, `base?` | 分支/worktree/成员名/任务 id |',
    '| `battle_delegate` | 主指挥官唯一委派入口：创建副指挥官（固定 `battle-lead` 预设的独立子代理）；要求其优先用智能体团队派发批次 | `campaign?`, `instruction?`, `repo?` | childId + 委派说明 |\n| `battle_dispatch` | 建 worktree + 分支 + BRIEF；spawn 时**优先拉起 durable Team 成员**（无 Team 服务或 `mode:subagent` 才回退子代理），并自动建共享任务 | `batch`/`batches[]`, `spawn=true`, `mode?(auto/team/reuse/subagent)`, `base?` | 分支/worktree/成员名/任务 id |',
  )
  must(
    '- **团队优先**：低耦合批次默认由 `battle_dispatch` 派成 durable teammate',
    '- **团队优先**：低耦合批次默认由 `battle_dispatch` 派成 durable teammate',
  )
  fs.writeFileSync('README.md', s)

  s = fs.readFileSync('INSTALL.md', 'utf8')
  s = s.replaceAll('dsh-battle-tiers-0.10.0.tgz', 'dsh-battle-tiers-0.10.1.tgz')
  fs.writeFileSync('INSTALL.md', s)
}

console.log('delegation patch applied')
