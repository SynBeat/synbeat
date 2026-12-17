import { describe, expect, it } from 'vitest'
import { desktopNodeCapabilities } from './executionNode.js'

describe('desktop platform capabilities', () => {
  it('preserves macOS engines and identifies the Windows Pi boundary', () => {
    expect(desktopNodeCapabilities(['pi','dsh'])).toMatchObject({platform:'darwin',sandbox:'macos-seatbelt',harnesses:['pi','dsh']})
    expect(desktopNodeCapabilities(['pi'],'win32')).toMatchObject({platform:'win32',sandbox:'none',execution:'windows-native',commandShell:'powershell',filesystemIsolation:false,localExecutionConsent:'required',harnesses:['pi'],hardResourceQuotas:false})
  })
  it('rejects unsupported Windows engines and unknown platform declarations', () => {
    expect(()=>desktopNodeCapabilities(['pi','dsh'],'win32')).toThrow()
    expect(()=>desktopNodeCapabilities(['pi'],'linux' as 'win32')).toThrow()
  })
})
