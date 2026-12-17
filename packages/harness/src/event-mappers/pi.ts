/**
 * @synbeat/harness — PI EventMapper
 *
 * 将 Pi Agent 的原生事件转换为统一的 AgentEvent
 */

import type { AgentEvent } from '@synbeat/types'
import type { PiNativeSessionEvent } from '../adapters/pi-bridge.js'
import { BaseEventMapper } from './base.js'

/** 从原生内容中提取文本 */
function textFromNativeContent(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content
    .filter((block: any) => block?.type === 'text' || block?.type === 'thinking')
    .map((block: any) => String(block.text ?? block.thinking ?? ''))
    .join('')
}

/**
 * PiEventMapper — PI Agent 事件映射器
 */
export class PiEventMapper extends BaseEventMapper<PiNativeSessionEvent> {
  private readonly subagentCalls = new Map<string, { background: boolean }>()
  /**
   * 转换 PI Agent 原生事件为 AgentEvent
   * @param event PI Agent 原生事件
   * @returns AgentEvent 数组
   */
  convert(event: PiNativeSessionEvent): AgentEvent[] {
    const subagent = this.mapSubagentEvent(event as any)
    if (subagent.length > 0) return subagent
    if (event.type === 'message_update') {
      return this.handleMessageUpdate(event)
    }

    if (event.type === 'tool_execution_start') {
      if (event.toolName === 'subagent') {
        const args = (event.args && typeof event.args === 'object' ? event.args : {}) as Record<string, unknown>
        const action = typeof args.action === 'string' ? args.action : ''
        const launchesChild = !action && (typeof args.agent === 'string' || typeof args.workflowScript === 'string' || typeof args.workflowScriptPath === 'string')
        if (launchesChild) {
          const background = args.async === true
          this.subagentCalls.set(event.toolCallId, { background })
          return [{
            type: 'subagent_started', subagentId: event.toolCallId,
            label: typeof args.agent === 'string' ? args.agent : 'Pi 子 Agent 工作流',
            task: typeof args.task === 'string' ? args.task : undefined,
            mode: background ? 'background' : 'foreground', harness: 'pi',
          }]
        }
      }
      return [this.createToolStartedEvent(
        event.toolCallId,
        event.toolName,
        event.args as Record<string, unknown>,
      )]
    }

    if (event.type === 'tool_execution_update') {
      if (this.subagentCalls.has(event.toolCallId)) {
        return [{
          type: 'subagent_status', subagentId: event.toolCallId, status: 'running',
          summary: textFromNativeContent(event.partialResult?.content),
        }]
      }
      return []
    }

    if (event.type === 'tool_execution_end') {
      const subagentCall = this.subagentCalls.get(event.toolCallId)
      if (subagentCall) {
        this.subagentCalls.delete(event.toolCallId)
        const output = textFromNativeContent(event.result?.content)
        if (event.isError) return [{ type: 'subagent_status', subagentId: event.toolCallId, status: 'failed', summary: output }]
        return subagentCall.background
          ? [{ type: 'subagent_status', subagentId: event.toolCallId, status: 'running', summary: output }]
          : [{ type: 'subagent_completed', subagentId: event.toolCallId, output }]
      }
      return [this.createToolCompletedEvent(
        event.toolCallId,
        textFromNativeContent(event.result?.content),
        event.isError,
      )]
    }

    if (event.type === 'agent_end') {
      return this.handleAgentEnd(event)
    }

    return []
  }

  /**
   * pi-subagents emits extension-owned lifecycle records in addition to the
   * core AgentSessionEvent stream. Keep this deliberately shape-tolerant so
   * minor plugin versions do not break the main transcript.
   */
  private mapSubagentEvent(event: any): AgentEvent[] {
    const raw = event?.subagent ?? event?.child ?? event?.data?.subagent ?? event?.data?.child
    if (!raw || typeof raw !== 'object') return []
    const id = String(raw.id ?? raw.subagentId ?? raw.childId ?? '')
    if (!id) return []
    const kind = String(event.type ?? raw.type ?? raw.status ?? '')
    if (/start|spawn|queued/i.test(kind)) return [{ type: 'subagent_started', subagentId: id, label: raw.label ?? raw.agent ?? raw.name, task: raw.task, mode: raw.mode === 'background' ? 'background' : 'foreground', harness: 'pi' }]
    if (/complete|finish|settle/i.test(kind)) return [{ type: 'subagent_completed', subagentId: id, output: raw.output ?? raw.result }]
    if (/status|running|idle|fail|cancel/i.test(kind)) {
      const status = String(raw.status ?? kind).toLowerCase()
      const normalized = status.includes('fail') ? 'failed' : status.includes('cancel') ? 'cancelled' : status.includes('complete') ? 'completed' : status.includes('idle') ? 'idle' : status.includes('queue') ? 'queued' : 'running'
      return [{ type: 'subagent_status', subagentId: id, status: normalized, summary: raw.summary ?? raw.latestOutput }]
    }
    const nested = raw.event ?? raw.nativeEvent
    if (nested && typeof nested === 'object') {
      const childEvent = this.convert(nested as PiNativeSessionEvent).find((candidate) => !candidate.type.startsWith('subagent_'))
      if (childEvent) return [{ type: 'subagent_event', subagentId: id, event: childEvent as Exclude<AgentEvent, { type: 'subagent_event' }> }]
    }
    return []
  }

  /**
   * 处理消息更新事件
   */
  private handleMessageUpdate(event: any): AgentEvent[] {
    const update = event.assistantMessageEvent
    if (!update) return []

    if (update.type === 'text_delta') {
      return [{
        type: 'text_delta',
        delta: String(update.delta ?? ''),
        partial: textFromNativeContent(update.partial?.content) || String(update.delta ?? ''),
      }]
    }

    if (update.type === 'thinking_delta') {
      return [{
        type: 'reasoning_delta',
        delta: String(update.delta ?? ''),
        partial: textFromNativeContent(update.partial?.content) || String(update.delta ?? ''),
      }]
    }

    return []
  }

  /**
   * 处理 Agent 结束事件
   */
  private handleAgentEnd(event: any): AgentEvent[] {
    const messages = event.messages || []
    const last = messages.findLast((message:any)=>message.role==='assistant') || messages[messages.length - 1]

    if (last?.errorMessage) {
      return [{
        type: 'error',
        message: String(last.errorMessage),
      }]
    }

    const reason = last?.stopReason
    return [{
      type: 'done',
      stopReason: reason === 'length' ? 'length' : reason === 'toolUse' ? 'tool_use' : 'stop',
    }]
  }
}
