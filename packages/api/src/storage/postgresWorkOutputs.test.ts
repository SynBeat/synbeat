import {createHash} from 'node:crypto'
import {linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {basename,dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {PostgresWorkspaceFiles} from './postgresWorkspaceFiles.js'
import {decodeWorkFiles} from './postgresWorkOutputs.js'

let root:string,files:PostgresWorkspaceFiles
const context={organizationId:'org',workspaceId:'space',systemSessionId:'room:r:a'},path='deliveries/attempt'
const encoded=(bytes=Buffer.from('report'))=>({path:'report.txt',size:bytes.length,data:bytes.toString('base64'),sha256:createHash('sha256').update(bytes).digest('hex')})
beforeEach(()=>{root=realpathSync(mkdtempSync(join(tmpdir(),'synbeat-pg-outputs-')));files=new PostgresWorkspaceFiles(root)})
afterEach(()=>{
  if(dirname(root)!==realpathSync(tmpdir())||!basename(root).startsWith('synbeat-pg-outputs-')||realpathSync(root)!==root)throw new Error('Unexpected test directory')
  rmSync(root,{recursive:true,force:true})
})
describe('bounded workflow output collection',()=>{
  it('collects explicit nested outputs and empty files without including old workspace files',()=>{
    const working=files.roomWorkingSource(context);writeFileSync(join(working,'private.txt'),'do not publish')
    files.prepareRoomDelivery(context,path);mkdirSync(join(working,path,'nested'))
    writeFileSync(join(working,path,'nested','report.txt'),'ready');writeFileSync(join(working,path,'empty'),'')
    expect(files.collectRoomDelivery(context,path).map(file=>[file.name,file.bytes.toString()]).sort()).toEqual([['empty',''],['nested/report.txt','ready']])
    expect(()=>files.prepareRoomDelivery(context,path)).toThrow()
    expect(()=>files.collectRoomDelivery(context,'../outside')).toThrow()
  })
  it('rejects hardlinks and files above the per-file bound',()=>{
    const working=files.roomWorkingSource(context);files.prepareRoomDelivery(context,path)
    writeFileSync(join(working,'source'),'private');linkSync(join(working,'source'),join(working,path,'linked'))
    expect(()=>files.collectRoomDelivery(context,path)).toThrow()
    rmSync(join(working,path,'linked'))
    writeFileSync(join(working,path,'large'),Buffer.alloc(20*1024*1024+1))
    expect(()=>files.collectRoomDelivery(context,path)).toThrow()
  })
  it('rejects excess file count instead of publishing a truncated success',()=>{
    const working=files.roomWorkingSource(context);files.prepareRoomDelivery(context,path)
    for(let i=0;i<101;i++)writeFileSync(join(working,path,String(i)),'')
    expect(()=>files.collectRoomDelivery(context,path)).toThrow()
  })
  it('accepts canonical bounded transport including binary and empty data',()=>{
    const binary=Buffer.from([0,255,1,255])
    expect(decodeWorkFiles([encoded(binary)])[0].bytes).toEqual(binary)
    expect(decodeWorkFiles([encoded(Buffer.alloc(0))])[0].bytes).toHaveLength(0)
  })
  it.each([
    {size:-1},{size:20*1024*1024+1},{size:1.5},{data:'!!!!'},{sha256:'0'.repeat(64)},
    {size:1,data:'YR==',sha256:createHash('sha256').update('a').digest('hex')},
  ])('rejects malformed transport %j',patch=>expect(()=>decodeWorkFiles([{...encoded(),...patch}])).toThrow())
  it('rejects an excess transport file count before decoding',()=>{
    expect(()=>decodeWorkFiles(Array.from({length:101},()=>encoded(Buffer.alloc(0))))).toThrow()
  })
})
