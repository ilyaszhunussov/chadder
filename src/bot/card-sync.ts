// Posts or edits the conversation card so it matches the database (FR-9, FR-11, FR-12).
// Runs as a queue job: Telegram errors throw, and the queue retries (FR-21).
import { alias } from 'drizzle-orm/pg-core'
import { and, asc, count, desc, eq } from 'drizzle-orm'
import { GrammyError, type Api } from 'grammy'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors, workspaces } from '../db/schema.js'
import { cardFieldsFor, resolveCardFields } from '../identity/card-fields.js'
import { CARD_MESSAGES, renderCard } from './card.js'
import { operatorHandle } from './operators.js'
import { closeTopic, inVisitorTopic, type TopicDeps } from './topics.js'

const previous = alias(conversations, 'previous')

export type SyncResult = 'posted' | 'edited' | 'unchanged' | 'skipped'

export interface CardSyncDeps {
  db: Db
  api: Api
  config: Config
  /** FR-37: told when Telegram refuses a topic call. */
  topicsCheck?: TopicDeps['topicsCheck']
}

export async function syncCard(deps: CardSyncDeps, conversationId: string): Promise<SyncResult> {
  const [found] = await deps.db
    .select({ mode: conversations.deliveryMode })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
  if (!found) return 'skipped'
  if (found.mode === 'dm') return postOrEditCard(deps, conversationId)

  // FR-39: in topics mode the card lives in the visitor's topic, which closes when the chat ends.
  return inVisitorTopic(deps, conversationId, async (place) => {
    const result = await postOrEditCard(deps, conversationId, place.threadId)
    if (place.conversation.status === 'finished') await closeTopic(deps, place)
    return result
  })
}

/**
 * Posts the card, or edits it to match the database. With a thread id the card is in that
 * visitor topic (FR-39); a deleted topic surfaces as a "message thread not found" error.
 */
export async function postOrEditCard(
  { db, api, config }: CardSyncDeps,
  conversationId: string,
  threadId?: number,
): Promise<SyncResult> {
  const inTopic = threadId !== undefined
  const [row] = await db
    .select({
      conversation: conversations,
      visitor: visitors,
      groupId: workspaces.tgGroupId,
      botInGroup: workspaces.botInGroup,
      assignee: operators,
      previousNumber: previous.number,
    })
    .from(conversations)
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .innerJoin(workspaces, eq(conversations.workspaceId, workspaces.id))
    .leftJoin(operators, eq(conversations.assigneeId, operators.id))
    .leftJoin(previous, eq(conversations.previousConversationId, previous.id))
    .where(eq(conversations.id, conversationId))
  if (!row) return 'skipped'
  const { conversation, visitor, groupId, botInGroup, assignee, previousNumber } = row

  // No team group yet, or the bot was removed from it: the card is posted when the bot is
  // set up or comes back (FR-20 reposts open cards).
  if (groupId === null || !botInGroup) return 'skipped'

  const visitorMessages = and(eq(messages.conversationId, conversationId), eq(messages.authorType, 'visitor'))
  const [first] = await db
    .select({ text: messages.text })
    .from(messages)
    .where(visitorMessages)
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(1)
  const [{ total }] = (await db.select({ total: count() }).from(messages).where(visitorMessages)) as [
    { total: number },
  ]
  const latest =
    conversation.status === 'new' && !inTopic
      ? (
          await db
            .select({ text: messages.text })
            .from(messages)
            .where(visitorMessages)
            .orderBy(desc(messages.createdAt), desc(messages.id))
            .limit(CARD_MESSAGES)
        )
          .reverse()
          .map((m) => m.text ?? '📎 File')
      : undefined

  const card = renderCard({
    number: conversation.number,
    status: conversation.status,
    fields: resolveCardFields(visitor.attributes, cardFieldsFor(config)),
    pageUrl: conversation.pageUrl,
    // A first message with only files shows as "📎 File" on the card.
    firstMessage: first ? (first.text ?? '📎 File') : null,
    messageCount: total,
    latestMessages: latest,
    assignee: assignee ? operatorHandle(assignee) : null,
    finishedBy: conversation.finishedBy,
    durationMinutes: conversation.finishedAt
      ? (conversation.finishedAt.getTime() - conversation.createdAt.getTime()) / 60_000
      : null,
    previousNumber,
    assignmentNote: conversation.assignmentNote,
    inTopic,
  })
  const options = {
    parse_mode: 'HTML' as const,
    reply_markup: card.reply_markup,
    ...(inTopic ? { message_thread_id: threadId } : {}),
  }

  if (conversation.tgCardMessageId !== null) {
    try {
      await api.editMessageText(groupId, conversation.tgCardMessageId, card.text, {
        parse_mode: options.parse_mode,
        reply_markup: options.reply_markup,
      })
      return 'edited'
    } catch (e) {
      if (e instanceof GrammyError && /message is not modified/i.test(e.description)) return 'unchanged'
      // Someone deleted the card: post a fresh one below.
      if (!(e instanceof GrammyError && /message to edit not found/i.test(e.description))) throw e
    }
  }

  const sent = await api.sendMessage(groupId, card.text, options)
  await db
    .update(conversations)
    .set({ tgCardMessageId: sent.message_id })
    .where(eq(conversations.id, conversationId))
  return 'posted'
}
