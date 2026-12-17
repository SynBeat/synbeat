import { currentLanguage } from './language'
export type UsagePeriod = 'month' | '7d' | '30d'
/** Date constructors follow the viewer's calendar, including DST and month boundaries. */
export function usageRange(period: UsagePeriod, now = new Date()) {
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const from = period === 'month' ? new Date(now.getFullYear(), now.getMonth(), 1) : new Date(now.getFullYear(), now.getMonth(), now.getDate() - (period === '7d' ? 6 : 29))
  return { from: from.toISOString(), to: to.toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' }
}
export const tokenNumber = (value: number) => new Intl.NumberFormat(currentLanguage()).format(value)
export const shortTokens = (value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2)}M` : value >= 1_000 ? `${(value / 1_000).toFixed(1)}k` : String(value)
