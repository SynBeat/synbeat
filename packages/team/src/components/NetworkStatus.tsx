import { localText } from '../language'
import { useEffect, useState } from 'react'
import { WifiOff } from 'lucide-react'

export function NetworkStatus() {
  const [offline, setOffline] = useState(() => !navigator.onLine)
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])
  if (!offline) return null
  return <div role="status" data-testid="network-status" className="pointer-events-none fixed left-1/2 top-[max(8px,env(safe-area-inset-top))] z-40 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs text-muted-foreground shadow-panel"><WifiOff className="size-4 shrink-0" /><span>{localText("Offline. Progress will update when you reconnect.", "网络已断开，连接恢复后会更新进度。")}</span></div>
}
