import { useSyncExternalStore } from 'react'

/** Draft text of every conversation composer, kept outside the chat's render tree: typing
 *  re-renders the composer alone. The chat reads a draft when it acts on it, never while it renders. */
const drafts = new Map<string, string>()
const listeners = new Set<() => void>()

export function readComposerDraft(key: string) {
  return drafts.get(key) || ''
}

/** An empty draft is removed rather than stored: it is never shown or restored. */
export function writeComposerDraft(key: string, value: string) {
  if (!value) {
    if (!drafts.delete(key)) return
  } else {
    if (drafts.get(key) === value) return
    drafts.set(key, value)
  }
  listeners.forEach(listener => listener())
}

/** The chat that owns the drafts starts over, as it does when the account changes. */
export function clearComposerDrafts() {
  if (!drafts.size) return
  drafts.clear()
  listeners.forEach(listener => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function subscribeComposerDrafts(listener: () => void) {
  return subscribe(listener)
}

/** The composer's own subscription. The chat must not use it: a store change renders its
 *  subscriber at once, which is right for the field and wrong for everything around it. */
export function useComposerDraft(key: string) {
  return useSyncExternalStore(subscribe, () => readComposerDraft(key), () => '')
}
