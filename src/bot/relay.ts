// Visitor → team. In private-chat mode a visitor message in a taken conversation goes to the
// assignee's private chat as "#142 · Jane: text" (FR-15). In topics mode every visitor message
// is posted in the visitor's topic as "Jane: text", below the card (FR-39). Runs as a queue job;
// Telegram errors throw and the queue retries (FR-21). Delivering twice is avoided with
// delivered_to_tg_at.
import { eq } from 'drizzle-orm'
import { InputFile, type Api } from 'grammy'
import { filesOf } from '../attachments.js'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors } from '../db/schema.js'
import { visitorFirstName } from '../identity/visitor-name.js'
import { escapeHtml } from './card.js'
import { postOrEditCard } from './card-sync.js'
import { rememberDm } from './operator-messages.js'
import { splitText } from './split-text.js'
import { isPermanentRefusal, markUnreachable, type DeliveryDeps } from './taken-delivery.js'
import { texts } from './texts.js'
import { inVisitorTopic } from './topics.js'

export type RelayResult = 'sent' | 'already_sent' | 'skipped' | 'unreachable'

export { visitorFirstName } from '../identity/visitor-name.js'

export async function relayVisitorMessage(deps: DeliveryDeps, messageId: string): Promise<RelayResult> {
  const [target] = await deps.db
    .select({ conversationId: conversations.id, mode: conversations.deliveryMode })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(eq(messages.id, messageId))
  if (!target) return 'skipped'
  if (target.mode === 'topics') return postInTopic(deps, target.conversationId, messageId)
  try {
    return await relay(deps.db, deps.api, messageId)
  } catch (err) {
    // FR-32: the operator blocked the bot. The chat goes back to "New"; whoever takes it next
    // gets the whole conversation, this message included.
    if (!isPermanentRefusal(err)) throw err
    const [row] = await deps.db
      .select({ conversation: conversations })
      .from(messages)
      .innerJoin(conversations, eq(messages.conversationId, conversations.id))
      .where(eq(messages.id, messageId))
    if (row?.conversation.assigneeId) await markUnreachable(deps, row.conversation.id, row.conversation.assigneeId)
    return 'unreachable'
  }
}

async function relay(db: Db, api: Api, messageId: string): Promise<RelayResult> {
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

  const lastId = await postVisitorMessage(
    db,
    api,
    { chatId: assignee.tgUserId },
    `#${conversation.number} · ${visitorFirstName(visitor.attributes)}`,
    message.text ?? '',
    messageId,
    // FR-15: every part and file is remembered, so a reply to any of them goes to this conversation.
    (id) => rememberDm(db, assignee.tgUserId, id, conversation.id),
  )

  await db
    .update(messages)
    .set({ tgMessageId: lastId, deliveredToTgAt: new Date() })
    .where(eq(messages.id, messageId))
  return 'sent'
}

/** FR-39: a visitor message in the visitor's topic, after the card. */
async function postInTopic(deps: DeliveryDeps, conversationId: string, messageId: string): Promise<RelayResult> {
  return inVisitorTopic(deps, conversationId, async ({ groupId, threadId, conversation, visitor }) => {
    const [message] = await deps.db.select().from(messages).where(eq(messages.id, messageId))
    if (!message) return 'skipped'
    if (message.authorType === 'system') {
      // SC-6: the visitor ended the chat; the card says so too and the topic is closed. The
      // closing message is saved as delivered (the widget has it), so its Telegram id marks it sent.
      if (message.tgMessageId !== null) return 'already_sent'
      const sent = await deps.api.sendMessage(groupId, texts.visitorEnded(visitorFirstName(visitor.attributes), conversation.number), {
        message_thread_id: threadId,
      })
      await deps.db.update(messages).set({ tgMessageId: sent.message_id }).where(eq(messages.id, messageId))
      return 'sent' as const
    }
    if (message.deliveredToTgAt) return 'already_sent'
    // The card comes first: on the conversation's first message, or in a topic created again.
    if (conversation.tgCardMessageId === null) await postOrEditCard(deps, conversationId, threadId)
    const lastId = await postVisitorMessage(
      deps.db,
      deps.api,
      { chatId: groupId, threadId },
      visitorFirstName(visitor.attributes),
      message.text ?? '',
      messageId,
    )
    await deps.db.update(messages).set({ tgMessageId: lastId, deliveredToTgAt: new Date() }).where(eq(messages.id, messageId))
    return 'sent' as const
  })
}

/**
 * Sends a visitor message labelled with `name` ("#142 · Jane" or "Jane"). FR-33: the whole
 * text, in parts "Jane (1/2):" when it is longer than one message. FR-16: each file as a
 * photo or document; the first carries the label and, if it fits into a caption, the text;
 * a longer text follows in its own messages. Returns the id of the last message sent.
 */
async function postVisitorMessage(
  db: Db,
  api: Api,
  to: { chatId: number; threadId?: number },
  name: string,
  text: string,
  messageId: string,
  onSent: (tgMessageId: number) => Promise<void> = async () => {},
): Promise<number> {
  const label = `<b>${escapeHtml(name)}:</b>`
  const where = to.threadId !== undefined ? { message_thread_id: to.threadId } : {}
  const files = await filesOf(db, messageId)
  let lastId = 0

  const sendText = async () => {
    const parts = splitText(text, TELEGRAM_LIMIT - `${name} (99/99): `.length)
    for (const [i, part] of parts.entries()) {
      const head = parts.length > 1 ? `<b>${escapeHtml(name)} (${i + 1}/${parts.length}):</b>` : label
      lastId = (await api.sendMessage(to.chatId, `${head} ${escapeHtml(part)}`, { parse_mode: 'HTML', ...where })).message_id
      await onSent(lastId)
    }
  }

  if (files.length === 0) {
    await sendText()
  } else {
    const textInCaption = `${name}: ${text}`.length <= CAPTION_LIMIT
    for (const [i, file] of files.entries()) {
      const caption = i === 0 && textInCaption ? `${label} ${escapeHtml(text)}`.trim() : label
      const input = new InputFile(file.data ?? Buffer.alloc(0), file.filename)
      const options = { caption, parse_mode: 'HTML' as const, ...where }
      const sent = isTelegramPhoto(file.mimeType, file.size)
        ? await api.sendPhoto(to.chatId, input, options)
        : await api.sendDocument(to.chatId, input, options)
      lastId = sent.message_id
      await onSent(lastId)
    }
    if (!textInCaption && text) await sendText()
  }
  return lastId
}

/** Telegram limits: 4096 characters in a message, 1024 in a caption. */
const TELEGRAM_LIMIT = 4096
const CAPTION_LIMIT = 1024
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const MAX_PHOTO_BYTES = 10 * 1024 * 1024

function isTelegramPhoto(mimeType: string, size: number): boolean {
  return PHOTO_TYPES.has(mimeType) && size <= MAX_PHOTO_BYTES
}
