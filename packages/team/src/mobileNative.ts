import { localText } from './language'
import { Capacitor } from '@capacitor/core'
import { createRequestSignal } from './requestSignal'

let nativeAppActive = true
export const isAppVisible = () => nativeAppActive && document.visibilityState === 'visible'

export const isNativeMobile = () => Capacitor.isNativePlatform()
export function mobileDevicePlatform(): 'android' | 'ios' | 'web' | undefined {
  if (window.synbeatDesktop) return
  if (isNativeMobile()) return Capacitor.getPlatform() === 'ios' ? 'ios' : 'android'
  if (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) return 'web'
}
export function normalizeMobileHub(value: string): string {
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new Error(localText("Enter a complete HTTPS server URL.", "请输入完整的 HTTPS 服务器地址。")) }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) throw new Error(localText("Use an HTTPS server URL without credentials, paths, or query parameters.", "请使用不含账号、路径或查询参数的 HTTPS 服务器地址。"))
  return url.origin
}
export function mobileHubOrigin(): string {
  try { const saved = localStorage.getItem('synbeat_hub_url'); return saved ? normalizeMobileHub(saved) : '' } catch { return '' }
}
export async function connectMobileHub(input: string) {
  const origin = normalizeMobileHub(input)
  let response: Response
  const deadline = createRequestSignal(10000)
  try { response = await fetch(`${origin}/api/hub/health`, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: deadline.signal }) }
  catch { throw new Error(localText("Cannot connect. Check the address, network, and server settings.", "无法连接服务器，请检查地址、网络和服务器配置。")) }
  finally { deadline.dispose() }
  if (!response.ok) throw new Error(localText("Server unavailable. Check the address and try again.", "服务器暂时不可用，请检查地址后重试。"))
  const health = await response.json()
  if (health.service !== 'synbeat-hub') throw new Error(localText("This address is not a valid SynBeat Hub.", "此地址不是可用的 SynBeat Hub。"))
  if (mobileHubOrigin() !== origin) {
    for (const key of ['hub_access_token', 'hub_username', 'access_token']) localStorage.removeItem(key)
    for (const key of Object.keys(sessionStorage)) if (key.startsWith('synbeat-phone-navigation:')) sessionStorage.removeItem(key)
  }
  localStorage.setItem('synbeat_hub_url', origin)
}
export async function initializeMobileNative() {
  if (!isNativeMobile()) return
  const { App } = await import('@capacitor/app')
  await App.addListener('appStateChange', ({ isActive }) => {
    nativeAppActive = isActive
    window.dispatchEvent(new Event('synbeat:visibility'))
    if (isActive) window.dispatchEvent(new Event('synbeat:resume'))
  })
  if (Capacitor.getPlatform() === 'android') {
    await App.addListener('backButton', () => {
      if (document.querySelector('[role="dialog"], .ui-dialog[role="alertdialog"], [data-radix-popper-content-wrapper], #conversation-workbench')) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        return
      }
      if (document.querySelector('.app-shell') && history.state?.synbeatTeamPhone?.depth > 0) history.back()
      else void App.minimizeApp()
    })
  }
}
