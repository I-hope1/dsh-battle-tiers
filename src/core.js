/**
 * dsh-battle-tiers 核心引擎。
 *
 * 与 DSH 服务解耦的纯 Node 实现：战役状态机、Git worktree 隔离、
 * 实证探针台账、变异检查（反假阳性）、梯队合流、战报压缩与零信任审计。
 * 这样既便于单测，也便于被其他宿主复用。
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** 仓库内的战役状态目录（由 .git/info/exclude 排除，不污染工作区）。 */
export const STATE_DIR = '.battle'
/** 结案战报所在的受版本控制目录（对应流程图里的 docs(status)）。 */
export const DOCS_DIR = 'docs(status)'
/** 单个命令捕获的 stdout/stderr 上限（哈希始终覆盖完整输出）。 */
const CAPTURE_CAP_BYTES = 4 * 1024 * 1024
/** 探针默认超时。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 600_000

// ───────────────────────────────────────────────────────────────
// 基础工具
// ───────────────────────────────────────────────────────────────

const nowIso = () => new Date().toISOString()

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

const shortSha = (value) => (typeof value === 'string' ? value.slice(0, 12) : '')

const tailText = (text, max = 400) => {
  const value = String(text ?? '')
  return value.length <= max ? value : `…${value.slice(-max)}`
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

function assertNonEmpty(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} 不能为空`)
  }
  return value.trim()
}

const locks = new Map()
/** 同一进程内串行化对同一战役文件的读改写。 */
function withLock(key, fn) {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  locks.set(key, run.then(() => undefined, () => undefined))
  return run
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    try { rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
  }
}

function makeId(prefix = 'ev') {
  const stamp = nowIso().replace(/[-:T]/g, '').slice(0, 14)
  return `${prefix}-${stamp}-${randomBytes(2).toString('hex')}`
}

function sanitizeId(id) {
  const value = String(id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return value || 'x'
}

function killTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGKILL')
    }
  } catch { /* 忽略 */ }
}

/**
 * 启动一个进程并捕获输出。总是 resolve（spawn 失败以 code=-1 / spawnError 表达）。
 * @param {string} file
 * @param {string[]} args
 * @param {{cwd?: string, shell?: boolean, input?: string, timeoutMs?: number, signal?: AbortSignal, env?: Record<string,string>}} options
 */
function spawnCapture(file, args, options = {}) {
  const { cwd = process.cwd(), timeoutMs = 120_000, signal, input, env } = options
  return new Promise((resolvePromise) => {
    const started = Date.now()
    let child
    try {
      child = spawn(file, args, {
        cwd,
        env: { ...process.env, ...(env ?? {}) },
        shell: options.shell === true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolvePromise({
        code: -1, stdout: '', stderr: messageOf(error), stdoutSha: sha256(''), stderrSha: sha256(''),
        stdoutBytes: 0, stderrBytes: 0, timedOut: false, aborted: false, durationMs: 0,
        spawnError: messageOf(error),
      })
      return
    }

    const stdoutHash = createHash('sha256')
    const stderrHash = createHash('sha256')
    const stdoutChunks = []
    const stderrChunks = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let timedOut = false
    let aborted = false

    child.stdout?.on('data', (chunk) => {
      stdoutHash.update(chunk)
      stdoutBytes += chunk.length
      if (stdoutBytes <= CAPTURE_CAP_BYTES) stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderrHash.update(chunk)
      stderrBytes += chunk.length
      if (stderrBytes <= CAPTURE_CAP_BYTES) stderrChunks.push(chunk)
    })

    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; killTree(child) }, timeoutMs)
      : null
    const onAbort = () => { aborted = true; killTree(child) }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const settle = (code, spawnError) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        stdoutSha: stdoutHash.digest('hex'),
        stderrSha: stderrHash.digest('hex'),
        stdoutBytes,
        stderrBytes,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        ...(spawnError ? { spawnError } : {}),
      })
    }

    child.on('error', (error) => settle(-1, messageOf(error)))
    child.on('close', (code) => settle(code ?? -1))
    if (input === undefined) child.stdin?.end()
    else child.stdin?.end(input)
  })
}

/**
 * 执行一条命令（探针/验收）。shell 为空时交给系统 shell（Windows 为 cmd，POSIX 为 sh）。
 * @param {string} command
 * @param {{cwd?: string, shell?: string, timeoutMs?: number, signal?: AbortSignal}} options
 */
export async function runCommand(command, options = {}) {
  const shell = options.shell ?? ''
  if (shell === 'bash' || shell === 'sh') {
    return spawnCapture(shell, ['-lc', command], { ...options, shell: false })
  }
  if (shell === 'pwsh' || shell === 'powershell') {
    return spawnCapture(shell, ['-NoProfile', '-NonInteractive', '-Command', command], { ...options, shell: false })
  }
  if (shell === 'cmd') {
    return spawnCapture(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], { ...options, shell: false })
  }
  return spawnCapture(command, [], { ...options, shell: true })
}

/** 直接执行 git（不经 shell，参数数组安全）。 */
export async function runGit(cwd, args, options = {}) {
  return spawnCapture('git', args, { cwd, timeoutMs: 120_000, ...options })
}

async function gitOut(cwd, args, options = {}) {
  const result = await runGit(cwd, args, options)
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} 失败: ${(result.stderr || result.stdout || '').trim() || `exit ${result.code}`}`)
  }
  return result.stdout.trim()
}

async function gitOk(cwd, args, options = {}) {
  const result = await runGit(cwd, args, options)
  return result.code === 0
}

// ───────────────────────────────────────────────────────────────
// 仓库与路径
// ───────────────────────────────────────────────────────────────

/** 解析 Git 仓库根目录。 */
export async function findRepoRoot(dir) {
  const start = resolve(dir || process.cwd())
  const result = await runGit(start, ['rev-parse', '--show-toplevel'])
  if (result.code !== 0) {
    throw new Error(`不是 git 仓库: ${start}（先 git init，或用 repo 参数指向仓库根）`)
  }
  return resolve(result.stdout.trim())
}

/**
 * 定位“持有战役状态”的仓库根。
 *
 * 从 worktree 里调用时，git 的 toplevel 是 worktree 自身，而 .battle/ 状态在主仓库。
 * 因此依次尝试：自身 → git-common-dir 的主仓库 → 向上若干级目录。
 */
export async function findCampaignRepo(dir) {
  const root = await findRepoRoot(dir)
  const hasCampaign = (candidate) => existsSync(join(candidate, STATE_DIR, 'current.json'))
    || existsSync(join(candidate, STATE_DIR, 'campaign.json'))
  if (hasCampaign(root)) return root
  try {
    const common = await gitOut(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const mainRoot = resolve(dirname(common))
    if (hasCampaign(mainRoot)) return mainRoot
  } catch { /* 非 worktree 或旧版 git */ }
  let current = root
  for (let depth = 0; depth < 8; depth += 1) {
    const parent = dirname(current)
    if (parent === current) break
    if (hasCampaign(parent)) return parent
    current = parent
  }
  throw new Error(`未找到战役：${root}（含 git-common-dir 与上级目录）下都没有 ${STATE_DIR}/campaign.json；先在主仓库执行 battle_init`)
}

/** 当前分支；detached HEAD 返回 null。 */
export async function currentBranch(repo) {
  const result = await runGit(repo, ['symbolic-ref', '--short', 'HEAD'])
  return result.code === 0 ? result.stdout.trim() : null
}

function stateDir(repo) {
  return join(repo, STATE_DIR)
}

function pointerFile(repo) {
  return join(stateDir(repo), 'current.json')
}

/** 战役自己的状态目录：v2 为 .battle/campaigns/<id>，兼容 v1 旧战役（直接 .battle）。 */
function campaignStateDir(repo, campaign) {
  const relative = typeof campaign?.stateDir === 'string' && campaign.stateDir.trim() ? campaign.stateDir : STATE_DIR
  return resolve(repo, relative)
}

function campaignFile(repo, campaign) {
  return join(campaignStateDir(repo, campaign), 'campaign.json')
}

function evidenceFile(repo, campaign) {
  return join(campaignStateDir(repo, campaign), 'evidence', 'index.json')
}

function worktreesDir(repo) {
  return join(stateDir(repo), 'worktrees')
}

function briefsDir(repo, campaign) {
  return join(campaignStateDir(repo, campaign), 'briefs')
}

/** 终态阶段：允许在其之上开启新战役（旧状态原样保留，永不递归删除 .battle）。 */
const TERMINAL_STAGES = new Set(['done', 'sealed', 'archived'])
const isTerminalStage = (stage) => TERMINAL_STAGES.has(String(stage ?? ''))

function worktreePath(repo, batch) {
  if (!batch || typeof batch !== 'object') throw new Error('批次数据损坏：batch 不是对象')
  const relative = typeof batch.worktree === 'string' && batch.worktree.trim()
    ? batch.worktree
    : join(STATE_DIR, 'worktrees', sanitizeId(batch.id))
  return resolve(repo, relative)
}

/**
 * 兼容旧版/外部写入的 campaign.json：补齐默认字段。
 * 这是 paths[1] TypeError 的根因修复——绝不能让 undefined 进入 path.resolve。
 */
function normalizeCampaign(campaign, repo) {
  if (!campaign || typeof campaign !== 'object') throw new Error('campaign.json 内容损坏')
  campaign.repoRoot = repo
  campaign.schema = campaign.schema ?? 'dsh-battle-tiers/1'
  campaign.stateDir = typeof campaign.stateDir === 'string' && campaign.stateDir.trim() ? campaign.stateDir : STATE_DIR
  campaign.invariants = Array.isArray(campaign.invariants) ? campaign.invariants : []
  campaign.batches = (Array.isArray(campaign.batches) ? campaign.batches : []).map((batch) => ({
    id: String(batch?.id ?? '?'),
    title: String(batch?.title ?? batch?.id ?? '?'),
    coupling: batch?.coupling === 'high' ? 'high' : 'low',
    scope: Array.isArray(batch?.scope) ? batch.scope : [],
    acceptance: Array.isArray(batch?.acceptance) ? batch.acceptance : [],
    invariants: Array.isArray(batch?.invariants) ? batch.invariants : [],
    requireMutation: batch?.requireMutation !== false,
    status: batch?.status ?? 'planned',
    branch: typeof batch?.branch === 'string' && batch.branch ? batch.branch : `agent/batch-${sanitizeId(batch?.id)}`,
    worktree: typeof batch?.worktree === 'string' && batch.worktree.trim()
      ? batch.worktree
      : join(STATE_DIR, 'worktrees', sanitizeId(batch?.id)),
    baseCommit: batch?.baseCommit ?? campaign.baseCommit,
    dispatchedAt: batch?.dispatchedAt ?? null,
    mergedAt: batch?.mergedAt ?? null,
    mergeCommit: batch?.mergeCommit ?? null,
    spawnChildId: batch?.spawnChildId ?? null,
    briefPath: batch?.briefPath ?? null,
  }))
  campaign.stage = campaign.stage ?? 'planned'
  campaign.baseBranch = campaign.baseBranch ?? '(unknown)'
  campaign.baseCommit = campaign.baseCommit ?? 'HEAD'
  return campaign
}

/** 把 .battle/ 写进 .git/info/exclude，避免状态目录污染 git status。 */
async function ensureExclude(repo) {
  try {
    const gitDirText = await gitOut(repo, ['rev-parse', '--git-dir'])
    const gitDir = isAbsolute(gitDirText) ? gitDirText : join(repo, gitDirText)
    const exclude = join(gitDir, 'info', 'exclude')
    mkdirSync(dirname(exclude), { recursive: true })
    const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
    const lines = current.split(/\r?\n/)
    if (!lines.includes('.battle/')) {
      writeFileSync(exclude, `${current}${current && !current.endsWith('\n') ? '\n' : ''}# dsh-battle-tiers\n.battle/\n`, 'utf8')
    }
  } catch { /* exclude 失败不阻断战役 */ }
}

// ───────────────────────────────────────────────────────────────
// 战役状态
// ───────────────────────────────────────────────────────────────

/** 读取当前战役；不存在时抛错。支持 v2 current.json 指针与 v1 旧布局。 */
export function loadCampaign(repo) {
  const pointer = readJson(pointerFile(repo), null)
  if (pointer && typeof pointer.stateDir === 'string' && pointer.stateDir) {
    const file = join(resolve(repo, pointer.stateDir), 'campaign.json')
    if (existsSync(file)) return normalizeCampaign(JSON.parse(readFileSync(file, 'utf8')), repo)
  }
  const legacy = join(stateDir(repo), 'campaign.json')
  if (existsSync(legacy)) return normalizeCampaign(JSON.parse(readFileSync(legacy, 'utf8')), repo)
  throw new Error('未找到战役：先在仓库根目录调用 battle_init 建立战役')
}

/** 保存战役（原子写 + 进程内串行），并维护 current.json 指针。 */
export async function saveCampaign(repo, campaign) {
  const file = campaignFile(repo, campaign)
  await withLock(file, async () => {
    normalizeCampaign(campaign, repo)
    campaign.updatedAt = nowIso()
    writeJsonAtomic(file, campaign)
  })
  writeJsonAtomic(pointerFile(repo), { id: campaign.id, stateDir: campaign.stateDir, updatedAt: nowIso() })
  return campaign
}

function findBatch(campaign, id) {
  const wanted = String(id ?? '').trim().toLowerCase()
  const batch = campaign.batches.find((item) => item.id === id)
    ?? campaign.batches.find((item) => item.id.toLowerCase() === wanted)
  if (!batch) {
    throw new Error(`批次不存在: ${id}（可用批次: ${campaign.batches.map((b) => b.id).join(', ')}）`)
  }
  return batch
}

/**
 * 清理战役登记的 worktree（不删分支，保留审计轨迹）。
 * 单个 worktree 清理失败（Windows 上被 WSL/编辑器/残留进程占用、路径残留等）只记录、不抛错，
 * 保证 battle_seal 不会因为清理失败而整体报错。
 * @returns {Promise<{removed: string[], failures: string[]}>}
 */
export async function cleanupWorktrees(repo, campaign) {
  const removed = []
  const failures = []
  for (const batch of campaign?.batches ?? []) {
    let path
    try {
      path = worktreePath(repo, batch)
    } catch (error) {
      failures.push(`${batch?.id ?? '?'}: ${messageOf(error)}`)
      continue
    }
    if (!existsSync(path)) continue
    try {
      const result = await runGit(repo, ['worktree', 'remove', '--force', path], { timeoutMs: 60_000 })
      if (result.code === 0) removed.push(batch.id)
      else failures.push(`${batch.id}: ${(result.stderr || result.stdout || '').trim().slice(0, 200) || `exit ${result.code}`}`)
    } catch (error) {
      failures.push(`${batch.id}: ${messageOf(error)}`)
    }
  }
  try { await runGit(repo, ['worktree', 'prune'], { timeoutMs: 60_000 }) } catch { /* 忽略 */ }
  return { removed, failures }
}

/**
 * 建立新战役。
 * @param {string} repo 仓库根
 * @param {{goal: string, invariants?: Array<{id: string, statement: string}>, batches: Array<any>, baseBranch?: string}} input
 */
export async function initCampaign(repo, input) {
  const goal = assertNonEmpty(input.goal, 'goal')
  const invariantsRaw = Array.isArray(input.invariants) ? input.invariants : []
  const invariantIds = new Set()
  const invariants = invariantsRaw.map((item) => {
    const id = assertNonEmpty(item?.id, 'invariants[].id')
    if (invariantIds.has(id)) throw new Error(`不变量 id 重复: ${id}`)
    invariantIds.add(id)
    return { id, statement: assertNonEmpty(item?.statement, `不变量 ${id} 的 statement`) }
  })
  const batchesRaw = Array.isArray(input.batches) ? input.batches : []
  if (batchesRaw.length === 0) throw new Error('batches 至少需要一个批次')

  let previous = null
  try { previous = loadCampaign(repo) } catch { /* 还没有战役 */ }
  if (previous && !isTerminalStage(previous.stage) && input.force !== true) {
    throw new Error(`仓库已有进行中的战役 ${previous.id}（阶段 ${previous.stage}）；先 battle_seal 结案，或 battle_init(force=true) 另起新战役（旧状态保留在 ${STATE_DIR}/ 中）`)
  }

  const campaignId = makeId('battle')
  const shortId = campaignId.replace(/^battle-/, '')
  const baseBranch = (input.baseBranch && String(input.baseBranch).trim()) || (await currentBranch(repo))
  if (!baseBranch) throw new Error('当前处于 detached HEAD，请传入 base_branch 指定基线分支')
  const baseCommit = await gitOut(repo, ['rev-parse', baseBranch])

  const refResult = await runGit(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/'])
  const existingBranches = new Set(
    refResult.code === 0 ? refResult.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [],
  )

  const batchIds = new Set()
  const branchNames = new Set()
  const batches = batchesRaw.map((item) => {
    const id = assertNonEmpty(item?.id, 'batches[].id')
    if (batchIds.has(id)) throw new Error(`批次 id 重复: ${id}`)
    batchIds.add(id)
    const slug = sanitizeId(id)
    let branch = `agent/batch-${slug}`
    if (existingBranches.has(branch)) branch = `agent/batch-${slug}-${shortId}`
    if (branchNames.has(branch)) throw new Error(`批次 id 规范化后冲突: ${id}`)
    branchNames.add(branch)
    const acceptance = (Array.isArray(item.acceptance) ? item.acceptance : [])
      .map((cmd) => String(cmd ?? '').trim())
      .filter(Boolean)
    if (acceptance.length === 0) throw new Error(`批次 ${id} 至少需要一条 acceptance 验收命令`)
    const batchInvariants = (Array.isArray(item.invariants) ? item.invariants : []).map(String)
    for (const ref of batchInvariants) {
      if (!invariantIds.has(ref)) throw new Error(`批次 ${id} 引用了不存在的不变量: ${ref}`)
    }
    return {
      id,
      title: String(item.title ?? id).trim() || id,
      coupling: item.coupling === 'high' ? 'high' : 'low',
      scope: (Array.isArray(item.scope) ? item.scope : []).map((s) => String(s).trim()).filter(Boolean),
      acceptance,
      invariants: batchInvariants,
      requireMutation: item.requireMutation !== false && item.require_mutation !== false,
      status: 'planned',
      branch,
      worktree: join(STATE_DIR, 'worktrees', shortId, slug),
      baseCommit,
      dispatchedAt: null,
      mergedAt: null,
      mergeCommit: null,
      spawnChildId: null,
      briefPath: null,
    }
  })

  const campaign = {
    id: campaignId,
    schema: 'dsh-battle-tiers/2',
    stateDir: join(STATE_DIR, 'campaigns', campaignId),
    goal,
    invariants,
    batches,
    baseBranch,
    baseCommit,
    repoRoot: repo,
    stage: 'planned',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    reportPath: null,
    sealCommit: null,
  }
  await ensureExclude(repo)
  mkdirSync(join(campaignStateDir(repo, campaign), 'evidence', 'logs'), { recursive: true })
  mkdirSync(briefsDir(repo, campaign), { recursive: true })
  mkdirSync(worktreesDir(repo), { recursive: true })
  await saveCampaign(repo, campaign)
  return campaign
}

// ───────────────────────────────────────────────────────────────
// 战报/摘要（给模型看的压缩视图）
// ───────────────────────────────────────────────────────────────

export function campaignSummary(repo, campaign) {
  const index = readJson(evidenceFile(repo, campaign), [])
  const lines = [
    `# 战役 ${campaign.id}`,
    `- 目标: ${campaign.goal}`,
    `- 阶段: ${campaign.stage}`,
    `- 基线: ${campaign.baseBranch} @ ${shortSha(campaign.baseCommit)}`,
    `- 不变量: ${campaign.invariants.length ? campaign.invariants.map((i) => i.id).join(', ') : '(未声明)'}`,
    '',
    '| 批次 | 耦合 | 状态 | 分支 | 验收 | 探针 | 变异击杀 | 子代理 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const batch of campaign.batches) {
    const records = index.filter((record) => record.batch === batch.id)
    const probes = records.filter((record) => record.kind === 'probe' || record.kind === 'acceptance')
    const mutations = records.filter((record) => record.kind === 'mutation')
    const pass = probes.filter(isPositiveEvidence).length
    const killed = mutations.filter((record) => record.killed).length
    lines.push(
      `| ${batch.id} | ${batch.coupling} | ${batch.status} | ${batch.branch} | ${batch.acceptance.length} | ${pass}/${probes.length} | ${killed}/${mutations.length} | ${batch.spawnChildId ? shortSha(batch.spawnChildId) : '-'} |`,
    )
  }
  const gaps = campaignGaps(campaign, index)
  lines.push('', `## 缺口 (${gaps.length})`)
  lines.push(...(gaps.length ? gaps.map((gap) => `- ${gap}`) : ['- 无']))
  return lines.join('\n')
}

/** 只有“期望成功且确实成功”的探针才算正证据；expect_exit 非 0 的探针只用于记录失败现场。 */
function isPositiveEvidence(record) {
  return record.pass === true && (record.expectExit ?? 0) === 0
}

/** 有效击杀：必须真的 killed，且不能是“纯新增批次的 revert”（那只是缺文件/编译失败）。 */
function isValidKill(record) {
  return record?.killed === true && !(record.additiveOnly === true && record.strategy === 'revert')
}

function campaignGaps(campaign, index) {
  const gaps = []
  const covered = new Set()
  for (const record of index) {
    if (isPositiveEvidence(record) && Array.isArray(record.invariants)) record.invariants.forEach((id) => covered.add(id))
  }
  for (const batch of campaign.batches) {
    const records = index.filter((record) => record.batch === batch.id)
    const probes = records.filter((record) => record.kind === 'probe' || record.kind === 'acceptance')
    const mutations = records.filter((record) => record.kind === 'mutation')
    if (batch.status !== 'merged' && campaign.stage !== 'done') gaps.push(`批次 ${batch.id} 尚未合流（状态 ${batch.status}）`)
    if (!probes.some(isPositiveEvidence)) gaps.push(`批次 ${batch.id} 缺少通过的实证探针`)
    if (batch.requireMutation && !mutations.some(isValidKill)) gaps.push(`批次 ${batch.id} 缺少可击杀的变异检查（纯新增批次请用 logic 变异）`)
  }
  for (const invariant of campaign.invariants) {
    if (!covered.has(invariant.id)) gaps.push(`不变量 ${invariant.id} 无任何通过证据覆盖`)
  }
  return gaps
}

// ───────────────────────────────────────────────────────────────
// 战术指令包（BRIEF）
// ───────────────────────────────────────────────────────────────

/** 生成某批次的战术指令包 markdown。 */
export function buildBrief(repo, campaign, batch) {
  const path = worktreePath(repo, batch)
  const invariants = campaign.invariants.filter((item) => batch.invariants.includes(item.id))
  const lines = [
    `# 战术指令包 · 战役 ${campaign.id} · 批次 ${batch.id}`,
    '',
    `- 战役目标: ${campaign.goal}`,
    `- 战役仓库（主仓库，标注 --repo 用）: ${repo}`,
    `- 批次标题: ${batch.title}`,
    `- 隔离工作目录: \`${path}\``,
    `- 隔离分支: \`${batch.branch}\`（基线 \`${campaign.baseBranch}@${shortSha(batch.baseCommit ?? campaign.baseCommit)}\`）`,
    `- 耦合等级: ${batch.coupling}`,
    '',
    '## 1. 批次边界（写作用域）',
    batch.scope.length
      ? batch.scope.map((scope) => `- 允许修改: \`${scope}\``).join('\n')
      : '- 未限定文件范围；仍禁止改动本批次无关模块与其他 worktree。',
    '- 禁止: 切换/合并分支、修改主仓库、触碰其他 agent/batch-* 分支、把 .battle/ 提交进版本库。',
    '',
    '## 2. 必须锁定的不变量（Invariants）',
    invariants.length
      ? invariants.map((item) => `- **${item.id}**: ${item.statement}`).join('\n')
      : '- 本批次无专属不变量；仍不得破坏战役级不变量。',
    '',
    '## 3. 验收标准（必须真实执行）',
    ...batch.acceptance.map((cmd) => `- \`${cmd}\``),
    '',
    '## 4. 实证要求（Anti-Hallucination）',
    '- 每个修复至少一条 `battle_probe` 证据：记录真实退出码、stdout/stderr 哈希与 git HEAD；不得编造。',
    batch.requireMutation
      ? [
        '- 必须执行 `battle_mutation`，按变更形态选策略：',
        '  - **修改既有实现** → 默认策略（revert）：`paths` 只填【实现文件】（不要含测试文件），证明反向移除修复后测试失败。',
        '  - **纯新增多个文件**（没有既有实现被修改）→ 用 logic 变异：`strategy:"logic"`, `mutations:[{path, find, replace}]`，',
        '    在新增实现里做确定性小改写（如 `return a + b` → `return a - b`），测试必须失败。',
        '    不要用 revert：删除新增文件只会造成“缺文件/依赖缺失”的编译失败，不能证明测试覆盖新逻辑（工具会判 unsuitable）。',
        '  - 若确实没有可执行测试覆盖（纯文档/配置/脚手架），在 `battle_init` 设 `require_mutation:false`，并在战报写明理由。',
      ].join('\n')
      : '- 本批次声明 `require_mutation:false`：请在战报中说明为什么不需要变异检查。',
    '- 探针失败必须如实记录；修复后重新 probe，不要覆盖旧证据。',
    '',
    '## 5. 提交规范',
    '- 原子化 Conventional Commits：`fix(<scope>): ...` / `test(<scope>): ...` / `docs(status): ...`。',
    '- 一个逻辑修复一个 commit；不要 `git add -A` 夹带无关文件。',
    '',
    '## 6. 完成后汇报格式（≤ 15 行，禁止贴大段源码/日志）',
    '- 改动文件清单；commit 列表；每条 acceptance 的退出码；变异检查结论（killed / weak）；遗留风险与边界。',
  ]
  return lines.join('\n')
}

/** 写入战术指令包并返回绝对路径。 */
export function writeBrief(repo, campaign, batch) {
  mkdirSync(briefsDir(repo, campaign), { recursive: true })
  const file = join(briefsDir(repo, campaign), `${sanitizeId(batch.id)}.md`)
  const content = buildBrief(repo, campaign, batch)
  writeFileSync(file, `${content}\n`, 'utf8')
  batch.briefPath = relative(repo, file)
  return file
}

// ───────────────────────────────────────────────────────────────
// 派发（Git worktree 隔离）
// ───────────────────────────────────────────────────────────────

/**
 * 为批次准备隔离 worktree，并写入战术指令包。
 * @returns {Promise<Array<{batchId: string, ok: boolean, branch?: string, worktree?: string, briefPath?: string, error?: string}>>}
 */
export async function dispatchBatches(repo, campaign, batchIds, options = {}) {
  const ids = batchIds?.length
    ? batchIds
    : campaign.batches.filter((batch) => batch.status === 'planned').map((batch) => batch.id)
  if (!ids.length) throw new Error('没有待派发批次：传入 batch/batches，或先 battle_init')
  const results = []
  for (const id of ids) {
    const batch = findBatch(campaign, id)
    const path = worktreePath(repo, batch)
    try {
      const inside = existsSync(path)
        ? (await runGit(path, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true'
        : false
      if (!inside) {
        if (existsSync(path)) {
          try {
            rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
          } catch (error) {
            throw new Error(`残留路径无法删除（可能被进程占用）: ${path} — ${messageOf(error)}`)
          }
        }
        const branchExists = await gitOk(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${batch.branch}`])
        if (options.base) {
          const baseCommit = await gitOut(repo, ['rev-parse', options.base])
          batch.baseCommit = baseCommit
        }
        if (branchExists) {
          await gitOut(repo, ['worktree', 'add', path, batch.branch])
        } else {
          await gitOut(repo, ['worktree', 'add', '-b', batch.branch, path, batch.baseCommit ?? campaign.baseCommit])
        }
      }
      const briefPath = writeBrief(repo, campaign, batch)
      batch.status = 'dispatched'
      batch.dispatchedAt = nowIso()
      batch.briefPath = relative(repo, briefPath)
      results.push({ batchId: id, ok: true, branch: batch.branch, worktree: path, briefPath })
    } catch (error) {
      results.push({ batchId: id, ok: false, error: messageOf(error) })
    }
  }
  await saveCampaign(repo, campaign)
  return results
}

// ───────────────────────────────────────────────────────────────
// 证据台账
// ───────────────────────────────────────────────────────────────

export function readEvidence(repo, campaign) {
  return readJson(evidenceFile(repo, campaign), [])
}

function logTextFor(record, run) {
  return [
    `# evidence ${record.id}`,
    `kind: ${record.kind}`,
    `batch: ${record.batch ?? '-'}`,
    `label: ${record.label ?? '-'}`,
    `cwd: ${record.cwd}`,
    `cmd: ${record.cmd}`,
    `exit: ${run.code} | timedOut: ${run.timedOut} | aborted: ${run.aborted} | durationMs: ${run.durationMs}`,
    `gitHead: ${record.gitHead ?? '-'} | branch: ${record.branch ?? '-'}`,
    `stdoutSha256: ${run.stdoutSha}`,
    `stderrSha256: ${run.stderrSha}`,
    '',
    '--- stdout ---',
    run.stdout,
    '',
    '--- stderr ---',
    run.stderr,
    '',
  ].join('\n')
}

async function appendEvidence(repo, campaign, record, run) {
  const file = evidenceFile(repo, campaign)
  const logsDir = join(campaignStateDir(repo, campaign), 'evidence', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const logFile = join(logsDir, `${record.id}.log`)
  const logText = run ? logTextFor(record, run) : `# evidence ${record.id}\n(no command)\n`
  writeFileSync(logFile, logText, 'utf8')
  record.logPath = relative(repo, logFile).replaceAll('\\', '/')
  record.logSha256 = sha256(logText)
  await withLock(file, async () => {
    const index = readJson(file, [])
    index.push(record)
    writeJsonAtomic(file, index)
  })
  return record
}

/** 台账里日志文件的完整性校验结果。 */
function verifyEvidenceIntegrity(repo, campaign) {
  const index = readEvidence(repo, campaign)
  const broken = []
  for (const record of index) {
    if (!record.logPath) continue
    const file = resolve(repo, record.logPath)
    if (!existsSync(file)) {
      broken.push(`${record.id}: 日志文件缺失 (${record.logPath})`)
      continue
    }
    const actual = sha256(readFileSync(file, 'utf8'))
    if (actual !== record.logSha256) broken.push(`${record.id}: 日志哈希不匹配（证据被篡改）`)
  }
  return { total: index.length, broken }
}

// ───────────────────────────────────────────────────────────────
// 实证探针
// ───────────────────────────────────────────────────────────────

/**
 * 运行一次实证探针并把结果记入台账。
 * @param {{cmd: string, cwd?: string, batch?: string, label?: string, invariants?: string[], expectExit?: number, timeoutMs?: number, shell?: string, signal?: AbortSignal}} input
 */
export async function runProbe(repo, campaign, input) {
  const batch = input.batch ? findBatch(campaign, input.batch) : null
  const cwd = input.cwd
    ? (isAbsolute(input.cwd) ? input.cwd : resolve(repo, input.cwd))
    : batch
      ? worktreePath(repo, batch)
      : repo
  if (!existsSync(cwd)) throw new Error(`探针工作目录不存在: ${cwd}`)
  const cmd = assertNonEmpty(input.cmd, 'cmd')
  const expectExit = Number.isInteger(input.expectExit) ? input.expectExit : 0
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS

  const headResult = await runGit(cwd, ['rev-parse', '--short', 'HEAD'])
  const branchResult = await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'])
  const diffResult = await runGit(cwd, ['diff', 'HEAD', '--binary'])
  const statusResult = await runGit(cwd, ['status', '--porcelain'])
  const run = await runCommand(cmd, { cwd, shell: input.shell, timeoutMs, signal: input.signal })
  const pass = run.code === expectExit && !run.timedOut && !run.aborted
  const record = {
    id: makeId('ev'),
    kind: 'probe',
    batch: input.batch ?? null,
    label: input.label ?? null,
    invariants: Array.isArray(input.invariants) ? input.invariants : [],
    cmd,
    cwd,
    expectExit,
    exitCode: run.code,
    pass,
    timedOut: run.timedOut,
    aborted: run.aborted,
    durationMs: run.durationMs,
    stdoutSha256: run.stdoutSha,
    stderrSha256: run.stderrSha,
    stdoutBytes: run.stdoutBytes,
    stderrBytes: run.stderrBytes,
    stdoutTail: tailText(run.stdout, 400),
    stderrTail: tailText(run.stderr, 400),
    gitHead: headResult.code === 0 ? headResult.stdout.trim() : null,
    branch: branchResult.code === 0 ? branchResult.stdout.trim() : null,
    uncommittedSha256: diffResult.code === 0 ? sha256(diffResult.stdout) : null,
    statusSha256: statusResult.code === 0 ? sha256(statusResult.stdout) : null,
    createdAt: nowIso(),
  }
  await appendEvidence(repo, campaign, record, run)
  return { record, run }
}

/** 渲染一条探针证据的压缩文本（不返回原始日志）。 */
export function probeText(record) {
  const lines = [
    `证据 ${record.id} · ${record.label ?? '探针'} · 批次 ${record.batch ?? '-'}`,
    `- 命令: \`${record.cmd}\``,
    `- 退出码: ${record.exitCode}（期望 ${record.expectExit}）→ ${record.pass ? 'PASS' : 'FAIL'}${record.timedOut ? ' · 超时' : ''} · ${(record.durationMs / 1000).toFixed(1)}s`,
    `- stdout ${shortSha(record.stdoutSha256)} · stderr ${shortSha(record.stderrSha256)} · HEAD ${record.gitHead ?? '-'}`,
  ]
  if (!record.pass) {
    lines.push(`- stdout 尾部: ${record.stdoutTail || '(空)'}`)
    lines.push(`- stderr 尾部: ${record.stderrTail || '(空)'}`)
  }
  lines.push(`- 日志: ${record.logPath}`)
  return lines.join('\n')
}

// ───────────────────────────────────────────────────────────────
// 变异检查（反假阳性）
// ───────────────────────────────────────────────────────────────

async function applyPatch(cwd, patch, reverse) {
  const args = ['apply', ...(reverse ? ['-R'] : []), '--binary', '--whitespace=nowarn', '-']
  return spawnCapture('git', args, { cwd, input: patch, timeoutMs: 120_000 })
}

/**
 * 判定批次相对 base 的变更形态。
 * 纯新增（additive）批次：所有变更都是新增文件，没有修改/删除既有实现。
 * 这类批次用“反向移除修复”做变异只会制造缺文件/依赖缺失的编译失败，
 * 不能证明测试覆盖了新逻辑，因此必须改用 logic 变异（在新增实现里做确定性改写）。
 */
async function detectChangeShape(cwd, base, paths) {
  const pathArgs = paths.length ? ['--', ...paths] : []
  const nameStatus = await runGit(cwd, ['diff', '--name-status', base, ...pathArgs])
  const tracked = []
  if (nameStatus.code === 0) {
    for (const line of nameStatus.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const [status, ...rest] = line.split('\t')
      if (status && rest.length) tracked.push({ status: status[0], file: rest.join('\t') })
    }
  }
  const statusAll = await runGit(cwd, ['status', '--porcelain', '--untracked-files=all', ...pathArgs])
  const untracked = []
  if (statusAll.code === 0) {
    for (const line of statusAll.stdout.split(/\r?\n/)) {
      if (line.startsWith('?? ')) untracked.push(line.slice(3).trim())
    }
  }
  const hasNonAddition = tracked.some(({ status }) => status !== 'A')
  const total = tracked.length + untracked.length
  return {
    additiveOnly: total > 0 && !hasNonAddition,
    tracked,
    untracked,
    total,
  }
}

/** 在 worktree 内做确定性逻辑改写（logic 变异），跑完测试后按原字节恢复。 */
async function runLogicMutation(cwd, testCmd, mutations, options) {
  const originals = []
  let mutated
  try {
    for (const mutation of mutations) {
      const relativePath = String(mutation?.path ?? '').trim()
      if (!relativePath) throw new Error('mutations[].path 不能为空')
      if (isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes('..')) {
        throw new Error(`mutations[].path 必须是 worktree 内的相对路径: ${relativePath}`)
      }
      const file = resolve(cwd, relativePath)
      if (!existsSync(file)) throw new Error(`mutations[].path 不存在: ${relativePath}`)
      const original = readFileSync(file, 'utf8')
      const find = String(mutation?.find ?? '')
      const replace = String(mutation?.replace ?? '')
      if (!find) throw new Error(`mutations[].find 不能为空 (${relativePath})`)
      const occurrences = original.split(find).length - 1
      if (occurrences !== 1) {
        throw new Error(`mutations[].find 在 ${relativePath} 中出现 ${occurrences} 次（必须恰好 1 次，避免歧义）`)
      }
      originals.push({ file, original })
      writeFileSync(file, original.replace(find, replace), 'utf8')
    }
    mutated = await runCommand(testCmd, options)
  } finally {
    for (const item of originals) {
      try { writeFileSync(item.file, item.original, 'utf8') } catch { /* 恢复失败由 restoreOk 暴露 */ }
    }
  }
  let restoreOk = true
  for (const item of originals) {
    try {
      if (sha256(readFileSync(item.file, 'utf8')) !== sha256(item.original)) restoreOk = false
    } catch { restoreOk = false }
  }
  return { mutated, restoreOk }
}

/**
 * 变异检查（反假阳性）。
 *
 * 两种策略：
 * - `revert`：反向应用修复 diff（适合“修改既有实现”的批次）。
 * - `logic`：在实现文件里做调用方指定的确定性改写（适合“纯新增多个文件”的批次：
 *   反向删除新增文件只会让编译/导入失败，证明不了测试覆盖新逻辑）。
 *
 * `auto`（默认）会检测变更形态：纯新增批次直接返回 `unsuitable` 并给出 logic 变异指引。
 */
export async function runMutation(repo, campaign, input) {
  const batch = findBatch(campaign, input.batch)
  const testCmd = assertNonEmpty(input.testCmd, 'test_cmd')
  const cwd = worktreePath(repo, batch)
  if (!existsSync(cwd)) throw new Error(`批次 ${batch.id} 的 worktree 不存在，先 battle_dispatch`)
  const base = input.baseCommit ?? batch.baseCommit ?? campaign.baseCommit
  const paths = Array.isArray(input.paths) ? input.paths.filter(Boolean) : []
  const mutations = Array.isArray(input.mutations) ? input.mutations.filter(Boolean) : []
  const requestedStrategy = input.strategy === 'revert' || input.strategy === 'logic' ? input.strategy : 'auto'
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  const shape = await detectChangeShape(cwd, base, paths)

  const record = {
    id: makeId('mut'),
    kind: 'mutation',
    batch: batch.id,
    invariants: [],
    cmd: testCmd,
    cwd,
    base,
    paths,
    strategy: requestedStrategy,
    additiveOnly: shape.additiveOnly,
    trackedAdditions: shape.tracked.filter((entry) => entry.status === 'A').map((entry) => entry.file),
    untrackedAdditions: shape.untracked,
    mutations: mutations.map((mutation) => ({
      path: String(mutation?.path ?? ''),
      findSha256: sha256(String(mutation?.find ?? '')),
      replaceSha256: sha256(String(mutation?.replace ?? '')),
    })),
    patchSha256: null,
    patchBytes: 0,
    baselineExit: null,
    mutatedExit: null,
    killed: false,
    restoreOk: null,
    verdict: 'error',
    reason: null,
    durationMs: 0,
    createdAt: nowIso(),
  }

  if (mutations.length > 0 && requestedStrategy === 'revert') {
    record.reason = 'strategy=revert 与 mutations 冲突：逻辑改写请用 strategy=logic'
    await appendEvidence(repo, campaign, record, null)
    return { record, text: mutationText(record) }
  }

  // 纯新增 + 未提供 logic 变异：反向移除没有意义，明确拒绝并给出可执行指引
  if (shape.additiveOnly && mutations.length === 0 && requestedStrategy !== 'revert') {
    record.verdict = 'unsuitable'
    record.reason = [
      `纯新增批次（${shape.total} 个新增文件，无既有实现被修改）：反向移除修复只会制造“缺文件/依赖缺失”的编译失败，`,
      '不能证明测试覆盖了新逻辑。请改用 logic 变异：mutations:[{path, find, replace}]，',
      '在新增实现里做确定性小改写（例如把 `return a + b` 改成 `return a - b`），测试必须失败；',
      '若该批次确实没有可执行的测试覆盖（纯文档/配置/脚手架），在 battle_init 里设 require_mutation:false 并在战报说明理由。',
    ].join('')
    await appendEvidence(repo, campaign, record, null)
    return { record, text: mutationText(record) }
  }

  const started = Date.now()
  const baseline = await runCommand(testCmd, { cwd, shell: input.shell, timeoutMs, signal: input.signal })
  record.baselineExit = baseline.code
  if (baseline.code !== 0) {
    record.reason = `基线测试未通过（exit ${baseline.code}）；先修好再变异`
    record.verdict = 'inconclusive'
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }

  if (mutations.length > 0) {
    record.strategy = 'logic'
    let result
    try {
      result = await runLogicMutation(cwd, testCmd, mutations, { shell: input.shell, timeoutMs, signal: input.signal })
    } catch (error) {
      record.reason = `应用 logic 变异失败: ${messageOf(error)}`
      record.verdict = 'error'
      record.durationMs = Date.now() - started
      await appendEvidence(repo, campaign, record, baseline)
      return { record, text: mutationText(record) }
    }
    const mutated = result.mutated
    record.mutatedExit = mutated.code
    record.mutatedTimedOut = mutated.timedOut
    record.mutatedStdoutSha256 = mutated.stdoutSha
    record.baselineStdoutSha256 = baseline.stdoutSha
    record.restoreOk = result.restoreOk
    record.killed = !mutated.timedOut && mutated.code !== 0 && record.restoreOk
    record.verdict = record.killed ? 'killed' : 'survived'
    if (!record.restoreOk) record.reason = '变异恢复失败，工作区可能残留改写，请人工检查'
    else if (mutated.timedOut) record.reason = '变异后测试超时，无法判定击杀'
    else if (mutated.code === 0) record.reason = '弱测试：逻辑改写后测试仍然通过（未覆盖该分支）'
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, mutated)
    return { record, text: mutationText(record) }
  }

  // revert 策略（既有实现被修改）
  record.strategy = 'revert'
  const diffArgs = ['diff', base, '--binary', ...(paths.length ? ['--', ...paths] : [])]
  const diff = await runGit(cwd, diffArgs)
  const patch = diff.code === 0 ? diff.stdout : ''
  record.patchSha256 = sha256(patch)
  record.patchBytes = Buffer.byteLength(patch)
  if (!patch.trim()) {
    record.reason = shape.untracked.length
      ? `修复 diff 为空：${shape.untracked.length} 个新增文件尚未纳入 git（untracked），先 git add 后再 revert；纯新增批次建议直接用 logic 变异`
      : '修复 diff 为空：无法做变异检查（可能是 no-op 分支，或实现未改动）'
    record.verdict = 'error'
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }

  const removed = await applyPatch(cwd, patch, true)
  if (removed.code !== 0) {
    record.reason = `反向应用修复失败: ${(removed.stderr || removed.stdout).trim().slice(0, 300)}`
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }

  let mutated
  let restore
  try {
    mutated = await runCommand(testCmd, { cwd, shell: input.shell, timeoutMs, signal: input.signal })
    record.mutatedExit = mutated.code
    record.mutatedTimedOut = mutated.timedOut
    record.mutatedStdoutSha256 = mutated.stdoutSha
    record.baselineStdoutSha256 = baseline.stdoutSha
  } finally {
    restore = await applyPatch(cwd, patch, false)
  }
  const restoredDiff = await runGit(cwd, diffArgs)
  const restoredSha = restoredDiff.code === 0 ? sha256(restoredDiff.stdout) : null
  record.restoreOk = restore.code === 0 && restoredSha === record.patchSha256
  record.killed = !mutated.timedOut && mutated.code !== 0 && record.restoreOk && !record.additiveOnly
  record.verdict = record.killed ? 'killed' : record.additiveOnly ? 'ablation-only' : 'survived'
  if (record.additiveOnly) record.reason = '纯新增批次的 revert 只证明缺文件/依赖缺失，不能作为击杀证据；请改用 logic 变异'
  else if (!record.killed && !record.restoreOk) record.reason = '修复恢复失败，工作区可能残留变异，请人工检查'
  else if (!record.killed && mutated.code === 0) record.reason = '弱测试：移除修复后测试仍然通过（无法击穿 no-op）'
  else if (!record.killed && mutated.timedOut) record.reason = '变异后测试超时，无法判定击杀'
  record.durationMs = Date.now() - started
  await appendEvidence(repo, campaign, record, mutated)
  return { record, text: mutationText(record) }
}

/** 渲染变异检查证据。 */
export function mutationText(record) {
  const strategyLabel = record.strategy === 'logic'
    ? `logic（${record.mutations?.length ?? 0} 处确定性改写）`
    : record.strategy === 'revert'
      ? 'revert（反向移除修复 diff）'
      : '(未执行)'
  const lines = [
    `变异检查 ${record.id} · 批次 ${record.batch} → ${record.verdict}`,
    `- 策略: ${strategyLabel}${record.additiveOnly ? ' · 纯新增批次' : ''}`,
    `- 测试命令: \`${record.cmd}\``,
    `- 基线退出码: ${record.baselineExit ?? '-'} · 变异后退出码: ${record.mutatedExit ?? '-'}`,
    `- 击杀: ${record.killed ? 'YES' : 'NO'} · 恢复: ${record.restoreOk === null ? '-' : record.restoreOk ? 'OK' : 'FAILED'}`,
  ]
  if (record.strategy === 'revert') {
    lines.push(`- 修复 diff: ${shortSha(record.patchSha256)} (${record.patchBytes} bytes)${record.paths?.length ? ` · 范围 ${record.paths.join(', ')}` : ''}`)
  }
  for (const mutation of record.mutations ?? []) {
    lines.push(`- 改写: ${mutation.path} · find ${shortSha(mutation.findSha256)} → replace ${shortSha(mutation.replaceSha256)}`)
  }
  if (record.reason) lines.push(`- 结论: ${record.reason}`)
  lines.push(`- 日志: ${record.logPath ?? '-'}`)
  return lines.join('\n')
}


// ───────────────────────────────────────────────────────────────
// 合流列车
// ───────────────────────────────────────────────────────────────

async function runAcceptance(repo, campaign, batch) {
  const results = []
  for (const cmd of batch.acceptance) {
    const { record } = await runProbe(repo, campaign, {
      cmd,
      cwd: repo,
      batch: batch.id,
      label: `acceptance: ${cmd}`,
      expectExit: 0,
    })
    results.push(record)
    if (!record.pass) break
  }
  return results
}

/** 梯队合流：按顺序 merge --no-ff，每次合流后跑验收并记录证据。 */
export async function mergeTrain(repo, campaign, batchIds) {
  const branch = await currentBranch(repo)
  if (branch !== campaign.baseBranch) {
    throw new Error(`主工作树当前分支是 ${branch ?? '(detached)'}，合流要求切到基线分支 ${campaign.baseBranch}`)
  }
  const dirty = (await gitOut(repo, ['status', '--porcelain', '--untracked-files=no'])).trim()
  if (dirty) throw new Error('主工作树有未提交改动；先提交或 stash 后合流')

  const ids = batchIds?.length
    ? batchIds
    : campaign.batches.filter((batch) => batch.status !== 'merged').map((batch) => batch.id)
  if (!ids.length) throw new Error('没有待合流批次')
  const results = []
  for (const id of ids) {
    const batch = findBatch(campaign, id)
    const exists = await gitOk(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${batch.branch}`])
    if (!exists) {
      results.push({ batchId: id, ok: false, stage: 'branch-missing', error: `分支 ${batch.branch} 不存在` })
      continue
    }
    const merge = await runGit(repo, ['merge', '--no-ff', '--no-edit', '-m', `merge: batch ${batch.id} (${batch.title})`, batch.branch])
    if (merge.code !== 0) {
      await runGit(repo, ['merge', '--abort'])
      const record = {
        id: makeId('mrg'), kind: 'merge', batch: batch.id, invariants: [], cmd: `git merge --no-ff ${batch.branch}`,
        cwd: repo, pass: false, exitCode: merge.code, conflict: true, createdAt: nowIso(),
        stderrTail: tailText(merge.stderr || merge.stdout, 600), stdoutTail: '', logPath: null,
      }
      await appendEvidence(repo, campaign, record, merge)
      batch.status = 'merge-failed'
      await saveCampaign(repo, campaign)
      results.push({ batchId: id, ok: false, stage: 'conflict', error: record.stderrTail })
      break
    }
    const commit = await gitOut(repo, ['rev-parse', '--short', 'HEAD'])
    const mergeRecord = {
      id: makeId('mrg'), kind: 'merge', batch: batch.id, invariants: [], cmd: `git merge --no-ff ${batch.branch}`,
      cwd: repo, pass: true, exitCode: 0, commit, createdAt: nowIso(), stdoutTail: tailText(merge.stdout, 300), stderrTail: '',
    }
    await appendEvidence(repo, campaign, mergeRecord, merge)
    const acceptance = await runAcceptance(repo, campaign, batch)
    batch.mergeCommit = commit
    batch.mergedAt = nowIso()
    const failed = acceptance.find((record) => !record.pass)
    if (failed) {
      batch.status = 'merged-acceptance-failed'
      await saveCampaign(repo, campaign)
      results.push({ batchId: id, ok: false, stage: 'acceptance', commit, failedEvidence: failed.id })
      break
    }
    batch.status = 'merged'
    campaign.stage = 'integrating'
    await saveCampaign(repo, campaign)
    results.push({ batchId: id, ok: true, stage: 'merged', commit })
  }
  return results
}

// ───────────────────────────────────────────────────────────────
// 战报
// ───────────────────────────────────────────────────────────────

async function batchCommitCount(repo, campaign, batch) {
  const base = batch.baseCommit ?? campaign.baseCommit
  const result = await runGit(repo, ['rev-list', '--count', `${base}..${batch.branch}`])
  return result.code === 0 ? Number(result.stdout.trim()) || 0 : 0
}

async function batchChangedFiles(repo, campaign, batch) {
  const base = batch.baseCommit ?? campaign.baseCommit
  const result = await runGit(repo, ['diff', '--name-only', `${base}..${batch.branch}`])
  return result.code === 0 ? result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : []
}

function evidenceRowsFor(index, batchId) {
  return index.filter((record) => record.batch === batchId)
}

/** 生成高信噪比战报并写入 docs(status)。 */
export async function reportCampaign(repo, campaign, options = {}) {
  const index = readEvidence(repo, campaign)
  const generatedAt = nowIso()
  const batchStats = []
  const invariantCoverage = new Map(campaign.invariants.map((item) => [item.id, []]))
  for (const record of index) {
    if (!isPositiveEvidence(record) || !Array.isArray(record.invariants)) continue
    for (const invariantId of record.invariants) {
      if (invariantCoverage.has(invariantId)) invariantCoverage.get(invariantId).push(record.id)
    }
  }
  for (const batch of campaign.batches) {
    const records = evidenceRowsFor(index, batch.id)
    const probes = records.filter((record) => record.kind === 'probe' || record.kind === 'acceptance')
    const mutations = records.filter((record) => record.kind === 'mutation')
    const merges = records.filter((record) => record.kind === 'merge')
    batchStats.push({
      id: batch.id,
      title: batch.title,
      coupling: batch.coupling,
      status: batch.status,
      branch: batch.branch,
      commits: await batchCommitCount(repo, campaign, batch),
      probes: probes.length,
      probesPass: probes.filter(isPositiveEvidence).length,
      mutations: mutations.length,
      mutationsKilled: mutations.filter(isValidKill).length,
      mergeOk: merges.some((record) => record.pass),
      mutationWeak: mutations.filter((record) => record.verdict === 'survived').length,
    })
  }
  const gaps = campaignGaps(campaign, index)
  const lines = [
    `# 战报 · 战役 ${campaign.id}`,
    '',
    `> 生成时间 ${generatedAt} · 阶段 ${campaign.stage} · 基线 ${campaign.baseBranch}@${shortSha(campaign.baseCommit)}`,
    '',
    '## 1. 目标',
    campaign.goal,
    '',
    '## 2. 批次结果',
    '| 批次 | 标题 | 耦合 | 状态 | 提交数 | 探针(通过/总) | 变异(击杀/总) | 合流 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const stat of batchStats) {
    lines.push(`| ${stat.id} | ${stat.title} | ${stat.coupling} | ${stat.status} | ${stat.commits} | ${stat.probesPass}/${stat.probes} | ${stat.mutationsKilled}/${stat.mutations} | ${stat.mergeOk ? '✓' : '-'} |`)
  }
  lines.push('', '## 3. 不变量证据矩阵', '| 不变量 | 声明 | 覆盖证据 |', '| --- | --- | --- |')
  for (const invariant of campaign.invariants) {
    const covered = invariantCoverage.get(invariant.id) ?? []
    lines.push(`| ${invariant.id} | ${invariant.statement} | ${covered.length ? covered.map((id) => shortSha(id.replace(/^ev-/, ''))).join(', ') : '**无**'} |`)
  }
  lines.push('', '## 4. 实证台账（压缩）')
  for (const record of index) {
    if (record.kind === 'probe' || record.kind === 'acceptance') {
      lines.push(`- [${record.id}] probe 批次 ${record.batch ?? '-'} · exit ${record.exitCode} · ${record.pass ? 'PASS' : 'FAIL'} · stdout ${shortSha(record.stdoutSha256)}`)
    } else if (record.kind === 'mutation') {
      lines.push(`- [${record.id}] mutation 批次 ${record.batch ?? '-'} · ${record.verdict} · 基线 ${record.baselineExit ?? '-'} → 变异 ${record.mutatedExit ?? '-'}`)
    } else if (record.kind === 'merge') {
      lines.push(`- [${record.id}] merge 批次 ${record.batch ?? '-'} · ${record.pass ? 'OK' : 'CONFLICT'} · ${record.commit ?? ''}`)
    }
  }
  lines.push('', `## 5. 缺口与风险 (${gaps.length})`)
  lines.push(...(gaps.length ? gaps.map((gap) => `- ${gap}`) : ['- 无']))
  lines.push('', '## 6. 下一步')
  if (gaps.length) lines.push('- 逐条补齐缺口；对弱测试补变异检查；重新 battle_report 后交给主指挥官审计。')
  else lines.push('- 可执行 battle_audit 复核；通过后 battle_seal 结案。')
  const markdown = `${lines.join('\n')}\n`

  if (options.write !== false) {
    const reportRelative = `${DOCS_DIR}/BATTLE-${campaign.id.replace(/^battle-/, '')}-ANALYSIS.md`
    const reportFile = join(repo, reportRelative)
    mkdirSync(dirname(reportFile), { recursive: true })
    writeFileSync(reportFile, markdown, 'utf8')
    campaign.reportPath = reportRelative
    if (campaign.stage !== 'done') campaign.stage = gaps.length ? 'reported-gaps' : 'reported'
    await saveCampaign(repo, campaign)
    writeJsonAtomic(join(campaignStateDir(repo, campaign), 'report.json'), {
      campaignId: campaign.id,
      generatedAt,
      stage: campaign.stage,
      batches: batchStats,
      invariants: campaign.invariants.map((item) => ({ ...item, evidence: invariantCoverage.get(item.id) ?? [] })),
      gaps,
      reportPath: reportRelative,
    })
  }
  return { markdown, batchStats, gaps, reportPath: campaign.reportPath }
}

// ───────────────────────────────────────────────────────────────
// 零信任审计
// ───────────────────────────────────────────────────────────────

function scopeMatches(file, scope) {
  const prefix = scope.replace(/\\/g, '/').replace(/\/\*\*$/, '').replace(/\/+$/, '')
  const normalized = file.replace(/\\/g, '/')
  return normalized === prefix || normalized.startsWith(`${prefix}/`)
}

function ignoredByScope(file) {
  const normalized = file.replace(/\\/g, '/')
  return normalized.startsWith(`${STATE_DIR}/`) || normalized.startsWith(`${DOCS_DIR}/`)
}

/** 机械审计：不变量覆盖、验收、变异击杀、合流、no-op、证据完整性、越界改动。 */
export async function auditCampaign(repo, campaign) {
  const index = readEvidence(repo, campaign)
  const findings = []
  const blocking = (code, message, batch) => findings.push({ level: 'blocking', code, message, ...(batch ? { batch } : {}) })
  const warning = (code, message, batch) => findings.push({ level: 'warning', code, message, ...(batch ? { batch } : {}) })

  if (index.length === 0) blocking('NO_EVIDENCE', '台账为空：没有任何实证证据，拒绝验收')

  for (const batch of campaign.batches) {
    const records = evidenceRowsFor(index, batch.id)
    const probes = records.filter((record) => record.kind === 'probe' || record.kind === 'acceptance')
    const mutations = records.filter((record) => record.kind === 'mutation')
    const merges = records.filter((record) => record.kind === 'merge')

    if (batch.status !== 'merged') blocking('NOT_MERGED', `批次 ${batch.id} 未合流（状态 ${batch.status}）`, batch.id)
    if (!merges.some((record) => record.pass)) blocking('NO_MERGE_EVIDENCE', `批次 ${batch.id} 缺少成功的合流证据`, batch.id)
    if (!probes.some(isPositiveEvidence)) blocking('NO_PASSING_PROBE', `批次 ${batch.id} 没有任何通过的实证探针`, batch.id)
    if (batch.requireMutation) {
      if (!mutations.some(isValidKill)) {
        const unsuitable = mutations.find((record) => record.verdict === 'unsuitable')
        const ablation = mutations.find((record) => record.additiveOnly === true && record.strategy === 'revert')
        const hint = unsuitable
          ? '纯新增批次需要用 logic 变异（mutations:[{path,find,replace}]）；revert 只会制造缺文件/编译失败'
          : ablation
            ? '纯新增批次的 revert 变异只证明依赖缺失，不能作为击杀证据；请用 logic 变异'
            : '修复无法被变异检查击穿（弱测试 / no-op 风险）'
        blocking('MUTATION_SURVIVED', `批次 ${batch.id} 的${hint}`, batch.id)
      }
    } else {
      warning('MUTATION_EXEMPT', `批次 ${batch.id} 声明 require_mutation=false（免变异），请确认理由已写入战报`, batch.id)
    }
    if (mutations.some((record) => record.restoreOk === false)) {
      blocking('RESTORE_FAILED', `批次 ${batch.id} 的变异检查恢复失败，工作区可能残留变异`, batch.id)
    }

    const commits = await batchCommitCount(repo, campaign, batch)
    if (commits === 0) blocking('NOOP_BRANCH', `批次 ${batch.id} 分支相对基线没有任何提交（no-op 空分支）`, batch.id)

    const changed = await batchChangedFiles(repo, campaign, batch)
    if (batch.scope.length) {
      const outOfScope = changed.filter((file) => !ignoredByScope(file) && !batch.scope.some((scope) => scopeMatches(file, scope)))
      if (outOfScope.length) warning('OUT_OF_SCOPE', `批次 ${batch.id} 有 ${outOfScope.length} 个越界文件: ${outOfScope.slice(0, 5).join(', ')}`, batch.id)
    }
    if (records.some((record) => record.timedOut)) warning('TIMEOUT_EVIDENCE', `批次 ${batch.id} 存在超时探针，证据需人工复核`, batch.id)
  }

  const covered = new Set()
  for (const record of index) {
    if (isPositiveEvidence(record) && Array.isArray(record.invariants)) record.invariants.forEach((id) => covered.add(id))
  }
  for (const invariant of campaign.invariants) {
    if (!covered.has(invariant.id)) blocking('INVARIANT_UNCOVERED', `不变量 ${invariant.id} 没有通过证据覆盖: ${invariant.statement}`)
  }

  const integrity = verifyEvidenceIntegrity(repo, campaign)
  if (integrity.broken.length) {
    for (const broken of integrity.broken) blocking('EVIDENCE_TAMPERED', broken)
  }

  const verdict = findings.some((finding) => finding.level === 'blocking') ? 'REJECT' : 'PASS'
  const audit = {
    campaignId: campaign.id,
    verdict,
    createdAt: nowIso(),
    evidenceCount: integrity.total,
    findings,
    blocking: findings.filter((finding) => finding.level === 'blocking').length,
    warnings: findings.filter((finding) => finding.level === 'warning').length,
  }
  writeJsonAtomic(join(campaignStateDir(repo, campaign), 'audit.json'), audit)
  const lines = [
    `# 零信任审计 · ${campaign.id} · ${verdict}`,
    '',
    `阻断 ${audit.blocking} 条 · 警告 ${audit.warnings} 条 · 证据 ${audit.evidenceCount} 条 · 完整性 ${integrity.broken.length ? '异常' : 'OK'}`,
    '',
  ]
  const blockingFindings = findings.filter((finding) => finding.level === 'blocking')
  const warningFindings = findings.filter((finding) => finding.level === 'warning')
  if (blockingFindings.length) {
    lines.push('## 阻断项')
    for (const finding of blockingFindings) lines.push(`- [${finding.code}] ${finding.message}`)
    lines.push('')
  }
  if (warningFindings.length) {
    lines.push('## 警告')
    for (const finding of warningFindings) lines.push(`- [${finding.code}] ${finding.message}`)
    lines.push('')
  }
  if (verdict === 'PASS') lines.push('结论：机械检查全部通过。可 battle_seal 结案。')
  else lines.push('结论：拒绝结案。请补齐阻断项后重新 battle_report / battle_audit。')
  return { ...audit, markdown: lines.join('\n') }
}

// ───────────────────────────────────────────────────────────────
// 结案
// ───────────────────────────────────────────────────────────────

/** 审计通过后把战报以 docs(status) 提交，并清理 worktree。 */
export async function sealCampaign(repo, campaign, options = {}) {
  const audit = await auditCampaign(repo, campaign)
  if (audit.verdict !== 'PASS') {
    return { sealed: false, audit }
  }
  if (!campaign.reportPath) throw new Error('尚未生成战报：先 battle_report')
  await gitOut(repo, ['add', '--', campaign.reportPath])
  const staged = await runGit(repo, ['diff', '--cached', '--quiet'])
  let commit = null
  if (staged.code !== 0) {
    await gitOut(repo, ['commit', '-m', `docs(status): battle ${campaign.id} 战报与实证摘要`])
    commit = await gitOut(repo, ['rev-parse', '--short', 'HEAD'])
  }
  let removed = []
  let cleanupFailures = []
  if (options.cleanup !== false) {
    try {
      const cleanup = await cleanupWorktrees(repo, campaign)
      removed = cleanup.removed
      cleanupFailures = cleanup.failures
    } catch (error) {
      // 清理失败不能覆盖“已结案”这个事实：战报已提交，worktree 由用户自行清理。
      cleanupFailures = [messageOf(error)]
    }
  }
  campaign.stage = 'done'
  campaign.sealedAt = nowIso()
  campaign.sealCommit = commit
  await saveCampaign(repo, campaign)
  return { sealed: true, commit, removed, cleanupFailures, audit }
}
