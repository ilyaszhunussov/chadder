// Conversation rules for the widget side: one open conversation per visitor (task 3),
// a finished conversation is never reopened (FR-18).
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm'
import { attachmentsOf, linkVisitorUploads, type AttachmentView } from '../attachments.js'
import type { DeliveryMode } from '../config.js'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors, workspaces } from '../db/schema.js'
import { visibleToVisitor } from '../visibility.js'

type Conversation = typeof conversations.$inferSelect
type Message = typeof messages.$inferSelect
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

export interface ConversationView {
  id: string
  number: number
  status: Conversation['status']
  /** First name of the operator who has the conversation (FR-4, FR-28); null while waiting. */
  operatorName: string | null
  createdAt: string
  messages: MessageView[]
}

export interface MessageView {
  id: string
  authorType: Message['authorType']
  /** Operator's first name only (FR-28): the author, or who finished the chat; otherwise null. */
  operatorName: string | null
  /** What a system message says, so the widget can show it in the visitor's language (FR-26). */
  systemEvent: 'finished_by_operator' | 'finished_by_visitor' | null
  /** In English; the widget shows its own text for a known systemEvent. */
  text: string | null
  attachments: AttachmentView[]
  createdAt: string
  /** FR-43: when the operator last edited the text; null if never. */
  editedAt: string | null
}

/** Finds or creates a visitor without touching their stored attributes. */
export async function ensureVisitor(
  db: Db,
  workspaceId: string,
  externalId: string,
): Promise<{ id: string; attributes: Record<string, unknown> }> {
  await db.insert(visitors).values({ workspaceId, externalId, attributes: {} }).onConflictDoNothing()
  const [row] = await db
    .select({ id: visitors.id, attributes: visitors.attributes })
    .from(visitors)
    .where(and(eq(visitors.workspaceId, workspaceId), eq(visitors.externalId, externalId)))
  return row!
}

export async function upsertVisitor(
  db: Db,
  workspaceId: string,
  externalId: string,
  attributes: Record<string, unknown>,
): Promise<string> {
  const [row] = await db
    .insert(visitors)
    .values({ workspaceId, externalId, attributes, attributesUpdatedAt: new Date() })
    .onConflictDoUpdate({
      target: [visitors.workspaceId, visitors.externalId],
      set: { attributes, attributesUpdatedAt: new Date() },
    })
    .returning({ id: visitors.id })
  return row!.id
}

async function findOpen(db: Db | Tx, visitorId: string): Promise<Conversation | undefined> {
  const [open] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.visitorId, visitorId), ne(conversations.status, 'finished')))
    .limit(1)
  return open
}

export async function visitorAttributes(db: Db, visitorId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ attributes: visitors.attributes }).from(visitors).where(eq(visitors.id, visitorId))
  return row?.attributes ?? {}
}

/** The open conversation with what is needed to notify its assignee. */
export async function findOpenConversation(db: Db, visitorId: string) {
  const [row] = await db
    .select({
      conversation: conversations,
      assigneeId: operators.id,
      assigneeTgUserId: operators.tgUserId,
      visitorAttributes: visitors.attributes,
    })
    .from(conversations)
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .leftJoin(operators, eq(conversations.assigneeId, operators.id))
    .where(and(eq(conversations.visitorId, visitorId), ne(conversations.status, 'finished')))
    .limit(1)
  return row
}

export async function getOpenConversationView(db: Db, visitorId: string): Promise<ConversationView | null> {
  const open = await findOpen(db, visitorId)
  return open ? toView(db, open) : null
}

/**
 * Adds a visitor message to the open conversation, or opens a new one (SC-1).
 * Concurrent first messages from the same visitor end up in the same conversation.
 */
export async function addVisitorMessage(
  db: Db,
  input: {
    workspaceId: string
    visitorId: string
    text: string | null
    attachmentIds?: string[]
    pageUrl?: string
    /** FR-31: the widget's id for this message; a second send with it returns the first. */
    clientMessageId?: string
    /** FR-36: asked only when a new conversation starts; it keeps that mode until finished (FR-42). */
    deliveryMode?: () => DeliveryMode
    /** FR-21: runs inside the transaction, to save the delivery job together with the message. */
    inTransaction?: (tx: Tx, saved: { conversation: Conversation; messageId: string }) => Promise<void>
  },
): Promise<{ conversation: ConversationView; message: MessageView; created: boolean; duplicate: boolean }> {
  const { conversation, message, created, duplicate } = await db.transaction(async (tx) => {
    // Serialize writers per visitor so the open-conversation check and insert are atomic.
    await tx.select({ id: visitors.id }).from(visitors).where(eq(visitors.id, input.visitorId)).for('update')

    if (input.clientMessageId) {
      // FR-31: sent before (the answer got lost on the way): return that message, save nothing.
      const [before] = await tx
        .select({ message: messages, conversation: conversations })
        .from(messages)
        .innerJoin(conversations, eq(messages.conversationId, conversations.id))
        .where(and(eq(messages.clientMessageId, input.clientMessageId), eq(conversations.visitorId, input.visitorId)))
      if (before) return { conversation: before.conversation, message: before.message, created: false, duplicate: true }
    }

    let current = await findOpen(tx, input.visitorId)
    let created = false
    if (!current) {
      const [previous] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.visitorId, input.visitorId))
        .orderBy(desc(conversations.createdAt))
        .limit(1)
      const [counter] = await tx
        .update(workspaces)
        .set({ lastConversationNumber: sql`${workspaces.lastConversationNumber} + 1` })
        .where(eq(workspaces.id, input.workspaceId))
        .returning({ number: workspaces.lastConversationNumber })
      ;[current] = await tx
        .insert(conversations)
        .values({
          workspaceId: input.workspaceId,
          visitorId: input.visitorId,
          number: counter!.number,
          previousConversationId: previous?.id ?? null,
          pageUrl: input.pageUrl ?? null,
          deliveryMode: input.deliveryMode?.() ?? 'dm',
        })
        .returning()
      created = true
    }

    const [message] = await tx
      .insert(messages)
      .values({
        conversationId: current!.id,
        authorType: 'visitor',
        text: input.text,
        clientMessageId: input.clientMessageId ?? null,
      })
      .returning()
    // FR-16: uploads become part of the message; a foreign or reused id rolls everything back.
    await linkVisitorUploads(tx, input.visitorId, message!.id, input.attachmentIds ?? [])
    await input.inTransaction?.(tx, { conversation: current!, messageId: message!.id })
    return { conversation: current!, message: message!, created, duplicate: false }
  })

  const view = await toView(db, conversation)
  return {
    conversation: view,
    message: view.messages.find((m) => m.id === message.id)!,
    created,
    duplicate,
  }
}

async function toView(db: Db, conversation: Conversation): Promise<ConversationView> {
  const rows = await db
    .select({ message: messages, operatorName: operators.displayName })
    .from(messages)
    .leftJoin(operators, eq(messages.authorId, operators.id))
    .where(and(eq(messages.conversationId, conversation.id), visibleToVisitor()))
    .orderBy(asc(messages.createdAt), asc(messages.id))
  const files = await attachmentsOf(
    db,
    rows.map((r) => r.message.id),
  )
  const [assignee] = conversation.assigneeId
    ? await db.select({ name: operators.displayName }).from(operators).where(eq(operators.id, conversation.assigneeId))
    : []
  return {
    id: conversation.id,
    number: conversation.number,
    status: conversation.status,
    operatorName: assignee ? firstName(assignee.name) : null,
    createdAt: conversation.createdAt.toISOString(),
    messages: rows.map((r) => messageView(r.message, r.operatorName, files.get(r.message.id) ?? [])),
  }
}

export function firstName(displayName: string): string {
  return displayName.split(/\s+/)[0] ?? displayName
}

/** One message as the widget sees it, e.g. for a live update. */
export async function messageViewById(db: Db, messageId: string): Promise<MessageView | undefined> {
  const [row] = await db
    .select({ message: messages, operatorName: operators.displayName })
    .from(messages)
    .leftJoin(operators, eq(messages.authorId, operators.id))
    .where(and(eq(messages.id, messageId), visibleToVisitor()))
  if (!row) return undefined
  const files = await attachmentsOf(db, [messageId])
  return messageView(row.message, row.operatorName, files.get(messageId) ?? [])
}

function messageView(
  message: Message,
  operatorDisplayName: string | null,
  attachments: AttachmentView[],
): MessageView {
  return {
    id: message.id,
    authorType: message.authorType,
    operatorName: message.authorType !== 'visitor' && operatorDisplayName ? firstName(operatorDisplayName) : null,
    systemEvent:
      message.authorType !== 'system' ? null : message.authorId ? 'finished_by_operator' : 'finished_by_visitor',
    text: message.text,
    attachments,
    createdAt: message.createdAt.toISOString(),
    editedAt: message.editedAt?.toISOString() ?? null,
  }
}
