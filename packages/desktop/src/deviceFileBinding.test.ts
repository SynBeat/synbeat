import { LocalDataError } from './privateStore.js'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopPrivateData } from './privateData.js'

const roots: string[] = []
const services: DesktopPrivateData[] = []

afterEach(async () => {
  for (const service of services.splice(0)) await service.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('PostgreSQL Hub workspace_grant_id device file binding', () => {
  it('recognizes local grant ownership and serves local files when Hub consent_id is a plain UUID', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ax-pg-grant-')))
    roots.push(root)
    const folder = join(root, 'user-folder')
    mkdirSync(folder)
    writeFileSync(join(folder, 'notes.md'), 'hello pg hub')

    const grantId = '93386d37-0219-4ae0-8c53-a22f8ea3ebb3'
    const pgConsentId = 'b3dd4467-1111-4222-8333-444455556666'
    const nodeId = '2daf4901-ed21-4024-ba57-8051840def8e'
    const sessionId = '068c6bd6-3d73-47a0-8059-8b2a2ed941e2'
    let workspaceId = ''

    const readHub = vi.fn(async (path: string) => {
      if (path === '/api/agents/agent-1') return Response.json({ id: 'agent-1', name: 'hermes', harnessKind: 'hermes', createdBy: 'alice' })
      if (path === `/api/agents/agent-1/sessions/${sessionId}/execution`) {
        return Response.json({
          available: true,
          binding: {
            enabled: true,
            execution_target: 'device',
            execution_mode: 'cloud_loop',
            node_id: nodeId,
            device_name: 'MacBook',
            online: true,
            workspace_ref: workspaceId,
            workspace_name: 'user-folder',
            workspace_grant_id: grantId,
            consent_id: pgConsentId,
            read_only: false,
            project_memory: true,
          },
          task: null,
        })
      }
      return Response.json({ items: [] })
    })

    const service = new DesktopPrivateData({
      stateRoot: join(root, 'state'),
      filesRoot: join(root, 'files'),
      user: {
        user_id: 'alice',
        username: 'alice',
        organization_id: 'org-1',
        role: 'admin',
        membership_role: 'owner',
        email: '',
        hub_capabilities: { device_file_access: true, unsafe_bypass_allowed: false },
      },
      readHub,
      writeHub: vi.fn(async () => Response.json({ ok: true })),
      sharedConversations: true,
    })
    services.push(service)

    service.enableCloudTools(async () => { throw new Error('unused') })
    service.remoteTools!.connected(
      { version: 2, nodeId, epoch: 'epoch-1', token: 'tok', publicKey: '', leaseMs: 45000, control: { managedTasks: false, nativeTasks: false, sqlCloudTools: true, deviceFiles: true, workspaceConsentVersion: 2 } },
      async () => ({ ok: true }),
    )

    // Register local agent, session (with default workspace), and local external workspace grant.
    await service.handle(new Request('synbeat://team/api/desktop/private/agents/agent-1/workspaces'))
    service.store.markSharedAgent('agent-1')
    service.store.importHubConversation('agent-1', {
      id: sessionId,
      title: 'pg-session',
      created_at: new Date().toISOString(),
      workspace_id: 'cloud-ws-1',
      execution_kind: 'hub-loop',
    })
    const stat = lstatSync(folder)
    workspaceId = service.store.addWorkspace({ name: 'user-folder', path: folder, device: String(stat.dev), inode: String(stat.ino) })
    const identity = createHash('sha256').update(JSON.stringify([realpathSync(folder), stat.dev, stat.ino])).digest('hex')
    service.store.saveWorkspaceGrant('agent-1', grantId, nodeId, workspaceId, identity, false, true, true)

    const send=vi.fn(async (_url:string,_body:unknown)=>({restored:1}))
    const reg=service.remoteTools!.connection()!
    const reconnect=(epoch:string)=>service.remoteTools!.connected({...reg,epoch,control:{...reg.control!,workspaceResume:true}},send)
    service.folderResume.start({...reg,epoch:'earlier',control:{...reg.control!,workspaceResume:false}},send)
    expect(service.folderResume.issue).toBe('update_hub')
    expect(send).not.toHaveBeenCalled()
    service.folderResume.start({...reg,epoch:'epoch-2',control:{...reg.control!,workspaceResume:true}},send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(service.folderResume.issue).toBeUndefined()
    reconnect('epoch-2')
    await vi.waitFor(()=>expect(service.remoteTools!.restoringFolders).toBe(false))
    expect(send).toHaveBeenCalledWith('/restore-workspaces',{items:[{id:grantId,agent_id:'agent-1',workspace_ref:workspaceId,read_only:false,project_memory:true,file_access:true}]})
    service.store.replaceWorkspaceGrant('agent-1',grantId,nodeId,workspaceId,'different-directory',false,true,true)
    reconnect('epoch-3')
    await vi.waitFor(()=>expect(service.remoteTools!.restoringFolders).toBe(false))
    expect(send).toHaveBeenCalledTimes(1)
    service.store.replaceWorkspaceGrant('agent-1',grantId,nodeId,workspaceId,identity,false,true,true)

    const retry=vi.fn().mockRejectedValueOnce(new LocalDataError(409,'Retry later')).mockResolvedValueOnce({restored:1})
    service.remoteTools!.connected({...reg,epoch:'epoch-4',control:{...reg.control!,workspaceResume:true}},retry)
    await vi.waitFor(()=>expect(service.folderResume.issue).toBe('retry'))
    const response=await service.handle(new Request('synbeat://team/api/desktop/private/local-folders/restore',{method:'POST'}))
    expect(response?.status).toBe(200)
    await vi.waitFor(()=>expect(service.folderResume.pending).toBe(false))
    expect(service.folderResume.issue).toBeUndefined()
    expect(retry).toHaveBeenCalledTimes(2)
    // 1. tool-execution status lookup using plain PG Hub grant UUID must return workspace_grant_id.
    const statusRes = await service.handle(new Request(
      `synbeat://team/api/desktop/private/agents/agent-1/sessions/${sessionId}/tool-execution?grant_id=${grantId}`,
    ))
    expect(statusRes?.status).toBe(200)
    expect(await statusRes!.json()).toMatchObject({
      enabled: true,
      workspace_grant_id: grantId,
      read_only: false,
      project_memory: true,
      connected: true,
    })

    // 2. Also succeeds for a Hub-created session not yet cached in local SQLite.
    const remoteCreatedStatus = await service.handle(new Request(
      `synbeat://team/api/desktop/private/agents/agent-1/sessions/hub-only-session/tool-execution?grant_id=${grantId}`,
    ))
    expect(remoteCreatedStatus?.status).toBe(200)
    expect(await remoteCreatedStatus!.json()).toMatchObject({ enabled: true, workspace_grant_id: grantId })

    // 3. fileRequest with session_id must resolve binding.workspace_grant_id and return the directory tree (not 403).
    const treeRes = await service.handle(new Request(
      `synbeat://team/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/tree?session_id=${sessionId}`,
    ))
    expect(treeRes?.status).toBe(200)
    const tree = await treeRes!.json() as { files: Array<{ path: string }> }
    expect(tree.files.some(file => file.path === 'notes.md')).toBe(true)
  })
})
