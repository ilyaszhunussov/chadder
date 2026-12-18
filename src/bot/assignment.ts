// Who owns a conversation: Take chat, Release and Assign (FR-10, FR-13, FR-14, FR-17).
import { and, eq, isNull, ne } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { conversations, operators, watchers } from '../db/schema.js'

export type Conversation = typeof conversations.$inferSelect
export type Operator = typeof operators.$inferSelect

export async function findConversation(db: Db, workspaceId: string, number: number) {
  const [row] = await db
    .select({ conversation: conversations, assignee: operators })
    .from(conversations)
    .leftJoin(operators, eq(conversations.assigneeId, operators.id))
    .where(and(eq(conversations.workspaceId, workspaceId), eq(conversations.number, number)))
  return row
}

export async function findOperator(db: Db, workspaceId: string, tgUserId: number): Promise<Operator | undefined> {
  const [op] = await db
    .select()
    .from(operators)
    .where(and(eq(operators.workspaceId, workspaceId), eq(operators.tgUserId, tgUserId)))
  return op
}

export async function activeOperators(db: Db, workspaceId: string): Promise<Operator[]> {
  return db
    .select()
    .from(operators)
    .where(and(eq(operators.workspaceId, workspaceId), isNull(operators.leftGroupAt)))
    .orderBy(operators.displayName)
}

/**
 * FR-13: atomic take. Exactly one of several simultaneous presses wins, because the update
 * only matches while the conversation is still "new".
 */
export async function takeConversation(db: Db, conversationId: string, operatorId: string) {
  const [taken] = await db
    .update(conversations)
    .set({ status: 'taken', assigneeId: operatorId, assignmentNote: null })
    .where(and(eq(conversations.id, conversationId), eq(conversations.status, 'new')))
    .returning()
  // FR-15 applies to private-chat mode only: a topics conversation is answered in its topic.
  if (taken?.deliveryMode === 'dm') await setActive(db, operatorId, conversationId)
  else if (taken) await stopWatching(db, operatorId, conversationId)
  return taken
}

/** FR-14: an admin hands an open conversation to another operator; no consent needed. */
export async function assignConversation(db: Db, conversationId: string, operatorId: string, note: string) {
  const [assigned] = await db
    .update(conversations)
    .set({ status: 'taken', assigneeId: operatorId, assignmentNote: note })
    .where(and(eq(conversations.id, conversationId), ne(conversations.status, 'finished')))
    .returning()
  // FR-14, FR-15: being assigned a chat does not change where the operator's messages go.
  if (assigned) await stopWatching(db, operatorId, conversationId)
  return assigned
}

/** FR-17: the assignee returns the conversation to the shared pool. */
export async function releaseConversation(db: Db, conversationId: string, operatorId: string) {
  const [released] = await db
    .update(conversations)
    .set({ status: 'new', assigneeId: null, assignmentNote: null })
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.status, 'taken'),
        eq(conversations.assigneeId, operatorId),
      ),
    )
    .returning()
  if (released) {
    await db
      .update(operators)
      .set({ activeConversationId: null })
      .where(and(eq(operators.id, operatorId), eq(operators.activeConversationId, conversationId)))
  }
  return released
}

/** The conversation an operator's plain replies go to (FR-15): set when they take it themselves. */
async function setActive(db: Db, operatorId: string, conversationId: string) {
  await db.update(operators).set({ activeConversationId: conversationId }).where(eq(operators.id, operatorId))
  await stopWatching(db, operatorId, conversationId)
}

/** The new owner of a chat no longer watches it (FR-25). */
async function stopWatching(db: Db, operatorId: string, conversationId: string) {
  await db
    .delete(watchers)
    .where(and(eq(watchers.conversationId, conversationId), eq(watchers.operatorId, operatorId)))
}
