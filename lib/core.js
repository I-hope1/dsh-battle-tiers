/**
 * dsh-battle-tiers 核心引擎。
 *
 * 与 DSH 服务解耦的纯 Node 实现：战役状态机、Git worktree 隔离、
 * 实证探针台账、变异检查（反假阳性）、梯队合流、战报压缩与零信任审计。
 * 这样既便于单测，也便于被其他宿主复用。
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync, rmSync, unlinkSync } from 'node:fs'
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

/** 截断片段（保留开头，便于展示变异点）。 */
const snippetOf = (text, max = 160) => {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max)}…`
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

/**
 * 跨进程文件锁：openSync(path, 'wx') 抢占，短轮询等待，超过 staleMs 视为残留锁并清理。
 * 用于 campaign.json / legacy evidence index 这类跨进程读改写；单条证据已改为独立文件，无需此锁。
 */
async function withFileLock(file, fn, options = {}) {
  const lockPath = file + '.lock'
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15_000
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 30_000
  const started = Date.now()
  mkdirSync(dirname(lockPath), { recursive: true })
  let fd = null
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx')
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const stat = statSync(lockPath)
        if (Date.now() - stat.mtimeMs > staleMs) {
          try { unlinkSync(lockPath) } catch { /* 他人刚清理 */ }
          continue
        }
      } catch { /* 锁文件刚被释放 */ }
      if (Date.now() - started > timeoutMs) {
        throw new Error('获取文件锁超时（' + lockPath + '）；如确认无进程占用，可删除该 .lock 文件')
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  try {
    try { writeFileSync(lockPath, process.pid + ' ' + nowIso() + '\n', 'utf8') } catch { /* 仅诊断用 */ }
    return await fn()
  } finally {
    try { closeSync(fd) } catch { /* 已关闭 */ }
    try { unlinkSync(lockPath) } catch { /* 已被清理 */ }
  }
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
    } else if (child.pid) {
      // POSIX：子进程以 detached 方式启动（自成进程组），必须杀整个进程组，
      // 否则只杀 shell，./run-tests.sh 派生的 gradle/java 仍占着管道，close 永远不触发（卡 30 分钟且中断不了）。
      try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* 忽略 */ } }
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
function runnerInfo(file, args, shellMode) {
  const effectiveFile = shellMode
    ? (process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh')
    : file
  return { file: effectiveFile, args: args.slice(0, 8), viaShell: shellMode === true }
}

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
        // POSIX 进程组：超时/取消时 killTree 杀整组（含 ./run-tests.sh 派生的 gradle/java），避免子进程占管道导致永久挂起。
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolvePromise({
        code: -1, stdout: '', stderr: messageOf(error), stdoutSha: sha256(''), stderrSha: sha256(''),
        stdoutBytes: 0, stderrBytes: 0, timedOut: false, aborted: false, durationMs: 0,
        spawnError: messageOf(error),
        runner: runnerInfo(file, args, options.shell === true),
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
        runner: runnerInfo(file, args, options.shell === true),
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

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g

/** 仅捕获到 shell 版本横幅/提示符的 stdout（命令没真正执行）。 */
function looksLikeBannerOnly(stdout) {
  const text = String(stdout ?? '').replace(ANSI_ESCAPE_RE, '').trim()
  if (!text || text.length > 1500) return false
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (lines.length === 0) return false
  const bannerPatterns = [
    /^Microsoft Windows \[Version [\d.]+\]$/i,
    /^\(c\) Microsoft Corporation.*$/i,
    /^Copyright \(C\) Microsoft Corporation.*$/i,
    /^[A-Za-z]:\\[^>]*>$/,
    /^[A-Za-z]:\\[^>]*>.*$/,
    /^PS [A-Za-z]:\\[^>]*>.*$/,
    /^>+$/,
  ]
  return lines.every((line) => bannerPatterns.some((pattern) => pattern.test(line)))
}

/**
 * 区分“被测对象失败”与“工具/环境根本没跑起来”。
 * harness-error 永不进入 PASS / 击杀计数（fail-closed）。
 */
export function detectHarnessError(run) {
  if (run.spawnError) return { harnessError: true, reason: `进程启动失败: ${run.spawnError}` }
  if (run.timedOut) return { harnessError: false, reason: null }
  if (run.code === 126 || run.code === 127) {
    return { harnessError: true, reason: `退出码 ${run.code}：命令不存在或不可执行` }
  }
  const combined = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
  const patterns = [
    [/is not recognized as an internal or external command/i, '命令无法识别（Windows cmd）'],
    [/^.*(?:bash|sh|zsh): (?:line \d+: )?[^:\n]+: (?:command )?not found/im, 'shell 找不到命令'],
    [/^.*(?:bash|sh|zsh): (?:line \d+: )?[^:\n]+: No such file or directory/im, 'shell 找不到可执行文件'],
    [/The system cannot find the (?:file|path) specified/i, '系统找不到文件/路径'],
    [/cannot find the path specified/i, '系统找不到路径'],
  ]
  for (const [pattern, label] of patterns) {
    if (pattern.test(combined)) return { harnessError: true, reason: label }
  }
  if (looksLikeBannerOnly(run.stdout)) {
    return { harnessError: true, reason: '命令未真正执行：stdout 只有 shell 版本横幅/提示符' }
  }
  return { harnessError: false, reason: null }
}

/** 输出里出现 UTF-8 替换符或 C1 控制字符：多半是 GBK/CP936 等非 UTF-8 输出。 */
function detectEncodingWarning(run) {
  const text = `${run.stdout ?? ''}${run.stderr ?? ''}`
  return text.includes('\uFFFD') || /[\x80-\x9f]/.test(text)
}

/** 构建/测试工具命令：用于“缓存命中”启发式判定。 */
function looksLikeBuildCommand(command) {
  return /(gradlew?|gradlew\.bat|mvn|maven|msbuild|dotnet\s+(build|test)|npm\s+(test|run)|pnpm|yarn|jest|vitest|pytest|tox|cargo\s+(test|build|check)|go\s+test|make|cmake|bazel|ninja|tsc|webpack|vite)/i.test(String(command ?? ''))
}

/** 从失败输出里提取“变红的用例/错误行”，供台账直接展示（不解析完整日志）。 */
function extractFailureLines(stdout, stderr, limit = 8) {
  const lines = `${stdout ?? ''}\n${stderr ?? ''}`
    .replace(ANSI_ESCAPE_RE, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const pattern = /(FAILED|FAIL |✕|×|AssertionError|Assertion failed|expected:|Error:|error:|Exception|not ok|Tests? failed|test failed)/i
  const selected = []
  for (const line of lines) {
    if (!pattern.test(line)) continue
    if (selected.includes(line)) continue
    selected.push(line.slice(0, 240))
    if (selected.length >= limit) break
  }
  return selected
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

/** 每条证据独立文件：天然 append-only，并行 Worker 不会互相覆盖 index.json。 */
function evidenceItemsDir(repo, campaign) {
  return join(campaignStateDir(repo, campaign), 'evidence', 'items')
}

function worktreesDir(repo) {
  return join(stateDir(repo), 'worktrees')
}

function briefsDir(repo, campaign) {
  return join(campaignStateDir(repo, campaign), 'briefs')
}

/** 当前会话 cwd 是否位于某个批次的 worktree 内（用于物理门禁：worker 不得调 lead 工具）。 */
export function isInsideWorktree(cwd) {
  const normalized = String(cwd ?? '').replaceAll('\\', '/')
  return /(^|\/)\.battle\/worktrees\//.test(normalized)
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

const CONTRACT_VERSION = 2

/** 是否为启用需求覆盖门禁的契约（0.10.0 起 battle_init 建立的战役）。 */
export function requiresCoverageGate(campaign) {
  return Number(campaign?.contract?.version) >= CONTRACT_VERSION
}

/** 解析 id 列表：数组、JSON 数组字符串、逗号/分号分隔字符串（如 "C5,C6"）都接受。 */
export function parseIdList(value, field = 'ids') {
  const clean = (items) => items.map((item) => String(item).trim()).filter(Boolean)
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return clean(value)
  if (typeof value !== 'string') {
    throw new Error(field + ' 必须是数组或逗号分隔的 id 字符串（如 "C5,C6"）；收到 ' + typeof value)
  }
  const text = value.trim()
  if (!text) return []
  if (text.startsWith('[')) {
    let parsed
    try { parsed = JSON.parse(text) } catch {
      throw new Error(field + ' 以 [ 开头但不是合法 JSON 数组；可用逗号分隔字符串（如 "C5,C6"）或 JSON 数组（如 ["C5","C6"]）')
    }
    if (!Array.isArray(parsed)) throw new Error(field + ' 必须是数组或逗号分隔的 id 字符串（如 "C5,C6"）')
    return clean(parsed)
  }
  return clean(text.split(/[,，;；\n]+/))
}

/** 在自由文本里按 token 边界匹配契约 id（C1/EP2 等），避免 C1 命中 C10。 */
function mentionsContractId(text, id) {
  if (!id) return false
  const special = '.*+?^$()|[]{}' + String.fromCharCode(92)
  const escaped = String(id).split('').map((ch) => (special.includes(ch) ? String.fromCharCode(92) + ch : ch)).join('')
  return new RegExp('(^|[^A-Za-z0-9_])' + escaped + '($|[^A-Za-z0-9_])').test(String(text ?? ''))
}

/** “已接受局限”里出现这些词，说明它自认触及了契约覆盖/实现承诺。 */
const DEBT_VIOLATION_RE = /(违反|违背|违约|不满足|未满足|未实现|未覆盖|未验证|绕过|规避|破坏契约|violat|breach|not implemented|unimplemented|not covered|uncovered|not verified|unverified|bypass|waive)/i

/** 规范化一条已接受局限：字符串是旧格式（未分类）；对象需 text + contract_impact。 */
export function normalizeAcceptedDebt(item) {
  if (typeof item === 'string') {
    const text = item.trim()
    if (!text) throw new Error('accepted_debt 条目不能为空')
    return { text, contractImpact: null, invariants: [], entrypoints: [] }
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('accepted_debt 条目必须是对象或字符串')
  }
  const text = String(item.text ?? '').trim()
  if (!text) throw new Error('accepted_debt.text 不能为空')
  const rawImpact = item.contract_impact ?? item.contractImpact
  if (text && rawImpact !== undefined && rawImpact !== null && rawImpact !== '' && rawImpact !== 'none' && rawImpact !== 'violates') {
    throw new Error('accepted_debt.contract_impact 只能是 "none" 或 "violates"')
  }
  const theImpact = rawImpact === 'none' || rawImpact === 'violates' ? rawImpact : null
  const invariants = parseIdList(item.invariants, 'accepted_debt.invariants')
  const entrypoints = parseIdList(item.entrypoints, 'accepted_debt.entrypoints')
  return { text, contractImpact: theImpact, invariants, entrypoints }
}

/** 收集一条局限实际触及的契约要素（显式引用 + 文本里的 id/违约措辞）。 */
export function inspectAcceptedDebt(campaign, item) {
  const debt = normalizeAcceptedDebt(item)
  const invariants = new Set(debt.invariants)
  const entrypoints = new Set(debt.entrypoints)
  for (const invariant of campaign.invariants ?? []) {
    if (mentionsContractId(debt.text, invariant.id)) invariants.add(invariant.id)
  }
  for (const entrypoint of campaign.entrypoints ?? []) {
    if (mentionsContractId(debt.text, entrypoint.id)) entrypoints.add(entrypoint.id)
  }
  const reasons = []
  if (debt.contractImpact === 'violates') reasons.push('contract_impact=violates')
  if (invariants.size) reasons.push('引用不变量: ' + [...invariants].join(', '))
  if (entrypoints.size) reasons.push('引用公开入口: ' + [...entrypoints].join(', '))
  const phrase = debt.text.match(DEBT_VIOLATION_RE)
  if (phrase) reasons.push('措辞表明契约缺口: ' + phrase[0])
  return { debt, violates: reasons.length > 0, reasons, invariants: [...invariants], entrypoints: [...entrypoints] }
}

/** battle_report 入库前校验；新契约（v2）要求显式 contract_impact 与已声明 id。 */
export function prepareAcceptedDebt(campaign, item, options = {}) {
  const strict = options.strict === true
  const debt = normalizeAcceptedDebt(item)
  if (strict && debt.contractImpact === null) {
    throw new Error('新战役的 accepted_debt 必须是对象并显式声明 contract_impact: "none" | "violates"（旧字符串格式仅兼容旧版战役）；例如 {text:"macOS 未做性能基准", contract_impact:"none"}')
  }
  for (const id of debt.invariants) {
    if (!campaign.invariants.some((invariant) => invariant.id === id)) throw new Error('accepted_debt 引用了不存在的不变量: ' + id)
  }
  for (const id of debt.entrypoints) {
    if (!campaign.entrypoints.some((entrypoint) => entrypoint.id === id)) throw new Error('accepted_debt 引用了不存在的公开入口: ' + id)
  }
  return debt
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
  campaign.entrypoints = (Array.isArray(campaign.entrypoints) ? campaign.entrypoints : [])
    .map((entrypoint) => {
      if (typeof entrypoint === 'string') return { id: entrypoint.trim(), statement: '' }
      return { id: String(entrypoint?.id ?? '').trim(), statement: String(entrypoint?.statement ?? '').trim() }
    })
    .filter((entrypoint) => entrypoint.id)
  // 契约版本：新战役 = v2（启用需求覆盖门禁）；旧战役 = v1（audit 只发 legacy 警告，避免追溯性阻断）。
  campaign.contract = {
    version: Number(campaign.contract?.version) >= CONTRACT_VERSION ? CONTRACT_VERSION : 1,
    entrypointsDeclared: campaign.contract?.entrypointsDeclared === true,
  }
  // Agent Team roster 只增不减（平台无删除 API）；记录本战役创建/复用的成员，便于 release 与审计。
  // 已接受局限 / 挂账债务：与机械缺口分开呈现，审计 PASS 也要让盲态指挥官看到。
  campaign.acceptedDebts = (Array.isArray(campaign.acceptedDebts) ? campaign.acceptedDebts : [])
    .map((debt) => {
      try { return normalizeAcceptedDebt(debt) } catch { return null }
    })
    .filter(Boolean)
  campaign.teamWorkers = (Array.isArray(campaign.teamWorkers) ? campaign.teamWorkers : [])
    .filter((worker) => worker && typeof worker.name === 'string')
    .map((worker) => ({
      name: worker.name,
      id: typeof worker.id === 'string' ? worker.id : null,
      createdAt: worker.createdAt ?? null,
      batches: Array.isArray(worker.batches) ? worker.batches : [],
    }))
  campaign.batches = (Array.isArray(campaign.batches) ? campaign.batches : []).map((batch) => ({
    id: String(batch?.id ?? '?'),
    title: String(batch?.title ?? batch?.id ?? '?'),
    coupling: batch?.coupling === 'high' ? 'high' : 'low',
    scope: Array.isArray(batch?.scope) ? batch.scope : [],
    acceptance: Array.isArray(batch?.acceptance) ? batch.acceptance : [],
    invariants: Array.isArray(batch?.invariants) ? batch.invariants : [],
    entrypoints: (Array.isArray(batch?.entrypoints) ? batch.entrypoints : []).map(String),
    requireMutation: batch?.requireMutation !== false,
    /** 独占批次（如性能测试）：未完成前禁止并行派发其他批次。 */
    exclusive: batch?.exclusive === true,
    /** 显式声明的测试路径（用于变异检查拒绝改测试文件；缺省用内置正则）。 */
    testPaths: (Array.isArray(batch?.testPaths) ? batch.testPaths : []).map(String),
    status: batch?.status ?? 'planned',
    branch: typeof batch?.branch === 'string' && batch.branch ? batch.branch : `agent/batch-${sanitizeId(batch?.id)}`,
    worktree: typeof batch?.worktree === 'string' && batch.worktree.trim()
      ? batch.worktree
      : join(STATE_DIR, 'worktrees', sanitizeId(batch?.id)),
    shell: typeof batch?.shell === 'string' ? batch.shell : '',
    env: batch?.env && typeof batch.env === 'object' && !Array.isArray(batch.env) ? batch.env : {},
    commandPrefix: typeof batch?.commandPrefix === 'string'
      ? batch.commandPrefix
      : typeof batch?.command_prefix === 'string' ? batch.command_prefix : '',
    baseCommit: batch?.baseCommit ?? campaign.baseCommit,
    dispatchedAt: batch?.dispatchedAt ?? null,
    mergedAt: batch?.mergedAt ?? null,
    mergeCommit: batch?.mergeCommit ?? null,
    spawnChildId: batch?.spawnChildId ?? null,
    teamMember: batch?.teamMember ?? null,
    teamTaskId: batch?.teamTaskId ?? null,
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

/** 列出仓库内所有战役（v2 战役目录 + 兼容旧版 .battle/campaign.json），标记当前指针。 */
export function listCampaigns(repo) {
  const found = []
  const dir = join(stateDir(repo), 'campaigns')
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = join(dir, entry.name, 'campaign.json')
      if (!existsSync(file)) continue
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'))
        found.push({
          id: String(data.id ?? entry.name),
          stage: data.stage ?? 'planned',
          goal: data.goal ?? '',
          stateDir: data.stateDir ?? join(STATE_DIR, 'campaigns', entry.name),
          updatedAt: data.updatedAt ?? null,
        })
      } catch { /* 损坏的战役目录跳过，不阻断其他战役 */ }
    }
  }
  const legacy = join(stateDir(repo), 'campaign.json')
  if (existsSync(legacy)) {
    try {
      const data = JSON.parse(readFileSync(legacy, 'utf8'))
      if (!found.some((item) => item.id === data.id)) {
        found.push({
          id: String(data.id ?? 'legacy'),
          stage: data.stage ?? 'planned',
          goal: data.goal ?? '',
          stateDir: STATE_DIR,
          updatedAt: data.updatedAt ?? null,
        })
      }
    } catch { /* 旧布局损坏时忽略 */ }
  }
  const current = currentCampaignId(repo)
  found.sort((a, b) => String(a.updatedAt ?? '').localeCompare(String(b.updatedAt ?? '')))
  return found.map((item) => ({ ...item, current: item.id === current }))
}

/** 当前指针指向的战役 id（无战役时为 null）。 */
export function currentCampaignId(repo) {
  const pointer = readJson(pointerFile(repo), null)
  return pointer && typeof pointer.id === 'string' ? pointer.id : null
}

/** 显式把某个战役设为当前指针（battle_init 建新战役时使用）。 */
export function setCurrentCampaign(repo, campaign) {
  writeJsonAtomic(pointerFile(repo), { id: campaign.id, stateDir: campaign.stateDir, updatedAt: nowIso() })
}

/**
 * 读取战役。缺省读 current.json 指针；传入 campaignId 时读取该战役（支持完整 id / 去掉 battle- 前缀 / 后缀匹配）。
 * 同仓库多战役并行时，所有工具都通过 campaign 参数显式寻址，互不覆盖。
 */
export function loadCampaign(repo, campaignId) {
  const wanted = typeof campaignId === 'string' ? campaignId.trim() : ''
  if (wanted) {
    const all = listCampaigns(repo)
    const match = all.find((item) => item.id === wanted)
      ?? all.find((item) => item.id === `battle-${wanted}`)
      ?? all.find((item) => item.id.replace(/^battle-/, '') === wanted)
    if (!match) {
      throw new Error(`战役不存在: ${wanted}（可用: ${all.map((item) => item.id).join(', ') || '无'}）`)
    }
    const dir = typeof match.stateDir === 'string' && match.stateDir ? match.stateDir : join(STATE_DIR, 'campaigns', match.id)
    const file = join(resolve(repo, dir), 'campaign.json')
    return normalizeCampaign(JSON.parse(readFileSync(file, 'utf8')), repo)
  }
  const pointer = readJson(pointerFile(repo), null)
  if (pointer && typeof pointer.stateDir === 'string' && pointer.stateDir) {
    const file = join(resolve(repo, pointer.stateDir), 'campaign.json')
    if (existsSync(file)) return normalizeCampaign(JSON.parse(readFileSync(file, 'utf8')), repo)
  }
  const legacy = join(stateDir(repo), 'campaign.json')
  if (existsSync(legacy)) return normalizeCampaign(JSON.parse(readFileSync(legacy, 'utf8')), repo)
  throw new Error('未找到战役：先 battle_init 建立战役，或用 campaign 参数指定已存在的战役')
}

/** 保存战役（原子写 + 进程内串行），并维护 current.json 指针。 */
export async function saveCampaign(repo, campaign) {
  const file = campaignFile(repo, campaign)
  await withLock(file, () => withFileLock(file, async () => {
    normalizeCampaign(campaign, repo)
    campaign.updatedAt = nowIso()
    writeJsonAtomic(file, campaign)
  }))
  const pointer = readJson(pointerFile(repo), null)
  if (!pointer || pointer.id === campaign.id) {
    writeJsonAtomic(pointerFile(repo), { id: campaign.id, stateDir: campaign.stateDir, updatedAt: nowIso() })
  }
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
  if (!Array.isArray(input.entrypoints)) {
    throw new Error('需求覆盖门禁：battle_init 必须显式声明 entrypoints（公开入口清单；没有任何公开入口也要显式传 []）')
  }
  const entrypointIds = new Set()
  const entrypoints = input.entrypoints.map((item) => {
    const id = assertNonEmpty(item?.id, 'entrypoints[].id')
    if (entrypointIds.has(id)) throw new Error('公开入口 id 重复: ' + id)
    if (invariantIds.has(id)) throw new Error('公开入口 id 与不变量 id 冲突: ' + id + '（两个命名空间需唯一，文本引用才可机械判定）')
    entrypointIds.add(id)
    return { id, statement: assertNonEmpty(item?.statement, '公开入口 ' + id + ' 的 statement') }
  })
  const batchesRaw = Array.isArray(input.batches) ? input.batches : []
  if (batchesRaw.length === 0) throw new Error('batches 至少需要一个批次')

  let previous = null
  try { previous = loadCampaign(repo) } catch { /* 还没有战役 */ }
  if (previous && !isTerminalStage(previous.stage) && input.force !== true) {
    throw new Error(`仓库已有进行中的战役 ${previous.id}（阶段 ${previous.stage}）；先 battle_seal 结案，或 battle_init(force=true) 另起新战役（旧战役保留在 ${STATE_DIR}/ 中，可用 campaign 参数并行寻址）`)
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
    // 分支名带战役短 id：同仓库多战役并行时互不覆盖（旧战役保留其已存储的分支名）。
    let branch = `agent/batch-${slug}-${shortId}`
    if (existingBranches.has(branch)) branch = `agent/batch-${slug}-${shortId}-2`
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
    const batchEntrypoints = (Array.isArray(item.entrypoints) ? item.entrypoints : []).map(String)
    for (const ref of batchEntrypoints) {
      if (!entrypointIds.has(ref)) throw new Error(`批次 ${id} 引用了不存在的公开入口: ${ref}`)
    }
    return {
      id,
      title: String(item.title ?? id).trim() || id,
      coupling: item.coupling === 'high' ? 'high' : 'low',
      scope: (Array.isArray(item.scope) ? item.scope : []).map((s) => String(s).trim()).filter(Boolean),
      acceptance,
      invariants: batchInvariants,
      entrypoints: batchEntrypoints,
      requireMutation: item.requireMutation !== false && item.require_mutation !== false,
      exclusive: item.exclusive === true,
      testPaths: (Array.isArray(item.test_paths) ? item.test_paths : Array.isArray(item.testPaths) ? item.testPaths : []).map(String),
      status: 'planned',
      branch,
      worktree: join(STATE_DIR, 'worktrees', shortId, slug),
      shell: typeof item.shell === 'string' ? item.shell : '',
      env: item.env && typeof item.env === 'object' && !Array.isArray(item.env) ? item.env : {},
      commandPrefix: typeof item.command_prefix === 'string'
        ? item.command_prefix
        : typeof item.commandPrefix === 'string' ? item.commandPrefix : '',
      baseCommit,
      dispatchedAt: null,
      mergedAt: null,
      mergeCommit: null,
      spawnChildId: null,
      teamMember: null,
      teamTaskId: null,
      briefPath: null,
    }
  })

  // 需求覆盖门禁（init 即 fail-closed）：不变量/公开入口必须至少分配给一个批次。
  const assignedInvariants = new Set(batches.flatMap((batch) => batch.invariants))
  const unassignedInvariants = invariants.filter((invariant) => !assignedInvariants.has(invariant.id)).map((invariant) => invariant.id)
  if (unassignedInvariants.length) {
    throw new Error('需求覆盖门禁：不变量 ' + unassignedInvariants.join(', ') + ' 未分配给任何批次；请加入 batches[].invariants，或由人类确认后从契约移除')
  }
  const assignedEntrypoints = new Set(batches.flatMap((batch) => batch.entrypoints))
  const unassignedEntrypoints = entrypoints.filter((entrypoint) => !assignedEntrypoints.has(entrypoint.id)).map((entrypoint) => entrypoint.id)
  if (unassignedEntrypoints.length) {
    throw new Error('需求覆盖门禁：公开入口 ' + unassignedEntrypoints.join(', ') + ' 未分配给任何批次；请加入 batches[].entrypoints')
  }

  const campaign = {
    id: campaignId,
    schema: 'dsh-battle-tiers/2',
    stateDir: join(STATE_DIR, 'campaigns', campaignId),
    goal,
    invariants,
    entrypoints,
    contract: { version: CONTRACT_VERSION, entrypointsDeclared: true },
    batches,
    baseBranch,
    baseCommit,
    repoRoot: repo,
    stage: 'planned',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    reportPath: null,
    sealCommit: null,
    teamWorkers: [],
    acceptedDebts: [],
  }
  await ensureExclude(repo)
  mkdirSync(join(campaignStateDir(repo, campaign), 'evidence', 'logs'), { recursive: true })
  mkdirSync(briefsDir(repo, campaign), { recursive: true })
  mkdirSync(worktreesDir(repo), { recursive: true })
  await saveCampaign(repo, campaign)
  setCurrentCampaign(repo, campaign)
  return campaign
}

// ───────────────────────────────────────────────────────────────
// 战报/摘要（给模型看的压缩视图）
// ───────────────────────────────────────────────────────────────

export function campaignSummary(repo, campaign) {
  const index = readEvidence(repo, campaign)
  const lines = [
    `# 战役 ${campaign.id}`,
    `- 目标: ${campaign.goal}`,
    `- 阶段: ${campaign.stage}`,
    `- 基线: ${campaign.baseBranch} @ ${shortSha(campaign.baseCommit)}`,
    `- 不变量: ${campaign.invariants.length ? campaign.invariants.map((i) => i.id).join(', ') : '(未声明)'}`,
    `- 公开入口: ${campaign.entrypoints?.length ? campaign.entrypoints.map((i) => `${i.id}(${i.statement})`).join(', ') : (requiresCoverageGate(campaign) ? '(显式无公开入口)' : '(旧版未声明)')}`,
    `- 契约门禁: ${requiresCoverageGate(campaign) ? 'v2（不变量分配 + 公开入口验证 + 挂账契约检查）' : 'v1 legacy（仅警告）'}`,
    ...(() => {
      const others = listCampaigns(repo).filter((item) => item.id !== campaign.id)
      return others.length
        ? [`- 其他战役: ${others.map((item) => `${item.id}(${item.stage})`).join(', ')}（用 campaign 参数切换）`]
        : []
    })(),
    '',
    '| 批次 | 耦合 | 状态 | 分支 | 验收 | 探针(通过/终态) | 红基线 | 变异击杀 | 执行者 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const batch of campaign.batches) {
    const records = index.filter((record) => record.batch === batch.id && record.invalidated !== true)
    const probes = records.filter((record) => record.kind === 'probe' || record.kind === 'acceptance')
    const mutations = records.filter((record) => record.kind === 'mutation')
    const stats = latestProbeStats(probes)
    const baselines = stats.baselines.length
    const pass = stats.pass
    const killed = mutations.filter(isValidKill).length
    lines.push(
      `| ${batch.id} | ${batch.coupling} | ${batch.status} | ${batch.branch} | ${batch.acceptance.length} | ${pass}/${stats.terminal.length} | ${baselines} | ${killed}/${mutations.length} | ${batch.teamMember ? `team:${batch.teamMember}` : batch.spawnChildId ? shortSha(batch.spawnChildId) : '-'} |`,
    )
  }
  const invalidated = index.filter((record) => record.invalidated === true).length
  if (invalidated) lines.push('', `- 已作废证据: ${invalidated} 条（不参与通过/击杀计数）`)
  const gaps = campaignGaps(campaign, index)
  lines.push('', `## 缺口 (${gaps.length})`)
  lines.push(...(gaps.length ? gaps.map((gap) => `- ${gap}`) : ['- 无']))
  return lines.join('\n')
}

/** 测试文件路径识别：变异检查不得直接改测试（否则等于自证）。 */
function looksLikeTestPath(file) {
  const normalized = String(file ?? '').replace(/\\/g, '/')
  if (!normalized) return false
  return /(^|\/)(test|tests|__tests__|spec|specs)(\/|$)/i.test(normalized)
    || /(^|\/)(Test|Tests)[^/]*\.(java|kt|cs|swift)$/.test(normalized)
    || /(^|\/)[^/]+(Test|Tests|_test|_spec)\.(js|mjs|cjs|ts|tsx|jsx|py|go|rs|rb|php|java|kt)$/i.test(normalized)
    || /(^|\/)[^/]+\.(test|spec)\.(js|mjs|cjs|ts|tsx|jsx)$/i.test(normalized)
}

/** 红基线探针：expect_exit≠0 或显式 baseline:true，只证明“期望失败”，不是终态证据。 */
function isBaselineProbe(record) {
  return record.baseline === true || (record.expectExit ?? 0) !== 0
}

/** 同一 batch+label 的探针归组：终态对账只看每组最后一条。 */
function probeKeyOf(record) {
  return `${record.batch ?? '(no-batch)'}::${record.label ?? '(no-label)'}`
}

/** 终态分母：同一 batch+label 只取最后一条，红基线组单列，SUPERSEDED 不重复计数。 */
function latestProbeStats(probes) {
  const latest = latestProbeMap(probes)
  const values = [...latest.values()]
  const baselines = values.filter(isBaselineProbe)
  const terminal = values.filter((record) => !isBaselineProbe(record))
  return {
    terminal,
    baselines,
    pass: terminal.filter(isPositiveEvidence).length,
  }
}

/** 取每个 batch+label 组的最后一条（台账顺序即时间顺序）。 */
function latestProbeMap(records) {
  const map = new Map()
  for (const record of records) {
    if (record.kind !== 'probe' && record.kind !== 'acceptance') continue
    if (record.invalidated === true) continue
    map.set(probeKeyOf(record), record)
  }
  return map
}

/** 只有“期望成功且确实成功”的探针才算正证据；expect_exit 非 0 的探针只用于记录失败现场。 */
function isPositiveEvidence(record) {
  if (record.pass !== true || (record.expectExit ?? 0) !== 0) return false
  if (record.invalidated === true || record.harnessError === true) return false
  if (record.staleSuspected === true && record.fresh !== true) return false
  return true
}

/** 有效击杀：必须真的 killed，且不能是“纯新增批次的 revert”（那只是缺文件/编译失败）。 */
function isValidKill(record) {
  if (record?.killed !== true) return false
  if (record.invalidated === true || record.harnessError === true) return false
  return !(record.additiveOnly === true && record.strategy === 'revert')
}

function campaignGaps(campaign, index) {
  const gaps = []
  const covered = new Set()
  const entrypointCoverage = new Map((campaign.entrypoints ?? []).map((entrypoint) => [entrypoint.id, []]))
  for (const record of index) {
    if (!isPositiveEvidence(record)) continue
    if (Array.isArray(record.invariants)) record.invariants.forEach((id) => covered.add(id))
    if (Array.isArray(record.entrypoints)) {
      for (const id of record.entrypoints) {
        if (entrypointCoverage.has(id)) entrypointCoverage.get(id).push(record.id)
      }
    }
  }
  for (const batch of campaign.batches) {
    const records = index.filter((record) => record.batch === batch.id)
    const probes = records.filter((record) => record.kind === 'probe' || record.kind === 'acceptance')
    const mutations = records.filter((record) => record.kind === 'mutation')
    if (batch.status !== 'merged' && campaign.stage !== 'done') gaps.push(`批次 ${batch.id} 尚未合流（状态 ${batch.status}）`)
    if (!probes.some(isPositiveEvidence)) gaps.push(`批次 ${batch.id} 缺少通过的实证探针`)
    if (batch.requireMutation && !mutations.some(isValidKill)) gaps.push(`批次 ${batch.id} 缺少可击杀的变异检查（纯新增批次请用 logic 变异）`)
  }
  const assignedInvariants = new Map(campaign.invariants.map((invariant) => [
    invariant.id,
    campaign.batches.filter((batch) => batch.invariants.includes(invariant.id)).map((batch) => batch.id),
  ]))
  for (const invariant of campaign.invariants) {
    if (!(assignedInvariants.get(invariant.id) ?? []).length) gaps.push(`不变量 ${invariant.id} 尚未分配给任何批次`)
    if (!covered.has(invariant.id)) gaps.push(`不变量 ${invariant.id} 无任何通过证据覆盖`)
  }
  if (requiresCoverageGate(campaign)) {
    if (campaign.contract?.entrypointsDeclared !== true) gaps.push('契约未显式声明公开入口（entrypoints）')
    for (const entrypoint of campaign.entrypoints ?? []) {
      const assigned = campaign.batches.filter((batch) => batch.entrypoints.includes(entrypoint.id)).map((batch) => batch.id)
      if (!assigned.length) gaps.push(`公开入口 ${entrypoint.id} 尚未分配给任何批次`)
      if (!(entrypointCoverage.get(entrypoint.id) ?? []).length) gaps.push(`公开入口 ${entrypoint.id} 未经验证（需 battle_probe(..., entrypoints:["${entrypoint.id}"]) 的通过证据）`)
    }
  }
  for (const debt of campaign.acceptedDebts ?? []) {
    let inspection
    try { inspection = inspectAcceptedDebt(campaign, debt) } catch { gaps.push('已接受局限格式无效'); continue }
    if (requiresCoverageGate(campaign) && inspection.debt.contractImpact === null) {
      gaps.push(`已接受局限未声明 contract_impact（none/violates）: ${inspection.debt.text}`)
    }
    if (inspection.violates) gaps.push(`已接受局限实际违反原始契约（${inspection.reasons.join('; ')}）: ${inspection.debt.text}`)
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
  const entrypoints = (campaign.entrypoints ?? []).filter((item) => batch.entrypoints.includes(item.id))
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
    '## 2.1 必须验证的公开入口（Entrypoints）',
    ...(entrypoints.length
      ? [
        ...entrypoints.map((item) => `- **${item.id}**: ${item.statement}`),
        '- 验证方式：用 `battle_probe(..., entrypoints:["入口 id"])` 记录通过证据；没有带 entrypoints 标签的通过探针，审计会阻断 ENTRYPOINT_UNVERIFIED。',
      ]
      : ['- 本批次没有分配公开入口。']),
    '',
    '## 3. 验收标准（必须真实执行）',
    ...batch.acceptance.map((cmd) => `- \`${cmd}\``),
    '',
    '## 4. 实证要求（Anti-Hallucination）',
    '- 每个修复至少一条 `battle_probe` 证据：记录真实退出码、stdout/stderr 哈希与 git HEAD；不得编造。',
    '- 证据必须真实新鲜（fail-closed）：harness-error（exit 126/127、命令找不到、只有 shell 横幅）不计 PASS/击杀；',
    '  同一命令 stdout 哈希与上一条完全相同且耗时骤降时判为疑似缓存命中，不计 PASS——确认真的重跑了才加 `fresh:true`。',
    '- 每条 probe/mutation 建议给 `note`（为什么跑、期望什么），审计与战报会显示，便于复现。',
    '- 发现旧证据不可信（127 假击杀、banner 假 PASS、缓存空转）用 `battle_invalidate` 作废并写 reason，不要删除台账。',
    '- 红基线/历史失败证据：用 `battle_probe(..., expect_exit:1)` 或显式 `baseline:true` 标记，不计入终态分母；',
    '  同一 batch+label 的 FAIL 必须被后续绿证据覆盖，否则审计 `STALE_PROBE` 阻断合流；不要靠换 label 掩盖旧 FAIL。',
    '- 变异检查必须带 `invariants:["C1", ...]`：战报 §3.1 会自动生成「变异点 → 变红用例 → 不变量」语义锚点，只报数量不算交付。',
    '- 公开入口验证的探针必须带 `entrypoints:["EP1", ...]`（与 battle_init 声明一致）；否则审计会判定未验证。',
    batch.requireMutation
      ? [
        '- 必须执行 `battle_mutation`，按变更形态选策略：',
        '  - **修改既有实现** → 默认策略（revert）：`paths` 只填【实现文件】（不要含测试文件），证明反向移除修复后测试失败。',
        '  - **纯新增多个文件**（没有既有实现被修改）→ 用 logic 变异：`strategy:"logic"`, `mutations:[{path, find, replace}]`，',
        '    在新增实现里做确定性小改写（如 `return a + b` → `return a - b`），测试必须失败。',
        '    `mutations` 默认每个改写独立 trial（共用一条 baseline），全部 trial 都被击穿才算 killed；要合并成一次跑用 `combine:true`。',
        '    也可以直接应用 unified diff：`patch:"<diff 文本或 worktree 内 .patch 文件>"`，或 `mutations:[{patch:"..."}]` / `[{patchFile:"..."}]`；工具会先 --check、再应用、跑测试、反向恢复并校验原字节。',
        '    不要用 revert：删除新增文件只会造成“缺文件/依赖缺失”的编译失败，不能证明测试覆盖新逻辑（工具会判 unsuitable）。',
        '  - 若确实没有可执行测试覆盖（纯文档/配置/脚手架），在 `battle_init` 设 `require_mutation:false`，并在战报写明理由。',
      ].join('\n')
      : '- 本批次声明 `require_mutation:false`：请在战报中说明为什么不需要变异检查。',
    '- 探针失败必须如实记录；修复后重新 probe，不要覆盖旧证据。',
    ...(batch.shell || batch.commandPrefix || Object.keys(batch.env ?? {}).length
      ? [
        '- 执行环境（工具会自动套用，不要自己改）：',
        ...(batch.shell ? [`  - shell: \`${batch.shell}\``] : []),
        ...(batch.commandPrefix ? [`  - command_prefix: \`${batch.commandPrefix}\``] : []),
        ...(Object.keys(batch.env ?? {}).length ? [`  - env keys: ${Object.keys(batch.env).join(', ')}`] : []),
      ].join('\n')
      : ''),
    '- 若工具报 harness-error，先修环境/命令（shell、env、command_prefix），再重新取证；不要把环境失败当击杀或 PASS。',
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
  const requested = ids.map((id) => findBatch(campaign, id))
  const exclusiveActive = campaign.batches.find((batch) => batch.exclusive && batch.status === 'dispatched')
  if (exclusiveActive && !ids.includes(exclusiveActive.id)) {
    throw new Error('批次 ' + exclusiveActive.id + ' 是 exclusive（独占）批次且尚未完成；禁止并行派发其他批次')
  }
  if (requested.some((batch) => batch.exclusive)) {
    if (requested.length > 1) throw new Error('exclusive 批次必须单独派发（一次只能一个）')
    const runningOthers = campaign.batches.filter((batch) => batch.status === 'dispatched' && batch.id !== requested[0].id)
    if (runningOthers.length > 0) {
      throw new Error('exclusive 批次 ' + requested[0].id + ' 需要独占执行，但批次 ' + runningOthers.map((batch) => batch.id).join(', ') + ' 仍在运行')
    }
  }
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
  const merged = new Map()
  for (const record of readJson(evidenceFile(repo, campaign), [])) {
    if (record?.id) merged.set(record.id, record)
  }
  const itemsDir = evidenceItemsDir(repo, campaign)
  if (existsSync(itemsDir)) {
    for (const entry of readdirSync(itemsDir)) {
      if (!entry.endsWith('.json')) continue
      const record = readJson(join(itemsDir, entry), null)
      if (record?.id) merged.set(record.id, record)
    }
  }
  return [...merged.values()].sort((a, b) => {
    const at = String(a.createdAt ?? '')
    const bt = String(b.createdAt ?? '')
    return at.localeCompare(bt) || String(a.id).localeCompare(String(b.id))
  })
}

/**
 * 作废一条证据：保留原始记录与日志（审计可追溯），但排除出 PASS/击杀计数。
 * 用于 127 假击杀、banner-only 假 PASS、缓存命中空转等“记录本身不可信”的场景。
 */
export async function invalidateEvidence(repo, campaign, evidenceId, reason, supersededBy = null) {
  const id = assertNonEmpty(evidenceId, 'evidence_id')
  const why = assertNonEmpty(reason, 'reason')
  const itemsDir = evidenceItemsDir(repo, campaign)
  const itemFile = join(itemsDir, id + '.json')
  const indexFile = evidenceFile(repo, campaign)
  let updated = null
  const applyInvalidation = (record) => {
    if (!record) throw new Error('证据不存在: ' + id)
    if (record.invalidated === true) throw new Error('证据已作废: ' + id)
    record.invalidated = true
    record.invalidatedReason = why
    record.invalidatedAt = nowIso()
    if (supersededBy) record.supersededBy = String(supersededBy)
    updated = record
    return record
  }
  if (existsSync(itemFile)) {
    await withLock(itemFile, () => withFileLock(itemFile, async () => {
      const record = readJson(itemFile, null)
      applyInvalidation(record)
      writeJsonAtomic(itemFile, record)
    }))
    return updated
  }
  await withLock(indexFile, () => withFileLock(indexFile, async () => {
    const index = readJson(indexFile, [])
    applyInvalidation(index.find((item) => item.id === id))
    writeJsonAtomic(indexFile, index)
  }))
  return updated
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
  // 每条证据独立文件（唯一文件名 + 原子 rename）：并行 Worker 不再争抢 index.json。
  const itemsDir = evidenceItemsDir(repo, campaign)
  mkdirSync(itemsDir, { recursive: true })
  writeJsonAtomic(join(itemsDir, record.id + '.json'), record)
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
 * @param {{cmd: string, cwd?: string, batch?: string, label?: string, invariants?: string[], expectExit?: number, timeoutMs?: number, shell?: string, env?: Record<string,string>, prefix?: string, fresh?: boolean, note?: string, signal?: AbortSignal}} input
 */
export async function runProbe(repo, campaign, input) {
  const batch = input.batch ? findBatch(campaign, input.batch) : null
  const cwd = input.cwd
    ? (isAbsolute(input.cwd) ? input.cwd : resolve(repo, input.cwd))
    : batch
      ? worktreePath(repo, batch)
      : repo
  if (!existsSync(cwd)) throw new Error(`探针工作目录不存在: ${cwd}`)
  const baseCmd = assertNonEmpty(input.cmd, 'cmd')
  const prefix = typeof input.prefix === 'string' ? input.prefix : (batch?.commandPrefix ?? '')
  const cmd = prefix && !baseCmd.startsWith(prefix) ? `${prefix} ${baseCmd}` : baseCmd
  const expectExit = Number.isInteger(input.expectExit) ? input.expectExit : 0
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  const shell = typeof input.shell === 'string' ? input.shell : (batch?.shell ?? '')
  const env = { ...(batch?.env ?? {}), ...(input.env ?? {}) }
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null
  const fresh = input.fresh === true
  const entrypointRefs = (Array.isArray(input.entrypoints) ? input.entrypoints : []).map(String).filter(Boolean)
  for (const id of entrypointRefs) {
    if (!(campaign.entrypoints ?? []).some((entrypoint) => entrypoint.id === id)) {
      throw new Error('未知公开入口: ' + id + '（已声明: ' + ((campaign.entrypoints ?? []).map((entrypoint) => entrypoint.id).join(', ') || '无') + '）；公开入口需在 battle_init.entrypoints 声明并分配给批次')
    }
  }

  const headResult = await runGit(cwd, ['rev-parse', '--short', 'HEAD'])
  const branchResult = await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'])
  const diffResult = await runGit(cwd, ['diff', 'HEAD', '--binary'])
  const statusResult = await runGit(cwd, ['status', '--porcelain'])
  const worktreeHash = sha256([
    headResult.code === 0 ? headResult.stdout.trim() : '',
    diffResult.code === 0 ? diffResult.stdout : '',
    statusResult.code === 0 ? statusResult.stdout : '',
  ].join('\u0000'))
  const run = await runCommand(cmd, { cwd, shell, timeoutMs, signal: input.signal, env })
  const harness = detectHarnessError(run)
  const encodingWarning = detectEncodingWarning(run)
  const dirty = statusResult.code === 0 && statusResult.stdout.trim().length > 0

  // 缓存命中启发式：优先看 worktreeHash 是否变化 + 构建缓存标记；耗时只做辅助。
  const cacheMarker = /(UP-TO-DATE|FROM-CACHE|from build cache|Build cache key)/i.test(String(run.stdout ?? '') + '\n' + String(run.stderr ?? ''))
  let duplicateOf = null
  let staleSuspected = false
  if (!fresh) {
    const prior = [...readEvidence(repo, campaign)].reverse().find((record) => record.kind === 'probe'
      && record.batch === (input.batch ?? null)
      && (record.baseCmd ?? record.cmd) === baseCmd
      && record.pass
      && !record.invalidated
      && !record.harnessError)
    if (prior && prior.stdoutSha256 === run.stdoutSha) {
      duplicateOf = prior.id
      const sameTree = prior.worktreeHash === undefined || prior.worktreeHash === worktreeHash
      const durationDrop = prior.durationMs > 0 && run.durationMs <= prior.durationMs * 0.75
      const fastAfterSlow = prior.durationMs >= 1500 && run.durationMs <= 1000
      // worktree 变过就不判缓存（耗时变快可能只是 Daemon 热了）；缓存标记优先。
      if (looksLikeBuildCommand(baseCmd) && sameTree && (cacheMarker || durationDrop || fastAfterSlow)) staleSuspected = true
    }
  }

  const baselineProbe = input.baseline === true || expectExit !== 0
  const pass = run.code === expectExit && !run.timedOut && !run.aborted && !harness.harnessError && !staleSuspected
  const record = {
    id: makeId('ev'),
    kind: 'probe',
    batch: input.batch ?? null,
    label: input.label ?? null,
    invariants: Array.isArray(input.invariants) ? input.invariants : [],
    entrypoints: entrypointRefs,
    baseCmd,
    cmd,
    cwd,
    shell,
    envKeys: Object.keys(env),
    runner: run.runner,
    expectExit,
    /** 红基线探针（expect_exit≠0 或显式 baseline:true）：只证明“期望失败”，不计入终态分母。 */
    baseline: baselineProbe,
    exitCode: run.code,
    pass,
    harnessError: harness.harnessError,
    harnessErrorReason: harness.reason,
    encodingWarning,
    dirty,
    statusTail: tailText(statusResult.stdout, 400),
    duplicateOf,
    staleSuspected,
    worktreeHash,
    cacheMarker,
    fresh,
    note,
    timedOut: run.timedOut,
    aborted: run.aborted,
    durationMs: run.durationMs,
    stdoutSha256: run.stdoutSha,
    stderrSha256: run.stderrSha,
    stdoutBytes: run.stdoutBytes,
    stderrBytes: run.stderrBytes,
    stdoutTail: tailText(run.stdout, 400),
    stderrTail: tailText(run.stderr, 400),
    worktreeHash,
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
  ]
  if (record.baseCmd && record.baseCmd !== record.cmd) lines.push(`- 基础命令: \`${record.baseCmd}\`（套用 batch command_prefix）`)
  const baselineProbe = record.baseline === true || (record.expectExit ?? 0) !== 0
  const verdictText = record.pass
    ? (baselineProbe ? 'PASS（红基线：期望失败且确实失败，不计入终态分母）' : 'PASS')
    : 'FAIL'
  lines.push(
    `- cwd: ${record.cwd} · shell: ${record.shell || '(系统默认)'} · 工作区: ${record.dirty ? 'dirty' : 'clean'}`,
    `- 退出码: ${record.exitCode}（期望 ${record.expectExit}）→ ${verdictText}${record.timedOut ? ' · 超时' : ''} · ${(record.durationMs / 1000).toFixed(1)}s`,
    `- 口径: ${baselineProbe ? 'BASELINE（expect_exit≠0，不计入终态通过率）' : 'TERMINAL（expect_exit=0，计入终态）'}${record.invalidated ? ' · **已作废**' : ''}`,
    `- stdout ${shortSha(record.stdoutSha256)} · stderr ${shortSha(record.stderrSha256)} · HEAD ${record.gitHead ?? '-'}`,
  )
  if (record.harnessError) lines.push(`- ⚠ harness-error：${record.harnessErrorReason}；该记录不计入 PASS/击杀`)
  if (record.staleSuspected) lines.push(`- ⚠ 疑似缓存命中：stdout 与 ${record.duplicateOf} 相同、worktreeHash 未变${record.cacheMarker ? '、且输出含 UP-TO-DATE/FROM-CACHE' : '且耗时明显下降'}；请用 fresh:true 或给命令加 --rerun-tasks 后重跑`)
  else if (record.duplicateOf) lines.push(`- 备注: stdout 与 ${record.duplicateOf} 相同（同命令重放）`)
  if (record.encodingWarning) lines.push('- ⚠ 输出含非 UTF-8 字节（可能 GBK/CP936）；建议 `chcp 65001` 或重定向到文件后转码')
  if (record.note) lines.push(`- 备注: ${record.note}`)
  if (!record.pass || record.harnessError) {
    lines.push(`- stdout 尾部（${record.stdoutBytes ?? 0} bytes）: ${(record.stdoutTail ?? '').trim() || '(空)'}`)
    lines.push(`- stderr 尾部（${record.stderrBytes ?? 0} bytes）: ${(record.stderrTail ?? '').trim() || '(空)'}`)
  }
  lines.push(`- 日志: ${record.logPath}`)
  return lines.join('\n')
}


// ───────────────────────────────────────────────────────────────
// 变异检查（反假阳性）
// ───────────────────────────────────────────────────────────────

async function applyPatch(cwd, patch, reverse, check = false) {
  const args = ['apply', ...(reverse ? ['-R'] : []), ...(check ? ['--check'] : []), '--binary', '--whitespace=nowarn', '-']
  return spawnCapture('git', args, { cwd, input: patch, timeoutMs: 120_000 })
}

/** 识别 unified diff 文本（支持 git diff / 普通 diff）。 */
function looksLikeUnifiedDiff(text) {
  const value = String(text ?? '')
  return /^diff --git /m.test(value) || (/^--- /m.test(value) && /^\+\+\+ /m.test(value) && /^@@ /m.test(value))
}

/** 从补丁头提取涉及的 worktree 相对路径（a/b 两侧，覆盖新建/删除/重命名）。 */
function patchPathsOf(text) {
  const paths = []
  const push = (value) => {
    const path = String(value ?? '').trim()
    if (path && path !== '/dev/null' && !paths.includes(path)) paths.push(path)
  }
  const source = String(text ?? '')
  let match
  const gitRe = /^diff --git a\/(.+?) b\/(.+)$/gm
  while ((match = gitRe.exec(source)) !== null) {
    push(match[1])
    push(match[2])
  }
  const minusRe = /^--- a\/(.+)$/gm
  while ((match = minusRe.exec(source)) !== null) push(match[1])
  const plusRe = /^\+\+\+ b\/(.+)$/gm
  while ((match = plusRe.exec(source)) !== null) push(match[1])
  return paths
}

/** 校验补丁/变异里的路径只能是 worktree 内相对路径。 */
function assertRelativePath(value, label) {
  const path = String(value ?? '').trim()
  if (!path) throw new Error(`${label} 不能为空`)
  if (isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
    throw new Error(`${label} 必须是 worktree 内的相对路径: ${path}`)
  }
  return path
}

/**
 * 解析一条 mutation：纯补丁（patch 文本 / patch 文件路径 / patchFile）或确定性改写。
 * @returns {{kind:'patch', text:string, label:string, paths:string[]} | {kind:'replace', path:string, file:string, find:string, replace:string} | null}
 */
function resolveMutation(cwd, mutation) {
  const inline = typeof mutation?.patch === 'string' ? mutation.patch.trim() : ''
  const fileRef = typeof mutation?.patchFile === 'string' ? mutation.patchFile.trim() : ''
  if (inline && fileRef) throw new Error('mutations[] 不能同时给 patch 与 patchFile')
  const readPatchFile = (reference, label) => {
    const relativePath = assertRelativePath(reference, label)
    const path = resolve(cwd, relativePath)
    if (!existsSync(path)) throw new Error(`${label} 不存在: ${relativePath}`)
    const text = readFileSync(path, 'utf8')
    if (!text.trim()) throw new Error(`${label} 内容为空: ${relativePath}`)
    return { kind: 'patch', text: text.endsWith('\n') ? text : `${text}\n`, label: relativePath, paths: patchPathsOf(text) }
  }
  if (fileRef) return readPatchFile(fileRef, 'mutations[].patchFile')
  if (inline) {
    if (looksLikeUnifiedDiff(inline)) {
      return { kind: 'patch', text: inline.endsWith('\n') ? inline : `${inline}\n`, label: '(inline patch)', paths: patchPathsOf(inline) }
    }
    return readPatchFile(inline, 'mutations[].patch')
  }
  if (mutation?.path === undefined && mutation?.find === undefined) return null
  const relativePath = assertRelativePath(mutation?.path, 'mutations[].path')
  const path = resolve(cwd, relativePath)
  if (!existsSync(path)) throw new Error(`mutations[].path 不存在: ${relativePath}`)
  const find = String(mutation?.find ?? '')
  if (!find) throw new Error(`mutations[].find 不能为空 (${relativePath})；纯补丁请用 patch / patchFile`)
  return { kind: 'replace', path: relativePath, file: path, find, replace: String(mutation?.replace ?? '') }
}

/** 归一化并校验一组 mutation（在应用前一次性失败，避免半应用状态）。 */
function normalizeMutations(cwd, mutations) {
  return mutations.map((mutation, index) => {
    const resolved = resolveMutation(cwd, mutation)
    if (!resolved) throw new Error(`mutations[${index}] 无效：需要 patch / patchFile 或 path+find+replace`)
    return resolved
  })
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

/** 应用一组确定性改写，返回 undo()：按原字节恢复并校验哈希。 */
async function applyMutations(cwd, mutations) {
  const ops = []
  /** 补丁涉及文件的原始字节快照：git apply 会受 autocrlf/eol 影响，必须按字节恢复。 */
  const backups = new Map()
  const remember = (relativePath) => {
    if (backups.has(relativePath)) return
    const path = resolve(cwd, relativePath)
    backups.set(relativePath, existsSync(path) ? { existed: true, data: readFileSync(path) } : { existed: false })
  }
  const restorePatchFiles = (paths) => {
    let ok = true
    for (const relativePath of [...paths].reverse()) {
      const backup = backups.get(relativePath)
      if (!backup) continue
      const path = resolve(cwd, relativePath)
      try {
        if (backup.existed) {
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, backup.data)
        } else if (existsSync(path)) {
          unlinkSync(path)
        }
      } catch {
        ok = false
      }
    }
    return ok
  }
  const undo = async () => {
    // 反向撤销：按应用顺序逆序执行（先撤补丁，再还原 find/replace），避免互相覆盖。
    let ok = true
    for (const op of [...ops].reverse()) {
      if (op.kind === 'replace') {
        try { writeFileSync(op.file, op.original, 'utf8') } catch { ok = false }
        try { if (sha256(readFileSync(op.file, 'utf8')) !== sha256(op.original)) ok = false } catch { ok = false }
        continue
      }
      if (op.paths.length > 0) {
        if (!restorePatchFiles(op.paths)) ok = false
      } else {
        // 无法从补丁头解析路径时退回反向 apply（无法保证 autocrlf 字节一致，但至少恢复内容）。
        const result = await applyPatch(cwd, op.text, true)
        if (result.code !== 0) ok = false
      }
    }
    for (const [relativePath, backup] of backups) {
      const path = resolve(cwd, relativePath)
      const actual = existsSync(path) ? sha256(readFileSync(path)) : null
      if (!backup.existed && actual !== null) ok = false
      if (backup.existed && actual !== sha256(backup.data)) ok = false
    }
    return ok
  }
  try {
    for (const mutation of mutations) {
      if (mutation.kind === 'patch') {
        for (const relativePath of mutation.paths) remember(relativePath)
        const check = await applyPatch(cwd, mutation.text, false, true)
        if (check.code !== 0) {
          throw new Error(`补丁无法应用${mutation.label ? ` (${mutation.label})` : ''}: ${(check.stderr || check.stdout).trim().slice(0, 300)}`)
        }
        const applied = await applyPatch(cwd, mutation.text, false)
        if (applied.code !== 0) {
          throw new Error(`应用补丁失败: ${(applied.stderr || applied.stdout).trim().slice(0, 300)}`)
        }
        ops.push({ kind: 'patch', text: mutation.text, paths: mutation.paths })
        continue
      }
      const original = readFileSync(mutation.file, 'utf8')
      const occurrences = original.split(mutation.find).length - 1
      if (occurrences !== 1) {
        throw new Error(`mutations[].find 在 ${mutation.path} 中出现 ${occurrences} 次（必须恰好 1 次，避免歧义）`)
      }
      ops.push({ kind: 'replace', file: mutation.file, original })
      writeFileSync(mutation.file, original.replace(mutation.find, mutation.replace), 'utf8')
    }
  } catch (error) {
    await undo()
    throw error
  }
  return { undo, applied: ops.map((op) => op.kind === 'patch' ? '(patch)' : op.file) }
}

function joinTrialLogs(baseline, trials) {
  const sections = [`===== baseline (exit ${baseline.code}) =====`, baseline.stdout, baseline.stderr]
  trials.forEach((trial, index) => {
    sections.push(
      `===== trial ${index + 1} ${trial.paths.join(', ')} (exit ${trial.mutatedExit}) =====`,
      tailText(trial.stdoutRaw, 4000),
      tailText(trial.stderrRaw, 4000),
    )
  })
  const stdout = sections.join('\n')
  return {
    ...baseline,
    code: trials.length ? trials[trials.length - 1].mutatedExit : baseline.code,
    stdout,
    stderr: '',
    stdoutSha: sha256(stdout),
    stderrSha: sha256(''),
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: 0,
  }
}

/**
 * 变异检查（反假阳性）。
 *
 * 两种策略：
 * - `revert`：反向应用修复 diff（适合“修改既有实现”的批次）。
 * - `logic`：在实现文件里做调用方指定的确定性改写（适合“纯新增多个文件”的批次）。
 *   `mutations` 默认逐个独立 trial（共用一条 baseline，每个 trial 各自判击杀）；
 *   `combine:true` 则把所有改写合并成一次 trial。
 *
 * `auto`（默认）会检测变更形态：纯新增批次直接返回 `unsuitable` 并给出 logic 变异指引。
 * 环境失败（exit 126/127、命令找不到、banner-only）记 `harness-error`，永不判击杀。
 */
export async function runMutation(repo, campaign, input) {
  const batch = findBatch(campaign, input.batch)
  const baseTestCmd = assertNonEmpty(input.testCmd, 'test_cmd')
  const prefix = typeof input.prefix === 'string' ? input.prefix : (batch?.commandPrefix ?? '')
  const testCmd = prefix && !baseTestCmd.startsWith(prefix) ? `${prefix} ${baseTestCmd}` : baseTestCmd
  const shell = typeof input.shell === 'string' ? input.shell : (batch?.shell ?? '')
  const env = { ...(batch?.env ?? {}), ...(input.env ?? {}) }
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null
  const cwd = worktreePath(repo, batch)
  if (!existsSync(cwd)) throw new Error(`批次 ${batch.id} 的 worktree 不存在，先 battle_dispatch`)
  const base = input.baseCommit ?? batch.baseCommit ?? campaign.baseCommit
  const paths = Array.isArray(input.paths) ? input.paths.filter(Boolean) : []
  const rawMutations = Array.isArray(input.mutations) ? input.mutations.filter(Boolean) : []
  if (typeof input.patch === 'string' && input.patch.trim()) rawMutations.push({ patch: input.patch })
  const mutations = rawMutations
  const requestedStrategy = input.strategy === 'revert' || input.strategy === 'logic' ? input.strategy : 'auto'
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  const combine = input.combine === true
  const shape = await detectChangeShape(cwd, base, paths)
  const statusResult = await runGit(cwd, ['status', '--porcelain'])

  const record = {
    id: makeId('mut'),
    kind: 'mutation',
    batch: batch.id,
    invariants: Array.isArray(input.invariants) ? input.invariants : [],
    baseTestCmd,
    testCmd,
    cmd: testCmd,
    shell,
    envKeys: Object.keys(env),
    note,
    dirty: statusResult.code === 0 && statusResult.stdout.trim().length > 0,
    statusTail: tailText(statusResult.stdout, 400),
    cwd,
    base,
    paths,
    strategy: requestedStrategy,
    combine,
    additiveOnly: shape.additiveOnly,
    trackedAdditions: shape.tracked.filter((entry) => entry.status === 'A').map((entry) => entry.file),
    untrackedAdditions: shape.untracked,
    mutations: [],
    trials: [],
    trialCount: 0,
    killedCount: 0,
    patchSha256: null,
    patchBytes: 0,
    baselineExit: null,
    mutatedExit: null,
    killed: false,
    aborted: false,
    restoreOk: null,
    harnessError: false,
    harnessErrorReason: null,
    verdict: 'error',
    reason: null,
    durationMs: 0,
    createdAt: nowIso(),
  }

  if (mutations.length > 0 && requestedStrategy === 'revert') {
    record.reason = 'strategy=revert 与 mutations/patch 冲突：逻辑改写或补丁变异请用 strategy=logic'
    await appendEvidence(repo, campaign, record, null)
    return { record, text: mutationText(record) }
  }

  // 纯新增 + 未提供 logic 变异：反向移除没有意义，明确拒绝并给出可执行指引
  if (shape.additiveOnly && mutations.length === 0 && requestedStrategy !== 'revert' && !paths.some((file) => looksLikeTestPath(file))) {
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
  const baseline = await runCommand(testCmd, { cwd, shell, timeoutMs, signal: input.signal, env })
  record.baselineExit = baseline.code
  record.runner = baseline.runner
  const baselineHarness = detectHarnessError(baseline)
  if (baselineHarness.harnessError) {
    record.harnessError = true
    record.harnessErrorReason = baselineHarness.reason
    record.verdict = 'harness-error'
    record.reason = `基线命令未真正执行（harness-error：${baselineHarness.reason}），不计击杀/结论`
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }
  if (baseline.aborted) {
    record.aborted = true
    record.verdict = 'inconclusive'
    record.reason = '变异检查被中断（基线命令被取消），不判定击杀'
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }
  if (baseline.timedOut) {
    record.verdict = 'inconclusive'
    record.reason = `基线测试超时（timeout_ms=${timeoutMs}）；先用更小范围或更短超时核实测试耗时，再做变异`
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }
  if (baseline.code !== 0) {
    record.reason = `基线测试未通过（exit ${baseline.code}）；先修好再变异`
    record.verdict = 'inconclusive'
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }

  if (mutations.length > 0) {
    record.strategy = 'logic'
    let normalized
    try {
      normalized = normalizeMutations(cwd, mutations)
    } catch (error) {
      record.verdict = 'error'
      record.reason = `变异定义无效: ${messageOf(error)}`
      record.durationMs = Date.now() - started
      await appendEvidence(repo, campaign, record, baseline)
      return { record, text: mutationText(record) }
    }
    const declaredTestPaths = Array.isArray(batch.testPaths) ? batch.testPaths : []
    const mutationPaths = normalized.flatMap((mutation) => mutation.kind === 'patch' ? mutation.paths : [mutation.path])
    const testPaths = mutationPaths.filter((file) => declaredTestPaths.some((pattern) => String(file).includes(pattern)) || looksLikeTestPath(file))
    if (testPaths.length > 0) {
      record.verdict = 'error'
      record.reason = '变异检查拒绝改测试文件（' + testPaths.join(', ') + '）：变异必须打在被测实现上，改测试无法证明覆盖'
      record.durationMs = Date.now() - started
      await appendEvidence(repo, campaign, record, baseline)
      return { record, text: mutationText(record) }
    }
    record.mutations = normalized.map((mutation) => mutation.kind === 'patch'
      ? { kind: 'patch', label: mutation.label, patchSha256: sha256(mutation.text), paths: mutation.paths }
      : {
        kind: 'replace',
        path: mutation.path,
        findSnippet: snippetOf(mutation.find),
        replaceSnippet: snippetOf(mutation.replace),
        findSha256: sha256(mutation.find),
        replaceSha256: sha256(mutation.replace),
      })
    const groups = combine ? [normalized] : normalized.map((mutation) => [mutation])
    let restoreOk = true
    let lastMutated = baseline
    let applyFailed = false
    for (const group of groups) {
      let applied
      try {
        applied = await applyMutations(cwd, group)
      } catch (error) {
        record.reason = `应用 logic 变异失败: ${messageOf(error)}`
        record.verdict = 'error'
        applyFailed = true
        break
      }
      let mutated
      try {
        mutated = await runCommand(testCmd, { cwd, shell, timeoutMs, signal: input.signal, env })
      } finally {
        if (!(await applied.undo())) restoreOk = false
      }
      const harness = detectHarnessError(mutated)
      const killed = !mutated.timedOut && !mutated.aborted && mutated.code !== 0 && !harness.harnessError
      if (harness.harnessError) {
        record.harnessError = true
        record.harnessErrorReason = harness.reason
      }
      record.trials.push({
        paths: group.flatMap((mutation) => mutation.kind === 'patch' ? mutation.paths : [mutation.path]),
        kinds: group.map((mutation) => mutation.kind),
        mutatedExit: mutated.code,
        killed,
        timedOut: mutated.timedOut,
        aborted: mutated.aborted,
        harnessError: harness.harnessError,
        harnessErrorReason: harness.reason,
        failureLines: mutated.code === 0 ? [] : extractFailureLines(mutated.stdout, mutated.stderr),
        durationMs: mutated.durationMs,
        mutatedStdoutSha256: mutated.stdoutSha,
        baselineStdoutSha256: baseline.stdoutSha,
        stdoutRaw: mutated.stdout,
        stderrRaw: mutated.stderr,
      })
      lastMutated = mutated
    }
    record.trialCount = record.trials.length
    record.killedCount = record.trials.filter((trial) => trial.killed).length
    record.restoreOk = restoreOk
    record.aborted = record.trials.some((trial) => trial.aborted) || input.signal?.aborted === true
    const timedOutTrials = record.trials.filter((trial) => trial.timedOut)
    record.killed = record.trialCount > 0
      && record.killedCount === record.trialCount
      && restoreOk
      && !record.harnessError
      && !record.aborted
      && timedOutTrials.length === 0
    record.verdict = applyFailed
      ? 'error'
      : record.aborted
        ? 'inconclusive'
        : timedOutTrials.length > 0
          ? 'inconclusive'
          : record.killed
            ? 'killed'
            : record.harnessError ? 'harness-error' : 'survived'
    if (record.aborted) {
      record.reason = '变异检查被中断（用户取消），不判定击杀；工作区改写已恢复'
    } else if (timedOutTrials.length > 0) {
      record.reason = `变异后测试超时（${timedOutTrials.length}/${record.trialCount} 个 trial），无法判定击杀；先缩短/拆分测试或调大 timeout_ms`
    } else if (record.verdict === 'survived') {
      record.reason = `弱测试：${record.trialCount - record.killedCount}/${record.trialCount} 处逻辑改写后测试仍然通过`
    } else if (record.harnessError) {
      record.reason = `变异运行出现 harness-error（${record.harnessErrorReason}），不计击杀`
    }
    if (!restoreOk) record.reason = '变异恢复失败，工作区可能残留改写，请人工检查'
    record.durationMs = Date.now() - started
    record.mutatedExit = record.trials.length ? record.trials[record.trials.length - 1].mutatedExit : null
    const logicLog = joinTrialLogs(baseline, record.trials)
    for (const trial of record.trials) {
      delete trial.stdoutRaw
      delete trial.stderrRaw
    }
    await appendEvidence(repo, campaign, record, logicLog)
    return { record, text: mutationText(record) }
  }

  // revert 策略（既有实现被修改）
  record.strategy = 'revert'
  const revertTestPaths = paths.filter((file) => looksLikeTestPath(file))
  if (revertTestPaths.length > 0) {
    record.verdict = 'error'
    record.reason = 'revert paths 含测试文件（' + revertTestPaths.join(', ') + '）：反向移除会连测试一起移除，结论失真；paths 只能填实现文件'
    record.durationMs = Date.now() - started
    await appendEvidence(repo, campaign, record, baseline)
    return { record, text: mutationText(record) }
  }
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
    mutated = await runCommand(testCmd, { cwd, shell, timeoutMs, signal: input.signal, env })
  } finally {
    restore = await applyPatch(cwd, patch, false)
  }
  const mutatedHarness = detectHarnessError(mutated)
  const restoredDiff = await runGit(cwd, diffArgs)
  const restoredSha = restoredDiff.code === 0 ? sha256(restoredDiff.stdout) : null
  record.restoreOk = restore.code === 0 && restoredSha === record.patchSha256
  record.mutatedExit = mutated.code
  record.mutatedTimedOut = mutated.timedOut
  record.harnessError = mutatedHarness.harnessError
  record.harnessErrorReason = mutatedHarness.reason
  record.trials = [{
    paths,
    mutatedExit: mutated.code,
    killed: !mutated.timedOut && !mutated.aborted && mutated.code !== 0 && !mutatedHarness.harnessError,
    timedOut: mutated.timedOut,
    aborted: mutated.aborted,
    harnessError: mutatedHarness.harnessError,
    harnessErrorReason: mutatedHarness.reason,
    failureLines: mutated.code === 0 ? [] : extractFailureLines(mutated.stdout, mutated.stderr),
    durationMs: mutated.durationMs,
    mutatedStdoutSha256: mutated.stdoutSha,
    baselineStdoutSha256: baseline.stdoutSha,
    stdoutRaw: mutated.stdout,
    stderrRaw: mutated.stderr,
  }]
  record.trialCount = 1
  record.killedCount = record.trials[0].killed ? 1 : 0
  record.aborted = mutated.aborted === true
  record.killed = record.trials[0].killed && record.restoreOk && !record.additiveOnly
  record.verdict = record.killed
    ? 'killed'
    : record.aborted
      ? 'inconclusive'
      : record.harnessError
        ? 'harness-error'
        : record.additiveOnly ? 'ablation-only' : 'survived'
  if (record.aborted) record.reason = '变异检查被中断（用户取消），不判定击杀；工作区改写已恢复'
  else if (record.additiveOnly) record.reason = '纯新增批次的 revert 只证明缺文件/依赖缺失，不能作为击杀证据；请改用 logic 变异'
  else if (record.harnessError) record.reason = `变异运行出现 harness-error（${record.harnessErrorReason}），不计击杀`
  else if (!record.restoreOk) record.reason = '修复恢复失败，工作区可能残留变异，请人工检查'
  else if (!record.killed && mutated.code === 0) record.reason = '弱测试：移除修复后测试仍然通过（无法击穿 no-op）'
  else if (!record.killed && mutated.timedOut) record.reason = '变异后测试超时，无法判定击杀'
  record.durationMs = Date.now() - started
  const revertLog = joinTrialLogs(baseline, record.trials)
  for (const trial of record.trials) {
    delete trial.stdoutRaw
    delete trial.stderrRaw
  }
  await appendEvidence(repo, campaign, record, revertLog)
  return { record, text: mutationText(record) }
}

/** 渲染变异检查证据。 */
export function mutationText(record) {
  const strategyLabel = record.strategy === 'logic'
    ? `logic（${record.mutations?.length ?? 0} 处改写 / ${record.trialCount ?? 0} 个 trial${record.combine ? ' · combine' : ''}）`
    : record.strategy === 'revert'
      ? 'revert（反向移除修复 diff）'
      : '(未执行)'
  const lines = [
    `变异检查 ${record.id} · 批次 ${record.batch} → ${record.verdict}`,
    `- 策略: ${strategyLabel}${record.additiveOnly ? ' · 纯新增批次' : ''}`,
    `- 测试命令: \`${record.testCmd ?? record.cmd}\``,
  ]
  if (record.baseTestCmd && record.baseTestCmd !== (record.testCmd ?? record.cmd)) {
    lines.push(`- 基础命令: \`${record.baseTestCmd}\`（套用 batch command_prefix）`)
  }
  lines.push(
    `- cwd: ${record.cwd} · shell: ${record.shell || '(系统默认)'} · 工作区: ${record.dirty ? 'dirty' : 'clean'}`,
    `- 基线退出码: ${record.baselineExit ?? '-'} · 击杀: ${record.killed ? `YES (${record.killedCount}/${record.trialCount})` : `NO (${record.killedCount ?? 0}/${record.trialCount ?? 0})`} · 恢复: ${record.restoreOk === null ? '-' : record.restoreOk ? 'OK' : 'FAILED'}`,
  )
  if (record.strategy === 'revert') {
    lines.push(`- 修复 diff: ${shortSha(record.patchSha256)} (${record.patchBytes} bytes)${record.paths?.length ? ` · 范围 ${record.paths.join(', ')}` : ''}`)
  }
  ;(record.trials ?? []).forEach((trial, index) => {
    const state = trial.killed ? 'KILLED' : trial.aborted ? 'aborted' : trial.timedOut ? 'timeout' : trial.harnessError ? 'harness-error' : 'survived'
    const kindTag = Array.isArray(trial.kinds) && trial.kinds.includes('patch') ? ' · patch' : ''
    lines.push(`- trial ${index + 1}: ${trial.paths.join(', ') || '(revert)'}${kindTag} → ${state}（exit ${trial.mutatedExit}）`)
    for (const failure of (trial.failureLines ?? []).slice(0, 3)) lines.push(`  · 变红: ${failure}`)
  })
  if (record.aborted) lines.push('- ⚠ 本次变异检查已被中断（用户取消），不判定击杀')
  if (record.harnessError) lines.push(`- ⚠ harness-error：${record.harnessErrorReason}；该记录不计入击杀`)
  if (record.note) lines.push(`- 备注: ${record.note}`)
  if (record.reason) lines.push(`- 结论: ${record.reason}`)
  lines.push(`- 日志: ${record.logPath ?? '-'}`)
  return lines.join('\n')
}

// ───────────────────────────────────────────────────────────────
// 合流列车
// ───────────────────────────────────────────────────────────────

async function runAcceptance(repo, campaign, batch, options = {}) {
  const results = []
  for (const cmd of batch.acceptance) {
    if (options.signal?.aborted) break
    const { record } = await runProbe(repo, campaign, {
      cmd,
      cwd: repo,
      batch: batch.id,
      label: `acceptance: ${cmd}`,
      expectExit: 0,
      signal: options.signal,
    })
    results.push(record)
    if (!record.pass) break
  }
  return results
}

/** 梯队合流：按顺序 merge --no-ff，每次合流后跑验收并记录证据。 */
export async function mergeTrain(repo, campaign, batchIds, options = {}) {
  const ids = batchIds?.length
    ? batchIds
    : campaign.batches.filter((batch) => batch.status !== 'merged').map((batch) => batch.id)
  if (!ids.length) throw new Error('没有待合流批次')
  // integration 模式在独立 worktree 里合流，不要求主工作树切到基线分支；
  // 只有直接合流（会改主工作树）才强制当前分支/干净检查。
  if (options.integration === true) return mergeTrainIntegration(repo, campaign, ids, options)

  const branch = await currentBranch(repo)
  if (branch !== campaign.baseBranch) {
    throw new Error(`主工作树当前分支是 ${branch ?? '(detached)'}，基线分支是 ${campaign.baseBranch}。` +
      '直接合流会改动主工作树，必须先切到基线分支（git switch ' + campaign.baseBranch + '）；' +
      '如果不想切分支，用 battle_merge(integration:true)：在独立集成 worktree 合流，主工作树可留在 main。')
  }
  const dirty = (await gitOut(repo, ['status', '--porcelain', '--untracked-files=no'])).trim()
  if (dirty) throw new Error('主工作树有未提交改动；先提交或 stash 后合流（或改用 integration:true）')
  const results = []
  for (const id of ids) {
    if (options.signal?.aborted) {
      results.push({ batchId: id, ok: false, stage: 'aborted', error: '合流被中断（用户取消）' })
      break
    }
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
    const acceptance = await runAcceptance(repo, campaign, batch, { signal: options.signal })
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

/** 返回 checkout 了指定分支的 worktree 路径（不存在则 null）。 */
async function worktreeForBranch(repo, branch) {
  const targetRef = 'refs/heads/' + branch
  const list = await runGit(repo, ['worktree', 'list', '--porcelain'])
  if (list.code !== 0) return null
  let path = null
  for (const line of list.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
    else if (line.trim() === 'branch ' + targetRef) return path
  }
  return null
}

/** 把 campaign.baseBranch 快进到 integrationBranch：主工作树在基线分支时直接 merge --ff-only；
 * 基线分支在别的 worktree 时在那边 FF（要求干净）；未 checkout 时用 CAS update-ref。
 * @returns {Promise<{ok:true, method:string, commit:string} | {ok:false, error:string}>}
 */
async function fastForwardBaseBranch(repo, campaign, integrationBranch) {
  const target = campaign.baseBranch
  const targetRef = 'refs/heads/' + target
  const exists = await gitOk(repo, ['show-ref', '--verify', '--quiet', targetRef])
  if (!exists) return { ok: false, error: '基线分支不存在: ' + target }
  const ancestor = await runGit(repo, ['merge-base', '--is-ancestor', target, integrationBranch])
  if (ancestor.code !== 0) {
    return { ok: false, error: '基线分支 ' + target + ' 与集成 HEAD 不是 fast-forward 关系（可能已分叉）；请先 rebase/merge 集成分支' }
  }

  const primaryBranch = await currentBranch(repo)
  if (primaryBranch === target) {
    const dirty = (await gitOut(repo, ['status', '--porcelain', '--untracked-files=no'])).trim()
    if (dirty) return { ok: false, error: '基线分支 ' + target + ' 在主工作树且有未提交改动，无法 fast-forward；先提交或 stash' }
    const ff = await runGit(repo, ['merge', '--ff-only', integrationBranch])
    if (ff.code !== 0) return { ok: false, error: (ff.stderr || ff.stdout).trim().slice(0, 300) }
    return { ok: true, method: 'primary-merge', commit: await gitOut(repo, ['rev-parse', '--short', 'HEAD']) }
  }

  // 基线分支可能被另一个 worktree checkout：在那边 FF（要求干净）
  const list = await runGit(repo, ['worktree', 'list', '--porcelain'])
  if (list.code === 0) {
    let path = null
    for (const line of list.stdout.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
      else if (line.trim() === 'branch ' + targetRef) {
        if (path) {
          const dirty = (await runGit(path, ['status', '--porcelain', '--untracked-files=no'])).code === 0
            ? (await runGit(path, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()
            : 'status-failed'
          if (dirty) return { ok: false, error: '基线分支 ' + target + ' 被 worktree ' + path + ' checkout 且有未提交改动，无法 fast-forward' }
          const ff = await runGit(path, ['merge', '--ff-only', integrationBranch])
          if (ff.code !== 0) return { ok: false, error: (ff.stderr || ff.stdout).trim().slice(0, 300) }
          return { ok: true, method: 'worktree-merge:' + path, commit: await gitOut(path, ['rev-parse', '--short', 'HEAD']) }
        }
      }
    }
  }

  // 未被任何 worktree checkout：CAS update-ref（原子 fast-forward）
  const oldTip = await gitOut(repo, ['rev-parse', target])
  const newTip = await gitOut(repo, ['rev-parse', integrationBranch])
  const update = await runGit(repo, ['update-ref', targetRef, newTip, oldTip])
  if (update.code !== 0) return { ok: false, error: (update.stderr || update.stdout).trim().slice(0, 300) || 'update-ref 失败' }
  return { ok: true, method: 'update-ref', commit: newTip.slice(0, 12) }
}

/**
 * 集成工作树合流（integration merge）：
 * 在独立 worktree 里按序 merge 各批次分支 → 逐批验收 → union 全量 → 主工作树 --ff-only 到集成 HEAD。
 * 主分支在集成验证通过前不动；冲突/验收/union 失败时主分支保持原状。
 */
async function mergeTrainIntegration(repo, campaign, ids, options) {
  const short = campaign.id.replace(/^battle-/, '')
  const integrationPath = resolve(repo, join(STATE_DIR, 'integration', short))
  const integrationBranch = `agent/integration-${short}`
  const results = []
  let touchedIntegration = false
  const cleanup = async () => {
    if (touchedIntegration && existsSync(integrationPath)) {
      try { await runGit(repo, ['worktree', 'remove', '--force', integrationPath], { timeoutMs: 60_000 }) } catch { /* 清理失败不阻断 */ }
    }
    try { await runGit(repo, ['worktree', 'prune'], { timeoutMs: 60_000 }) } catch { /* 忽略 */ }
    try { await runGit(repo, ['branch', '-D', integrationBranch], { timeoutMs: 60_000 }) } catch { /* 忽略 */ }
  }
  try {
    if (existsSync(integrationPath)) {
      try { rmSync(integrationPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 交给 worktree prune */ }
    }
    if (await gitOk(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${integrationBranch}`])) {
      await runGit(repo, ['branch', '-D', integrationBranch])
    }
    await gitOut(repo, ['worktree', 'add', '-b', integrationBranch, integrationPath, campaign.baseBranch])
    touchedIntegration = true

    // 1. 在集成树里顺序 merge 各批次分支
    for (const id of ids) {
      const batch = findBatch(campaign, id)
      const exists = await gitOk(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${batch.branch}`])
      if (!exists) {
        results.push({ batchId: id, ok: false, stage: 'branch-missing', error: `分支 ${batch.branch} 不存在` })
        await cleanup()
        return results
      }
      const merge = await runGit(integrationPath, ['merge', '--no-ff', '--no-edit', '-m', `merge: batch ${batch.id} (${batch.title})`, batch.branch])
      if (merge.code !== 0) {
        await runGit(integrationPath, ['merge', '--abort'])
        const record = {
          id: makeId('mrg'), kind: 'merge', batch: batch.id, invariants: [], cmd: `git merge --no-ff ${batch.branch}`,
          cwd: integrationPath, pass: false, exitCode: merge.code, conflict: true, createdAt: nowIso(),
          stderrTail: tailText(merge.stderr || merge.stdout, 600), stdoutTail: '', logPath: null,
        }
        await appendEvidence(repo, campaign, record, merge)
        batch.status = 'merge-failed'
        await saveCampaign(repo, campaign)
        results.push({ batchId: id, ok: false, stage: 'conflict', error: record.stderrTail })
        await cleanup()
        return results
      }
      const commit = await gitOut(integrationPath, ['rev-parse', '--short', 'HEAD'])
      const mergeRecord = {
        id: makeId('mrg'), kind: 'merge', batch: batch.id, invariants: [], cmd: `git merge --no-ff ${batch.branch}`,
        cwd: integrationPath, pass: true, exitCode: 0, commit, createdAt: nowIso(),
        stdoutTail: tailText(merge.stdout, 300), stderrTail: '',
      }
      await appendEvidence(repo, campaign, mergeRecord, merge)
      batch.mergeCommit = commit
      batch.mergedAt = nowIso()
      results.push({ batchId: id, ok: true, stage: 'integrated', commit })
    }

    // 2. 集成树上逐批验收（联合编译/依赖全量可见）
    for (const id of ids) {
      const batch = findBatch(campaign, id)
      for (const cmd of batch.acceptance) {
        const { record } = await runProbe(repo, campaign, {
          cmd,
          cwd: integrationPath,
          batch: id,
          label: `integration-acceptance: ${cmd}`,
          expectExit: 0,
          signal: options.signal,
        })
        if (!record.pass) {
          batch.status = 'merged-acceptance-failed'
          await saveCampaign(repo, campaign)
          results.push({ batchId: id, ok: false, stage: 'acceptance', failedEvidence: record.id })
          await cleanup()
          return results
        }
      }
    }

    // 3. union 全量门禁（可选）：在集成树里跑一次覆盖所有批次的命令
    let unionRecord = null
    if (typeof options.unionCmd === 'string' && options.unionCmd.trim()) {
      const probe = await runProbe(repo, campaign, {
        cmd: options.unionCmd,
        cwd: integrationPath,
        batch: null,
        label: options.unionLabel ?? 'integration-union-full',
        invariants: Array.isArray(options.unionInvariants) ? options.unionInvariants : [],
        expectExit: 0,
        signal: options.signal,
      })
      unionRecord = probe.record
      if (!unionRecord.pass) {
        results.push({ batchId: 'union', ok: false, stage: 'union', failedEvidence: unionRecord.id })
        await cleanup()
        return results
      }
    }

    // 4. 集成验证通过后，把基线分支快进到集成 HEAD。
    //    基线分支可能没有被主工作树 checkout（例如主工作树停在 main，基线是 feat/x）；
    //    此时不能要求切分支，按“基线分支所在 worktree / 未 checkout 则 CAS update-ref”处理。
    const ff = await fastForwardBaseBranch(repo, campaign, integrationBranch)
    if (!ff.ok) {
      results.push({ batchId: 'union', ok: false, stage: 'fast-forward', error: ff.error })
      await cleanup()
      return results
    }
    results.push({ batchId: 'target', ok: true, stage: 'target-updated', commit: ff.commit, method: ff.method })
    for (const id of ids) {
      const batch = findBatch(campaign, id)
      batch.status = 'merged'
      batch.mergedAt = batch.mergedAt ?? nowIso()
    }
    campaign.stage = 'integrating'
    await saveCampaign(repo, campaign)
    results.push({ batchId: 'union', ok: true, stage: 'fast-forwarded', commit: ff.commit, target: campaign.baseBranch, ...(unionRecord ? { unionEvidence: unionRecord.id } : {}) })
    await cleanup()
    return results
  } catch (error) {
    await cleanup()
    throw error
  }
}

// ───────────────────────────────────────────────────────────────
// 战报
// ───────────────────────────────────────────────────────────────

async function batchCommitCount(repo, campaign, batch) {
  const base = batch.baseCommit ?? campaign.baseCommit
  const result = await runGit(repo, ['rev-list', '--count', `${base}..${batch.branch}`])
  return result.code === 0 ? Number(result.stdout.trim()) || 0 : 0
}

/** 敏感改动识别：测试 / 构建 / CI / 锁文件——盲态指挥官应追问是否削弱了门禁。 */
function isSensitiveChange(file) {
  const normalized = String(file ?? '').replace(/\\/g, '/')
  return looksLikeTestPath(normalized)
    || /(^|\/)(build\.gradle(\.kts)?|settings\.gradle(\.kts)?|pom\.xml|makefile|cmakelists\.txt|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|pyproject\.toml|cargo\.toml|cargo\.lock|go\.mod|go\.sum)$/i.test(normalized)
    || /(^|\/)\.github\//i.test(normalized)
    || /(^|\/)(mixin.*\.json|.*\.mixins\.json|fabric\.mod\.json|mods\.toml)$/i.test(normalized)
}

/** git diff --numstat 摘要：批次分支相对基线，客观、不可伪造。 */
async function batchDiffStat(repo, campaign, batch) {
  const base = batch.baseCommit ?? campaign.baseCommit
  const result = await runGit(repo, ['diff', '--numstat', base + '..' + batch.branch])
  const files = []
  if (result.code === 0) {
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const file = parts.slice(2).join('\t').trim()
      if (!file) continue
      files.push({
        file,
        additions: Number(parts[0]) || 0,
        deletions: Number(parts[1]) || 0,
        sensitive: isSensitiveChange(file),
      })
    }
  }
  return {
    files,
    additions: files.reduce((sum, entry) => sum + entry.additions, 0),
    deletions: files.reduce((sum, entry) => sum + entry.deletions, 0),
  }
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
  const entrypointCoverage = new Map((campaign.entrypoints ?? []).map((entrypoint) => [entrypoint.id, []]))
  for (const record of index) {
    if (!isPositiveEvidence(record)) continue
    if (Array.isArray(record.invariants)) {
      for (const invariantId of record.invariants) {
        if (invariantCoverage.has(invariantId)) invariantCoverage.get(invariantId).push(record.id)
      }
    }
    if (Array.isArray(record.entrypoints)) {
      for (const entrypointId of record.entrypoints) {
        if (entrypointCoverage.has(entrypointId)) entrypointCoverage.get(entrypointId).push(record.id)
      }
    }
  }
  for (const batch of campaign.batches) {
    const records = evidenceRowsFor(index, batch.id)
    const active = records.filter((record) => record.invalidated !== true)
    const probes = active.filter((record) => record.kind === 'probe' || record.kind === 'acceptance')
    const stats = latestProbeStats(probes)
    const mutations = active.filter((record) => record.kind === 'mutation')
    const merges = active.filter((record) => record.kind === 'merge')
    const diffStat = await batchDiffStat(repo, campaign, batch)
    batchStats.push({
      id: batch.id,
      title: batch.title,
      coupling: batch.coupling,
      status: batch.status,
      branch: batch.branch,
      commits: await batchCommitCount(repo, campaign, batch),
      probes: stats.terminal.length,
      probesPass: stats.pass,
      baselines: stats.baselines.length,
      mutations: mutations.length,
      mutationsKilled: mutations.filter(isValidKill).length,
      mergeOk: merges.some((record) => record.pass),
      mutationWeak: mutations.filter((record) => record.verdict === 'survived').length,
      diffStat,
      invalidated: records.length - active.length,
      harnessErrors: active.filter((record) => record.harnessError === true).length,
    })
  }
  const gaps = campaignGaps(campaign, index)
  const latestProbes = latestProbeMap(index)
  const mdCell = (value, max = 90) => snippetOf(String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' '), max)
  const lines = [
    `# 战报 · 战役 ${campaign.id}`,
    '',
    `> 生成时间 ${generatedAt} · 阶段 ${campaign.stage} · 基线 ${campaign.baseBranch}@${shortSha(campaign.baseCommit)} · 证据 ${index.length} 条（已作废 ${index.filter((record) => record.invalidated === true).length}）`,
    '',
    '## 1. 目标',
    campaign.goal,
    '',
    '## 2. 批次结果',
    '| 批次 | 标题 | 耦合 | 状态 | 提交数 | 探针(通过/终态) | 红基线 | 变异(击杀/总) | 合流 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const stat of batchStats) {
    lines.push(`| ${stat.id} | ${stat.title} | ${stat.coupling} | ${stat.status} | ${stat.commits} | ${stat.probesPass}/${stat.probes} | ${stat.baselines} | ${stat.mutationsKilled}/${stat.mutations} | ${stat.mergeOk ? '✓' : '-'} |`)
  }
  lines.push(
    '',
    '### 2.1 台账口径',
    '- **终态探针**：`expect_exit=0` 的活跃探针，计入 `通过/终态` 分母；同一 batch+label 只有最后一条是终态。',
    '- **红基线**：`expect_exit≠0`，只证明“期望失败确实发生”（TDD 红基线），单独计数，**不进终态分母**。',
    '- **已作废**：`battle_invalidate` 排除；**SUPERSEDED**：被同 batch+label 的后续证据覆盖，均不计入终态。',
  )
  lines.push('', '### 2.2 结构变更摘要（git diff --numstat，客观事实）')
  lines.push('| 批次 | 文件 | +/- | 标记 |', '| --- | --- | --- | --- |')
  let sensitiveCount = 0
  for (const stat of batchStats) {
    for (const entry of stat.diffStat.files) {
      if (entry.sensitive) sensitiveCount += 1
      lines.push('| ' + stat.id + ' | ' + mdCell(entry.file, 80) + ' | +' + entry.additions + ' / -' + entry.deletions + ' | ' + (entry.sensitive ? '⚠ 测试/构建/CI' : '') + ' |')
    }
  }
  if (batchStats.every((stat) => stat.diffStat.files.length === 0)) lines.push('| - | (无改动) | - | - |')
  if (sensitiveCount > 0) lines.push('', '> ⚠ 有 ' + sensitiveCount + ' 个测试/构建/CI 相关文件被改动：主指挥官应追问是否削弱了断言或门禁（diffStat 只陈述事实，不做裁决）。')
  lines.push('', '## 3. 需求覆盖矩阵', '### 3.1 不变量（Invariants）', '| 不变量 | 声明 | 分配批次 | 覆盖证据 |', '| --- | --- | --- | --- |')
  for (const invariant of campaign.invariants) {
    const covered = invariantCoverage.get(invariant.id) ?? []
    const batches = campaign.batches.filter((batch) => batch.invariants.includes(invariant.id)).map((batch) => batch.id)
    lines.push(`| ${invariant.id} | ${invariant.statement} | ${batches.length ? batches.join(', ') : '**未分配**'} | ${covered.length ? covered.map((id) => shortSha(id.replace(/^ev-/, ''))).join(', ') : '**无**'} |`)
  }
  if (campaign.invariants.length === 0) lines.push('| - | (未声明业务不变量) | - | - |')
  const entrypointList = campaign.entrypoints ?? []
  lines.push('', '### 3.2 公开入口（Entrypoints）', '| 入口 | 说明 | 分配批次 | 验证证据 | 状态 |', '| --- | --- | --- | --- | --- |')
  for (const entrypoint of entrypointList) {
    const batches = campaign.batches.filter((batch) => batch.entrypoints.includes(entrypoint.id)).map((batch) => batch.id)
    const evidence = entrypointCoverage.get(entrypoint.id) ?? []
    const state = evidence.length === 0 ? '**未验证**' : batches.length === 0 ? '**未分配**' : '✓'
    lines.push(`| ${entrypoint.id} | ${mdCell(entrypoint.statement, 80)} | ${batches.length ? batches.join(', ') : '**未分配**'} | ${evidence.length ? evidence.map((id) => shortSha(id.replace(/^ev-/, ''))).join(', ') : '**无**'} | ${state} |`)
  }
  if (entrypointList.length === 0) {
    lines.push(`| - | ${requiresCoverageGate(campaign) ? '显式声明无公开入口（entrypoints: []）' : '旧版战役未声明公开入口（需求覆盖门禁未覆盖）'} | - | - | - |`)
  }
  lines.push('', '### 3.3 变异语义锚点（变异点 → 变红用例 → 不变量）')
  lines.push('| 批次 | 变异点 | 变红用例 | 不变量 |', '| --- | --- | --- | --- |')
  let anchorCount = 0
  for (const record of index) {
    if (record.kind !== 'mutation' || record.invalidated === true || !isValidKill(record)) continue
    anchorCount += 1
    const points = (record.mutations ?? []).map((mutation) => mutation.kind === 'patch'
      ? `patch ${mutation.label ?? ''}`
      : `${mutation.path ?? '?'}: ${snippetOf(mutation.findSnippet ?? '(旧记录无片段)', 60)} → ${snippetOf(mutation.replaceSnippet ?? '(旧记录无片段)', 60)}`).slice(0, 3)
    const red = (record.trials ?? []).filter((trial) => trial.killed).flatMap((trial) => trial.failureLines ?? []).slice(0, 2)
    lines.push(`| ${record.batch ?? '-'} | ${points.length ? points.map((point) => mdCell(point, 80)).join('<br>') : '(旧记录无片段)'} | ${red.length ? red.map((line) => mdCell(line, 80)).join('<br>') : '(未记录)'} | ${(record.invariants ?? []).join(', ') || '-'} |`)
  }
  if (anchorCount === 0) lines.push('| - | 无有效击杀变异 | - | - |')
  lines.push('', '## 4. 实证台账（压缩）')
  for (const record of index) {
    const tags = []
    if (record.invalidated === true) tags.push(`**已作废**（${record.invalidatedReason ?? '未注明'}）`)
    if (record.kind === 'probe' || record.kind === 'acceptance') {
      const baseline = isBaselineProbe(record)
      const latest = latestProbes.get(probeKeyOf(record))
      const superseded = record.invalidated !== true && latest && latest.id !== record.id
      if (superseded) tags.push(`SUPERSEDED（被 ${latest.id} 覆盖）`)
      if (baseline) tags.push(`BASELINE（expect_exit=${record.expectExit}，不计终态分母）`)
      if (record.harnessError === true) tags.push('harness-error 不计分')
      const state = baseline ? 'BASELINE' : superseded ? 'SUPERSEDED' : record.pass ? 'PASS' : 'FAIL'
      lines.push(`- [${record.id}] probe 批次 ${record.batch ?? '-'} · exit ${record.exitCode} · ${state} · stdout ${shortSha(record.stdoutSha256)}${tags.length ? ` · ${tags.join(' · ')}` : ''}`)
    } else if (record.kind === 'mutation') {
      const state = record.killed ? 'killed' : record.verdict
      lines.push(`- [${record.id}] mutation 批次 ${record.batch ?? '-'} · ${state} · 基线 ${record.baselineExit ?? '-'} → 变异 ${record.mutatedExit ?? '-'}${record.invariants?.length ? ` · 不变量 ${record.invariants.join(',')}` : ''}${tags.length ? ` · ${tags.join(' · ')}` : ''}`)
    } else if (record.kind === 'merge') {
      lines.push(`- [${record.id}] merge 批次 ${record.batch ?? '-'} · ${record.pass ? 'OK' : 'CONFLICT'} · ${record.commit ?? ''}${tags.length ? ` · ${tags.join(' · ')}` : ''}`)
    }
  }
  lines.push('', `## 5. 机械缺口与风险 (${gaps.length})`)
  lines.push(...(gaps.length ? gaps.map((gap) => `- ${gap}`) : ['- 无']))
  const acceptedDebts = Array.isArray(campaign.acceptedDebts) ? campaign.acceptedDebts : []
  lines.push('', `## 5.1 已接受局限 / 挂账债务 (${acceptedDebts.length})`)
  lines.push(...(acceptedDebts.length
    ? acceptedDebts.map((rawDebt) => {
      let inspection
      try { inspection = inspectAcceptedDebt(campaign, rawDebt) } catch (error) {
        return `- [无效条目] ${messageOf(error)}`
      }
      const tags = []
      if (inspection.violates) tags.push('⚠ 违反原始契约' + (inspection.reasons.length ? `（${inspection.reasons.join('; ')}）` : ''))
      else if (inspection.debt.contractImpact === 'none') tags.push('契约影响: none')
      else tags.push('契约影响: 未分类（旧版）')
      return `- [${tags.join(' · ')}] ${inspection.debt.text}`
    })
    : ['- 无']))
  const harnessRecords = index.filter((record) => record.harnessError === true && record.invalidated !== true)
  if (harnessRecords.length) {
    lines.push(`- ${harnessRecords.length} 条 harness-error 证据（环境/命令未真正执行，不计入通过/击杀）: ${harnessRecords.map((record) => record.id).slice(0, 8).join(', ')}`)
  }
  lines.push('', '## 6. 下一步')
  if (gaps.length) lines.push('- 逐条补齐缺口；对弱测试补变异检查；重新 battle_report 后交给主指挥官审计。')
  else lines.push('- 可执行 battle_audit 复核；通过后 battle_seal 结案。')
  const markdown = `${lines.join('\n')}\n`

  if (options.write !== false) {
    const reportRelative = `${DOCS_DIR}/BATTLE-${campaign.id.replace(/^battle-/, '')}-ANALYSIS.md`
    const primaryBranch = await currentBranch(repo)
    // 战报属于基线分支：主工作树不在基线时写基线 worktree；未 checkout 则先 staging，seal 时再落盘。
    const targetRoot = primaryBranch === campaign.baseBranch ? repo : await worktreeForBranch(repo, campaign.baseBranch)
    if (targetRoot) {
      const reportFile = join(targetRoot, reportRelative)
      mkdirSync(dirname(reportFile), { recursive: true })
      writeFileSync(reportFile, markdown, 'utf8')
      campaign.reportPendingPath = null
    } else {
      const staging = join(campaignStateDir(repo, campaign), 'report-pending.md')
      mkdirSync(dirname(staging), { recursive: true })
      writeFileSync(staging, markdown, 'utf8')
      campaign.reportPendingPath = relative(repo, staging)
    }
    // 清掉主工作树里可能残留的旧战报，避免污染 main
    if (primaryBranch !== campaign.baseBranch) {
      const stale = join(repo, reportRelative)
      if (existsSync(stale)) {
        const tracked = await gitOk(repo, ['ls-files', '--error-unmatch', '--', reportRelative])
        if (!tracked) { try { unlinkSync(stale) } catch { /* 忽略 */ } }
      }
    }
    campaign.reportPath = reportRelative
    if (campaign.stage !== 'done') campaign.stage = gaps.length ? 'reported-gaps' : 'reported'
    await saveCampaign(repo, campaign)
    writeJsonAtomic(join(campaignStateDir(repo, campaign), 'report.json'), {
      campaignId: campaign.id,
      generatedAt,
      stage: campaign.stage,
      batches: batchStats,
      contract: campaign.contract,
      invariants: campaign.invariants.map((item) => ({ ...item, evidence: invariantCoverage.get(item.id) ?? [] })),
      entrypoints: (campaign.entrypoints ?? []).map((item) => ({ ...item, evidence: entrypointCoverage.get(item.id) ?? [] })),
      gaps,
      acceptedDebts: campaign.acceptedDebts ?? [],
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
  const diffStats = []
  const blocking = (code, message, batch) => findings.push({ level: 'blocking', code, message, ...(batch ? { batch } : {}) })
  const warning = (code, message, batch) => findings.push({ level: 'warning', code, message, ...(batch ? { batch } : {}) })

  if (index.length === 0) blocking('NO_EVIDENCE', '台账为空：没有任何实证证据，拒绝验收')

  for (const batch of campaign.batches) {
    const allRecords = evidenceRowsFor(index, batch.id)
    const records = allRecords.filter((record) => record.invalidated !== true)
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
    const diffStat = await batchDiffStat(repo, campaign, batch)
    diffStats.push({ batchId: batch.id, ...diffStat })
    const sensitive = diffStat.files.filter((entry) => entry.sensitive)
    if (sensitive.length > 0) {
      warning('SENSITIVE_FILES', `批次 ${batch.id} 改动了 ${sensitive.length} 个测试/构建/CI 文件（盲态需追问是否削弱门禁）: ${sensitive.slice(0, 5).map((entry) => entry.file + ' (+' + entry.additions + '/-' + entry.deletions + ')').join(', ')}`, batch.id)
    }
    const harnessRecords = records.filter((record) => record.harnessError === true)
    if (harnessRecords.length) {
      warning('HARNESS_ERROR_EVIDENCE', `批次 ${batch.id} 有 ${harnessRecords.length} 条 harness-error 证据（环境/命令未真正执行，不计分）: ${harnessRecords.map((record) => record.id).join(', ')}`, batch.id)
    }
    const invalidated = allRecords.length - records.length
    if (invalidated > 0) {
      warning('INVALIDATED_EVIDENCE', `批次 ${batch.id} 有 ${invalidated} 条已作废证据（保留可追溯，不计入通过/击杀）`, batch.id)
    }

    // 终态对账：同一 batch+label 只认最后一条；历史 FAIL 必须被后续绿证据覆盖。
    const latestByLabel = new Map()
    for (const record of probes) latestByLabel.set(probeKeyOf(record), record)
    for (const [key, latest] of latestByLabel) {
      const label = key.split('::').slice(1).join('::')
      if (isBaselineProbe(latest)) {
        // 红基线/历史证据：只核对“期望失败是否如实发生”，不参与终态分母，也不阻断合流。
        if (latest.pass !== true) {
          warning('BASELINE_UNCONFIRMED', `批次 ${batch.id} 的「${label}」被标记为红基线但未按期望失败（exit ${latest.exitCode}，${latest.id}）；请确认基线是否已失效`, batch.id)
        } else {
          warning('BASELINE_PROBE', `批次 ${batch.id} 的「${label}」是红基线（expect_exit=${latest.expectExit}），不计入终态分母`, batch.id)
        }
        continue
      }
      if (latest.pass !== true) {
        blocking('STALE_PROBE', `批次 ${batch.id} 的「${label}」最新探针未通过（exit ${latest.exitCode}，${latest.id}）；历史 FAIL 未被后续绿证据覆盖`, batch.id)
      }
    }
  }

  const covered = new Set()
  const invariantEvidence = new Map((campaign.invariants ?? []).map((invariant) => [invariant.id, []]))
  const entrypointEvidence = new Map((campaign.entrypoints ?? []).map((entrypoint) => [entrypoint.id, []]))
  for (const record of index) {
    if (!isPositiveEvidence(record)) continue
    if (Array.isArray(record.invariants)) {
      for (const id of record.invariants) {
        covered.add(id)
        if (invariantEvidence.has(id)) invariantEvidence.get(id).push(record.id)
      }
    }
    if (Array.isArray(record.entrypoints)) {
      for (const id of record.entrypoints) {
        if (entrypointEvidence.has(id)) entrypointEvidence.get(id).push(record.id)
      }
    }
  }
  const strictContract = requiresCoverageGate(campaign)
  const invariantCoverageReport = []
  for (const invariant of campaign.invariants) {
    const batches = campaign.batches.filter((batch) => batch.invariants.includes(invariant.id)).map((batch) => batch.id)
    invariantCoverageReport.push({
      id: invariant.id,
      statement: invariant.statement,
      batches,
      evidence: invariantEvidence.get(invariant.id) ?? [],
      covered: covered.has(invariant.id),
    })
    if (!batches.length) {
      blocking('INVARIANT_UNASSIGNED', `需求覆盖门禁：不变量 ${invariant.id} 尚未分配给任何批次（batches[].invariants）: ${invariant.statement}`)
    }
    if (!covered.has(invariant.id)) blocking('INVARIANT_UNCOVERED', `不变量 ${invariant.id} 没有通过证据覆盖: ${invariant.statement}`)
  }

  const entrypointCoverageReport = []
  if (!strictContract) {
    warning('LEGACY_COVERAGE_GATE', '旧版战役（contract v1）未记录公开入口/批次分配契约；需求覆盖门禁仅发出 legacy 警告。新战役请用 battle_init 重建契约')
  }
  if (strictContract && campaign.contract?.entrypointsDeclared !== true) {
    blocking('ENTRYPOINTS_UNDECLARED', '需求覆盖门禁：契约未显式声明公开入口（entrypoints）；即使没有公开入口也必须在 battle_init 传 entrypoints: []')
  }
  if ((campaign.entrypoints ?? []).length === 0) {
    if (strictContract) warning('ENTRYPOINTS_EMPTY', '契约显式声明无公开入口（entrypoints: []）：请主指挥官确认没有漏报公开入口')
    else if (campaign.contract?.entrypointsDeclared !== true) warning('ENTRYPOINTS_UNDECLARED', '旧版战役未声明公开入口；公开入口验证未纳入门禁')
  }
  for (const entrypoint of campaign.entrypoints ?? []) {
    const batches = campaign.batches.filter((batch) => batch.entrypoints.includes(entrypoint.id)).map((batch) => batch.id)
    const evidence = entrypointEvidence.get(entrypoint.id) ?? []
    entrypointCoverageReport.push({
      id: entrypoint.id,
      statement: entrypoint.statement,
      batches,
      evidence,
      verified: evidence.length > 0,
    })
    const level = strictContract ? blocking : warning
    if (!batches.length) {
      level('ENTRYPOINT_UNASSIGNED', `需求覆盖门禁：公开入口 ${entrypoint.id} 尚未分配给任何批次（batches[].entrypoints）: ${entrypoint.statement}`)
    }
    if (!evidence.length) {
      level('ENTRYPOINT_UNVERIFIED', `需求覆盖门禁：公开入口 ${entrypoint.id} 没有通过证据验证（需 battle_probe(..., entrypoints:["${entrypoint.id}"]) 的通过证据）: ${entrypoint.statement}`)
    }
  }

  const acceptedDebts = Array.isArray(campaign.acceptedDebts) ? campaign.acceptedDebts : []
  const debtReports = []
  for (const rawDebt of acceptedDebts) {
    let inspection
    try {
      inspection = inspectAcceptedDebt(campaign, rawDebt)
    } catch (error) {
      blocking('DEBT_INVALID', '已接受局限条目格式无效: ' + messageOf(error))
      continue
    }
    debtReports.push({
      text: inspection.debt.text,
      contractImpact: inspection.debt.contractImpact,
      violations: inspection.violates ? inspection.reasons : [],
      violates: inspection.violates,
    })
    if (strictContract && inspection.debt.contractImpact === null) {
      blocking('DEBT_UNCLASSIFIED', `需求覆盖门禁：已接受局限必须声明 contract_impact（"none"|"violates"），不能以未分类字符串挂账: ${inspection.debt.text}`)
    }
    if (inspection.violates) {
      blocking('DEBT_VIOLATES_CONTRACT', `需求覆盖门禁：已接受局限实际上违反/触及原始契约（${inspection.reasons.join('; ')}）: ${inspection.debt.text} —— 不能挂账；修实现，或由人类修改原始契约后重新开战役`)
    }
  }
  if (acceptedDebts.length > 0) {
    warning('ACCEPTED_DEBT', `战报挂账债务 ${acceptedDebts.length} 条（审计 PASS ≠ 无债，盲态指挥官必须看到）: ${debtReports.slice(0, 3).map((debt) => debt.text).join(' | ')}`)
  }
  const coverage = {
    contractVersion: campaign.contract?.version ?? 1,
    invariants: invariantCoverageReport,
    entrypoints: entrypointCoverageReport,
    acceptedDebts: debtReports,
  }

  // 封版后漂移：seal 之后基线分支继续前进，封版证据不再对应当前 HEAD。
  if (isTerminalStage(campaign.stage) && campaign.sealCommit && campaign.baseBranch) {
    const headResult = await runGit(repo, ['rev-parse', '--short', campaign.baseBranch])
    const head = headResult.code === 0 ? headResult.stdout.trim() : ''
    const seal = String(campaign.sealCommit)
    if (head && !(head.startsWith(seal) || seal.startsWith(head))) {
      warning('POST_SEAL_DRIFT', `封版后基线 ${campaign.baseBranch} 已从 ${seal} 前进到 ${head}；封版证据不再对应当前 HEAD，需人工确认是否重跑全量`)
    }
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
    invalidated: index.filter((record) => record.invalidated === true).length,
    harnessErrors: index.filter((record) => record.harnessError === true && record.invalidated !== true).length,
    acceptedDebts: Array.isArray(campaign.acceptedDebts) ? campaign.acceptedDebts.length : 0,
    coverage,
    diffStats,
    findings,
    blocking: findings.filter((finding) => finding.level === 'blocking').length,
    warnings: findings.filter((finding) => finding.level === 'warning').length,
  }
  writeJsonAtomic(join(campaignStateDir(repo, campaign), 'audit.json'), audit)
  const lines = [
    `# 零信任审计 · ${campaign.id} · ${verdict}`,
    '',
    `阻断 ${audit.blocking} 条 · 警告 ${audit.warnings} 条 · 证据 ${audit.evidenceCount} 条（已作废 ${audit.invalidated}）· 完整性 ${integrity.broken.length ? '异常' : 'OK'}`,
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
  lines.push('## 需求覆盖门禁（需求 → 批次 → 证据）')
  lines.push('### 不变量')
  if (invariantCoverageReport.length === 0) lines.push('- (未声明业务不变量)')
  for (const invariant of invariantCoverageReport) {
    lines.push(`- ${invariant.id}: 分配批次 ${invariant.batches.length ? invariant.batches.join(', ') : '**未分配**'} · 通过证据 ${invariant.covered ? '✓' : '**无**'} · ${invariant.statement}`)
  }
  lines.push('### 公开入口')
  if (!strictContract && (campaign.entrypoints ?? []).length === 0) lines.push('- 旧版战役未声明公开入口（legacy 警告，不阻断）')
  else if (entrypointCoverageReport.length === 0) lines.push('- 显式声明无公开入口（entrypoints: []）')
  for (const entrypoint of entrypointCoverageReport) {
    lines.push(`- ${entrypoint.id}: 分配批次 ${entrypoint.batches.length ? entrypoint.batches.join(', ') : '**未分配**'} · 验证证据 ${entrypoint.verified ? entrypoint.evidence.join(', ') : '**无**'} · ${entrypoint.statement}`)
  }
  lines.push('### 已接受局限')
  if (debtReports.length === 0) lines.push('- 无')
  for (const debt of debtReports) {
    const tag = debt.violates ? '⚠ 违反/触及原始契约' : debt.contractImpact === 'none' ? '契约影响: none' : '契约影响: 未分类（旧版）'
    lines.push(`- [${tag}]${debt.violations.length ? ' ' + debt.violations.join('; ') : ''} ${debt.text}`)
  }
  lines.push('')
  lines.push('## 结构变更摘要（git diff --numstat）')
  lines.push('| 批次 | 文件 | +/- | 标记 |', '| --- | --- | --- | --- |')
  for (const stat of diffStats) {
    for (const entry of stat.files) {
      lines.push('| ' + stat.batchId + ' | ' + String(entry.file).replace(/\|/g, '\\|') + ' | +' + entry.additions + ' / -' + entry.deletions + ' | ' + (entry.sensitive ? '⚠ 测试/构建/CI' : '') + ' |')
    }
  }
  if (diffStats.every((stat) => stat.files.length === 0)) lines.push('| - | (无改动) | - | - |')
  lines.push('')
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

  const reportRelative = `${DOCS_DIR}/BATTLE-${campaign.id.replace(/^battle-/, '')}-ANALYSIS.md`
  const { markdown } = await reportCampaign(repo, campaign, { write: false })
  campaign.reportPath = reportRelative

  // 战报必须提交到 campaign.baseBranch，而不是“主工作树当前分支”。
  // integration 模式下主工作树可能停在 main，而基线是 feat/x。
  const primaryBranch = await currentBranch(repo)
  let target = null
  let tempWorktree = null
  if (primaryBranch === campaign.baseBranch) {
    target = { kind: 'primary', path: repo }
  } else {
    const existing = await worktreeForBranch(repo, campaign.baseBranch)
    if (existing) {
      target = { kind: 'worktree', path: existing }
    } else {
      const short = campaign.id.replace(/^battle-/, '')
      const path = resolve(repo, join(STATE_DIR, 'seal', short))
      if (existsSync(path)) {
        try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 交给 prune */ }
      }
      await gitOut(repo, ['worktree', 'add', path, campaign.baseBranch])
      tempWorktree = path
      target = { kind: 'temp-worktree', path }
    }
  }

  let commit = null
  try {
    const reportFile = join(target.path, reportRelative)
    mkdirSync(dirname(reportFile), { recursive: true })
    writeFileSync(reportFile, markdown, 'utf8')
    await gitOut(target.path, ['add', '--', reportRelative])
    const staged = await runGit(target.path, ['diff', '--cached', '--quiet', '--', reportRelative])
    if (staged.code !== 0) {
      await gitOut(target.path, ['commit', '-m', `docs(status): battle ${campaign.id} 战报与实证摘要`, '--', reportRelative])
      commit = await gitOut(target.path, ['rev-parse', '--short', 'HEAD'])
    }
  } finally {
    if (tempWorktree) {
      try { await runGit(repo, ['worktree', 'remove', '--force', tempWorktree]) } catch { /* 清理失败不致命 */ }
      try { await runGit(repo, ['worktree', 'prune']) } catch { /* 忽略 */ }
    }
    if (primaryBranch !== campaign.baseBranch) {
      const stale = join(repo, reportRelative)
      if (existsSync(stale)) {
        const tracked = await gitOk(repo, ['ls-files', '--error-unmatch', '--', reportRelative])
        if (!tracked) { try { unlinkSync(stale) } catch { /* 忽略 */ } }
      }
      const staging = join(campaignStateDir(repo, campaign), 'report-pending.md')
      if (existsSync(staging)) { try { unlinkSync(staging) } catch { /* 忽略 */ } }
    }
  }

  let removed = []
  let cleanupFailures = []
  if (options.cleanup !== false) {
    try {
      const cleanup = await cleanupWorktrees(repo, campaign)
      removed = cleanup.removed
      cleanupFailures = cleanup.failures
    } catch (error) {
      cleanupFailures = [messageOf(error)]
    }
  }
  campaign.stage = 'done'
  campaign.sealedAt = nowIso()
  campaign.sealCommit = commit
  campaign.sealBranch = campaign.baseBranch
  campaign.sealMethod = target.kind
  await saveCampaign(repo, campaign)
  return { sealed: true, commit, removed, cleanupFailures, audit, targetBranch: campaign.baseBranch, method: target.kind }
}

