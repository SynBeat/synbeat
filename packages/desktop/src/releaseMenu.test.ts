import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { setNativeLanguage } from './nativeLanguage.js'
import { createReleaseMenu } from './releaseMenu.js'

const mocks = vi.hoisted(() => ({ dialog: vi.fn(), appPath: vi.fn() }))
vi.mock('./releaseSignature.js', () => ({ verifyEnvelope: (value: unknown) => value }))
vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '0.1.0', getAppPath: mocks.appPath },
  dialog: { showMessageBox: mocks.dialog }, shell: {},
}))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it('checks on focus, respects busy tasks, persists deferral and permits manual retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synbeat-menu-'))
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => true, setProgressBar: vi.fn() })
  try {
    mocks.appPath.mockReturnValue(root)
    await writeFile(join(root, 'package.json'), '{}')
    const assets = Object.fromEntries(['win32-x64','darwin-arm64','linux-x64','linux-arm64'].map((target, i) =>
      [target, {name:['SynBeat-0.2.0-win-x64.zip','SynBeat-0.2.0-mac-arm64.zip','synbeat_0.2.0_amd64.deb','synbeat_0.2.0_arm64.deb'][i], size:3, sha256:'a'.repeat(64)}]))
    const request = vi.fn(async () => Response.json({schemaVersion:1,channel:'preview',version:'0.2.0',notes:'Test',assets}))
    vi.stubGlobal('fetch', request)
    mocks.dialog.mockResolvedValue({response:1})
    const busy = vi.fn(() => true)
    const build = await createReleaseMenu(window as unknown as BrowserWindow, root, busy)
    expect(build()[0].label).toBe('Check for updates…')
    expect(setNativeLanguage('unknown')).toBe(false)
    expect(setNativeLanguage('zh-CN')).toBe(true)
    const items = build()
    expect(items[0].label).toBe('检查更新…')
    expect(window.listenerCount('focus')).toBe(1)
    window.emit('focus')
    expect(request).not.toHaveBeenCalled()
    busy.mockReturnValue(false)
    window.emit('focus')
    const state = async () => JSON.parse(await readFile(join(root,'desktop-updates.json'),'utf8'))
    await vi.waitFor(async () => expect((await state()).later).toBe('0.2.0'))
    window.emit('focus')
    expect(request).toHaveBeenCalledOnce()
    request.mockRejectedValueOnce(new Error('offline'))
    items[0].click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent)
    await vi.waitFor(() => expect(mocks.dialog).toHaveBeenCalledWith(window, expect.objectContaining({message:expect.stringContaining('无法检查更新')})))
  } finally {
    setNativeLanguage('en')
    window.emit('closed')
    await rm(root,{recursive:true,force:true})
  }
})
