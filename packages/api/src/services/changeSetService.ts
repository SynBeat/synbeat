import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import {
  getDatabase,
  changeSets,
  workItems,
  workItemMessages,
  artifacts,
  recordEvent,
  ensureBlob,
  newId,
  nowIso,
  HttpError,
  type ChangeSet,
  type WorkItem,
} from '@synbeat/core'
import { and, desc, eq } from 'drizzle-orm'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { getBlobBackend, type BlobBackend } from '../storage/blobStore.js'
import { wsHub } from '../ws/hub.js'
import { agentTaskSpaceDir, updateWorkingCopyBaseline, workingCopyBaseline, workspaceDir } from '../workspacePaths.js'
import { WorkspaceRunLeaseService } from './workspaceRunLeaseService.js'
import { notifyChangeSetEvent } from '../notifications.js'

/** One file in a change-set manifest: an immutable snapshot of a Working Copy
 * change plus the Team Workspace base it was collected against. */
export interface ChangeSetManifestEntry {
  id: string
  relativePath: string
  targetPath: string
  change: 'add' | 'update' | 'delete'
  size: number
  sha256: string
  baseSha256: string | null
  blobRef: string | null
  artifactId: string | null
}

/** Per-file outcome of an applied merge, sufficient to roll the merge back. */
export interface ChangeSetMergeResultEntry {
  id: string
  relativePath: string
  targetPath: string
  change: 'add' | 'update' | 'delete'
  appliedSha256: string | null
  previousSha256: string | null
  backupBlobRef: string | null
}

export interface CollectChangeSetInput {
  organizationId: string
  workspaceId: string
  workItemId: string
  agentId: string
  sessionId?: string | null
  runId?: string | null
  summary?: string
  actorUser: string
  trigger: 'auto' | 'manual'
}

const MAX_SUMMARY_CHARS = 4_000
const MAX_FILE_BYTES = 128 * 1024 * 1024
const LEASE_TTL_MS = 5 * 60_000
const LIST_LIMIT = 50

function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Resolve a logical project path without allowing a forged manifest or
 * baseline to escape the canonical Workspace or target Hub metadata. */
function changeTarget(root: string, logicalPath: string): string {
  const segments = logicalPath.split('/')
  if (!logicalPath || logicalPath.includes('\\')
    || segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    || segments[0] === '.synbeat' || segments[0] === '.git' || segments[0] === '.synbeat-task-space.json') {
    throw new HttpError(422, `Invalid Working Copy path: ${logicalPath}`)
  }
  const canonicalRoot = resolve(root)
  const target = resolve(canonicalRoot, ...segments)
  if (!target.startsWith(`${canonicalRoot}${sep}`)) throw new HttpError(422, `Invalid Working Copy path: ${logicalPath}`)
  let cursor = canonicalRoot
  for (let index = 0; index < segments.length; index += 1) {
    cursor = join(cursor, segments[index])
    if (!existsSync(cursor)) continue
    const stats = lstatSync(cursor)
    if (stats.isSymbolicLink() || (index < segments.length - 1 && !stats.isDirectory())) {
      throw new HttpError(422, `Unsafe Workspace path: ${logicalPath}`)
    }
  }
  return target
}

/** Walk a logical Working Copy. Hub metadata, symlinks and transient
 * filesystem entries are never eligible for publication. */
function workingCopyFilePaths(root: string): string[] {
  const files: string[] = []
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.synbeat' || entry.name === '.git' || entry.name === '.synbeat-task-space.json') continue
      const path = join(current, entry.name)
      const stats = lstatSync(path)
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) { stack.push(path); continue }
      if (stats.isFile()) files.push(path)
      if (files.length > 10_000) throw new HttpError(422, '工作区变更文件超过 10000 个，请拆分任务后再提交。')
    }
  }
  return files.sort()
}

function parseManifest(json: string): ChangeSetManifestEntry[] {
  try {
    const parsed = JSON.parse(json || '[]') as ChangeSetManifestEntry[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function parseMergeResult(json: string): ChangeSetMergeResultEntry[] {
  try {
    const parsed = JSON.parse(json || '[]') as ChangeSetMergeResultEntry[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** Write bytes to a temp file, verify the digest, then atomically rename. */
function writeVerifiedFile(target: string, data: Buffer, expectedSha256: string): void {
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.changeset-${randomUUID()}.tmp`
  writeFileSync(temporary, data, { flag: 'wx' })
  if (sha256Buffer(readFileSync(temporary)) !== expectedSha256) {
    try { unlinkSync(temporary) } catch { /* best effort */ }
    throw new HttpError(500, `写入 ${basename(target)} 后校验失败。`)
  }
  renameSync(temporary, target)
}

/**
 * ChangeSet lifecycle for Agent Working Copy deliveries.
 *
 * collect snapshots all changes in /workspace into the content-addressed blob
 * store so review is immutable; merge publishes verified bytes into the Team
 * Workspace at their original logical paths behind a short write lease with
 * base-sha conflict checks, backups and restore-on-DB-failure; reject feeds
 * the reason back into the work-item channel (and thus the agent's next
 * history.md); rollback restores the pre-merge bytes.
 */
export class ChangeSetService {
  constructor(
    private readonly db: ReturnType<typeof getDatabase> = getDatabase(),
    private readonly blobsBackend: BlobBackend = getBlobBackend(),
    private readonly leases: WorkspaceRunLeaseService = new WorkspaceRunLeaseService(getDatabase()),
    /** Test seam: fail the DB commit after the file writes to exercise restore. */
    private readonly testHooks: { failMergeCommit?: boolean; failRollbackCommit?: boolean } = {},
  ) {}

  private adapter(organizationId: string): HubDatabaseAdapter {
    return new HubDatabaseAdapter(this.db, organizationId)
  }

  private requireWorkItem(organizationId: string, workItemId: string): WorkItem {
    const item = this.db.select().from(workItems).where(and(
      eq(workItems.organizationId, organizationId),
      eq(workItems.id, workItemId),
    )).get()
    if (!item) throw new HttpError(404, 'Work Item 不存在。')
    return item
  }

  find(organizationId: string, id: string): ChangeSet | null {
    return this.db.select().from(changeSets).where(and(
      eq(changeSets.organizationId, organizationId),
      eq(changeSets.id, id),
    )).get() ?? null
  }

  listForWorkItem(organizationId: string, workItemId: string): ChangeSet[] {
    return this.db.select().from(changeSets).where(and(
      eq(changeSets.organizationId, organizationId),
      eq(changeSets.workItemId, workItemId),
    )).orderBy(desc(changeSets.createdAt)).limit(LIST_LIMIT).all()
  }

  /** Snapshot the Agent's complete Working Copy diff into a pending change
   * set. Returns null when it still matches its baseline. */
  async collect(input: CollectChangeSetInput): Promise<ChangeSet | null> {
    const item = this.requireWorkItem(input.organizationId, input.workItemId)
    const layout = agentTaskSpaceDir(input.workspaceId, input.workItemId, input.agentId)
    const files = workingCopyFilePaths(layout.root)
    const baseline = workingCopyBaseline(layout.root)

    const adapter = this.adapter(input.organizationId)
    const manifest: ChangeSetManifestEntry[] = []
    const currentPaths = new Set<string>()

    for (const path of files) {
      const stats = statSync(path)
      const relativePath = relative(layout.root, path).replace(/\\/g, '/')
      currentPaths.add(relativePath)
      if (stats.size > MAX_FILE_BYTES) {
        throw new HttpError(422, `单个变更文件超过 128MB：${relativePath}`)
      }
      const data = readFileSync(path)
      const digest = sha256Buffer(data)
      const base = baseline[relativePath]
      if (base?.sha256 === digest) continue
      const stored = await this.blobsBackend.put('deliverable', basename(path), data)
      ensureBlob(adapter, stored as any)
      manifest.push({
        id: newId(),
        relativePath,
        targetPath: relativePath,
        change: base ? 'update' : 'add',
        size: stats.size,
        sha256: stored.sha256,
        baseSha256: base?.sha256 ?? null,
        blobRef: stored.ref,
        artifactId: null,
      })
    }

    for (const [relativePath, base] of Object.entries(baseline)) {
      if (currentPaths.has(relativePath)) continue
      manifest.push({
        id: newId(), relativePath, targetPath: relativePath, change: 'delete',
        size: base.size, sha256: '', baseSha256: base.sha256, blobRef: null, artifactId: null,
      })
    }
    if (manifest.length === 0) return null

    const changeSetId = newId()
    const createdAt = nowIso()
    try {
      this.db.transaction((tx) => {
        const pending = tx.select().from(changeSets).where(and(
          eq(changeSets.organizationId, input.organizationId),
          eq(changeSets.workItemId, input.workItemId),
          eq(changeSets.agentId, input.agentId),
          eq(changeSets.status, 'pending_review'),
        )).get()
        if (pending) {
          tx.update(changeSets).set({ status: 'superseded', updatedAt: createdAt }).where(and(
            eq(changeSets.organizationId, input.organizationId),
            eq(changeSets.id, pending.id),
          )).run()
        }
        for (const entry of manifest) {
          if (entry.change === 'delete' || !entry.blobRef) continue
          const artifactId = newId()
          entry.artifactId = artifactId
          tx.insert(artifacts).values({
            id: artifactId,
            organizationId: input.organizationId,
            blobRef: entry.blobRef,
            name: entry.relativePath,
            kind: 'deliverable',
            sourceType: 'agent_run',
            sourceId: changeSetId,
            runId: item.processRunId,
            taskId: null,
            agentRunId: input.runId ?? null,
            createdBy: input.actorUser,
            metadataJson: JSON.stringify({
              storage: 'blob',
              change_set_id: changeSetId,
              relative_path: entry.relativePath,
              target_path: entry.targetPath,
              sha256: entry.sha256,
              size: entry.size,
              agent_id: input.agentId,
            }),
            createdAt,
          }).run()
        }
        tx.insert(changeSets).values({
          id: changeSetId,
          organizationId: input.organizationId,
          workspaceId: input.workspaceId,
          workItemId: input.workItemId,
          agentId: input.agentId,
          sessionId: input.sessionId ?? null,
          runId: input.runId ?? null,
          status: 'pending_review',
          summary: (input.summary || '').slice(0, MAX_SUMMARY_CHARS),
          manifestJson: JSON.stringify(manifest),
          sourceChangeSetId: pending?.id ?? null,
          collectedBy: input.actorUser,
          createdAt,
          updatedAt: createdAt,
        }).run()
        recordEvent(adapter, input.actorUser, '', 'change_set.collected', 'change_set', changeSetId, {
          work_item_id: input.workItemId,
          agent_id: input.agentId,
          run_id: input.runId ?? null,
          trigger: input.trigger,
          file_count: manifest.length,
          superseded_id: pending?.id ?? null,
        }, tx)
      })
    } catch (error) {
      if (String(error).includes('idx_change_sets_pending_item_agent')) {
        throw new HttpError(409, '该 Agent 已有待审核交付，请刷新后重试。')
      }
      throw error
    }
    return this.find(input.organizationId, changeSetId)
  }

  /** Editable change summary while the set awaits review. */
  updateSummary(organizationId: string, id: string, summary: string): ChangeSet {
    const row = this.find(organizationId, id)
    if (!row) throw new HttpError(404, '交付变更集不存在。')
    if (row.status !== 'pending_review') throw new HttpError(409, '只有待审核的交付可以编辑摘要。')
    const trimmed = summary.slice(0, MAX_SUMMARY_CHARS)
    const adapter = this.adapter(organizationId)
    this.db.transaction((tx) => {
      tx.update(changeSets).set({ summary: trimmed, updatedAt: nowIso() }).where(and(
        eq(changeSets.organizationId, organizationId),
        eq(changeSets.id, id),
      )).run()
      recordEvent(adapter, '', '', 'change_set.summary_updated', 'change_set', id, { length: trimmed.length }, tx)
    })
    return this.find(organizationId, id)!
  }

  /** Proposed bytes come from the immutable snapshot; the base variant reads
   * the live Team Workspace file the manifest was collected against. */
  async readFile(organizationId: string, id: string, fileId: string, variant: 'proposed' | 'base'): Promise<{ entry: ChangeSetManifestEntry; data: Buffer } | null> {
    const row = this.find(organizationId, id)
    if (!row) return null
    const entry = parseManifest(row.manifestJson).find((item) => item.id === fileId)
    if (!entry) return null
    if (variant === 'proposed') {
      if (entry.change === 'delete' || !entry.blobRef) throw new HttpError(409, '删除变更没有新版本内容。')
      const data = await this.blobsBackend.get(entry.blobRef)
      if (!data || sha256Buffer(data) !== entry.sha256) {
        throw new HttpError(409, '交付快照缺失或校验失败，请重新收集。')
      }
      return { entry, data }
    }
    if (entry.baseSha256 == null) throw new HttpError(409, '新增文件没有基线版本。')
    const target = changeTarget(workspaceDir(row.workspaceId), entry.targetPath)
    if (!existsSync(target)) throw new HttpError(409, '基线文件已变化，无法生成对比。')
    const data = readFileSync(target)
    if (sha256Buffer(data) !== entry.baseSha256) {
      throw new HttpError(409, '基线文件已变化，无法生成对比。')
    }
    return { entry, data }
  }

  private acquireWriteLease(organizationId: string, workspaceId: string, runId: string, workerId: string): void {
    try {
      this.leases.acquire({
        organizationId,
        workspaceId,
        runId,
        workerId,
        leaseType: 'write',
        expiresAt: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, 'Workspace 正在被 Agent Run 或其他合并占用，请稍后重试。')
    }
  }

  /** Publish a pending change set into the Team Workspace. File-first with
   * byte restore on DB failure, mirroring the memory-proposal convention. */
  async merge(input: {
    organizationId: string
    id: string
    reviewerUserId: number | null
    reviewerUsername: string
    reason?: string
  }): Promise<ChangeSet> {
    const row = this.find(input.organizationId, input.id)
    if (!row) throw new HttpError(404, '交付变更集不存在。')
    if (row.status !== 'pending_review') throw new HttpError(409, '只有待审核的交付可以合入。')
    this.requireWorkItem(input.organizationId, row.workItemId)
    const manifest = parseManifest(row.manifestJson)
    const teamRoot = workspaceDir(row.workspaceId)
    const adapter = this.adapter(input.organizationId)
    const leaseRunId = `changeset-merge:${row.id}`
    this.acquireWriteLease(input.organizationId, row.workspaceId, leaseRunId, `hub:${input.reviewerUsername}`)

    const applied: Array<{ entry: ChangeSetManifestEntry; previousSha256: string | null; backupBlobRef: string | null }> = []
    try {
      // Conflict check before any write: every target must still match the
      // base captured at collect time (existence must match too).
      const targets = new Map<string, string | null>()
      for (const entry of manifest) {
        const target = changeTarget(teamRoot, entry.targetPath)
        const current = existsSync(target) ? sha256Buffer(readFileSync(target)) : null
        targets.set(entry.id, current)
        if (current !== entry.baseSha256) {
          throw new HttpError(409, `交付目标 ${entry.targetPath} 在收集后已发生变化，请重新收集后再合入。`)
        }
      }

      // Pre-fetch the immutable snapshot bytes and back up current files.
      const proposedBytes = new Map<string, Buffer>()
      for (const entry of manifest) {
        if (entry.change === 'delete') continue
        if (!entry.blobRef) throw new HttpError(409, `交付快照缺失：${entry.relativePath}，请重新收集。`)
        const data = await this.blobsBackend.get(entry.blobRef)
        if (!data || sha256Buffer(data) !== entry.sha256) {
          throw new HttpError(409, `交付快照缺失或校验失败：${entry.relativePath}，请重新收集。`)
        }
        proposedBytes.set(entry.id, data)
      }
      const backupBytes = new Map<string, Buffer>()
      for (const entry of manifest) {
        if (entry.change === 'add') continue
        const target = changeTarget(teamRoot, entry.targetPath)
        backupBytes.set(entry.id, readFileSync(target))
      }

      for (const entry of manifest) {
        const target = changeTarget(teamRoot, entry.targetPath)
        let backupBlobRef: string | null = null
        let previousSha256: string | null = null
        const backup = backupBytes.get(entry.id)
        if (backup) {
          const stored = await this.blobsBackend.put('deliverable', basename(entry.targetPath), backup)
          ensureBlob(adapter, stored as any)
          backupBlobRef = stored.ref
          previousSha256 = stored.sha256
        }
        if (entry.change === 'delete') {
          try { unlinkSync(target) } catch { /* conflict check already established absence/presence */ }
        } else {
          writeVerifiedFile(target, proposedBytes.get(entry.id)!, entry.sha256)
        }
        applied.push({ entry, previousSha256, backupBlobRef })
      }

      const mergeResult: ChangeSetMergeResultEntry[] = applied.map(({ entry, previousSha256, backupBlobRef }) => ({
        id: entry.id,
        relativePath: entry.relativePath,
        targetPath: entry.targetPath,
        change: entry.change,
        appliedSha256: entry.change === 'delete' ? null : entry.sha256,
        previousSha256,
        backupBlobRef,
      }))
      const mergedAt = nowIso()
      try {
        if (this.testHooks.failMergeCommit) throw new Error('merge commit failed (test hook)')
        this.db.transaction((tx) => {
          tx.update(changeSets).set({
            status: 'merged',
            reviewedByUserId: input.reviewerUserId,
            reviewedBy: input.reviewerUsername,
            reviewedAt: mergedAt,
            reviewReason: (input.reason || '').slice(0, MAX_SUMMARY_CHARS),
            mergedByUserId: input.reviewerUserId,
            mergedBy: input.reviewerUsername,
            mergedAt,
            mergeResultJson: JSON.stringify(mergeResult),
            updatedAt: mergedAt,
          }).where(and(
            eq(changeSets.organizationId, input.organizationId),
            eq(changeSets.id, row.id),
            eq(changeSets.status, 'pending_review'),
          )).run()
          recordEvent(adapter, input.reviewerUsername, '', 'change_set.merged', 'change_set', row.id, {
            work_item_id: row.workItemId,
            agent_id: row.agentId,
            file_count: mergeResult.length,
            paths: mergeResult.map((result) => result.targetPath),
            lease_run_id: leaseRunId,
          }, tx)
        })
      } catch (error) {
        // Restore the workspace to pre-merge bytes so disk matches the still-
        // pending row, then surface the failure.
        for (const { entry, previousSha256, backupBlobRef } of applied) {
        const target = changeTarget(teamRoot, entry.targetPath)
          if (entry.change !== 'add' && backupBlobRef && previousSha256) {
            const backup = await this.blobsBackend.get(backupBlobRef)
            if (backup) writeVerifiedFile(target, backup, previousSha256)
          } else {
            try { unlinkSync(target) } catch { /* already absent */ }
          }
        }
        throw error
      }
      try {
        const copyRoot = agentTaskSpaceDir(row.workspaceId, row.workItemId, row.agentId).root
        updateWorkingCopyBaseline(copyRoot, Object.fromEntries(manifest.map((entry) => [
          entry.relativePath,
          entry.change === 'delete' ? null : { sha256: entry.sha256, size: entry.size },
        ])))
      } catch (error) {
        recordEvent(adapter, input.reviewerUsername, '', 'working_copy.baseline_update_failed', 'change_set', row.id, { error: String(error) })
      }
      return this.find(input.organizationId, row.id)!
    } finally {
      this.leases.releaseForRun(input.organizationId, leaseRunId)
    }
  }

  /** Reject a pending set and feed the reason back to the work-item channel;
   * groupContextFor materializes it into history.md for the agent's next run. */
  reject(input: {
    organizationId: string
    id: string
    reviewerUserId: number | null
    reviewerUsername: string
    reason: string
  }): { row: ChangeSet; messageId: string } {
    const row = this.find(input.organizationId, input.id)
    if (!row) throw new HttpError(404, '交付变更集不存在。')
    if (row.status !== 'pending_review') throw new HttpError(409, '只有待审核的交付可以打回。')
    const item = this.requireWorkItem(input.organizationId, row.workItemId)
    const adapter = this.adapter(input.organizationId)
    const rejectedAt = nowIso()
    const messageId = newId()
    this.db.transaction((tx) => {
      const updated = tx.update(changeSets).set({
        status: 'rejected',
        reviewedByUserId: input.reviewerUserId,
        reviewedBy: input.reviewerUsername,
        reviewedAt: rejectedAt,
        reviewReason: input.reason.slice(0, MAX_SUMMARY_CHARS),
        updatedAt: rejectedAt,
      }).where(and(
        eq(changeSets.organizationId, input.organizationId),
        eq(changeSets.id, row.id),
        eq(changeSets.status, 'pending_review'),
      )).run()
      if (Number(updated.changes) !== 1) throw new HttpError(409, '交付已被审查，请刷新后重试。')
      tx.insert(workItemMessages).values({
        id: messageId,
        organizationId: input.organizationId,
        runId: item.processRunId,
        senderType: 'system',
        senderId: input.reviewerUsername,
        body: `工作区变更审查未通过（变更集 ${row.id.slice(0, 8)}）：${input.reason}\n请 Agent 直接在 /workspace 修改后重新提交。`,
        threadKey: 'general',
        replyToMessageId: null,
        metadataJson: JSON.stringify({
          event: 'change_set_rejected',
          change_set_id: row.id,
          agent_id: row.agentId,
          reviewer: input.reviewerUsername,
        }),
        createdAt: rejectedAt,
      }).run()
      recordEvent(adapter, input.reviewerUsername, '', 'change_set.rejected', 'change_set', row.id, {
        work_item_id: row.workItemId,
        agent_id: row.agentId,
        reason: input.reason.slice(0, 500),
        message_id: messageId,
      }, tx)
    })
    return { row: this.find(input.organizationId, row.id)!, messageId }
  }

  /** Undo an applied merge: restore pre-merge bytes, remove added files. If
   * the DB commit fails, forward-restore from the immutable manifest so disk
   * keeps matching the still-merged row. */
  async rollback(input: {
    organizationId: string
    id: string
    actorUserId: number | null
    actorUsername: string
    reason: string
  }): Promise<ChangeSet> {
    const row = this.find(input.organizationId, input.id)
    if (!row) throw new HttpError(404, '交付变更集不存在。')
    if (row.status !== 'merged') throw new HttpError(409, '只能回滚已合入的交付。')
    const manifest = parseManifest(row.manifestJson)
    const mergeResult = parseMergeResult(row.mergeResultJson)
    const teamRoot = workspaceDir(row.workspaceId)
    const adapter = this.adapter(input.organizationId)
    const leaseRunId = `changeset-rollback:${row.id}`
    this.acquireWriteLease(input.organizationId, row.workspaceId, leaseRunId, `hub:${input.actorUsername}`)

    const manifestById = new Map(manifest.map((entry) => [entry.id, entry]))
    try {
      // Conflict check + backup pre-fetch before touching any file.
      const restoreBytes = new Map<string, Buffer | null>()
      const proposedBytes = new Map<string, Buffer>()
      for (const result of mergeResult) {
        const target = changeTarget(teamRoot, result.targetPath)
        const current = existsSync(target) ? sha256Buffer(readFileSync(target)) : null
        if (current !== result.appliedSha256) {
          throw new HttpError(409, `合入后 ${result.targetPath} 已被修改，为避免覆盖他人改动请手动处理。`)
        }
        if (result.change !== 'add') {
          if (!result.backupBlobRef || !result.previousSha256) {
            throw new HttpError(422, `缺少 ${result.targetPath} 的合并前备份，无法回滚。`)
          }
          const backup = await this.blobsBackend.get(result.backupBlobRef)
          if (!backup || sha256Buffer(backup) !== result.previousSha256) {
            throw new HttpError(422, ` ${result.targetPath} 的合并前备份缺失或校验失败，无法回滚。`)
          }
          restoreBytes.set(result.id, backup)
        } else {
          restoreBytes.set(result.id, null)
        }
        const entry = manifestById.get(result.id)
        if (entry?.blobRef) {
          const proposed = await this.blobsBackend.get(entry.blobRef)
          if (proposed) proposedBytes.set(result.id, proposed)
        }
      }

      for (const result of mergeResult) {
        const target = changeTarget(teamRoot, result.targetPath)
        const restore = restoreBytes.get(result.id)
        if (restore) {
          writeVerifiedFile(target, restore, result.previousSha256!)
        } else {
          try { unlinkSync(target) } catch { /* already absent */ }
        }
      }

      const rolledBackAt = nowIso()
      try {
        if (this.testHooks.failRollbackCommit) throw new Error('rollback commit failed (test hook)')
        this.db.transaction((tx) => {
          tx.update(changeSets).set({
            status: 'rolled_back',
            rolledBackByUserId: input.actorUserId,
            rolledBackBy: input.actorUsername,
            rolledBackAt,
            rollbackReason: input.reason.slice(0, MAX_SUMMARY_CHARS),
            updatedAt: rolledBackAt,
          }).where(and(
            eq(changeSets.organizationId, input.organizationId),
            eq(changeSets.id, row.id),
            eq(changeSets.status, 'merged'),
          )).run()
          recordEvent(adapter, input.actorUsername, '', 'change_set.rolled_back', 'change_set', row.id, {
            work_item_id: row.workItemId,
            agent_id: row.agentId,
            reason: input.reason.slice(0, 500),
            lease_run_id: leaseRunId,
          }, tx)
        })
      } catch (error) {
        // Forward-restore: put the merged bytes back so the workspace matches
        // the still-merged row, then surface the failure.
        for (const result of mergeResult) {
          const target = changeTarget(teamRoot, result.targetPath)
          if (result.change === 'delete') {
            try { unlinkSync(target) } catch { /* already absent */ }
            continue
          }
          const proposed = proposedBytes.get(result.id)
          if (proposed && result.appliedSha256) writeVerifiedFile(target, proposed, result.appliedSha256)
        }
        throw error
      }
      try {
        const copyRoot = agentTaskSpaceDir(row.workspaceId, row.workItemId, row.agentId).root
        const restoreUpdates: Record<string, { sha256: string; size: number } | null> = {}
        for (const result of mergeResult) {
          const entry = manifestById.get(result.id)
          const restored = restoreBytes.get(result.id)
          restoreUpdates[result.relativePath] = result.change === 'add'
            ? null
            : { sha256: result.previousSha256!, size: restored?.length ?? entry?.size ?? 0 }
        }
        updateWorkingCopyBaseline(copyRoot, restoreUpdates)
      } catch (error) {
        recordEvent(adapter, input.actorUsername, '', 'working_copy.baseline_update_failed', 'change_set', row.id, { error: String(error) })
      }
      return this.find(input.organizationId, row.id)!
    } finally {
      this.leases.releaseForRun(input.organizationId, leaseRunId)
    }
  }
}

/** Fire-and-forget collect for the SSE run-completion hook: never throws,
 * broadcasts and notifies on success, audits failures. The agent itself is
 * the collector, so actorUser comes from agentName. */
export async function collectChangeSetAfterRun(input: Omit<CollectChangeSetInput, 'actorUser' | 'trigger'> & { agentName: string }): Promise<void> {
  try {
    const created = await new ChangeSetService().collect({ ...input, actorUser: input.agentName, trigger: 'auto' })
    if (created) {
      await wsHub.broadcastGlobal(input.organizationId, {
        type: 'change_set.collected',
        change_set_id: created.id,
        work_item_id: created.workItemId,
        run_id: created.runId,
        workspace_id: created.workspaceId,
      })
      notifyChangeSetEvent(created, input.organizationId, 'pending')
    }
  } catch (error) {
    try {
      recordEvent(new HubDatabaseAdapter(getDatabase(), input.organizationId), input.agentName, '', 'change_set.collect_failed', 'change_set', `${input.workItemId}:${input.agentId}`, {
        work_item_id: input.workItemId,
        agent_id: input.agentId,
        run_id: input.runId ?? null,
        error: String((error as Error)?.message || error).slice(0, 500),
      })
    } catch { /* the hook must never throw into the SSE stream */ }
  }
}
