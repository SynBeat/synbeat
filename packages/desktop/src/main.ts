import { localText } from './nativeLanguage.js'
import { windowsExecutionConsent } from './windowsExecutionConsent.js'
import { nativeEngines } from './nativeEngines.js'
import { app, dialog, ipcMain, shell } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { LocalDirectoryRuntime, WorkspaceDirectoryBridge, installDesktopWorkspaceHost, assertPrivateStorage } from '@synbeat/local-workspace'
import { DesktopGroupNode } from './groupNode.js'
import { DesktopPrivateData } from './privateData.js'
import { createNativeExecution } from './nativeExecution.js'
import { createNativeCodexHostFactory } from './nativeCodexFactory.js'
import { createRemoteToolSandbox } from './remoteToolSandbox.js'
import { LocalDataError } from './privateStore.js'
import { verifyRuntimeBundle, type RuntimeBundle } from './runtimeBundle.js'

import { TEAM_DOCUMENT } from './content.js'
import { startDesktop, type DeviceHost, type DeviceHostContext } from './desktopApp.js'
import { desktopNodeRequestHeaders, desktopNodeRequestUrl } from './nodeRequestHeaders.js'

async function createDeviceHost({window, hubRoot, origin, trustedHttpOrigins, diagnostics, network}: DeviceHostContext):Promise<DeviceHost> {
  // A packaged preview uses only its verified runtime. Development may explicitly test a bundle.
  let bundledRuntime:RuntimeBundle|undefined
  const bundleRoot = app.isPackaged ? join(process.resourcesPath, 'team-runtime') : process.env.SYNBEAT_DESKTOP_RUNTIME_DIR && resolve(process.env.SYNBEAT_DESKTOP_RUNTIME_DIR)
  const runtimeReady=(bundleRoot ? verifyRuntimeBundle(bundleRoot) : Promise.resolve(undefined))
    .then(runtime=>{bundledRuntime=runtime;return nativeEngines(runtime?join(runtime.root,'engines'):join(app.getAppPath(),'../../dist/native-harnesses'))})
  // Login and local files do not need an executor. Every executor launch remains
  // gated on this complete verification, independently of authentication.
  void runtimeReady.catch(()=>undefined)
  const profiles = join(hubRoot, 'profiles')
  await mkdir(profiles, { recursive: true, mode: 0o700 })
  const devicePath = join(hubRoot, 'device.json')
  let deviceId: string
  try {
    const stat = await lstat(devicePath)
    if (!stat.isFile()) throw new Error('Unsafe desktop identity store.')
    assertPrivateStorage(devicePath)
    deviceId = JSON.parse(await readFile(devicePath, 'utf8')).deviceId
    if (typeof deviceId !== 'string' || !/^desktop-[a-f0-9-]{36}$/.test(deviceId)) throw new Error('Invalid desktop identity.')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    deviceId = `desktop-${randomUUID()}`
    await writeFile(devicePath, JSON.stringify({ deviceId }), { flag: 'wx', mode: 0o600 })
  }
  let host: ReturnType<typeof installDesktopWorkspaceHost> | undefined
  let ending: (() => void) | undefined
  let privateData: DesktopPrivateData | undefined
  let groupNode: DesktopGroupNode | undefined
  const organizationNodes = new Map<string, DesktopGroupNode>()
  let organizationGroup: ((id:string) => Promise<DesktopGroupNode>) | undefined
  let executionConsent: Awaited<ReturnType<typeof windowsExecutionConsent>> | undefined
  return {
    ...(process.platform === 'win32' ? { executionPermission: async () => {
      if (!executionConsent) { await dialog.showMessageBox(window, { message: localText("Sign in before managing local execution permissions.", "请先登录，再管理本机执行权限。") }); return false }
      return executionConsent.change()
    } } : {}),
    busy: () => Boolean(privateData?.hasActiveWork || groupNode?.hasActiveWork || [...organizationNodes.values()].some(node => node.hasActiveWork)),
    runtime: () => bundledRuntime,
    async handle(request) {
      const url = new URL(request.url)
      const org = url.searchParams.get('organization_context')
      if (org && (url.pathname.startsWith('/api/desktop/group/') || /^\/api\/workspace\/workspaces\/local-group/i.test(url.pathname))) {
        if (!organizationGroup || !/^[a-zA-Z0-9_-]{1,120}$/.test(org)) return Response.json({detail:localText("Organization device disconnected.", "组织设备尚未连接。")},{status:503})
        try { return await (await organizationGroup(org)).handle(request) }
        catch (error) { return Response.json({detail:error instanceof Error ? error.message : localText("Organization device unavailable.", "组织设备不可用。")},{status:403}) }
      }
      return await groupNode?.handle(request) || privateData?.handle(request)
    },
    async closeSession() {
      organizationGroup = undefined
      await Promise.all([...organizationNodes.values()].map(node => node.close()))
      organizationNodes.clear()
      await groupNode?.close(); groupNode = undefined
      await privateData?.close(); privateData = undefined
      ending?.(); await host?.close(); host = undefined; executionConsent = undefined
    },
    async startSession(user, client, currentSession) {
      const currentToken = client.userToken()
      const key = createHash('sha256').update(`${user.personal_storage_origin || user.organization_id}:${user.user_id}`).digest('hex')
      const stateRoot = join(profiles, key)
      await mkdir(stateRoot, { recursive: true, mode: 0o700 })
      executionConsent = process.platform === 'win32' ? await windowsExecutionConsent(stateRoot, async enabled => {
        const answer = await dialog.showMessageBox(window, { type: 'question',
          message: enabled ? localText("Manage local execution on Windows", "管理 Windows 本机执行权限") : localText("Allow agents to run commands on this Windows computer?", "允许智能体在这台 Windows 电脑上执行命令？"),
          detail: localText("Commands run under your Windows account and can access files, programs, and networks available to that account. The working folder sets the task location and provides no system isolation. Existing folder permissions do not enable this access.\n\nChat approvals, read-only access, and task cancellation still apply. Mobile and cloud tasks also require existing device and chat permissions. Change this later under File → Local execution permissions. Changing it from the menu stops tasks and restarts the app.", "命令以你当前的 Windows 账号运行，可以访问该账号有权使用的其他文件、程序和网络。工作文件夹只指定任务位置，不是系统隔离边界。原有文件夹授权不会自动开启此权限。\n\n会话审批、只读文件访问和停止任务仍然有效；手机或云端任务还需现有的设备与会话授权。以后可从“文件 → 本机执行权限…”更改设置；通过菜单更改时会停止任务并重启 App。"),
          buttons: enabled ? [localText("Disable local execution", "关闭本机执行"), localText("Keep enabled", "保持开启")] : [localText("Allow local execution", "允许本机执行"), localText("Not now", "暂不开启")], defaultId: 1, cancelId: 1 })
        return enabled ? answer.response !== 0 : answer.response === 0
      }) : undefined
      const authorizeWindowsExecution = process.platform === 'win32' ? () => {
        currentSession.signal.throwIfAborted()
        if (!executionConsent) throw new Error(localText("Local execution permissions unavailable on Windows.", "Windows 本机执行授权不可用。"))
        executionConsent.assertEnabled()
      } : undefined
      if (currentSession.signal.aborted || window.isDestroyed() || client.userToken() !== currentToken || !client.currentIdentity) throw new Error('Desktop session changed.')
      // Trusted development launch configuration only; never supplied by renderer, Agent or Hub.
      const developmentExecutable = !app.isPackaged && process.env.SYNBEAT_DESKTOP_LOCAL_EXECUTION === '1' && process.env.SYNBEAT_DESKTOP_NODE_BINARY
        ? await realpath(process.env.SYNBEAT_DESKTOP_NODE_BINARY) : ''
      const executionEnabled = app.isPackaged || Boolean(process.env.SYNBEAT_DESKTOP_RUNTIME_DIR) || Boolean(developmentExecutable)
      const repoRoot = resolve(__dirname,'../../..')
      const devRuntimeRoots = [join(repoRoot, 'packages'), join(repoRoot, 'node_modules'), ...(developmentExecutable ? [resolve(developmentExecutable, '../..')] : [])]
      const toolchainRoots = process.env.SYNBEAT_DESKTOP_TOOLCHAIN_ROOT ? [resolve(process.env.SYNBEAT_DESKTOP_TOOLCHAIN_ROOT)] : []
      const runtimeState = join(stateRoot,'execution')
      await mkdir(runtimeState,{recursive:true,mode:0o700})
      privateData = new DesktopPrivateData({ deviceId, sharedConversations:user.hub_capabilities?.shared_private_conversations===true, privateExecutionControl:user.hub_capabilities?.private_execution_control===true,
        openNativeLogin: url => shell.openExternal(url),
        runtimeRoots: bundleRoot ? [bundleRoot] : executionEnabled ? [...devRuntimeRoots, ...toolchainRoots, ...(process.platform === 'win32' ? [] : [join(app.getAppPath(), '../../dist/native-harnesses')])] : [],
        protectedRoots: [profiles, hubRoot], pickDirectory: async () => { const selected = await dialog.showOpenDialog(window, { title: localText("Choose workspace", "选择工作空间"), properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'] }); return selected.canceled ? null : selected.filePaths[0] || null }, localGroups: () => groupNode?.rootEntries() || [], stateRoot, filesRoot: join(hubRoot, 'files', key), user,
        readHub: (path, signal) => client.proxy(new Request(`synbeat://team${path}`,{signal})),
        writeHub: (path, input) => client.proxy(new Request(`synbeat://team${path}`, { method: input.method, signal:input.signal, headers: { 'Content-Type': 'application/json' }, body: input.body===undefined?undefined:JSON.stringify(input.body) })) })
      const nativeData = privateData
      nativeData.enableNativeTasks(createNativeCodexHostFactory({ stateRoot: join(stateRoot, 'native-codex'), leaseRoot: runtimeState,
        context: (selection, registration, signal) => nativeData.nativeContext(selection, registration, signal) }))
      if (executionEnabled) void (async () => {
        const engines = await runtimeReady
        const executable = bundledRuntime?.executable || developmentExecutable
        if (!executable || currentSession.signal.aborted || client.userToken() !== currentToken || window.isDestroyed()) return
        await mkdir(join(stateRoot, 'group-execution'), { recursive: true, mode: 0o700 })
        if (currentSession.signal.aborted || client.userToken() !== currentToken) return
        const toolEntrypoint=bundledRuntime?bundledRuntime.toolEntrypoint:join(repoRoot,'packages/runtime-executor/dist/tool-worker.js')
        const toolData=privateData,toolReady=user.hub_capabilities?.remote_tool_execution&&toolEntrypoint&&await lstat(toolEntrypoint).then(s=>s.isFile(),()=>false)
        if (currentSession.signal.aborted || client.userToken() !== currentToken) return
        if(toolReady&&toolEntrypoint&&privateData===toolData)toolData?.enableCloudTools(createRemoteToolSandbox({authorizeWindowsExecution,executable,entrypoint:toolEntrypoint,runtimeRoots:bundledRuntime?.runtimeRoots||[...engines.roots, ...devRuntimeRoots],stateRoot:runtimeState,protectedRoots:[profiles]}))
        const createGroupNode = (org:string, nodeRoot:string, nodeKey:string, personal:boolean) => {
          return new DesktopGroupNode({ windowsNativeExecution: executionConsent?.enabled, stateRoot: join(nodeRoot, 'group-node'), filesRoot: join(hubRoot, 'group-files', nodeKey), deviceId, user:{...user,organization_id:org}, ...(personal ? { privateTasks:privateData?.privateTasks,remoteTools:privateData?.remoteTools,remoteFiles:privateData?.remoteFiles,nativeTasks:privateData?.nativeTasks } : {}),harnesses:bundledRuntime?.harnesses||engines.harnesses,
          request: (path, init = {}) => network.fetch(desktopNodeRequestUrl(origin, path, org, personal), { ...init, redirect: 'error', headers: desktopNodeRequestHeaders(path, init.headers, currentToken) }),
          factory: (registration, forward) => createNativeExecution({ authorizeWindowsExecution, executable,nativeEngines:engines.paths,harnesses:bundledRuntime?.harnesses||engines.harnesses,
            entrypoint: bundledRuntime?.entrypoint || join(repoRoot, 'packages/runtime-executor/dist/bin.js'),
            preload: bundledRuntime?.preload || join(repoRoot, 'packages/runtime-executor/dist/unixModelFetch.js'),
            runtimeRoots: bundledRuntime?.runtimeRoots || [...engines.roots, ...devRuntimeRoots, ...toolchainRoots],
            stateRoot: join(nodeRoot, 'group-execution'), protectedRoots: [profiles], runGrantPublicKey: registration.publicKey,
            forward: (_provider, family, bytes, signal, runId,modelHeaders) => forward(runId!, family, bytes, signal,modelHeaders),
          }),
        })
        }
        const starting = new Map<string, Promise<DesktopGroupNode>>()
        const orgRoot = join(stateRoot, 'organization-groups')
        organizationGroup = async org => {
          const check = new URL(origin + '/api/hub/organizations/current')
          check.searchParams.set('organization_context',org)
          const response = await network.fetch(check.toString(),{headers:{Authorization:'Bearer '+currentToken},signal:currentSession.signal,redirect:'error'})
          if (!response.ok || (await response.json() as {id:string}).id !== org) throw new Error(localText("This account cannot access the organization.", "当前账号不能使用此组织。"))
          const existing = organizationNodes.get(org)
          if (existing) return existing
          const pending = starting.get(org)
          if (pending) return pending
          const open = (async () => {
            const nodeRoot = join(orgRoot,org)
            await mkdir(join(nodeRoot,'group-execution'),{recursive:true,mode:0o700})
            const node = createGroupNode(org,nodeRoot,createHash('sha256').update(org+':'+user.user_id).digest('hex'),false)
            try { await node.start(); currentSession.signal.throwIfAborted(); organizationNodes.set(org,node); return node }
            catch (error) { await node.close(); throw error }
          })()
          starting.set(org,open)
          try { return await open } finally { starting.delete(org) }
        }
        for (const org of await readdir(orgRoot).catch(() => [] as string[])) {
          if (/^[a-zA-Z0-9_-]{1,120}$/.test(org)) void organizationGroup(org).catch(() => undefined)
        }
        const currentGroupNode = createGroupNode(user.organization_id,stateRoot,key,true)
        groupNode = currentGroupNode
        try { await currentGroupNode.start() } catch { diagnostics.push('node-start-failed'); await currentGroupNode.close(); if (groupNode === currentGroupNode) groupNode = undefined }
        if (currentSession.signal.aborted) { await currentGroupNode.close(); if (groupNode === currentGroupNode) groupNode = undefined }
      })().catch(() => { if (!currentSession.signal.aborted) diagnostics.push('node-start-failed') })
      const directories = new LocalDirectoryRuntime({ identity: { deviceId, organizationId: user.organization_id, userId: user.user_id },
        managedRoot: join(hubRoot, 'projects', key), stateRoot, protectedRoots: [profiles],
        pickDirectory: async () => {
          const result = await dialog.showOpenDialog(window, { title: localText("Select a working folder for the agent", "选择允许智能体使用的工作文件夹"), properties: ['openDirectory', 'dontAddToRecent'] })
          return result.canceled ? null : result.filePaths[0] ?? null
        } })
      const bridge = new WorkspaceDirectoryBridge({ hubUrl: origin, trustedHttpOrigins, identity: { deviceId, organizationId: user.organization_id, userId: user.user_id }, runtime: directories, userToken: client.userToken })
      host = installDesktopWorkspaceHost({ ipcMain, webContents: window.webContents, documentUrl: TEAM_DOCUMENT,
        bridge: { ...bridge.rendererApi(), heartbeat: () => bridge.heartbeat(), close: () => bridge.close() },
        onSessionEnd(listener) { ending = listener; return () => { ending = undefined } } })
    },
  }
}

void startDesktop(process.platform === 'linux' ? undefined : createDeviceHost).catch(() => {
  console.error('SynBeat desktop could not start. Check Hub configuration and desktop data permissions.')
  app.quit()
})
