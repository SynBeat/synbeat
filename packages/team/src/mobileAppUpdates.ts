import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { AppUpdateController, type UpdateBridge } from './appUpdateController'

interface NativeUpdates extends UpdateBridge {
  addListener(event: 'downloadProgress', listener: (progress: { received: number; total: number }) => void): Promise<PluginListenerHandle>
}
const bridge = registerPlugin<NativeUpdates>('AppUpdates')
export const supportsAppUpdates = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('AppUpdates')
let controller: AppUpdateController | undefined
export function appUpdates() {
  return controller ??= new AppUpdateController(bridge, localStorage)
}
export function startAppUpdates() {
  if (!supportsAppUpdates()) return () => {}
  const updates = appUpdates()
  const resume = async () => { if (document.visibilityState === 'hidden') return; await updates.refresh(); await updates.check() }
  const progress = bridge.addListener('downloadProgress', event => updates.progress(event.received)).catch(() => undefined)
  const timer = window.setInterval(() => { void resume() }, 60 * 60 * 1000)
  window.addEventListener('synbeat:resume', resume)
  window.addEventListener('online', resume)
  void resume()
  return () => {
    clearInterval(timer)
    window.removeEventListener('synbeat:resume', resume)
    window.removeEventListener('online', resume)
    void progress.then(handle => handle?.remove())
  }
}
