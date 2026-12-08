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
  const lines: string[] = [`<b>🆕 New chat! · #${card.number}</b>`]
  if (card.messageCount > 1) lines.push(`💬 ${card.messageCount} messages`)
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
          { text: '✋ Take chat', callback_data: `take:${card.number}` },
          { text: '👥 Assign', callback_data: `assign:${card.number}` },
        ],
      ],
    },
  }
}
