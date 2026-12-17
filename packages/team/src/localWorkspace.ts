import type { DesktopWorkspaceBridge } from '@synbeat/types'

declare global { interface Window { synbeatDesktopWorkspace?: DesktopWorkspaceBridge } }
/** A trusted desktop host injects this interface. Browsers never probe a local HTTP port. */
export function desktopWorkspace(): DesktopWorkspaceBridge | null {
  const bridge = typeof window === 'undefined' ? undefined : window.synbeatDesktopWorkspace
  return bridge?.version === 1 && ['darwin', 'win32'].includes(bridge.platform) ? bridge : null
}
