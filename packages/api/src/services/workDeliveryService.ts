import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, relative } from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { artifacts, getDatabase, HttpError, teamRoomMessages, teamRooms, teamRoomWorkItems, workItems, type DrizzleDB } from '@synbeat/core'
import { roomWorkspaceId } from './conversationWorkspaceBindings.js'
import { appendRoomEvent } from './roomEventService.js'
import { getBlobBackend } from '../storage/blobStore.js'
import { workspaceDir } from '../workspacePaths.js'
import { resolveWorkspacePath } from '../routes/workspace.js'
import { wsHub } from '../ws/hub.js'

export function deliveryRelativePath(input: string): string {
  const parts = input.replace(/\\/g, '/').split('/')
  if (input.length > 1000 || parts.length > 40 || parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f:*?"<>|]/.test(part))) throw new HttpError(422, '交付文件的相对路径无效。')
  return parts.join('/')
}

export function availableRoomFilePath(directory: string, requested: string) {
  const original = resolveWorkspacePath(directory, requested)
  const extension = extname(original)
  const stem = extension ? original.slice(0, -extension.length) : original
  let target = original
  for (let copy = 2; existsSync(target); copy += 1) {
    target = `${stem}-${copy}${extension}`
  }
  return target
}

type RoomFiles = Record<string, { workspace_id: string; path: string }>;

/** Serialize the destination selection, exclusive write and artifact receipt. */
export function saveRoomArtifactFile(room: typeof teamRooms.$inferSelect, artifactId: string, bytes: Buffer, targetPath?: string) {
  const db = getDatabase(), workspaceId = roomWorkspaceId(room), root = workspaceDir(workspaceId);
  let createdPath: string | undefined;
  try {
    return db.transaction(tx => {
      const currentRoom = tx.select().from(teamRooms).where(and(eq(teamRooms.id, room.id), eq(teamRooms.organizationId, room.organizationId))).get();
      if (!currentRoom || currentRoom.status !== 'active' || roomWorkspaceId(currentRoom) !== workspaceId) throw new HttpError(409, '群文件空间已变化，请重试。');
      const artifact = tx.select().from(artifacts).where(and(eq(artifacts.id, artifactId), eq(artifacts.organizationId, room.organizationId))).get();
      if (!artifact) throw new HttpError(404, '产物不存在。');
      const metadata = JSON.parse(artifact.metadataJson || '{}'), files: RoomFiles = metadata.room_files || {};
      const saved = files[room.id];
      if (!targetPath && saved?.workspace_id === workspaceId && saved.path) return { path: saved.path, created: false };
      const requested = targetPath || `shared/${basename(deliveryRelativePath(artifact.name))}`;
      let target: string;
      for (;;) {
        target = availableRoomFilePath(root, requested);
        mkdirSync(dirname(target), { recursive: true });
        let file: number;
        try { file = openSync(target, 'wx'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          continue;
        }
        createdPath = target;
        try { writeFileSync(file, bytes); } finally { closeSync(file); }
        break;
      }
      const path = relative(root, target).replace(/\\/g, '/');
      tx.update(artifacts).set({ metadataJson: JSON.stringify({ ...metadata, room_files: { ...files, [room.id]: { workspace_id: workspaceId, path } } }) })
        .where(eq(artifacts.id, artifactId)).run();
      return { path, created: true };
    }, { behavior: 'immediate' });
  } catch (error) {
    if (createdPath) { try { unlinkSync(createdPath); } catch { /* Preserve the original publication error. */ } }
    throw error;
  }
}

const deliveryBody = (text: string, count: number, pending: boolean) =>
  text + (count ? `\n${count} 个成果文件已保存到群文件。` : '') + (pending ? '\n部分成果尚未同步到群文件，可在工作成果中重试。' : '');

export function updateWorkDeliveryNotice(room: typeof teamRooms.$inferSelect, taskId: string) {
  const db = getDatabase(), workspaceId = roomWorkspaceId(room);
  return db.transaction(tx => {
    const notice = tx.select().from(teamRoomMessages).where(and(
      eq(teamRoomMessages.organizationId, room.organizationId), eq(teamRoomMessages.roomId, room.id),
      eq(teamRoomMessages.senderType, 'system'),
      sql`json_extract(${teamRoomMessages.metadataJson}, '$.event') = 'work_delivered'`,
      sql`json_extract(${teamRoomMessages.metadataJson}, '$.task_id') = ${taskId}`,
      sql`json_extract(${teamRoomMessages.metadataJson}, '$.workspace_id') = ${workspaceId}`,
    )).get();
    if (!notice) return false;
    const metadata = JSON.parse(notice.metadataJson);
    if (!metadata.publication_errors?.length) return false;
    const files = tx.select().from(artifacts).where(and(eq(artifacts.organizationId, room.organizationId), eq(artifacts.taskId, taskId))).all();
    const attachments = files.flatMap(artifact => {
      const info = JSON.parse(artifact.metadataJson || '{}');
      const file = (info.room_files as RoomFiles | undefined)?.[room.id];
      return file?.workspace_id === workspaceId ? [{ name: basename(file.path), path: file.path, size: info.size || 0, type: 'application/octet-stream' }] : [];
    });
    const pending = attachments.length < files.length;
    const text = notice.body.replace(/\n部分成果尚未同步到群文件，可在工作成果中重试。$/, '').replace(/\n\d+ 个成果文件已保存到群文件。$/, '');
    tx.update(teamRoomMessages).set({ body: deliveryBody(text, attachments.length, pending),
      metadataJson: JSON.stringify({ ...metadata, attachments, publication_errors: pending ? metadata.publication_errors : [] }) }).where(eq(teamRoomMessages.id, notice.id)).run();
    return true;
  }, { behavior: 'immediate' });
}

function linkedRooms(db: Pick<DrizzleDB, 'select'>, organizationId: string, runId: string) {
  return db.select({ room: teamRooms, work: workItems }).from(workItems)
    .innerJoin(teamRoomWorkItems, and(eq(teamRoomWorkItems.organizationId, organizationId), eq(teamRoomWorkItems.workItemId, workItems.id)))
    .innerJoin(teamRooms, and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, teamRoomWorkItems.roomId)))
    .where(and(eq(workItems.organizationId, organizationId), eq(workItems.processRunId, runId), eq(teamRooms.status, 'active'))).all()
}

export function appendWorkRoomEvent(db: Pick<DrizzleDB, 'select' | 'insert' | 'update'>, organizationId: string, runId: string, actor: string, event: string, text: string, taskId: string) {
  for (const { room, work } of linkedRooms(db, organizationId, runId)) appendRoomEvent(db, organizationId, room.id, actor, `${actor} ${text}工作「${work.title}」`, { event, work_item_id: work.id, task_id: taskId })
}

/** Delivery grants publication to its linked rooms, not access to other private files. */
export async function publishWorkDelivery(organizationId: string, runId: string, taskId: string, actor: string, note: string, roomReply?: Pick<typeof teamRoomMessages.$inferSelect, 'id' | 'roomId' | 'body'> | null) {
  const db = getDatabase(), links = linkedRooms(db, organizationId, runId)
  if (!links.length) return []
  const errors: string[] = []
  const rows = db.select().from(artifacts).where(and(eq(artifacts.organizationId, organizationId), eq(artifacts.taskId, taskId))).all()
  const snapshots = await Promise.all(rows.map(async artifact => {
    try {
      const metadata = JSON.parse(artifact.metadataJson || '{}')
      const bytes = artifact.blobRef.startsWith('workspace/')
        ? await readFile(resolveWorkspacePath(workspaceDir(String(metadata.workspace_id)), String(metadata.workspace_path)))
        : await getBlobBackend().get(artifact.blobRef)
      if (!bytes) throw new HttpError(409, `成果「${artifact.name}」暂时无法读取。`)
      if (metadata.sha256 && createHash('sha256').update(bytes).digest('hex') !== metadata.sha256) throw new HttpError(409, `成果「${artifact.name}」已变化，请重新提交。`)
      return { artifact, bytes, name: basename(deliveryRelativePath(artifact.name)) }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : `成果「${artifact.name}」同步失败。`)
      return null
    }
  }))
  const snapshotErrors = [...errors]
  for (const { room, work } of links) {
    const workspaceId = roomWorkspaceId(room)
    const attachments: Array<{ name: string; path: string; size: number; type: string }> = []
    const roomErrors = [...snapshotErrors]
    for (const snapshot of snapshots) {
      if (!snapshot) continue
      const { artifact, bytes, name } = snapshot
      try {
        const { path } = saveRoomArtifactFile(room, artifact.id, bytes)
        attachments.push({ name: basename(path), path, size: bytes.length, type: 'application/octet-stream' })
      } catch (error) { roomErrors.push(error instanceof Error ? error.message : `成果「${name}」同步失败。`) }
    }
    db.transaction(tx => {
      const existing = tx.select({ id: teamRoomMessages.id }).from(teamRoomMessages).where(and(
        eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, room.id),
        eq(teamRoomMessages.senderType, 'system'),
        sql`json_extract(${teamRoomMessages.metadataJson}, '$.event') = 'work_delivered'`,
        sql`json_extract(${teamRoomMessages.metadataJson}, '$.task_id') = ${taskId}`,
      )).limit(1).get()
      if (!existing) {
        // The assigned Agent already published this result in its source room.
        // Keep notes for human deliveries and rooms that did not receive the reply.
        const alreadyReplied = roomReply?.roomId === room.id && roomReply.body.replace(/\r\n?/g, '\n').trim() === note.replace(/\r\n?/g, '\n').trim()
        const summary = alreadyReplied ? '' : note.trim()
        const text = `${actor} 交付了工作「${work.title}」${summary ? `\n${summary}` : ''}`
        appendRoomEvent(tx, organizationId, room.id, actor, deliveryBody(text, attachments.length, Boolean(roomErrors.length)), { event: 'work_delivered', work_item_id: work.id, task_id: taskId, workspace_id: workspaceId, source_message_id: alreadyReplied ? roomReply.id : undefined, attachments, publication_errors: roomErrors })
      }
    }, { behavior: 'immediate' })
    updateWorkDeliveryNotice(room, taskId)
    await wsHub.broadcastGlobal(organizationId, { type: 'team.room.message', room_id: room.id, sender_type: 'system' })
    if (attachments.length) await wsHub.broadcastGlobal(organizationId, { type: 'team.room.file', room_id: room.id })
    errors.push(...roomErrors.filter(error => !errors.includes(error)))
  }
  return errors
}
