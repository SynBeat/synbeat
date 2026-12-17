import { isNativeMobile } from './mobileNative'
/** Native desktop uses its packaged protocol and must not install a web service worker. */
export function registerTeamWebApp() {
  if (window.synbeatDesktop || isNativeMobile() || !window.isSecureContext || !['http:', 'https:'].includes(location.protocol) || !('serviceWorker' in navigator)) return
  const register = () => {
    const base = new URL(import.meta.env.BASE_URL, location.href)
    void navigator.serviceWorker.register(new URL('team-sw.js', base).href, { scope: base.pathname, updateViaCache: 'none' }).catch(() => {
      // A restricted browser or an older deployment must not prevent normal online use.
    })
  }
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
