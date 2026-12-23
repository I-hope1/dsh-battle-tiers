# dsh-battle-tiers — 三层异构指挥体系

把「人类 → 主指挥官（盲态）→ 副指挥官（Tech Lead）→ 批次执行者（Agent Team 成员 / Worktree 隔离）」这套调度，
做成了 **DSH 插件 + 三个可运行时注册的 Agent 预设 + 14 个 `battle_*` 工具**。

它不只是提示词分层：**信息防火墙是物理的**（主指挥官预设不挂文件/命令工具），
**反幻觉是机械的**（探针退出码 + 输出哈希 + 变异检查 + 零信任审计），
**隔离是真的**（Git worktree / `agent/batch-*` 分支 / merge train）。

> **DSH 0.2.2-rc.5 兼容（0.10.4-dsh022rc5.6）**：适配 subagent 激活改为扁平参数、Agent Team 成员=具名子代理的新 API；修复 `battle_delegate`、`battle_dispatch`、`battle_release`、`battle_tiers_info`。旧版 DSH（0.2.2-rc.1 一类）仍走兼容路径。

---

## 1. 架构

```mermaid
flowchart TB
    Human["👤 人类统帅<br/>提出工程目标 / 关键拍板"]:::human
    Commander["👑 主指挥官 · battle-commander<br/>纯状态机 & 逻辑审讯官<br/>❌ 无 fs / bash 工具（物理防火墙）<br/>✅ 维护不变量 · 审讯战报 · 猎杀 no-op"]:::claude
    Firewall["🛡️ 信息防火墙<br/>⬇️ 战术指令包：批次边界 / 不变量 / 验收<br/>⬆️ 压缩战报：退出码 / 哈希 / 缺口"]
    Deputy["⚔️ 副指挥官 · battle-lead<br/>读源码 / 评耦合 / 派发或单刷<br/>统管证据台账与 merge train"]:::lead
    WorkerA["🤖 子代理 · battle-worker<br/>agent/batch-a · 独立 worktree"]:::worker
    WorkerB["🤖 子代理 · battle-worker<br/>agent/batch-b · 独立 worktree"]:::worker
    Solo["🛠️ 副指挥官亲自单刷<br/>agent/batch-c · 高耦合深水区"]:::lead
    Bus["📦 唯一事实来源：Git + 证据台账<br/>probe 退出码/哈希 · mutation 击杀 · merge 证据<br/>docs(status)/BATTLE-*-ANALYSIS.md"]:::bus

    Human <--> Commander
    Commander --> Firewall --> Deputy
    Deputy -->|低耦合：battle_dispatch spawn| WorkerA
    Deputy -->|低耦合：battle_dispatch spawn| WorkerB
    Deputy -->|高耦合：亲自下场| Solo
    WorkerA & WorkerB & Solo --> Bus
    Bus -.->|battle_report / battle_audit| Deputy
    Deputy -.->|呈交压缩战报| Firewall
```

```mermaid
sequenceDiagram
    autonumber
    actor Me as 👤 人类
    participant C as 👑 主指挥官 battle-commander
    participant L as ⚔️ 副指挥官 battle-lead
    participant S as 🤖 子代理 battle-worker
    participant G as 📦 Git + 证据台账

    Me->>C: 阶段目标（人类意图）
    C->>G: battle_init（不变量 C1~C5 / 批次 A/B/C / 验收）
    C->>L: battle_delegate 派副指挥官（battle-lead 独立预设）
    activate L
    L->>G: battle_status / battle_brief
    alt 低耦合批次
        L->>S: battle_dispatch spawn=true（worktree + BRIEF + 子代理）
        activate S
        S->>G: battle_probe（修复前失败 → 修复 → 通过）+ battle_mutation（击杀）+ commit
        S-->>L: 完成通知（改动/commit/退出码/变异结论）
        deactivate S
    else 强耦合批次
        L->>G: 亲自在 agent/batch-* 修复 + probe + mutation
    end
    L->>G: battle_merge（merge --no-ff，每批跑验收并记录证据）
    L->>G: battle_report（docs(status) 战报）
    L-->>C: 呈交压缩战报（不含源码/原始日志）
    deactivate L
    activate C
    Note over C: 零信任审讯：不变量覆盖？<br/>变异是否击杀？证据哈希是否完整？
    C->>G: battle_audit → PASS / REJECT
    C->>G: battle_seal（审计 PASS 才允许结案）
    deactivate C
```

### Agent Team 集成（成员=具名子代理）

DSH 0.2.2-rc.5 起 Agent Team 不再提供独立的 teammate 创建/名单 API：每个子代理本身即团队成员（具名子代理），
Team 只负责共享任务板。插件按 subagent 服务形态自动探测，兼容新旧两代 DSH：

- **新版 DSH（0.2.2-rc.5+）**：`battle_dispatch(spawn:true)` 用扁平 `SubagentActivationSpec` 启动**具名子代理**
  （`name: batch-<id>`，冲突自动加后缀，最长 32 字符），预设固定为 `battle-worker`。根会话开启「Use Agent Teams」
  时同步创建共享任务（带 `write_scopes`），任务保持**未指派**，由 worker 用
  `team_task_update action:"claim"` 领取（DSH 0.2.2-rc.5 只允许 root/Team Lead 做 `reassign`，副指挥官派发时不做指派）；
  未开启时仍派发具名成员，只是不建共享任务。成员名 / 任务 id / Session id 记录在 `campaign.json`
  （`teamMember` / `teamTaskId` / `spawnChildId`），`battle_status` 显示 `team:<name>`。
- **管理**：worker 预设新增标准 subagent 控制工具（`list_agents` / `send_message` / `wait_agent` /
  `interrupt_agent`）；Agent Team 任务工具由 Host 平面已挂载的 `tool-agent-team` 提供（Team 模式开启时可见）。
  worker 汇报时用 `send_message({ agent: <副指挥官名字或 Session id> })`（树根 `lead` 是主指挥官，不能直接发
  `lead`；派发提示词会写死副指挥官的名字与会话 id）。
- **复用**：`battle_dispatch(reuse:true)` 经 `listDescendants` 找 inactive 的直接子代理，用
  `sendMessage(Session id)` 冷恢复复用，不新建 Activation 句柄。
- **释放**：`battle_release(member?)` 仅能 `Activation.dispose()` 本宿主进程内由 `startActivation` 返回的成员；
  重启前或冷恢复过的成员没有句柄，DSH 0.2.2-rc.5 已移除 `drainChildren` 与固定 roster 名额（容量由
  `subagents.maxActiveSubagents` 控制），它们保留在 subagent catalog 中，随根会话关闭释放。
- **旧版 DSH（0.2.2-rc.1 一类）**：检测到 `agentTeams.spawnTeammate` 时仍走旧的 durable teammate +
  roster 复用/释放路径。
- **角色边界**：主指挥官 → 副指挥官固定走 `battle_delegate`（`battle-lead` 预设；通用 `subagent` 已从主指挥官预设移除）；
  副指挥官 → 批次执行者走 `battle_dispatch`。

### 三个预设

| 预设 id | 角色 | 工具（预设内） | 说明 |
|---|---|---|---|
| `battle-commander` | 主指挥官 | persona + compaction + `battle_delegate`（唯一委派入口，固定 battle-lead 预设） + `ask_user` + `todo` | **无 `read`/`write`/`bash`/`grep`、无通用 `subagent`**，源码防火墙与委派链是物理的 |
| `battle-lead` | 副指挥官 | persona + compaction + fs/fs-search + bash/pwsh + jobs + todo + `subagent`(默认 child = battle-worker) + skill | 读全量源码/日志，决定派发或单刷 |
| `battle-worker` | 子代理 | persona + compaction + fs/fs-search + bash/pwsh + todo | 在 worktree 内执行单一批次，不派发、不合流 |

每个预设都挂了官方 standard 同款的 `compaction` group（`compaction-basic` + `command-compact` +
`tool-result-pruner`）：**支持手动 `/compact`、自动压缩与超大工具结果裁剪**，长会话不会只涨不降。
Host 平面把这些行置为 disabled，由预设自己拥有，因此漏挂就不会有 `/compact`。

`battle_*` 工具注册在 Host 层，所以 **三个角色都能调用证据类工具**；区别在于
主指挥官没有源码读取工具，副指挥官/子代理才有。模型本身不限定：在新建会话时选择
任意模型路由即可（推荐主指挥官用最强模型、副指挥官/子代理用 DeepSeek；当前环境
只有 `opencode-go/deepseek-v4.1-flash` 时三者同模型，但权限与提示词分层不变）。

### 证据总线（唯一事实来源）

```
<repo>/
  .battle/                                   # 状态目录，自动写进 .git/info/exclude
    current.json                             # 当前战役指针（v2）
    campaigns/<campaign-id>/                 # 每个战役独立目录：历史永不覆盖
      campaign.json                          # 状态机（批次/分支/baseCommit/阶段）
      briefs/<batch>.md                      # 战术指令包
      evidence/index.json                    # 证据台账（探针/变异/合流）
      evidence/logs/*.log                    # 原始输出 + sha256（完整性校验）
      audit.json / report.json
    worktrees/<campaign-short>/<batch>/      # git worktree（隔离分支）
  docs(status)/
    BATTLE-<id>-ANALYSIS.md                  # 高信噪比战报；battle_seal 时提交到基线分支
```

---

## 2. 安装与注入

> 分享/离线安装：使用 `dist/dsh-battle-tiers-0.7.1.tgz`（或 `dist/dsh-battle-tiers-0.7.1-share.zip`），
> 收件人按 [INSTALL.md](INSTALL.md) 安装；无需发布到 npm。

两种装配方式（当前环境两者都已生效）：

**A. 作为 profile bundle 持久安装（推荐，设置页可见/可管理）**

```text
dev_install_package D:/Projects/dsh-battle-tiers
```

会把它写进 profile 的 `dependencies` + `dsh.profile.bundles`，于是：
**设置 → 插件** 列表里出现 `@dsh-external/dsh-battle-tiers`，重启后由 bundles 正常装配。

**B. 运行时注入（开发期快速迭代）**

```text
dev_inject_plugin D:/Projects/dsh-battle-tiers
```

注入/装配完成后：

- Host 工具：`battle_init` … `battle_seal`、`battle_invalidate`、`battle_release`、`battle_tiers_info`（14 个）
- 运行时注册三个预设（模式选择器 / 设置 → Agent 预设 可见）
- 卸载：`dev_uninject_plugin dsh-battle-tiers`

自检：

```text
battle_tiers_info()          # 三个预设 healthy / broken 原因
node test/e2e.mjs            # 纯核心引擎端到端（不需要宿主）
```

也提供 bundle 形态（`cordis.patch.yml`），可在其它环境用 `plugin_manager install_bundle`
持久装配；源码构建：

```bash
bash scripts/build.sh        # node --check + src → lib + 依赖 junction
```

---

## 3. 使用流程（主指挥官视角）

1. 新建会话，模式选择 **主指挥官 · Blind Commander**。
2. 说出目标。主指挥官调用 `battle_init` 固化：

   ```text
   battle_init(
     goal: "把 Mixin 重织入修好并锁定 L0 不漂移",
     invariants: [{ id: "C1", statement: "..." }, ...],
     entrypoints: [{ id: "EP1", statement: "公开 API /mixin/reweave" }, ...],  // 必须显式声明；没有就传 []
     batches: [
       { id: "A", coupling: "low",  scope: ["src/mixin/"], acceptance: ["./gradlew test --tests MixinTest"], invariants: ["C1"], entrypoints: ["EP1"] },
       { id: "B", coupling: "high", scope: ["src/core/"],  acceptance: ["./gradlew test"], invariants: ["C2"], entrypoints: [] }
     ]
   )
   ```

3. 主指挥官用 `battle_delegate` 把战役 id 交给副指挥官（固定 `battle-lead` 预设；主指挥官预设已移除通用“创建子智能体”/`subagent` 工具）。主指挥官会要求副指挥官**优先使用智能体团队**（`battle_dispatch` 派发具名子代理；根会话开启 Agent Team 时联动共享任务；`reuse:true` 复用；`battle_release` 释放）。
4. 副指挥官：`battle_status` → `battle_brief` → `battle_dispatch(spawn: true)` 并行派发低耦合批次（执行者作为具名子代理（Agent Team 成员）+ 可选共享任务），
   高耦合批次亲自在 worktree 单刷；每个修复跑 `battle_probe`，关键修复跑 `battle_mutation`。
5. 副指挥官：`battle_merge`（merge --no-ff + 逐批验收）→ `battle_report` 呈交战报。
6. 主指挥官：`battle_audit` 机械审计 → `battle_seal` 结案（REJECT 则按阻断项打回）。

> 提示词已经写进预设：主指挥官被要求「不索要源码、只认退出码/哈希、追问 no-op、要求
> 变异检查」；副指挥官被要求「压缩信息、显式暴露缺口、不掩盖弱测试」；子代理被要求
> 「只改边界内文件、先读 BRIEF、证据真实执行、不粘贴大段日志」。

### 同仓库多战役并行

一个仓库可以同时推进多个 battle（例如两条独立特性线）：

1. 第一个 `battle_init` 建战役；需要再开一个时用 `battle_init(force: true)`——
   旧战役不会丢，仍完整保存在 `.battle/campaigns/<campaign-id>/`。
2. 之后所有战役工具的 `campaign` 参数都接受**完整 id / 去掉 `battle-` 前缀 / 短 id**
   （例如 `battle-20261110151708-200c` / `20261110151708-200c`）；缺省=当前指针。
3. 每个战役独立拥有：worktree（`.battle/worktrees/<campaign-short>/<batch>`）、
   分支（`agent/batch-<batch>-<campaign-short>`）、证据台账、war report、审计与结案提交。
4. `battle_status` 会列出“其他战役”，方便确认当前操作的是哪一个。
5. 并行限制：不同战役互不干扰；但**同一个战役**的状态读写没有跨进程锁——同一战役内的
   并发写仍按“最后写入者胜”，需要串行操作同一批次时由 lead 自己保证顺序。

```text
battle_init(force=true)             # 战役二
battle_dispatch(campaign="20261110151708-200c", batch="A")
battle_probe(campaign="20261110151719-745f", batch="B", ...)
battle_merge(campaign="20261110151708-200c", batches=["A"])
battle_audit(campaign="20261110151719-745f")
```

---

## 4. 工具参考

| 工具 | 作用 | 关键参数 | 返回 |
|---|---|---|---|
| `battle_init` | 建立战役、写 `.battle/campaign.json`；不变量/公开入口必须分配到批次 | `goal`, `invariants[]`, `entrypoints[]`（必填，可为 []）, `batches[]`（每批可带 `invariants` / `entrypoints` / `shell` / `env` / `command_prefix`）, `base_branch?`, `repo?` | 压缩状态 + 下一步 |
| `battle_status` | 读战役状态/缺口 | `repo?` | markdown 摘要 |
| `battle_brief` | 生成战术指令包 | `batch`, `repo?` | BRIEF 全文 + 路径 |
| `battle_delegate` | 主指挥官唯一委派入口：创建副指挥官（固定 `battle-lead` 预设的独立子代理）；要求其优先用智能体团队派发批次 | `campaign?`, `instruction?`, `repo?` | childId + 委派说明 |
| `battle_dispatch` | 建 worktree + 分支 + BRIEF；spawn 时**优先拉起具名子代理（Agent Team 成员）**（显式 `mode:subagent` 才回退匿名子代理），Team 模式开启时自动建共享任务（成员 claim） | `batch`/`batches[]`, `spawn=true`, `mode?(auto/team/reuse/subagent)`, `base?` | 分支/worktree/成员名/任务 id |
| `battle_probe` | 运行探针、记账；超时自动转后台 job | `cmd`, `batch?`, `cwd?`, `invariants?`, `entrypoints?`（验证的公开入口 id）, `expect_exit?`, `baseline?`, `timeout_ms?`, `background?`, `background_after_ms?`, `shell?`, `env?`, `fresh?`, `note?` | 退出码/哈希/分类（TERMINAL / BASELINE / harness-error / stale / dirty）/ 日志路径 / job id |
| `battle_mutation` | 变异检查（revert 反向移除 / logic 确定性改写或 unified diff 补丁，逐 trial 判定） | `batch`, `test_cmd`, `strategy?`, `mutations[]?`（`{path,find,replace}` 或 `{patch|patchFile}`）, `patch?`（单条 diff/补丁文件路径）, `combine?`, `paths[]`（revert，仅实现文件）, `invariants?`, `base_commit?`, `env?`, `note?` | killed / 每个 trial 的退出码与变红行 / 不变量锚点 / 恢复校验 |
| `battle_merge` | 梯队合流 + 逐批验收；integration 模式先集成验证再更新基线分支（不要求主工作树切分支） | `batches[]?`, `integration?`, `union_cmd?`, `union_invariants?`, `union_label?` | 每批 merge commit / union 证据 / 失败点 |
| `battle_report` | 生成 `docs(status)` 战报（含需求覆盖矩阵） | `accepted_debt[]?`（新战役：`{text, contract_impact:"none"|"violates"}`）, `replace_accepted_debt?`, `repo?`, `write?` | 压缩战报 markdown（§2.1 口径 / §3 需求覆盖矩阵 / §3.3 变异锚点 / §5.1 挂账债务） |
| `battle_invalidate` | 作废不可信证据（保留记录，排除计数） | `evidence_id`, `reason`, `superseded_by?` | 作废后的记录摘要 |
| `battle_release` | 释放 inactive 团队成员的运行时（roster 名额不回收） | `member?`, `campaign?` | 释放清单 + 平台限制说明 |
| `battle_audit` | 零信任机械审计 | `repo?` | PASS/REJECT + 阻断项 |
| `battle_seal` | 审计通过后把战报提交到**基线分支** + 清 worktree | `cleanup?` | 目标分支 / commit / 清理清单 |
| `battle_tiers_info` | 预设健康诊断 + 战役概览 | `repo?` | 预设 healthy/broken |

所有数组/对象参数（`mutations` / `batches` / `invariants` / `paths` / `env` 等）**同时接受 JSON 字符串**：
模型或中间层把嵌套参数二次 JSON 编码时（例如 `mutations: "[{...}]"`），工具会自动解析；
解析失败仍 fail-closed 并指出字段名（`mutations 必须是数组；收到字符串但无法解析为 JSON`），
不会出现不可操作的 `invalid arguments: must be an array` 死循环。

所有战役工具（`battle_status` / `brief` / `dispatch` / `probe` / `mutation` / `invalidate` /
`merge` / `report` / `audit` / `seal` / `tiers_info`）都接受 `campaign?`：完整 id、去掉
`battle-` 前缀或短 id 均可；缺省读当前指针。同仓库多战役并行时必须带 `campaign`。

所有工具都做了 **worktree 感知**：执行者在 `.battle/worktrees/<batch>` 内调用时，
会自动通过 `git-common-dir` 回溯到持有 `.battle/` 的主仓库；批次 id 大小写不敏感。

---

## 5. 反幻觉 / 反 no-op 机制

`battle_audit` 会逐条机械核对（不看源码，只看台账）：

| 检查 | 阻断级别 | 说明 |
|---|---|---|
| `NO_EVIDENCE` | blocking | 台账为空 |
| `NO_PASSING_PROBE` | blocking | 批次没有「期望成功且确实成功」的探针（`expect_exit ≠ 0` 的探针只算失败现场，不算正证据） |
| `MUTATION_SURVIVED` | blocking | 关键修复无法被变异检查击穿（弱测试 / no-op） |
| `RESTORE_FAILED` | blocking | 变异检查恢复失败（工作区可能残留变异） |
| `NOOP_BRANCH` | blocking | 分支相对基线零提交（空分支） |
| `NOT_MERGED` / `NO_MERGE_EVIDENCE` | blocking | 未合流 / 缺 merge 证据 |
| `INVARIANT_UNCOVERED` | blocking | 不变量没有任何正证据覆盖 |
| `EVIDENCE_TAMPERED` | blocking | 证据日志 sha256 与台账不符（篡改） |
| `OUT_OF_SCOPE` | warning | 改动文件超出批次 `scope` |
| `TIMEOUT_EVIDENCE` | warning | 存在超时探针，需人工复核 |
| `HARNESS_ERROR_EVIDENCE` | warning | 有 harness-error 证据（环境/命令未真正执行），已自动排除出 PASS/击杀 |
| `INVALIDATED_EVIDENCE` | warning | 有已作废证据（保留可追溯，不计入计数） |

### 证据质量（fail-closed）

工具层先区分“被测对象失败”与“工具/环境根本没跑起来”，再谈通过/击杀：

- **harness-error**：退出码 126/127、`command not found` / `is not recognized`、
  `No such file or directory`、只有 shell 版本横幅/提示符（banner-only，即使 exit 0）→
  记 `harnessError=true`，**永不 PASS、永不击杀**；记录实际 argv[0]、shell 与 cwd 便于排查。
- **缓存命中**：同一批次、同一基础命令、stdout sha256 与上一条通过的探针完全相同，
  且是构建/测试工具、耗时明显下降（≤75% 或从 ≥1.5s 掉到 ≤1s）→ 记 `staleSuspected`，
  **不计 PASS**；确认真的重跑后才用 `fresh:true` 显式覆盖。
- **dirty 快照**：每条探针记录 `dirty` 与 `statusTail`，避免“在脏工作区取证”却看不出来。
- **编码告警**：输出含 UTF-8 替换符 / C1 控制字符 → `encodingWarning`（提示 GBK/CP936 乱码）。
- **作废而非删除**：发现历史证据不可信时用 `battle_invalidate(evidence_id, reason)`，
  原始记录与日志保留可追溯，但从 PASS/击杀/缺口/审计计数中排除。
- **批次执行环境**：批次可声明 `shell` / `env` / `command_prefix`，探针、验收、变异自动套用；
  台账同时记录 `baseCmd`（原始命令）与 `cmd`（生效命令），审计不做易错的字符串拼接匹配。

### 终态对账与战报口径（fail-closed）

真实战役暴露的口径问题：红基线（expect_exit≠0）在展示层混成 PASS、历史 FAIL 与 merged 共存、
战报只报变异数量、审计 PASS 却仍有挂账债务。现在固化：

- **TERMINAL / BASELINE / SUPERSEDED**：探针分三态。终态 = `expect_exit=0` 且同 batch+label 的最后一条；
  红基线（`expect_exit≠0` 或显式 `baseline:true`）只证明“期望失败确实发生”，单独计数、不进终态分母；
  更早的同 label 记录标 SUPERSEDED。战报 §2.1 固定解释口径。
- **终态对账**：审计按 batch+label 取最后一条，最新不是 PASS → `STALE_PROBE` 阻断（历史 FAIL 必须被
  同 label 的绿证据覆盖；靠换 label 掩盖不再可行）。
- **变异语义锚点**：`battle_mutation(invariants:[...])` 记录不变量；战报 §3.3 自动生成
  「变异点 → 变红用例 → 不变量 id」表，不再只报数量。
- **挂账债务槽位**：`battle_report(accepted_debt:[...])` 写入战报 §5.1（与 §5 机械缺口分开）；
  审计 PASS 时仍会以 `ACCEPTED_DEBT` warning 提醒盲态指挥官「PASS ≠ 无债」。
- **需求覆盖门禁（0.10.0）**：见下一节；`accepted_debt` 必须声明 `contract_impact`，触及契约的局限不再能“已接受”。
- **封版漂移**：封版后基线分支继续前进时，审计给 `POST_SEAL_DRIFT` warning（封版证据不再对应当前 HEAD）。
- **战报归属**：`battle_report`/`battle_seal` 始终针对 `campaign.baseBranch`；基线分支未 checkout 时先 staging，seal 时用临时 worktree 提交到该分支，主工作树保持干净。
- **集成合流**：`battle_merge(integration:true, union_cmd:"...")` 在独立集成 worktree 里按序合流 +
  逐批验收 + union 全量，全部通过后才更新 **基线分支**（`campaign.baseBranch`）：
  之后 `battle_report` / `battle_seal` 也把战报提交到该基线分支（主工作树停在 main 时不会往 main 写/提交）：
  主工作树就在基线分支 → `merge --ff-only`；主工作树在 main、基线是 `feat/x` → 在对应 worktree FF
  或 CAS `update-ref`，**主工作树不切换**；失败时基线分支保持原状，避免“先合 main 再补全量”的裸奔窗口。
  直接模式（无 `integration`）仍要求主工作树在基线分支。

### 需求覆盖门禁（0.10.0）

审计不再只问“每个批次有没有有效证据”，还机械追问三件事：

1. **未分配批次的业务不变量** → `INVARIANT_UNASSIGNED` 阻断；
   `battle_init` 时就要求每个不变量至少出现在一个 `batches[].invariants`，否则拒绝建战役。
2. **公开入口**：
   - `battle_init` 必须显式声明 `entrypoints: [{id, statement}] `（没有公开入口也要传 `[]`）；
   - 每个入口必须分配到 `batches[].entrypoints`（`ENTRYPOINT_UNASSIGNED` 阻断）；
   - 每个入口必须有至少一条带 `entrypoints:["EP1"]` 标签的**通过探针**（`ENTRYPOINT_UNVERIFIED` 阻断）；
   - 入口 id 与不变量 id 不能重名（保证文本引用可机械判定）；显式空清单给 `ENTRYPOINTS_EMPTY` warning。
3. **已接受局限是否违反原始契约**：
   - 新战役的 `accepted_debt` 必须是对象并声明 `contract_impact: "none" | "violates"`（旧版字符串仅兼容旧战役）；
   - 声明 `violates`、引用任何不变量/公开入口 id、或措辞含 未覆盖/未验证/未实现/绕过/违反/violat/not implemented… → `DEBT_VIOLATES_CONTRACT` 阻断；
   - 未分类的旧格式在新战役 → `DEBT_UNCLASSIFIED` 阻断；只有不触及契约的 `none` 局限才作为 `ACCEPTED_DEBT` warning 挂账；
   - 可用 `battle_report(accepted_debt:[{...}], replace_accepted_debt:true)` 把旧字符串债务迁移为已分类对象。
4. **旧版战役（contract v1）**：不追溯阻断公开入口（发 `LEGACY_COVERAGE_GATE` / `ENTRYPOINTS_UNDECLARED` 警告）；
   但未分配不变量、以及旧债务里的契约引用/违约措辞仍会阻断。建议新战役用 `battle_init` 重建契约后开工。
5. 战报新增 **§3.1 不变量覆盖矩阵**（含分配批次列）、**§3.2 公开入口验证矩阵**、§5.1 债务分类；
   缺口清单同步显示未分配/未验证/违反契约项。审计 JSON 增加 `coverage` 字段。

### ID 列表写法（0.10.2）

`invariants` / `entrypoints` 这类 **id 列表**参数现在都接受三种写法：

- 数组：`["C5","C6"]`
- JSON 数组字符串：`'["C5","C6"]'`
- **逗号分隔字符串：`"C5,C6"`**（也接受中文逗号 `C5，C6`、分号 `C5; C6`、换行，单个 id `"C5"` 也行）

适用位置：`battle_init` 的 `batches[].invariants` / `batches[].entrypoints`；`battle_probe` 的
`invariants` / `entrypoints`；`battle_mutation` 的 `invariants`；`battle_merge` 的 `union_invariants`；
`accepted_debt` 对象里的 `invariants` / `entrypoints`。解析失败仍 fail-closed 并给出可操作报错。

### 主指挥官委派与团队优先（0.10.1）

- **主指挥官不再挂通用 `subagent`（“创建子智能体”）**：battle-commander 预设的 `tool-subagent` 行已移除；
  唯一委派入口是主指挥官专用工具 `battle_delegate`，它固定用 `battle-lead` 预设启动副指挥官（独立预设置子代理）。
- **团队优先写进提示词**：主指挥官要求副指挥官派发低耦合批次时**优先派发具名子代理（Agent Team 成员）**
  （根会话开启 Agent Teams 时联动共享任务；`reuse:true` 复用 inactive 成员；`battle_release` 释放），
  只有用户明确要求时才用 `mode:"subagent"` 回退匿名子代理。
- **为什么主指挥官不直接“创建队友”**：主指挥官的委派入口固定为 `battle_delegate`，确保副指挥官总是以
  `battle-lead` 预设运行且信息防火墙不被绕过；Agent Team 成员管理发生在副指挥官→批次执行者这一层。
  DSH 0.2.2-rc.5 起副指挥官与执行者都可由 `startActivation` 直接指定预设。

### 中断与后台化（0.9.0）

- **命令超时/取消杀整棵进程树**：POSIX 下子进程以独立进程组启动，超时或取消时 `SIGKILL` 整个进程组
  （Windows 用 `taskkill /T /F`）。修复 ./run-tests.sh / gradle / java 派生进程占住 stdout 导致
  “超时也不返回、取消也无效、一卡 30 分钟”的问题。
- **可中断**：`battle_probe / battle_mutation / battle_merge` 都透传工具调用的 `AbortSignal`；
  取消/点停止会终止当前命令。变异运行中取消：不判击杀、自动恢复工作区（`aborted: true / verdict: inconclusive`），
  合流验收中取消：主工作树/基线保持原状（`stage: acceptance`/aborted 失败返回）。
- **自动转后台**：前台最多等 `backgroundAfterMs`（默认 120000ms，可在插件配置里改），
  仍未完成则转入 DSH 后台 job 并返回 job id；之后用内置 `job_output` 查看、`job_kill` 中断。
  也可直接传 `background: true` 立即转后台；传 `background_after_ms` 覆盖本次等待上限（0=不自动转）。
  后台完成后证据仍会自动写入台账，完成通知会回到会话；宿主没有 jobs 服务时自动退化为前台。
- 注意：`timeout_ms` 仍是命令总超时（超时杀树并记 TIMEOUT_EVIDENCE / 变异 inconclusive），
  转后台不会重置它；长测试请同时调大 `timeout_ms`（或拆分命令）。

### 并发安全与机械门禁（0.8.0）

- **证据台账并发安全**：每条证据写独立的 `evidence/items/<ev-id>.json`（唯一文件名 + 原子 rename），
  不再读改写 `index.json`；Campaign 元数据用 `wx` 跨进程文件锁 + 原子 rename。
  5 个进程 × 6 条探针并发写入的回归：30 条证据零丢失、JSON 完好、无残留锁（`test/concurrency.mjs`）。
- **exclusive 批次**：`battle_init` 批次可设 `exclusive: true`（性能/排他测试）。该批次未完成前，
  `battle_dispatch` 机械拒绝并行派发其他批次；含 exclusive 的批次必须单独派发。
- **变异不许改测试**：`battle_mutation` 机械拒绝 `paths` / `mutations[].path` / patch 头里出现测试文件
  （`test/`、`*.test.*`、`*Test.java` 等；批次可用 `test_paths` 补充声明），避免“改测试自证”。
- **worker 物理门禁（best-effort）**：会话 cwd 落在 `.battle/worktrees/` 内时，`battle_init / dispatch /
  merge / report / audit / seal / invalidate / release` 一律拒绝；只允许 status/brief/probe/mutation。
  注意：Agent Team 的 teammate 继承 lead 的 cwd（主仓库），此门禁只覆盖 cwd 确在 worktree 的 subagent 模式；
  Team 模式仍靠派发提示词 + 共享任务约束。
- **缓存判据更准**：探针记录 `worktreeHash`（HEAD + diff + status）。worktree 变过就不再仅凭耗时判缓存；
  输出命中 Gradle `UP-TO-DATE` / `FROM-CACHE` 时直接标记缓存。
- **盲态结构变更摘要**：战报 §2.2 与审计都输出 `git diff --numstat`（文件 +新增/-删除），
  测试/构建/CI 文件改动标 `⚠` 并产生 `SENSITIVE_FILES` warning——主指挥官不需要读源码即可追问
  “为什么 tests/ 改了 40 行/为什么 build.gradle 被改”。

### 并发安全与机械门禁（0.8.0）

- **证据台账并发安全**：每条证据写独立的 `evidence/items/<ev-id>.json`（唯一文件名 + 原子 rename），
  不再读改写 `index.json`；Campaign 元数据用 `wx` 跨进程文件锁 + 原子 rename。
  5 个进程 × 6 条探针并发写入的回归：30 条证据零丢失、JSON 完好、无残留锁（`test/concurrency.mjs`）。
- **exclusive 批次**：`battle_init` 批次可设 `exclusive: true`（性能/排他测试）。该批次未完成前，
  `battle_dispatch` 机械拒绝并行派发其他批次；含 exclusive 的批次必须单独派发。
- **变异不许改测试**：`battle_mutation` 机械拒绝 `paths` / `mutations[].path` / patch 头里出现测试文件
  （`test/`、`*.test.*`、`*Test.java` 等；批次可用 `test_paths` 补充声明），避免“改测试自证”。
- **worker 物理门禁（best-effort）**：会话 cwd 落在 `.battle/worktrees/` 内时，`battle_init / dispatch /
  merge / report / audit / seal / invalidate / release` 一律拒绝；只允许 status/brief/probe/mutation。
  注意：Agent Team 的 teammate 继承 lead 的 cwd（主仓库），此门禁只覆盖 cwd 确在 worktree 的 subagent 模式；
  Team 模式仍靠派发提示词 + 共享任务约束。
- **缓存判据更准**：探针记录 `worktreeHash`（HEAD + diff + status）。worktree 变过就不再仅凭耗时判缓存；
  输出命中 Gradle `UP-TO-DATE` / `FROM-CACHE` 时直接标记缓存。
- **盲态结构变更摘要**：战报 §2.2 与审计都输出 `git diff --numstat`（文件 +新增/-删除），
  测试/构建/CI 文件改动标 `⚠` 并产生 `SENSITIVE_FILES` warning——主指挥官不需要读源码即可追问
  “为什么 tests/ 改了 40 行/为什么 build.gradle 被改”。

变异检查按变更形态分两种策略（`strategy: auto` 自动判定）：

1. **revert（修改既有实现）**：取批次相对 `baseCommit` 的修复 diff（可用 `paths` 限定实现文件），
   `git apply -R` 反向应用 → 跑测试必须失败 → 正向恢复并校验 diff 哈希一致。
   只有「基线通过 + 变异失败 + 恢复一致」才记 `killed`。
2. **logic（纯新增多个文件）**：在新增实现里做调用方指定的确定性改写
   （`mutations:[{path, find, replace}]`，`find` 必须恰好出现 1 次，如 `return a + b` → `return a - b`），
   或直接应用 **unified diff 补丁**（`patch:"<diff 文本或 worktree 内 .patch 文件>"`、
   `mutations:[{patch:"..."}]`、`mutations:[{patchFile:"./mutation.patch"}]`）→
   跑测试必须失败 → 恢复用**补丁前字节快照**（规避 Windows `git apply` 的 autocrlf/eol 转换），
   绝不把“补丁没打上/没恢复”当成击杀；补丁先 `git apply --check` 再应用，恢复后逐文件字节哈希校验。
   多个 `mutations` 默认逐 trial 独立执行：共用一条 baseline，每个改写/补丁单独应用、跑测试、恢复并各自判定击杀，
   **全部 trial 被击杀才算 killed**；要合并成一次跑用 `combine:true`。每个 trial 记录 `kinds`、`mutatedExit`
   与变红失败行（`failureLines`）。

**为什么纯新增不能 revert**：删除新增文件只会让导入/编译失败（尤其“缺任意一个都编译不过”的批次），
这只证明了文件存在性，不能证明测试覆盖了新逻辑——属于假阳性。因此：

- `auto` 检测到纯新增（所有变更都是 A / untracked，无 M/D/R）且没给 `mutations` → 直接判
  `unsuitable`，并提示改用 logic 变异；
- 显式 `strategy:"revert"` 跑纯新增 → 只记 `ablation-only`，`killed=false`，**不计入审计击杀**；
- 确实没有可执行测试覆盖的纯文档/配置/脚手架批次，在 `battle_init` 设 `require_mutation:false`，
  审计会以 `MUTATION_EXEMPT` warning 提醒把理由写进战报。

---

## 6. 工程结构

```
dsh-battle-tiers/
├── src/
│   ├── core.js       # 纯 Node 核心引擎（状态机 / git / 证据 / 审计 / 结案）
│   ├── prompts.js    # 三个角色预设 + 人格提示词
│   └── index.js      # DSH 插件入口：14 个 battle_* 工具 + 运行时注册预设
├── lib/              # 构建产物（注入时读取）
├── scripts/build.sh  # node --check + 拷贝 + 依赖 junction
├── test/e2e.mjs      # 核心引擎端到端自测（临时 git 仓库）
├── cordis.patch.yml  # bundle 形态的 Host 插件行
└── package.json
```

---

## 7. 验收记录（本机实测）

- 核心引擎端到端：`node test/e2e.mjs` → **ALL PASS**（init → worktree → 修复前失败探针 →
  修复 → 通过探针 → 变异击杀 → 未合流审计 REJECT → merge → report → audit PASS → seal）。
- 真实会话战役：`D:/Projects/battle-demo`，战役 `battle-20261107032809-e5e3`
  - 主指挥官建战役 → 派发批次 A（自动拉起批次执行者）→ 执行者修复 + 探针 +
    变异击杀 + commit → 副指挥官亲自处理批次 B → 合流 A/B（`merge: batch A/B`）→
    战报 → 审计 PASS（证据 11 条）→ 结案提交 `docs(status): battle ...`。
  - 反作弊实测：篡改一条证据日志后 `battle_audit` 立即 `REJECT / EVIDENCE_TAMPERED`；
    恢复后重新审计 PASS 并结案。
  - 预设健康：`battle_tiers_info` → `battle-commander / battle-lead / battle-worker` 全部 healthy。
- **纯新增变异策略**：`node test/mutation-additive.mjs` → **ALL PASS**（auto 判 `unsuitable`、
  logic 变异击杀并按原字节恢复、显式 revert 记 `ablation-only`、审计阻断项提示改用 logic）。
- **补丁变异**：`node test/mutation-patch.mjs` → **ALL PASS**（inline diff / .patch 文件路径 / `patchFile`
  三种入口击杀并恢复；存活补丁判 weak test；非法补丁与越界路径 fail-closed 且工作区不变；replace+patch 混合 trial）。
- **宽容参数解析**：`node test/lenient-params.mjs` → **ALL PASS**（数组/对象参数接受 JSON 字符串，
  `mutations` / `batches` / `invariants` / `env` 均可解析；非法字符串与错误类型 fail-closed）。
- **终态对账 / 集成合流**：`node test/terminal-recon.mjs` → **ALL PASS**（红基线与终态分列、同 label FAIL→PASS 覆盖、
  最新 FAIL 触发 STALE_PROBE、变异语义锚点、挂账债务 warning、integration+union 合流、封版漂移告警）。
- **同仓库多战役并行**：`node test/multi-campaign.mjs` → **ALL PASS**（两战役独立分支/worktree/证据，
  按 campaign 寻址互不劫持 current，各自 merge/report/audit/seal 均 PASS）。
- **证据质量**：`node test/evidence-quality.mjs` → **ALL PASS**（127/not recognized/banner-only 判
  harness-error、缓存命中不计 PASS、fresh 覆盖、作废保留记录、批次 shell/env/prefix 自动套用、
  logic 变异逐 trial 部分击杀不算 killed、harness-error 基线不计击杀）。
- 故障回归：`node test/regression.mjs` → **ALL PASS**，覆盖两类真实故障：
  - 外部实现写入的 `campaign.json`（stage=sealed、批次无 `worktree` 字段）不再触发 `paths[1] TypeError`；
  - `.battle` 被 WSL 进程锁定（`wslhost.exe`）时，新的 v2 布局仍可创建战役；旧版本会递归删除 `.battle` 而 EPERM。

---

## 8. 已知限制

- **预设是运行时注册的**：插件卸载/未注入时预设消失；新会话才看得到（已运行会话保留旧组合）。
- **主指挥官防火墙是工具级，不是安全沙箱**：它没有 fs/bash 工具，但 `battle_*` 工具本身会写仓库文件；
  不要把不可信提示词交给它。
- **revert 的 `paths` 必须只含实现文件**：若包含测试文件，反向应用会连测试一起移除，结论失真；
  纯新增多文件批次请用 `strategy:"logic"` + `mutations`（`find` 必须在该文件中恰好出现一次）。
- **批次执行者使用独立 battle-worker 预设（0.2.2-rc.5+）**：由 `startActivation({agentPreset:"battle-worker"})`
  启动，不再继承副指挥官工具组合；worker 预设显式挂载 subagent 控制工具，Agent Team 任务工具由 Host 平面提供。
  旧版 DSH teammate 仍会继承派发者组合，此时需要独立预设可用 `mode:"subagent"`。
- **探针默认 shell**：Windows 上默认走系统 shell（cmd）；需要 bash 语义时在 `battle_init` 的批次里
  设 `shell: "bash"`，或单次 `battle_probe(shell:"bash")`。批次也可设 `command_prefix`（如 `chcp 65001>nul &&`）与 `env`。
- **合流失败不自动回滚**：冲突会 `merge --abort`；合流后验收失败会保留 merge commit 并停止，
  由副指挥官显式处理（避免自动 reset 破坏工作区）。
- **审计只核对台账与证据文件**，不判断业务正确性；不变量是否写对，仍取决于主指挥官的架构判断。
- **多战役**：`battle_init` 默认拒绝在有未结案战役时覆盖；`battle_init(force:true)` 可另起新战役，
  之后用 `campaign` 参数并行寻址（完整/短 id）。每个战役的状态、worktree、分支、证据、报告在
  `.battle/campaigns/<id>/` 下各自独立，**init 永不递归删除 `.battle`**（这是 EPERM 的根因修复）。
  同一战役内的并发写没有跨进程锁，需由 lead 串行化同一批次的写操作。
- **外部/旧版 campaign.json 兼容**：缺少 `worktree` 字段的批次会按 `id` 派生路径，不再抛 `paths[1] TypeError`；
  `stage` 为 `sealed/done/archived` 均视为终态。
- **文件被占用（WSL/编辑器/残留进程锁目录）**：初始化不再依赖删除/重命名 `.battle`，因此锁住目录也能建新战役；
  `battle_seal` 清理 worktree 失败只作为 warning 返回，不影响结案。

---

## 9. 设计参照

- 官方文档：`deepseek-ai/deepseek-harness` 的 `docs/subsystems/{tools,subagent,agent-team}.md`、
  `docs/cookbook/adding-a-tool.md`、`docs/upgrade-guide/.../subagent-preset-composition/`。
- 生态参考：`dsh-preset-bridge`（运行时注册预设的可用姿势）、`dsh-super-injector`（注入/热重载）。
