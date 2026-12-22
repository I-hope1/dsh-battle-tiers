/**
 * 长操作的后台化与中断包装。
 *
 * 行为对齐 DSH 的 bash 工具：
 * - 前台最多等待 backgroundAfterMs；超时仍未完成 → 留在 DSH jobs 服务里继续跑，工具返回 job id；
 * - 之后用内置 job_output / job_kill 查看或中断（job_kill → cancel → AbortSignal → 杀整棵进程树）；
 * - 没有 jobs 服务（或强制后台时不可用）则退化为纯前台，仍响应 exec.signal 中断。
 *
 * 注意：operation 自己负责写证据/保存战役状态；后台完成后结果通过 job_output 与完成通知送达。
 */
export function resolveJobs(ctx) {
  try {
    return ctx?.get?.('jobs')
  } catch {
    return undefined
  }
}

export async function runWithBackground({
  jobs,
  exec,
  kind,
  label,
  backgroundAfterMs = 120_000,
  forceBackground = false,
  operation,
}) {
  const owner = exec?.agent?.id
  const bgMs = Number.isFinite(backgroundAfterMs) ? backgroundAfterMs : 0
  const canBackground = Boolean(jobs && typeof jobs.start === 'function' && typeof jobs.wait === 'function' && owner)

  if (!canBackground) {
    if (forceBackground) {
      throw new Error('当前宿主没有可用的后台任务服务（jobs），无法 background:true；请去掉该参数，用前台执行或调大 timeout_ms')
    }
    const result = await operation(exec?.signal)
    return { ...result, backgrounded: false }
  }

  const controller = new AbortController()
  const onExecAbort = () => {
    try { controller.abort('battle tool call aborted') } catch { /* 忽略 */ }
  }
  if (exec.signal) {
    if (exec.signal.aborted) onExecAbort()
    else exec.signal.addEventListener('abort', onExecAbort, { once: true })
  }

  let donePromise = null
  let settleResult = null
  const resultPromise = new Promise((resolve) => { settleResult = resolve })
  let jobId
  try {
    jobId = jobs.start({
      kind,
      label: String(label || kind).slice(0, 200),
      ...(exec?.callId
        ? { toolCall: { callId: exec.callId, ...(exec.rootCallId ? { rootCallId: exec.rootCallId } : {}) } }
        : {}),
      owner,
      run: (handle) => {
        donePromise = (async () => {
          try {
            const result = await operation(controller.signal)
            const text = result?.text ? String(result.text) : ''
            if (text) {
              try { handle.append(text.endsWith('\n') ? text : text + '\n') } catch { /* 输出环失败不致命 */ }
            }
            settleResult({ ok: true, result })
            return {
              status: controller.signal.aborted ? 'killed' : 'completed',
              detail: result?.detail ? String(result.detail).slice(0, 300) : 'done',
            }
          } catch (error) {
            const message = error?.message ?? String(error)
            try { handle.append(message + '\n') } catch { /* 忽略 */ }
            settleResult({ ok: false, error })
            return { status: controller.signal.aborted ? 'killed' : 'failed', detail: message.slice(0, 300) }
          }
        })()
        return {
          done: donePromise,
          cancel: (reason) => {
            try { controller.abort(reason ?? 'cancelled') } catch { /* 忽略 */ }
          },
        }
      },
    })
  } catch (error) {
    if (exec.signal) exec.signal.removeEventListener('abort', onExecAbort)
    if (forceBackground) {
      throw new Error('无法创建后台任务: ' + (error?.message ?? String(error)))
    }
    // jobs 服务存在但本次注册被拒（例如 job 数量上限）：退化为前台执行
    const result = await operation(exec?.signal)
    return { ...result, backgrounded: false }
  }

  const backgroundedText = (reason) => [
    `${reason === 'force' ? '已立即转后台' : `前台等待 ${bgMs}ms 仍未完成，已转后台`}（job ${jobId}）。`,
    '- 用 job_output 查看结果/证据 id，用 job_kill 中断（会杀整棵进程树；变异改写会自动恢复）。',
    '- 后台运行期间请勿对同一批次/工作树同时重复执行探针、变异或合流。',
    '- 后台完成后证据会自动写入台账，完成通知会回到本会话。',
  ].join('\n')

  if (forceBackground) {
    exec.signal?.removeEventListener('abort', onExecAbort)
    return { backgrounded: true, jobId, text: backgroundedText('force') }
  }

  let view
  try {
    view = await jobs.wait(jobId, bgMs, owner, exec.signal)
  } catch {
    // 前台等待被取消：终止后台 job 并等它落稳，保证变异工作区恢复
    try { jobs.kill(jobId, owner, 'battle tool call aborted') } catch { /* 忽略 */ }
    try { await jobs.wait(jobId, 5_000, owner) } catch { /* 忽略 */ }
    try { jobs.remove(jobId, owner) } catch { /* 忽略 */ }
    exec.signal?.removeEventListener('abort', onExecAbort)
    throw new Error('操作已中断（用户取消）；后台任务已终止，变异改写会恢复到变异前状态')
  }

  if (view.status === 'running' || view.status === 'stopping') {
    exec.signal?.removeEventListener('abort', onExecAbort)
    return { backgrounded: true, jobId, text: backgroundedText('timeout') }
  }

  const settled = await resultPromise
  try { jobs.remove(jobId, owner) } catch { /* 忽略 */ }
  exec.signal?.removeEventListener('abort', onExecAbort)
  if (!settled.ok) throw settled.error
  return { ...settled.result, backgrounded: false }
}
