/** Move across filesystem or XFS project-quota boundaries without deleting an incomplete copy. */
import { cpSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function moveWorkspaceEntry(source: string, target: string): void {
  try {
    renameSync(source, target)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
  }

  // Stage under the destination parent so both the copy and its publication
  // inherit the destination's XFS project ID. A failed copy leaves source intact.
  const staging = mkdtempSync(join(dirname(target), '.synbeat-move-'))
  try {
    const copied = join(staging, 'entry')
    cpSync(source, copied, {
      recursive: true, preserveTimestamps: true,
      dereference: false, verbatimSymlinks: true,
      force: false, errorOnExist: true,
    })
    if (existsSync(target)) throw Object.assign(new Error('Target path already exists'), { code: 'EEXIST' })
    renameSync(copied, target)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  // Publication succeeded. If removal fails, retain the complete destination
  // as well as the remaining source data; never roll back by deleting the copy.
  rmSync(source, { recursive: true })
}
