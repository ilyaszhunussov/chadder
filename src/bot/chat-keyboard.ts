// FR-15: the operator's open chats as buttons under the input field of the private chat.
// Pressing one switches the chat plain messages go to; the marked one is where they go now.
import { and, desc, eq, ne } from 'drizzle-orm'
import type { Api } from 'grammy'
import type { ReplyKeyboardMarkup, ReplyKeyboardRemove } from 'grammy/types'
import type { Db } from '../db/client.js'
import { messages, operators } from '../db/schema.js'
import { myOpenChats, type OpenChat } from './operator-messages.js'
import { texts } from './texts.js'

const ACTIVE = '✅ '

const buttonText = (chat: OpenChat, active: boolean) => `${active ? ACTIVE : ''}#${chat.number} · ${chat.visitorName}`

/** The chat number on a button the operator pressed, e.g. "✅ #142 · Jane" → 142. */
export function chatButtonNumber(text: string): number | undefined {
  const match = /^(?:✅ )?#(\d+) · \S.*$/u.exec(text)
  return match ? Number(match[1]) : undefined
}

/** The buttons for an operator's open chats now; none left: the keyboard goes away. */
export async function chatKeyboard(db: Db, operatorId: string): Promise<ReplyKeyboardMarkup | ReplyKeyboardRemove> {
  const chats = await myOpenChats(db, operatorId)
  if (chats.length === 0) return { remove_keyboard: true }
  const [me] = await db.select({ active: operators.activeConversationId }).from(operators).where(eq(operators.id, operatorId))
  // With exactly one chat, plain messages go there even if none is chosen.
  const activeId = chats.some((c) => c.id === me?.active) ? me!.active : chats.length === 1 ? chats[0]!.id : null
  const buttons = chats.map((c) => ({ text: buttonText(c, c.id === activeId) }))
  const rows: { text: string }[][] = []
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2))
  return { keyboard: rows, is_persistent: true, resize_keyboard: true }
}

const RECENT = 3
const CLIP = 200

/** "Now replying to chat #142 · Jane." with the last few messages, so it is clear where it stopped. */
export async function switchedText(db: Db, chat: OpenChat): Promise<string> {
  const recent = await db
    .select({ authorType: messages.authorType, text: messages.text })
    .from(messages)
    .where(and(eq(messages.conversationId, chat.id), ne(messages.authorType, 'system')))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(RECENT)
  const lines = recent.reverse().map((m) => {
    const who = m.authorType === 'visitor' ? chat.visitorName : texts.you
    const body = m.text ? (m.text.length > CLIP ? `${m.text.slice(0, CLIP)}…` : m.text) : '📎'
    return `${who}: ${body}`
  })
  const head = texts.switched(chat.number, chat.visitorName)
  return lines.length ? `${head}\n\n${lines.join('\n')}` : head
}

/** A queued notice for an operator; with chatButtonsOf, it also brings their chat buttons up to date. */
export async function sendNotice(db: Db, api: Api, notice: { chatId: number; text: string; chatButtonsOf?: string }) {
  const reply_markup = notice.chatButtonsOf ? await chatKeyboard(db, notice.chatButtonsOf) : undefined
  await api.sendMessage(notice.chatId, notice.text, reply_markup ? { reply_markup } : {})
}
