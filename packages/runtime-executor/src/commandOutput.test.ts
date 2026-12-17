import {expect,it} from 'vitest'
import {CommandOutput} from './commandOutput.js'

it('bounds noisy UTF-8 streams and preserves the beginning, tail and status',()=>{
  const log=new CommandOutput()
  log.append(Buffer.from('start'))
  const chunk=Buffer.from('中文'.repeat(2048))
  for(let i=0;i<1000;i++) log.append(chunk)
  log.append(Buffer.from('end'))
  const result=log.render('[exit code 7]')
  expect(result.startsWith('start中文')).toBe(true)
  expect(result.endsWith('中文end[exit code 7]')).toBe(true)
  expect(result).toContain('omitted')
  expect(result).not.toContain('�')
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(32768)
})
it('handles arbitrary binary bytes without breaking the wire format',()=>{
  const log=new CommandOutput()
  log.append(Buffer.alloc(2000000,255))
  log.append(Buffer.from([0]))
  const result=log.render()
  expect(result).not.toContain('\0')
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(32768)
})
