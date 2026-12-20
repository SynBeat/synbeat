import {useDeviceReady} from './deviceReady'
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

function useProbeSignal(){
  const active=useRef<AbortController|null>(null)
  useEffect(()=>()=>active.current?.abort(),[])
  return ()=>{
    active.current?.abort()
    active.current=new AbortController()
    return active.current.signal
  }
}
function signatureLabel(probe:NativeRuntimeProbe){
  return probe.issue==='timeout'?localText('Signature check timed out','签名验证超时'):localText('Security check failed','未通过安全检查')
}
function useConnectionWait(){
  const device=useDeviceReady('native')
  const active=useRef<AbortController | null>(null)
  useEffect(()=>()=>active.current?.abort(),[])
  async function wait(){
    active.current?.abort()
    const controller=new AbortController()
    active.current=controller
    device.setStage(undefined)
    return device.wait(controller.signal)
  }
  return {wait,status:device.message&&<p role="status">{device.message}</p>}
}
function connectionError(stage:string){
  if(stage==='device')return localText('Cannot reach the local execution service. Check the desktop connection and retry.','本机执行服务尚未就绪，请检查桌面端的设备连接后重试。')
  return localText('Could not connect. Check your CLI sign-in and network, then try again.','连接失败，请检查本机工具的登录状态和网络后重试。')
}

function ToolCheck({tool,probe,disabled,checking,onCheck,installation,account,children}:{
  tool:string;probe?:NativeRuntimeProbe|null;disabled:boolean;checking:boolean;onCheck:()=>void
  installation:string;account:string;children?:React.ReactNode
}){
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-3">
      <Button type="button" size="sm" variant={probe?'outline':'default'} disabled={disabled} onClick={onCheck}>
        {checking?localText('Checking…','检测中…'):probe?localText('Check again','重新检测'):localText('Check '+tool,'检测本机 '+tool)}
      </Button>
      {probe&&<span className="text-muted-foreground">{localText('Last checked','最近检测于')} <time dateTime={probe.checkedAt}>{new Date(probe.checkedAt).toLocaleString(currentLanguage())}</time></span>}
      {tool==='Codex'&&<a className="text-primary underline underline-offset-4" href="https://learn.chatgpt.com/docs/cli" target="_blank" rel="noreferrer">{localText('Installation and sign-in instructions','安装与登录说明')}</a>}
    </div>
    {probe&&<dl className="m-0 divide-y divide-border/70 rounded-lg border border-border bg-muted/20" aria-live="polite">
      {[[localText('Local installation','本机安装'),installation],
        [localText('Connection check','连接检查'),probe.protocol==='available'?localText('Passed','已通过'):probe.protocol==='unavailable'?localText('Failed','未通过'):localText('Not checked','尚未检测')],
        [localText('Account status','账号状态'),account]
      ].map(([label,value])=><div key={label} className="flex justify-between gap-3 px-3 py-2"><dt className="shrink-0 text-muted-foreground">{label}</dt><dd className="m-0 break-words text-right font-medium">{value}</dd></div>)}
      {children}
    </dl>}
  </div>
}

function Authorization({children}:{children:React.ReactNode}){
  return <div className="space-y-3 border-t border-border pt-3">
    <h3 className="text-sm font-medium">{localText('Connection permissions','连接授权')}</h3>
    {children}
  </div>
}

function DiscoverProjects({tool,enabled,set,busy}:{tool:string;enabled:boolean;set:(value:boolean)=>void;busy:boolean}){
  return <label className="flex cursor-pointer items-start gap-2">
    <Checkbox className="mt-0.5" checked={enabled} disabled={busy} onCheckedChange={value=>set(value===true)}/>
    <span>{localText('Show recent '+tool+' projects and sessions on this computer','发现本机已有的 '+tool+' 项目和会话')}</span>
  </label>
}
type SetupProps={onRegistered?:()=>void;authorized?:boolean;checkingAccess?:boolean}
function ConnectionStatus({authorized,checking,tool}:{authorized:boolean;checking:boolean;tool:string}){
  if(checking)return <p role="status" className="text-muted-foreground">{localText('Checking saved access…','正在核对已保存的授权…')}</p>
  if(!authorized)return null
  return <div role="status" className="space-y-1">
    <div className="flex items-center gap-2 font-medium"><span className="size-2 rounded-full bg-emerald-500"/>{tool} · {localText('Authorized on this computer','本机已授权')}</div>
    <p className="text-muted-foreground">{localText('Uses your local CLI account in private chats. Manage folders shared across tools under Local execution environments.','私聊使用本机 CLI 账号。多个工具共用的目录由「本地执行环境」管理。')}</p>
  </div>
}
export function NativeRuntimeSetup({ onRegistered,authorized=false,checkingAccess=false }:SetupProps = {}) {
  const desktop = window.synbeatDesktop?.version === 1
  const [probe, setProbe] = useState<NativeRuntimeProbe | null>(null)
  const [action, setAction] = useState<NativeRuntimeSetupAction | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [checking,setChecking]=useState(false)
  const [connecting,setConnecting]=useState(false)
  const [discover,setDiscover]=useState(false)
  const saved=authorized||checkingAccess
  const [nativeConsent, setNativeConsent] = useState(false)
  const revision = useRef(0)
  useEffect(() => {
    if (!desktop) return
    const controller = new AbortController()
    const current = ++revision.current
    void api.nativeCodexSetup(controller.signal).then(async value=>{
      if(controller.signal.aborted||revision.current!==current)return
      setProbe(value.probe);setAction(value.action)
      if(authorized&&!value.probe&&value.action?.status!=='running'){
        setChecking(true)
        const result=await api.probeNativeCodex(controller.signal)
        if(revision.current===current)setProbe(result.probe)
      }
    }).catch(()=>{}).finally(()=>{if(revision.current===current)setChecking(false)})
    return () => { revision.current++; controller.abort() }
  }, [desktop,authorized])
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
            const checked = await api.probeNativeCodex(controller.signal)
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
    setNativeConsent(false);setChecking(true)
    const current = ++revision.current
    setBusy(true); setError('')
    try { const value = await api.probeNativeCodex(probeSignal()); if (revision.current === current) setProbe(value.probe) }
    catch { if (revision.current === current) setError(localText("Cannot detect local Codex. Update the desktop app and sign in again.", "无法检测本机 Codex，请确认桌面 App 已更新并重新登录。")) }
    finally { if (revision.current === current) {setBusy(false);setChecking(false)} }
  }
  const device=useConnectionWait()
  const probeSignal=useProbeSignal()
  const register = async () => {
    setConnecting(true)
    let stage='device'
    const current = ++revision.current
    setBusy(true); setError('');
    try {
      if(!await device.wait())return
      stage='register'
      const value = await api.registerNativeCodex()
      if(discover)await api.nativeProjectAccess(value.connection.id,'codex',true).catch(()=>setError(localText('Connected. Enable projects below to try again.','工具已连接，可在下方重新开启项目发现。')))
      if (revision.current === current) { setProbe(value.probe); setNativeConsent(false); onRegistered?.() }
    } catch { if (revision.current === current) setError(connectionError(stage)) }
    finally { if (revision.current === current) {setBusy(false);setConnecting(false)} }
  }
  const setup = async (kind: NativeRuntimeSetupAction['kind']) => {
    setNativeConsent(false)
    const current = ++revision.current
    setBusy(true); setError('');
    try {
      const value = await api.startNativeCodexSetup(kind)
      if (revision.current !== current) return
      setAction(value.action)
      if (value.action.status !== 'running') {
        const checked = await api.probeNativeCodex(probeSignal())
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
      const checked = await api.probeNativeCodex(probeSignal())
      if (revision.current === current) setProbe(checked.probe)
    } catch { if (revision.current === current) setError(localText("Sign-in status changed. Check again.", "登录状态已变化，请重新检测。")) }
    finally { if (revision.current === current) setBusy(false) }
  }
  const source = probe?.installationSource && ({
    desktop: localText("Codex app", "Codex 桌面应用"), cli: "CLI", npm: "npm", manual: localText("Custom", "手动指定"),
  })[probe.installationSource]
  const installation = !probe ? localText("Not checked", "尚未检测") : probe.installation === 'found' ? (currentLanguage() === 'en' ? `Detected${probe.version ? ` · ${probe.version}` : ''}` : `已发现${probe.version ? ` · ${probe.version}` : ''}`)
    : probe.installation === 'unverified' ? signatureLabel(probe)
    : probe.installation === 'configured_missing' ? localText("Selected executable unavailable", "指定的程序不可用")
    : probe.installation === 'launcher_only' ? localText("Launcher found but no usable executable", "发现启动脚本，未找到可用程序") : localText("No usable installation found", "未发现可用安装")
  const authentication = running && action?.kind === 'login' ? localText("Waiting for browser sign-in", "等待浏览器登录") : !probe || probe.authentication === 'unknown' ? localText("Unconfirmed", "尚未确认")
    : probe.authentication === 'required' ? localText("Sign in to Codex", "需要在 Codex 中登录")
      : probe.authentication === 'not_required' ? localText("This service does not require OpenAI sign-in", "当前服务无需 OpenAI 登录")
        : probe.accountType === 'chatgpt' ? localText("ChatGPT credentials saved", "已保存 ChatGPT 登录信息")
          : probe.accountType === 'apiKey' ? localText("Using an API key", "使用 API Key") : probe.accountType === 'amazonBedrock' ? localText("Using Amazon Bedrock", "使用 Amazon Bedrock") : localText("Signed in", "已登录")
  return <div className="space-y-3 p-4 text-xs leading-relaxed">
      {!saved&&<p className="m-0 leading-relaxed text-muted-foreground">{localText("Connect your installed Codex using its local account and model. Link it in the agent profile to send tasks in direct chats on this computer.", "连接你已安装的 Codex，使用本机原生账号与模型。在智能体资料页绑定后，可在这台电脑的私聊中发送任务。")}</p>}
      {desktop ? <>
        <ConnectionStatus tool="Codex" authorized={authorized} checking={checkingAccess}/>
        <ToolCheck tool="Codex" probe={probe} disabled={busy||running} checking={checking} onCheck={()=>void check()}
          installation={installation+(source?' · '+source:'')} account={authentication}>
          {probe?.windowsSandbox && <div className="flex justify-between gap-3 px-3 py-2"><dt className="text-muted-foreground">{localText("Windows sandbox", "Windows 沙箱")}</dt><dd className="m-0 text-right font-medium">{running && action?.kind === 'windows_sandbox' ? localText("Setting up", "正在设置") : windowsSandboxText[probe.windowsSandbox]}</dd></div>}
        </ToolCheck>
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
        {!running && probe?.protocol === 'available' && !probe.issue && probe.authentication === 'required' && <div className="space-y-2">
          <p className="m-0 text-muted-foreground">{localText("Sign in to local Codex with your ChatGPT account. Codex stores credentials on this computer.", "使用你自己的 ChatGPT 账号登录本机 Codex。登录信息由 Codex 保存在本机。")}</p>
          <Button type="button" size="sm" variant="secondary" disabled={busy || running} onClick={() => void setup('login')}>{localText("Sign in to Codex", "登录 Codex")}</Button>
        </div>}
        {!running && probe?.windowsSandbox && !['not_checked', 'ready'].includes(probe.windowsSandbox) && <div className="space-y-2">
          <p className="m-0 text-muted-foreground">{localText("Codex will request Windows administrator access to set up local isolation.", "Codex 将请求 Windows 管理员授权，配置本机隔离环境。")}<a className="text-primary underline" href="https://learn.chatgpt.com/docs/windows/windows-sandbox" target="_blank" rel="noreferrer">{localText("View setup instructions", "查看设置说明")}</a></p>
          {['not_configured', 'update_required'].includes(probe.windowsSandbox) && <Button type="button" size="sm" variant="secondary" disabled={busy || running} onClick={() => void setup('windows_sandbox')}>{localText("Set up Windows sandbox", "设置 Windows 沙箱")}</Button>}
        </div>}
        {probe?.installation === 'unverified' && probe.issue!=='timeout' && <p role="status" className="m-0 text-muted-foreground">{localText("Could not verify Codex. Update or reinstall from OpenAI and keep system security protections enabled.", "无法验证 Codex，请从 OpenAI 官方渠道更新或重装，保留系统安全保护。")}</p>}
        {probe && probe.installation !== 'found' && probe.issue!=='timeout' && <p className="m-0 text-muted-foreground">{localText("Open Help → Codex installation in the desktop app to select the CLI, then check again.", "可在桌面应用的帮助 → Codex 安装位置中选择 CLI，然后重新检测。")}</p>}
        {probe?.issue && <p role="status" className="m-0 text-muted-foreground">{issueText[probe.issue]}</p>}
        {probe?.authentication === 'present' && <p className="m-0 text-muted-foreground">{localText("Credentials found. Plan limits and task availability remain unverified.", "登录信息已存在，套餐额度和任务可用性尚未验证。")}</p>}
        {!running && !saved && probe?.protocol === 'available' && !probe.issue && ['present','not_required'].includes(probe.authentication) && <Authorization>
          <p className="m-0 leading-relaxed text-muted-foreground">{localText("Native Codex can read files accessible to your local account. Writes are limited to the authorized working folder. Tools use the Codex sandbox and the approvals you grant. The model service uses the network. Native plugins and MCP services may have separate permissions. Stopping a task requests cancellation and closes the execution process. You may need to stop background services launched by tools separately. These permissions differ from Team-managed folder isolation.", "原生 Codex 可以读取本机账号有权读取的文件，写入限于已授权工作目录；工具操作使用 Codex 的沙箱和本次审批。模型服务会联网，原生配置的插件及 MCP 也可能有独立权限。停止任务会请求 Codex 中止并关闭执行进程，工具自行启动的后台服务可能需要你另行停止。这与 Team 受管执行的目录隔离不同。")}</p>
          <label className="flex cursor-pointer items-start gap-2"><Checkbox className="mt-0.5" checked={nativeConsent} disabled={busy} onCheckedChange={checked => setNativeConsent(Boolean(checked))} /><span>{localText("I understand this scope and allow this local connection to run native tasks.", "我理解上述范围，允许此本机连接按原生模式执行任务。")}</span></label>
          <DiscoverProjects tool="Codex" enabled={discover} set={setDiscover} busy={busy}/>
          <Button type="button" size="sm" disabled={busy || running || !nativeConsent} onClick={() => void register()}>{connecting?localText('Connecting…','连接中…'):localText('Connect Codex','连接 Codex')}</Button>
        </Authorization>}
        {device.status}
        {error && <p role="alert" className="m-0 text-destructive">{error}</p>}

      </> : <p className="m-0 text-muted-foreground">{localText("Open SynBeat Desktop on the computer that will run tasks to detect Codex.", "请在执行任务的电脑上打开即应桌面版，检测该电脑上的 Codex。")}</p>}
  </div>
}

export function ClaudeSetup({onRegistered,authorized=false,checkingAccess=false}:SetupProps) {
  const desktop=window.synbeatDesktop?.version===1
  const [probe,setProbe]=useState<NativeRuntimeProbe|null>(null)
  const [phase,setPhase]=useState<'restore'|'check'|'connect'|'idle'>('restore')
  const [consent,setConsent]=useState(false)
  const [discover,setDiscover]=useState(false)
  const saved=authorized||checkingAccess
  const [error,setError]=useState('')
  const device=useConnectionWait()
  const probeSignal=useProbeSignal()
  const busy=phase!=='idle'
  useEffect(()=>{
    if(!desktop)return
    const controller=new AbortController()
    void api.nativeClaudeSetup(controller.signal).then(async value=>{
      if(controller.signal.aborted)return
      if(!value.probe&&authorized)setPhase('check')
      const result=value.probe||!authorized?value:await api.probeNativeClaude(controller.signal)
      if(!controller.signal.aborted)setProbe(result.probe)
    }).catch(()=>{}).finally(()=>{if(!controller.signal.aborted)setPhase('idle')})
    return ()=>controller.abort()
  },[desktop,authorized])
  async function check(){
    setPhase('check');setConsent(false);setError('');
    try{setProbe((await api.probeNativeClaude(probeSignal())).probe)}
    catch{setError(localText('Cannot check Claude Code. Check the CLI installation.','无法检测 Claude Code，请检查本机安装。'))}
    finally{setPhase('idle')}
  }
  async function connect(){
    if(!consent||probe?.authentication!=='present'||busy)return
    let stage='device'
    setPhase('connect');setError('')
    try{
      if(!await device.wait())return
      stage='register'
      const result=await api.registerNativeClaude()
      if(discover)await api.nativeProjectAccess(result.connection.id,'claude-code',true).catch(()=>setError(localText('Connected. Enable projects below to try again.','工具已连接，可在下方重新开启项目发现。')))
      setProbe(result.probe)
      setConsent(false);onRegistered?.()
    }catch{setError(connectionError(stage))}
    finally{setPhase('idle')}
  }
  const installation=probe?.installation==='found'?localText('Detected','已发现')+(probe.version?' · '+probe.version:'')
    :probe?.installation==='unverified'?signatureLabel(probe):localText('No compatible CLI detected','未发现可用安装')
  const account=probe?.authentication==='present'?localText('Signed in','已登录'):probe?.authentication==='required'?localText('Sign-in required','需要登录'):localText('Unconfirmed','尚未确认')
  return <div className="space-y-3 p-4 text-xs leading-relaxed">
    {!saved&&<p className="m-0 text-muted-foreground">{localText('Connect the official Claude Code CLI using the account signed in on this computer.','连接已安装的 Claude Code CLI，使用这台电脑上登录的账号。')}</p>}
    {desktop?<><ConnectionStatus tool="Claude Code" authorized={authorized} checking={checkingAccess}/><ToolCheck tool="Claude Code" probe={probe} disabled={busy} checking={phase==='check'||phase==='restore'} onCheck={()=>void check()} installation={installation} account={account}/>
      {probe?.issue==='timeout'&&<p role="status">{probe.installation==='unverified'?localText('The signature check took too long. Check your network and try again.','签名验证超时，请检查网络后重试。'):issueText.timeout}</p>}
      {probe?.installation==='unverified'&&probe.issue!=='timeout'&&<p role="status">{localText('Reinstall Claude Code from Anthropic.','请从 Anthropic 官方渠道重新安装 Claude Code。')}</p>}
      {probe?.protocol==='unavailable'&&probe.issue!=='timeout'&&<p role="status">{localText('Cannot confirm the CLI version or account. Check Claude Code in your terminal.','无法确认版本或账号，请在终端检查 Claude Code。')}</p>}
      {probe?.authentication==='required'&&<p role="status">{localText('Run claude auth login in a terminal, then check again.','请在终端运行 claude auth login 登录后重新检测。')}</p>}
      {!saved&&probe?.authentication==='present'&&probe.protocol==='available'&&!probe.issue&&<Authorization>
        <p className="m-0 text-muted-foreground">{localText('Claude Code stores chat history and approved tool results locally and uses your plan or billing account. Listing, searching, reading, writing and JavaScript syntax checks require individual approval. Shell commands are disabled.','Claude Code 在本机保留聊天记录和已批准的工具结果，使用你的套餐额度或按量计费。列目录、搜索、读写文件和 JavaScript 语法检查均需逐次审批，不执行终端命令。')}</p>
        <label className="flex cursor-pointer items-start gap-2"><Checkbox className="mt-0.5" checked={consent} disabled={busy} onCheckedChange={value=>setConsent(value===true)}/><span>{localText('Allow this connection to send tasks and approved file contents to Claude.','允许此连接将任务和批准的文件内容发送给 Claude。')}</span></label>
        <DiscoverProjects tool="Claude Code" enabled={discover} set={setDiscover} busy={busy}/>
        <Button type="button" size="sm" disabled={busy||!consent} onClick={()=>void connect()}>{phase==='connect'?localText('Connecting…','连接中…'):localText('Connect Claude Code','连接 Claude Code')}</Button>
      </Authorization>}
      {device.status}
      {error&&<p role="alert" className="m-0 text-destructive">{error}</p>}

    </>:<p>{localText('Open SynBeat Desktop to connect.','请在 SynBeat 桌面端连接。')}</p>}
  </div>
}
