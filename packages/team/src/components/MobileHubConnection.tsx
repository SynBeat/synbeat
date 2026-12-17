import { useMessages } from '../messages.i18n'
import { useState } from 'react'
import { Server } from 'lucide-react'
import { connectMobileHub, isNativeMobile, mobileHubOrigin } from '../mobileNative'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'

export function MobileHubConnection() {
  const tr = useMessages()
  const current = mobileHubOrigin()
  const [editing, setEditing] = useState(!current)
  const [origin, setOrigin] = useState(current)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!isNativeMobile()) return null
  const connect = async () => {
    setBusy(true); setError('')
    try { await connectMobileHub(origin); location.reload() }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('mobileError')); setBusy(false) }
  }
  return <section data-testid="mobile-hub-connection" className="w-full rounded-xl border border-border p-3 text-left text-xs">
    <div className="flex items-center gap-2"><Server className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate" title={current}>{current || tr('mobileStart')}</span>{current && <button type="button" className="min-h-9 shrink-0 px-2 text-primary" disabled={busy} onClick={() => setEditing(value => !value)}>{tr('change')}</button>}</div>
    {editing && <div className="mt-3 space-y-2"><Label htmlFor="mobile-hub-origin">{tr('address')}</Label><Input id="mobile-hub-origin" type="url" autoCapitalize="none" autoComplete="url" spellCheck={false} placeholder="https://team.example.com" value={origin} disabled={busy} onChange={event => setOrigin(event.target.value)} /><p className="text-[11px] leading-5 text-muted-foreground">{tr('mobileHint')}</p><Button type="button" className="min-h-11 w-full" disabled={busy || !origin.trim()} onClick={() => void connect()}>{busy ? tr('mobileBusy') : tr('mobileConnect')}</Button></div>}
    {error && <p role="alert" className="mt-2 break-words leading-5 text-destructive">{error}</p>}
  </section>
}
