// Check chat (FR-25): team members watch a taken conversation in their private chat.
// They get copies of new messages from both sides and cannot reply.
import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { operators, watchers } from '../db/schema.js'
import type { Outbox } from '../queue.js'

/** Starts watching; false when this person already watches the conversation. */
export async function watch(db: Db, conversationId: string, operatorId: string): Promise<boolean> {
  const inserted = await db
    .insert(watchers)
    .values({ conversationId, operatorId })
    .onConflictDoNothing()
    .returning({ id: watchers.id })
  return inserted.length > 0
}

export async function unwatch(db: Db, conversationId: string, operatorId: string): Promise<boolean> {
  const deleted = await db
    .delete(watchers)
    .where(and(eq(watchers.conversationId, conversationId), eq(watchers.operatorId, operatorId)))
    .returning({ id: watchers.id })
  return deleted.length > 0
}

export async function isWatching(db: Db, conversationId: string, operatorId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: watchers.id })
    .from(watchers)
    .where(and(eq(watchers.conversationId, conversationId), eq(watchers.operatorId, operatorId)))
  return Boolean(row)
}

/** Telegram user ids of everyone watching a conversation. */
export async function watcherChats(db: Db, conversationId: string): Promise<number[]> {
  const rows = await db
    .select({ tgUserId: operators.tgUserId })
    .from(watchers)
    .innerJoin(operators, eq(watchers.operatorId, operators.id))
    .where(eq(watchers.conversationId, conversationId))
  return rows.map((r) => r.tgUserId)
}

/** Sends a line to every watcher, in order with the conversation's other messages. */
export async function notifyWatchers(
  db: Db,
  outbox: Outbox | undefined,
  conversationId: string,
  text: string,
): Promise<void> {
  if (!outbox) return
  for (const chatId of await watcherChats(db, conversationId)) await outbox.notify(conversationId, chatId, text)
}
