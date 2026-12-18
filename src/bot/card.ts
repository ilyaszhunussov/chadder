// Conversation card in the team chat (spec: "Card and bot messages", FR-9).
// Pure rendering: the same data always produces the same card, so edits are idempotent.
import type { InlineKeyboardMarkup } from 'grammy/types'
import type { CardLine } from '../identity/card-fields.js'

export const FIRST_MESSAGE_LIMIT = 500
/** A new card shows the visitor's latest messages, so the team sees what it is about before taking it. */
export const CARD_MESSAGES = 5
export const CARD_MESSAGE_LIMIT = 300

export interface CardData {
  number: number
  status: 'new' | 'taken' | 'finished'
  fields: CardLine[]
  pageUrl: string | null
  firstMessage: string | null
  messageCount: number
  /** The visitor's last messages (up to CARD_MESSAGES, oldest first); shown while the chat is new. */
  latestMessages?: string[]
  /** Who took the conversation: "@username", or the first name when there is no username. */
  assignee?: string | null
  finishedBy?: 'operator' | 'visitor' | null
  /** Minutes from the first message to the end. */
  durationMinutes?: number | null
  /** How the assignee got the chat, e.g. "Assigned by @admin". */
  assignmentNote?: string | null
  /** FR-18: the visitor's previous conversation. */
  previousNumber?: number | null
  /** FR-39: the card is in the visitor's topic, where every message is posted anyway. */
  inTopic?: boolean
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

export function formatDuration(minutes: number): string {
  const m = Math.max(1, Math.round(minutes))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rest = m % 60
  return rest === 0 ? `${h} h` : `${h} h ${rest} min`
}

function header(card: CardData): string {
  const n = card.number
  if (card.status === 'taken') return `💬 Chat #${n} · Already taken by ${escapeHtml(card.assignee ?? 'an operator')}`
  if (card.status === 'finished') {
    if (card.finishedBy === 'visitor') return `🔚 Chat #${n} · Finished by visitor`
    const duration = card.durationMinutes != null ? ` · ${formatDuration(card.durationMinutes)}` : ''
    return `✅ Chat #${n} · Finished by ${escapeHtml(card.assignee ?? 'an operator')}${duration}`
  }
  return `🆕 New chat! · #${n}`
}

export function renderCard(card: CardData): RenderedCard {
  const lines: string[] = [`<b>${header(card)}</b>`]
  // The counter follows new messages only while nobody has the conversation (FR-12).
  if (card.status === 'new' && card.messageCount > 1 && !card.inTopic) lines.push(`💬 ${card.messageCount} messages`)
  if (card.status === 'taken' && card.assignmentNote) lines.push(`↪️ ${escapeHtml(card.assignmentNote)}`)
  if (card.previousNumber != null) lines.push(`↩️ Previous chat: #${card.previousNumber}`)
  lines.push('')
  for (const field of card.fields) lines.push(`${escapeHtml(field.label)}: ${escapeHtml(field.value)}`)
  if (card.pageUrl) lines.push(`🌐 Page: ${escapeHtml(pagePath(card.pageUrl))}`)
  const latest = card.latestMessages ?? []
  if (card.status === 'new' && latest.length > 1 && !card.inTopic) {
    // FR-12: everything the visitor wrote so far, the latest last.
    lines.push('')
    const earlier = card.messageCount - latest.length
    if (earlier > 0) lines.push(`… ${earlier} earlier ${earlier === 1 ? 'message' : 'messages'}`)
    for (const m of latest) lines.push(`💬 “${escapeHtml(truncate(m, CARD_MESSAGE_LIMIT))}”`)
  } else if (card.firstMessage) {
    lines.push('', `💬 “${escapeHtml(truncate(card.firstMessage, FIRST_MESSAGE_LIMIT))}”`)
  }

  // A finished card has no buttons (spec: "Card and bot messages").
  if (card.status === 'finished') return { text: lines.join('\n'), reply_markup: { inline_keyboard: [] } }

  const n = card.number
  if (card.inTopic) {
    // FR-39: the whole team sees the topic, so no View chat and no Check chat; the assignee
    // finishes and releases right on the card.
    const assign = { text: '👥 Assign', callback_data: `assign:${n}` }
    return {
      text: lines.join('\n'),
      reply_markup: {
        inline_keyboard:
          card.status === 'taken'
            ? [
                [
                  { text: '🏁 Finish chat', callback_data: `finish:${n}` },
                  { text: '↩️ Release', callback_data: `release:${n}` },
                ],
                [assign],
              ]
            : [[{ text: '✋ Take chat', callback_data: `take:${n}` }, assign]],
      },
    }
  }

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          // FR-10: once taken, "Take chat" becomes "Check chat" (FR-25).
          card.status === 'taken'
            ? { text: '👀 Check chat', callback_data: `check:${card.number}` }
            : { text: '✋ Take chat', callback_data: `take:${card.number}` },
          { text: '👥 Assign', callback_data: `assign:${card.number}` },
        ],
        // FR-12: read the whole conversation privately before deciding to take it.
        ...(card.status === 'new' ? [[{ text: '👁 View chat', callback_data: `view:${card.number}` }]] : []),
      ],
    },
  }
}
