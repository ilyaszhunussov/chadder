// FR-40: what a team member writes in a visitor topic. The topic decides the visitor, so there
// is nothing to pick; whether the message reaches the visitor is decided here.
import { and, desc, eq, ne } from 'drizzle-orm'
import type { Message } from 'grammy/types'
import type { Db } from '../db/client.js'
import { conversations, operators, visitors } from '../db/schema.js'

/** Starts with this, the message is an internal note, whoever writes it (FR-40, FR-41). */
export const NOTE_PREFIX = '//'

/** Content a member can write; anything else in the group is a Telegram service message. */
const CONTENT = [
  'text',
  'photo',
  'document',
  'voice',
  'video',
  'video_note',
  'audio',
  'animation',
  'sticker',
  'contact',
  'location',
  'venue',
  'poll',
  'dice',
  'story',
] as const

export function isServiceMessage(message: Message): boolean {
  return !CONTENT.some((key) => key in message && message[key as keyof Message] !== undefined)
}

/**
 * The bot command a message starts with ("finish" for "/finish" or "/finish@chadder_bot"),
 * '' for a command addressed to another bot, undefined for a plain message.
 */
export function commandOf(message: Message, botUsername: string): string | undefined {
  const entity = message.entities?.[0]
  if (!message.text || entity?.type !== 'bot_command' || entity.offset !== 0) return undefined
  const [name, to] = message.text.slice(1, entity.length).split('@')
  if (to && to.toLowerCase() !== botUsername.toLowerCase()) return ''
  return name!.toLowerCase()
}

export type TopicTarget =
  /** The visitor's open conversation, in either mode. */
  | {
      kind: 'open'
      conversation: typeof conversations.$inferSelect
      assignee: typeof operators.$inferSelect | null
    }
  /** No open conversation: the last one is finished. */
  | { kind: 'finished'; number: number }

/** The conversation a message in this topic belongs to, or undefined when it is no visitor's topic. */
export async function topicTarget(db: Db, workspaceId: string, threadId: number): Promise<TopicTarget | undefined> {
  const [visitor] = await db
    .select({ id: visitors.id })
    .from(visitors)
    .where(and(eq(visitors.workspaceId, workspaceId), eq(visitors.tgTopicId, threadId)))
  if (!visitor) return undefined
  const [open] = await db
    .select({ conversation: conversations, assignee: operators })
    .from(conversations)
    .leftJoin(operators, eq(conversations.assigneeId, operators.id))
    .where(and(eq(conversations.visitorId, visitor.id), ne(conversations.status, 'finished')))
    .limit(1)
  if (open) return { kind: 'open', conversation: open.conversation, assignee: open.assignee }
  const [last] = await db
    .select({ number: conversations.number })
    .from(conversations)
    .where(eq(conversations.visitorId, visitor.id))
    .orderBy(desc(conversations.createdAt))
    .limit(1)
  return last ? { kind: 'finished', number: last.number } : undefined
}
