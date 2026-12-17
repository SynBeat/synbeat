import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { stationFileProvenance, type TaskSpaceLayout } from '../workspacePaths.js'

export interface WorkspaceDeliverable {
  blobRef: string
  name: string
  workspacePath: string
  relativePath: string
  size: number
  mtime: number
  sha256: string
  sourcePath?: string
}

/** Walk an outputs/ delivery boundary: skip dotfiles and symlinks, sort for
 * deterministic manifests, cap runaway trees. Shared by the station-task
 * submit path. Working Copy ChangeSets use changeSetService instead. */
export function outputFilePaths(root: string): string[] {
  const files: string[] = []
  const stack = [join(root, 'outputs')]
  while (stack.length) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) files.push(full)
      if (files.length > 10_000) throw new Error('outputs/ 中的文件数量超过 10000，请整理后再提交。')
    }
  }
  return files.sort()
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Register-by-reference: files stay in the Workspace and are never copied. */
export async function collectWorkspaceDeliverables(layout: TaskSpaceLayout): Promise<WorkspaceDeliverable[]> {
  const result: WorkspaceDeliverable[] = []
  for (const path of outputFilePaths(layout.stationRoot)) {
    const stats = statSync(path)
    const sha256 = await sha256File(path)
    const workspacePath = relative(layout.workspaceRoot, path).replace(/\\/g, '/')
    const relativePath = relative(join(layout.stationRoot, 'outputs'), path).replace(/\\/g, '/')
    const identity = createHash('sha256').update(`${workspacePath}\0${sha256}`).digest('hex').slice(0, 32)
    const provenance = stationFileProvenance(layout.stationRoot, path)
    result.push({
      blobRef: `workspace/${identity}${extname(path)}`,
      name: relativePath,
      workspacePath,
      relativePath,
      size: stats.size,
      mtime: Math.floor(stats.mtimeMs / 1000),
      sha256,
      ...(provenance ? { sourcePath: provenance.sourcePath } : {}),
    })
  }
  return result
}
