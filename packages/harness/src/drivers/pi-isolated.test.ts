import { afterEach, describe, expect, it } from 'vitest'
import { Worker } from 'node:worker_threads'
import type { AgentConfig } from '@synbeat/types'
import { collectRuntimeEvents, terminalRuntimeEvents } from '../conformance/runtime-driver-conformance.js'
import { PiIsolatedDriver } from './pi-isolated.js'

const workers: Worker[] = []

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.terminate()))
})

const agent: AgentConfig = {
  id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfig: { kind: 'pi' },
  llmProvider: 'deepseek', llmModel: 'deepseek-chat', capabilities: [],
  createdBy: 'test', createdAt: new Date(0).toISOString(),
}

function blockingProtocolWorker(): Worker {
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads')
    parentPort.on('message', (message) => {
      if (message.type !== 'request') return
      const { id, request } = message
      if (request.method === 'createSession') {
        parentPort.postMessage({ type: 'response', id, ok: true, value: { type: 'pi', id: request.args[0].systemSessionId } })
        return
      }
      if (request.method === 'submit') {
        const [runId, session] = request.args
        parentPort.postMessage({ type: 'response', id, ok: true })
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
        parentPort.postMessage({ type: 'event', bridgeRunId: runId, event: { type: 'run.started', runId, source: 'pi', payload: { task: 'test' } } })
        parentPort.postMessage({ type: 'event', bridgeRunId: runId, event: { type: 'run.completed', runId, source: 'pi' } })
        parentPort.postMessage({ type: 'run_result', bridgeRunId: runId, result: { runtimeSessionId: session.id, outputText: 'done' } })
        return
      }
      parentPort.postMessage({ type: 'response', id, ok: true })
    })
  `, { eval: true })
  workers.push(worker)
  return worker
}

describe('Pi isolated runtime', () => {
  it('disposes a worker blocked during startup and never starts it again',async()=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');parentPort.on('message',()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000)})`,{eval:true});workers.push(worker)
    const driver=new PiIsolatedDriver({workerFactory:()=>worker})
    const opening=driver.createSession({agentConfig:agent,systemSessionId:'starting-session',workspace:process.cwd()})
    const rejected=expect(opening).rejects.toThrow('disposed')
    await driver.dispose();await rejected
    await expect(driver.createSession({agentConfig:agent,systemSessionId:'after-dispose',workspace:process.cwd()})).rejects.toThrow('disposed')
  })
  it('keeps the caller event loop responsive while Pi blocks its own worker', async () => {
    const driver = new PiIsolatedDriver({ workerFactory: blockingProtocolWorker })
    const session = await driver.createSession({ agentConfig: agent, systemSessionId: 'isolated-session', workspace: process.cwd() })
    const handle = driver.submit(session, { query: 'block only the worker' })
    const startedAt = Date.now()
    const timerDelay = await new Promise<number>((resolve) => setTimeout(() => resolve(Date.now() - startedAt), 25))
    expect(timerDelay).toBeLessThan(150)
    const events = await collectRuntimeEvents(handle)
    expect(terminalRuntimeEvents(events)).toEqual([expect.objectContaining({ type: 'run.completed' })])
    await expect(handle.result).resolves.toMatchObject({ outputText: 'done', runtimeSessionId: 'isolated-session' })
  })

  it('terminates the worker and resolves a stuck run as failed', async () => {
    const driver = new PiIsolatedDriver({ workerFactory: blockingProtocolWorker })
    const session = await driver.createSession({ agentConfig: agent, systemSessionId: 'force-session', workspace: process.cwd() })
    const handle = driver.submit(session, { query: 'stop the worker' })
    await handle.forceTerminate?.('test hard timeout')
    const events = await collectRuntimeEvents(handle)
    expect(terminalRuntimeEvents(events)).toEqual([expect.objectContaining({ type: 'run.failed', message: 'test hard timeout' })])
    await expect(handle.result).resolves.toMatchObject({ error: 'test hard timeout' })
  })

  it('retires the worker after its last session closes', async () => {
    let worker!: Worker
    const driver = new PiIsolatedDriver({ workerFactory: () => { worker = blockingProtocolWorker(); return worker } })
    const session = await driver.createSession({ agentConfig: agent, systemSessionId: 'close-session', workspace: process.cwd() })
    expect(worker.threadId).toBeGreaterThan(0)
    await driver.closeSession(session)
    expect(worker.threadId).toBe(-1)
  })
  it('does not terminate a worker while another session is still opening', async () => {
    let worker!: Worker
    const driver = new PiIsolatedDriver({ workerFactory: () => {
      worker = new Worker(`
        const { parentPort } = require('node:worker_threads')
        parentPort.on('message', ({id,request}) => {
          const reply = () => parentPort.postMessage({type:'response',id,ok:true,value:request.method==='createSession'?{type:'pi',id:request.args[0].systemSessionId}:undefined})
          if(request.method==='createSession' && request.args[0].systemSessionId==='opening')setTimeout(reply,80)
          else reply()
        })
      `, {eval:true})
      workers.push(worker)
      return worker
    } })
    const first = await driver.createSession({agentConfig:agent,systemSessionId:'first',workspace:process.cwd()})
    const opening = driver.createSession({agentConfig:agent,systemSessionId:'opening',workspace:process.cwd()})
    await driver.closeSession(first)
    expect(worker.threadId).toBeGreaterThan(0)
    const next = await opening
    expect(next.id).toBe('opening')
    await driver.closeSession(next)
    expect(worker.threadId).toBe(-1)
  })

  it('does not start a replacement worker merely to close a ref after termination', async () => {
    let launches = 0
    const driver = new PiIsolatedDriver({ workerFactory: () => { launches++; return blockingProtocolWorker() } })
    const ref = await driver.createSession({agentConfig:agent,systemSessionId:'dead',workspace:process.cwd()})
    const handle = driver.submit(ref,{query:'stop'})
    await handle.forceTerminate?.('stop')
    await handle.result
    await driver.closeSession(ref)
    expect(launches).toBe(1)
  })

})
