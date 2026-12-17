/**
 * Change-set routes — detail / summary / file bytes / review / rollback for
 * Agent Working Copy deliveries. List and collect live under the work-item
 * router; these address a change set by its own id.
 */

import { Hono } from 'hono'
import { agents, getDatabase, HttpError, pipelineRuns, workItems, type ChangeSet } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import type { AuthUserRow } from '@synbeat/core'
import { authorizeWorkspace, organizationIdForUser, requireRunPermission, requireUser } from '../middleware/auth.js'
import { ChangeSetService, type ChangeSetManifestEntry, type ChangeSetMergeResultEntry } from '../services/changeSetService.js'
import { emitRunEvent, wsHub } from '../ws/hub.js'
import { notifyChangeSetEvent } from '../notifications.js'
import { releaseIdleSandboxWriters } from '../services/sandboxProviderFactory.js'

const router = new Hono()

function changeSetService(): ChangeSetService {
  return new ChangeSetService()
}

function agentName(organizationId: string, agentId: string): string | null {
  return getDatabase().select({ name: agents.name }).from(agents).where(and(
    eq(agents.organizationId, organizationId),
    eq(agents.id, agentId),
  )).get()?.name ?? null
}

export function changeSetJson(organizationId: string, row: ChangeSet) {
  let manifest: ChangeSetManifestEntry[] = []
  let mergeResult: ChangeSetMergeResultEntry[] = []
  try { manifest = JSON.parse(row.manifestJson || '[]') } catch { manifest = [] }
  try { mergeResult = JSON.parse(row.mergeResultJson || '[]') } catch { mergeResult = [] }
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    work_item_id: row.workItemId,
    agent_id: row.agentId,
    agent_name: agentName(organizationId, row.agentId),
    session_id: row.sessionId,
    run_id: row.runId,
    status: row.status,
    summary: row.summary,
    manifest,
    source_change_set_id: row.sourceChangeSetId,
    collected_by: row.collectedBy,
    reviewed_by: row.reviewedBy,
    reviewed_at: row.reviewedAt,
    review_reason: row.reviewReason,
    merged_by: row.mergedBy,
    merged_at: row.mergedAt,
    merge_result: mergeResult,
    rolled_back_by: row.rolledBackBy,
    rolled_back_at: row.rolledBackAt,
    rollback_reason: row.rollbackReason,
    file_count: manifest.length,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

/** Delivery review needs Workspace write authority, or the work item creator. */
export function requireChangeSetReviewPermission(user: AuthUserRow, workspaceId: string, item: { creatorUserId: number | null; creator: string }): void {
  const authorization = authorizeWorkspace(user, workspaceId)
  if (authorization && (authorization.permission === 'write' || authorization.permission === 'manage')) return
  if (item.creatorUserId === user.id || item.creator === user.username) return
  throw new HttpError(403, '需要 Workspace 写入权限，或为该工作的创建者。')
}

function requireChangeSet(c: any): { row: ChangeSet; item: ReturnType<typeof loadWorkItem> } {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const row = changeSetService().find(organizationId, c.req.param('id'))
  if (!row) throw new HttpError(404, '交付变更集不存在。')
  const item = loadWorkItem(organizationId, row.workItemId)
  requireRunPermission(user, item.processRunId)
  return { row, item }
}

function loadWorkItem(organizationId: string, workItemId: string) {
  const item = getDatabase().select().from(workItems).where(and(
    eq(workItems.organizationId, organizationId),
    eq(workItems.id, workItemId),
  )).get()
  if (!item) throw new HttpError(404, 'Work Item 不存在。')
  return item
}

async function broadcastChangeSetEvent(organizationId: string, row: ChangeSet, type: string, extra: Record<string, unknown> = {}): Promise<void> {
  const item = loadWorkItem(organizationId, row.workItemId)
  await wsHub.broadcastGlobal(organizationId, {
    type,
    change_set_id: row.id,
    work_item_id: row.workItemId,
    run_id: item.processRunId,
    workspace_id: row.workspaceId,
    status: row.status,
    ...extra,
  })
}

/** Channel-visible system note for rejections and rollbacks; also enters the
 * agent's next history.md through the work-item message materializer. */
async function postSystemChannelNote(organizationId: string, row: ChangeSet, processRunId: string, sender: string, body: string): Promise<void> {
  const run = getDatabase().select().from(pipelineRuns).where(and(
    eq(pipelineRuns.organizationId, organizationId),
    eq(pipelineRuns.id, processRunId),
  )).get()
  if (run) await emitRunEvent(organizationId, run, 'work_item.message', { sender_type: 'system', sender_id: sender, thread_key: 'general', body: body.slice(0, 200) })
}

router.get('/:id', (c) => {
  const { row } = requireChangeSet(c)
  const organizationId = organizationIdForUser(requireUser(c))
  return c.json(changeSetJson(organizationId, row))
})

router.patch('/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const { row, item } = requireChangeSet(c)
  requireChangeSetReviewPermission(user, row.workspaceId, item)
  const body = await c.req.json<{ summary?: string }>().catch((): { summary?: string } => ({}))
  const updated = changeSetService().updateSummary(organizationId, row.id, String(body.summary ?? ''))
  return c.json(changeSetJson(organizationId, updated))
})

router.get('/:id/files/:fileId', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const { row } = requireChangeSet(c)
  const variant = c.req.query('variant') === 'base' ? 'base' : 'proposed'
  const file = await changeSetService().readFile(organizationId, row.id, c.req.param('fileId'), variant)
  if (!file) throw new HttpError(404, '交付文件不存在。')
  const filename = file.entry.relativePath.split('/').pop() || 'deliverable.bin'
  return new Response(new Uint8Array(file.data), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    },
  })
})

router.post('/:id/review', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const { row, item } = requireChangeSet(c)
  requireChangeSetReviewPermission(user, row.workspaceId, item)
  const body = await c.req.json<{ decision?: string; reason?: string }>().catch((): { decision?: string; reason?: string } => ({}))
  const decision = String(body.decision || '')
  const reason = String(body.reason || '').trim()

  if (decision === 'approve') {
    await releaseIdleSandboxWriters(organizationId, row.workspaceId)
    const merged = await changeSetService().merge({
      organizationId,
      id: row.id,
      reviewerUserId: user.id,
      reviewerUsername: user.username,
      reason: reason || undefined,
    })
    await broadcastChangeSetEvent(organizationId, merged, 'change_set.merged')
    notifyChangeSetEvent(merged, organizationId, 'merged')
    return c.json(changeSetJson(organizationId, merged))
  }

  if (decision === 'reject') {
    if (!reason) throw new HttpError(422, '打回交付需要填写理由。')
    const { row: rejected, messageId } = changeSetService().reject({
      organizationId,
      id: row.id,
      reviewerUserId: user.id,
      reviewerUsername: user.username,
      reason,
    })
    await broadcastChangeSetEvent(organizationId, rejected, 'change_set.rejected', { message_id: messageId })
    await postSystemChannelNote(organizationId, rejected, item.processRunId, user.username, `交付被打回：${reason}`)
    return c.json(changeSetJson(organizationId, rejected))
  }

  throw new HttpError(422, "decision 必须是 'approve' 或 'reject'。")
})

router.post('/:id/rollback', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const { row, item } = requireChangeSet(c)
  requireChangeSetReviewPermission(user, row.workspaceId, item)
  const body = await c.req.json<{ reason?: string }>().catch((): { reason?: string } => ({}))
  const reason = String(body.reason || '').trim()
  if (!reason) throw new HttpError(422, '回滚已合入交付需要填写理由。')

  await releaseIdleSandboxWriters(organizationId, row.workspaceId)
  const rolledBack = await changeSetService().rollback({
    organizationId,
    id: row.id,
    actorUserId: user.id,
    actorUsername: user.username,
    reason,
  })
  await broadcastChangeSetEvent(organizationId, rolledBack, 'change_set.rolled_back')
  await postSystemChannelNote(organizationId, rolledBack, item.processRunId, user.username, `已回滚一次交付合入：${reason}`)
  return c.json(changeSetJson(organizationId, rolledBack))
})

export default router
