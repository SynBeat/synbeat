import {afterEach, expect, it, vi} from 'vitest'
import {join} from 'node:path'
import {mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync, linkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {claudeHistory,claudeProjects,codexProject,codexSnapshot,NativeHistoryReader,codexWriterBusy} from './nativeHistory.js'
import {ClaudeInstallation} from './claudeNative.js'
import {NativeTaskReceipts} from './nativeTaskReceipts.js'

const id='12034256-0000-4000-8000-000000000000'
const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{force:true,recursive:true})})

it('lists only Claude transcripts that actually belong to the approved directory and excludes tools and internal content',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'history-test-')));roots.push(root)
  const cwd=join(root,'my.project')
  const dir=join(root,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'))
  mkdirSync(dir,{recursive:true})
  const record=(path:string,sid:string)=>JSON.stringify({type:'user',cwd:path,sessionId:sid,message:{content:'hello'}})
  const other=id.replace(/^1/,'2')
  writeFileSync(join(dir,other+'.jsonl'),record(join(root,'my-project'),other))
  writeFileSync(join(dir,id+'.jsonl'),[
    record(cwd,id),JSON.stringify({type:'assistant',cwd,sessionId:id,message:{content:[
      {type:'thinking',text:'hidden'},{type:'tool_use',text:'input'},{type:'text',text:'answer'}]}}),
    JSON.stringify({type:'user',cwd,sessionId:id,message:{content:[{type:'tool_result',content:'private'}]}}),
    '{"partial":'
  ].join('\n'))
  const signal=new AbortController().signal
  expect(await claudeProjects(signal,root)).toHaveLength(2)
  expect((await claudeProjects(signal,root)).map(item=>item.folder).sort()).toEqual([cwd,join(root,'my-project')].sort())
  writeFileSync(join(root,'history.jsonl'),JSON.stringify({project:cwd,sessionId:id,timestamp:20}))
  expect((await claudeProjects(signal,root)).map(item=>item.folder).sort()).toEqual([cwd,join(root,'my-project')].sort())
  expect((await claudeHistory(cwd,signal,undefined,root)).items).toMatchObject([{id,title:'hello'}])
  expect((await claudeHistory(cwd,signal,id,root)).messages).toEqual([{role:'user',text:'hello'},{role:'assistant',text:'answer'}])
  await expect(claudeHistory(cwd,signal,'../other',root)).rejects.toThrow()
  linkSync(join(dir,id+'.jsonl'),join(root,'linked'))
  expect((await claudeHistory(cwd,signal,id,root)).items).toEqual([])
})

it('uses Claude titles in lists and selected chats, preferring explicit names to generated ones',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'history-test-')));roots.push(root)
  const cwd=join(root,'Example'),signal=new AbortController().signal
  const dir=join(root,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'))
  mkdirSync(dir,{recursive:true})
  const rows=[
    {type:'user',cwd,sessionId:id,message:{content:'initial question'}},
    {type:'assistant',cwd,sessionId:id,message:{content:'x'.repeat(120000)}},
    {type:'ai-title',sessionId:id,aiTitle:'Generated title'},
  ]
  const check=async(label:string,extra:object[])=>{
    writeFileSync(join(dir,id+'.jsonl'),[...rows,...extra].map(row=>JSON.stringify(row)).join('\n'))
    for(const selected of [undefined,id])expect((await claudeHistory(cwd,signal,selected,root)).items[0].title).toBe(label)
  }
  await check('Generated title',[])
  await check('Manual title',[{type:'custom-title',sessionId:id,customTitle:'Manual title'},
    {type:'ai-title',aiTitle:'Auto title'},{type:'custom-title',sessionId:'different',customTitle:'Wrong chat'}])
})
it('recovers Claude chats behind a long first record and validates the directory identity',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'history-test-')));roots.push(root)
  const cwd=join(root,'TestProject'),signal=new AbortController().signal
  const dir=join(root,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'))
  mkdirSync(cwd);mkdirSync(dir,{recursive:true})
  const original=process.platform==='win32'?cwd.toLowerCase():cwd
  for(const prefix of [true,false]){
    const header=prefix?JSON.stringify({type:'file-history-snapshot',data:'x'.repeat(120000)})+'\n':''
    writeFileSync(join(dir,id+'.jsonl'),header+JSON.stringify({type:'user',cwd:original,sessionId:id,message:{content:'z'.repeat(prefix?20:120000)}}))
    expect((await claudeHistory(cwd,signal,undefined,root)).items[0].id).toBe(id)
    expect((await claudeHistory(cwd,signal,id,root)).messages?.[0].text).toMatch(/^z/)
    expect((await claudeProjects(signal,root)).map(row=>row.folder)).toEqual([original])
  }
})

it('does not confuse an unloaded thread or leftover lock file with a live writer',async()=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'history-test-')));roots.push(home)
  const signal=new AbortController().signal
  expect(codexSnapshot({id,cwd:home,status:{type:'notLoaded'}},home)?.entry.busy).toBeNull()
  expect(await codexWriterBusy(home,id,signal)).toBe(false)
  expect(await codexWriterBusy(home,'../x',signal)).toBeNull()
  if(process.platform==='win32'){
    mkdirSync(join(home,'thread-writer-locks'))
    writeFileSync(join(home,'thread-writer-locks',id+'.lock'),'')
    expect(await codexWriterBusy(home,id,signal)).toBe(false)
  }
})

it('defers Claude activity until preview and selection and skips it on transcript restore',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'history-live-')));roots.push(root)
  const cwd=join(root,'studio')
  const dir=join(root,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'))
  mkdirSync(dir,{recursive:true})
  const other=id.replace(/^1/,'2')
  for(const sessionId of [id,other])writeFileSync(join(dir,sessionId+'.jsonl'),JSON.stringify({type:'user',cwd,sessionId,message:{content:'sample'}}))
  const reader=new NativeHistoryReader(),signal=new AbortController().signal
  vi.stubEnv('CLAUDE_CONFIG_DIR',root)
  try{
    vi.spyOn(reader,'inspect').mockResolvedValue({executable:'verified',credentialGeneration:7} as Awaited<ReturnType<typeof reader.inspect>>)
    const activity=vi.spyOn(ClaudeInstallation.prototype,'activity').mockResolvedValueOnce(()=>null).mockResolvedValueOnce(()=>false)
    const list=await reader.read('claude-code',cwd,signal)
    expect(activity).not.toHaveBeenCalled()
    expect(list.snapshot.items).toHaveLength(2)
    expect(list.snapshot.items.every(item=>item.busy===null)).toBe(true)
    const preview=await reader.read('claude-code',cwd,signal,id)
    expect(activity).toHaveBeenCalledWith('verified',cwd,signal)
    expect(preview.snapshot).toMatchObject({items:[{id,busy:null}],messages:[{text:'sample'}]})
    const selection=await reader.read('claude-code',cwd,signal,id,{preview:false})
    expect(selection.snapshot.items[0].busy).toBe(false)
    await reader.read('claude-code',cwd,signal,id,{checkActivity:false})
    expect(activity).toHaveBeenCalledTimes(2)
  }finally{vi.unstubAllEnvs();vi.restoreAllMocks()}
})

it('discovers an indexed Claude project without inventing resumable history or sending titles',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'history-index-')));roots.push(root)
  const project=join(root,'prior work')
  mkdirSync(project)
  const index=join(root,'history.jsonl')
  const row={project,sessionId:id,timestamp:15,display:'not a chat title'}
  writeFileSync(index,[JSON.stringify({...row,timestamp:10}),JSON.stringify(row),
    JSON.stringify({...row,project:'../escape'}),JSON.stringify({...row,project:root,sessionId:'invalid'}),'{"partial"'].join('\n'))
  const signal=new AbortController().signal
  expect(await claudeProjects(signal,root)).toEqual([{folder:project,updatedAt:15,directoryOnly:true}])
  expect((await claudeHistory(project,signal,undefined,root)).items).toEqual([])
  linkSync(index,join(root,'duplicate'))
  expect(await claudeProjects(signal,root)).toEqual([])
})

it('prioritizes projects with transcripts over more recent input-only folders and keeps the latter selectable',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'history-catalog-')));roots.push(root)
  const project=join(root,'work'),empty=join(root,'empty'),memoryOnly=join(root,'past')
  for(const folder of [project,empty,memoryOnly])mkdirSync(folder)
  const bucket=(dir:string)=>join(root,'projects',dir.replace(/[^a-zA-Z0-9]/g,'-'))
  mkdirSync(join(bucket(memoryOnly),'memory'),{recursive:true})
  mkdirSync(bucket(project),{recursive:true})
  writeFileSync(join(bucket(project),id+'.jsonl'),JSON.stringify({sessionId:id,cwd:project,type:'user',message:{content:'only after selection'}}))
  writeFileSync(join(root,'history.jsonl'),[project,empty,memoryOnly].map((folder,i)=>
    JSON.stringify({project:folder,sessionId:id,timestamp:10+i})).join('\n'))
  const signal=new AbortController().signal
  expect(await claudeProjects(signal,root)).toEqual([{folder:project,updatedAt:10},
    {folder:memoryOnly,updatedAt:12,directoryOnly:true},{folder:empty,updatedAt:11,directoryOnly:true}])
  expect((await claudeHistory(project,signal,undefined,root)).items).toMatchObject([{title:'only after selection'}])
  expect(await claudeHistory(memoryOnly,signal,undefined,root)).toEqual({items:[],emptyReason:'no-transcripts'})
  expect(await claudeHistory(empty,signal,undefined,root)).toEqual({items:[],emptyReason:'no-transcripts'})
})

it('reads Codex metadata before turns, reuses the same verified transport, and expires it on identity change or idle',async()=>{
  vi.useFakeTimers()
  const cwd=tmpdir(),signal=new AbortController().signal,thread={id,cwd,preview:'hello'}
  const request=vi.fn(async(method:string)=>{
    if(method==='thread/list')return {data:[thread]}
    if(method==='thread/read')return {thread}
    if(method==='thread/turns/list')return {data:[]}
    return {}
  })
  const close=vi.fn(async()=>{}),connect=vi.fn(()=>({request,initialized:vi.fn(),close,reusable:true}))
  const reader=new NativeHistoryReader(connect)
  const installation={executable:'fixture',credentialGeneration:1} as Awaited<ReturnType<typeof reader.inspect>>
  const inspect=vi.spyOn(reader,'inspect').mockResolvedValue(installation)
  try{
    expect((await reader.discover('codex',signal)).rows).toEqual([{folder:cwd,updatedAt:0}])
    const list=await reader.read('codex',cwd,signal)
    expect(list.snapshot).toMatchObject({items:[{id,title:'hello'}]})
    expect(request.mock.calls.map(([method])=>method)).toEqual(['initialize','thread/list','thread/list'])
    expect(request).toHaveBeenLastCalledWith('thread/list',expect.objectContaining({cwd,useStateDbOnly:true}))
    await reader.read('codex',cwd,signal,id)
    await reader.read('codex',cwd,signal,id,{preview:false})
    expect(connect).toHaveBeenCalledTimes(1)
    expect(request.mock.calls.filter(([m])=>m==='thread/turns/list')).toHaveLength(1)
    expect(request.mock.calls.filter(([m])=>m==='thread/read')).toHaveLength(2)
    inspect.mockResolvedValue({...installation,credentialGeneration:2})
    await reader.read('codex',cwd,signal)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(20_001)
    expect(close).toHaveBeenCalledTimes(2)
    await reader.read('codex',cwd,signal)
    expect(connect).toHaveBeenCalledTimes(3)
    reader.close()
    expect(close).toHaveBeenCalledTimes(3)
  }finally{reader.close();vi.useRealTimers()}
})

it('retries a disconnected idle Codex reader once without starting or resuming any thread',async()=>{
  const cwd=tmpdir(),signal=new AbortController().signal,thread={id,cwd,preview:'hello'}
  const methods:string[]=[]
  let die=false
  const connect=vi.fn(()=>{
    const client={initialized:vi.fn(),reusable:true,close:vi.fn(async()=>{}),request:async(method:string)=>{
      methods.push(method)
      if(method==='initialize')return {}
      if(die){client.reusable=false;throw Error('reader exited')}
      return {thread}
    }}
    return client
  })
  const reader=new NativeHistoryReader(connect)
  vi.spyOn(reader,'inspect').mockResolvedValue({executable:'verified',credentialGeneration:7} as Awaited<ReturnType<typeof reader.inspect>>)
  try{
    const read=()=>reader.read('codex',cwd,signal,id,{preview:false})
    await read()
    die=true
    await expect(read()).rejects.toThrow('reader exited')
    expect(connect).toHaveBeenCalledTimes(2)
    expect(methods).toEqual(['initialize','thread/read','thread/read','initialize','thread/read'])
    expect(connect.mock.results[0].value.close).toHaveBeenCalledTimes(1)
  }finally{reader.close()}
})

it('falls back to a scoped Codex query for an empty index without accepting other folders',async()=>{
  const cwd=tmpdir()
  const request=vi.fn(async(method:string,params:unknown)=>{
    if(method==='thread/list'&&!(params as {useStateDbOnly?:boolean}).useStateDbOnly)
      return {data:[{id,cwd},{id:id.replace(/^1/,'2'),cwd:join(cwd,'other')}]}
    return {data:[]}
  })
  const reader=new NativeHistoryReader(()=>({request,initialized:vi.fn(),close:async()=>{},reusable:true}))
  vi.spyOn(reader,'inspect').mockResolvedValue({executable:'verified',credentialGeneration:7} as Awaited<ReturnType<typeof reader.inspect>>)
  try{
    expect((await reader.read('codex',cwd,new AbortController().signal)).snapshot.items).toMatchObject([{id}])
    expect(request).toHaveBeenLastCalledWith('thread/list',expect.objectContaining({cwd}))
    expect(request.mock.calls.at(-1)?.[1]).not.toHaveProperty('useStateDbOnly')
  }finally{reader.close()}
})

it.runIf(process.platform==='win32')('recognizes extended local drive paths from Codex without enabling network shares or devices',()=>{
  const cwd='D:\\Projects\\SynBeat'
  expect(codexProject({id,cwd:'\\\\?\\'+cwd})).toMatchObject({folder:cwd,updatedAt:0})
  expect(codexProject({id,cwd:'\\\\?\\UNC\\server\\share'})).toBeUndefined()
  expect(codexProject({id,cwd:'\\\\server\\share'})).toBeUndefined()
  expect(codexProject({id,cwd:'\\\\.\\PhysicalDrive0'})).toBeUndefined()
})

it('limits Codex previews to human and assistant text and keeps active conversations read-only',()=>{
  const cwd=tmpdir(),thread={id,cwd,updatedAt:1700000000,status:{type:'active'},turns:[{items:[
    {type:'userMessage',content:[{type:'text',text:'original'}]},
    {type:'reasoning',text:'internal'},{type:'commandExecution',aggregatedOutput:'secret'},
    {type:'agentMessage',text:'done'}]}]}
  expect(codexSnapshot({...thread,name:'Existing Codex chat',preview:'first prompt'},cwd)?.entry.title).toBe('Existing Codex chat')
  expect(codexSnapshot(thread,cwd)).toMatchObject({entry:{busy:true},messages:[{role:'user',text:'original'},{role:'assistant',text:'done'}]})
  expect(codexSnapshot(thread,join(cwd,'other'))).toBeUndefined()
  expect(codexSnapshot({...thread,ephemeral:true},cwd)).toBeUndefined()
  expect(codexSnapshot({...thread,id:'../x'},cwd)).toBeUndefined()
})

it('fills in a legacy resumed title only for the matching source and keeps it out of runtime identity',()=>{
  const db=new DatabaseSync(':memory:')
  try{
    const selection={agentId:'a',sessionId:'s',workspaceGrantId:'g',connectionId:'c',bindingRevision:1}
    const store=new NativeTaskReceipts(db),link={id,mode:'resume' as const,credentialGeneration:2}
    store.linkHistory(selection,'node','project','codex',link)
    store.refreshHistoryTitle('a','s','wrong-id','Unrelated chat')
    expect(store.titledFolderHistory('a')[0]).not.toHaveProperty('sourceTitle')
    store.refreshHistoryTitle('a','s',id,'Original title')
    store.historyStarted('a','s',id)
    const reopened=new NativeTaskReceipts(db)
    expect(reopened.titledFolderHistory('a')[0]).toMatchObject({sourceTitle:'Original title'})
    expect(reopened.historyLink(selection,'node','project','codex')).toEqual({...link,activeId:id})
    expect(reopened.folderHistory('a')[0]).not.toHaveProperty('sourceTitle')
  }finally{db.close()}
})
it('persists the selected source, refuses rebinding and keeps the fork ID distinct from the original',()=>{
  const db=new DatabaseSync(':memory:')
  try{
    const selection={agentId:'a',sessionId:'s',workspaceGrantId:'g',connectionId:'c',bindingRevision:1}
    const store=new NativeTaskReceipts(db)
    const link={id,mode:'fork' as const,credentialGeneration:2}
    store.linkHistory(selection,'node','project','codex',link,'Original name')
    expect(store.titledFolderHistory('a')[0]).not.toHaveProperty('sourceTitle')
    expect(()=>store.linkHistory(selection,'node','project','codex',link)).toThrow()
    expect(()=>store.historyLink(selection,'node','other','codex')).toThrow()
    expect(()=>store.historyLink({...selection,bindingRevision:2},'node','project','codex')).toThrow()
    expect(()=>store.historyLink(selection,'node','project','claude-code')).toThrow()
    expect(store.historyLink({...selection,agentId:'other'},'node','project','codex')).toBeUndefined()
    store.historyStarted('a','s','new-id')
    expect(()=>store.historyStarted('a','s','unrelated')).toThrow()
    expect(new NativeTaskReceipts(db).historyLink(selection,'node','project','codex')).toEqual({...link,activeId:'new-id'})
    expect(store.folderHistory('a')).toMatchObject([{workspaceRef:'project',historyMode:'fork'}])
  }finally{db.close()}
})
