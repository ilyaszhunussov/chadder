// Conversation card in the team chat (spec: "Card and bot messages", FR-9).
// Pure rendering: the same data always produces the same card, so edits are idempotent.
import type { InlineKeyboardMarkup } from 'grammy/types'
import type { CardLine } from '../identity/card-fields.js'

export const FIRST_MESSAGE_LIMIT = 500

export interface CardData {
  number: number
  status: 'new' | 'taken' | 'finished'
  fields: CardLine[]
  pageUrl: string | null
  firstMessage: string | null
  messageCount: number
  /** Who took the conversation: "@username", or the first name when there is no username. */
  assignee?: string | null
}

export interface RenderedCard {
  text: string
  reply_markup: InlineKeyboardMarkup
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function truncate(text: string, limit: number): string {
  const chars = [...text]
  return chars.length <= limit ? text : `${chars.slice(0, limit - 1).join('')}…`
}

function pagePath(url: string): string {
  try {
    const u = new URL(url)
    return `${u.pathname}${u.search}` || '/'
  } catch {
    return url
  }
}

export function renderCard(card: CardData): RenderedCard {
  const taken = card.status === 'taken'
  const lines: string[] = taken
    ? [`<b>💬 Chat #${card.number} · Already taken by ${escapeHtml(card.assignee ?? 'an operator')}</b>`]
    : [`<b>🆕 New chat! · #${card.number}</b>`]
  // The counter follows new messages only while nobody has the conversation (FR-12).
  if (!taken && card.messageCount > 1) lines.push(`💬 ${card.messageCount} messages`)
  lines.push('')
  for (const field of card.fields) lines.push(`${escapeHtml(field.label)}: ${escapeHtml(field.value)}`)
  if (card.pageUrl) lines.push(`🌐 Page: ${escapeHtml(pagePath(card.pageUrl))}`)
  if (card.firstMessage) {
    lines.push('', `💬 “${escapeHtml(truncate(card.firstMessage, FIRST_MESSAGE_LIMIT))}”`)
  }

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          // FR-10: once taken, "Take chat" becomes "Check chat" (FR-25).
          taken
            ? { text: '👀 Check chat', callback_data: `check:${card.number}` }
            : { text: '✋ Take chat', callback_data: `take:${card.number}` },
          { text: '👥 Assign', callback_data: `assign:${card.number}` },
        ],
      ],
    },
  }
}
