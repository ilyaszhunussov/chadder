// FR-15: buttons under the input field of the operator's private chat. A small menu:
//   chat view:  [🏁 Finish chat #142] [↩️ Release chat #142] / [⬅️ All chats (3)] (only with several chats)
//   list view:  one button per open chat, the active one marked: [✅ #142 · Jane] [#143 · Marco]
//   confirm:    [✔️ Yes, finish chat #142] [✖️ Keep chat #142]
// Every keyboard arrives with a bot message; Telegram has no other way to change it.
import { and, desc, eq, ne } from 'drizzle-orm'
import type { Api } from 'grammy'
import type { ReplyKeyboardMarkup, ReplyKeyboardRemove } from 'grammy/types'
import type { Db } from '../db/client.js'
import { messages, operators } from '../db/schema.js'
import { myOpenChats, rememberDm, type OpenChat } from './operator-messages.js'
import { texts } from './texts.js'

export type View = { kind: 'auto' } | { kind: 'list' } | { kind: 'confirm'; number: number }

/** What a pressed button means; undefined for ordinary text. */
export type Pressed =
  | { kind: 'chat'; number: number }
  | { kind: 'finish'; number: number }
  | { kind: 'finish_yes'; number: number }
  | { kind: 'keep'; number: number }
  | { kind: 'release'; number: number }
  | { kind: 'list' }

const button = {
  chat: (c: OpenChat, active: boolean) => `${active ? '✅ ' : ''}#${c.number} · ${c.visitorName}`,
  finish: (n: number) => `🏁 Finish chat #${n}`,
  finishYes: (n: number) => `✔️ Yes, finish chat #${n}`,
  keep: (n: number) => `✖️ Keep chat #${n}`,
  release: (n: number) => `↩️ Release chat #${n}`,
  list: (count: number) => `⬅️ All chats (${count})`,
}

export function pressedButton(text: string): Pressed | undefined {
  let m: RegExpExecArray | null
  if ((m = /^(?:✅ )?#(\d+) · \S.*$/u.exec(text))) return { kind: 'chat', number: Number(m[1]) }
  if ((m = /^🏁 Finish chat #(\d+)$/u.exec(text))) return { kind: 'finish', number: Number(m[1]) }
  if ((m = /^✔️ Yes, finish chat #(\d+)$/u.exec(text))) return { kind: 'finish_yes', number: Number(m[1]) }
  if ((m = /^✖️ Keep chat #(\d+)$/u.exec(text))) return { kind: 'keep', number: Number(m[1]) }
  if ((m = /^↩️ Release chat #(\d+)$/u.exec(text))) return { kind: 'release', number: Number(m[1]) }
  if (/^⬅️ All chats \(\d+\)$/u.test(text)) return { kind: 'list' }
  return undefined
}

/** The chat plain messages go to: only the one the operator chose (FR-15). */
export async function effectiveActive(db: Db, operatorId: string, chats: OpenChat[]): Promise<OpenChat | undefined> {
  const [me] = await db.select({ active: operators.activeConversationId }).from(operators).where(eq(operators.id, operatorId))
  return chats.find((c) => c.id === me?.active)
}

/**
 * The keyboard for an operator now. "auto": the active chat's actions, or the list when several
 * chats are open and none is chosen; nothing when no chat is open.
 */
export async function chatKeyboard(
  db: Db,
  operatorId: string,
  view: View = { kind: 'auto' },
): Promise<ReplyKeyboardMarkup | ReplyKeyboardRemove> {
  const chats = await myOpenChats(db, operatorId)
  if (chats.length === 0) return { remove_keyboard: true }
  const active = await effectiveActive(db, operatorId, chats)
  const base = { is_persistent: true, resize_keyboard: true } as const
  const placeholder = active ? { input_field_placeholder: texts.messageTo(active.visitorName, active.number) } : {}

  if (view.kind === 'confirm') {
    return { ...base, ...placeholder, keyboard: [[{ text: button.finishYes(view.number) }, { text: button.keep(view.number) }]] }
  }
  if (view.kind === 'list' || !active) {
    const buttons = chats.map((c) => ({ text: button.chat(c, c.id === active?.id) }))
    const rows: { text: string }[][] = []
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2))
    return { ...base, ...placeholder, keyboard: rows }
  }
  const rows = [[{ text: button.finish(active.number) }, { text: button.release(active.number) }]]
  if (chats.length > 1) rows.push([{ text: button.list(chats.length) }])
  return { ...base, ...placeholder, keyboard: rows }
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

/**
 * A queued notice for an operator; with chatButtonsOf, it also brings their buttons up to date.
 * It belongs to its conversation, so a reply to it is routed there (FR-15).
 */
export async function sendNotice(
  db: Db,
  api: Api,
  notice: { chatId: number; text: string; chatButtonsOf?: string; conversationId?: string },
) {
  const reply_markup = notice.chatButtonsOf ? await chatKeyboard(db, notice.chatButtonsOf) : undefined
  const sent = await api.sendMessage(notice.chatId, notice.text, reply_markup ? { reply_markup } : {})
  if (notice.conversationId) await rememberDm(db, notice.chatId, sent.message_id, notice.conversationId)
}
