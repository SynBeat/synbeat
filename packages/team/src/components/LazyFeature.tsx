import { localText } from '../language'
import { createElement, useEffect, useRef, useState, type ComponentType } from 'react'
import { Button } from './ui/button'

/** Retry the dynamic import rather than permanently caching a rejected lazy promise. */
export function lazyFeature<P extends object>(load: () => Promise<ComponentType<P>>, exportName: string, overlay = false, enabled: (props: P) => boolean = () => true) {
  return function LazyFeature(props: P) {
    const [component, setComponent] = useState<ComponentType<P> | null>(null)
    const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0)
    const failedModule = useRef<string | null>(null)
    const active = enabled(props)
    useEffect(() => {
      if (!active || component) return
      let alive = true
      setFailed(false)
      const request = async () => {
        if (attempt && failedModule.current) {
          const url = new URL(failedModule.current)
          url.searchParams.set('retry', String(Date.now()))
          const module = await import(/* @vite-ignore */ url.href)
          if (!module[exportName]) throw new Error('Feature export unavailable')
          return module[exportName] as ComponentType<P>
        }
        return load()
      }
      void request().then(value => { if (alive) setComponent(() => value) }).catch(reason => {
        if (!alive) return
        // Browsers cache failed module imports. Retry only the same-origin asset,
        // with a fresh URL, so a transient download failure can actually recover.
        const address = reason instanceof Error ? reason.message.match(/https?:\/\/[^\s'"<>]+/)?.[0] : undefined
        if (address) {
          const url = new URL(address)
          if (url.origin === window.location.origin && url.pathname.includes('/assets/') && url.pathname.endsWith('.js')) failedModule.current = url.href
        }
        setFailed(true)
      })
      return () => { alive = false }
    }, [attempt, active, component])
    if (component) return createElement(component, props)
    if (!active) return null
    return <div className={overlay ? 'fixed inset-0 z-[100] grid place-items-center bg-background/95' : 'flex min-h-40 flex-1 items-center justify-center'}><div className="flex flex-col items-center gap-3 p-6" role={failed ? 'alert' : 'status'}><p className="text-sm">{failed ? localText("Could not load the page. Check your connection and try again.", "页面加载失败，请检查网络后重试。") : localText("Loading…", "正在加载…")}</p>{failed && <Button onClick={() => setAttempt(value => value + 1)}>{localText("Retry", "重试")}</Button>}{'onClose' in props && typeof props.onClose === 'function' && <Button variant="ghost" onClick={() => (props.onClose as () => void)()}>{localText("Close", "关闭")}</Button>}</div></div>
  }
}
