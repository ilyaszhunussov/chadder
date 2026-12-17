// The private message an operator gets when a conversation becomes theirs (SC-3, FR-14):
// who the visitor is, the start of the conversation, and Finish / Release buttons.
import { asc, eq } from 'drizzle-orm'
import type { InlineKeyboardMarkup } from 'grammy/types'
import { attachmentsOf } from '../attachments.js'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors } from '../db/schema.js'
import { cardFieldsFor, resolveCardFields } from '../identity/card-fields.js'
import { escapeHtml } from './card.js'

const TELEGRAM_LIMIT = 4096
const SAFETY = 200

export function conversationButtons(number: number, withSwitch = false): InlineKeyboardMarkup {
  const actions = [
    { text: '✅ Finish conversation', callback_data: `finish:${number}` },
    { text: '↩️ Release', callback_data: `release:${number}` },
  ]
  // An assigned or handed-over chat does not become active by itself (FR-14, FR-15).
  return {
    inline_keyboard: withSwitch ? [[{ text: `💬 Switch to #${number}`, callback_data: `switch:${number}` }], actions] : [actions],
  }
}

export async function takenMessage(
  db: Db,
  config: Config,
  conversationId: string,
  intro: string,
  options: { withSwitch?: boolean } = {},
): Promise<{ text: string; reply_markup: InlineKeyboardMarkup; transcriptFirst: boolean }> {
  const [row] = await db
    .select({ conversation: conversations, visitor: visitors })
    .from(conversations)
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .where(eq(conversations.id, conversationId))
  const { conversation, visitor } = row!

  const history = await db
    .select({ id: messages.id, authorType: messages.authorType, text: messages.text, operator: operators.displayName })
    .from(messages)
    .leftJoin(operators, eq(messages.authorId, operators.id))
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt), asc(messages.id))

  const visitorName = (visitor.attributes.name as string | undefined)?.split(/\s+/)[0] ?? 'Visitor'
  const head = [escapeHtml(intro), '']
  for (const field of resolveCardFields(visitor.attributes, cardFieldsFor(config))) {
    head.push(`${escapeHtml(field.label)}: ${escapeHtml(field.value)}`)
  }
  head.push('', `<b>${escapeHtml('Messages so far:')}</b>`)

  const files = await attachmentsOf(
    db,
    history.map((m) => m.id),
  )
  const lines = history.map((m) => {
    const who = m.authorType === 'visitor' ? visitorName : m.authorType === 'operator' ? (m.operator ?? 'Operator') : 'System'
    const names = (files.get(m.id) ?? []).map((f) => `📎 ${f.filename}`)
    const body = [m.text ?? '', ...names].filter(Boolean).join(' ')
    return `${escapeHtml(who)}: ${escapeHtml(body)}`
  })

  const reply_markup = conversationButtons(conversation.number, options.withSwitch)
  const budget = TELEGRAM_LIMIT - SAFETY - head.join('\n').length
  if (lines.join('\n').length <= budget) return { text: [...head, ...lines].join('\n'), reply_markup, transcriptFirst: false }

  // FR-33: it does not fit, and dropping the start would hide what the visitor asked. The whole
  // conversation goes first as a transcript (split as in FR-23); this message points up to it.
  head.pop()
  head.push(`<b>${escapeHtml('The whole conversation so far is above.')}</b>`)
  return { text: head.join('\n'), reply_markup, transcriptFirst: true }
}
