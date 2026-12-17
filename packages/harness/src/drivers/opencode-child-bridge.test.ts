import { request } from 'node:http'
import { expect, it, vi } from 'vitest'
import { openOpenCodeChildBridge } from './opencode-child-bridge.js'
import type { AcpClient, AcpClientFactoryOptions } from './acp-client.js'

it('requires an active parent and never carries an approval into the next turn', async () => {
  let decide!: (value: Awaited<ReturnType<AcpClientFactoryOptions['onPermission']>>) => void
  const onPermission = vi.fn<AcpClientFactoryOptions['onPermission']>(() => new Promise<Awaited<ReturnType<AcpClientFactoryOptions['onPermission']>>>(resolve => { decide = resolve }))
  const bridge = await openOpenCodeChildBridge({ command: '', args: [], cwd: '/tmp', env: {}, onUpdate: vi.fn(), onPermission })
  let finish!: () => void
  const client = bridge.wrap({
    newSession: async () => ({sessionId:'parent'}), resumeSession: async () => ({}),
    setSessionConfigOption: async () => ({configOptions:[]}),
    prompt: async () => { await new Promise<void>(resolve=>{finish=resolve}); return {stopReason:'end_turn'} },
    cancel: async () => { finish() }, closeSession: async () => {}, dispose: async () => {},
  } satisfies AcpClient)
  const post = (parentID: string, token: string = bridge.env.SYNBEAT_OPENCODE_CHILD_TOKEN) => new Promise<{reply:string}>(resolve => {
    const req = request({socketPath:bridge.env.SYNBEAT_OPENCODE_CHILD_SOCKET,method:'POST',path:'/',headers:{authorization:token}},res=>{
      let raw='';res.on('data',chunk=>{raw+=chunk});res.on('end',()=>resolve(JSON.parse(raw)))
    })
    req.end(JSON.stringify({parentID,permission:{id:'permission',sessionID:'child',permission:'edit',metadata:{filepath:'result.txt'}}}))
  })
  try {
    expect(await post('parent')).toEqual({reply:'reject'})
    const first = client.prompt({sessionId:'parent',prompt:[]})
    expect(await post('foreign')).toEqual({reply:'reject'})
    expect(await post('parent','wrong-token')).toEqual({reply:'reject'})
    const pending = post('parent')
    await vi.waitFor(()=>expect(onPermission).toHaveBeenCalledOnce())
    expect(onPermission.mock.calls[0][0]).toMatchObject({sessionId:'parent',toolCall:{rawInput:{filepath:'result.txt',childSessionId:'child'}}})
    await client.cancel({sessionId:'parent'}); await first
    const second = client.prompt({sessionId:'parent',prompt:[]})
    decide({outcome:{outcome:'selected',optionId:'once'}})
    expect(await pending).toEqual({reply:'reject'})
    await client.cancel({sessionId:'parent'}); await second
  } finally { await client.dispose() }
})
