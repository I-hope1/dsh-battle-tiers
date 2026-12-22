/**
 * 后台化包装测试（不依赖 DSH 运行时，用假 jobs 注册表模拟）：
 * - 前台及时完成：返回结果并移除 job；
 * - 超过前台等待阈值：返回 job id，操作继续在后台跑，完成后 job_output 可取到文本；
 * - background:true：立即返回 job id；
 * - job_kill / exec.signal 取消：operation 的 AbortSignal 被触发，前台等待抛中断错误；
 * - 没有 jobs 服务：退化为纯前台。
 */
import assert from 'node:assert/strict'
import { runWithBackground } from '../src/background.js'

function makeFakeJobs() {
  const jobs = new Map()
  let counter = 0
  return {
    start(spec) {
      const id = `job-${++counter}`
      const job = { id, spec, status: 'running', output: '', detail: null, kind: spec.kind, label: spec.label, cancel: null, donePromise: null }
      jobs.set(id, job)
      const hooks = spec.run({
        append: (text) => { job.output += text },
        updateProgress: () => {},
      })
      job.cancel = hooks.cancel
      job.donePromise = hooks.done.then((outcome) => {
        job.status = outcome.status
        job.detail = outcome.detail
        return outcome
      })
      return id
    },
    wait(id, timeoutMs, owner, signal) {
      const job = jobs.get(id)
      if (!job) return Promise.reject(new Error('job not found'))
      if (signal?.aborted) return Promise.reject(new Error('aborted'))
      return new Promise((resolve, reject) => {
        let timer = null
        const onAbort = () => {
          if (timer) clearTimeout(timer)
          reject(new Error('aborted'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve({ status: job.status })
        }, timeoutMs)
        job.donePromise.then(() => {
          if (timer) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve({ status: job.status })
        })
      })
    },
    kill(id) {
      const job = jobs.get(id)
      if (job) job.cancel('killed')
    },
    remove(id) {
      jobs.delete(id)
    },
    _jobs: jobs,
  }
}

const fakeExec = () => ({ agent: { id: 'agent-1' }, signal: new AbortController().signal })

// 1) 前台及时完成
{
  const jobs = makeFakeJobs()
  const outcome = await runWithBackground({
    jobs, exec: fakeExec(), kind: 'battle-probe', label: 'fast', backgroundAfterMs: 500,
    operation: async () => ({ text: 'fast result', detail: 'ok' }),
  })
  assert.equal(outcome.backgrounded, false)
  assert.equal(outcome.text, 'fast result')
  assert.equal(jobs._jobs.size, 0, '前台完成的 job 应被移除')
  console.log('✓ 前台及时完成 → 返回结果并移除 job')
}

// 2) 超时转后台，完成后 job_output 能读到文本
{
  const jobs = makeFakeJobs()
  const outcome = await runWithBackground({
    jobs, exec: fakeExec(), kind: 'battle-mutation', label: 'slow', backgroundAfterMs: 30,
    operation: async () => {
      await new Promise((resolve) => setTimeout(resolve, 150))
      return { text: 'slow result', detail: 'done' }
    },
  })
  assert.equal(outcome.backgrounded, true)
  assert.match(outcome.text, new RegExp(outcome.jobId))
  const job = jobs._jobs.get(outcome.jobId)
  assert.ok(job, 'job 应保留在后台')
  await job.donePromise
  assert.equal(job.output.trim(), 'slow result')
  assert.equal(job.status, 'completed')
  console.log('✓ 超时自动转后台：返回 job id，完成后输出可读')
}

// 3) background:true 立即返回
{
  const jobs = makeFakeJobs()
  const started = Date.now()
  const outcome = await runWithBackground({
    jobs, exec: fakeExec(), kind: 'battle-merge', label: 'force', backgroundAfterMs: 10_000, forceBackground: true,
    operation: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return { text: 'forced result', detail: 'done' }
    },
  })
  assert.equal(outcome.backgrounded, true)
  assert.ok(Date.now() - started < 90, 'background:true 应立即返回')
  await jobs._jobs.get(outcome.jobId).donePromise
  console.log('✓ background:true 立即返回 job id')
}

// 4) job_kill 触发 operation 的 AbortSignal
{
  const jobs = makeFakeJobs()
  let aborted = false
  const outcome = await runWithBackground({
    jobs, exec: fakeExec(), kind: 'battle-probe', label: 'killable', backgroundAfterMs: 20,
    operation: (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true
        resolve({ text: 'aborted by user', detail: 'killed' })
      })
    }),
  })
  assert.equal(outcome.backgrounded, true)
  jobs.kill(outcome.jobId)
  await jobs._jobs.get(outcome.jobId).donePromise
  assert.equal(aborted, true, 'job_kill 应触发 AbortSignal')
  console.log('✓ job_kill → AbortSignal 触发，操作可收尾')
}

// 5) 前台等待时 exec.signal 取消：抛中断错误，后台 job 终止
{
  const jobs = makeFakeJobs()
  const controller = new AbortController()
  let aborted = false
  const exec = { agent: { id: 'agent-1' }, signal: controller.signal }
  const pending = runWithBackground({
    jobs, exec, kind: 'battle-probe', label: 'abort-foreground', backgroundAfterMs: 10_000,
    operation: (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true
        resolve({ text: 'aborted' })
      })
    }),
  })
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(() => pending, /中断/)
  assert.equal(aborted, true)
  assert.equal(jobs._jobs.size, 0, '取消后 job 应被移除')
  console.log('✓ 前台等待取消 → 抛中断错误并终止后台 job')
}

// 6) 没有 jobs 服务 → 退化前台
{
  const outcome = await runWithBackground({
    jobs: undefined, exec: fakeExec(), kind: 'battle-probe', label: 'no-jobs', backgroundAfterMs: 10,
    operation: async () => ({ text: 'foreground only' }),
  })
  assert.equal(outcome.backgrounded, false)
  assert.equal(outcome.text, 'foreground only')
  await assert.rejects(
    () => runWithBackground({
      jobs: undefined, exec: fakeExec(), kind: 'battle-probe', label: 'force-no-jobs', forceBackground: true,
      operation: async () => ({ text: 'x' }),
    }),
    /jobs/,
  )
  console.log('✓ 无 jobs 服务：自动退化前台；background:true 明确报错')
}

console.log('\\nBACKGROUND: ALL PASS')
