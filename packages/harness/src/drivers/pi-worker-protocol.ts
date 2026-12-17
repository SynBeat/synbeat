import type {
  InterruptState,
  RelayDispatchInput,
  RelayDispatchResult,
  RelayTurnContext,
  RuntimeCompactionResult,
  RuntimeMessageDeliveryMode,
  RuntimeSessionRef,
  RuntimeSessionRequest,
  RuntimeStreamEvent,
  RuntimeSubmitRequest,
  RuntimeTurnResult,
} from '@synbeat/types'

export type PiWorkerRequest =
  | { method: 'canUse'; args: [] }
  | { method: 'createSession'; args: [RuntimeSessionRequest] }
  | { method: 'submit'; args: [string, RuntimeSessionRef, RuntimeSubmitRequest] }
  | { method: 'cancel'; args: [string] }
  | { method: 'sendMessage'; args: [RuntimeSessionRef, string, string, RuntimeMessageDeliveryMode] }
  | { method: 'compactSession'; args: [RuntimeSessionRef, string?] }
  | { method: 'closeSession'; args: [RuntimeSessionRef] }
  | { method: 'clearInterruptState'; args: [string] }
  | { method: 'prewarm'; args: [RuntimeSessionRef, Pick<RuntimeSubmitRequest, 'systemPrompt' | 'history' | 'contextCheckpoint'>] }

export type PiWorkerRequestValue =
  | { usable: boolean; reason?: string }
  | RuntimeSessionRef
  | RuntimeCompactionResult
  | undefined

export interface PiWorkerRequestMessage {
  type: 'request'
  id: number
  request: PiWorkerRequest
}

export interface PiWorkerResponseMessage {
  type: 'response'
  id: number
  ok: boolean
  value?: PiWorkerRequestValue
  error?: string
}

export interface PiWorkerEventMessage {
  type: 'event'
  bridgeRunId: string
  event: RuntimeStreamEvent
}

export interface PiWorkerRunResultMessage {
  type: 'run_result'
  bridgeRunId: string
  result: RuntimeTurnResult
  interruptState?: InterruptState
}

export type PiWorkerCallback =
  | { method: 'schedule.execute'; args: [string,string,import('@synbeat/types').ScheduleAction] }
  | { method: 'followup.execute'; args: [string,string,import('@synbeat/types').FollowupAction] }
  | { method: 'memory.execute'; args: [string,string,import('@synbeat/types').AgentMemoryOperation] }
  | { method: 'tool.execute'; args: [string, string, import('@synbeat/types').RemoteToolOperation] }
  | { method: 'approval.create'; args: [Parameters<import('@synbeat/types').ApprovalService['createRequest']>[0]] }
  | { method: 'approval.wait'; args: [string, number?] }
  | { method: 'approval.cancelAll'; args: [string] }
  | { method: 'relay.dispatch'; args: [RelayTurnContext | undefined, RelayDispatchInput] }

export type PiWorkerCallbackValue =
  | import('@synbeat/types').FollowupReceipt
  | import('@synbeat/types').AgentMemoryReceipt
  | { output: string }
  | Awaited<ReturnType<import('@synbeat/types').ApprovalService['createRequest']>>
  | Awaited<ReturnType<import('@synbeat/types').ApprovalService['waitForDecision']>>
  | RelayDispatchResult
  | undefined

export interface PiWorkerCallbackMessage {
  type: 'callback'
  id: number
  callback: PiWorkerCallback
}

export interface PiWorkerCallbackResponseMessage {
  type: 'callback_response'
  id: number
  ok: boolean
  value?: PiWorkerCallbackValue
  error?: string
}

export type PiWorkerParentMessage = PiWorkerRequestMessage | PiWorkerCallbackResponseMessage
export type PiWorkerChildMessage = PiWorkerResponseMessage | PiWorkerEventMessage | PiWorkerRunResultMessage | PiWorkerCallbackMessage | { type: 'callback_cancel'; id: number } | { type: 'ready'; startupMs: number; heapUsed: number }
