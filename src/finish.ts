// Ending a conversation (FR-5, FR-17, SC-4, SC-6). A finished conversation is final:
// the visitor's next message starts a new one (FR-18).
import { and, eq, ne } from 'drizzle-orm'
import type { Db } from './db/client.js'
import { conversations, messages, operators, watchers } from './db/schema.js'

/** Closing texts the visitor sees in the widget (spec: "Card and bot messages"). */
export const visitorClosingText = {
  // Stored in English for transcripts; the widget shows its own translation (FR-26) by systemEvent.
  byOperator: (operatorFirstName: string) =>
    `${operatorFirstName} finished the chat. Thanks for reaching out! If you need anything else, just write — we'll start a new chat.`,
  byVisitor: 'Chat ended. Thanks! Need anything else? Just send a new message.',
}

export type FinishedBy = { by: 'visitor' } | { by: 'operator'; operatorId: string; operatorFirstName: string }

/**
 * Finishes an open conversation atomically. An operator can finish only a conversation
 * assigned to them. Returns undefined when it was already finished or not theirs.
 */
export async function finishConversation(db: Db, conversationId: string, who: FinishedBy) {
  return db.transaction(async (tx) => {
    const [finished] = await tx
      .update(conversations)
      .set({ status: 'finished', finishedBy: who.by, finishedAt: new Date() })
      .where(
        and(
          eq(conversations.id, conversationId),
          ne(conversations.status, 'finished'),
          ...(who.by === 'operator' ? [eq(conversations.assigneeId, who.operatorId)] : []),
        ),
      )
      .returning()
    if (!finished) return undefined

    const [closing] = await tx
      .insert(messages)
      .values({
        conversationId,
        authorType: 'system',
        // Who finished it, so the widget can name them in the visitor's language.
        authorId: who.by === 'operator' ? who.operatorId : null,
        text: who.by === 'operator' ? visitorClosingText.byOperator(who.operatorFirstName) : visitorClosingText.byVisitor,
        // Nothing to deliver to Telegram for a system message.
        deliveredToTgAt: new Date(),
      })
      .returning({ id: messages.id })
    // Nobody keeps replying into or watching a finished conversation (FR-25).
    await tx.update(operators).set({ activeConversationId: null }).where(eq(operators.activeConversationId, conversationId))
    await tx.delete(watchers).where(eq(watchers.conversationId, conversationId))
    return { ...finished, closingMessageId: closing!.id }
  })
}
