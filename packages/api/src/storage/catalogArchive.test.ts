import {describe,expect,it} from 'vitest'
import {Zip,ZipDeflate,zipSync} from 'fflate'
import {catalogArchivePath,catalogLimits,catalogSkillCard,packCatalogFolder,readCatalogArchive,readCatalogFolder} from './catalogArchive.js'

const skill=Buffer.from('---\nname: Research\ndescription: Research with sources\nid: research\nversion: 1.0.0\n---\nUse the approved sources.\n')
const zip=(entries:Record<string,Uint8Array>={'SKILL.md':skill})=>Buffer.from(zipSync(entries))
const central=(bytes:Buffer)=>bytes.readUInt32LE(bytes.length-6)

describe('bounded catalog skill archives',()=>{
  it('reads stored and deflated files, UTF-8 names and wrapper directories',async()=>{
    const data=Buffer.from(zipSync({'package/SKILL.md':skill,'package/资料/说明.txt':Buffer.from('工具说明'),'package/empty.txt':new Uint8Array()},{level:0}))
    const files=await readCatalogArchive(data)
    expect([...files.keys()]).toEqual(['SKILL.md','资料/说明.txt','empty.txt'])
    expect(files.get('资料/说明.txt')!.toString()).toBe('工具说明')
    expect(catalogSkillCard(await readCatalogArchive(zip()))).toMatchObject({id:'research',version:'1.0.0',name:'Research',description:'Research with sources'})
  })
  it('accepts streamed ZIP data descriptors and verifies their lengths',async()=>{
    const chunks:Uint8Array[]=[],stream=new Zip((error,data)=>{if(error)throw error;chunks.push(data)})
    const entry=new ZipDeflate('SKILL.md');stream.add(entry);entry.push(skill,true);stream.end()
    const bytes=Buffer.concat(chunks);expect((await readCatalogArchive(bytes)).get('SKILL.md')).toEqual(skill)
    const corrupt=Buffer.from(bytes),marker=corrupt.indexOf(Buffer.from([0x50,0x4b,0x07,0x08]));expect(marker).toBeGreaterThan(0)
    corrupt.writeUInt32LE(999,marker+8);await expect(readCatalogArchive(corrupt)).rejects.toMatchObject({statusCode:422})
  })
  it('rejects traversal, device names, streams, ambiguous separators and reserved runtime markers',()=>{
    for(const path of ['../x','/x','a/../b','a//b','C:evil','a\\b','x/CON.txt','x/nul','x/end.','x/end ','x/.synbeat-install.json','x\0.txt','e\u0301.txt'])expect(()=>catalogArchivePath(path)).toThrow()
    expect(catalogArchivePath('references/正常文件.md')).toBe('references/正常文件.md')
    expect(()=>catalogArchivePath('资料/'.repeat(1)+'长'.repeat(86)+'.md')).toThrow()
  })
  it('rejects case collisions and file/directory conflicts before extraction',async()=>{
    const cases:Record<string,Uint8Array>[]=[
      {'SKILL.md':skill,'skill.md':skill},
      {'SKILL.md':skill,'a':skill,'a/b':skill},
      {'SKILL.md':skill,'a/b':skill,'a':skill},
    ]
    for(const entries of cases)await expect(readCatalogArchive(zip(entries))).rejects.toMatchObject({statusCode:422})
  })
  it('rejects duplicates instead of accepting whichever central directory entry is last',async()=>{
    const bytes=zip({'SKILL.md':skill,'other.md':skill})
    for(let at=bytes.indexOf('other.md');at>=0;at=bytes.indexOf('other.md',at+8))bytes.write('SKILL.md',at)
    await expect(readCatalogArchive(bytes)).rejects.toMatchObject({statusCode:422})
  })
  it('caps inflation when both local and central headers lie about actual output',async()=>{
    const bytes=zip({'SKILL.md':Buffer.alloc(256*1024,65)}),directory=central(bytes)
    bytes.writeUInt32LE(1,22);bytes.writeUInt32LE(1,directory+24)
    await expect(readCatalogArchive(bytes)).rejects.toMatchObject({statusCode:422})
  })
  it('rejects oversized declared data and counts before allocating output',async()=>{
    const bytes=zip();bytes.writeUInt32LE(catalogLimits.file+1,central(bytes)+24)
    await expect(readCatalogArchive(bytes)).rejects.toMatchObject({statusCode:413})
    const count=zip();count.writeUInt16LE(501,count.length-12)
    await expect(readCatalogArchive(count)).rejects.toMatchObject({statusCode:413})
  })
  it('checks CRC even when the two headers agree with each other',async()=>{
    const bytes=zip();bytes.writeUInt32LE(0,14);bytes.writeUInt32LE(0,central(bytes)+16)
    await expect(readCatalogArchive(bytes)).rejects.toMatchObject({statusCode:422})
  })
  it('refuses symlinks, encryption, unsupported algorithms and mismatched local names',async()=>{
    for(const change of [
      (b:Buffer)=>b.writeUInt32LE((0xa1ff*65536)>>>0,central(b)+38),
      (b:Buffer)=>b.writeUInt16LE(1,central(b)+8),
      (b:Buffer)=>b.writeUInt16LE(99,central(b)+10),
      (b:Buffer)=>b.write('OTHER.md',30),
      (b:Buffer)=>b.writeUInt32LE(1,central(b)+42),
    ]){const bytes=zip();change(bytes);await expect(readCatalogArchive(bytes)).rejects.toMatchObject({statusCode:422})}
  })
  it('rejects corrupt/truncated archives and packages without a skill manifest',async()=>{
    for(const bytes of [Buffer.from('not zip'),zip().subarray(0,-1),zip({'README.md':skill})])await expect(readCatalogArchive(bytes)).rejects.toMatchObject({statusCode:422})
  })
  it('validates folder paths and emits a package that passes the same archive checks',async()=>{
    const files=[new File([skill],'SKILL.md'),new File(['tool'],'tool.txt')]
    const entries=await readCatalogFolder([{path:'folder/SKILL.md'},{path:'folder/tool.txt'}],files)
    expect(await readCatalogArchive(packCatalogFolder(entries))).toEqual(entries)
    await expect(readCatalogFolder([{path:'SKILL.md'},{path:'skill.md'}],files)).rejects.toMatchObject({statusCode:422})
    await expect(readCatalogFolder([{path:'SKILL.md'}],files)).rejects.toMatchObject({statusCode:422})
  })
  it('rejects missing, duplicate or oversized skill metadata and parses quoted CRLF text',()=>{
    for(const text of ['No metadata','---\nname: Test\n---\n','---\nname: Test\nname: Again\ndescription: Test\n---\n'])expect(()=>catalogSkillCard(new Map([['SKILL.md',Buffer.from(text)]]))).toThrow()
    expect(()=>catalogSkillCard(new Map([['SKILL.md',Buffer.alloc(catalogLimits.readme+1)]]))).toThrow()
    expect(catalogSkillCard(new Map([['SKILL.md',Buffer.from('---\r\nname: "Research"\r\ndescription: "Use sources"\r\n---\r\nBody')]]))).toMatchObject({name:'Research',description:'Use sources'})
  })
  it('supports multiline YAML and versioned dependency lists without expanding aliases',()=>{
    const card=catalogSkillCard(new Map([['SKILL.md',Buffer.from('---\nname: Research\ndescription: >\n  First line\n  second line\nversion: 2.0\ndependencies:\n  - id: base\n    version: 1.0\ncapabilities: [search, read]\n---\nInstructions')]]))
    expect(card).toMatchObject({description:'First line second line\n',version:'2.0',dependencies:[{id:'base',version:'1.0'}],capabilities:['search','read']})
    expect(()=>catalogSkillCard(new Map([['SKILL.md',Buffer.from('---\nname: &a Research\ndescription: *a\n---\n')]]))).toThrow()
  })
})
