import { generateKeyPairSync, sign } from 'node:crypto'
import { verifyEnvelope } from './releaseSignature.js'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { download, due, interval, newer, preferences, readFeed, selectUpdate, source } from './releaseFeed.js'

const base = 'https://github.com/example/repo/releases/download/'
const asset = { name: 'SynBeat-0.10.0-win-x64.zip', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
const feed = { schemaVersion: 1, version: '0.10.0', notes: '说明', channel: 'preview', assets: { 'win32-x64': asset } }
const select = (data: unknown) => selectUpdate(data, base, 'preview', '0.9.9', 'win32-x64')
afterEach(() => { vi.unstubAllGlobals() })

it('compares numeric versions and refuses malformed versions', () => {
  expect(newer('0.10.0', '0.9.9')).toBe(true)
  expect(newer('0.10.0', '0.10.0')).toBe(false)
  expect(newer('0.9.9', '1.0.0')).toBe(false)
  expect(() => newer('0.9.9-beta', '0.9.9')).toThrow()
})
it('honors persisted opt-out, interval and clock changes', () => {
  expect(due(preferences({automatic:false}), 5)).toBe(false)
  const p = preferences({last: 10})
  expect(due(p, 9)).toBe(true)
  expect(due(p, 10 + interval - 1)).toBe(false)
  expect(due(p, 10 + interval)).toBe(true)
})
it('pins channel, platform and download path', () => {
  expect(source(base, 'preview')).toBe(base + 'desktop-preview/desktop-preview.json')
  expect(select(feed)?.url).toBe(base + 'desktop-v0.10.0-preview/' + asset.name)
  expect(() => select({...feed, channel:'stable'})).toThrow()
  expect(() => selectUpdate(feed, base, 'preview', '0.1.0', 'linux-x64')).toThrow()
  for (const change of [{name:'../x'}, {size:-1}, {sha256:'wrong'}]) {
    expect(() => select({...feed, assets:{'win32-x64':{...asset,...change}}})).toThrow()
  }
})
it('blocks downgrade redirects and oversized feeds', async () => {
  const mock = vi.fn().mockResolvedValueOnce(Response.redirect('http://example.org/'))
    .mockResolvedValueOnce(new Response('x'.repeat(131073)))
  vi.stubGlobal('fetch', mock)
  await expect(readFeed(base)).rejects.toThrow('Invalid update URL')
  await expect(readFeed(base)).rejects.toThrow('Oversized')
  expect(mock).toHaveBeenCalledTimes(2)
})
it('exposes only complete verified files and removes invalid downloads', async () => {
  const root = await mkdtemp(join(tmpdir(),'synbeat-feed-'))
  try {
    const mock = vi.fn()
    vi.stubGlobal('fetch', mock)
    for (const value of ['ab', 'abcd', 'xxx']) {
      mock.mockResolvedValueOnce(new Response(value))
      await expect(download(select(feed)!, root, new AbortController().signal, vi.fn())).rejects.toThrow()
      expect(await readdir(root)).toEqual([])
    }
    mock.mockResolvedValueOnce(new Response('abc'))
    const file = await download(select(feed)!, root, new AbortController().signal, vi.fn())
    expect(await readFile(file, 'utf8')).toBe('abc')
  } finally { await rm(root, {recursive:true,force:true}) }
})

it('re-resolves redirects and resumes an interrupted stream at the verified byte offset', async () => {
  const root=await mkdtemp(join(tmpdir(),'synbeat-range-'))
  try{
    const request=vi.fn().mockResolvedValueOnce(Response.redirect('https://cdn.example.test/old'))
      .mockResolvedValueOnce(new Response('ab'))
      .mockResolvedValueOnce(Response.redirect('https://cdn.example.test/fresh'))
      .mockResolvedValueOnce(new Response('c',{status:206,headers:{'content-range':'bytes 2-2/3'}}))
    const result=await download(select(feed)!,root,new AbortController().signal,vi.fn(),request)
    expect(await readFile(result,'utf8')).toBe('abc')
    expect(String(request.mock.calls[2][0])).toBe(select(feed)!.url)
    for(const [,init] of request.mock.calls.slice(2))expect(init).toMatchObject({headers:{Range:'bytes=2-'},credentials:'omit',redirect:'manual'})
  }finally{await rm(root,{recursive:true,force:true})}
})
it.each(['restart','resume','wrong offset'])('handles a cached partial download safely on %s', async mode=>{
  const root=await mkdtemp(join(tmpdir(),'synbeat-cache-')), cache=join(root,'cache')
  try{
    const stop=new AbortController(), update=select(feed)!
    await expect(download(update,root,stop.signal,()=>stop.abort(),vi.fn().mockResolvedValue(new Response('ab')),cache)).rejects.toThrow()
    expect(await readdir(cache)).toEqual([update.sha256+'.part'])
    const request=vi.fn().mockResolvedValue(new Response(mode==='restart'?'abc':'c',{status:mode==='restart'?200:206,
      headers:{'content-range':mode==='wrong offset'?'bytes 1-2/3':'bytes 2-2/3'}}))
    const pending=download(update,root,new AbortController().signal,vi.fn(),request,cache)
    if(mode==='wrong offset')await expect(pending).rejects.toThrow('Invalid update range')
    else expect(await readFile(await pending,'utf8')).toBe('abc')
    expect(request.mock.calls[0][1].headers).toEqual({Range:'bytes=2-'})
    expect(await readdir(cache)).toEqual([])
  }finally{await rm(root,{recursive:true,force:true})}
})
it('requires the pinned signer and authenticates every byte', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const payload = JSON.stringify(feed)
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64')
  expect(verifyEnvelope({payload, signature}, publicKey)).toEqual(feed)
  expect(() => verifyEnvelope({payload, signature})).toThrow()
  expect(() => verifyEnvelope({payload:payload + ' ', signature}, publicKey)).toThrow()
  expect(() => verifyEnvelope(feed, publicKey)).toThrow()
})
it('separates Windows installers from portable archives', () => {
  const setup = { ...asset, name:'SynBeat-0.10.0-win-x64-setup.exe' }
  const data = { ...feed, assets:{ ...feed.assets, 'win32-x64-setup':setup } }
  expect(selectUpdate(data, base, 'preview', '0.1.0', 'win32-x64-setup')?.name).toBe(setup.name)
  expect(select(data)?.name).toBe(asset.name)
})
