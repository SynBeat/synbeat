import { describe, expect, it, vi } from 'vitest'
import type { ExecutionLease, ExecutionOutput, ExecutionView } from '@synbeat/core/postgres'
import type { RuntimeStreamEvent, RuntimeSubmitHandle } from '@synbeat/types'
import { PostgresExecutionRunner,type PostgresExecutionRunnerOptions } from './postgresExecutionRunner.js'

async function execute(outputText: string, stream: string[], fail = false,options:Pick<PostgresExecutionRunnerOptions,'progress'|'lifecycleProgress'|'onStage'>={}) {
  const job = { id: 'job', state: 'running', agent_id: 'agent', session_id: 'session' } as ExecutionView
  const lease: ExecutionLease = { jobId: job.id, attempt: 1, token: 'token' }
  const publish = vi.fn(async (_lease: ExecutionLease, output: ExecutionOutput) => ({ ...job, state: output.state }))
  const repository = {
    claim: vi.fn(async () => ({ job, lease, prompt: 'request' })),
    start: vi.fn(async () => ({ continueExecution: true, job })),
    heartbeat: vi.fn(async () => ({ continueExecution: true, job })),
    get: vi.fn(async () => job), cancel: vi.fn(), fail: vi.fn(), publish,
  }
  const handle: RuntimeSubmitHandle = {
    runId: 'run', result: Promise.resolve({ outputText }), cancel: async () => {},
    events: (async function* () {
      for (const delta of stream) yield { type: 'text_delta', runId: 'run', source: 'fixture', delta } as RuntimeStreamEvent
      if (fail) throw new Error('connection dropped')
    })(),
  }
  const runner = new PostgresExecutionRunner(repository, {
    workerId: 'test',...options, prepare: async () => ({ session: { type: 'fixture', id: 'session' }, source: 'fixture', submit: () => handle }),
  })
  await runner.runNext()
  return publish.mock.calls[0][1]
}

describe('SQL runtime transcript preservation', () => {
  it.each([false,true])('returns a resident only after successful publication (storage fails=%s)',async storageFails=>{
    const job={id:'job',state:'running',agent_id:'agent',session_id:'session'} as ExecutionView
    const order:string[]=[],finalize=vi.fn(async()=>{order.push('finalize')})
    const repository={claim:vi.fn(async()=>({job,lease:{jobId:'job',attempt:1,token:'token'},prompt:'request'})),
      start:vi.fn(async()=>({continueExecution:true,job})),heartbeat:vi.fn(),get:vi.fn(async()=>job),cancel:vi.fn(),fail:vi.fn(),
      publish:vi.fn(async()=>{order.push('publish');if(storageFails)throw new Error('storage failed');return {...job,state:'completed' as const,published_run_id:'published'}})}
    const runner=new PostgresExecutionRunner(repository,{workerId:'test',prepare:async()=>({session:{type:'fixture',id:'session'},source:'fixture',
      dispose:async()=>{order.push('dispose')},finalize,submit:()=>({runId:'run',result:Promise.resolve({outputText:'answer'}),cancel:async()=>{},events:(async function*(){})()})})})
    if(storageFails)await expect(runner.runNext()).rejects.toThrow('storage failed');else await runner.runNext()
    expect(finalize).toHaveBeenCalledWith(!storageFails,storageFails?undefined:'published')
    expect(order[0]).toBe('dispose');expect(order.at(-1)).toBe('finalize')
  })
  it('keeps renewing while disposal waits without adding slow SQL time to the heartbeat interval',async()=>{
    vi.useFakeTimers()
    try {
      const job={id:'job',state:'running'} as ExecutionView
      let finish!:()=>void
      const disposing=new Promise<void>(resolve=>{finish=resolve})
      const repository={claim:async()=>({job,lease:{jobId:'job',attempt:1,token:'token'},prompt:'request'}),
        start:async()=>({continueExecution:true,job}),get:vi.fn(),cancel:vi.fn(),fail:vi.fn(),publish:vi.fn(),
        heartbeat:vi.fn(async()=>{await new Promise(resolve=>setTimeout(resolve,80));return {continueExecution:true,job}})}
      const runner=new PostgresExecutionRunner(repository,{workerId:'test',leaseMs:1000,heartbeatMs:100,
        prepare:async()=>({session:{type:'fixture',id:'s'},source:'fixture',dispose:()=>disposing,
          submit:()=>({runId:'run',result:Promise.resolve({outputText:'answer'}),cancel:async()=>{},events:(async function*(){})()})})})
      repository.publish.mockResolvedValue({...job,state:'completed'})
      const work=runner.runNext()
      await vi.advanceTimersByTimeAsync(300)
      expect(repository.heartbeat).toHaveBeenCalledTimes(3)
      finish()
      await vi.advanceTimersByTimeAsync(80)
      await work
    } finally {vi.useRealTimers()}
  })
  it('uses atomic lifecycle progress without extra startup writes and tolerates diagnostic failures',async()=>{
    const progress=vi.fn(async()=>{}),phases:string[]=[]
    const output=await execute('Answer',['Answer'],false,{progress,lifecycleProgress:true,onStage:event=>{phases.push(event.phase);throw new Error('observer')}})
    expect(progress).toHaveBeenCalledOnce()
    expect(progress.mock.calls[0]).toEqual([expect.objectContaining({jobId:'job'}),3,[{role:'assistant',content:'Answer'}],'running'])
    expect(output.messages).toEqual([{role:'assistant',content:'Answer'}])
    expect(phases).toEqual(['claimed','prepared','started','submitted','finished'])
  })
  it('saves a separate final answer after streamed progress', async () => {
    const output = await execute('Final findings', ['Checking sources…'])
    expect(output.messages.map((m: {content: string}) => m.content)).toEqual(['Checking sources…', 'Final findings'])
  })
  it('does not repeat an answer already delivered through the stream', async () => {
    expect((await execute('Final findings', ['Final ', 'findings'])).messages).toEqual([{ role: 'assistant', content: 'Final findings' }])
  })
  it('retains partial output when the event stream fails', async () => {
    const output = await execute('', ['Already checked two files'], true)
    expect(output.state).toBe('failed')
    expect(output.failureMessage).toBe('connection dropped')
    expect(output.messages).toEqual([{ role: 'assistant', content: 'Already checked two files' }])
  })
  it('flushes live model retry progress and publishes gateway failure reason', async () => {
    const job = { id: 'job-retry', state: 'running', agent_id: 'agent', session_id: 'session' } as ExecutionView
    const lease: ExecutionLease = { jobId: job.id, attempt: 1, token: 'token' }
    const publish = vi.fn(async (_lease: ExecutionLease, output: ExecutionOutput) => ({ ...job, state: output.state }))
    const progress = vi.fn<NonNullable<PostgresExecutionRunnerOptions['progress']>>(async () => {})
    const repository = {
      claim: vi.fn(async () => ({ job, lease, prompt: 'request' })),
      start: vi.fn(async () => ({ continueExecution: true, job })),
      heartbeat: vi.fn(async () => ({ continueExecution: true, job })),
      get: vi.fn(async () => job), cancel: vi.fn(), fail: vi.fn(), publish,
    }
    const handle: RuntimeSubmitHandle = {
      runId: 'run',
      result: Promise.resolve({ error: '今日内测模型额度已用完。' }),
      cancel: async () => {},
      events: (async function* () {
        yield { type: 'model_retry', runId: 'run', source: 'opencode', state: 'retrying', attempt: 1, status: 429, error: '今日内测模型额度已用完。' } as RuntimeStreamEvent
        await Promise.resolve()
        yield { type: 'model_retry', runId: 'run', source: 'opencode', state: 'retrying', attempt: 2, status: 429, error: '今日内测模型额度已用完。' } as RuntimeStreamEvent
        await Promise.resolve()
        yield { type: 'run.failed', runId: 'run', source: 'opencode', message: '今日内测模型额度已用完。' } as RuntimeStreamEvent
      })(),
    }
    const runner = new PostgresExecutionRunner(repository, {
      workerId: 'test', lifecycleProgress: true, progress,
      prepare: async () => ({ session: { type: 'fixture', id: 'session' }, source: 'opencode', submit: () => handle }),
    })
    await runner.runNext()
    expect(progress.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(progress.mock.calls[0][4]).toEqual({ attempts: 1, ok: 0, retrying: true, lastStatus: 429, lastError: '今日内测模型额度已用完。' })
    expect(publish.mock.calls[0][1]).toMatchObject({
      state: 'failed',
      failureCode: 'runtime_failed',
      failureMessage: '今日内测模型额度已用完。',
      modelRequests: { attempts: 2, ok: 0, retrying: false, lastStatus: 429, lastError: '今日内测模型额度已用完。' },
    })
  })
  it('stores the explanation of a length stop without the harness marker and keeps the partial answer', async () => {
    const explanation='模型输出达到内测模型单次输出上限（8192 tokens），结果不完整。该上限由组织管理员设置，请缩小单次任务范围后继续。'
    const job={id:'job-truncated',state:'running',agent_id:'agent',session_id:'session'} as ExecutionView
    const publish=vi.fn(async(_lease:ExecutionLease,output:ExecutionOutput)=>({...job,state:output.state}))
    const repository={claim:vi.fn(async()=>({job,lease:{jobId:job.id,attempt:1,token:'token'},prompt:'request'})),start:vi.fn(async()=>({continueExecution:true,job})),
      heartbeat:vi.fn(async()=>({continueExecution:true,job})),get:vi.fn(async()=>job),cancel:vi.fn(),fail:vi.fn(),publish}
    const message='output_truncated: '+explanation
    const runner=new PostgresExecutionRunner(repository,{workerId:'test',prepare:async()=>({session:{type:'fixture',id:'session'},source:'pi',submit:()=>({runId:'run',
      result:Promise.resolve({outputText:'写到一半',error:message}),cancel:async()=>{},events:(async function*(){
        yield {type:'text_delta',runId:'run',source:'pi',delta:'写到一半'} as RuntimeStreamEvent
        yield {type:'run.failed',runId:'run',source:'pi',message} as RuntimeStreamEvent
      })()})})})
    await runner.runNext()
    expect(publish.mock.calls[0][1]).toMatchObject({state:'failed',failureCode:'output_truncated',failureMessage:explanation,messages:[{role:'assistant',content:'写到一半'}]})
  })
  it('preserves prior model failure reason when user cancels during retries', async () => {
    const job = { id: 'job-cancel', state: 'running', agent_id: 'agent', session_id: 'session' } as ExecutionView
    const lease: ExecutionLease = { jobId: job.id, attempt: 1, token: 'token' }
    const publish = vi.fn(async (_lease: ExecutionLease, output: ExecutionOutput) => ({ ...job, state: output.state }))
    let state: ExecutionView['state'] = 'running'
    let cancelSignal!: () => void
    const stopped = new Promise<void>(resolve => { cancelSignal = resolve })
    const repository = {
      claim: vi.fn(async () => ({ job, lease, prompt: 'request' })),
      start: vi.fn(async () => ({ continueExecution: true, job })),
      heartbeat: vi.fn(async () => {
        state = 'cancel_requested'
        return { continueExecution: false, job: { ...job, state } }
      }),
      get: vi.fn(async () => ({ ...job, state })), cancel: vi.fn(), fail: vi.fn(), publish,
    }
    const handle: RuntimeSubmitHandle = {
      runId: 'run',
      result: stopped.then(() => ({ error: 'cancelled' })),
      cancel: async () => { cancelSignal() },
      events: (async function* () {
        yield { type: 'model_retry', runId: 'run', source: 'opencode', state: 'retrying', attempt: 3, status: 429, error: '今日内测模型额度已用完。' } as RuntimeStreamEvent
        await stopped
      })(),
    }
    const runner = new PostgresExecutionRunner(repository, {
      workerId: 'test', leaseMs: 1000, heartbeatMs: 20, stopGraceMs: 200,
      prepare: async () => ({ session: { type: 'fixture', id: 'session' }, source: 'opencode', submit: () => handle }),
    })
    await runner.runNext()
    expect(publish).toHaveBeenCalledOnce()
    expect(publish.mock.calls[0][1]).toMatchObject({
      state: 'cancelled',
      failureMessage: '停止前已尝试 3 次模型请求，最近一次失败：今日内测模型额度已用完。',
      modelRequests: { attempts: 3, ok: 0, retrying: false, lastStatus: 429, lastError: '今日内测模型额度已用完。' },
    })
  })
  it('drops synthetic framework error text when zero model requests succeeded', async () => {
    const job = { id: 'job-hermes', state: 'running', agent_id: 'agent', session_id: 'session' } as ExecutionView
    const lease: ExecutionLease = { jobId: job.id, attempt: 1, token: 'token' }
    const publish = vi.fn(async (_lease: ExecutionLease, output: ExecutionOutput) => ({ ...job, state: output.state }))
    const repository = {
      claim: vi.fn(async () => ({ job, lease, prompt: 'request' })),
      start: vi.fn(async () => ({ continueExecution: true, job })),
      heartbeat: vi.fn(async () => ({ continueExecution: true, job })),
      get: vi.fn(async () => job), cancel: vi.fn(), fail: vi.fn(), publish,
    }
    const handle: RuntimeSubmitHandle = {
      runId: 'run',
      result: Promise.resolve({ outputText: 'API Error 429: raw gateway dump', error: '今日内测模型额度已用完。' }),
      cancel: async () => {},
      events: (async function* () {
        yield { type: 'model_retry', runId: 'run', source: 'hermes', state: 'retrying', attempt: 1, status: 429, error: '今日内测模型额度已用完。' } as RuntimeStreamEvent
        yield { type: 'text_delta', runId: 'run', source: 'hermes', delta: 'API Error 429: raw gateway dump' } as RuntimeStreamEvent
        yield { type: 'run.failed', runId: 'run', source: 'hermes', message: '今日内测模型额度已用完。' } as RuntimeStreamEvent
      })(),
    }
    const runner = new PostgresExecutionRunner(repository, {
      workerId: 'test',
      prepare: async () => ({ session: { type: 'fixture', id: 'session' }, source: 'hermes', submit: () => handle }),
    })
    await runner.runNext()
    expect(publish.mock.calls[0][1]).toMatchObject({
      state: 'failed',
      messages: [],
      failureCode: 'runtime_failed',
      failureMessage: '今日内测模型额度已用完。',
    })
  })
  it('publishes an actionable execution_timeout message when the policy deadline is reached', async () => {
    const job = { id: 'job-timeout', state: 'running', agent_id: 'agent', session_id: 'session' } as ExecutionView
    const lease: ExecutionLease = { jobId: job.id, attempt: 1, token: 'token' }
    let state: ExecutionView['state'] = 'running'
    const publish = vi.fn(async (_lease: ExecutionLease, output: ExecutionOutput) => ({ ...job, state: output.state }))
    let stopSignal!: () => void
    const stopped = new Promise<void>(resolve => { stopSignal = resolve })
    const repository = {
      claim: vi.fn(async () => ({ job, lease, prompt: 'long research' })),
      start: vi.fn(async () => ({ continueExecution: true, job })),
      heartbeat: vi.fn(async () => ({ continueExecution: true, job: { ...job, state } })),
      get: vi.fn(async () => ({ ...job, state })),
      cancel: vi.fn(async () => { state = 'cancel_requested'; return { ...job, state } }),
      fail: vi.fn(), publish,
    }
    const handle: RuntimeSubmitHandle = {
      runId: 'run',
      result: stopped.then(() => ({ error: 'cancelled' })),
      cancel: async () => { stopSignal() },
      events: (async function* () {
        yield { type: 'text_delta', runId: 'run', source: 'pi', delta: '已完成前半段调研。' } as RuntimeStreamEvent
        await stopped
      })(),
    }
    const runner = new PostgresExecutionRunner(repository, {
      workerId: 'test', timeoutMs: 120, leaseMs: 1000, heartbeatMs: 40, stopGraceMs: 200,
      prepare: async () => ({ session: { type: 'fixture', id: 'session' }, source: 'pi', submit: () => handle }),
    })
    await runner.runNext()
    expect(publish.mock.calls[0][1]).toMatchObject({
      state: 'cancelled',
      failureCode: 'execution_timeout',
      failureMessage: '已达到运行策略允许的最长执行时间，当前进度已保存；直接发送消息（如「继续」）即可接着执行。',
      messages: [{ role: 'assistant', content: '已完成前半段调研。' }],
    })
  })
})

it('logs an actionable Hermes installation failure without raw subprocess output', async () => {
  const { HermesInstallationError } = await import('@synbeat/harness')
  const error=Object.assign(new HermesInstallationError('anthropic_missing'),{stderr:'secret model token',stdout:'private environment'})
  const job={id:'job',state:'queued'} as ExecutionView
  const repository={claim:vi.fn(async()=>({job,lease:{jobId:'job',attempt:1,token:'lease-secret'},prompt:'private prompt'})),
    start:vi.fn(),heartbeat:vi.fn(),get:vi.fn(async()=>job),cancel:vi.fn(),publish:vi.fn(),fail:vi.fn(async()=>({job:{...job,state:'failed' as const},continueExecution:false}))}
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
  try {
    await new PostgresExecutionRunner(repository,{workerId:'test',prepare:async()=>{throw error}}).runNext()
    expect(repository.start).not.toHaveBeenCalled()
    expect(repository.fail).toHaveBeenCalledWith(expect.anything(),'prepare_failed',error.message)
    expect(warn).toHaveBeenCalledWith('[postgres-runtime-prepare-failed]',{
      jobId:'job',attempt:1,code:'hermes_runtime_unavailable',reason:'anthropic_missing',message:error.message,
    })
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|private/)
  } finally {warn.mockRestore()}
})

it('logs sanitized diagnostics for non-Hermes preparation failures without leaking credentials', async () => {
  const job={id:'job-2',state:'queued'} as ExecutionView
  const repository={claim:vi.fn(async()=>({job,lease:{jobId:'job-2',attempt:2,token:'lease-secret'},prompt:'private prompt'})),
    start:vi.fn(),heartbeat:vi.fn(),get:vi.fn(async()=>job),cancel:vi.fn(),publish:vi.fn(),fail:vi.fn(async()=>({job:{...job,state:'failed' as const},continueExecution:false}))}
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
  try {
    await new PostgresExecutionRunner(repository,{workerId:'test',prepare:async()=>{throw new TypeError('Provider handshake failed with Bearer topsecret123 and api_key=sk-1234567890abcdef')}}).runNext()
    expect(repository.fail).toHaveBeenCalledWith(expect.anything(),'prepare_failed','Provider handshake failed with [已隐藏] and [已隐藏]')
    expect(warn).toHaveBeenCalledWith('[postgres-runtime-prepare-failed]',{
      jobId:'job-2',attempt:2,code:'prepare_failed',errorName:'TypeError',message:'Provider handshake failed with [REDACTED] and [REDACTED]',
    })
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/topsecret123|sk-1234567890abcdef|lease-secret|private prompt/)
  } finally {warn.mockRestore()}
})
