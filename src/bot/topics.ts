// Visitor topics in the team group (FR-38): one topic per visitor, created with their first
// conversation in topics mode, renamed when the card lines change, closed when a conversation
// finishes and reopened with the next one, created again when someone deleted it.
//
// Everything sent into a visitor's topic runs under a per-visitor lock, so a burst of
// messages creates one topic and the card always comes before the messages under it.
import { and, eq, ne, sql } from 'drizzle-orm'
import { GrammyError, type Api } from 'grammy'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { conversations, visitors, workspaces } from '../db/schema.js'
import { cardFieldsFor, resolveCardFields, type CardLine } from '../identity/card-fields.js'

/** Telegram's limit for a topic name. */
export const TOPIC_TITLE_LIMIT = 128

export interface TopicDeps {
  db: Db
  api: Api
  config: Config
  /** FR-37: told when Telegram refuses a topic call, so topics mode is checked again. */
  topicsCheck?: () => { refused(): Promise<unknown> } | undefined
}

/** FR-38: the values of the first two card lines joined by " · ", or "Visitor #142". */
export function topicTitle(lines: CardLine[], number: number): string {
  const title = lines
    .slice(0, 2)
    .map((l) => l.value.trim())
    .filter(Boolean)
    .join(' · ')
  if (!title) return `Visitor #${number}`
  const chars = [...title]
  return chars.length <= TOPIC_TITLE_LIMIT ? title : chars.slice(0, TOPIC_TITLE_LIMIT).join('')
}

/** The topic was deleted (or never existed): Telegram no longer knows the thread. */
export function isThreadGone(e: unknown): boolean {
  return e instanceof GrammyError && /message thread not found|TOPIC_ID_INVALID|TOPIC_DELETED/i.test(e.description)
}

const isNotModified = (e: unknown) => e instanceof GrammyError && /TOPIC_NOT_MODIFIED/i.test(e.description)

/** A refusal that will not change on a retry by itself: topics off, the right taken away. */
const isRefusal = (e: unknown) => e instanceof GrammyError && (e.error_code === 400 || e.error_code === 403)

type Visitor = typeof visitors.$inferSelect
type Conversation = typeof conversations.$inferSelect

export interface TopicPlace {
  groupId: number
  threadId: number
  conversation: Conversation
  visitor: Visitor
}

/**
 * Runs `action` with the visitor's topic of a topics-mode conversation, creating, renaming or
 * reopening the topic first. If the topic turns out to be deleted, a new one is created and the
 * action runs once more there (its card id is cleared, so the card is posted again). Returns
 * 'skipped' when there is no group or the bot is not in it (FR-20 reposts cards later).
 */
export async function inVisitorTopic<T>(
  deps: TopicDeps,
  conversationId: string,
  action: (place: TopicPlace) => Promise<T>,
): Promise<T | 'skipped'> {
  const [owner] = await deps.db
    .select({ visitorId: conversations.visitorId })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
  if (!owner) return 'skipped'

  return withVisitorLock(deps.db, owner.visitorId, async () => {
    const place = await locate(deps, conversationId)
    if (!place) return 'skipped'
    try {
      return await action(place)
    } catch (e) {
      if (!isThreadGone(e)) throw e
      // A finished conversation does not bring a deleted topic back; the next one will.
      if (place.conversation.status === 'finished') return 'skipped'
      await createTopic(deps, place.groupId, place.visitor, place.conversation)
      const again = await locate(deps, conversationId)
      return again ? action(again) : 'skipped'
    }
  })
}

/** Closes the visitor's topic once their conversation is finished, unless a new one is already open. */
export async function closeTopic(deps: TopicDeps, place: TopicPlace): Promise<void> {
  const [open] = await deps.db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.visitorId, place.visitor.id), ne(conversations.status, 'finished')))
    .limit(1)
  if (open) return
  try {
    await deps.api.closeForumTopic(place.groupId, place.threadId)
  } catch (e) {
    if (isNotModified(e) || isThreadGone(e)) return
    await refused(deps, e)
  }
}

/** Loads the conversation and makes sure the visitor's topic exists, has the right title and is open. */
async function locate(deps: TopicDeps, conversationId: string): Promise<TopicPlace | undefined> {
  const { db, api, config } = deps
  const [row] = await db
    .select({ conversation: conversations, visitor: visitors, groupId: workspaces.tgGroupId, botInGroup: workspaces.botInGroup })
    .from(conversations)
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .innerJoin(workspaces, eq(conversations.workspaceId, workspaces.id))
    .where(eq(conversations.id, conversationId))
  if (!row || row.groupId === null || !row.botInGroup) return undefined
  const { conversation, groupId } = row
  let visitor = row.visitor

  const lines = resolveCardFields(visitor.attributes, cardFieldsFor(config).slice(0, 2))
  // "Visitor #142" stays as it is when the next conversation has another number.
  const title = lines.length === 0 && visitor.tgTopicTitle ? visitor.tgTopicTitle : topicTitle(lines, conversation.number)

  if (visitor.tgTopicId === null) {
    if (conversation.status === 'finished') return undefined
    return { groupId, conversation: { ...conversation, tgCardMessageId: null }, ...(await createTopic(deps, groupId, visitor, conversation, title)) }
  }

  const topicId = visitor.tgTopicId
  if (visitor.tgTopicTitle !== title) {
    try {
      await api.editForumTopic(groupId, topicId, { name: title })
    } catch (e) {
      if (isThreadGone(e)) {
        if (conversation.status === 'finished') return undefined
        return { groupId, conversation: { ...conversation, tgCardMessageId: null }, ...(await createTopic(deps, groupId, visitor, conversation, title)) }
      }
      if (!isNotModified(e)) await refused(deps, e)
    }
    await db.update(visitors).set({ tgTopicTitle: title }).where(eq(visitors.id, visitor.id))
    visitor = { ...visitor, tgTopicTitle: title }
  }

  // A new conversation in an existing topic: the topic was closed when the previous one finished.
  if (conversation.status !== 'finished' && conversation.tgCardMessageId === null) {
    try {
      await api.reopenForumTopic(groupId, topicId)
    } catch (e) {
      if (isThreadGone(e)) {
        return { groupId, conversation, ...(await createTopic(deps, groupId, visitor, conversation, title)) }
      }
      if (!isNotModified(e)) await refused(deps, e)
    }
  }
  return { groupId, conversation, visitor, threadId: topicId }
}

/** Creates the visitor's topic and stores it; the open conversation's card belongs to the old one. */
async function createTopic(
  deps: TopicDeps,
  groupId: number,
  visitor: Visitor,
  conversation: Conversation,
  title = visitor.tgTopicTitle ?? topicTitle([], conversation.number),
): Promise<{ visitor: Visitor; threadId: number }> {
  let threadId: number
  try {
    threadId = (await deps.api.createForumTopic(groupId, title)).message_thread_id
  } catch (e) {
    return refused(deps, e)
  }
  await deps.db.update(visitors).set({ tgTopicId: threadId, tgTopicTitle: title }).where(eq(visitors.id, visitor.id))
  await deps.db
    .update(conversations)
    .set({ tgCardMessageId: null })
    .where(and(eq(conversations.visitorId, visitor.id), ne(conversations.status, 'finished')))
  return { visitor: { ...visitor, tgTopicId: threadId, tgTopicTitle: title }, threadId }
}

/** FR-37: a refused topic call checks topics mode again; the job fails and the queue retries it. */
async function refused(deps: TopicDeps, e: unknown): Promise<never> {
  if (isRefusal(e)) await deps.topicsCheck?.()?.refused()
  throw e
}

/** Serializes everything sent into one visitor's topic, across workers. */
async function withVisitorLock<T>(db: Db, visitorId: string, fn: () => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`topic:${visitorId}`}, 0))`)
    return fn()
  })
}
