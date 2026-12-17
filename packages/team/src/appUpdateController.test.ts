import { setLanguage } from './language'
import { beforeAll, afterAll, beforeEach, expect, it, vi } from 'vitest'
import { AppUpdateController, type NativeUpdateState } from './appUpdateController'

const release = { schemaVersion: 1 as const, platform: 'android' as const, appId: 'app.synbeat.team.preview', channel: 'preview', version: '0.1.7', versionCode: 8, minSdk: 24, url: 'https://example.com/app.apk', size: 4096, sha256: 'a'.repeat(64), releaseNotes: '修复和改进' }
let info: NativeUpdateState, clock: number, saved: Record<string, string>
let bridge: ReturnType<typeof makeBridge>, controller: AppUpdateController
const makeBridge = () => ({
  getState: vi.fn(async () => ({ ...info })),
  check: vi.fn(async () => { info = { ...info, available: release, lastChecked: clock }; return { ...info } }),
  configure: vi.fn(async ({ feedUrl }: { feedUrl: string }) => { info = { ...info, feedUrl, available: null, ready: false, lastChecked: 0 }; return { ...info } }),
  download: vi.fn(async () => { info = { ...info, ready: true }; return { ...info } }),
  cancelDownload: vi.fn(async () => {}), install: vi.fn(async () => {}), openInstallSettings: vi.fn(async () => {}),
})
beforeEach(() => {
  clock = 10 * 60 * 60 * 1000; saved = {}
  info = { version: '0.1.6', versionCode: 7, channel: 'preview', feedUrl: 'https://example.com/latest.json', available: null, ready: false, downloading: false, received: 0, lastChecked: 0, canInstall: false }
  bridge = makeBridge()
  controller = new AppUpdateController(bridge, { getItem: key => saved[key] || null, setItem: (key, value) => { saved[key] = value } }, () => clock)
})
it('deduplicates automatic checks, throttles resumes, and never downloads without a user action', async () => {
  await Promise.all([controller.check(), controller.check(), controller.check()])
  expect(bridge.check).toHaveBeenCalledOnce()
  expect(controller.snapshot().notice).toBe(true)
  await controller.check()
  expect(bridge.check).toHaveBeenCalledOnce()
  clock += 6 * 60 * 60 * 1000
  await controller.check()
  expect(bridge.check).toHaveBeenCalledTimes(2)
  expect(bridge.download).not.toHaveBeenCalled(); expect(bridge.install).not.toHaveBeenCalled()
})
it('stays quiet on background errors, throttles retries, and exposes errors on manual retry', async () => {
  bridge.check.mockRejectedValue(new Error('服务器不可用'))
  await controller.check(); await controller.check()
  expect(bridge.check).toHaveBeenCalledOnce(); expect(controller.snapshot().error).toBe('')
  await controller.check(true)
  expect(bridge.check).toHaveBeenCalledTimes(2); expect(controller.snapshot().error).toBe('服务器不可用')
})
it('does not contact an unconfigured feed and immediately checks a newly saved source', async () => {
  info.feedUrl = ''
  await controller.check(); expect(bridge.check).not.toHaveBeenCalled()
  await controller.configure(' https://mirror.example.com/android-preview.json ')
  expect(bridge.configure).toHaveBeenCalledWith({ feedUrl: 'https://mirror.example.com/android-preview.json' })
  expect(bridge.check).toHaveBeenCalledOnce()
  await controller.configure('')
  expect(controller.snapshot().notice).toBe(false); expect(controller.snapshot().info?.available).toBeNull()
})
it('snoozes a version for 24 hours but still shows a newer version', async () => {
  await controller.check(); controller.later()
  await controller.check(true); expect(controller.snapshot().notice).toBe(false)
  bridge.check.mockResolvedValue({ ...info, available: { ...release, versionCode: 9 } })
  await controller.check(true); expect(controller.snapshot().notice).toBe(true)
  bridge.check.mockResolvedValue(info)
  clock += 24 * 60 * 60 * 1000
  await controller.check(true); expect(controller.snapshot().notice).toBe(true)
})
it('defers installation until a separate user action, including after granting permission or cancelling the system installer', async () => {
  await controller.check(); await controller.download()
  expect(controller.snapshot().info?.ready).toBe(true); expect(bridge.install).not.toHaveBeenCalled()
  await controller.install()
  expect(bridge.openInstallSettings).toHaveBeenCalledOnce(); expect(bridge.install).not.toHaveBeenCalled()
  info.canInstall = true
  await controller.refresh(); expect(bridge.install).not.toHaveBeenCalled()
  await controller.install(); expect(bridge.install).toHaveBeenCalledOnce()
  await controller.install(); expect(bridge.install).toHaveBeenCalledTimes(2)
})
it('allows cancellation, forbids source changes during download and keeps a failed download retryable', async () => {
  await controller.check()
  let fail!: (error: Error) => void
  bridge.download.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  const download = controller.download()
  controller.progress(2048)
  expect(controller.snapshot().info?.received).toBe(2048)
  await controller.configure('https://other.example.com/update.json'); expect(bridge.configure).not.toHaveBeenCalled()
  await controller.check(true); expect(bridge.check).toHaveBeenCalledOnce()
  await controller.cancel(); fail(new Error('socket closed')); await download
  expect(bridge.cancelDownload).toHaveBeenCalledOnce(); expect(controller.snapshot().status).toBe('已取消下载。')
  expect(controller.snapshot().error).toBe(''); expect(controller.snapshot().working).toBe(false)
  bridge.download.mockRejectedValueOnce(new Error('安装包签名不一致'))
  await controller.download(); expect(controller.snapshot().error).toBe('安装包签名不一致')
  await controller.download(); expect(controller.snapshot().info?.ready).toBe(true)
})
it('restores a downloaded update after recreation without launching the installer', async () => {
  info.available = release; info.ready = true
  await controller.refresh(); controller.open()
  expect(controller.snapshot().info?.ready).toBe(true)
  expect(bridge.install).not.toHaveBeenCalled()
})
it('returns to download when the native installer invalidates a damaged cached package', async () => {
  info.available = release; info.ready = true; info.canInstall = true
  bridge.install.mockImplementationOnce(async () => { info.ready = false; throw Error('安装包校验失败，请重新下载。') })
  await controller.refresh(); await controller.install()
  expect(controller.snapshot().info?.ready).toBe(false)
  expect(controller.snapshot().error).toContain('重新下载')
  await controller.download(); expect(controller.snapshot().info?.ready).toBe(true)
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
