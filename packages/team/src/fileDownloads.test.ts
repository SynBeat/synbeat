import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api,clearSession, downloadArtifactFile, downloadWorkspaceFile,downloadChangeSetFile,submitTaskDelivery } from './api'
import {rememberOrganization} from './organizationContext'

let token = 'account-a'
beforeEach(() => {
  token = 'account-a'
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } })
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'hub_access_token' ? token : null, removeItem: () => {} })
})
afterEach(async () => { await clearSession(); vi.useRealTimers(); vi.unstubAllGlobals() })
it('retains the direct upload retry identity in multipart requests',async()=>{
  const fetch=vi.fn(async(_url:unknown,_init?:RequestInit)=>Response.json({id:'message'}));vi.stubGlobal('fetch',fetch)
  await api.postDirectMessage('bob','',[new File(['bytes'],'note.txt')],'attachment-request-1')
  const body=fetch.mock.calls[0][1]!.body as FormData
  expect(body.get('request_id')).toBe('attachment-request-1');expect(body.getAll('files')).toHaveLength(1)
})
const file = (text = 'file bytes', etag = '"v1"') => new Response(text, { headers: { ETag: etag, 'Content-Length': String(text.length) } })

it('keeps a change set in its source organization through list, collect, review, rollback and snapshot download',async()=>{
  rememberOrganization('source-work','org-two')
  const item={id:'change-one',version:2,files:[]},fetch=vi.fn()
    .mockResolvedValueOnce(Response.json({items:[item],can_review:true,next_before:null}))
    .mockResolvedValueOnce(Response.json(item)).mockResolvedValueOnce(Response.json(item)).mockResolvedValueOnce(Response.json(item)).mockResolvedValueOnce(file('original'))
  vi.stubGlobal('fetch',fetch)
  await api.workChangeSets('source-work')
  await api.collectWorkChangeSet('source-work',{request_id:'stable-request-id',summary:'Report',files:[{delivery_file_id:'delivery',target_path:'report.txt'}]})
  await api.reviewWorkChangeSet(item.id,2,'approve','Checked');await api.rollbackWorkChangeSet(item.id,4,'Restore')
  expect(await(await downloadChangeSetFile(item.id,'file-one','base')).text()).toBe('original')
  for(const [url,init] of fetch.mock.calls){expect(String(url)).toContain('organization_context=org-two');expect(init.headers.Authorization).toBe('Bearer account-a')}
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({request_id:'stable-request-id',files:[{delivery_file_id:'delivery',target_path:'report.txt'}]})
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({version:2,decision:'approve',reason:'Checked'})
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({version:4,reason:'Restore'})
  expect(String(fetch.mock.calls[4][0])).toContain('variant=base')
})

it('sends the captured SQL activation version, form and selected paths with folder uploads at both human entry points',async()=>{
  const fetch=vi.fn(async(_url:unknown,_init:RequestInit)=>Response.json({id:'task',status:'acknowledged'}));vi.stubGlobal('fetch',fetch)
  const attachment=new File(['Evidence'],'report.txt');Object.defineProperty(attachment,'webkitRelativePath',{value:'reports/report.txt'})
  await submitTaskDelivery('task',{version:7,message:'',form_data:{score:'42'},file_paths:['group.txt'],files:[attachment]})
  await api.completeWorkflowNode('room','run','task',{version:7,action:'complete',message:'',form_data:{score:'42'},file_paths:['group.txt']},[attachment])
  for(const [,init] of fetch.mock.calls){
    expect(init.headers).toMatchObject({Authorization:'Bearer account-a'});expect(init.headers).not.toHaveProperty('Content-Type')
    const body=init.body as FormData
    expect(JSON.parse(String(body.get('payload')))).toMatchObject({version:7,message:'',form_data:{score:'42'},file_paths:['group.txt'],upload_names:['reports/report.txt']})
    expect(body.getAll('files')).toHaveLength(1)
  }
})

it('preserves JSON-only SQL submission and the legacy multipart contract',async()=>{
  const fetch=vi.fn(async(_url:unknown,_init:RequestInit)=>Response.json({id:'task',status:'submitted'}));vi.stubGlobal('fetch',fetch)
  await submitTaskDelivery('sql',{version:2,message:'Report',form_data:{score:'1'}})
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toMatchObject({version:2,message:'Report',form_data:{score:'1'}})
  await submitTaskDelivery('local',{message:'Legacy',files:[new File(['bytes'],'report.txt')],delegationId:'local-delegation'})
  const legacy=fetch.mock.calls[1][1].body as FormData
  expect(legacy.get('message')).toBe('Legacy');expect(legacy.get('delegation_id')).toBe('local-delegation')
  expect(legacy.get('paths')).toBe('["report.txt"]');expect(legacy.has('payload')).toBe(false)
})

it('preserves assistant delivery file payloads and reports a rejected submission',async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(Response.json({id:'assistant'})).mockResolvedValueOnce(Response.json({detail:'Task changed'},{status:409}));vi.stubGlobal('fetch',fetch)
  await api.deliverWorkAssistant('work','assistant',{message:'Result',form_data:{},file_paths:[]},[new File(['result'],'report.txt')])
  expect(JSON.parse(String((fetch.mock.calls[0][1].body as FormData).get('payload')))).toEqual({message:'Result',form_data:{},file_paths:[],upload_names:['report.txt']})
  await expect(submitTaskDelivery('task',{version:1,message:'Retry'})).rejects.toMatchObject({status:409,detail:'Task changed'})
})

it('sends review versions for SQL while preserving the legacy review contract',async()=>{
  const fetch=vi.fn(async(_url:unknown,_init:RequestInit)=>Response.json({id:'review'}));vi.stubGlobal('fetch',fetch)
  await api.acknowledgeTask('review',3);await api.rejectTask('review','Revise',3);await api.acknowledgeTask('legacy');await api.rejectTask('legacy','Revise')
  expect(fetch.mock.calls.map(([,init])=>JSON.parse(init.body as string))).toEqual([{version:3},{message:'Revise',version:3},{},{message:'Revise'}])
})

it('revalidates cached bytes on every open and discards them when access is revoked', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(file()).mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ detail: 'denied' }, { status: 403 })).mockResolvedValueOnce(file('new bytes', '"v2"'))
  vi.stubGlobal('fetch', fetch)
  expect(await (await downloadWorkspaceFile('ws', 'note.txt')).text()).toBe('file bytes')
  expect(await (await downloadWorkspaceFile('ws', 'note.txt')).text()).toBe('file bytes')
  expect(fetch.mock.calls[1][1]).toMatchObject({ cache: 'no-store', headers: { 'If-None-Match': '"v1"', Authorization: 'Bearer account-a' } })
  await expect(downloadWorkspaceFile('ws', 'note.txt')).rejects.toMatchObject({ status: 403 })
  expect(await (await downloadWorkspaceFile('ws', 'note.txt')).text()).toBe('new bytes')
  expect(fetch.mock.calls[3][1].headers['If-None-Match']).toBeUndefined()
})

it('isolates account and session caches and cannot restore old bytes after logout', async () => {
  const fetch = vi.fn(async () => file())
  vi.stubGlobal('fetch', fetch)
  await downloadWorkspaceFile('ws', 'note.txt', 'session-a')
  await downloadWorkspaceFile('ws', 'note.txt', 'session-b')
  expect(fetch.mock.calls[1]).toBeDefined()
  token = 'account-b'
  await downloadWorkspaceFile('ws', 'note.txt', 'session-a')
  expect((fetch.mock.calls as unknown as Array<[string, RequestInit]>).slice(1).every(([, init]) => !(init.headers as Record<string, string>)['If-None-Match'])).toBe(true)
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve })))
  const pending = downloadArtifactFile('report')
  await clearSession(); finish(file()); await pending
  const next = vi.fn(async () => file()); vi.stubGlobal('fetch', next)
  await downloadArtifactFile('report')
  expect((next.mock.calls as unknown as Array<[string, RequestInit]>)[0][1].headers).not.toHaveProperty('If-None-Match')
})

it('reports transfer progress and rejects oversized previews before consuming the body', async () => {
  const cancel = vi.fn(), progress = vi.fn()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(file('hello')).mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: { 'Content-Length': '3000000' } })))
  await downloadArtifactFile('small', { onProgress: progress })
  expect(progress).toHaveBeenLastCalledWith(5, 5)
  await expect(downloadArtifactFile('large', { maxBytes: 2 * 1024 * 1024 })).rejects.toMatchObject({ status: 413 })
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('cancels body reads and applies the deadline through completion of the download', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => new Response(new ReadableStream({
    start(controller) { init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true }) },
  }))))
  const controller = new AbortController()
  const cancelled = downloadArtifactFile('cancel', { signal: controller.signal })
  const cancelResult = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  controller.abort(); await cancelResult
  const timedOut = downloadArtifactFile('stalled')
  const result = expect(timedOut).rejects.toMatchObject({ status: 408 })
  await vi.advanceTimersByTimeAsync(120_000); await result
  expect(vi.getTimerCount()).toBe(0)
})
