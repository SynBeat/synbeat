import { localText, currentLanguage } from '../language'
import { useEffect, useRef, useState } from 'react'
import type { NativeRuntimeProbe, NativeRuntimeSetupAction } from '@synbeat/types'
import { api } from '../api'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'

const issueText: Record<NonNullable<NativeRuntimeProbe['issue']>, string> = {
  get version_failed() { return localText("Cannot verify the Codex version. Check your installation.", "无法确认 Codex 版本，请检查安装。") },
  get protocol_failed() { return localText("Codex failed the connection check. Update it and try again.", "当前 Codex 未通过连接检查，请更新后重试。") },
  get process_failed() { return localText("Codex could not start or has exited. Check the installation and retry.", "Codex 未能正常启动或已退出，请检查安装后重试。") },
  get timeout() { return localText("Check timed out. Try again later.", "检测超时，请稍后重试。") },
  get cancelled() { return localText("Check canceled. Run it again.", "检测已取消，请重新检测。") },
}
const windowsSandboxText: Record<NonNullable<NativeRuntimeProbe['windowsSandbox']>, string> = {
  get not_checked() { return localText("Not checked", "尚未检测") },
  get ready() { return localText("Codex reports ready. Task permissions remain unverified.", "Codex 报告已就绪，任务权限尚未验证") },
  get not_configured() { return localText("Finish setup in Codex first", "尚未配置，请先在 Codex 中完成设置") },
  get update_required() { return localText("Update required. Finish setup in Codex first.", "需要更新，请先在 Codex 中完成设置") },
  get check_unavailable() { return localText("Check the Codex version and settings", "无法确认，请检查 Codex 版本与设置") },
}

/** Setup is separate from the managed runtime picker until native execution is supported. */
export function NativeRuntimeSetup({ onRegistered, embedded = false }: { onRegistered?: () => void; embedded?: boolean } = {}) {
  const desktop = window.synbeatDesktop?.version === 1
  const [probe, setProbe] = useState<NativeRuntimeProbe | null>(null)
  const [action, setAction] = useState<NativeRuntimeSetupAction | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [nativeConsent, setNativeConsent] = useState(false)
  const revision = useRef(0)
  useEffect(() => {
    if (!desktop) return
    const controller = new AbortController()
    const current = ++revision.current
    void api.nativeCodexSetup(controller.signal).then(value => { if (revision.current === current) { setProbe(value.probe); setAction(value.action) } }).catch(() => undefined)
    return () => { revision.current++; controller.abort() }
  }, [desktop])
  const running = action?.status === 'running'
  useEffect(() => {
    if (!desktop || !running) return
    const controller = new AbortController()
    const current = revision.current
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const value = await api.nativeCodexSetup(controller.signal)
        if (controller.signal.aborted || revision.current !== current) return
        if (value.action && value.action.status !== 'running') {
          try {
            const checked = await api.probeNativeCodex()
            if (!controller.signal.aborted && revision.current === current) setProbe(checked.probe)
          } catch { /* The explicit recheck remains available if Codex is still closing. */ }
          if (!controller.signal.aborted && revision.current === current) setAction(value.action)
          return
        }
        setAction(value.action)
      } catch { /* A transient read failure must not relaunch login or sandbox setup. */ }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1000)
    }
    timer = setTimeout(() => void poll(), 500)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [desktop, running, action?.id])
  const check = async () => {
    const current = ++revision.current
    setBusy(true); setError('')
    try { const value = await api.probeNativeCodex(); if (revision.current === current) setProbe(value.probe) }
    catch { if (revision.current === current) setError(localText("Cannot detect local Codex. Update the desktop app and sign in again.", "无法检测本机 Codex，请确认桌面 App 已更新并重新登录。")) }
    finally { if (revision.current === current) setBusy(false) }
  }
  const register = async () => {
    const current = ++revision.current
    setBusy(true); setError(''); setSaved(false)
    try {
      const value = await api.registerNativeCodex()
      await api.authorizeNativeCodex(value.connection.id)
      if (revision.current === current) { setProbe(value.probe); setSaved(true); onRegistered?.() }
    } catch { if (revision.current === current) setError(localText("Connection authorization incomplete. Update the Hub and connect this computer to the Team execution service, then try again.", "连接授权未完成。请确认 Hub 已更新，且这台电脑已连接 Team 执行服务，然后重试。")) }
    finally { if (revision.current === current) setBusy(false) }
  }
  const setup = async (kind: NativeRuntimeSetupAction['kind']) => {
    const current = ++revision.current
    setBusy(true); setError(''); setSaved(false)
    try {
      const value = await api.startNativeCodexSetup(kind)
      if (revision.current !== current) return
      setAction(value.action)
      if (value.action.status !== 'running') {
        const checked = await api.probeNativeCodex()
        if (revision.current === current) setProbe(checked.probe)
      }
    } catch { if (revision.current === current) setError(localText("Could not start setup. Stop local tasks and retry. If needed, follow the official instructions.", "设置未能开始。请停止本机任务后重试；仍有问题可按官方说明操作。")) }
    finally { if (revision.current === current) setBusy(false) }
  }
  const cancelLogin = async () => {
    if (!action || action.kind !== 'login') return
    const current = ++revision.current
    setBusy(true); setError('')
    try {
      const value = await api.cancelNativeCodexLogin(action.id)
      if (revision.current === current) setAction(value.action)
      const checked = await api.probeNativeCodex()
      if (revision.current === current) setProbe(checked.probe)
    } catch { if (revision.current === current) setError(localText("Sign-in status changed. Check again.", "登录状态已变化，请重新检测。")) }
    finally { if (revision.current === current) setBusy(false) }
  }
  const installation = !probe ? localText("Not checked", "尚未检测") : probe.installation === 'found' ? (currentLanguage() === 'en' ? `Detected${probe.version ? ` · ${probe.version}` : ''}` : `已发现${probe.version ? ` · ${probe.version}` : ''}`)
    : probe.installation === 'launcher_only' ? localText("Launcher found but no usable executable", "发现启动脚本，未找到可用程序") : localText("No usable installation found", "未发现可用安装")
  const authentication = running && action?.kind === 'login' ? localText("Waiting for browser sign-in", "等待浏览器登录") : !probe || probe.authentication === 'unknown' ? localText("Unconfirmed", "尚未确认")
    : probe.authentication === 'required' ? localText("Sign in to Codex", "需要在 Codex 中登录")
      : probe.authentication === 'not_required' ? localText("This service does not require OpenAI sign-in", "当前服务无需 OpenAI 登录")
        : probe.accountType === 'chatgpt' ? localText("ChatGPT credentials saved", "已保存 ChatGPT 登录信息")
          : probe.accountType === 'apiKey' ? localText("Using an API key", "使用 API Key") : localText("Using Amazon Bedrock", "使用 Amazon Bedrock")
  return <details className={embedded ? 'px-4 py-3.5' : 'rounded-xl border border-border bg-card px-4 py-3.5'}>
    <summary className="cursor-pointer text-sm font-medium text-foreground">{localText("Connect an existing coding tool · Codex", "连接已有 Coding 工具 · Codex")}</summary>
    <div className="mt-3 space-y-3 text-xs">
      <p className="m-0 leading-relaxed text-muted-foreground">{localText("Connect your installed Codex using its local account and model. Link it in the agent profile to send tasks in direct chats on this computer.", "连接你已安装的 Codex，使用本机原生账号与模型。在智能体资料页绑定后，可在这台电脑的私聊中发送任务。")}</p>
      {desktop ? <>
        {action && <div className="rounded-lg bg-muted/50 p-3" role="status" aria-live="polite">
          {action.status === 'running' ? action.kind === 'login' ? <>
            <p className="m-0">{localText("Finish signing in to Codex in your browser. This page updates automatically.", "请在浏览器完成 Codex 登录，完成后此处会自动更新。")}</p>
            {action.authUrl && <Button className="mt-2" type="button" size="sm" variant="secondary" disabled={busy} onClick={() => { void api.openNativeCodexLogin(action.id).catch(() => setError(localText("Cannot open the sign-in page. Check whether sign-in is still in progress.", "登录页未能打开，请确认该登录仍在进行。"))) }}>{localText("Open ChatGPT sign-in", "打开 ChatGPT 登录页")}</Button>}
            <Button className="ml-3" type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void cancelLogin()}>{localText("Cancel sign-in", "取消本次登录")}</Button>
          </> : <p className="m-0">{localText("Respond to the Windows administrator prompt. Waiting for Codex to finish sandbox setup.", "请处理 Windows 的管理员授权提示，正在等待 Codex 完成沙箱设置。")}</p>
            : <p className="m-0">{action.status === 'succeeded' ? (action.kind === 'login' ? localText("Codex sign-in check complete.", "Codex 登录检查已完成。") : localText("Codex sandbox check complete. Task permissions remain unverified.", "Codex 沙箱设置检查已完成，任务权限仍需验证。"))
              : action.status === 'unknown' ? localText("Sandbox status unknown. Windows setup may still be running. Respond to system prompts and check again.", "未能确认沙箱设置结果，Windows 设置可能仍在继续。请处理系统提示后重新检测。")
                : action.status === 'cancelled' ? localText("Sign-in canceled. Existing credentials are unchanged.", "本次登录已取消，已有登录信息不会被清除。")
                  : action.kind === 'login' ? localText("Codex sign-in incomplete. Retry or follow the official instructions and check again.", "Codex 登录未完成。可以重试，或按官方说明登录后重新检测。") : localText("Sandbox setup incomplete. Confirm admin access or follow the official instructions and check again.", "沙箱设置未完成。请确认管理员授权，或按官方说明处理后重新检测。")}</p>}
        </div>}
        <dl className="m-0 divide-y divide-border/70 rounded-lg border border-border bg-muted/20" aria-live="polite">
          <div className="flex justify-between gap-3 px-3 py-2"><dt className="text-muted-foreground">{localText("Local installation", "本机安装")}</dt><dd className="m-0 text-right font-medium">{installation}</dd></div>
          <div className="flex justify-between gap-3 px-3 py-2"><dt className="text-muted-foreground">{localText("Connection check", "连接检查")}</dt><dd className="m-0 font-medium">{probe?.protocol === 'available' ? localText("Approved", "已通过") : probe?.protocol === 'unavailable' ? localText("Failed", "未通过") : localText("Not checked", "尚未检测")}</dd></div>
          <div className="flex justify-between gap-3 px-3 py-2"><dt className="text-muted-foreground">{localText("Account status", "账号状态")}</dt><dd className="m-0 text-right font-medium">{authentication}</dd></div>
          {probe?.windowsSandbox && <div className="flex justify-between gap-3 px-3 py-2"><dt className="text-muted-foreground">{localText("Windows sandbox", "Windows 沙箱")}</dt><dd className="m-0 text-right font-medium">{running && action?.kind === 'windows_sandbox' ? localText("Setting up", "正在设置") : windowsSandboxText[probe.windowsSandbox]}</dd></div>}
        </dl>
        {!running && probe?.protocol === 'available' && !probe.issue && probe.authentication === 'required' && <div className="space-y-2">
          <p className="m-0 text-muted-foreground">{localText("Sign in to local Codex with your ChatGPT account. Codex stores credentials on this computer.", "使用你自己的 ChatGPT 账号登录本机 Codex。登录信息由 Codex 保存在本机。")}</p>
          <Button type="button" size="sm" variant="secondary" disabled={busy || running} onClick={() => void setup('login')}>{localText("Sign in to Codex", "登录 Codex")}</Button>
        </div>}
        {!running && probe?.windowsSandbox && !['not_checked', 'ready'].includes(probe.windowsSandbox) && <div className="space-y-2">
          <p className="m-0 text-muted-foreground">{localText("Codex will request Windows administrator access to set up local isolation.", "Codex 将请求 Windows 管理员授权，配置本机隔离环境。")}<a className="text-primary underline" href="https://learn.chatgpt.com/docs/windows/windows-sandbox" target="_blank" rel="noreferrer">{localText("View setup instructions", "查看设置说明")}</a></p>
          {['not_configured', 'update_required'].includes(probe.windowsSandbox) && <Button type="button" size="sm" variant="secondary" disabled={busy || running} onClick={() => void setup('windows_sandbox')}>{localText("Set up Windows sandbox", "设置 Windows 沙箱")}</Button>}
        </div>}
        {probe?.issue && <p role="status" className="m-0 text-muted-foreground">{issueText[probe.issue]}</p>}
        {probe?.authentication === 'present' && <p className="m-0 text-muted-foreground">{localText("Credentials found. Plan limits and task availability remain unverified.", "登录信息已存在，套餐额度和任务可用性尚未验证。")}</p>}
        {error && <p role="alert" className="m-0 text-destructive">{error}</p>}
        {!running && probe?.protocol === 'available' && !probe.issue && <div className="space-y-2">
          <p className="m-0 leading-relaxed text-muted-foreground">{localText("Native Codex can read files accessible to your local account. Writes are limited to the authorized working folder. Tools use the Codex sandbox and the approvals you grant. The model service uses the network. Native plugins and MCP services may have separate permissions. Stopping a task requests cancellation and closes the execution process. You may need to stop background services launched by tools separately. These permissions differ from Team-managed folder isolation.", "原生 Codex 可以读取本机账号有权读取的文件，写入限于已授权工作目录；工具操作使用 Codex 的沙箱和本次审批。模型服务会联网，原生配置的插件及 MCP 也可能有独立权限。停止任务会请求 Codex 中止并关闭执行进程，工具自行启动的后台服务可能需要你另行停止。这与 Team 受管执行的目录隔离不同。")}</p>
          <label className="flex cursor-pointer items-start gap-2"><Checkbox className="mt-0.5" checked={nativeConsent} disabled={busy} onCheckedChange={checked => setNativeConsent(Boolean(checked))} /><span>{localText("I understand this scope and allow this local connection to run native tasks.", "我理解上述范围，允许此本机连接按原生模式执行任务。")}</span></label>
          <Button type="button" size="sm" variant="secondary" disabled={busy || running || !nativeConsent} onClick={() => void register()}>{localText("Authorize and save local connection", "授权并保存本机连接")}</Button>
        </div>}
        {saved && <p role="status" className="m-0 text-muted-foreground">{localText("Connection saved. Select it under Execution source in the agent profile. Saving does not switch the agent automatically.", "连接已保存。可在智能体资料页的“执行来源”中选择；保存连接不会自动切换智能体。")}</p>}
        <div className="flex items-center gap-3"><Button type="button" size="sm" variant="outline" disabled={busy || running} onClick={() => void check()}>{busy ? localText("Processing…", "正在处理…") : probe ? localText("Check again", "重新检测") : localText("Detect local Codex", "检测本机 Codex")}</Button><a className="text-primary underline underline-offset-4" href="https://learn.chatgpt.com/docs/cli" target="_blank" rel="noreferrer">{localText("Installation and sign-in instructions", "安装与登录说明")}</a></div>
        {probe && <p className="m-0 text-xs text-muted-foreground">{localText("Last checked", "最近检测于")} {new Date(probe.checkedAt).toLocaleTimeString(currentLanguage())}。{running ? localText("Updates automatically when setup finishes.", "设置结束后自动更新。") : localText("Check again after installing or signing in elsewhere.", "在其他地方安装或登录后，请重新检测。")}</p>}
      </> : <p className="m-0 text-muted-foreground">{localText("Open SynBeat Desktop on the computer that will run tasks to detect Codex.", "请在执行任务的电脑上打开即应桌面版，检测该电脑上的 Codex。")}</p>}
    </div>
  </details>
}
