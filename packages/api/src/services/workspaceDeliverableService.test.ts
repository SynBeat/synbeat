import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskSpaceDirAtRoot } from '../workspacePaths.js'
import { collectWorkspaceDeliverables } from './workspaceDeliverableService.js'

describe('collectWorkspaceDeliverables', () => {
  let root = ''
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

  it('registers only outputs files as stable Workspace references', async () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-deliverables-'))
    const layout = taskSpaceDirAtRoot(root, 'flow:station', '设计')
    writeFileSync(join(layout.stationRoot, 'draft.txt'), 'draft')
    mkdirSync(join(layout.stationRoot, 'outputs', 'reports'))
    writeFileSync(join(layout.stationRoot, 'outputs', 'reports', 'final.md'), 'final')
    const files = await collectWorkspaceDeliverables(layout)
    expect(files).toEqual([expect.objectContaining({
      name: 'reports/final.md',
      workspacePath: '设计/outputs/reports/final.md',
      size: 5,
    })])
    expect(files[0].blobRef).toMatch(/^workspace\/[a-f0-9]{32}\.md$/)
  })
})
