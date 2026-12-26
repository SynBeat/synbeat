/** Record a User Timing duration. It carries no account, chat or device data.
 * Only the latest duration per name is kept; read them in DevTools with
 * `performance.getEntriesByType('measure')`. */
export function measureSince(name: string, start: number) {
  try {
    const label = 'synbeat.' + name
    performance.clearMeasures(label)
    performance.measure(label, { start })
  } catch { /* User Timing is optional on older WebViews. */ }
}
