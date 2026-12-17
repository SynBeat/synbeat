import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import {modelCapacity,outputTokenCap} from '../model-capacity.js'
import { knownModelCapability, type ModelCapability } from '@synbeat/types'
/**
 * Pi SDK compatibility boundary.
 *
 * Pinned contract: @earendil-works/pi-* 0.84.3.
 * Keep all SynBeat <-> Pi model/message shape translation in this file so a Pi
 * upgrade cannot leak native type churn through the runtime driver.
 *
 * Upgrade checklist:
 * 1. Confirm Model fields and provider API identifiers.
 * 2. Confirm AgentMessage roles/content blocks and tool-call grouping.
 * 3. Confirm AgentSessionEvent names and payload shapes used by PiEventMapper.
 * 4. Run pi adapter tests, runtime conformance, typecheck, and pi-sdk smoke.
 */

import type { AgentConfig, Message } from '@synbeat/types'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Model } from '@earendil-works/pi-ai'
import type { AgentSessionEvent, InlineExtension } from '@earendil-works/pi-coding-agent'

export type PiNativeMessage = AgentMessage
export type PiNativeModel = Model<'openai-completions' | 'anthropic-messages'>
export type PiNativeSessionEvent = AgentSessionEvent
export type PiInlineExtension = InlineExtension

const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
type PiEffort = typeof levels[number]

export function piThinkingLevel(agent: AgentConfig, model = toPiModel(agent)): 'off' | PiEffort {
  if (!model.reasoning) return 'off'
  const value = agent.harnessConfig.reasoningEffort
  if (levels.includes(value as PiEffort) && model.thinkingLevelMap?.[value as PiEffort] !== null) return value as PiEffort
  // "off" here means no user preference. Pi clamps it to a supported level
  // for mandatory-thinking models; the payload hook removes that synthetic level.
  return 'off'
}

/** Build the Pi-native model descriptor from the framework-neutral config. */
export function toPiModel(agentConfig: AgentConfig, catalog?:Pick<Model<string>,'maxTokens'|'contextWindow'|'reasoning'>): PiNativeModel {
	const anthropic = agentConfig.llmProvider === 'anthropic'
	const baseUrl = String(agentConfig.harnessConfig.baseUrl || agentConfig.harnessConfig.apiBase || (anthropic ? 'https://api.anthropic.com' : 'https://api.deepseek.com/v1'))
	const config=agentConfig.harnessConfig
	const metadata:ModelCapability={...knownModelCapability(agentConfig.llmModel||''),...(config.modelMetadata as ModelCapability||{})}
	const positive=(value:unknown)=>Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):undefined
	// Use the native catalog/model capacity. No product-level 4K/8K/16K cap.
	// Unknown custom models retain Pi's documented fallback until configured.
	// Only the Hub's binding-wide ceiling (beta pool) may lower the request.
	const modelId = agentConfig.llmModel || ''
  // The Hub passes a public catalog key only. Never replace the managed endpoint or credentials.
  const host = URL.canParse(baseUrl) ? new URL(baseUrl).hostname : ''
  const catalogKey = config.piCatalogProvider ?? (host === 'open.bigmodel.cn' ? 'zai-coding-cn' : host === 'api.z.ai' ? 'zai' : agentConfig.llmProvider)
  const zai = !anthropic && (catalogKey === 'zai' || catalogKey === 'zai-coding-cn')
    ? getBuiltinModels(catalogKey).find(entry => entry.id === modelId && entry.api === 'openai-completions')
    : undefined
  const glmLevels = !anthropic && /^glm-5\.3$/i.test(modelId)
    ? getBuiltinModels('zai').find(entry => entry.id === 'glm-5.3')?.thinkingLevelMap : undefined
  const capacity=modelCapacity(agentConfig,zai ?? catalog),cap=outputTokenCap(agentConfig)
	const maxTokens=Math.min(positive(config.maxTokens)||capacity.maxOutputTokens,cap??Infinity)
	const reasoning=metadata.reasoning??catalog?.reasoning??(typeof config.modelSupportsReasoning==='boolean'?config.modelSupportsReasoning:agentConfig.llmProvider==='deepseek')

	return {
		id: agentConfig.llmModel || 'deepseek-chat',
		name: agentConfig.llmModel || 'deepseek-chat',
		api: agentConfig.llmProvider === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
		provider: agentConfig.llmProvider || 'deepseek',
		baseUrl: anthropic ? baseUrl.replace(/\/v1\/?$/, '') : baseUrl,
		reasoning,
		...(zai?.compat ? {compat: {...zai.compat}} : {}),
    ...(zai?.thinkingLevelMap || glmLevels ? {thinkingLevelMap: {...(zai?.thinkingLevelMap ?? glmLevels)}} :
      metadata.thinkingRequired ? {thinkingLevelMap: {off:null}} : {}),
		input: agentConfig.harnessConfig.modelSupportsImages===true?['text','image']:['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: capacity.contextWindow,
		maxTokens,
	}
}

/** Convert a framework-neutral content block to Pi's native representation. */
export function toPiContent(block: any): any {
	switch (block.type) {
		case 'text':
			return { type: 'text', text: block.text }
		case 'reasoning':
			return { type: 'thinking', thinking: block.text }
		case 'tool_call':
			return {
				type: 'toolCall',
				id: block.id || crypto.randomUUID().replace(/-/g, '').slice(0, 16),
				name: block.name,
				arguments: typeof block.arguments === 'string'
					? JSON.parse(block.arguments || '{}')
					: (block.arguments ?? {}),
			}
		case 'tool_result':
			return {
				toolCallId: block.toolCallId,
				toolName: block.toolName,
				content: typeof block.content === 'string'
					? [{ type: 'text', text: block.content }]
					: block.content,
				isError: block.isError ?? false,
			}
		default:
			return { type: 'text', text: String(block) }
	}
}

/** Convert framework-neutral persisted messages to Pi-native messages. */
export function replayablePiMessages<T extends {role:string;content?:unknown}>(messages:T[],model?:PiNativeModel):T[] {
	if(model?.api !== 'anthropic-messages' || (model as Model<'anthropic-messages'>).compat?.allowEmptySignature) return messages
	return messages.flatMap(message=>{
		if(message.role !== 'assistant' || !Array.isArray(message.content)) return [message]
		// Pi otherwise turns unsigned historical thinking into spoken text. A
		// restored/aborted thought without its authentic signature is not replayable.
		const content=message.content.filter(block=>block.type !== 'thinking' || (typeof block.thinkingSignature === 'string' && block.thinkingSignature.trim().length > 0))
		return content.length ? [{...message,content}] : []
	})
}

export function toPiMessages(messages: Message[], model?: PiNativeModel): any[] {
	const nativeIdentity = {api:model?.api || 'openai-completions',provider:model?.provider || 'deepseek',model:model?.id || 'deepseek-chat'}
	const content = (block:any) => ({...toPiContent(block),...(block.type === 'reasoning' && model?.provider === 'deepseek' ? {thinkingSignature:'reasoning_content'} : {})})
	const converted: any[] = []
	for (const msg of messages) {
		if ((msg as any).role === 'toolCall') {
			const call = {
				type: 'toolCall',
				id: (msg as any).toolCallId || crypto.randomUUID().replace(/-/g, '').slice(0, 16),
				name: (msg as any).toolName || 'unknown',
				arguments: (() => {
					try { return JSON.parse(String((msg as any).content || '{}')) } catch { return {} }
				})(),
			}
			const previous = converted[converted.length - 1]
			if (previous?.role === 'assistant') {
				previous.__synbeatToolCallGroup = true
				previous.stopReason = 'toolUse'
				if (!previous.content.some((item: any) => item.id === call.id)) previous.content.push(call)
			} else {
				converted.push({ role: 'assistant', content: [call], __synbeatToolCallGroup: true, ...nativeIdentity, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: 'toolUse', timestamp: Date.now() })
			}
			continue
		}
		if ((msg as any).role === 'toolResult') {
			converted.push({
				role: 'toolResult' as const,
				toolCallId: (msg as any).toolCallId || '',
				toolName: (msg as any).toolName || '',
				content: [{ type: 'text', text: String((msg as any).content ?? '') }],
				isError: Boolean((msg as any).isError),
				timestamp: Date.now(),
			})
			continue
		}
		const convertedMessage = (() => {
			if (msg.role === 'user') {
				return {
					role: 'user' as const,
					content: typeof msg.content === 'string' ? msg.content : msg.content.map((block: any) => toPiContent(block)),
					timestamp: msg.timestamp ? new Date(msg.timestamp).getTime() : Date.now(),
				}
			}
			if (msg.role === 'assistant') {
				return {
					role: 'assistant' as const,
					content: typeof msg.content === 'string'
						? [{ type: 'text', text: msg.content }]
						: (msg.content as any[]).map(content),
					...nativeIdentity,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					stopReason: 'stop',
					timestamp: (msg as any).timestamp ? new Date((msg as any).timestamp).getTime() : Date.now(),
				}
			}
			return {
				role: 'toolResult' as const,
				toolCallId: (msg as any).toolCallId || '',
				toolName: (msg as any).toolName || '',
				content: typeof msg.content === 'string'
					? [{ type: 'text', text: msg.content }]
					: (msg.content as any[]).map(content),
				timestamp: (msg as any).timestamp ? new Date((msg as any).timestamp).getTime() : Date.now(),
			}
		})()
		const previous = converted.at(-1)
		if (convertedMessage.role === 'assistant' && previous?.role === 'assistant') previous.content.push(...convertedMessage.content)
		else converted.push(convertedMessage)
	}
	return replayablePiMessages(converted.map(({ __synbeatToolCallGroup: _group, ...message }) => message),model)
}
