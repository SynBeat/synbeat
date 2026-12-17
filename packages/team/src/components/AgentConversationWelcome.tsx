import { useLanguage, type Language } from '../language'
import { useMessages } from '../messages.i18n'
import { MessageCircleMore } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type Agent, type OfficialModel } from '../api'
import { Button } from './ui/button'

export function agentStarters(agent: Agent, language: Language = 'zh-CN') {
  let template = ''
  try { template = JSON.parse(agent.harnessConfigJson || '{}').officialTemplate?.id || '' } catch { /* use general starters */ }
  if (language === 'en') return template === 'synbeat-researcher' ? [
    { label: 'Research sources', prompt: 'Review the material I provide and save a report with key findings, supporting sources and gaps in the evidence.' },
    { label: 'Compare options', prompt: 'Compare these options, citing evidence for differences, when each is suitable and what still needs verification.\n' },
    { label: 'Check facts', prompt: 'Check these claims against the sources. Separate verified facts from inferences and unsupported claims.\n' },
  ] : [
    { label: 'Summarize material', prompt: 'Summarize the material I provide, including key findings, open questions and recommended next steps.\n' },
    { label: 'Draft a report', prompt: 'Draft a report.\nTopic and audience: \nSources: \nExpected output: \n' },
    { label: 'Review a plan', prompt: 'Review this plan for clarity, feasibility and risk. List issues and suggest changes.\n' },
  ]
  if (template === 'synbeat-researcher') return [
    { label: '资料研究', prompt: '请研究我提供的资料，整理关键发现、对应来源和信息缺口，并保存为研究报告。' },
    { label: '对比分析', prompt: '请比较以下方案或产品，列出有依据的差异、适用条件和待验证问题：\n' },
    { label: '核对来源', prompt: '请核对以下结论与所提供来源是否一致，区分已证实、推断和缺少依据的部分：\n' },
  ]
  return [
    { label: '整理资料', prompt: '请整理我提供的资料，提取关键结论、待确认问题和下一步建议。\n' },
    { label: '起草报告', prompt: '请帮我起草一份报告。主题和目标读者是：\n可参考的资料是：\n希望交付的内容是：\n' },
    { label: '检查方案', prompt: '请检查以下方案的目标、可行性和风险，给出问题清单与修改建议：\n' },
  ]
}
export function AgentConversationWelcome({ agent, model, providerId, environment, onChoose, onModelChanged }: { agent: Agent; model: string; providerId?: string; environment: string; onChoose: (prompt: string) => void; onModelChanged: () => Promise<void> }) {
  const tr = useMessages()
  const language = useLanguage()
  const [official, setOfficial] = useState<OfficialModel | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => { let alive = true; void api.officialModel().then(value => { if (alive) setOfficial(value) }).catch(() => undefined); return () => { alive = false } }, [])
  const native = Boolean(agent.nativeRuntimeConnectionId)
  const usingOfficial = !native && official?.configured && providerId === official.provider_id && (model === official.model || Boolean(official.registered_models?.includes(model)))
  const useOfficial = async () => { setBusy(true); setError(''); try { await api.applyOfficialModel(agent.id); await onModelChanged() } catch (e) { setError(e instanceof Error ? e.message : tr('configFailed')) } finally { setBusy(false) } }
  return <div data-testid="agent-conversation-welcome" className="flex min-h-[280px] flex-col items-center justify-center gap-3 px-3 py-8 text-center">
    <MessageCircleMore className="size-7 text-muted-foreground" />
    <p className="m-0 text-[11px] text-muted-foreground">{native ? tr('nativeModel') : usingOfficial ? tr('officialModel') : model} · {environment}</p>
    {usingOfficial && <p className="m-0 text-[11px] text-muted-foreground">{tr('remaining', {count: official.remaining_requests})}</p>}
    {!native && !providerId && !agent.llmModel && official?.configured && <Button size="sm" disabled={busy} onClick={() => void useOfficial()}>{busy ? tr('configuring') : tr('officialModel')}</Button>}
    {!native && !providerId && !agent.llmModel && official && !official.configured && <p className="m-0 max-w-sm text-xs text-muted-foreground">{official.reason}</p>}
    <h2 className="m-0 text-base font-semibold">{tr('welcomeAgent')}</h2>
    <div className="flex flex-wrap justify-center gap-2">{agentStarters(agent, language).map(item => <Button key={item.label} variant="secondary" size="sm" onClick={() => onChoose(item.prompt)}>{item.label}</Button>)}</div>
    <p className="m-0 text-xs text-muted-foreground">{tr('welcomeHint')}</p>
    {error && <p role="alert" className="m-0 text-xs text-destructive">{error}</p>}
  </div>
}
