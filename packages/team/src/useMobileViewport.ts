import { useEffect, useState } from 'react'

/** Follow the visible viewport when a phone keyboard covers the layout viewport. */
export function useMobileViewport() {
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 760px)').matches)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 760px)')
    const viewport = window.visualViewport
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        setMobile(media.matches)
        if (media.matches && (!viewport || viewport.scale === 1)) {
          document.documentElement.style.setProperty('--team-viewport-height', `${viewport?.height ?? window.innerHeight}px`)
          document.documentElement.style.setProperty('--team-viewport-top', `${viewport?.offsetTop ?? 0}px`)
        } else {
          document.documentElement.style.removeProperty('--team-viewport-height')
          document.documentElement.style.removeProperty('--team-viewport-top')
        }
      })
    }
    update()
    media.addEventListener('change', update)
    window.addEventListener('resize', update)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    return () => {
      cancelAnimationFrame(frame)
      media.removeEventListener('change', update)
      window.removeEventListener('resize', update)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      document.documentElement.style.removeProperty('--team-viewport-height')
      document.documentElement.style.removeProperty('--team-viewport-top')
    }
  }, [])
  return mobile
}
