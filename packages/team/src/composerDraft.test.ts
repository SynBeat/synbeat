import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearComposerDrafts, readComposerDraft, subscribeComposerDrafts, writeComposerDraft } from './composerDraft'

afterEach(() => clearComposerDrafts())

describe('composer drafts', () => {
  it('keeps one text per key and reports the others as empty', () => {
    writeComposerDraft('agent:a:s1', 'hello')
    writeComposerDraft('room:r', '')
    expect(readComposerDraft('agent:a:s1')).toBe('hello')
    expect(readComposerDraft('room:r')).toBe('')
    expect(readComposerDraft('agent:a:s2')).toBe('')
  })
  it('tells subscribers about a change only', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeComposerDrafts(listener)
    writeComposerDraft('room:r', 'one')
    expect(listener).toHaveBeenCalledTimes(1)
    writeComposerDraft('room:r', 'one')
    expect(listener).toHaveBeenCalledTimes(1)
    writeComposerDraft('room:r', '')
    writeComposerDraft('room:r', '')
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    writeComposerDraft('room:r', 'two')
    expect(listener).toHaveBeenCalledTimes(2)
  })
  it('moves a draft from one key to another the way a new chat takes it over', () => {
    writeComposerDraft('agent:a:new', 'first message')
    writeComposerDraft('agent:a:s1', readComposerDraft('agent:a:s1') || readComposerDraft('agent:a:new'))
    writeComposerDraft('agent:a:new', '')
    expect(readComposerDraft('agent:a:s1')).toBe('first message')
    expect(readComposerDraft('agent:a:new')).toBe('')
  })
  it('forgets every draft when the chat starts over', () => {
    writeComposerDraft('agent:a:s1', 'hello')
    const listener = vi.fn()
    subscribeComposerDrafts(listener)
    clearComposerDrafts()
    expect(readComposerDraft('agent:a:s1')).toBe('')
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
