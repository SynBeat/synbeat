import { localText } from './nativeLanguage.js'
import { verifyEnvelope } from './releaseSignature.js'
import { existsSync } from 'node:fs'
import { app, dialog, shell, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { channels, download, due, preferences, readFeed, selectUpdate, source } from './releaseFeed.js'

export function transferLabel(fraction: number, bytesPerSecond: number, total: number) {
  const percent = Math.floor(fraction * 100)
  if (fraction >= 1) return localText("Verifying update…", "正在校验更新…")
  let label = localText('Downloading update ', '正在下载更新 ') + percent + '%'
  if (bytesPerSecond > 0) {
    const seconds = Math.ceil((1-fraction) * total / bytesPerSecond)
    const speed = bytesPerSecond >= 1048576 ? (bytesPerSecond/1048576).toFixed(1)+' MiB/s' : Math.ceil(bytesPerSecond/1024)+' KiB/s'
    label += ' · ' + speed + ' · ' + (seconds >= 60 ? Math.ceil(seconds/60)+localText(' min left',' 分钟剩余') : seconds+localText(' s left',' 秒剩余'))
  }
  return label
}

export async function createReleaseMenu(window: BrowserWindow, root: string, busy: () => boolean, request: typeof fetch = fetch) {
  const file = join(root, 'desktop-updates.json')
  const prefs = preferences(await readFile(file, 'utf8').then(data => JSON.parse(data) || {}).catch(() => ({})))
  const pkg = JSON.parse(await readFile(join(app.getAppPath(), 'package.json'), 'utf8'))
  const base = process.env.SYNBEAT_DESKTOP_RELEASE_BASE ?? pkg.releaseBase ?? 'https://github.com/SynBeat/synbeat/releases/download/'
  const current = app.getVersion()
  let working = false
  let status = '', title = ''
  let pending = Promise.resolve()
  let transfer: AbortController | undefined
  const notice = async (message: string) => {
    if (!window.isDestroyed()) await dialog.showMessageBox(window, { message })
  }
  function save() {
    const data = JSON.stringify(prefs)
    pending = pending.then(() => writeFile(file, data, { mode: 0o600 })).catch(() => notice(localText("Could not save update preferences.", "无法保存更新设置。")))
  }
  async function check(manual = false) {
    if (window.isDestroyed()) return
    if (working) {
      if (manual) await notice(status || localText("An update check or download is in progress.", "正在检查或下载更新。"))
      return
    }
    if (!manual && (!app.isPackaged || !window.isFocused() || busy() || !due(prefs, Date.now()))) return
    working = true
    const channel = prefs.channel
    prefs.last = Date.now()
    save()
    try {
      const feed = verifyEnvelope(await readFeed(source(base, channel), request))
      if (window.isDestroyed() || channel !== prefs.channel || (!manual && !prefs.automatic)) return
      const installed = process.platform === 'win32' && existsSync(join(dirname(process.execPath), 'Uninstall-SynBeat.exe'))
      const update = selectUpdate(feed, base, channel, current, process.platform + '-' + process.arch + (installed ? '-setup' : ''))
      if (!update) {
        if (manual) await notice(localText("Current version", "当前版本") + ' ' + current + localText(". No newer version on this channel.", "，此通道暂无更高版本。"))
        return
      }
      if (!manual && (busy() || !window.isFocused() || (prefs.later === update.version && Date.now() < (prefs.until ?? 0)))) return
      const result = await dialog.showMessageBox(window, {
        message: localText("SynBeat update", "发现 SynBeat") + ' ' + update.version + localText(' (', '（') + channel + localText(')', '）'),
        detail: [localText("Current version", "当前版本") + ' ' + current + ' · ' + (update.size / 1048576).toFixed(1) + ' MB', update.notes.slice(0, 1800),
          localText("Source", "来源") + ' ' + new URL(base).host + localText(". Install manually after download and verification.", "。下载并校验后需手动安装。")].join('\n\n'),
        buttons: [localText("Download update", "下载更新"), localText("Remind me in 24 hours", "24 小时后提醒")], cancelId: 1, defaultId: 1,
      })
      if (result.response !== 0) {
        prefs.later = update.version
        prefs.until = Date.now() + 86400000
        save()
        return
      }
      if (window.isDestroyed() || channel !== prefs.channel) return
      transfer = new AbortController()
      title = window.getTitle()
      let sample = -1, last = 0, speed = 0
      const show = (fraction: number) => {
        if (window.isDestroyed()) return
        const now = performance.now()
        if (sample >= 0 && fraction > last && fraction < 1 && now-sample < 500) return
        if (sample >= 0 && now > sample && fraction > last) {
          const rate = (fraction-last)*update.size*1000/(now-sample)
          speed = speed ? speed*0.6+rate*0.4 : rate
        } else speed = 0
        sample = now; last = fraction
        status = transferLabel(fraction,speed,update.size)
        window.setTitle('SynBeat · '+status)
        window.setProgressBar(fraction)
      }
      status = transferLabel(0,0,update.size)
      window.setTitle('SynBeat · '+status)
      window.setProgressBar(2)
      const path = await download(update, app.getPath('downloads'), transfer.signal, show, request, join(root,'update-cache'))
      if (!window.isDestroyed()) {
        shell.showItemInFolder(path)
        await notice(localText("Download verified by size and SHA-256. Finish your tasks and quit SynBeat before installing manually. Extract ZIP archives completely to a new location.", "下载完成，大小和 SHA-256 校验通过。请先结束任务并退出 SynBeat，再手动安装。ZIP 包请完整解压到新位置。"))
      }
    } catch {
      if (transfer && !transfer.signal.aborted) await notice(localText("Download or verification failed. Check your connection and disk space, then retry.", "下载或校验失败，请检查网络和磁盘空间后重试。"))
      else if (manual && !transfer) await notice(localText("Cannot check for updates. Check your network, update source, and release channel.", "无法检查更新，请检查网络、更新源和发布通道后重试。"))
    } finally {
      if (status && !window.isDestroyed()) window.setTitle(title)
      status = ''
      transfer = undefined
      working = false
      if (!window.isDestroyed()) window.setProgressBar(-1)
    }
  }
  const auto = () => { void check().catch(() => {}) }
  const timer = setInterval(auto, 5 * 60000)
  window.on('focus', auto)
  window.once('ready-to-show', auto)
  window.on('page-title-updated', event => { if (status) event.preventDefault() })
  window.once('closed', () => { clearInterval(timer); transfer?.abort() })
  return (): MenuItemConstructorOptions[] => [
    { label: localText("Check for updates…", "检查更新…"), click: () => { void check(true) } },
    { label: localText("Cancel update download", "取消更新下载"), click: () => { if (transfer) transfer.abort(); else void notice(localText("No active update download.", "当前没有正在下载的更新。")) } },
    { label: localText("Update settings", "更新设置"), submenu: [
      { label: 'SynBeat ' + current, enabled: false },
      { label: localText("Check automatically", "自动检查更新"), type: 'checkbox', checked: prefs.automatic, click: item => {
        prefs.automatic = item.checked
        save()
        if (item.checked) auto()
      } },
      ...channels.map(channel => ({ label: channel === 'preview' ? localText("Preview", "预览版") : localText("Stable", "稳定版"), type: 'radio' as const,
        checked: prefs.channel === channel, click: () => {
          if (prefs.channel === channel) return
          Object.assign(prefs, { channel, last: undefined, later: undefined, until: undefined })
          save()
        } })),
      { label: localText("View update source", "查看更新源"), click: () => { void notice(base) } },
    ] },
  ]
}
