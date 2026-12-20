// Operator → visitor (FR-15). A message from an operator must never reach the wrong visitor:
// - a reply goes to the conversation of the replied message, looked up in dm_messages (the bot
//   records every message in the private chat that belongs to a conversation), never parsed
//   from its text;
// - a plain message goes to the active conversation, which only the operator's own actions set;
// - otherwise nothing is sent and the bot asks "Which chat is this for?" (pending_dms);
// - the conversation is checked again, under a row lock, at the moment the message is saved.
import { and, asc, eq, lt, ne, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { attachments, conversations, dmMessages, messages, operators, pendingDms, visitors } from '../db/schema.js'
import type { Operator } from './assignment.js'
import { visitorFirstName } from '../identity/visitor-name.js'

export interface OpenChat {
  id: string
  number: number
  visitorName: string
}

/** The operator's taken conversations, oldest number first. */
export async function myOpenChats(db: Db, operatorId: string): Promise<OpenChat[]> {
  const rows = await db
    .select({ id: conversations.id, number: conversations.number, attributes: visitors.attributes })
    .from(conversations)
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    // FR-36: conversations in topics mode are answered in their topic, never from the private chat.
    .where(
      and(eq(conversations.assigneeId, operatorId), eq(conversations.status, 'taken'), eq(conversations.deliveryMode, 'dm')),
    )
    .orderBy(asc(conversations.number))
  return rows.map((r) => ({ id: r.id, number: r.number, visitorName: visitorFirstName(r.attributes) }))
}

/**
 * Remembers that a message in a private chat belongs to a conversation (FR-15). The latest
 * record wins: with a new bot token, message ids in a private chat start over.
 */
export async function rememberDm(db: Db, tgChatId: number, tgMessageId: number, conversationId: string) {
  await db
    .insert(dmMessages)
    .values({ tgChatId, tgMessageId, conversationId })
    .onConflictDoUpdate({ target: [dmMessages.tgChatId, dmMessages.tgMessageId], set: { conversationId, createdAt: new Date() } })
}

export async function conversationOfDm(db: Db, tgChatId: number, tgMessageId: number) {
  const [row] = await db
    .select({ id: conversations.id, number: conversations.number })
    .from(dmMessages)
    .innerJoin(conversations, eq(dmMessages.conversationId, conversations.id))
    .where(and(eq(dmMessages.tgChatId, tgChatId), eq(dmMessages.tgMessageId, tgMessageId)))
  return row
}

export type TargetResult =
  | { ok: true; chat: OpenChat }
  | { ok: false; reason: 'not_yours'; number: number }
  | { ok: false; reason: 'unclear' | 'no_chats' }

export async function resolveTarget(
  db: Db,
  operator: Operator,
  tgChatId: number,
  replyToMessageId: number | undefined,
): Promise<TargetResult> {
  const chats = await myOpenChats(db, operator.id)
  if (replyToMessageId !== undefined) {
    const replied = await conversationOfDm(db, tgChatId, replyToMessageId)
    if (replied) {
      const chat = chats.find((c) => c.id === replied.id)
      return chat ? { ok: true, chat } : { ok: false, reason: 'not_yours', number: replied.number }
    }
    // A reply to something that belongs to no conversation: never guess.
    return chats.length === 0 ? { ok: false, reason: 'no_chats' } : { ok: false, reason: 'unclear' }
  }
  const active = chats.find((c) => c.id === operator.activeConversationId)
  if (active) return { ok: true, chat: active }
  return chats.length === 0 ? { ok: false, reason: 'no_chats' } : { ok: false, reason: 'unclear' }
}

export interface OperatorFile {
  filename: string
  mimeType: string
  data: Buffer
}

/**
 * Saves an operator's message, but only if at this moment the conversation is still taken by
 * this operator (FR-15). The row lock makes a concurrent release, assignment or finish either
 * wait for this message or win before it. Returns undefined when it was not saved.
 */
export async function saveOperatorMessage(
  db: Db,
  input: {
    conversationId: string
    operatorId: string
    text: string | null
    tgChatId: number
    tgMessageId: number
    file?: OperatorFile
    /** FR-15: the message map is for the private chat; messages in a visitor topic skip it (FR-40). */
    rememberDm?: boolean
  },
) {
  return db.transaction(async (tx) => {
    const [still] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(conversations.status, 'taken'),
          eq(conversations.assigneeId, input.operatorId),
        ),
      )
      .for('update')
    if (!still) return undefined

    const [message] = await tx
      .insert(messages)
      .values({
        conversationId: input.conversationId,
        authorType: 'operator',
        authorId: input.operatorId,
        text: input.text,
        tgMessageId: input.tgMessageId,
        deliveredToTgAt: new Date(),
      })
      .onConflictDoNothing()
      .returning()
    if (!message) {
      // FR-30: the update is handled again after a failure; this message is already saved.
      const [existing] = await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, input.conversationId),
            eq(messages.authorType, 'operator'),
            eq(messages.tgMessageId, input.tgMessageId),
          ),
        )
      const [file] = await tx
        .select({ filename: attachments.filename })
        .from(attachments)
        .where(eq(attachments.messageId, existing!.id))
      return { message: existing!, filename: file?.filename }
    }
    let filename: string | undefined
    if (input.file) {
      const [saved] = await tx
        .insert(attachments)
        .values({
          filename: input.file.filename,
          mimeType: input.file.mimeType,
          size: input.file.data.length,
          data: input.file.data,
          messageId: message!.id,
        })
        .returning({ filename: attachments.filename })
      filename = saved!.filename
    }
    if (input.rememberDm === false) return { message: message!, filename }
    await tx
      .insert(dmMessages)
      .values({ tgChatId: input.tgChatId, tgMessageId: input.tgMessageId, conversationId: input.conversationId })
      .onConflictDoUpdate({
        target: [dmMessages.tgChatId, dmMessages.tgMessageId],
        set: { conversationId: input.conversationId, createdAt: new Date() },
      })
    return { message: message!, filename }
  })
}

export async function setActiveChat(db: Db, operatorId: string, conversationId: string) {
  await db.update(operators).set({ activeConversationId: conversationId }).where(eq(operators.id, operatorId))
}

/**
 * After the operator themselves finished or released a chat (FR-15): with no active chat left
 * and exactly one open, that one becomes active. Someone else's action never does this.
 */
export async function afterOwnClose(db: Db, operatorId: string) {
  const [me] = await db.select().from(operators).where(eq(operators.id, operatorId))
  const chats = await myOpenChats(db, operatorId)
  if (me && !chats.some((c) => c.id === me.activeConversationId) && chats.length === 1) {
    await setActiveChat(db, operatorId, chats[0]!.id)
  }
}

// --- "Which chat is this for?" ----------------------------------------------------------

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000

export type PendingDm = typeof pendingDms.$inferSelect

export async function savePending(
  db: Db,
  input: Omit<typeof pendingDms.$inferInsert, 'id' | 'createdAt'>,
): Promise<PendingDm> {
  // Clean up what nobody picked a chat for.
  await db.delete(pendingDms).where(lt(pendingDms.createdAt, new Date(Date.now() - PENDING_TTL_MS)))
  const [row] = await db.insert(pendingDms).values(input).returning()
  return row!
}

/** Takes a waiting message out (so it is sent once); undefined if gone, expired or not theirs. */
export async function takePending(db: Db, id: string, operatorId: string): Promise<PendingDm | undefined> {
  const [row] = await db
    .delete(pendingDms)
    .where(
      and(
        eq(pendingDms.id, id),
        eq(pendingDms.operatorId, operatorId),
        sql`${pendingDms.createdAt} > now() - interval '24 hours'`,
      ),
    )
    .returning()
  return row
}

/** Puts a taken-out message back, when it could not be sent to the picked chat. */
export async function restorePending(db: Db, row: PendingDm) {
  await db.insert(pendingDms).values(row).onConflictDoNothing()
}

/**
 * FR-41: an internal note in a visitor topic, saved with the conversation for History and never
 * shown to the visitor. Returns undefined when it was saved before (FR-30: handled again).
 */
export async function saveNote(
  db: Db,
  input: { conversationId: string; operatorId: string; text: string | null; tgMessageId: number; file?: OperatorFile },
) {
  return db.transaction(async (tx) => {
    const [note] = await tx
      .insert(messages)
      .values({
        conversationId: input.conversationId,
        authorType: 'operator',
        authorId: input.operatorId,
        visibility: 'internal',
        text: input.text,
        tgMessageId: input.tgMessageId,
        deliveredToTgAt: new Date(),
      })
      .onConflictDoNothing()
      .returning()
    if (!note) return undefined
    if (input.file) {
      await tx.insert(attachments).values({
        filename: input.file.filename,
        mimeType: input.file.mimeType,
        size: input.file.data.length,
        data: input.file.data,
        messageId: note.id,
      })
    }
    return note
  })
}

/**
 * FR-43: an operator edited their message in Telegram. Only a message saved from that chat
 * (the private chat for a private-chat conversation, the visitor's topic for a topics one), by
 * that author, in an open conversation, gets the new text. Its visibility never changes, so an
 * edit neither sends a note nor hides a sent message. Returns what changed, or undefined.
 */
export async function applyOperatorEdit(
  db: Db,
  input: {
    workspaceId: string
    tgUserId: number
    tgMessageId: number
    text: string | null
    /** Where the edit happened. */
    where: { kind: 'private' } | { kind: 'topic'; threadId: number }
  },
): Promise<{ conversationId: string; messageId: string; visible: boolean } | undefined> {
  const [found] = await db
    .select({ message: messages, conversation: conversations, topicId: visitors.tgTopicId })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .innerJoin(operators, eq(messages.authorId, operators.id))
    .where(
      and(
        eq(messages.tgMessageId, input.tgMessageId),
        eq(messages.authorType, 'operator'),
        eq(operators.tgUserId, input.tgUserId),
        eq(operators.workspaceId, input.workspaceId),
        ne(conversations.status, 'finished'),
        eq(conversations.deliveryMode, input.where.kind === 'private' ? 'dm' : 'topics'),
      ),
    )
  if (!found) return undefined
  if (input.where.kind === 'topic' && found.topicId !== input.where.threadId) return undefined
  if (found.message.text === input.text) return undefined // handled again, or only the formatting changed
  await db.update(messages).set({ text: input.text, editedAt: new Date() }).where(eq(messages.id, found.message.id))
  return { conversationId: found.conversation.id, messageId: found.message.id, visible: found.message.visibility === 'public' }
}
