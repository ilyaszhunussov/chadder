// Operator → visitor (FR-15): what an operator writes to the bot goes into one of their
// conversations, chosen by reply (the "#142" in the replied message) or the active one.
import { and, asc, eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors } from '../db/schema.js'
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
    .where(and(eq(conversations.assigneeId, operatorId), eq(conversations.status, 'taken')))
    .orderBy(asc(conversations.number))
  return rows.map((r) => ({ id: r.id, number: r.number, visitorName: visitorFirstName(r.attributes) }))
}

/** "#142" in a message the bot sent (relayed messages, the "You took chat" message). */
export function conversationNumberIn(text: string | undefined): number | undefined {
  const match = text ? /#(\d+)/.exec(text) : null
  return match ? Number(match[1]) : undefined
}

export type TargetResult =
  | { ok: true; chat: OpenChat }
  | { ok: false; reason: 'no_active' | 'not_yours' }

export async function resolveTarget(
  db: Db,
  operator: Operator,
  repliedNumber: number | undefined,
): Promise<TargetResult> {
  const chats = await myOpenChats(db, operator.id)
  if (repliedNumber !== undefined) {
    const chat = chats.find((c) => c.number === repliedNumber)
    return chat ? { ok: true, chat } : { ok: false, reason: 'not_yours' }
  }
  const active = chats.find((c) => c.id === operator.activeConversationId)
  if (active) return { ok: true, chat: active }
  // Exactly one open chat: no need to make the operator switch to it.
  if (chats.length === 1) return { ok: true, chat: chats[0]! }
  return { ok: false, reason: 'no_active' }
}

export async function addOperatorMessage(
  db: Db,
  input: { conversationId: string; operatorId: string; text: string | null; tgMessageId: number },
) {
  const [message] = await db
    .insert(messages)
    .values({
      conversationId: input.conversationId,
      authorType: 'operator',
      authorId: input.operatorId,
      text: input.text,
      tgMessageId: input.tgMessageId,
      deliveredToTgAt: new Date(),
    })
    .returning()
  return message!
}

export async function setActiveChat(db: Db, operatorId: string, conversationId: string) {
  await db.update(operators).set({ activeConversationId: conversationId }).where(eq(operators.id, operatorId))
}
