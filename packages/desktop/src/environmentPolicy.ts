export function desktopEnvironmentIdleMs(): number {
  const seconds = Number(process.env.SYNBEAT_DESKTOP_IDLE_SECONDS)
  return (Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 86400 ? seconds : 600) * 1000
}
