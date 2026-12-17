import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import { api, type Agent, type AgentSession, type Room, type Schedule } from '../api'
import { Alert, AlertDescription } from './ui/alert'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Textarea } from './ui/textarea'
import { NativeSelect } from './ui/native-select'
const errorText = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)

const localTime = (value?:string|null) => { if(!value)return ''; const date=new Date(value); return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16) }
const SCHEDULE_CRON_PRESETS = [
  { get label() { return localText("Hourly", "每小时") }, value: '0 * * * *' },
  { get label() { return localText("Daily at 9:00", "每天 9:00") }, value: '0 9 * * *' },
  { get label() { return localText("Mondays at 9:00", "每周一 9:00") }, value: '0 9 * * 1' },
  { get label() { return localText("Monthly on day 1 at 9:00", "每月 1 日 9:00") }, value: '0 9 1 * *' },
]

export function ScheduleDialog({ agent, rooms, editing, onClose, onSaved, lockedRoom, agents, sessionId }: { lockedRoom?: Room | null; sessionId?: string; agents?: Agent[]; agent: Agent; rooms: Room[]; editing: Schedule | 'new'; onClose: () => void; onSaved: () => void | Promise<void> }) {
  const tr = useMessages()
  const [form, setForm] = useState(() => editing === 'new'
    ? { expires_at:'', notification_mode:'always', name: '', prompt: '', cron_expression: '0 9 * * *', timezone: 'Asia/Shanghai', room_id: lockedRoom?.id || '', agent_id: agent.id }
    : { expires_at:localTime(editing.expires_at),notification_mode:editing.notification_mode||'always',name: editing.name, prompt: editing.prompt || '', cron_expression: editing.cron_expression, timezone: editing.timezone || 'UTC', room_id: editing.room_id || '', agent_id: editing.agent_id || agent.id })
  const [saving, setSaving] = useState(false)
  const [selectedSession,setSelectedSession]=useState(sessionId||(editing!=='new'?editing.session_id:'')||'')
  const [sessions,setSessions]=useState<AgentSession[]>([])
  const [scheduleFormError, setScheduleFormError] = useState('')
  useEffect(()=>{
    if(form.room_id||sessionId||editing!=='new')return
    const controller=new AbortController();setSessions([]);setSelectedSession('')
    void api.sessions(form.agent_id,controller.signal).then(result=>{if(!controller.signal.aborted)setSessions(result.items)})
      .catch(error=>{if(!controller.signal.aborted)setScheduleFormError(errorText(error))})
    return ()=>controller.abort()
  },[form.agent_id,form.room_id,sessionId,editing])
  const save = async () => {
    if (!form.name.trim() || !form.cron_expression.trim() || saving) return
    setSaving(true); setScheduleFormError('')
    try {
      const body = { expires_at:form.expires_at?new Date(form.expires_at).toISOString():null,notification_mode:form.notification_mode,name: form.name.trim(), prompt: form.prompt.trim(), cron_expression: form.cron_expression.trim(), timezone: form.timezone.trim() || 'UTC', agent_id: form.agent_id, room_id: lockedRoom !== undefined ? lockedRoom?.id || '' : form.room_id }
      if (editing === 'new') await api.createSchedule({ ...body, ...(selectedSession && !body.room_id ? { session_id: selectedSession } : {}) })
      else await api.updateSchedule(editing.id, { ...body, ...(editing.version?{version:editing.version}:{}) })
      onClose()
      await onSaved()
    } catch (reason) { setScheduleFormError(errorText(reason)) }
    finally { setSaving(false) }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
    <DialogContent className="max-w-[460px]">
      <DialogHeader><DialogTitle>{editing === 'new' ? tr('uiNewScheduledTask') : tr('uiEditScheduledTask')}</DialogTitle><DialogDescription>{tr('workspaceRunsAutomaticallyAtTheScheduledTimeAnd')}{lockedRoom === undefined ? tr('workspaceTheSelectedChat') : lockedRoom ? `「${lockedRoom.name}」` : tr('workspaceTheCurrentAgentChat')}。</DialogDescription></DialogHeader>
      <div className="flex max-h-[65dvh] flex-col gap-4 overflow-y-auto px-0.5">
        {agents && <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-agent">{tr('workspaceAssignedAgent')}</Label><NativeSelect disabled={editing !== 'new' && editing.storage_backend === 'postgres'} id="schedule-agent" className="h-9" value={form.agent_id} onChange={event => setForm(current => ({ ...current, agent_id: event.target.value }))}>{!agents.some(item => item.id === form.agent_id) && <option value={form.agent_id}>{tr('workspaceOriginalAgentLeft')}</option>}{agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</NativeSelect></div>}
        <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-name">{tr('uiName')}</Label><Input id="schedule-name" autoFocus value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder={tr('workspaceEGDailyStandUpReport')} /></div>
        <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-prompt">{tr('workspacePrompt')}</Label><Textarea id="schedule-prompt" className="min-h-[72px] text-xs" rows={3} value={form.prompt} onChange={(event) => setForm((current) => ({ ...current, prompt: event.target.value }))} placeholder={tr('workspaceWhatTheAgentShouldDoAtThe')} /><p className="m-0 text-[11px] text-muted-foreground">{tr('workspaceLeaveBlankToUseTheDefaultPrompt')}</p></div>
        <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-cron">{tr('workspaceCronExpression')}</Label><Input id="schedule-cron" className="font-mono" value={form.cron_expression} onChange={(event) => setForm((current) => ({ ...current, cron_expression: event.target.value }))} placeholder="0 9 * * *" /><div className="flex flex-wrap gap-1">{SCHEDULE_CRON_PRESETS.map((preset) => <button type="button" key={preset.value} className="cursor-pointer rounded-[6px] bg-accent px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:text-foreground" onClick={() => setForm((current) => ({ ...current, cron_expression: preset.value }))}>{preset.label}</button>)}</div></div>
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-target">{tr('workspaceSendTo')}</Label><NativeSelect disabled={lockedRoom !== undefined || editing !== 'new' && editing.storage_backend === 'postgres'} id="schedule-target" value={form.room_id} onChange={(event) => setForm((current) => ({ ...current, room_id: event.target.value }))}><option value="">{tr('workspaceDirectMessagePersonalSpace')}</option>{rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}</NativeSelect></div>
          <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-timezone">{tr('workspaceTimeZone2')}</Label><Input id="schedule-timezone" value={form.timezone} onChange={(event) => setForm((current) => ({ ...current, timezone: event.target.value }))} placeholder="Asia/Shanghai" /></div>
        </div>
        <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-expiry">{tr('workspaceEndTimeLocalTimeOptional')}</Label><Input id="schedule-expiry" type="datetime-local" value={form.expires_at} onChange={event=>setForm(current=>({...current,expires_at:event.target.value}))} /></div>
        {!form.room_id&&!sessionId&&editing==='new'&&<div className="flex flex-col gap-1.5"><Label htmlFor="schedule-session">{tr('workspaceExecutionChat')}</Label><NativeSelect id="schedule-session" value={selectedSession} onChange={event=>setSelectedSession(event.target.value)}><option value="">{tr('workspaceChooseAChat')}</option>{sessions.map(session=><option key={session.id} value={session.id}>{session.title||tr('untitled')}</option>)}</NativeSelect><p className="m-0 text-[11px] text-muted-foreground">{tr('workspaceChooseAChatWithCloudExecutionEnabled')}</p></div>}
        {(form.room_id || selectedSession || editing!=='new' && editing.session_id) && <div className="flex flex-col gap-1.5"><Label htmlFor="schedule-notification">{tr('workspaceNotificationMethod')}</Label><NativeSelect id="schedule-notification" value={form.notification_mode} onChange={event=>setForm(current=>({...current,notification_mode:event.target.value}))}><option value="always">{tr('uiReportAfterEveryRun')}</option><option value="changes">{tr('uiNotifyOnChangesOrWhenActionIs')}</option></NativeSelect></div>}
        {scheduleFormError && <Alert variant="destructive"><AlertDescription className="text-[13px]">{scheduleFormError}</AlertDescription></Alert>}
      </div>
      <DialogFooter className="flex-row gap-2"><Button variant="secondary" disabled={saving} onClick={onClose}>{tr('uiCancel')}</Button><Button disabled={!form.name.trim() || !form.cron_expression.trim() || saving} onClick={() => void save()}>{saving && <LoaderCircle className="spin" />}{editing === 'new' ? tr('uiCreate') : tr('uiSave')}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
