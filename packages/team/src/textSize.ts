import { localText } from './language'
export const TEXT_SIZES = [
  { id: 'small', get label() { return localText("Small", "较小") }, scale: 0.9 },
  { id: 'standard', get label() { return localText("Standard", "标准") }, scale: 1 },
  { id: 'large', get label() { return localText("Large", "较大") }, scale: 1.15 },
  { id: 'extra-large', get label() { return localText("Extra large", "特大") }, scale: 1.3 },
] as const
export type TextSize = typeof TEXT_SIZES[number]['id']
const key = 'synbeat-text-size'

export function readTextSize(): TextSize {
  try { return TEXT_SIZES.find(size => size.id === localStorage.getItem(key))?.id || 'standard' }
  catch { return 'standard' }
}

export function applyTextSize(size: TextSize) {
  const selected = TEXT_SIZES.find(item => item.id === size) || TEXT_SIZES[1]
  document.documentElement.style.setProperty('--team-font-scale', String(selected.scale))
  document.documentElement.dataset.textSize = selected.id
}

export function saveTextSize(size: TextSize) {
  applyTextSize(size)
  try { localStorage.setItem(key, size) } catch { /* Still apply for this session. */ }
}
