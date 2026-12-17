import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { Download, Share2 } from 'lucide-react'
import { Button } from './ui/button'
import { isNativeMobile } from '../mobileNative'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'

type InstallPrompt = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }
export function useInstallTeam() {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(null)
  const [installed, setInstalled] = useState(() => window.matchMedia('(display-mode: standalone)').matches || Boolean((navigator as Navigator & { standalone?: boolean }).standalone))
  useEffect(() => {
    if (window.synbeatDesktop || isNativeMobile()) return
    const before = (event: Event) => { event.preventDefault(); setPrompt(event as InstallPrompt) }
    const complete = () => { setPrompt(null); setInstalled(true) }
    window.addEventListener('beforeinstallprompt', before)
    window.addEventListener('appinstalled', complete)
    return () => { window.removeEventListener('beforeinstallprompt', before); window.removeEventListener('appinstalled', complete) }
  }, [])
  return { prompt, installed, clearPrompt: () => setPrompt(null) }
}
export function InstallTeamApp({ install }: { install: ReturnType<typeof useInstallTeam> }) {
  const tr = useMessages()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (window.synbeatDesktop || isNativeMobile() || install.installed) return null
  const start = async () => {
    if (!install.prompt) { setOpen(true); return }
    setBusy(true); setError('')
    try { await install.prompt.prompt(); await install.prompt.userChoice; install.clearPrompt() }
    catch { setError(tr('workspaceInstallationIncompleteTryAgainFromTheBrowser')); setOpen(true) }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" aria-label={tr('workspaceAddToHomeScreen')} disabled={busy} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent [&_svg]:size-4" onClick={() => void start()}><Download />{busy ? tr('workspaceOpeningInstaller') : tr('workspaceAddToHomeScreen')}</button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-w-sm">
      <DialogHeader><DialogTitle>{tr('workspaceAddSynBeatToYourHomeScreen')}</DialogTitle><DialogDescription>{tr('workspaceOpenSynBeatDirectlyToCheckProgressAnd')}</DialogDescription></DialogHeader>
      {!window.isSecureContext ? <p className="text-sm leading-7">{tr('workspaceOpenSynBeatOverHTTPSThenUseYour')}</p> : <div className="space-y-3 text-sm leading-7"><p><Share2 className="mr-1 inline size-4" />{tr('workspaceOnIPhoneOrIPadChooseAddTo')}</p><p>{tr('workspaceOnAndroidChooseInstallAppOrAdd')}</p><p className="text-xs text-muted-foreground">{tr('workspaceIfTheseOptionsAreMissingOpenThis')}</p></div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button onClick={() => setOpen(false)}>{tr('workspaceGotIt')}</Button>
    </DialogContent></Dialog>
  </>
}
