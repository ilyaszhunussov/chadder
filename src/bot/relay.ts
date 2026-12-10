// Visitor → operator: a visitor message in a taken conversation goes to the assignee's
// private chat as "#142 · Jane: text" (FR-15). Runs as a queue job; Telegram errors throw
// and the queue retries (FR-21). Delivering twice is avoided with delivered_to_tg_at.
import { eq } from 'drizzle-orm'
import type { Api } from 'grammy'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors } from '../db/schema.js'
import { escapeHtml } from './card.js'

export type RelayResult = 'sent' | 'already_sent' | 'skipped'

export function visitorFirstName(attributes: Record<string, unknown>): string {
  const name = typeof attributes.name === 'string' ? attributes.name.trim() : ''
  return name.split(/\s+/)[0] || 'Visitor'
}

export async function relayVisitorMessage(db: Db, api: Api, messageId: string): Promise<RelayResult> {
  const [row] = await db
    .select({ message: messages, conversation: conversations, visitor: visitors, assignee: operators })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .leftJoin(operators, eq(conversations.assigneeId, operators.id))
    .where(eq(messages.id, messageId))
  if (!row) return 'skipped'
  const { message, conversation, visitor, assignee } = row

  if (message.deliveredToTgAt) return 'already_sent'
  // Released or finished meanwhile: the card (or the next assignee's history) shows it.
  if (conversation.status !== 'taken' || !assignee) return 'skipped'

  const text = `<b>#${conversation.number} · ${escapeHtml(visitorFirstName(visitor.attributes))}:</b> ${escapeHtml(message.text ?? '')}`
  const sent = await api.sendMessage(assignee.tgUserId, text, { parse_mode: 'HTML' })
  await db
    .update(messages)
    .set({ tgMessageId: sent.message_id, deliveredToTgAt: new Date() })
    .where(eq(messages.id, messageId))
  return 'sent'
}
