import {HermesInstallationError,PiIsolatedDriver,createHermesRemoteDriver,hubHermesPython,createDshRemoteDriver,createOpenCodeRemoteDriver,hubOpenCodeExecutable,type PiWorkerReserve} from '@synbeat/harness'
import {hubExecutionHarnesses,isHubExecutionHarness,type HubExecutionHarness,type RuntimeDriver} from '@synbeat/types'
import type {PostgresHubDriverInput} from './postgresHubRuntime.js'

type Registration = {
  toolPrefix?: string
  mcpToolName?: string
  nativeSubagents: boolean
  unavailable(): string | undefined
  create(input:PostgresHubDriverInput,reserve?:PiWorkerReserve,attempt?:number): RuntimeDriver & {dispose?():Promise<void>}
}
export const hubDrivers:Record<HubExecutionHarness,Registration> = {
  pi: {
    nativeSubagents:true,
    unavailable:()=>undefined,
    create:(input,reserve,attempt)=>new PiIsolatedDriver({
      reserveWorker:reserve??true, diagnosticContext:{jobId:input.runId,attempt:attempt??1},
      remoteTools:input.execute, memory:input.memory, approvalService:input.approvals,
      schedule:input.roomTools?undefined:input.schedule, followup:input.roomTools?undefined:input.followup,
      relay:{dispatcher:input.relay},
    }),
  },
  dsh: {
    nativeSubagents:true,
    unavailable:()=>undefined,
    create:input=>createDshRemoteDriver(input,input.execute,input.memory,input.followup,input.relay),
  },
  opencode: {
    nativeSubagents:true, mcpToolName:'synbeat_mcp',
    unavailable:()=>hubOpenCodeExecutable()?undefined:'请在 Hub 主机安装并配置 OpenCode。',
    create:input=>createOpenCodeRemoteDriver(input,input.execute,input.memory,input.followup,input.relay),
  },
  hermes: {
    nativeSubagents:false, toolPrefix:'synbeat_',
    unavailable:()=>hubHermesPython()?undefined:new HermesInstallationError('incomplete_environment').message,
    create:input=>createHermesRemoteDriver(input,input.execute,input.memory,input.followup,input.relay),
  },
}
export function hubHarnessUnavailable(kind:string) {
  return isHubExecutionHarness(kind) ? hubDrivers[kind].unavailable() : `当前 Hub 尚不支持 ${kind} 智能体的执行。`
}
export function availableHubHarnesses() {
  return hubExecutionHarnesses.filter(kind=>!hubHarnessUnavailable(kind))
}
