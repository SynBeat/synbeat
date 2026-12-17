import { getDatabase, notifications, users, workItems, type ChangeSet } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'

/** Notify the Work Item creator that an Agent delivery awaits review (or has
 * been merged). Deduplicated per change set like task assignments. */
export function notifyChangeSetEvent(changeSet: ChangeSet, organizationId: string, event: 'pending' | 'merged'): void {
  const db = getDatabase()
  const item = db.select({ creatorUserId: workItems.creatorUserId, creator: workItems.creator }).from(workItems).where(and(
    eq(workItems.organizationId, organizationId),
    eq(workItems.id, changeSet.workItemId),
  )).get()
  if (!item) return

  let recipientId: number | null = item.creatorUserId ?? null
  if (recipientId == null) {
    const recipient = db.select({ id: users.id }).from(users).where(and(
      eq(users.username, item.creator),
      eq(users.status, 'active'),
    )).get()
    recipientId = recipient?.id ?? null
  }
  if (recipientId == null) return

  const kind = event === 'pending' ? 'change_set_pending' : 'change_set_merged'
  const existing = db.select({ id: notifications.id }).from(notifications).where(and(
    eq(notifications.organizationId, organizationId),
    eq(notifications.userId, recipientId),
    eq(notifications.kind, kind),
    eq(notifications.sourceType, 'change_set'),
    eq(notifications.sourceId, changeSet.id),
  )).get()
  if (existing) return

  db.insert(notifications).values({
    id: nanoid(16),
    organizationId,
    userId: recipientId,
    kind,
    title: event === 'pending' ? 'Agent 交付待审核' : 'Agent 交付已合入',
    body: changeSet.summary.slice(0, 200) || `变更集 ${changeSet.id.slice(0, 8)}`,
    sourceType: 'change_set',
    sourceId: changeSet.id,
    metadataJson: JSON.stringify({ work_item_id: changeSet.workItemId, view: 'deliveries' }),
    readAt: null,
    createdAt: new Date().toISOString(),
  }).run()
}

/** Create one deduplicated inbox record for a human task assignee. */
export function notifyTaskAssignment(task: any, organizationId: string, kind: 'task_assigned' | 'task_rework' = 'task_assigned'): void {
  const username = String(task.to_user || task.toUser || '').trim()
  const agentId = String(task.to_agent || task.toAgent || '').trim()
  if (!username || agentId) return

  const db = getDatabase()
  const recipient = db.select({ id: users.id }).from(users).where(and(
    eq(users.username, username),
    eq(users.status, 'active'),
  )).get()
  if (!recipient) return

  const existing = db.select({ id: notifications.id }).from(notifications).where(and(
    eq(notifications.organizationId, organizationId),
    eq(notifications.userId, recipient.id),
    eq(notifications.kind, kind),
    eq(notifications.sourceType, 'task'),
    eq(notifications.sourceId, String(task.id)),
  )).get()
  if (existing) return

  db.insert(notifications).values({
    id: nanoid(16),
    organizationId,
    userId: recipient.id,
    kind,
    title: kind === 'task_rework' ? '任务需要返工' : '有新任务分派给你',
    body: String(task.message || task.hint || task.station_id || task.stationId || '请处理新的任务节点'),
    sourceType: 'task',
    sourceId: String(task.id),
    readAt: null,
    createdAt: new Date().toISOString(),
  }).run()
}

/** Notify selected human participants about a new task-channel message. */
export function notifyTaskMessage(
  task: any,
  organizationId: string,
  message: string,
  recipients: string[],
  senderUsername = '',
): void {
  const db = getDatabase()
  const usernames = [...new Set(recipients.map((value) => String(value || '').trim()))]
    .filter((username) => username && username !== senderUsername)

  for (const username of usernames) {
    const recipient = db.select({ id: users.id }).from(users).where(and(
      eq(users.username, username),
      eq(users.status, 'active'),
    )).get()
    if (!recipient) continue

    db.insert(notifications).values({
      id: nanoid(16),
      organizationId,
      userId: recipient.id,
      kind: 'task_message',
      title: '任务频道有新消息',
      body: `${String(task.message || task.hint || task.station_id || '任务频道')}：${message.slice(0, 500)}`,
      sourceType: 'task',
      sourceId: String(task.id),
      readAt: null,
      createdAt: new Date().toISOString(),
    }).run()
  }
}

/** Notify selected human participants about a cross-node work item message. */
export function notifyWorkItemMessage(
  runId: string,
  organizationId: string,
  message: string,
  recipients: string[],
  senderUsername = '',
  direct = false,
): void {
  const db = getDatabase()
  const usernames = [...new Set(recipients.map((value) => String(value || '').trim()))]
    .filter((username) => username && username !== senderUsername)
  // The web client resolves work_item notifications by work item id; falling
  // back to the run id would leave the notification click without a target.
  const workItem = db.select({ id: workItems.id }).from(workItems).where(and(
    eq(workItems.organizationId, organizationId),
    eq(workItems.processRunId, runId),
  )).get()
  for (const username of usernames) {
    const recipient = db.select({ id: users.id }).from(users).where(and(
      eq(users.username, username),
      eq(users.status, 'active'),
    )).get()
    if (!recipient) continue
    db.insert(notifications).values({
      id: nanoid(16),
      organizationId,
      userId: recipient.id,
      kind: 'work_item_message',
      // A two-person work item has one broadcast recipient too — differentiate
      // by the explicit direct flag, never by counting recipients.
      title: direct ? '收到一条私信' : '工作项频道有新消息',
      body: message.slice(0, 500),
      sourceType: 'work_item',
      sourceId: workItem?.id ?? runId,
      metadataJson: JSON.stringify({
        view: 'channel',
        channel_target: direct ? senderUsername : '',
      }),
      readAt: null,
      createdAt: new Date().toISOString(),
    }).run()
  }
}
