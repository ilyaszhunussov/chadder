// History in the bot's private chat (FR-22, FR-23, SC-5): pick a period, browse
// conversations 10 per page (newest first), open a full transcript.
import { and, asc, count, desc, eq, gte } from 'drizzle-orm'
import type { InlineKeyboardMarkup } from 'grammy/types'
import { attachmentsOf } from '../attachments.js'
import type { Db } from '../db/client.js'
import { conversations, messages, operators, visitors } from '../db/schema.js'
import { visitorFirstName } from '../identity/visitor-name.js'
import { formatDuration } from './card.js'
import { operatorHandle } from './operators.js'

export const PERIODS = ['today', '7d', '30d', 'all'] as const
export type Period = (typeof PERIODS)[number]
export const PAGE_SIZE = 10
export const TELEGRAM_LIMIT = 4096
/** More chunks than this and the transcript goes as a .txt file (FR-23). */
export const MAX_CHUNKS = 5

const PERIOD_LABEL: Record<Period, string> = {
  today: 'Today',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'All time',
}

export function periodPicker(): { text: string; reply_markup: InlineKeyboardMarkup } {
  return {
    text: '📜 History — choose a period:',
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Today', callback_data: 'history:today:0' },
          { text: '7 days', callback_data: 'history:7d:0' },
        ],
        [
          { text: '30 days', callback_data: 'history:30d:0' },
          { text: 'All time', callback_data: 'history:all:0' },
        ],
      ],
    },
  }
}

/** Start of the period in the server's time zone (TZ), or undefined for all time. */
export function periodStart(period: Period, now: Date): Date | undefined {
  if (period === 'all') return undefined
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  if (period === '7d') start.setDate(start.getDate() - 6)
  if (period === '30d') start.setDate(start.getDate() - 29)
  return start
}

const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
const time = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })

function statusIcon(c: { status: string; finishedBy: string | null }): string {
  if (c.status === 'finished') return c.finishedBy === 'visitor' ? '🔚' : '✅'
  return c.status === 'taken' ? '💬' : '🆕'
}

export async function historyPage(
  db: Db,
  workspaceId: string,
  period: Period,
  page: number,
  now = new Date(),
): Promise<{ text: string; reply_markup: InlineKeyboardMarkup }> {
  const start = periodStart(period, now)
  const where = and(eq(conversations.workspaceId, workspaceId), start ? gte(conversations.createdAt, start) : undefined)
  const [{ total }] = (await db.select({ total: count() }).from(conversations).where(where)) as [{ total: number }]

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const current = Math.min(Math.max(0, page), pages - 1)
  const rows = await db
    .select({
      number: conversations.number,
      status: conversations.status,
      finishedBy: conversations.finishedBy,
      createdAt: conversations.createdAt,
      attributes: visitors.attributes,
    })
    .from(conversations)
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .where(where)
    .orderBy(desc(conversations.createdAt), desc(conversations.number))
    .limit(PAGE_SIZE)
    .offset(current * PAGE_SIZE)

  const header = `📜 History · ${PERIOD_LABEL[period]} · ${total} ${total === 1 ? 'chat' : 'chats'}`
  if (total === 0) return { text: `${header}\n\nNo chats in this period.`, reply_markup: periodPicker().reply_markup }

  const keyboard: InlineKeyboardMarkup['inline_keyboard'] = rows.map((r) => [
    {
      text: `#${r.number} · ${day(r.createdAt)} · ${visitorFirstName(r.attributes)} · ${statusIcon(r)}`,
      callback_data: `history_open:${r.number}`,
    },
  ])
  const nav = []
  if (current > 0) nav.push({ text: '← Prev', callback_data: `history:${period}:${current - 1}` })
  if (current < pages - 1) nav.push({ text: 'Next →', callback_data: `history:${period}:${current + 1}` })
  if (nav.length) keyboard.push(nav)

  const pageNote = pages > 1 ? ` · page ${current + 1} of ${pages}` : ''
  return { text: `${header}${pageNote}`, reply_markup: { inline_keyboard: keyboard } }
}

export type Transcript = { kind: 'messages'; chunks: string[] } | { kind: 'file'; filename: string; text: string }

/** The full conversation as plain text: who wrote what and when (SC-5). */
export async function transcriptText(db: Db, conversationId: string): Promise<{ number: number; text: string }> {
  const [row] = await db
    .select({ conversation: conversations, visitor: visitors, assignee: operators })
    .from(conversations)
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .leftJoin(operators, eq(conversations.assigneeId, operators.id))
    .where(eq(conversations.id, conversationId))
  const { conversation: c, visitor, assignee } = row!
  const fullName = typeof visitor.attributes.name === 'string' ? visitor.attributes.name : visitorFirstName(visitor.attributes)
  const first = visitorFirstName(visitor.attributes)
  const who = assignee ? operatorHandle(assignee) : null

  let state: string
  if (c.status === 'finished') {
    const minutes = c.finishedAt ? (c.finishedAt.getTime() - c.createdAt.getTime()) / 60_000 : 0
    state = c.finishedBy === 'visitor' ? 'Finished by visitor' : `Finished by ${who ?? 'an operator'} · ${formatDuration(minutes)}`
  } else {
    state = c.status === 'taken' ? `Open · taken by ${who ?? 'an operator'}` : 'Open · waiting for an operator'
  }

  const history = await db
    .select({ message: messages, operator: operators })
    .from(messages)
    .leftJoin(operators, eq(messages.authorId, operators.id))
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt), asc(messages.id))
  const files = await attachmentsOf(
    db,
    history.map((h) => h.message.id),
  )

  const lines = [`📜 Chat #${c.number} · ${fullName}`, `Started ${day(c.createdAt)} ${time(c.createdAt)} · ${state}`, '']
  let lastDay = day(c.createdAt)
  for (const { message: m, operator } of history) {
    const d = day(m.createdAt)
    const stamp = d === lastDay ? time(m.createdAt) : `${d} ${time(m.createdAt)}`
    lastDay = d
    if (m.authorType === 'system') {
      // The closing texts are for the visitor; the team sees who ended it.
      const ended = c.finishedBy === 'visitor' ? `🔚 ${first} ended the chat` : `✅ ${who ?? 'The operator'} finished the chat`
      lines.push(`${stamp} ${ended}`)
      continue
    }
    const author = m.authorType === 'visitor' ? first : operator ? operatorHandle(operator) : 'Operator'
    const body = [m.text ?? '', ...(files.get(m.id) ?? []).map((f) => `📎 ${f.filename}`)].filter(Boolean).join(' ')
    // FR-41: internal notes are in History, marked so nobody takes them for a reply.
    lines.push(`${stamp} ${m.visibility === 'internal' ? '📝 ' : ''}${author}: ${body}`)
  }
  return { number: c.number, text: lines.join('\n') }
}

/** FR-23: split at line breaks into messages of up to 4096 characters, or a .txt file. */
export function packTranscript(number: number, text: string): Transcript {
  const chunks: string[] = []
  let current = ''
  for (const line of text.split('\n')) {
    // A single very long line is cut into pieces.
    const pieces = line.length > TELEGRAM_LIMIT ? line.match(new RegExp(`[\\s\\S]{1,${TELEGRAM_LIMIT}}`, 'g'))! : [line]
    for (const piece of pieces) {
      const next = current ? `${current}\n${piece}` : piece
      if (next.length > TELEGRAM_LIMIT) {
        chunks.push(current)
        current = piece
      } else {
        current = next
      }
    }
  }
  if (current) chunks.push(current)
  return chunks.length > MAX_CHUNKS ? { kind: 'file', filename: `chat-${number}.txt`, text } : { kind: 'messages', chunks }
}
