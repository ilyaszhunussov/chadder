// Visitor → operator: a visitor message in a taken conversation goes to the assignee's
// private chat as "#142 · Jane: text" (FR-15). Runs as a queue job; Telegram errors throw
// and the queue retries (FR-21). Delivering twice is avoided with delivered_to_tg_at.
import { eq } from 'drizzle-orm'
import { InputFile, type Api } from 'grammy'
import { filesOf } from '../attachments.js'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors } from '../db/schema.js'
import { visitorFirstName } from '../identity/visitor-name.js'
import { escapeHtml } from './card.js'
import { rememberDm } from './operator-messages.js'
import { splitText } from './split-text.js'
import { isPermanentRefusal, markUnreachable, type DeliveryDeps } from './taken-delivery.js'

export type RelayResult = 'sent' | 'already_sent' | 'skipped' | 'unreachable'

export { visitorFirstName } from '../identity/visitor-name.js'

export async function relayVisitorMessage(deps: DeliveryDeps, messageId: string): Promise<RelayResult> {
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

  const first = visitorFirstName(visitor.attributes)
  const label = `<b>#${conversation.number} · ${escapeHtml(first)}:</b>`
  const text = message.text ?? ''
  const files = await filesOf(db, messageId)
  let lastId = 0

  // FR-33: the whole text, in parts "#142 · Jane (1/2):" when it is longer than one message.
  // Every part is remembered, so a reply to any of them goes to this conversation (FR-15).
  const sendText = async () => {
    const parts = splitText(text, TELEGRAM_LIMIT - `#${conversation.number} · ${first} (99/99): `.length)
    for (const [i, part] of parts.entries()) {
      const head = parts.length > 1 ? `<b>#${conversation.number} · ${escapeHtml(first)} (${i + 1}/${parts.length}):</b>` : label
      lastId = (await api.sendMessage(assignee.tgUserId, `${head} ${escapeHtml(part)}`, { parse_mode: 'HTML' })).message_id
      await rememberDm(db, assignee.tgUserId, lastId, conversation.id)
    }
  }

  if (files.length === 0) {
    await sendText()
  } else {
    // FR-16: each file as a photo or document; the first one carries the label and, if it fits
    // into a caption, the text. A longer text follows in its own messages (FR-33).
    const textInCaption = `#${conversation.number} · ${first}: ${text}`.length <= CAPTION_LIMIT
    for (const [i, file] of files.entries()) {
      const caption = i === 0 && textInCaption ? `${label} ${escapeHtml(text)}`.trim() : label
      const input = new InputFile(file.data ?? Buffer.alloc(0), file.filename)
      const options = { caption, parse_mode: 'HTML' as const }
      const sent =
        isTelegramPhoto(file.mimeType, file.size)
          ? await api.sendPhoto(assignee.tgUserId, input, options)
          : await api.sendDocument(assignee.tgUserId, input, options)
      lastId = sent.message_id
      // FR-15: a reply to any of the files goes to this conversation.
      await rememberDm(db, assignee.tgUserId, lastId, conversation.id)
    }
    if (!textInCaption && text) await sendText()
  }

  await db
    .update(messages)
    .set({ tgMessageId: lastId, deliveredToTgAt: new Date() })
    .where(eq(messages.id, messageId))
  return 'sent'
}

/** Telegram limits: 4096 characters in a message, 1024 in a caption. */
const TELEGRAM_LIMIT = 4096
const CAPTION_LIMIT = 1024
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const MAX_PHOTO_BYTES = 10 * 1024 * 1024

function isTelegramPhoto(mimeType: string, size: number): boolean {
  return PHOTO_TYPES.has(mimeType) && size <= MAX_PHOTO_BYTES
}
