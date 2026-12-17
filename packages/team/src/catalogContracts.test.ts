import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {api,publishSkillArchive,type ManagedCatalogItem,type CatalogVersion} from './api'

beforeEach(()=>{
  vi.stubGlobal('window',{location:{origin:'http://localhost'}})
  vi.stubGlobal('localStorage',{getItem:(key:string)=>key==='hub_access_token'?'account-a':null})
})
afterEach(()=>vi.unstubAllGlobals())
it('addresses later catalog pages and keeps public moderation separate from organization moderation',async()=>{
  const fetch=vi.fn().mockImplementation(()=>Promise.resolve(Response.json({items:[],next_offset:null})))
  vi.stubGlobal('fetch',fetch)
  await api.catalogSkills(50);await api.catalogMcps(100);await api.catalogAdminItems(50,true);await api.catalogAdminItems()
  const urls=fetch.mock.calls.map(call=>new URL(call[0]))
  expect(urls[0].searchParams.get('offset')).toBe('50');expect(urls[1].searchParams.get('offset')).toBe('100')
  expect(urls[2].pathname).toBe('/api/hub/catalog/admin/public-items');expect(urls[2].searchParams.get('offset')).toBe('50')
  expect(urls[3].pathname).toBe('/api/hub/catalog/admin/items')
})
it('preserves disabled workspace binding receipts and sends them on both rebind and unbind',async()=>{
  const row={id:'binding',organization_id:'org',workspace_id:'space',agent_id:'agent',item_id:'skill',enabled:false,usable:false,revision:8,grant_id:'grant',version:'1'}
  const fetch=vi.fn().mockResolvedValueOnce(Response.json({items:[row],next_offset:1}))
    .mockResolvedValueOnce(Response.json({items:[],next_offset:null})).mockResolvedValueOnce(Response.json(row)).mockResolvedValueOnce(Response.json(row))
  vi.stubGlobal('fetch',fetch)
  const binding=(await api.agentCatalogBindings('agent','space')).items[0]
  expect(binding).toMatchObject({workspaceId:'space',itemId:'skill',enabled:false,usable:false,revision:8,grant_id:'grant'})
  await api.bindAgentCatalog('agent',{workspace_id:'space',catalog_item_id:'skill'},binding)
  await api.unbindAgentCatalog('agent',binding.id,binding)
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({workspace_id:'space',catalog_item_id:'skill',expected:{revision:8,grant_id:'grant'}})
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({workspace_id:'space',expected:{revision:8,grant_id:'grant'}})
})
it('requests portable tombstones only for management and preserves their receipt when adding again',async()=>{
  const row={id:'binding',organization_id:'org',agent_id:'agent',item_id:'skill',version_id:'v1',enabled:false,usable:false,revision:4,grant_id:'grant'}
  const fetch=vi.fn().mockResolvedValueOnce(Response.json({items:[row],next_offset:null})).mockResolvedValueOnce(Response.json(row))
    .mockResolvedValueOnce(Response.json(row)).mockResolvedValueOnce(Response.json({items:[],next_offset:null}))
  vi.stubGlobal('fetch',fetch)
  const binding=(await api.agentPortableSkills('agent',true)).items[0]
  expect(new URL(fetch.mock.calls[0][0]).searchParams.get('include_disabled')).toBe('true')
  await api.attachAgentPortableSkill('agent','skill',binding,'v2')
  await api.detachAgentPortableSkill('agent',binding.id,binding)
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({catalog_item_id:'skill',version_id:'v2',expected:{revision:4,grant_id:'grant'}})
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({expected:{revision:4,grant_id:'grant'}})
  await api.agentPortableSkills('agent')
  expect(new URL(fetch.mock.calls[3][0]).searchParams.has('include_disabled')).toBe(false)
})
it('sends the displayed item and review revisions, and never retries a conflict with a newer revision',async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(Response.json({detail:'Changed'},{status:409})).mockResolvedValueOnce(Response.json({}))
  vi.stubGlobal('fetch',fetch)
  const item={id:'skill/a',revision:7} as ManagedCatalogItem,version={id:'v1',review_revision:3} as CatalogVersion
  await expect(api.catalogReviewVersion(item,version,'approved','checked')).rejects.toMatchObject({status:409})
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(new URL(fetch.mock.calls[0][0]).pathname).toBe('/api/hub/catalog/items/skill%2Fa/versions/v1/review')
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({status:'approved',reason:'checked',item_revision:7,review_revision:3})
  await api.catalogLifecycle(item,'suspended','withdraw',true)
  expect(fetch.mock.calls[1][1].method).toBe('PATCH')
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({lifecycle_status:'suspended',expected_revision:7,reason:'withdraw'})
})
it('loads SQL installation pages and retains the original grant for uninstall and reinstall',async()=>{
  const row={id:'i',organization_id:'org',workspace_id:'space',item_id:'skill',version:'1',enabled:false,usable:false,revision:4,grant_id:'grant'}
  const fetch=vi.fn().mockResolvedValueOnce(Response.json({items:[row],next_offset:1}))
    .mockResolvedValueOnce(Response.json({items:[],next_offset:null})).mockResolvedValueOnce(Response.json(row)).mockResolvedValueOnce(Response.json(row))
  vi.stubGlobal('fetch',fetch)
  const result=await api.catalogInstalls('space')
  expect(result.items[0]).toMatchObject({workspaceId:'space',itemId:'skill',enabled:false,revision:4,grant_id:'grant'})
  expect(new URL(fetch.mock.calls[1][0]).searchParams.get('offset')).toBe('1')
  await api.catalogUninstall('skill','space',result.items[0])
  await api.catalogInstall('skill','space',undefined,result.items[0],'version-2')
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({workspace_id:'space',expected:{revision:4,grant_id:'grant'}})
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({workspace_id:'space',version_id:'version-2',expected:{revision:4,grant_id:'grant'}})
})
it('uploads a strict folder manifest and displays the SQL publication receipt as a card',async()=>{
  const fetch=vi.fn().mockResolvedValue(Response.json({item:{id:'skill'},version:{id:'version',name:'Research',version:'2',review_status:'pending'}}))
  vi.stubGlobal('fetch',fetch)
  const card=await publishSkillArchive('folder',{files:[{path:'SKILL.md',file:new File(['instructions'],'SKILL.md')}],target:{id:'skill',scope:'organization',revision:6} as ManagedCatalogItem})
  const body=fetch.mock.calls[0][1].body as FormData
  expect(JSON.parse(String(body.get('manifest')))).toEqual({files:[{path:'SKILL.md'}]})
  expect(body.get('item_id')).toBe('skill');expect(body.get('expected_revision')).toBe('6')
  expect(card).toMatchObject({id:'skill',version_id:'version',name:'Research',version:'2',review_status:'pending'})
})
it('publishes MCP updates with the selected scope and revision and normalizes the immutable receipt',async()=>{
  const fetch=vi.fn().mockResolvedValue(Response.json({item:{id:'docs',revision:5},version:{id:'v2',name:'Docs',version:'2',review_status:'pending'}}))
  vi.stubGlobal('fetch',fetch)
  const card=await api.catalogPublishMcp({id:'docs',name:'Docs',version:'2',url:'https://example.com',transport:'sse'},
    {id:'docs',scope:'workspace',workspace_id:'space',revision:4,dependencies:[{id:'search',version:'1'}]} as ManagedCatalogItem)
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({item_id:'docs',scope:'workspace',workspace_id:'space',expected_revision:4,transport:'sse',dependencies:[{id:'search',version:'1'}]})
  expect(card).toMatchObject({id:'docs',version_id:'v2',version:'2',review_status:'pending'})
})
