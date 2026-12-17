import { localText, currentLanguage } from './language'
export interface AppRelease {
  schemaVersion: 1; platform: 'android'; appId: string; channel: string
  version: string; versionCode: number; minSdk: number; url: string; size: number; sha256: string; releaseNotes: string
}
export interface NativeUpdateState {
  version: string; versionCode: number; channel: string; feedUrl: string
  available: AppRelease | null; ready: boolean; downloading: boolean; received: number; lastChecked: number; canInstall: boolean
}
export interface UpdateBridge {
  getState(): Promise<NativeUpdateState>
  configure(options: { feedUrl: string }): Promise<NativeUpdateState>
  check(): Promise<NativeUpdateState>
  download(): Promise<NativeUpdateState>
  cancelDownload(): Promise<void>
  install(): Promise<void>
  openInstallSettings(): Promise<void>
}
export interface UpdateView {
  info: NativeUpdateState | null; checking: boolean; working: boolean; error: string; status: string; notice: boolean; open: boolean
}
const CHECK_INTERVAL = 6 * 60 * 60 * 1000
const errorText = (error: unknown) => error instanceof Error ? error.message : localText("Update failed. Try again later.", "更新失败，请稍后重试。")

/** One coordinator survives account/session changes and prevents competing checks/downloads. */
export class AppUpdateController {
  private state: UpdateView = { info: null, checking: false, working: false, error: '', status: '', notice: false, open: false }
  private listeners = new Set<() => void>()
  private attempt = 0
  private refreshPromise?: Promise<void>
  private cancelled = false
  constructor(private bridge: UpdateBridge, private storage: Pick<Storage, 'getItem' | 'setItem'>, private now = Date.now) {}
  snapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private patch(value: Partial<UpdateView>) { this.state = { ...this.state, ...value }; this.listeners.forEach(listener => listener()) }
  private busy() { return this.state.checking || this.state.working || this.state.info?.downloading }
  private showNotice(info: NativeUpdateState) {
    if (!info.available) return false
    try {
      const deferred = JSON.parse(this.storage.getItem('synbeat-app-update-deferred') || '{}')
      return deferred.key !== `${info.feedUrl}:${info.available.versionCode}` || deferred.until <= this.now()
    } catch { return true }
  }
  refresh = () => {
    if (this.busy()) return Promise.resolve()
    if (!this.refreshPromise) this.refreshPromise = this.bridge.getState().then(info => { this.patch({ info, notice: this.showNotice(info) }) })
      .catch(() => undefined).finally(() => { this.refreshPromise = undefined })
    return this.refreshPromise
  }
  check = async (manual = false) => {
    if (this.busy()) return
    if (!this.state.info) await this.refresh()
    if (this.busy()) return
    const info = this.state.info
    if (!info?.feedUrl) { if (manual) this.patch({ error: localText("Set an update source first.", "请先配置更新源。") }); return }
    if (!manual && this.now() - Math.max(this.attempt, info.lastChecked) < CHECK_INTERVAL) return
    this.attempt = this.now()
    this.patch({ checking: true, error: '', status: '' })
    try {
      const next = await this.bridge.check()
      this.patch({ info: next, notice: this.showNotice(next), status: next.available ? (currentLanguage() === 'en' ? `New version ${next.available.version} available` : `发现新版本 ${next.available.version}`) : localText("You’re up to date.", "当前已是最新版本。") })
    } catch (error) { if (manual) this.patch({ error: errorText(error) }) }
    finally { this.patch({ checking: false }) }
  }
  configure = async (feedUrl: string) => {
    if (this.busy()) return
    this.patch({ working: true, error: '', status: '' })
    let saved = false
    try { const info = await this.bridge.configure({ feedUrl: feedUrl.trim() }); this.attempt = 0; this.patch({ info, notice: false }); saved = true }
    catch (error) { this.patch({ error: errorText(error) }) }
    finally { this.patch({ working: false }) }
    if (saved && feedUrl.trim()) await this.check(true)
  }
  open = () => { this.patch({ open: true, notice: false }); void this.refresh() }
  later = () => {
    const info = this.state.info
    if (info?.available) {
      try { this.storage.setItem('synbeat-app-update-deferred', JSON.stringify({ key: `${info.feedUrl}:${info.available.versionCode}`, until: this.now() + 24 * 60 * 60 * 1000 })) } catch { /* Private storage may be unavailable. */ }
    }
    this.patch({ open: false, notice: false })
  }
  progress = (received: number) => { if (this.state.info) this.patch({ info: { ...this.state.info, downloading: true, received } }) }
  download = async () => {
    if (this.busy() || !this.state.info?.available) return
    this.cancelled = false
    this.patch({ working: true, error: '', status: '', info: { ...this.state.info, downloading: true, received: 0 } })
    try { const info = await this.bridge.download(); this.patch({ info, status: localText("Download complete. Select Install update and confirm in the system dialog.", "下载完成，点击安装更新后在系统界面确认。") }) }
    catch (error) { this.patch(this.cancelled ? { status: localText("Download canceled.", "已取消下载。") } : { error: errorText(error) }) }
    finally {
      this.patch({ working: false, info: this.state.info ? { ...this.state.info, downloading: false } : null })
      await this.refresh()
    }
  }
  cancel = async () => {
    this.cancelled = true
    try { await this.bridge.cancelDownload() } catch (error) { this.patch({ error: errorText(error) }) }
  }
  install = async () => {
    if (this.busy() || !this.state.info?.ready) return
    this.patch({ working: true, error: '' })
    try {
      const info = await this.bridge.getState(); this.patch({ info })
      if (!info.canInstall) {
        await this.bridge.openInstallSettings()
        this.patch({ status: localText("Allow SynBeat to install apps, then return and select Install update again.", "允许 SynBeat 安装应用后，请返回这里再次点击安装更新。") })
      } else {
        await this.bridge.install()
        this.patch({ status: localText("Confirm installation in the system dialog. If canceled, select Install update again.", "请在系统界面确认安装；若已取消，可再次点击安装更新。") })
      }
    } catch (error) { this.patch({ error: errorText(error) }) }
    finally { this.patch({ working: false }); await this.refresh() }
  }
}
