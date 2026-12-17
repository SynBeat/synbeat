/**
 * @synbeat/harness — EventMapper 基类
 *
 * - 每个适配器有独立的 EventMapper
 * - 负责将原生事件转换为统一的 AgentEvent
 * - 管理去重状态
 */

import type { AgentEvent, EventMapper } from '@synbeat/types'

/**
 * BaseEventMapper — EventMapper 基类
 *
 * 提供通用的去重逻辑和状态管理
 */
export abstract class BaseEventMapper<TNativeEvent = unknown> implements EventMapper<TNativeEvent> {
  /** 是否已流式输出文本 */
  protected streamedText = false

  /** 是否已流式输出推理 */
  protected streamedReasoning = false

  /** 已开始的工具调用 (toolCallId -> toolName) */
  protected startedTools = new Map<string, string>()

  /**
   * 转换原生事件为 AgentEvent
   * @param event 原生事件
   * @returns 转换后的 AgentEvent 数组
   */
  abstract convert(event: TNativeEvent): AgentEvent[]

  /**
   * 重置状态
   */
  reset(): void {
    this.streamedText = false
    this.streamedReasoning = false
    this.startedTools.clear()
  }

  /**
   * 记录工具开始
   * @param toolCallId 工具调用ID
   * @param toolName 工具名称
   */
  protected trackToolStart(toolCallId: string, toolName: string): void {
    this.startedTools.set(toolCallId, toolName)
  }

  /**
   * 获取并移除工具名称
   * @param toolCallId 工具调用ID
   * @returns 工具名称，如果不存在返回 'unknown'
   */
  protected getAndRemoveToolName(toolCallId: string): string {
    const name = this.startedTools.get(toolCallId) || 'unknown'
    this.startedTools.delete(toolCallId)
    return name
  }

  /**
   * 创建文本事件
   * @param type 事件类型
   * @param text 文本内容
   * @returns AgentEvent 数组
   */
  protected createTextEvent(type: 'text_delta' | 'reasoning_delta', text: string): AgentEvent[] {
    if (!text) return []

    if (type === 'text_delta') {
      this.streamedText = true
    } else {
      this.streamedReasoning = true
    }

    return [{
      type,
      delta: text,
      partial: text,
    }]
  }

  /**
   * 创建工具开始事件
   * @param toolCallId 工具调用ID
   * @param toolName 工具名称
   * @param args 工具参数
   * @returns AgentEvent
   */
  protected createToolStartedEvent(
    toolCallId: string,
    toolName: string,
    args?: Record<string, unknown>,
  ): AgentEvent {
    this.trackToolStart(toolCallId, toolName)
    return {
      type: 'tool_call',
      toolCallId,
      toolName,
      arguments: JSON.stringify(args ?? {}),
    }
  }

  /**
   * 创建工具完成事件
   * @param toolCallId 工具调用ID
   * @param content 工具输出
   * @param isError 是否错误
   * @returns AgentEvent
   */
  protected createToolCompletedEvent(
    toolCallId: string,
    content: string,
    isError: boolean = false,
  ): AgentEvent {
    const toolName = this.getAndRemoveToolName(toolCallId)
    return {
      type: 'tool_result',
      toolCallId,
      toolName,
      content,
      isError,
    }
  }
}
