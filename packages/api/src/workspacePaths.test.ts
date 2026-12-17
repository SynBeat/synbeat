import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { agentTaskSpaceDir, recordStationFileCopy, roomAgentPath, roomAgentDir, roomSharedDir, stationFileProvenance, stationNameFromSnapshot, taskSpaceDir, userFilesRoot, workingCopyBaseline } from './workspacePaths.js'

describe('taskSpaceDir', () => {
  let root = ''

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    delete process.env.SYNBEAT_WORKSPACE_DIR
    delete process.env.SYNBEAT_TASK_SPACE_DIR
  })

  it('resolves a group draft path without creating the server directory', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-lazy-room-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const draft = roomAgentPath('project-a', 'agent-a')
    expect(existsSync(draft)).toBe(false)
    expect(roomAgentDir('project-a', 'agent-a')).toBe(draft)
    expect(existsSync(draft)).toBe(true)
  })

  it('keeps one project folder per room Agent across sessions and tasks', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-project-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const agent = roomAgentDir('project-a', 'agent-a')
    writeFileSync(join(agent, 'draft.md'), 'persistent')
    expect(roomAgentDir('project-a', 'agent-a')).toBe(agent)
    expect(readFileSync(join(roomAgentDir('project-a', 'agent-a'), 'draft.md'), 'utf8')).toBe('persistent')
    expect(roomAgentDir('project-a', 'agent-b')).not.toBe(agent)
    expect(roomSharedDir('project-a')).toBe(join(root, 'workspaces', 'project-a', 'shared'))
  })

  it('creates one readable station folder with outputs and shared', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-task-space-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const layout = taskSpaceDir('workspace-a', 'station-a', '方案设计')
    expect(layout.stationFolder).toBe('方案设计')
    expect(readFileSync(join(layout.stationRoot, '.synbeat-workstation.json'), 'utf8')).toContain('station-a')
    expect(taskSpaceDir('workspace-a', 'station-a', '新名称').stationFolder).toBe('方案设计')
  })

  it('does not take over an existing user directory with the same name', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-task-space-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const workspace = join(root, 'workspaces', 'workspace-a')
    mkdirSync(join(workspace, '分析'), { recursive: true })
    expect(taskSpaceDir('workspace-a', 'station-a', '分析').stationFolder).toMatch(/^分析-[a-f0-9]{8}$/)
  })

  it('keeps direct conversation storage internal while the session API exposes it as /workspace', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-task-space-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const stationId = 'self:ed9cbbd0-0000-4000-8000-000000000000:self-work'
    const first = taskSpaceDir('workspace-a', stationId, '与 test 的对话')
    expect(first.stationFolder.replace(/\\/g, '/')).toMatch(/^\.synbeat\/sessions\/[a-f0-9]{64}$/)
    expect(taskSpaceDir('workspace-a', stationId, '重命名后的对话').stationRoot).toBe(first.stationRoot)
  })

  it('reuses the visible folder of an existing direct Agent conversation', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-task-space-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const stationId = 'self:ed9cbbd0-0000-4000-8000-000000000000:self-work'
    const legacy = join(root, 'workspaces', 'workspace-a', '与 test 的对话-self-ed9')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, '.synbeat-workstation.json'), JSON.stringify({ stationId, name: '与 test 的对话' }))
    expect(taskSpaceDir('workspace-a', stationId, '与 test 的对话').stationRoot).toBe(legacy)
  })

  it('keeps the source path of a copied station file', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-task-space-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const layout = taskSpaceDir('workspace-a', 'station-a', '分析')
    const copied = join(layout.stationRoot, 'input.md')
    writeFileSync(copied, 'input')
    recordStationFileCopy(layout.stationRoot, copied, { sourcePath: '调研/outputs/result.md', copiedByTaskId: 'task-a', copiedAt: '2026-09-05T00:00:00.000Z' })
    expect(stationFileProvenance(layout.stationRoot, copied)?.sourcePath).toBe('调研/outputs/result.md')
  })
})

describe('agentTaskSpaceDir', () => {
  let root = ''

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    delete process.env.SYNBEAT_WORKSPACE_DIR
    delete process.env.SYNBEAT_TASK_SPACE_DIR
  })

  it('creates a private stable task area outside the Team Workspace', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-agent-task-space-'))
    process.env.SYNBEAT_TASK_SPACE_DIR = root
    process.env.SYNBEAT_WORKSPACE_DIR = join(root, 'workspace-data')
    const first = agentTaskSpaceDir('workspace-a', 'work-item-a', 'agent-a')
    const second = agentTaskSpaceDir('workspace-a', 'work-item-a', 'agent-a')
    expect(second.root).toBe(first.root)
    expect(first.root.startsWith(root)).toBe(true)
    expect(readFileSync(join(first.root, '.synbeat-task-space.json'), 'utf8')).toContain('work-item-a')
    expect(first.outputsRoot).toBe(join(first.root, 'outputs'))
  })

  it('separates Agents assigned to the same Work Item', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-agent-task-space-'))
    process.env.SYNBEAT_TASK_SPACE_DIR = root
    process.env.SYNBEAT_WORKSPACE_DIR = join(root, 'workspace-data')
    expect(agentTaskSpaceDir('workspace-a', 'work-item-a', 'agent-a').root)
      .not.toBe(agentTaskSpaceDir('workspace-a', 'work-item-a', 'agent-b').root)
  })

  it('copies the complete Workspace once and records an immutable baseline', () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-agent-task-space-'))
    process.env.SYNBEAT_TASK_SPACE_DIR = join(root, 'task-spaces')
    process.env.SYNBEAT_WORKSPACE_DIR = join(root, 'workspace-data')
    const canonical = join(process.env.SYNBEAT_WORKSPACE_DIR, 'workspaces', 'workspace-a')
    mkdirSync(join(canonical, 'src'), { recursive: true })
    mkdirSync(join(canonical, '.git'), { recursive: true })
    writeFileSync(join(canonical, 'src', 'index.ts'), 'export const value = 1')
    writeFileSync(join(canonical, '.git', 'config'), 'internal metadata')

    const layout = agentTaskSpaceDir('workspace-a', 'work-item-a', 'agent-a')
    expect(readFileSync(join(layout.root, 'src', 'index.ts'), 'utf8')).toBe('export const value = 1')
    const marker = JSON.parse(readFileSync(join(layout.root, '.synbeat-task-space.json'), 'utf8')) as { version: number; baseline?: Record<string, unknown> }
    expect(marker.version).toBe(2)
    expect(marker.baseline).toBeUndefined()
    expect(workingCopyBaseline(layout.root)['src/index.ts']).toBeTruthy()
    expect(workingCopyBaseline(layout.root)['.git/config']).toBeUndefined()
    expect(() => readFileSync(join(layout.root, '.git', 'config'), 'utf8')).toThrow()

    // A sandbox process can edit files below /workspace, including the public
    // marker, but that must never alter the trusted merge baseline.
    writeFileSync(join(layout.root, '.synbeat-task-space.json'), JSON.stringify({ version: 2, baseline: { '../escape': { sha256: 'bad', size: 1 } } }))
    expect(workingCopyBaseline(layout.root)['../escape']).toBeUndefined()

    writeFileSync(join(canonical, 'src', 'index.ts'), 'export const value = 2')
    expect(readFileSync(join(agentTaskSpaceDir('workspace-a', 'work-item-a', 'agent-a').root, 'src', 'index.ts'), 'utf8')).toBe('export const value = 1')
  })
})

describe('stationNameFromSnapshot', () => {
  it('uses the frozen graph name', () => {
    expect(stationNameFromSnapshot(JSON.stringify({ stations: [{ id: 'review', name: '复核' }] }), 'review')).toBe('复核')
  })
})
