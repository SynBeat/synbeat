import { localText, setNativeLanguage } from './nativeLanguage.js'
import { app, BrowserWindow, dialog, protocol, session, Menu, autoUpdater, shell } from 'electron'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, realpath, writeFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createDesktopNetwork, type DesktopNetwork } from './desktopNetwork.js'
import { connectHubEvents,connectDurableHubEvents } from './hubEvents.js'
import type { HubEventsRide } from './hubEventsRide.js'
import { ensurePrivateDirectory } from '@synbeat/local-workspace/privateStorage'
import { openDiagnosticLog, silentDiagnosticLog, type DiagnosticLog } from './diagnosticLog.js'
import { DesktopHubClient, type DesktopIdentity } from './hubClient.js'
import { loadHubConnection, loadTrustedHttpOrigins, connectionResponse, desktopSupportReport } from './support.js'
import { currentCodex, discoverCodex, setCodexSelection } from './codexDiscovery.js'
import { createReleaseMenu } from './releaseMenu.js'
import { installUpdateControl, isTrustedUpdateDistribution } from './updates.js'
import { teamContent, TEAM_DOCUMENT } from './content.js'

export interface DeviceHostContext {
  window: BrowserWindow
  hubRoot: string
  origin: string
  trustedHttpOrigins: string[]
  diagnostics: string[]
  network: DesktopNetwork
  /** Device-local record of what the app did. Harmless while off. */
  log: DiagnosticLog
}
export interface DeviceHost {
  /** Starts the session. What comes back can let the app's event feed ride on the session's node channel. */
  startSession(user: DesktopIdentity, client: DesktopHubClient, session: AbortController): Promise<{ hubEvents?: HubEventsRide } | void>
  closeSession(): Promise<void>
  handle(request: Request): Promise<Response | undefined>
  executionPermission?(): Promise<boolean>
  busy(): boolean
  runtime(): {nodeVersion: string; harnesses: string[]} | undefined
}

protocol.registerSchemesAsPrivileged([{ scheme: 'synbeat', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])
app.setName('SynBeat')
if (process.platform === 'win32') app.setAppUserModelId('app.synbeat.team')
if (process.platform === 'linux') app.setDesktopName('synbeat.desktop')

export async function startDesktop(createDeviceHost?: (context: DeviceHostContext) => Promise<DeviceHost>) {
  const launchDataDirectory=app.commandLine.getSwitchValue('user-data-dir')||(!app.isPackaged?process.env.SYNBEAT_DESKTOP_DATA_DIR:undefined)
  const directory = launchDataDirectory ? resolve(launchDataDirectory) : join(app.getPath('appData'), 'SynBeat')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  app.setPath('userData', directory)
  if (!app.requestSingleInstanceLock()) { app.quit(); return }
  await app.whenReady()
  const dataRoot = await realpath(directory)
  ensurePrivateDirectory(dataRoot)
  // A record of what the app did, so that a failure on a user's computer can be understood
  // afterwards without reproducing it. It holds categorical facts only and stays off
  // whenever its folder cannot be kept private to this account.
  const logDirectory = join(dataRoot, 'logs')
  let log: DiagnosticLog = silentDiagnosticLog
  try { mkdirSync(logDirectory, { recursive: true, mode: 0o700 }); ensurePrivateDirectory(logDirectory); log = openDiagnosticLog({ directory: logDirectory }) }
  catch { log = silentDiagnosticLog }
  log.write('app.start', { version: app.getVersion(), platform: process.platform, packaged: app.isPackaged })
  const selectionFile = join(dataRoot, 'codex-selection.txt')
  try { setCodexSelection(await readFile(selectionFile, 'utf8')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') setCodexSelection('') }
  const trustedHttpOrigins = await loadTrustedHttpOrigins(app.getAppPath())
  const connection = await loadHubConnection(dataRoot,process.env.SYNBEAT_DESKTOP_HUB_URL,trustedHttpOrigins)
  const origin = connection.origin
  const diagnostics:string[]=[]
  const network = await createDesktopNetwork()
  const hubRoot = join(dataRoot, createHash('sha256').update(origin).digest('hex').slice(0, 24))
  const isolated = session.fromPartition('synbeat-team-desktop')
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.on('will-download', event => event.preventDefault())
  setNativeLanguage(/^zh(?:-|$)/i.test(app.getLocale()) ? 'zh-CN' : 'en')
  const window = new BrowserWindow({ width: 1280, height: 850, minWidth: 900, minHeight: 600, title: localText("SynBeat", "即应 SynBeat"),
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 12 } } : {}),
    icon: join(__dirname, 'team', 'icons', 'synbeat-192.png'),
    webPreferences: { session: isolated, preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false } })
  if (process.platform === 'darwin') {
    window.on('enter-full-screen', () => { if (!window.isDestroyed()) window.webContents.send('synbeat:mac:fullscreen', true) })
    window.on('leave-full-screen', () => { if (!window.isDestroyed()) window.webContents.send('synbeat:mac:fullscreen', false) })
  }
  const device = await createDeviceHost?.({window, hubRoot, origin, trustedHttpOrigins, diagnostics, network, log})
  let stopEvents: (() => void) | undefined
  let sessionLifetime: AbortController | undefined
  const client = new DesktopHubClient(origin, {
    trustedHttpOrigins, cloudOnly: !device, fetch: network.fetch,
    localRequest: async request => device?.handle(request),
    async endSession() {
      log.write('session.end')
      sessionLifetime?.abort(); sessionLifetime = undefined
      stopEvents?.(); stopEvents = undefined
      await device?.closeSession()
    },
    async startSession(user) {
      log.write('session.start', { durableEvents: Boolean(user.hub_capabilities?.durable_events), remoteTools: Boolean(user.hub_capabilities?.remote_tool_execution), sharedChats: Boolean(user.hub_capabilities?.shared_private_conversations) })
      const currentSession = new AbortController(); sessionLifetime = currentSession
      const session = await device?.startSession(user, client, currentSession)
      if (currentSession.signal.aborted || window.isDestroyed()) return
      const token = client.userToken()
      if(user.hub_capabilities?.durable_events){
        stopEvents=connectDurableHubEvents({network,origin,token,signal:currentSession.signal,ride:session?.hubEvents,onMessage:text=>{
          if(!window.isDestroyed()&&token===client.userToken())window.webContents.send('synbeat:hub:event',text)
        }})
        return
      }
      const url = new URL('/api/hub/ws/global', origin); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; url.searchParams.set('token', token)
      stopEvents = connectHubEvents({ network, url, signal: currentSession.signal, onMessage: text => {
        if (!window.isDestroyed() && token === client.userToken()) window.webContents.send('synbeat:hub:event', text)
      } })
    },
  })
  isolated.protocol.handle('synbeat', request => {
    const url=new URL(request.url)
    if(url.protocol==='synbeat:'&&url.hostname==='team'&&!url.username&&!url.password&&!url.port&&url.pathname==='/api/desktop/connection')return connectionResponse(request,{root:dataRoot,connection,trustedHttpOrigins,fetch:network.fetch,signedIn:Boolean(client.currentIdentity),restart:()=>{setTimeout(()=>{void client.logout().finally(()=>{app.relaunch();app.quit()})},250)}})
    return url.pathname.startsWith('/api/') ? client.proxy(request) : teamContent(request, join(__dirname, 'team'))
  })
  let quitting = false
  const releaseItems = await createReleaseMenu(window, dataRoot, () => Boolean(device?.busy()), network.fetchUpdate)
  const updates=process.platform !== 'darwin' || !process.env.SYNBEAT_DESKTOP_UPDATE_FEED_URL ? undefined : installUpdateControl({updater:autoUpdater,feed:process.env.SYNBEAT_DESKTOP_UPDATE_FEED_URL,
    trustedDistribution:process.platform==='darwin'&&app.isPackaged&&Boolean(process.env.SYNBEAT_DESKTOP_UPDATE_FEED_URL)&&await isTrustedUpdateDistribution(resolve(process.resourcesPath,'../..')),
    busy:()=>Boolean(device?.busy()),
    prepareInstall:async()=>{await client.logout();quitting=true},
    notice:async message=>{await dialog.showMessageBox(window,{type:'info',message})},
    confirmInstall:async()=>(await dialog.showMessageBox(window,{type:'question',message:localText("Update ready. Restart and install?", "更新已准备好，是否重新启动并安装？"),buttons:[localText("Restart and install", "重启并安装"),localText("Later", "稍后")],defaultId:1,cancelId:1})).response===0,
  })
  async function chooseCodex() {
    const title = localText('Codex installation', 'Codex 安装位置')
    const override = process.env.SYNBEAT_CODEX_BINARY
    const current = await currentCodex()
    const { response } = await dialog.showMessageBox(window, {
      message: title,
      detail: [current.kind === 'found' ? current.executable : localText('No verified executable found.', '未找到通过验证的程序。'),
        override !== undefined ? localText('Managed by SYNBEAT_CODEX_BINARY.', '由 SYNBEAT_CODEX_BINARY 指定。')
          : localText('Select the native Codex CLI or restore automatic detection. Check again in SynBeat after changing it.', '选择本机 Codex CLI 或恢复自动检测。更改后请在连接页重新检测。')].join('\n'),
      buttons: override !== undefined ? [localText('Close', '关闭')] : [localText('Cancel', '取消'), localText('Choose…', '选择程序…'), localText('Use automatic detection', '恢复自动检测')],
      cancelId: 0, defaultId: 0,
    })
    if (!response || override !== undefined) return
    if (response === 2) {
      await unlink(selectionFile).catch(error => { if (error.code !== 'ENOENT') throw error })
      setCodexSelection()
      return
    }
    const selected = await dialog.showOpenDialog(window, { title, properties: ['openFile'] })
    if (selected.canceled || !selected.filePaths.length) return
    let executable = selected.filePaths[0]
    if (process.platform === 'darwin' && executable.endsWith('.app')) executable = join(executable, 'Contents/Resources/codex')
    const check = await discoverCodex({ executable })
    if (check.kind !== 'found' || !/[\\/]codex(?:\.exe)?$/i.test(executable)) {
      await dialog.showMessageBox(window, { type: 'warning', message: check.kind==='unverified'&&check.issue==='timeout'?localText('Signature check timed out. Try again.','签名验证超时，请重试。'):localText('Select a verified codex executable from OpenAI.', '请选择通过安全验证的 OpenAI Codex 程序。') })
      return
    }
    await writeFile(selectionFile, executable, { mode: 0o600 })
    setCodexSelection(executable)
  }
  const refreshMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform==='darwin'?[{role:'appMenu' as const}]:[{label:localText("File", "文件"),submenu:[...(device?.executionPermission?[{label:localText("Local execution permissions…", "本机执行权限…"),click:async()=>{if(await device.executionPermission?.()){await client.logout();app.relaunch();app.quit()}}}]:[]),{role:'quit' as const}]}]), {role:'editMenu'}, {role:'windowMenu'},
    {label:localText("Help", "帮助"),submenu:[{
      label: localText('Codex installation…', 'Codex 安装位置…'),
      click: () => { void chooseCodex().catch(() => dialog.showMessageBox(window, { type: 'error', message: localText('Could not change the Codex installation.', '无法更改 Codex 安装位置。') })) },
    },{id:'export-diagnostics',label:localText("Export diagnostics…", "导出诊断信息…"),click:async()=>{
      const selected=await dialog.showSaveDialog(window,{title:localText("Export diagnostics", "导出诊断信息"),defaultPath:`SynBeat-diagnostics-${new Date().toISOString().slice(0,10)}.json`,filters:[{name:localText("Diagnostics", "诊断信息"),extensions:['json']}]})
      if(selected.canceled||!selected.filePath)return
      const report=desktopSupportReport({appVersion:app.getVersion(),electronVersion:process.versions.electron,nodeVersion:device?.runtime()?.nodeVersion,harnesses:device?.runtime()?.harnesses||[],packaged:app.isPackaged,origin,signedIn:Boolean(client.currentIdentity),diagnostics})
      try{await writeFile(selected.filePath,JSON.stringify(report,null,2),{mode:0o600})}catch{await dialog.showMessageBox(window,{type:'error',message:localText("Could not export diagnostics. Choose another location.", "无法导出诊断信息，请选择其他保存位置。")})}
    }},{id:'diagnostics-log',label:localText('Diagnostics log folder…','诊断日志文件夹…'),enabled:log!==silentDiagnosticLog,click:()=>{void shell.openPath(logDirectory).catch(()=>undefined)}},...releaseItems(),...(updates ? [{id:'check-updates',label:localText("Check for signed native updates…", "检查原生签名更新…"),click:()=>{void updates.check()}}] : [])]},
  ]))
  refreshMenu()
  window.webContents.on('ipc-message', (event, channel, language) => {
    if (channel !== 'synbeat:language' || event.senderFrame !== window.webContents.mainFrame) return
    if (setNativeLanguage(language)) refreshMenu()
  })
  isolated.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('synbeat://team/') && !details.url.startsWith('devtools://') }))
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (['https://learn.chatgpt.com/docs/cli', 'https://learn.chatgpt.com/docs/windows/windows-sandbox'].includes(url)) void shell.openExternal(url).catch(() => undefined)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', event => { if (event.url.split('#')[0] !== TEAM_DOCUMENT) event.preventDefault() })
  window.webContents.on('will-attach-webview', event => event.preventDefault())
  window.webContents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument && client.currentIdentity) void client.logout() })
  window.on('closed', () => { void client.logout() })
  app.on('second-instance', () => { if (!window.isDestroyed()) { window.restore(); window.focus() } })
  app.on('before-quit', event => { if (!quitting) { event.preventDefault(); quitting = true; void client.logout().finally(() => log.flush().then(() => network.dispose()).finally(() => app.quit())) } })
  app.on('window-all-closed', () => app.quit())
  await window.loadURL(TEAM_DOCUMENT)
}
