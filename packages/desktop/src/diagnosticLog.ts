import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export type DiagnosticValue = string | number | boolean | null
/** An optional field that is absent is left out of the record. */
export type DiagnosticFields = Record<string, DiagnosticValue | undefined>

/** A device-local, append-only log of categorical facts. It exists so that a failure on a
 * user's computer can be understood afterwards without reproducing it. It is not a
 * transcript: the shape of the interface is the safeguard. Records are flat, values are
 * scalars of bounded length, and a field whose name looks like a credential or like
 * conversation content is replaced whatever the caller passes. */
export interface DiagnosticLog {
  /** Appends one record. Never throws and never waits for the disk. */
  write(event: string, fields?: DiagnosticFields): void
  /** Everything handed over so far is on disk, or the log has turned itself off. */
  flush(): Promise<void>
  /** The current file first, then the older ones. Empty while the log is off. */
  files(): Promise<string[]>
}
export interface DiagnosticLogOptions {
  /** A folder that is already private to the signed-in operating-system account. */
  directory: string
  /** The current file is rotated once it grows past this size. */
  maxBytes?: number
  /** Rotated files kept behind the current one. */
  maxFiles?: number
  now?: () => Date
}

/** A log that is off. Reads and writes are harmless, so callers never branch on it. */
export const silentDiagnosticLog: DiagnosticLog = Object.freeze({ write: () => undefined, flush: () => Promise.resolve(), files: async () => [] })

// GroupNode also reports arbitrary executor errors through the same callback.
// Only fixed lifecycle codes may leave that callback as plain text.
const nodeCodes = new Set([
  'node-registered', 'node-delivery-start',
  'native-node-start-failed', 'device-authority-expired', 'node-channel-open', 'node-channel-closed',
  'node-channel-connect', 'node-channel-refused', 'node-channel-send', 'node-channel-poll-timeout', 'node-channel-backpressure',
])
export function logNodeDiagnostic(log: DiagnosticLog, message: string) {
  log.write('node', nodeCodes.has(message) ? { code: message } : { message })
}

const privateField = /token|secret|password|authorization|cookie|api[-_]?key|prompt|query|message|content|output|instructions|credential/i
/** The envelope of a record. A caller's field never overwrites it. */
const envelope = new Set(['ts', 'seq', 'event'])
const maxText = 160
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxText)

export function openDiagnosticLog(options: DiagnosticLogOptions): DiagnosticLog {
  const maxBytes = Math.max(1024, options.maxBytes ?? 2 * 1024 * 1024), maxFiles = Math.max(1, options.maxFiles ?? 2)
  const now = options.now ?? (() => new Date())
  const current = join(options.directory, 'desktop.log'), rotated = (index: number) => join(options.directory, `desktop.${index}.log`)
  const names = [current, ...Array.from({ length: maxFiles }, (_, index) => rotated(index + 1))]
  let chain: Promise<unknown> = mkdir(options.directory, { recursive: true, mode: 0o700 })
    .then(() => stat(current)).then(info => { size = info.size }, () => undefined)
  let size = 0, sequence = 0, off = false
  // The folder could not be opened. Nothing can be written later either.
  void chain.catch(() => { off = true })

  const rotate = async () => {
    await unlink(rotated(maxFiles)).catch(() => undefined)
    for (let index = maxFiles - 1; index >= 1; index--) await rename(rotated(index), rotated(index + 1)).catch(() => undefined)
    await rename(current, rotated(1))
    size = 0
  }
  return {
    write(event, fields = {}) {
      if (off) return
      const record: DiagnosticFields = { ts: now().toISOString(), seq: ++sequence, event: oneLine(event) }
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined || envelope.has(key)) continue
        record[oneLine(key)] = privateField.test(key) ? '[redacted]' : typeof value === 'string' ? oneLine(value) : value
      }
      const text = JSON.stringify(record) + '\n'
      // Records queue behind one another. A slow or failing disk delays or ends the log,
      // never the operation that reported.
      chain = chain.then(async () => {
        if (size + Buffer.byteLength(text) > maxBytes) await rotate()
        await appendFile(current, text, { mode: 0o600 })
        size += Buffer.byteLength(text)
      }).catch(() => { off = true })
    },
    flush: () => chain.then(() => undefined, () => undefined),
    files: async () => {
      if (off) return []
      const present = await Promise.all(names.map(path => stat(path).then(() => path, () => undefined)))
      return present.filter((path): path is string => path !== undefined)
    },
  }
}
