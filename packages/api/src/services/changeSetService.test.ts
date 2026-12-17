import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { artifacts, changeSets, closeDatabase, events, getDatabase, initDatabase, memberships, pipelineRuns, workItemMessages, workItems, workspaces } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentTaskSpaceDir, workspaceDir } from '../workspacePaths.js'
import { ChangeSetService, type ChangeSetManifestEntry } from './changeSetService.js'
import { WorkspaceRunLeaseService } from './workspaceRunLeaseService.js'

const now = '2026-10-08T00:00:00.000Z'
const ORG = 'org-a'
const WORKSPACE_ID = 'ws-a'
const WORK_ITEM_ID = 'work-a'
const AGENT_ID = 'agent-aero'

describe('ChangeSetService', () => {
  let root = ''
  let taskSpaces = ''
  let storage = ''

  beforeEach(async () => {
    await initDatabase(':memory:')
    root = mkdtempSync(join(tmpdir(), 'synbeat-cs-ws-'))
    taskSpaces = mkdtempSync(join(tmpdir(), 'synbeat-cs-ts-'))
    storage = mkdtempSync(join(tmpdir(), 'synbeat-cs-blob-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    process.env.SYNBEAT_TASK_SPACE_DIR = taskSpaces
    process.env.HUB_STORAGE_DIR = storage
    const db = getDatabase()
    db.insert(memberships).values({ id: 'membership-owner', organizationId: ORG, userId: 1, role: 'owner', status: 'active', createdAt: now }).run()
    db.insert(workspaces).values({ id: WORKSPACE_ID, organizationId: ORG, slug: 'a', name: 'A', kind: 'project', visibility: 'organization', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(pipelineRuns).values({ id: 'run-a', organizationId: ORG, workspaceId: WORKSPACE_ID, defId: 'def-a', defVersion: 1, name: 'Run A', creator: 'alice', status: 'running', snapshotJson: '{}', runVersion: 1, variablesJson: '{}', createdAt: now, updatedAt: now }).run()
    db.insert(workItems).values({ id: WORK_ITEM_ID, organizationId: ORG, workspaceId: WORKSPACE_ID, processRunId: 'run-a', source: 'self_created', title: '整理报表', description: '', state: 'active', creatorUserId: 1, creator: 'alice', createdAt: now, updatedAt: now }).run()
  })

  afterEach(() => {
    closeDatabase()
    for (const dir of [root, taskSpaces, storage]) {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
    delete process.env.SYNBEAT_WORKSPACE_DIR
    delete process.env.SYNBEAT_TASK_SPACE_DIR
    delete process.env.HUB_STORAGE_DIR
  })

  function writeWorkingFile(relativePath: string, content: string): void {
    const layout = agentTaskSpaceDir(WORKSPACE_ID, WORK_ITEM_ID, AGENT_ID)
    const target = join(layout.root, relativePath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  function writeTeamFile(relativePath: string, content: string): void {
    const target = join(workspaceDir(WORKSPACE_ID), relativePath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  function readTeamFile(relativePath: string): string {
    return readFileSync(join(workspaceDir(WORKSPACE_ID), relativePath), 'utf8')
  }

  function manifestOf(rowId: string): ChangeSetManifestEntry[] {
    const row = getDatabase().select().from(changeSets).where(eq(changeSets.id, rowId)).get()!
    return JSON.parse(row.manifestJson) as ChangeSetManifestEntry[]
  }

  function collect(summary = '月度报表已生成') {
    return new ChangeSetService().collect({
      organizationId: ORG, workspaceId: WORKSPACE_ID, workItemId: WORK_ITEM_ID, agentId: AGENT_ID,
      runId: 'runtime-run-1', summary, actorUser: 'aero', trigger: 'manual',
    })
  }

  it('snapshots full Working Copy changes into a pending change set with manifest, blobs and artifacts', async () => {
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    writeWorkingFile('nested/notes.md', 'notes')
    const created = await collect()
    expect(created).not.toBeNull()
    expect(created!.status).toBe('pending_review')
    expect(created!.summary).toBe('月度报表已生成')

    const manifest = manifestOf(created!.id)
    expect(manifest).toHaveLength(2)
    const report = manifest.find((entry) => entry.relativePath === 'report.xlsx')!
    expect(report.change).toBe('add')
    expect(report.baseSha256).toBeNull()
    expect(report.targetPath).toBe('report.xlsx')
    expect(report.sha256).toBeTruthy()

    // Every snapshot file is registered as an agent_run deliverable artifact
    // bound to the process run for the existing artifacts listing.
    const rows = getDatabase().select().from(artifacts).all()
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.sourceType === 'agent_run' && row.runId === 'run-a' && row.kind === 'deliverable')).toBe(true)
    expect(getDatabase().select().from(events).where(eq(events.action, 'change_set.collected')).all()).toHaveLength(1)
  })

  it('returns null for an unchanged Working Copy and never creates empty change sets', async () => {
    expect(await collect()).toBeNull()
    expect(getDatabase().select().from(changeSets).all()).toHaveLength(0)
  })

  it('marks changed files as updates against the Working Copy base and supersedes the previous pending set', async () => {
    writeTeamFile('report.xlsx', 'old-report-bytes')
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    const first = await collect()
    expect(first).not.toBeNull()
    const manifest = manifestOf(first!.id)
    expect(manifest.find((entry) => entry.relativePath === 'report.xlsx')!.change).toBe('update')

    writeWorkingFile('report.xlsx', 'old-report-bytes')
    writeWorkingFile('extra.txt', 'extra')
    const second = await collect()
    expect(second).not.toBeNull()
    expect(getDatabase().select().from(changeSets).where(eq(changeSets.id, first!.id)).get()!.status).toBe('superseded')
    expect(getDatabase().select().from(changeSets).where(eq(changeSets.id, second!.id)).get()!.sourceChangeSetId).toBe(first!.id)
    // Returning to the baseline drops the no-op file from the diff.
    const refreshed = manifestOf(second!.id)
    expect(refreshed.find((entry) => entry.relativePath === 'report.xlsx')).toBeUndefined()
  })

  it('merges a pending set into the original Workspace paths with exact bytes and backups', async () => {
    writeTeamFile('report.xlsx', 'old-report-bytes')
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    writeWorkingFile('fresh.txt', 'fresh-bytes')
    const created = await collect()

    const merged = await new ChangeSetService().merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' })
    expect(merged.status).toBe('merged')
    expect(readTeamFile('report.xlsx')).toBe('new-report-bytes')
    expect(readTeamFile('fresh.txt')).toBe('fresh-bytes')

    const results = JSON.parse(merged.mergeResultJson) as Array<{ relativePath: string; change: string; previousSha256: string | null; backupBlobRef: string | null }>
    const reportResult = results.find((result) => result.relativePath === 'report.xlsx')!
    expect(reportResult.previousSha256).toBeTruthy()
    expect(reportResult.backupBlobRef).toBeTruthy()
    expect(results.find((result) => result.relativePath === 'fresh.txt')!.backupBlobRef).toBeNull()
    expect(getDatabase().select().from(events).where(eq(events.action, 'change_set.merged')).all()).toHaveLength(1)
  })

  it('aborts the whole merge on a base conflict without writing anything', async () => {
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    const created = await collect()
    // Someone edits the team file between collect and review.
    writeTeamFile('report.xlsx', 'sneaky-edit')

    await expect(new ChangeSetService().merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' }))
      .rejects.toThrow('收集后已发生变化')
    expect(readTeamFile('report.xlsx')).toBe('sneaky-edit')
    expect(getDatabase().select().from(changeSets).where(eq(changeSets.id, created!.id)).get()!.status).toBe('pending_review')
  })

  it('rejects a forged manifest path before it can escape the Team Workspace', async () => {
    writeWorkingFile('safe.txt', 'safe')
    const created = await collect()
    const manifest = manifestOf(created!.id)
    manifest[0].targetPath = '../escaped.txt'
    getDatabase().update(changeSets).set({ manifestJson: JSON.stringify(manifest) }).where(eq(changeSets.id, created!.id)).run()

    await expect(new ChangeSetService().merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' }))
      .rejects.toThrow('Invalid Working Copy path')
    expect(existsSync(join(workspaceDir(WORKSPACE_ID), '..', 'escaped.txt'))).toBe(false)
  })

  it('refuses to merge while the workspace holds an active run lease', async () => {
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    const created = await collect()
    new WorkspaceRunLeaseService().acquire({
      organizationId: ORG, workspaceId: WORKSPACE_ID, runId: 'sandbox-run-1', workerId: 'sandbox', leaseType: 'read',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    await expect(new ChangeSetService().merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' }))
      .rejects.toThrow('占用')
  })

  it('restores the workspace when the merge DB commit fails after file writes', async () => {
    writeTeamFile('report.xlsx', 'old-report-bytes')
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    writeWorkingFile('fresh.txt', 'fresh-bytes')
    const created = await collect()

    await expect(new ChangeSetService(getDatabase(), undefined, undefined, { failMergeCommit: true })
      .merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' }))
      .rejects.toThrow('test hook')
    // Disk matches the still-pending row again.
    expect(readTeamFile('report.xlsx')).toBe('old-report-bytes')
    expect(existsSync(join(workspaceDir(WORKSPACE_ID), 'fresh.txt'))).toBe(false)
    expect(getDatabase().select().from(changeSets).where(eq(changeSets.id, created!.id)).get()!.status).toBe('pending_review')

    // And the retry succeeds cleanly.
    const merged = await new ChangeSetService().merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' })
    expect(merged.status).toBe('merged')
  })

  it('rejects a pending set and writes the reason into the work item channel', async () => {
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    const service = new ChangeSetService()
    const created = await service.collect({
      organizationId: ORG, workspaceId: WORKSPACE_ID, workItemId: WORK_ITEM_ID, agentId: AGENT_ID,
      actorUser: 'aero', trigger: 'manual',
    })
    const { row, messageId } = service.reject({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice', reason: '数字对不上' })
    expect(row.status).toBe('rejected')
    expect(row.reviewReason).toBe('数字对不上')
    const message = getDatabase().select().from(workItemMessages).get()
    expect(message?.id).toBe(messageId)
    expect(message?.senderType).toBe('system')
    expect(String(message?.body)).toContain('数字对不上')
    expect(String(message?.body)).toContain('/workspace')
    expect(getDatabase().select().from(events).where(eq(events.action, 'change_set.rejected')).all()).toHaveLength(1)
  })

  it('rolls back a merged set, restoring old bytes and removing added files', async () => {
    writeTeamFile('report.xlsx', 'old-report-bytes')
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    writeWorkingFile('fresh.txt', 'fresh-bytes')
    const created = await collect()
    const service = new ChangeSetService()
    await service.merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' })

    const rolledBack = await service.rollback({ organizationId: ORG, id: created!.id, actorUserId: 1, actorUsername: 'alice', reason: '发错版本' })
    expect(rolledBack.status).toBe('rolled_back')
    expect(readTeamFile('report.xlsx')).toBe('old-report-bytes')
    expect(existsSync(join(workspaceDir(WORKSPACE_ID), 'fresh.txt'))).toBe(false)
    expect(getDatabase().select().from(events).where(eq(events.action, 'change_set.rolled_back')).all()).toHaveLength(1)
  })

  it('forward-restores merged bytes when the rollback DB commit fails', async () => {
    writeTeamFile('report.xlsx', 'old-report-bytes')
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    const created = await collect()
    const service = new ChangeSetService()
    await service.merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' })

    await expect(new ChangeSetService(getDatabase(), undefined, undefined, { failRollbackCommit: true })
      .rollback({ organizationId: ORG, id: created!.id, actorUserId: 1, actorUsername: 'alice', reason: '发错版本' }))
      .rejects.toThrow('test hook')
    // Disk matches the still-merged row: the merged bytes came back.
    expect(readTeamFile('report.xlsx')).toBe('new-report-bytes')
    expect(getDatabase().select().from(changeSets).where(eq(changeSets.id, created!.id)).get()!.status).toBe('merged')
  })

  it('serves proposed bytes from the immutable snapshot and refuses drifted bases', async () => {
    writeTeamFile('report.xlsx', 'old-report-bytes')
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    const created = await collect()
    const service = new ChangeSetService()
    const manifest = manifestOf(created!.id)

    const proposed = await service.readFile(ORG, created!.id, manifest[0].id, 'proposed')
    expect(proposed?.data.toString('utf8')).toBe('new-report-bytes')

    const base = await service.readFile(ORG, created!.id, manifest[0].id, 'base')
    expect(base?.data.toString('utf8')).toBe('old-report-bytes')

    writeTeamFile('report.xlsx', 'drifted')
    await expect(service.readFile(ORG, created!.id, manifest[0].id, 'base')).rejects.toThrow('基线文件已变化')
    // The snapshot is immune to task-space mutation after collect.
    writeWorkingFile('report.xlsx', 'mutated-after-collect')
    const still = await service.readFile(ORG, created!.id, manifest[0].id, 'proposed')
    expect(still?.data.toString('utf8')).toBe('new-report-bytes')
  })

  it('keeps the Team Workspace root untouched by task-space collection', async () => {
    writeWorkingFile('report.xlsx', 'new-report-bytes')
    await collect()
    const teamRoot = workspaceDir(WORKSPACE_ID)
    expect(existsSync(join(teamRoot, 'report.xlsx'))).toBe(false)
  })

  it('collects and merges file deletions with rollback support', async () => {
    writeTeamFile('obsolete.txt', 'remove-me')
    const layout = agentTaskSpaceDir(WORKSPACE_ID, WORK_ITEM_ID, AGENT_ID)
    rmSync(join(layout.root, 'obsolete.txt'))
    const created = await collect()
    expect(manifestOf(created!.id)).toEqual([expect.objectContaining({ relativePath: 'obsolete.txt', change: 'delete' })])

    const service = new ChangeSetService()
    await service.merge({ organizationId: ORG, id: created!.id, reviewerUserId: 1, reviewerUsername: 'alice' })
    expect(existsSync(join(workspaceDir(WORKSPACE_ID), 'obsolete.txt'))).toBe(false)
    await service.rollback({ organizationId: ORG, id: created!.id, actorUserId: 1, actorUsername: 'alice', reason: 'restore' })
    expect(readTeamFile('obsolete.txt')).toBe('remove-me')
  })
})
