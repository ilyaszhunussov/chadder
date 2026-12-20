// Files in conversations (FR-16): photos and files up to 20 MB both ways, stored in
// PostgreSQL (storage.files: postgres). Downloads never let a file run in the browser.
import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import type { Db } from './db/client.js'
import { attachments, conversations, messages } from './db/schema.js'
import { visibleToVisitor } from './visibility.js'

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 10

/** Images shown inline. Everything else is served as a download, never rendered. */
const INLINE_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

export interface AttachmentView {
  id: string
  filename: string
  mimeType: string
  size: number
}

export function isInlineImage(mimeType: string): boolean {
  return INLINE_IMAGES.has(mimeType)
}

/** Keeps a readable name, drops paths and control characters. */
export function cleanFilename(name: string | undefined, fallback = 'file'): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim().slice(0, 200)
  return cleaned || fallback
}

export function cleanMimeType(mimeType: string | undefined): string {
  return mimeType && /^[a-z]+\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType.toLowerCase() : 'application/octet-stream'
}

export async function saveAttachment(
  db: Db,
  input: {
    filename: string
    mimeType: string
    data: Buffer
    uploadedByVisitorId?: string
    messageId?: string
  },
): Promise<AttachmentView> {
  const [row] = await db
    .insert(attachments)
    .values({
      filename: input.filename,
      mimeType: input.mimeType,
      size: input.data.length,
      data: input.data,
      uploadedByVisitorId: input.uploadedByVisitorId ?? null,
      messageId: input.messageId ?? null,
    })
    .returning({
      id: attachments.id,
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      size: attachments.size,
    })
  return row!
}

/** Attachments of several messages, without file contents. */
export async function attachmentsOf(db: Db, messageIds: string[]): Promise<Map<string, AttachmentView[]>> {
  const byMessage = new Map<string, AttachmentView[]>()
  if (messageIds.length === 0) return byMessage
  const rows = await db
    .select({
      id: attachments.id,
      messageId: attachments.messageId,
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      size: attachments.size,
    })
    .from(attachments)
    .where(inArray(attachments.messageId, messageIds))
    .orderBy(attachments.createdAt, attachments.id)
  for (const { messageId, ...view } of rows) {
    const list = byMessage.get(messageId!) ?? []
    list.push(view)
    byMessage.set(messageId!, list)
  }
  return byMessage
}

/** Files of one message with their contents, for sending to Telegram. */
export async function filesOf(db: Db, messageId: string) {
  return db
    .select({
      id: attachments.id,
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      size: attachments.size,
      data: attachments.data,
    })
    .from(attachments)
    .where(eq(attachments.messageId, messageId))
    .orderBy(attachments.createdAt, attachments.id)
}

export class AttachmentError extends Error {}

/** Links uploads to a message; every id must be the visitor's own, not yet used upload. */
export async function linkVisitorUploads(
  tx: Pick<Db, 'select' | 'update'>,
  visitorId: string,
  messageId: string,
  attachmentIds: string[],
): Promise<void> {
  if (attachmentIds.length === 0) return
  const unique = [...new Set(attachmentIds)]
  const owned = await tx
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        inArray(attachments.id, unique),
        eq(attachments.uploadedByVisitorId, visitorId),
        isNull(attachments.messageId),
      ),
    )
  if (owned.length !== unique.length) throw new AttachmentError('unknown or already used attachment')
  await tx.update(attachments).set({ messageId }).where(inArray(attachments.id, unique))
}

/** A file the visitor may download: their own upload, or a file in one of their conversations. */
export async function visitorFile(db: Db, visitorId: string, attachmentId: string) {
  const [row] = await db
    .select({
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      data: attachments.data,
      uploadedBy: attachments.uploadedByVisitorId,
      conversationVisitor: conversations.visitorId,
    })
    .from(attachments)
    .leftJoin(messages, eq(attachments.messageId, messages.id))
    .leftJoin(conversations, eq(messages.conversationId, conversations.id))
    // An upload not sent yet has no message; a file in an internal note is never the visitor's (FR-41).
    .where(and(eq(attachments.id, attachmentId), or(isNull(attachments.messageId), visibleToVisitor())))
  if (!row || (row.uploadedBy !== visitorId && row.conversationVisitor !== visitorId)) return undefined
  return row
}
