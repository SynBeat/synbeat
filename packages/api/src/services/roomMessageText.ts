/** UI relay cards have a short label; execution and history need their payload. */
export function roomMessageRuntimeText(message: { body: string; metadataJson?: string | null }): string {
  try {
    const metadata = JSON.parse(message.metadataJson || '{}')
    if (['agent_relay', 'work_delegated', 'work_assigned'].includes(metadata?.event) && typeof metadata.content === 'string' && metadata.content.trim()) return `${message.body}\n\n${metadata.content}`
  } catch { /* Ordinary and legacy messages retain their original body. */ }
  return message.body
}
