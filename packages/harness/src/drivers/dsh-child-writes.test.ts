import { expect, it } from 'vitest'
import { installDshChildWrites } from './dsh-child-writes.js'

it('shares native and remote child claims by parent and releases them at the turn boundary', () => {
  for (const remote of [true, false]) {
    let event!: (session: any, event: any) => void
    let check!: (execution: any) => string | undefined
    installDshChildWrites({on: (_, callback) => {event=callback},tools:{guard: callback => {check=callback}}}, remote)
    const attempt = (id: string, parent = 'root', tool = 'write') => check({name:tool,arguments:{path:'file.txt'},agent:{id,session:{id,header:{parentSession:parent,cwd:'/tmp'}}}})
    expect(attempt('A')).toBeUndefined()
    expect(attempt('B')).toContain('SUBAGENT_WRITE_CONFLICT')
    expect(attempt('B','other')).toBeUndefined()
    expect(attempt('A','root','bash')).toBeUndefined()
    expect(attempt('B','root','read')).toBeUndefined()
    event({id:'A',header:{parentSession:'root'}},{type:'turn/end'})
    expect(attempt('B')).toContain('SUBAGENT_WRITE_CONFLICT') // child's completion cannot release sibling claims
    event({id:'root',header:{}},{type:'turn/end'})
    expect(attempt('B')).toBeUndefined()
  }
})
