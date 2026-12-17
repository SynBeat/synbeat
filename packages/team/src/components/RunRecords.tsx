import { localText } from '../language'
import { useEffect, useState } from 'react'
import { api, type AdminRun } from '../api'
import { cn } from '../lib/utils'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup } from './ui/detail-primitives'
import { Input } from './ui/input'
import { NativeSelect } from './ui/native-select'

export type ConversationFilter = { id: string; name: string }
export type RunNavigation = (run: AdminRun) => (() => void) | undefined
const statuses: Record<string, string> = { get queued() { return localText("Queued", "排队中") }, get leased() { return localText("Assigned", "已分配") }, get running() { return localText("Running", "运行中") }, get retry_wait() { return localText("Waiting to retry", "等待重试") }, get cancel_requested() { return localText("Canceling", "正在取消") }, get completed() { return localText("Completed", "已完成") }, get failed() { return localText("Failed", "失败") }, get cancelled() { return localText("Canceled", "已取消") }, get interrupted() { return localText("Interrupted", "已中断") } }

function statusTone(state: string) {
  if (state === 'completed') return 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
  if (state === 'failed' || state === 'interrupted') return 'bg-destructive/10 text-destructive'
  if (state === 'running' || state === 'leased' || state === 'queued') return 'bg-sky-500/10 text-sky-700 dark:text-sky-400'
  return 'bg-secondary text-muted-foreground'
}

const modelErrorLabels: Record<string, string> = {
  get official_daily_limit() { return localText("Quota exhausted", "额度耗尽") },
  get official_concurrent_limit() { return localText("Concurrency limit", "并发限流") },
  get official_task_limit() { return localText("Task request limit", "单任务请求上限") },
  get official_model_unregistered() { return localText("Unregistered beta model", "未登记内测模型") },
  get official_model_denied() { return localText("Beta model access denied", "内测模型未授权") },
  get upstream_rate_limit() { return localText("Upstream rate limit", "上游限流") },
  get upstream_auth_error() { return localText("Upstream authentication failed", "上游鉴权失败") },
  get upstream_client_error() { return localText("Upstream request error", "上游请求错误") },
  get upstream_server_error() { return localText("Upstream service failure", "上游服务故障") },
  get upstream_timeout() { return localText("Upstream timeout", "上游超时") },
  get upstream_http_error() { return localText("Upstream error", "上游错误") },
  get provider_unreachable() { return localText("Upstream unreachable", "上游不可达") },
  get body_too_large() { return localText("Request too large", "请求体过大") },
  get invalid_request() { return localText("Invalid request parameters", "请求参数无效") },
  get authorization_denied() { return localText("Execution permission denied", "执行授权拒绝") },
  get request_cancelled() { return localText("Request canceled", "请求已取消") },
  get request_timeout() { return localText("Request timed out", "请求超时") },
}

function modelErrorText(code: string | null) {
  if (!code) return ''
  return modelErrorLabels[code] ? `${modelErrorLabels[code]} (${code})` : code
}

function RunDetails({ run, navigate }: { run: AdminRun; navigate: RunNavigation }) {
  const [calls, setCalls] = useState<Awaited<ReturnType<typeof api.adminToolCalls>>['items']>()
  const [requests, setRequests] = useState<Awaited<ReturnType<typeof api.adminModelRequests>>['items']>()
  const [error, setError] = useState('')
  const [requestError, setRequestError] = useState('')
  useEffect(() => {
    const ac = new AbortController()
    void api.adminToolCalls(run.id, ac.signal).then(page => { if (!ac.signal.aborted) setCalls(page.items) }).catch(e => { if (!ac.signal.aborted) setError(e.message) })
    void api.adminModelRequests(run.id, ac.signal).then(page => { if (!ac.signal.aborted) setRequests(page.items) }).catch(e => { if (!ac.signal.aborted) setRequestError(e.message) })
    return () => ac.abort()
  }, [run.id])
  const open = navigate(run)
  return (
    <div className="space-y-3 border-t border-border/70 bg-muted/30 px-4 py-3.5 text-xs">
      <div className="space-y-1 text-muted-foreground">
        <p className="m-0 font-mono text-foreground/90">{localText("Run ID", "运行编号")} {run.id}</p>
        <p className="m-0">{localText("Started", "开始于")} {new Date(run.started_at).toLocaleString()}{run.ended_at && ' ' + localText("· Ended", "· 结束于") + ' ' + new Date(run.ended_at).toLocaleString()}</p>
        {['failed', 'interrupted'].includes(run.state) && (
          <p className="m-0 font-medium text-destructive">
            {localText("Failure: ", "失败原因：")}{run.failure_message
              ? `${run.failure_message}${run.failure_code ? `（${run.failure_code}）` : ''}`
              : (run.failure_code || localText("No reason recorded by runner", "运行器未记录原因"))}
          </p>
        )}
        {run.state === 'cancelled' && run.failure_message && (
          <p className="m-0 text-muted-foreground">{localText("Before stopping: ", "停止前记录：")}{run.failure_message}</p>
        )}
      </div>
      <div className="space-y-1.5">
        <h4 className="m-0 text-xs font-semibold text-foreground">{localText("Model requests", "模型请求")}</h4>
        {requestError ? <p role="alert" className="m-0 text-destructive">{requestError}</p> : !requests ? <p className="m-0 text-muted-foreground">{localText("Loading…", "正在读取…")}</p> : requests.length ? (
          <div className="space-y-1 rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs">
            {requests.map(r => (
              <p key={`${r.attempt}-${r.seq}`} className={cn('m-0 break-words', r.http_status >= 400 ? 'text-destructive' : 'text-foreground/90')}>
                {new Date(r.created_at).toLocaleTimeString()} · #{r.attempt}-{r.seq} · HTTP {r.http_status} · {r.http_status < 300 ? localText("Success", "成功") : (modelErrorText(r.error_code) || localText("Failed", "失败"))}{r.error_message ? ` · ${r.error_message}` : ''}
              </p>
            ))}
          </div>
        ) : <p className="m-0 text-muted-foreground">{localText("No model requests recorded", "没有模型请求记录")}</p>}
      </div>
      <div className="space-y-1.5">
        <h4 className="m-0 text-xs font-semibold text-foreground">{localText("Tool call", "工具调用")}</h4>
        {error ? <p role="alert" className="m-0 text-destructive">{error}</p> : !calls ? <p className="m-0 text-muted-foreground">{localText("Loading…", "正在读取…")}</p> : calls.length ? (
          <div className="space-y-1 rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs">
            {calls.map(c => <p key={c.id} className="m-0 break-words text-foreground/90">{new Date(c.created_at).toLocaleTimeString()} · {c.tool_name} · {c.content}</p>)}
          </div>
        ) : <p className="m-0 text-muted-foreground">{localText("No tool calls recorded", "没有工具调用记录")}</p>}
      </div>
      {open && <Button variant="outline" size="sm" onClick={open}>{localText("Open original chat", "打开原会话")}</Button>}
    </div>
  )
}

export function RunRecords({ organization, revision, navigate, initialConversation }: { organization: string; revision: number; navigate: RunNavigation; initialConversation?: ConversationFilter }) {
  const [space, setSpace] = useState(''), [user, setUser] = useState(''), [chat, setChat] = useState(''), [state, setState] = useState('')
  const [day, setDay] = useState(''), [conversation, setConversation] = useState(initialConversation)
  const [offset, setOffset] = useState(0), [expanded, expand] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(true)
  const [page, setPage] = useState<Awaited<ReturnType<typeof api.adminRunPage>>>()
  useEffect(() => {
    const ac = new AbortController()
    setBusy(true); setError(''); expand('')
    const start = day ? new Date(day + 'T00:00:00') : undefined
    const end = start && new Date(start); if (end) end.setDate(end.getDate() + 1)
    void api.adminRunPage({ from: start?.toISOString(), until: end?.toISOString(), conversation: conversation?.id, organization_context: organization, workspace: space || undefined, user: user || undefined, chat: chat.trim() || undefined, state: state || undefined, offset: String(offset) }, ac.signal)
      .then(p => { if (!ac.signal.aborted) setPage(p) })
      .catch(e => { if (!ac.signal.aborted) setError(e.message) })
      .finally(() => { if (!ac.signal.aborted) setBusy(false) })
    return () => ac.abort()
  }, [organization, space, user, chat, state, offset, revision, day, conversation])

  return (
    <section className="space-y-4">
      <p className="m-0 text-xs text-muted-foreground">{localText("Organization ·", "组织 ·")} {organization}</p>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect aria-label={localText("Space", "空间")} innerClassName="text-xs" value={space} onChange={e => { setSpace(e.target.value); setOffset(0) }}>
          <option value="">{localText("All spaces", "全部空间")}</option>
          {page?.spaces.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </NativeSelect>
        <NativeSelect aria-label={localText("Initiator", "发起人")} innerClassName="text-xs" value={user} onChange={e => { setUser(e.target.value); setOffset(0) }}>
          <option value="">{localText("All users", "全部用户")}</option>
          {page?.users.map(u => <option key={u}>{u}</option>)}
        </NativeSelect>
        <Input aria-label={localText("Date", "日期")} className="w-auto text-xs" type="date" value={day} onChange={e => { setDay(e.target.value); setOffset(0) }} />
        {conversation && <Button variant="outline" size="sm" onClick={() => { setConversation(undefined); setOffset(0) }}>{localText("Chat ·", "会话 ·")} {conversation.name} ×</Button>}
        <Input className="w-[210px] max-w-full text-xs" aria-label={localText("Search by chat or run ID", "搜索会话或运行编号")} maxLength={200} placeholder={localText("Search by chat or run ID", "搜索会话或运行编号")} value={chat} onChange={e => { setChat(e.target.value); setOffset(0) }} />
      </div>

      {busy ? (
        <InsetGroup padded><p role="status" className="m-0 text-xs text-muted-foreground">{localText("Loading runs…", "读取运行中…")}</p></InsetGroup>
      ) : error ? (
        <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{error}</AlertDescription></Alert>
      ) : page && (
        <>
          <div className="flex flex-wrap gap-1.5">
            {['', ...new Set([...Object.keys(page.counts), ...(state ? [state] : [])])].map(s => (
              <Button size="sm" key={s} aria-pressed={state === s} variant={state === s ? 'default' : 'outline'} onClick={() => { setState(s); setOffset(0) }}>
                {statuses[s] || s || localText("All", "全部")} {s ? (page.counts[s] || 0) : Object.values(page.counts).reduce((a, b) => a + b, 0)}
              </Button>
            ))}
          </div>

          {page.items.length ? (
            <InsetGroup>
              {page.items.slice(0, 30).map(run => (
                <article key={run.id}>
                  <button type="button" className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--row-hover)]" aria-expanded={expanded === run.id} onClick={() => expand(expanded === run.id ? '' : run.id)}>
                    <div className="min-w-0 flex-1">
                      <strong className="block truncate text-sm font-medium text-foreground">{run.conversation || run.id}</strong>
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">{run.workspace || run.workspace_id} · {run.username} {localText("Started by ·", "发起 ·")} {run.agent} {localText("Run by ·", "执行 ·")} {new Date(run.started_at).toLocaleString()}</span>
                    </div>
                    <span className={cn('shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium', statusTone(run.state))}>{statuses[run.state] || run.state}</span>
                  </button>
                  {expanded === run.id && <RunDetails run={run} navigate={navigate} />}
                </article>
              ))}
            </InsetGroup>
          ) : (
            <EmptyCard description={localText("No matching runs.", "没有符合条件的运行。")} />
          )}

          {(offset > 0 || page.items.length > 30) && (
            <div className="flex gap-2">
              {offset > 0 && <Button variant="outline" size="sm" onClick={() => setOffset(offset - 30)}>{localText("Previous", "上一页")}</Button>}
              {page.items.length > 30 && <Button variant="outline" size="sm" onClick={() => setOffset(offset + 30)}>{localText("Next", "下一页")}</Button>}
            </div>
          )}
        </>
      )}
    </section>
  )
}
