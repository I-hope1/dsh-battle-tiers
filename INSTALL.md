# 安装说明 · dsh-battle-tiers

三层异构多智能体战役插件（DSH / DeepSeek Harness）：主指挥官（盲态）→ 副指挥官（Tech Lead）→
批次执行者（Agent Team 成员 / worktree 隔离），含实证探针、变异检查、合流列车、战报与零信任审计。

## 0. 前置条件

- DSH `0.2.1-rc.x` 或 `0.2.2-rc.x`（本包 `engines.dsh = ">=0.2.1-rc <0.3.0-0"`）
- 版本兼容：0.2.2 移除了 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 子路径，
  0.7.1 起预设会按当前安装自动探测（0.2.1 挂子路径 / 0.2.2 用主入口），两个版本都能 healthy
- **0.2.2-rc.5 兼容**：该版本把 `subagents.startActivation` 改为扁平参数，并移除 Agent Team 的
  `spawnTeammate` / `listMembers` / `drainChildren`。本包 `0.10.4-dsh022rc5.4` 起自动探测新旧 API，
  同时修复 `battle_delegate` / `battle_dispatch` / `battle_release` / `battle_tiers_info`
- 一个 **Git 仓库**（battle 需要 worktree / 分支 / merge；建议基线分支工作区干净）
- 可选：Agent Teams（base 内置）——DSH 0.2.2-rc.5 起成员即具名子代理；根会话开启「Use Agent Teams」时
  自动使用共享任务板，未开启时仍派发具名成员、只是不建任务
- 可选：`dsh-super-injector`（`dev_*` 工具）——本地开发/热重载用；普通安装不需要

## 1. 安装（推荐：DSH 内 install_bundle）

把 `dsh-battle-tiers-0.10.4-dsh022rc5.4.tgz` 放到本机任意路径，然后：

```text
plugin_manager(
  action = "install_bundle",
  target = "<绝对路径>/dsh-battle-tiers-0.10.4-dsh022rc5.4.tgz"
)
```

`plugin_manager` 会把它装进当前 profile（默认 `web`）、执行组合包校验并加入
`dsh.profile.bundles`。若提示 `restart-required`，重启 `dsh web`。

## 2. 安装（CLI 手动）

```bash
# 1) 装进 web profile（pnpm add）
dsh plugin --profile web add "<绝对路径>/dsh-battle-tiers-0.10.4-dsh022rc5.4.tgz"

# 2) 选中组合包：编辑 ~/.dsh/profiles/web/package.json
#    在 dsh.profile.bundles 数组里加入 "@dsh-external/dsh-battle-tiers"

# 3) 重启
dsh web
```

> Windows 下路径用引号包住；`dsh plugin` 的参数会原样传给 pnpm。

## 3. 安装（有 super-injector 时的开发安装）

```bash
mkdir -p ~/dsh-plugins
tar -xzf dsh-battle-tiers-0.10.4-dsh022rc5.4.tgz -C ~/dsh-plugins
# 解压得到 ~/dsh-plugins/package/
```

然后：

```text
dev_install_package(dir = "C:/Users/<you>/dsh-plugins/package")
```

免重启生效；重启后由 profile 的 bundles 正常装配。

## 4. 验证安装

新开一个会话（预设与工具在会话创建时挂载），运行：

```text
battle_tiers_info
```

期望输出：

```text
- battle-commander（主指挥官 · Blind Commander）: healthy · ... · compaction: /compact + 自动压缩
- battle-lead（副指挥官 · Tech Lead）: healthy · ...
- battle-worker（子代理 · Worker）: healthy · ...
工具: battle_init / battle_status / ... / battle_seal
```

然后在**新会话**的预设选择器里选择：

- `主指挥官 · Blind Commander`：说目标，它负责 `battle_init` 与审计；无文件/命令工具（物理信息防火墙）
- `副指挥官 · Tech Lead`：负责派发、取证、合流、战报
- `子代理 · Worker`：一般不手选，由 `battle_dispatch` 自动拉起

## 5. 快速开始

```text
# 主指挥官会话
battle_init(
  goal: "修复 X 并锁定不变量",
  invariants: [{ id: "C1", statement: "..." }],
  entrypoints: [{ id: "EP1", statement: "公开 API /x" }],   // 必填；没有就传 []
  batches: [
    { id: "A", coupling: "low", scope: ["src/x/"],
      acceptance: ["npm test -- x"], invariants: ["C1"], entrypoints: ["EP1"] }
  ]
)
# 再用 battle_delegate 把战役 id 交给 battle-lead（或直接切副指挥官会话继续）
```

主指挥官委派：用 `battle_delegate`（唯一委派入口，固定 `battle-lead` 预设；通用 `subagent` 已从主指挥官预设移除）。

副指挥官流程：`battle_status` → `battle_brief` → `battle_dispatch(spawn:true)`（优先 durable 智能体团队；`reuse:true` 复用）→
`battle_probe` / `battle_mutation` → `battle_merge(integration:true, union_cmd:"...")` →
`battle_report(accepted_debt:[{text:"...", contract_impact:"none"}])` → `battle_audit` → `battle_seal`。
公开入口验证用 `battle_probe(..., entrypoints:["EP1"])` 打标签。

## 6. 卸载 / 升级

```bash
# 卸载：从 profile 移除依赖与 bundles 项
dsh plugin --profile web remove @dsh-external/dsh-battle-tiers
# 编辑 package.json 删除 dsh.profile.bundles 里的对应项，然后重启
```

升级：先按上面卸载旧版，再安装新 tgz（HMR 下不允许原地覆盖已加载版本）。

## 6.5 常见问题：预设显示「加载失败 / never started」

- 0.2.2 上旧版（≤0.7.0）预设会报
  `@deepseek-ai/dsh-tool-subagent-control/list-agents: never started`——该子路径在 0.2.2 被移除。
  安装 0.7.1+ 即可（预设按版本自适应）。
- 0.2.2-rc.5 上旧版（≤0.10.3）调用 `battle_delegate` 会报
  `Cannot read properties of undefined (reading 'id')`（嵌套 `request` 参数已废弃），
  `battle_tiers_info` 会报 `team.listMembers is not a function`。安装 `0.10.4-dsh022rc5.4` 即可。
- 修完后**重载插件或重启 `dsh web`，并新开一个会话**：预设组合在会话创建时挂载，旧会话保留旧组合。
- 仍然失败时看 `battle_tiers_info`：healthy / BROKEN 会直接给出缺失行。

## 7. 已知限制

- **Agent Team 成员=具名子代理（DSH 0.2.2-rc.5+）**：无固定 roster 名额（容量由
  `subagents.maxActiveSubagents` 控制）。用 `battle_dispatch(reuse:true)` 复用 inactive 成员；
  `battle_release` 只能 `Activation.dispose()` 本宿主进程内经 `startActivation` 创建的成员，
  重启/冷恢复过的成员没有句柄（DSH 已移除 `drainChildren`），随根会话关闭释放。
- 批次执行者使用独立 **battle-worker** 预设（0.2.2-rc.5+），不再继承副指挥官工具组合；
  worker 预设显式挂载 subagent 控制工具（Agent Team 任务工具由 Host 平面提供）。旧版 DSH 仍继承派发者组合，
  需要独立预设时用 `mode:"subagent"`。
- **worker 物理门禁是 best-effort**：cwd 在 `.battle/worktrees/` 内会拒绝 lead 工具；新版 preset spawn
  会把 cwd 明确设为该批次 worktree，门禁有效；旧版 teammate 继承 lead 的 cwd（主仓库），仅靠提示词与共享任务约束。
- **PR 流程**：当前 `battle_merge` 面向本地基线合流；GitHub PR 流程（集成分支 + 远端 CI + 主干干净）
  尚未内置 `pr_mode`，需要人工在集成分支上 push/开 PR。
- 所有 `battle_*` 工具只在 Host 侧注册：没有 UI 面板；Web 的「智能体团队」面板可看成员与共享任务。
- 同一战役内：证据为独立 item 文件（并发写不丢记录），`campaign.json` 有跨进程锁；但两个会话同时改同一批次状态仍按后写者生效，lead 应串行操作。不同战役/仓库互不影响。
- 探针环境：Windows 默认 cmd；需要 bash 语义时在 `battle_init` 批次里设 `shell:"bash"`，
  Java/Gradle 项目可加 `command_prefix` 与 `env`（见 README）。

## 7.0 小技巧：id 列表可写逗号字符串

`invariants` / `entrypoints` 参数接受 `"C5,C6"`、`"EP1,EP2"` 这种逗号分隔字符串（也接受中文逗号/分号）；
`battle_init` 批次、`battle_probe`、`battle_mutation`、`battle_merge(union_invariants)`、`accepted_debt` 都适用。

## 7.1 升级到 0.10.0：需求覆盖门禁

- 新战役（contract v2）**必须**在 `battle_init` 显式传 `entrypoints`（无公开入口传 []），并把每个不变量/公开入口分配到批次；
  否则 init 直接拒绝。审计新增 `INVARIANT_UNASSIGNED / ENTRYPOINT_UNASSIGNED / ENTRYPOINT_UNVERIFIED /
  DEBT_UNCLASSIFIED / DEBT_VIOLATES_CONTRACT` 阻断项。
- 公开入口验证：`battle_probe(..., entrypoints:["EP1"])` 的通过探针才算验证。
- 挂账债务改成对象：`{text, contract_impact:"none"|"violates", invariants?, entrypoints?}`；
  触及不变量/入口、违约措辞或 violates 会被阻断。旧版字符串债务可用
  `battle_report(accepted_debt:[...], replace_accepted_debt:true)` 迁移。
- 旧战役（0.10.0 之前创建，contract v1）**不追溯阻断公开入口**（只发 legacy 警告）；不变量未分配、
  旧债务里的契约引用/违约措辞仍会阻断。建议新战役重新 `battle_init` 建立 v2 契约。

## 8. 文件清单

```text
dsh-battle-tiers-0.10.4-dsh022rc5.4.tgz   # 本安装包（npm tarball）
INSTALL.md                   # 本文件
SHA256SUMS                   # 校验和
```
